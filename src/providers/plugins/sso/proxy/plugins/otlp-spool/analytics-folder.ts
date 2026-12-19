/**
 * The move into the analytics folder: a session past its grace leaves the local spool for the analytics folder, its hook
 * events as OTLP hook records and its JSON telemetry as it came (reduced by the native keep-list when the session's hooks
 * bound reduction on, as the forwarder sends it), every line carrying its line id — the folder file's
 * name and a hash of the spool line, the same at every move of that line. A move is written down first
 * (`<sessionId>.moving` in the folder), so a move cut at any step repeats to the same files. The folder is only
 * appended to.
 */
import { appendFile, mkdir, readFile, readdir, stat, truncate, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { getErrorMessage } from '@/utils/errors.js';
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import { writeJsonFileAtomic } from '@/utils/atomic-write.js';
import { getCodemiePath } from '@/utils/paths.js';
import { acquirePidLock } from '@/utils/pid-lock.js';
import { forEachChunk } from '@/utils/line-chunks.js';
import {
  FOLDER_STREAMS,
  MOVING_SUFFIX,
  analyticsFolderRoot,
  ensureAnalyticsFolder,
  folderFileName,
  type FolderStream,
} from './analytics-folder-paths.js';
import { isSessionExcluded } from '@/agents/core/analytics-exclusion-mark.js';
import { encodeHookRecord, addLineId, decodeHookRecord, hookRecordEventId, lineIdOf, parseHookEnvelope } from './hook-record-format.js';
import { OTEL_STREAMS, SPOOL_STREAMS, listSessionIds, streamFile, withSpoolRoot } from './spool-paths.js';
import { withSessionLock } from './session-lock.js';
import { createStatus, readStatus, writeStatus, type SessionStatus } from './session-status.js';
import { isSessionDrained, lastActivityMs, readSpoolState, type SpoolState } from './spool-state.js';
import { readHookReduction } from './spool-files.js';
import { holdOrSettleReductionLocked, settleHeldNativeSafelyLocked } from './native-telemetry.js';
import { deleteSession, isPastGrace } from './sweep.js';
import { reduceOtlpJsonRecord } from './otlp-json-reduction.js';

/** The spool streams a move copies, each into its folder stream; the `.bin` streams are not copied. */
const MOVED_STREAMS = ['hooks', 'logsJson', 'metricsJson', 'tracesJson'] as const;
type MovedStream = (typeof MOVED_STREAMS)[number];
const FOLDER_STREAM_OF: Record<MovedStream, FolderStream> = {
  hooks: 'hooks',
  logsJson: 'logs',
  metricsJson: 'metrics',
  tracesJson: 'traces',
};

/** A move written down before its first write to the folder. */
interface MoveMarker {
  /** Each folder file's size before the move (0 when absent): a repeated move starts by cutting it back to this. */
  lengths: Record<string, number>;
  /** The spool byte range a move copies of each stream: `[from, upto)`. */
  from: Record<MovedStream, number>;
  upto: Record<MovedStream, number>;
  /** The time of an event whose own `timestamp` does not parse. */
  nowMs: number;
  /** The session's hooks bound reduction on (EPMCDME-17748): its JSON telemetry is reduced as it is copied. */
  reduced?: boolean;
}

let sweeping = false;

const markerPath = (sessionId: string): string => join(analyticsFolderRoot(), sessionId + MOVING_SUFFIX);
const folderPath = (sessionId: string, stream: FolderStream): string =>
  join(analyticsFolderRoot(), folderFileName(sessionId, stream));

async function fileSize(path: string): Promise<number> {
  try {
    return (await stat(path)).size;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw err;
  }
}

/** Session ids with a move marker in the folder; none when the folder is missing. */
export async function markedSessionIds(): Promise<string[]> {
  let entries: string[];
  try {
    entries = await readdir(analyticsFolderRoot());
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  return entries
    .filter((name) => name.length > MOVING_SUFFIX.length && name.endsWith(MOVING_SUFFIX))
    .map((name) => name.slice(0, -MOVING_SUFFIX.length));
}

/** A marker file whose content does not parse or does not have the marker's shape. */
class NotAMarkerError extends Error {}

const isSize = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/** An object whose values are all sizes: non-negative integers. */
const isSizeRecord = (value: unknown): value is Record<string, number> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && Object.values(value).every(isSize);

const isStreamRange = (value: unknown): value is Record<MovedStream, number> =>
  isSizeRecord(value) && MOVED_STREAMS.every((stream) => isSize(value[stream]));

/** A size for the folder file of every stream of the session. */
const hasFolderLengths = (value: Record<string, number>, sessionId: string): boolean =>
  FOLDER_STREAMS.every((stream) => isSize(value[folderFileName(sessionId, stream)]));

/**
 * The session's marker; a read error is thrown as it is, content that is no marker — a length missing for a folder
 * file included — as a `NotAMarkerError`.
 */
async function readMarker(sessionId: string): Promise<MoveMarker> {
  const raw = await readFile(markerPath(sessionId), 'utf-8');
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new NotAMarkerError(`the move marker of ${sessionId} does not parse`);
  }
  const marker = value as Partial<MoveMarker> | null;
  if (
    typeof marker !== 'object' || marker === null ||
    !isSizeRecord(marker.lengths) || !hasFolderLengths(marker.lengths, sessionId) ||
    !isStreamRange(marker.from) || !isStreamRange(marker.upto) ||
    !Number.isFinite(marker.nowMs)
  ) {
    throw new NotAMarkerError(`the move marker of ${sessionId} is not a move marker`);
  }
  return marker as MoveMarker;
}

/**
 * Cuts each folder file of the session back to its length in the marker; a file not longer than that, or gone, is
 * left as it is.
 */
async function cutToLengths(sessionId: string, marker: MoveMarker): Promise<void> {
  for (const stream of FOLDER_STREAMS) {
    const length = marker.lengths[folderFileName(sessionId, stream)];
    const path = folderPath(sessionId, stream);
    if ((await fileSize(path)) > length) await truncate(path, length);
  }
}

/** The `event_id`s of the hook records in the first `length` bytes of the folder hooks file. */
async function eventIdsBelow(path: string, length: number): Promise<Set<string>> {
  const ids = new Set<string>();
  await forEachChunk(path, 0, length, async (lines) => {
    for (const line of lines) {
      const id = hookRecordEventId(line);
      if (id !== undefined) ids.add(id);
    }
  });
  return ids;
}

/**
 * Appends one spool stream's `[from, upto)` to its folder file, each line converted by `convert` with its line id; a
 * line `convert` answers `null` for is dropped.
 */
async function copyStream(
  sessionId: string,
  stream: MovedStream,
  marker: MoveMarker,
  convert: (line: string, lineId: string) => string | null
): Promise<void> {
  const folderStream = FOLDER_STREAM_OF[stream];
  const name = folderFileName(sessionId, folderStream);
  const target = folderPath(sessionId, folderStream);
  await forEachChunk(streamFile(sessionId, stream), marker.from[stream], marker.upto[stream], async (lines) => {
    let out = '';
    for (const line of lines) {
      const record = convert(line, lineIdOf(name, line));
      if (record === null) continue;
      out += record + '\n';
    }
    if (out.length > 0) await appendFile(target, out, { mode: 0o600 });
  });
}

/**
 * The copy of a written-down move: the folder files cut back to their lengths, then each stream's range appended.
 * The telemetry streams are appended only when the folder's hooks file holds a hook event once the hooks range is
 * copied, so a session whose hook lines were all dropped leaves nothing in the folder.
 */
async function copy(sessionId: string, marker: MoveMarker): Promise<void> {
  await ensureAnalyticsFolder();
  await cutToLengths(sessionId, marker);

  const hooksName = folderFileName(sessionId, 'hooks');
  const seen = await eventIdsBelow(folderPath(sessionId, 'hooks'), marker.lengths[hooksName]);
  await copyStream(sessionId, 'hooks', marker, (line, lineId) => {
    const envelope = parseHookEnvelope(line);
    if (!envelope) return null;
    const eventId = envelope.event['event_id'];
    if (typeof eventId === 'string') {
      if (seen.has(eventId)) return null;
      seen.add(eventId);
    }
    return encodeHookRecord(envelope.event, {
      ...(envelope.evidenceV === 1 ? { evidenceV: 1 as const } : {}),
      lineId,
      nowMs: marker.nowMs,
    });
  });
  if ((await fileSize(folderPath(sessionId, 'hooks'))) === 0) return;
  // The marker's decision, or the session's now: a stamped hook that arrived after an `off` marker was written turns the move
  // to reduction (the unforwarded tail is not rewritten while a marker exists), and reducing is idempotent. A marker written
  // before it carried the decision takes it from the status alone.
  const reduced = marker.reduced === true || (await readStatus(sessionId))?.reduction === true;
  for (const stream of ['logsJson', 'metricsJson', 'tracesJson'] as const) {
    await copyStream(sessionId, stream, marker, (line, lineId) => {
      if (!reduced) return addLineId(line, lineId);
      // Fail closed, as the forwarder: a record that cannot be reduced is not copied.
      const reducedLine = reduceOtlpJsonRecord(line);
      return reducedLine === undefined ? null : addLineId(reducedLine, lineId);
    });
  }
}

/**
 * The end of a move, under the session lock: each moved stream's cursor at its `upto`, each `.bin` stream's at its
 * size, the marker removed, and the session deleted when nothing new arrived meanwhile.
 */
async function finish(sessionId: string, marker: MoveMarker): Promise<void> {
  await withSessionLock(sessionId, async () => {
    const status = (await readStatus(sessionId)) ?? createStatus();
    // Never past the file as it is now: a cursor beyond EOF would skip what is appended next.
    for (const stream of MOVED_STREAMS) status.cursors[stream] = Math.min(marker.upto[stream], await fileSize(streamFile(sessionId, stream)));
    for (const stream of OTEL_STREAMS) status.cursors[stream] = await fileSize(streamFile(sessionId, stream));
    await writeStatus(sessionId, status);
    await unlink(markerPath(sessionId));
    if (isSessionDrained(await readSpoolState(sessionId, status))) await deleteSession(sessionId);
  });
}

/**
 * The reduction decision of a session about to be moved (EPMCDME-19108). `on` first, so a stamp wins over a later
 * unstamped batch: the status's bound decision, a one-time scan of spool hooks left unscanned (persisted), or the
 * stamp on a hook record already in the folder (native data that arrived after its hooks were moved, the spool status
 * gone with them); the folder is read only when neither of the first two answered. A folder hooks file that cannot be
 * read answers `unbound`, so the session waits in the spool for the next sweep. Then `off` when the hooks were scanned
 * (in local mode, a project bind, or a settled hold) and no folder line failed to decode, or when the folder hooks
 * decoded to records and no line failed to decode, or when the hold settled. Otherwise nothing has decided yet (a
 * folder line that does not decode may have been the stamped one): the bounded hold answers `unbound` until it
 * settles. Caller holds the session lock.
 */
async function folderReductionLocked(
  sessionId: string,
  status: SessionStatus,
  spool: SpoolState,
  now: number
): Promise<'on' | 'off' | 'unbound'> {
  if (status.reduction) return 'on';
  const scanned = Boolean(status.reductionScanned || status.projectScanned || status.reductionSettled);
  if (!scanned && spool.streams.hooks.size > 0) {
    const reduced = await readHookReduction(sessionId);
    if (reduced) status.reduction = true;
    status.reductionScanned = true;
    await writeStatus(sessionId, status);
    if (reduced) return 'on';
  }
  const folder = await readFolderHookFile(sessionId);
  if (folder === 'unreadable') {
    // A read error is no evidence that the folder holds no stamp: never answer `off` on it.
    logger.debug('[analytics-folder] move held: the folder hook records cannot be read', ...sanitizeLogArgs({ sessionId }));
    return 'unbound';
  }
  if (folder.records.some((record) => record['analytics_reduction'] === true)) return 'on';
  // A folder line that does not decode may have been the stamped one, so the scanned flags do not answer `off` over it;
  // only a settled hold does, so a session is not held twice.
  const undecided = folder.undecodable > 0 && !status.reductionSettled;
  if (!undecided && (status.reductionScanned || status.projectScanned || status.reductionSettled)) return 'off';
  if (folder.records.length > 0 && folder.undecodable === 0) return 'off';
  // EPMCDME-19108: nothing decided yet (a folder hooks file with a line that does not decode, which may have been the
  // stamped one). The session is held, bounded like the forwarder's unbound hold, and settled fail-closed past it,
  // never copied unreduced meanwhile.
  return holdOrSettleReductionLocked(sessionId, status, now);
}

/**
 * Persists a move's bound decision on the status the way a hook binds it: `on` as `reduction`, `off` as a scan that found
 * no stamp (only when nothing bound it yet). Answers whether `status` changed.
 */
function bindFolderDecision(status: SessionStatus, decision: 'on' | 'off'): boolean {
  if (decision === 'on') {
    if (status.reduction) return false;
    status.reduction = true;
    return true;
  }
  if (status.reduction || status.reductionScanned || status.projectScanned || status.reductionSettled) return false;
  status.reductionScanned = true;
  return true;
}

/** A session found in the spool with no marker: dropped when excluded, else moved when past its grace. */
async function startMove(sessionId: string): Promise<void> {
  const marker = await withSessionLock(sessionId, async (): Promise<MoveMarker | null> => {
    // Nothing of an excluded session is moved, so what of it arrives is dropped at every sweep, grace or not.
    if (await isSessionExcluded(sessionId)) {
      await deleteSession(sessionId);
      return null;
    }
    const status = (await readStatus(sessionId)) ?? createStatus();
    let spool = await readSpoolState(sessionId, status);
    const activityMs = await lastActivityMs(spool);
    if (activityMs === null || !isPastGrace(status, activityMs)) return null;
    const hooksInFolder = (await fileSize(folderPath(sessionId, 'hooks'))) > 0;
    if (spool.streams.hooks.size === 0 && !hooksInFolder) {
      // A session with no hook event is not kept.
      await deleteSession(sessionId);
      return null;
    }
    const decision = await folderReductionLocked(sessionId, status, spool, Date.now());
    if (decision === 'unbound') {
      // EPMCDME-19108: no marker, the session stays in the spool until a hook decides or the hold settles.
      logger.debug('[analytics-folder] move held: the reduction decision is unbound', ...sanitizeLogArgs({ sessionId }));
      return null;
    }
    // The decision is bound on the status first, so held native telemetry is released under it at once (never raw before
    // the move would reduce it) and becomes part of what is moved.
    if (bindFolderDecision(status, decision)) await writeStatus(sessionId, status);
    await settleHeldNativeSafelyLocked(sessionId, status);
    spool = await readSpoolState(sessionId, status);
    if (spool.heldBytes > 0) {
      // A settle that failed: no move (and no marker) until the held data is released, so the stream keeps its order.
      logger.debug('[analytics-folder] move held: held native telemetry not settled', ...sanitizeLogArgs({ sessionId }));
      return null;
    }
    const lengths: Record<string, number> = {};
    for (const stream of FOLDER_STREAMS) {
      lengths[folderFileName(sessionId, stream)] = await fileSize(folderPath(sessionId, stream));
    }
    const from = {} as Record<MovedStream, number>;
    const upto = {} as Record<MovedStream, number>;
    for (const stream of MOVED_STREAMS) {
      upto[stream] = spool.streams[stream].size;
      from[stream] = Math.min(status.cursors[stream], upto[stream]);
    }
    const written: MoveMarker = { lengths, from, upto, nowMs: spool.streams.hooks.mtimeMs ?? activityMs, reduced: decision === 'on' };
    await writeJsonFileAtomic(markerPath(sessionId), written, { directoryMode: 0o700 });
    return written;
  });
  if (!marker) return;
  await copy(sessionId, marker);
  await finish(sessionId, marker);
}

/**
 * A marker found at a sweep's start: the move repeated from it, or undone when the session left the spool; a session
 * excluded meanwhile is undone and dropped from the spool.
 */
async function resumeMove(sessionId: string): Promise<void> {
  // A marker that does not parse throws here and the session stays where it is: without its lengths a repeated move
  // would write the telemetry streams' lines a second time.
  const marker = await readMarker(sessionId);
  // A spool file shorter than the marker's range (cut since it was written) is copied up to its end, never past it.
  for (const stream of MOVED_STREAMS) {
    const size = await fileSize(streamFile(sessionId, stream));
    marker.upto[stream] = Math.min(marker.upto[stream], size);
    marker.from[stream] = Math.min(marker.from[stream], marker.upto[stream]);
  }
  if (await isSessionExcluded(sessionId)) {
    await cutToLengths(sessionId, marker);
    await withSessionLock(sessionId, () => deleteSession(sessionId));
    await unlink(markerPath(sessionId));
    return;
  }
  const left = await Promise.all(
    SPOOL_STREAMS.map((stream) => stat(streamFile(sessionId, stream)).then(() => true, () => false))
  );
  if (!left.some(Boolean)) {
    await cutToLengths(sessionId, marker);
    await unlink(markerPath(sessionId));
    return;
  }
  await copy(sessionId, marker);
  await finish(sessionId, marker);
}

async function guarded(sessionId: string, step: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    logger.warn(`[analytics-folder] ${step} failed`, ...sanitizeLogArgs({ sessionId, err: getErrorMessage(err) }));
  }
}

