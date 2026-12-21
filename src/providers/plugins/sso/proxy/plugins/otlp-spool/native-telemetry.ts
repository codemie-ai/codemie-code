import { appendFile, copyFile, mkdir, readFile, rename, stat, truncate, unlink } from 'node:fs/promises';
import { getErrorMessage } from '@/utils/errors.js';
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import { isReductionOn, readOptedInProjects } from '@/utils/analytics-reduction-setting.js';
import {
  OTEL_JSON_STREAMS,
  OTEL_NATIVE_STREAMS,
  REDUCING_EXT,
  heldFile,
  spoolBaseRoot,
  spoolRoot,
  statusFile,
  streamFile,
  type OtelJsonStream,
  type OtelStream,
  type SpoolStream,
} from './spool-paths.js';
import { withSessionLock } from './session-lock.js';
import { createStatus, readStatus, readStatusState, writeStatus, type SessionStatus } from './session-status.js';
import { applyReductionMarker, ensureReductionMarker } from './reduction-marker.js';
import { heldRetentionMs } from './spool-config.js';
import { readOrCreateEpoch } from './epoch.js';
import { fileExists, fileMayExist, readExactRange } from './spool-files.js';
import { acquireForwardLock, withHeldLock } from './forward-lock.js';
import { localSpoolRoot, moveMarkerExists } from './analytics-folder-paths.js';
import { reduceOtlpJsonRecord } from './otlp-json-reduction.js';
import { noteProtobufDropped } from './protobuf-drop.js';

/**
 * Native telemetry (an agent's own OTLP exports) is stored under the session's reduction decision, so command text never
 * sits unreduced in a file a CLI that predates the decision would forward. Everything here takes or assumes the session
 * lock as stated per function.
 */

/** Cap on the native telemetry held for one session while its decision is unbound; past it new exports are dropped. */
export const MAX_HELD_NATIVE_BYTES = 32 * 1024 * 1024;

/** Sessions already warned of a drop at the hold cap: one warning per session per daemon run. */
const capWarned = new Set<string>();

/** Sessions this process is forwarding right now, by status file path (one id may exist in two spool segments). */
const forwarding = new Set<string>();

/**
 * Appends to a stream file and keeps its status in step: creates the status when there is none, and resets a cursor left
 * over from a swept (or partially deleted) session, since a recreated file restarts at offset 0 and the old cursor would
 * skip these bytes forever. `known`: the caller's own, current status, mutated and written here when the cursor resets.
 * Caller holds the session lock.
 */
export async function appendNativeLocked(sessionId: string, stream: SpoolStream, data: string | Buffer, known?: SessionStatus): Promise<void> {
  const recreated = !(await fileExists(streamFile(sessionId, stream)));
  await appendFile(streamFile(sessionId, stream), data, { mode: 0o600 });

  const status = known ?? (await readStatus(sessionId));
  if (!status) {
    await writeStatus(sessionId, createStatus());
    return;
  }
  if (recreated && status.cursors[stream] !== 0) {
    status.cursors[stream] = 0;
    await writeStatus(sessionId, status);
  }
}

/**
 * The one rule for "a decision exists" (no stamp is on `status.reduction`): a hook was scanned for a project
 * (`projectScanned`) or, with no project, for its stamp (`reductionScanned`, set by every hooks append that scanned the
 * session's hooks), or the bounded hold settled (`reductionSettled`). Shared by the native intake and the forwarder's
 * snapshots, so a session never counts as undecided for one and decided for the other: the forwarder's hold would
 * otherwise settle it fail-closed to `on` over raw native data stored under `off`.
 */
export function reductionDecided(status: SessionStatus): boolean {
  return Boolean(status.projectScanned || status.reductionScanned || status.reductionSettled);
}

/**
 * The reduction decision native telemetry is stored under. `on`: a hook stamped it. `off`: the session's hooks were scanned
 * (or the hold settled) and none did. `unbound`: no hook has decided yet.
 */
function nativeDecision(status: SessionStatus): 'on' | 'off' | 'unbound' {
  if (status.reduction) return 'on';
  return reductionDecided(status) ? 'off' : 'unbound';
}

/** Each non-blank NDJSON line of `text` reduced, newline-terminated; a line that cannot be reduced is left out. */
function reduceNdjson(text: string): string {
  let out = '';
  for (const line of text.split('\n')) {
    if (line.trim().length === 0) continue;
    const reduced = reduceOtlpJsonRecord(line);
    if (reduced === undefined) {
      logger.debug('[otlp-spool] unreducible native record dropped at intake');
      continue;
    }
    out += reduced + '\n';
  }
  return out;
}

