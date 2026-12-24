import { appendFile, copyFile, mkdir, readFile, stat, truncate, unlink } from 'node:fs/promises';
import { renameWithRetry } from '@/utils/atomic-write.js';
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
import { reductionDecided, scanHookReduction } from './reduction-scan.js';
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
 * The reduction decision native telemetry is stored and sent under. `on`: a hook stamped it. `off`: the session's hooks were
 * scanned for the stamp (or the hold settled) and none had it. `unbound`: no hook has decided yet. A session whose hooks
 * were scanned for a project only (an older CLI) has them read for the stamp here, once; `status` is written when that
 * changes it. Caller holds the session lock.
 */
export async function nativeDecisionLocked(sessionId: string, status: SessionStatus): Promise<'on' | 'off' | 'unbound'> {
  if (status.projectScanned && !reductionDecided(status) && (await scanHookReduction(sessionId, status))) {
    if (status.reduction) await reduceUnforwardedNativeLocked(sessionId, status);
    await writeStatus(sessionId, status);
  }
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

const NEWLINE = 0x0a;

/**
 * The unforwarded tail of a JSON stream, reduced with every line end left at its offset: a reduced line is padded with spaces
 * to its old length. A process that read the tail before the rewrite acknowledges offsets of the file as it was, so its
 * cursor still lands on a line start. A line that grew (a placeholder may be longer than a short value) moves to the end:
 * such a sender may repeat it, never skip it. The place of a moved line, or of one that cannot be reduced, becomes leading
 * spaces of the next line, because the forwarders do not count a blank line in their offsets.
 */
function reduceTailInPlace(tail: Buffer): Buffer {
  const out: Buffer[] = [];
  let blank = 0;
  let moved = '';
  for (let start = 0; start < tail.length; ) {
    const newline = tail.indexOf(NEWLINE, start);
    const end = newline < 0 ? tail.length : newline;
    const next = newline < 0 ? end : end + 1;
    const reduced = reduceOtlpJsonRecord(tail.toString('utf8', start, end));
    const spare = reduced === undefined ? -1 : end - start - Buffer.byteLength(reduced);
    if (newline >= 0 && spare >= 0) {
      out.push(Buffer.from(' '.repeat(blank) + reduced + ' '.repeat(spare) + '\n'));
      blank = 0;
    } else {
      blank += next - start;
      if (reduced === undefined) logger.debug('[otlp-spool] unreducible native record dropped from the stored tail');
      else moved += reduced + '\n';
    }
    start = next;
  }
  if (moved.length > 0) out.push(Buffer.from(' '.repeat(blank) + moved));
  return Buffer.concat(out);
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

    const decision = await nativeDecisionLocked(sessionId, status);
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

  let decision = await nativeDecisionLocked(sessionId, status);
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

  return settleReductionLocked(sessionId, status, 'no hook settled the reduction decision within the hold window; settled without one');
}

async function settleReductionLocked(sessionId: string, status: SessionStatus, logLine: string): Promise<'on' | 'off'> {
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
  logger.warn(`[otlp-spool] ${logLine}`, ...sanitizeLogArgs({ sessionId, reduction: reduce ? 'on' : 'off' }));
  return reduce ? 'on' : 'off';
}

/**
 * Settles an undecided reduction decision now, without a hook, as an expired wait does (fail-closed). For a destination
 * that tracks every session, whose sessions may have no hook at all. Mutates and persists `status` only when it settled
 * something; true then. A session a hook already decided or scanned is left alone. Caller holds the session lock.
 */
export async function settleReductionNowLocked(sessionId: string, status: SessionStatus): Promise<boolean> {
  if (status.reduction || status.projectScanned || status.reductionSettled) return false;
  await settleReductionLocked(sessionId, status, 'the destination tracks every session: reduction decision settled without a hook');
  return true;
}

/**
 * Fits the offsets a status keeps into a rewritten stream (the end of a failing range, the size at the last SessionEnd) to
 * its new end: line ends inside the tail did not move, so only an offset at the old end `from`, or past the new end `to`,
 * changes. Left as it was, a retention expiry would put the cursor past the file.
 */
function fitTailOffsets(status: SessionStatus, stream: OtelStream | OtelJsonStream, from: number, to: number): void {
  const fit = (offset: number): number => (offset >= from ? to : Math.min(offset, to));
  const failing = status.delivery?.[stream];
  if (failing) {
    failing.end = fit(failing.end);
    if (failing.end <= failing.cursor) delete status.delivery![stream]; // nothing of the failing range is left
    if (Object.keys(status.delivery!).length === 0) delete status.delivery;
  }
  const ended = status.endedSizes?.[stream];
  if (ended !== undefined) status.endedSizes![stream] = fit(ended);
}

/**
 * Replaces the unforwarded tail of one native stream (the bytes past `cursor`) as the decision `on` stores it: JSON lines
 * reduced in place (`reduceTailInPlace`), protobuf dropped (truncated to the cursor; no protobuf is stored again under
 * `on`). The forwarded prefix is kept byte for byte. JSON is rewritten through a temporary copy renamed over the stream
 * file, so a crash leaves either the old file or the new one; a tail that is reduced already is left alone. Mutates `status`
 * only. Caller holds the session lock.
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
    fitTailOffsets(status, stream, size, cursor);
    noteProtobufDropped();
    return;
  }
  // Throws when the tail cannot be read whole: taken for empty, its records would be removed with no loss recorded.
  const stored = await readExactRange(sessionId, stream, cursor, size);
  let reduced = reduceTailInPlace(stored);
  if (reduced.equals(stored)) return;
  const temp = path + REDUCING_EXT; // as `reducingFile`, through the same `streamFile`
  try {
    await copyFile(path, temp);
    // Bytes appended to the stream file since it was read are reduced and carried over, never dropped (a few passes).
    for (let pass = 0; pass < 4; pass += 1) {
      const now = (await stat(path)).size;
      if (now > size) {
        reduced = reduceTailInPlace(await readExactRange(sessionId, stream, cursor, now));
        size = now;
      } else if (pass > 0) break;
      await truncate(temp, cursor);
      await appendFile(temp, reduced, { mode: 0o600 });
    }
    await renameWithRetry(temp, path);
    fitTailOffsets(status, stream, size, cursor + reduced.length);
  } catch (err) {
    await unlink(temp).catch(() => undefined);
    throw err;
  }
}

/**
 * Reduces the native data of a session that is stored raw and not forwarded yet (EPMCDME-19136), so that an older CLI finds
 * none of it in a stream file: when a hook turns the decision from off to on, and at the end of this version's tick for a
 * reduced session whose status does not say it was done (`nativeTailReduced`): stored before the update, or by a CLI that
 * turned reduction on without this. Runs before the status with `reduction` is written, so a crash repeats it with the
 * retried hooks batch; reducing a reduced record gives it back unchanged.
 *
 * The cross-process forward lock is taken when free, so no older tick starts mid-rewrite. While another process holds it the
 * rewrite runs all the same: what that process has not read yet must not leave raw, and the offsets it acknowledges stay
 * valid (`reduceTailInPlace`). A stream whose tail cannot be rewritten is discarded instead (its cursor to EOF, recorded as
 * `lastLoss`), never left raw. Put off while this process forwards the session (`endNativeForward` runs it). Skipped in the
 * local spool while the session has a move marker (the move reduces as it copies). Mutates `status` only; the caller writes
 * it. Caller holds the session lock.
 */
export async function reduceUnforwardedNativeLocked(sessionId: string, status: SessionStatus): Promise<void> {
  delete status.nativeTailReduced;
  if (forwarding.has(statusFile(sessionId))) return;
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
    status.nativeTailReduced = true;
  } finally {
    await lock?.release();
  }
}