/** The lock of a sweep, held across processes: the local daemon's sweep and a `sync run`'s never run at once. */
const sweepLockPath = (): string => getCodemiePath('analytics', 'sweep.lock');

async function sweepOnce(): Promise<void> {
  for (const sessionId of await markedSessionIds()) await guarded(sessionId, 'resume', () => resumeMove(sessionId));
  const marked = new Set(await markedSessionIds());
  for (const sessionId of await listSessionIds()) {
    if (marked.has(sessionId)) continue;
    await guarded(sessionId, 'move', () => startMove(sessionId));
  }
}

/**
 * Moves every session of the spool that is past its grace into the analytics folder; a call while one runs, in this
 * process or another, returns at once. Moves left half-done are finished first. A failure of one session is logged
 * and the sweep goes on. `root` names the spool to sweep (a CLI process passes the local spool's); without it, the
 * process's own spool root.
 */
export async function sweepToFolder(root?: string): Promise<void> {
  if (sweeping) return;
  sweeping = true;
  try {
    await mkdir(dirname(sweepLockPath()), { recursive: true, mode: 0o700 });
    const lock = await acquirePidLock(sweepLockPath(), { mode: 'try' });
    if (!lock) return;
    try {
      await (root === undefined ? sweepOnce() : withSpoolRoot(root, sweepOnce));
    } finally {
      await lock.release();
    }
  } finally {
    sweeping = false;
  }
}