const isJsonStream = (stream: OtelStream | OtelJsonStream): stream is OtelJsonStream => (OTEL_JSON_STREAMS as readonly string[]).includes(stream);

/** The session has a held file of any native stream; one that cannot be checked counts, as in `readSpoolState`. */
async function hasHeldNative(sessionId: string): Promise<boolean> {
  for (const stream of OTEL_NATIVE_STREAMS) {
    if (await fileMayExist(heldFile(sessionId, stream))) return true;
  }
  return false;
}

/** When the oldest held file of a session was first written; undefined with none (or none that can be read). */
async function oldestHeldMs(sessionId: string): Promise<number | undefined> {
  let oldest: number | undefined;
  for (const stream of OTEL_NATIVE_STREAMS) {
    try {
      const { birthtimeMs, mtimeMs } = await stat(heldFile(sessionId, stream));
      const at = birthtimeMs > 0 ? Math.min(birthtimeMs, mtimeMs) : mtimeMs; // 0: the file system keeps no birth time
      oldest = Math.min(oldest ?? at, at);
    } catch {
      // no held file for this stream
    }
  }
  return oldest;
}

/**
 * The first status of a session, or the one it gets back after an older CLI swept it (that CLI does not see held files,
 * and removes the status of a session it takes for empty): the decision is taken from the reduction marker, and the hold
 * goes on from the oldest held file, so repeated sweeps never restart its clock. Not written here.
 */
async function newNativeStatus(sessionId: string): Promise<SessionStatus> {
  const status = await applyReductionMarker(sessionId, createStatus());
  const since = status.reduction ? undefined : await oldestHeldMs(sessionId);
  if (since !== undefined) status.unboundSince = Math.floor(since);
  return status;
}

/**
 * Gives a session that has held files and no status its status back, written; null for any other session, one whose status
 * exists but cannot be read included. Without it every tick would pass the session by and the sweep would keep its held
 * data for good. Caller holds the session lock.
 */
export async function recoverHeldStatusLocked(sessionId: string): Promise<SessionStatus | null> {
  if (!(await hasHeldNative(sessionId)) || (await readStatusState(sessionId)).kind !== 'absent') return null;
  const status = await newNativeStatus(sessionId);
  await writeStatus(sessionId, status);
  return status;
}

/** Total size of the held files of a session. */
async function heldBytesOf(sessionId: string): Promise<number> {
  let total = 0;
  for (const stream of OTEL_NATIVE_STREAMS) {
    try {
      total += (await stat(heldFile(sessionId, stream))).size;
    } catch {
      // no held file for this stream
    }
  }
  return total;
}

/**
 * Holds one piece of native telemetry in `<id>.<stream-ext>.held`: while the decision is unbound, or behind held data a
 * settle left in place (`bound`), so the stream keeps its order. An unbound hold's clock starts with the first held write,
 * persisted before the bytes. Past `MAX_HELD_NATIVE_BYTES` the piece is dropped (`over-cap`): recorded as the session's
 * `lastLoss` (`native_hold_cap`, bytes summed across drops) and warned once per session. Caller holds the session lock
 * and has `status` as it is persisted.
 */
async function holdNativeLocked(
  sessionId: string,
  stream: OtelStream | OtelJsonStream,
  data: string | Buffer,
  status: SessionStatus,
  bound = false
): Promise<'held' | 'over-cap'> {
  const bytes = typeof data === 'string' ? Buffer.byteLength(data) : data.length;
  const held = await heldBytesOf(sessionId);
  if (held + bytes > MAX_HELD_NATIVE_BYTES) {
    const earlier = status.lastLoss?.reason === 'native_hold_cap' ? status.lastLoss.bytes : 0;
    status.lastLoss = { reason: 'native_hold_cap', at: Date.now(), bytes: earlier + bytes, stream };
    await writeStatus(sessionId, status);
    if (!capWarned.has(sessionId)) {
      capWarned.add(sessionId);
      logger.warn('[otlp-spool] native telemetry dropped: the session holds too much while its reduction decision is unbound', ...sanitizeLogArgs({ sessionId, stream, held, bytes }));
    }
    return 'over-cap';
  }
  if (!bound && status.unboundSince === undefined) {
    status.unboundSince = Date.now();
    await writeStatus(sessionId, status);
  }
  await withHeldLock(sessionId, () => appendFile(heldFile(sessionId, stream), data, { mode: 0o600 }));
  return 'held';
}