/** This process starts forwarding the session: until `endNativeForward`, a rewrite of its native tail is put off. */
export function beginNativeForward(sessionId: string): void {
  forwarding.add(statusFile(sessionId));
}

/**
 * This process stopped forwarding the session: the native tail of a reduced session is rewritten now, unless the status says
 * it was (`nativeTailReduced`), when every acknowledged offset is on the status. That covers a rewrite put off meanwhile or
 * by a tick that crashed, and the first tick of this version over what an older CLI stored. Never throws; a rewrite that
 * fails to be recorded is repeated by the next tick. The caller still holds the forward lock. Takes the session lock: never
 * call while holding it.
 */
export async function endNativeForward(sessionId: string): Promise<void> {
  try {
    await withSessionLock(sessionId, async () => {
      forwarding.delete(statusFile(sessionId));
      const status = await readStatus(sessionId);
      // The decision, not the bare field: the hooks of a session on hold may never have been read for the stamp.
      if (!status || (await nativeDecisionLocked(sessionId, status)) !== 'on' || status.nativeTailReduced) return;
      await reduceUnforwardedNativeLocked(sessionId, status);
      await writeStatus(sessionId, status);
    });
  } catch (err) {
    logger.warn('[otlp-spool] native tail not rewritten after the send; retried by the next tick', ...sanitizeLogArgs({ sessionId, err: getErrorMessage(err) }));
  }
}