/**
 * Settles every move left half-done, outside a sweep: a move whose session is still in the spool is finished from its
 * marker, one whose session left the spool is undone (the folder files cut back to the marker's lengths), and a
 * marker that cannot be settled — not a marker, or its move failed — is warned of and removed, its session's folder
 * files left as they are. Runs in the spool root of the caller's scope.
 */
export async function resolveMarkers(): Promise<void> {
  for (const sessionId of await markedSessionIds()) {
    try {
      await resumeMove(sessionId);
    } catch (err) {
      logger.warn(
        '[analytics-folder] a move marker that could not be settled was removed',
        ...sanitizeLogArgs({ sessionId, err: err instanceof NotAMarkerError ? 'not a marker' : getErrorMessage(err) })
      );
      await unlink(markerPath(sessionId)).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
    }
  }
}

/**
 * The `type`, `timestamp`, `event_id`, `is_final`, `ended_at` and `analytics_reduction` of each hook record in the
 * session's hooks file of the analytics folder (each of the last four only when the record holds it); a
 * line that does not decode is skipped, a file that is missing or cannot be read answers none. Takes no session lock;
 * never throws.
 */
export async function readFolderHookRecords(sessionId: string): Promise<Record<string, unknown>[]> {
  const folder = await readFolderHookFile(sessionId);
  return folder === 'unreadable' ? [] : folder.records;
}

/** The folder hook file's decoded records and count of non-empty lines that do not decode. */
interface FolderHookFile {
  records: Record<string, unknown>[];
  undecodable: number;
}

/**
 * The session's folder hooks file, decoded: a missing file holds no record, a file that exists but cannot be read
 * answers `unreadable`. Takes no session lock; never throws.
 */
async function readFolderHookFile(sessionId: string): Promise<FolderHookFile | 'unreadable'> {
  let text: string;
  try {
    text = await readFile(folderPath(sessionId, 'hooks'), 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { records: [], undecodable: 0 };
    logger.debug('[analytics-folder] folder hook records not read', ...sanitizeLogArgs({ sessionId, err: getErrorMessage(err) }));
    return 'unreadable';
  }
  const folder: FolderHookFile = { records: [], undecodable: 0 };
  for (const line of text.split('\n')) {
    if (line.trim().length === 0) continue;
    const record = decodeHookRecord(line);
    if (record) folder.records.push(record);
    else folder.undecodable += 1;
  }
  return folder;
}