/**
 * Stores one piece of native telemetry (an OTLP export of a session) under the session's reduction decision.
 * - decision on: JSON is reduced and stored; protobuf is dropped (it is never decoded, so it cannot be reduced);
 * - decision off: stored as it is;
 * - decision unbound: held in `<id>.<stream-ext>.held` until a hook decides or the bounded hold settles.
 * Takes the session lock: never call while holding it.
 */
export async function appendNativeTelemetry(
  sessionId: string,
  stream: OtelStream | OtelJsonStream,
  data: string | Buffer
): Promise<'stored' | 'held' | 'dropped' | 'over-cap'> {
  return withSessionLock(sessionId, async () => {
    await readOrCreateEpoch();
    await mkdir(spoolRoot(), { recursive: true, mode: 0o700 });
    const existing = await readStatus(sessionId);
    const status = existing ?? (await newNativeStatus(sessionId));
    if (!existing) await writeStatus(sessionId, status);
    // What waited before this piece is released first, so the stream keeps its order.
    await settleHeldNativeSafelyLocked(sessionId, status);

    const decision = nativeDecision(status);
    if (decision === 'unbound') return holdNativeLocked(sessionId, stream, data, status);
    if (decision === 'on') await ensureReductionMarker(sessionId);
    if (decision === 'on' && !isJsonStream(stream)) return 'dropped';
    // A settle that failed left held data in place: this piece waits behind it, never ahead of it in the stream file.
    if (await hasHeldNative(sessionId)) return holdNativeLocked(sessionId, stream, data, status, true);
    if (decision === 'on') {
      const reduced = reduceNdjson(typeof data === 'string' ? data : data.toString('utf8'));
      if (reduced.length === 0) return 'dropped';
      await appendNativeLocked(sessionId, stream, reduced, status);
      return 'stored';
    }
    await appendNativeLocked(sessionId, stream, data, status);
    return 'stored';
  });
}

/** Removes a settled held file. When it cannot be removed it is emptied, so a retry does not append its data twice. */
async function removeSettledHeld(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    await truncate(path, 0).catch(() => undefined);
    throw err;
  }
}

/**
 * Moves the native telemetry held for `sessionId` into its stream files once the session's decision is known: reduced
 * (JSON) or dropped (protobuf) when on, as it is when off. A decision still unbound goes through the bounded hold, which
 * settles it fail-closed past `heldRetentionMs()`; while it is unbound the data stays held. Each held file is appended
 * before it is removed, so a crash in between duplicates data and never loses it. `status` is mutated and written when
 * it changes. Throws on a file that cannot be read, appended or removed: callers use `settleHeldNativeSafelyLocked`.
 * Caller holds the session lock.
 */
export async function settleHeldNativeLocked(sessionId: string, status: SessionStatus, now: number = Date.now()): Promise<void> {
  if (!(await hasHeldNative(sessionId))) return;

  let decision = nativeDecision(status);
  if (decision === 'unbound') decision = await holdOrSettleReductionLocked(sessionId, status, now);
  if (decision === 'unbound') return;

  // From the read to the removal no other process appends to a held file or settles it too.
  await withHeldLock(sessionId, async () => {
    for (const stream of OTEL_NATIVE_STREAMS) {
      const path = heldFile(sessionId, stream);
      if (!(await fileMayExist(path))) continue;
      if (decision === 'on' && !isJsonStream(stream)) {
        await unlink(path);
        noteProtobufDropped();
        continue;
      }
      const data = await readFile(path);
      const out = decision === 'on' ? reduceNdjson(data.toString('utf8')) : data;
      if (out.length > 0) await appendNativeLocked(sessionId, stream, out, status);
      await removeSettledHeld(path);
    }
  });
  capWarned.delete(sessionId);
}

/**
 * `settleHeldNativeLocked` that never throws: a held file that cannot be settled stays held (fail-closed) and is retried
 * by the next append, tick or move, without stopping the rest of the session's work. Caller holds the session lock.
 */
export async function settleHeldNativeSafelyLocked(sessionId: string, status: SessionStatus, now?: number): Promise<void> {
  try {
    await settleHeldNativeLocked(sessionId, status, now);
  } catch (err) {
    logger.warn('[otlp-spool] held native telemetry not settled; retried later', ...sanitizeLogArgs({ sessionId, err: getErrorMessage(err) }));
  }
}

/**
 * The bounded hold of a session whose reduction decision is still unbound, shared by the forwarder's snapshots, the held
 * native telemetry and the analytics folder move (EPMCDME-19108). The first call records `unboundSince` and answers
 * `unbound`; past `heldRetentionMs()` the decision is settled fail-closed, persisted as `reductionSettled` and answered
 * `on` (the global setting is on, any project opted in or the opted-in list unreadable) or `off`. Caller holds the
 * session lock and has already found no bound decision.
 */
export async function holdOrSettleReductionLocked(
  sessionId: string,
  status: SessionStatus,
  now: number = Date.now()
): Promise<'on' | 'off' | 'unbound'> {
  if (status.unboundSince === undefined) {
    status.unboundSince = now;
    await writeStatus(sessionId, status);
    return 'unbound';
  }
  if (now - status.unboundSince < heldRetentionMs()) return 'unbound';

  const optedIn = await readOptedInProjects();
  const reduce = optedIn === 'unreadable' || optedIn.length > 0 || (await isReductionOn({ configDirs: [] }));
  status.reductionSettled = true;
  if (reduce) {
    status.reduction = true;
    // Settled to `on` with no hook: raw native data stored under the unbound hold's neighbours must not stay in a stream file.
    await reduceUnforwardedNativeLocked(sessionId, status);
  }
  delete status.unboundSince;
  await writeStatus(sessionId, status);
  logger.warn('[otlp-spool] no hook settled the reduction decision within the hold window; settled without one', ...sanitizeLogArgs({ sessionId, reduction: reduce ? 'on' : 'off' }));
  return reduce ? 'on' : 'off';
}

/**
 * Moves the offsets a status keeps past the cursor of a rewritten stream (the end of a failing range, the size at the
 * last SessionEnd) with `moved`: left as they were, a retention expiry would put the cursor inside a later record.
 */
function moveTailOffsets(status: SessionStatus, stream: OtelStream | OtelJsonStream, moved: (offset: number) => number): void {
  const cursor = status.cursors[stream];
  const failing = status.delivery?.[stream];
  if (failing && failing.cursor === cursor && failing.end > cursor) {
    failing.end = moved(failing.end);
    if (failing.end <= cursor) delete status.delivery![stream]; // nothing of the failing range is left
    if (Object.keys(status.delivery!).length === 0) delete status.delivery;
  }
  const ended = status.endedSizes?.[stream];
  if (ended !== undefined && ended > cursor) status.endedSizes![stream] = moved(ended);
}

/**
 * Replaces the unforwarded tail of one native stream (the bytes past `cursor`) as the decision `on` stores it: JSON lines
 * reduced (a line that cannot be reduced is left out), protobuf dropped (truncated to the cursor). The forwarded prefix is
 * kept byte for byte, so every cursor into it stays valid; the other offsets `status` keeps into the tail are moved to
 * the new layout. JSON is rewritten through a temporary copy renamed over the stream file, so a crash leaves either the
 * old file or the new one. Mutates `status` only. Caller holds the session lock.
 */
async function reduceStreamTail(sessionId: string, stream: OtelStream | OtelJsonStream, status: SessionStatus): Promise<void> {
  const cursor = status.cursors[stream];
  const path = streamFile(sessionId, stream);
  let size: number;
  try {
    size = (await stat(path)).size;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  if (size <= cursor) return;
  if (!isJsonStream(stream)) {
    await truncate(path, cursor);
    moveTailOffsets(status, stream, () => cursor);
    noteProtobufDropped();
    return;
  }
  // Throws when the tail cannot be read whole: taken for empty, its records would be removed with no loss recorded.
  const tail = await readExactRange(sessionId, stream, cursor, size);
  const reduced = reduceNdjson(tail.toString('utf8'));
  const temp = streamFile(sessionId, stream) + REDUCING_EXT; // as `reducingFile`, through the same `streamFile`
  try {
    await copyFile(path, temp);
    await truncate(temp, cursor);
    if (reduced.length > 0) await appendFile(temp, reduced, { mode: 0o600 });
    // Bytes appended to the stream file since it was read are reduced and carried over, never dropped (a few passes).
    let covered = size;
    for (let pass = 0; pass < 3; pass += 1) {
      const now = (await stat(path)).size;
      if (now <= covered) break;
      const extra = reduceNdjson((await readExactRange(sessionId, stream, covered, now)).toString('utf8'));
      if (extra.length > 0) await appendFile(temp, extra, { mode: 0o600 });
      covered = now;
    }
    await rename(temp, path);
    moveTailOffsets(status, stream, (offset) => cursor + Buffer.byteLength(reduceNdjson(tail.subarray(0, offset - cursor).toString('utf8'))));
  } catch (err) {
    await unlink(temp).catch(() => undefined);
    throw err;
  }
}

/**
 * A hooks append turned a session's decision from off to on (EPMCDME-19136): native data stored raw under `off` and not
 * forwarded yet must not stay in a stream file an older CLI forwards. Each native stream's tail past its cursor is reduced
 * (`reduceStreamTail`). Runs before the status with `reduction` is written, so a crash repeats it with the retried hooks
 * batch; reducing a reduced record gives it back unchanged. The cross-process forward lock is taken when free: CLIs
 * 0.17.5-0.17.7 read the stream files only inside a tick that holds it (`processSessionTick`), so none starts mid-rewrite.
 * A stream whose tail cannot be rewritten is discarded instead (its cursor to EOF, recorded as `lastLoss`), never left
 * raw. Put off (`nativeRewriteOwed`) while this process forwards the session: the tick acknowledges offsets of the file as
 * it read it. Skipped in the local spool while the session has a move marker (the move reduces as it
 * copies). Mutates `status` only; the
 * caller writes it. Caller holds the session lock.
 */
export async function reduceUnforwardedNativeLocked(sessionId: string, status: SessionStatus): Promise<void> {
  if (forwarding.has(statusFile(sessionId))) {
    status.nativeRewriteOwed = true;
    return;
  }
  delete status.nativeRewriteOwed;
  // A move in flight holds byte offsets into these files: shortening them would leave its marker and cursors past EOF.
  // Nothing raw is lost by waiting: the move reduces by the session's decision as it copies (`copy` re-reads `reduction`).
  // Only the local spool is moved: a marker left in the folder says nothing of the same session id in the proxy's spool.
  if (spoolBaseRoot() === localSpoolRoot() && (await moveMarkerExists(sessionId))) {
    logger.debug('[otlp-spool] native tail not rewritten: a move of the session is in flight', ...sanitizeLogArgs({ sessionId }));
    return;
  }
  const lock = await acquireForwardLock(sessionId, { mode: 'try' }).catch(() => null);
  try {
    for (const stream of OTEL_NATIVE_STREAMS) {
      try {
        await reduceStreamTail(sessionId, stream, status);
      } catch (err) {
        const size = await stat(streamFile(sessionId, stream)).then((info) => info.size, () => status.cursors[stream]);
        const bytes = Math.max(0, size - status.cursors[stream]);
        status.cursors[stream] = Math.max(size, status.cursors[stream]);
        status.lastLoss = { reason: 'native_unreduced_discard', at: Date.now(), bytes, stream };
        logger.warn('[otlp-spool] unforwarded native telemetry not reduced; discarded', ...sanitizeLogArgs({ sessionId, stream, bytes, err: getErrorMessage(err) }));
      }
    }
  } finally {
    await lock?.release();
  }
}

/** This process starts forwarding the session: until `endNativeForward`, a rewrite of its native tail is put off. */
export function beginNativeForward(sessionId: string): void {
  forwarding.add(statusFile(sessionId));
}

/**
 * This process stopped forwarding the session: runs the rewrite put off meanwhile (or by a tick that crashed), now that
 * every acknowledged offset is on the status. Never throws; a rewrite that fails to be recorded stays owed for the next
 * tick. The caller still holds the forward lock. Takes the session lock: never call while holding it.
 */
export async function endNativeForward(sessionId: string): Promise<void> {
  try {
    await withSessionLock(sessionId, async () => {
      forwarding.delete(statusFile(sessionId));
      const status = await readStatus(sessionId);
      if (!status?.nativeRewriteOwed) return;
      await reduceUnforwardedNativeLocked(sessionId, status);
      await writeStatus(sessionId, status);
    });
  } catch (err) {
    logger.warn('[otlp-spool] native tail not rewritten after the send; retried by the next tick', ...sanitizeLogArgs({ sessionId, err: getErrorMessage(err) }));
  }
}
