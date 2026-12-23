import { appendFile, mkdir, stat } from 'node:fs/promises';
import { getErrorMessage } from '@/utils/errors.js';
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import { OTEL_STREAMS, OTEL_JSON_STREAMS, SPOOL_STREAMS, spoolRoot, streamFile, type SpoolStream } from './spool-paths.js';
import { withSessionLock } from './session-lock.js';
import { MAX_AGE_SEGMENTS, createStatus, pendingIsCarriedOnly, readStatus, stampReasonToken, writeStatus, type HoldScope, type SessionStatus } from './session-status.js';
import { heldRetentionMs, hooksOnlyForwardAllowed } from './spool-config.js';
import {
  applyProjectDecision,
  decideProject,
  evaluateProjectPolicy,
  holdOrLose,
  hookRecordIsProject,
  type HoldReason,
  type LossReason,
  type SessionPolicy,
  type StreamPolicy,
} from './session-project.js';
import { readOrCreateEpoch } from './epoch.js';
import { sessionCollection } from './session-destination.js';
import { isReductionOn, readOptedInProjects } from '@/utils/analytics-reduction-setting.js';
import { warnConflictStarted, warnDiscardOnce, warnNoProjectDiscardOnce } from './spool-warnings.js';
import { fileExists, hooksFileState, readHookProjectNames, readHookReduction, readRange } from './spool-files.js';

export { forwarderIdentity, pendingHooksMarkedLocked } from './spool-evidence.js';

const NEWLINE = 0x0a;

/* ------------------------------------------------------- unlocked internals --- */
// These assume the caller already holds the session lock.

/**
 * Legacy recovery: scan the hooks already on disk once and bind or conflict.
 * Mutates `status` only (caller holds the lock and does the single write).
 */
export async function resolveLegacyProjectLocked(
  sessionId: string,
  status: SessionStatus
): Promise<void> {
  const hadConflict = Boolean(status.projectConflict);
  applyProjectDecision(status, decideProject(await readHookProjectNames(sessionId), status));
  if (await readHookReduction(sessionId)) status.reduction = true;
  status.projectScanned = true;
  if (!hadConflict && status.projectConflict) warnConflictStarted(sessionId, status);
}

/**
 * Drop the unsent backlog of `streams` locally: their cursors to EOF. Frees no disk — the sweeper
 * removes the files once the session is drained and idle. Mutates `status` only.
 */
export async function discardBacklogLocked(
  sessionId: string,
  status: SessionStatus,
  streams: readonly SpoolStream[] = SPOOL_STREAMS
): Promise<{ changed: boolean; bytes: number }> {
  let bytes = 0;
  for (const stream of streams) {
    try {
      const { size } = await stat(streamFile(sessionId, stream));
      if (size > status.cursors[stream]) {
        bytes += size - status.cursors[stream];
        status.cursors[stream] = size;
      }
    } catch {
      // missing file: nothing to discard
    }
  }
  return { changed: bytes > 0, bytes };
}

/**
 * A hold that reached its retention bound: drop the held backlog of `streams` with a named, visible
 * loss reason (persisted as `lastLoss`, logged). Never silent. Mutates `status` only; caller writes.
 */
export async function recordLossLocked(
  sessionId: string,
  status: SessionStatus,
  reason: LossReason,
  streams: readonly SpoolStream[] = SPOOL_STREAMS,
  now: number = Date.now()
): Promise<number> {
  const { bytes } = await discardBacklogLocked(sessionId, status, streams);
  status.lastLoss = { reason, at: now, bytes };
  logger.warn('[otlp-spool] held analytics dropped at the retention bound', ...sanitizeLogArgs({ sessionId, reason, bytes }));
  return bytes;
}

/**
 * A hook that could not stamp dropped `events` events of this session (no durable record, so nothing
 * was spooled): make it visible as `stampLoss` instead of a warning in a hook process nobody reads.
 * The specific bounded reason is kept; `lastLoss` (retention/delivery evidence) is never touched. The
 * epoch exists before the status is first created, so a fresh OTLP-only session is never pre-epoch legacy.
 */
export async function recordStampLoss(sessionId: string, reason: string, events: number, now: number = Date.now()): Promise<void> {
  const named = stampReasonToken(reason);
  await withSessionLock(sessionId, async () => {
    await readOrCreateEpoch();
    const status = (await readStatus(sessionId)) ?? createStatus();
    status.stampLoss = { reason: named, at: now, events };
    await writeStatus(sessionId, status);
    logger.warn('[otlp-spool] hook events dropped: evidence record unavailable', ...sanitizeLogArgs({ sessionId, reason, events }));
  });
}

/**
 * Head-of-line hold of one stream (a proof hold past the verified prefix, Task 13). Persists the
 * first-hold time; `null` clears it. Past `heldRetentionMs` the stream's held backlog is dropped
 * with the hold's reason (recorded loss). Takes the session lock: never call while holding it.
 */
export async function noteStreamHold(
  sessionId: string,
  stream: SpoolStream,
  reason: HoldReason | null,
  now: number = Date.now()
): Promise<'held' | 'lost' | 'clear'> {
  return withSessionLock(sessionId, async () => {
    const status = await readStatus(sessionId);
    if (!status) return 'clear';
    const previous = status.holds?.[stream];
    if (reason === null) {
      if (!previous) return 'clear';
      clearHold(status, stream);
      await writeStatus(sessionId, status);
      return 'clear';
    }
    const decision = holdOrLose(reason, previous?.since, now, heldRetentionMs());
    if (decision.action === 'lose') {
      clearHold(status, stream);
      await recordLossLocked(sessionId, status, decision.reason, [stream], now);
    } else {
      status.holds = { ...status.holds, [stream]: { reason, since: previous?.since ?? now } };
    }
    await writeStatus(sessionId, status);
    return decision.action === 'lose' ? 'lost' : 'held';
  });
}

/** Remove one hold; drops the empty `holds` object. */
export function clearHold(status: SessionStatus, scope: HoldScope): void {
  if (!status.holds?.[scope]) return;
  delete status.holds[scope];
  if (Object.keys(status.holds).length === 0) delete status.holds;
}

/**
 * The one place that applies the project policy, for the tick and for the snapshots. Caller holds
 * the lock. Runs the one-time legacy scan, evaluates `evaluateProjectPolicy`, executes every discard
 * it demands and persists the status once when anything changed. A discard for want of a project is
 * recorded as `lastLoss` (`no_project`) and warned once per session; a conflict discard is recorded as
 * `lastLoss` (`project_conflict_discard`) and also warned once per session.
 */
export async function applyProjectPolicyLocked(
  sessionId: string,
  status: SessionStatus
): Promise<SessionPolicy> {
  const hooks = await hooksFileState(sessionId);
  let dirty = false;
  if (!status.projectScanned && hooks.exists) {
    await resolveLegacyProjectLocked(sessionId, status);
    dirty = true;
  }

  const policy = evaluateProjectPolicy(status, {
    hooksSize: hooks.size,
    hooksOnlyAllowed: hooksOnlyForwardAllowed(),
    unboundSends: (await sessionCollection(sessionId)) === 'ingest',
  });

  let hooksBytes = 0;
  let otelBytes = 0;
  if (policy.hooks.kind === 'discard') {
    const result = await discardBacklogLocked(sessionId, status, ['hooks']);
    hooksBytes = result.bytes;
    dirty ||= result.changed;
  }
  let otelStream: SpoolStream | undefined;
  if (policy.otel.kind === 'discard') {
    for (const stream of [...OTEL_STREAMS, ...OTEL_JSON_STREAMS]) {
      const result = await discardBacklogLocked(sessionId, status, [stream]);
      otelBytes += result.bytes;
      if (result.changed) otelStream ??= stream;
      dirty ||= result.changed;
    }
  }
  const discardedBytes = hooksBytes + otelBytes;
  const lossReason = policy.state === 'unbound' ? 'no_project' : policy.state === 'conflict' ? 'project_conflict_discard' : undefined;
  if (lossReason && discardedBytes > 0) {
    status.lastLoss = {
      reason: lossReason,
      at: Date.now(),
      bytes: discardedBytes,
      stream: hooksBytes > 0 ? 'hooks' : otelStream,
    };
  }

  if (dirty) {
    await writeStatus(sessionId, status);
  }
  if (hooksBytes > 0 || otelBytes > 0) {
    logger.debug(
      '[otlp-spool] discarded unsent backlog: session project is not sendable',
      ...sanitizeLogArgs({ sessionId, state: policy.state })
    );
    if (policy.state === 'conflict') {
      warnDiscardOnce(sessionId, { sessionId, reason: policy.reason ?? 'none', hooksBytes, otelBytes });
    }
    if (policy.state === 'unbound') {
      warnNoProjectDiscardOnce(sessionId, { sessionId, hooksBytes, otelBytes });
    }
  }
  return policy;
}

type SendPolicy = Extract<StreamPolicy, { kind: 'send' }>;

/** Snapshot-side gate for one stream. Caller holds the lock. `null`: nothing may be sent. */
async function gateStreamLocked(
  sessionId: string,
  status: SessionStatus,
  stream: SpoolStream
): Promise<SendPolicy | null> {
  const policy = await applyProjectPolicyLocked(sessionId, status);
  const streamPolicy = stream === 'hooks' ? policy.hooks : policy.otel;
  return streamPolicy.kind === 'send' ? streamPolicy : null;
}

/**
 * Locked re-check right before a request: the policy still lets `stream` go out under `project`,
 * the exact byte range that was snapshotted is still the next one to send, and the payload that was
 * built from it was built under the same rule the policy applies now. A snapshot of a bound session
 * is unfiltered (blank-named hooks included), so it is stale once a conflict seals the session:
 * `filtered` must match what the policy demands now, otherwise nothing is sent, the cursor stays and
 * the next tick re-snapshots through the filter. Pure read; a sealed session answers true for its
 * filtered hooks prefix only, never for an OTLP stream.
 */
export async function isSendAllowed(
  sessionId: string,
  stream: SpoolStream,
  project: string,
  range: { cursor: number; end: number; filtered: boolean }
): Promise<boolean> {
  return withSessionLock(sessionId, async () => {
    const status = await readStatus(sessionId);
    if (!status) return false;
    const hooks = await hooksFileState(sessionId);
    const policy = evaluateProjectPolicy(status, {
      hooksSize: hooks.size,
      hooksOnlyAllowed: hooksOnlyForwardAllowed(),
      unboundSends: (await sessionCollection(sessionId)) === 'ingest',
    });
    const streamPolicy = stream === 'hooks' ? policy.hooks : policy.otel;
    if (streamPolicy.kind !== 'send' || streamPolicy.project.toLowerCase() !== project.toLowerCase()) {
      return false;
    }
    if (status.cursors[stream] !== range.cursor) return false;
    if (Boolean(streamPolicy.onlyProject) !== range.filtered) return false;
    return streamPolicy.limit === undefined || range.end <= streamPolicy.limit;
  });
}

/* --------------------------------------------------------------- producers --- */

interface AppendSpoolOptions {
  /**
   * Hooks only: retain the original owner-pending age. If the range cannot stay at the head
   * of the queue or the age-segment limit is reached, the append returns false for retry.
   */
  carriedSince?: number;
  /** Skip the append if this check, evaluated under the session lock, returns true. */
  skipIf?: () => Promise<boolean>;
  /**
   * Hooks only: a hook of this batch stamped `analytics_reduction: true`; bound to the session beside its project, or,
   * when the append names no project (local mode, EPMCDME-19108), bound alone with `reductionScanned`.
   */
  reduced?: boolean;
}

/**
 * Append spool bytes and make the session discoverable.
 *
 * Holds the session lock so an append can never interleave with a forwarder
 * snapshot (torn record), a cursor advance, or a sweep deletion.
 */
export async function appendSpool(
  sessionId: string,
  stream: SpoolStream,
  data: string | Buffer,
  projectNames?: string[],
  { carriedSince, skipIf, reduced }: AppendSpoolOptions = {}
): Promise<boolean> {
  let appended = true;
  await withSessionLock(sessionId, async () => {
    if (skipIf && (await skipIf())) {
      appended = false;
      return;
    }
    // The epoch exists before this version writes any session status: a new session is never pre-epoch.
    await readOrCreateEpoch();
    await mkdir(spoolRoot(), { recursive: true, mode: 0o700 });

    const path = streamFile(sessionId, stream);
    const exists = await fileExists(path);
    const recreated = !exists;

    if (stream === 'hooks' && projectNames) {
      // Observe and decide in the same critical section as the append. The status is
      // written BEFORE the bytes: a failed append leaves a conservative status and
      // the hook client retries the same batch.
      const status = (await readStatus(sessionId)) ?? createStatus();
      // The exact end of everything written so far: the end of the sealed prefix if this batch conflicts.
      const sizeBefore = exists ? (await stat(path)).size : 0;
      // Age ranges describe offsets of the current incarnation, and only bytes that exist: a crashed append leaves a range
      // past EOF, which must never age bytes written later.
      const cursor = recreated ? 0 : status.cursors.hooks;
      const live = (recreated ? [] : status.carriedAge?.hooks ?? [])
        .map((seg) => ({ ...seg, end: Math.min(seg.end, sizeBefore) }))
        .filter((seg) => seg.end > seg.start && seg.end > cursor);
      if (carriedSince !== undefined) {
        if (live.length >= MAX_AGE_SEGMENTS || !pendingIsCarriedOnly({ ...status, cursors: { ...status.cursors, hooks: cursor }, carriedAge: { hooks: live } }, sizeBefore)) {
          appended = false;
          return;
        }
        live.push({ start: sizeBefore, end: sizeBefore + Buffer.byteLength(data), since: Math.min(carriedSince, Date.now()) });
      }
      if (live.length > 0) status.carriedAge = { ...status.carriedAge, hooks: live };
      else if (status.carriedAge) delete status.carriedAge.hooks;
      if (status.carriedAge && Object.keys(status.carriedAge).length === 0) delete status.carriedAge;
      if (!status.projectScanned) {
        if (exists) {
          await resolveLegacyProjectLocked(sessionId, status);
        } else {
          status.projectScanned = true;
        }
      }
      const hadConflict = Boolean(status.projectConflict);
      applyProjectDecision(status, decideProject(projectNames, status), sizeBefore);
      if (reduced) status.reduction = true;
      if (recreated) {
        // A new file is a new incarnation: a seal of the old one must not point into it.
        status.cursors.hooks = 0;
        delete status.projectSeal;
      }
      await writeStatus(sessionId, status);
      if (!hadConflict && status.projectConflict) warnConflictStarted(sessionId, status);
      await appendFile(path, data, { mode: 0o600 });
      return;
    }

    if (stream === 'hooks') {
      // Every hooks append that names no project (EPMCDME-19108): local mode, and daemon-side producers such as the
      // Copilot usage enrichment. No project is bound, but the reduction decision is, in the same critical section and
      // with the status written before the bytes, as above.
      const status = (await readStatus(sessionId)) ?? createStatus();
      // A hooks file left by a daemon that did not bind the decision here: its stamps are read once. A file that cannot
      // be read does not fail the append; it stays unscanned, so a later append (or the folder move) reads it again.
      let scanned = true;
      if (!status.reductionScanned && exists) {
        try {
          if (await readHookReduction(sessionId)) status.reduction = true;
        } catch (err) {
          scanned = false;
          logger.debug('[otlp-spool] hooks file not scanned for the reduction stamp', ...sanitizeLogArgs({ sessionId, err: getErrorMessage(err) }));
        }
      }
      if (reduced) status.reduction = true;
      if (scanned) status.reductionScanned = true;
      if (recreated) status.cursors.hooks = 0;
      await writeStatus(sessionId, status);
      await appendFile(path, data, { mode: 0o600 });
      return;
    }

    await appendFile(path, data, { mode: 0o600 });

    const status = await readStatus(sessionId);
    if (!status) {
      await writeStatus(sessionId, createStatus());
      return;
    }
    // A recreated file restarts at offset 0, so a cursor left over from a swept
    // (or partially deleted) session would otherwise skip these bytes forever.
    if (recreated && status.cursors[stream] !== 0) {
      status.cursors[stream] = 0;
      await writeStatus(sessionId, status);
    }
  });
  return appended;
}

/* --------------------------------------------------------------- consumers --- */

/**
 * The session's reduction decision as a snapshot reports it (EPMCDME-17748). `on`: a hook stamped it. Absent (`off`): the
 * session's hooks were scanned and none did, so it is sent exactly as on `main`. `unbound`: no hook has been scanned yet (an
 * evidence session whose hooks have not arrived), so the decision may still come; nothing may leave until it does.
 *
 * The unbound hold is bounded like every other hold: the first snapshot that finds it records `unboundSince`, and past
 * `heldRetentionMs()` with still no hook (hook not installed, failed or crashed) the decision is settled without one.
 * There is no project to read here, so it settles fail-closed: on when the global setting is on, any project opted in
 * or the opted-in list is unreadable; otherwise off, as on `main`. Caller holds the session lock.
 *
 * The hold applies even when nothing on this machine turns reduction on: a project's committed
 * `.codemie/codemie-cli.config.json` can, and only the session's hook reads it (`docs/ARCHITECTURE-OTLP-PLUGIN.md`,
 * "One decision per session"). Settling early would send a late-hooked session's native data unreduced.
 */
async function reductionFieldLocked(sessionId: string, status: SessionStatus, now: number = Date.now()): Promise<{ reduction?: 'on' | 'unbound' }> {
  if (status.reduction) return { reduction: 'on' };
  if (status.projectScanned || status.reductionSettled) return {};
  const decision = await holdOrSettleReductionLocked(sessionId, status, now);
  return decision === 'off' ? {} : { reduction: decision };
}

/**
 * The bounded hold of a session whose reduction decision is still unbound, shared by the forwarder's snapshots and the
 * analytics folder move (EPMCDME-19108). The first call records `unboundSince` and answers `unbound`; past
 * `heldRetentionMs()` the decision is settled fail-closed (see `reductionFieldLocked`), persisted as `reductionSettled`
 * and answered `on` or `off`. Caller holds the session lock and has already found no bound decision.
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

/**
 * Settles an undecided reduction decision now, without a hook, as an expired wait does (fail-closed, see
 * `reductionFieldLocked`). For a destination that tracks every session, whose sessions may have no hook at all.
 * Mutates and persists `status` only when it settled something; true then. A session a hook already decided or scanned
 * is left alone. Caller holds the session lock.
 */
export async function settleReductionNowLocked(sessionId: string, status: SessionStatus): Promise<boolean> {
  if (status.reduction || status.projectScanned || status.reductionSettled) return false;
  await settleReductionLocked(sessionId, status, 'the destination tracks every session: reduction decision settled without a hook');
  return true;
}

async function settleReductionLocked(sessionId: string, status: SessionStatus, logLine: string): Promise<'on' | 'off'> {
  const optedIn = await readOptedInProjects();
  const reduce = optedIn === 'unreadable' || optedIn.length > 0 || (await isReductionOn({ configDirs: [] }));
  status.reductionSettled = true;
  if (reduce) status.reduction = true;
  delete status.unboundSince;
  await writeStatus(sessionId, status);
  logger.warn(`[otlp-spool] ${logLine}`, ...sanitizeLogArgs({ sessionId, reduction: reduce ? 'on' : 'off' }));
  return reduce ? 'on' : 'off';
}

export interface PendingBytes {
  /** The session's reduction decision at snapshot time; absent = `off` (as on `main`). */
  reduction?: 'on' | 'unbound';
  /** Project the session is bound to; sent as `X-CodeMie-Project`. */
  project: string;
  /** Cursor the snapshot was taken from — pass it back when acknowledging. */
  cursor: number;
  bytes: Buffer;
  /** A `limit` was given and the window is full: bytes may follow it. */
  more: boolean;
}

/**
 * Consistent snapshot of the bytes pending for an OTEL stream.
 *
 * The lock guarantees the snapshot never contains a partially written append,
 * so the protobuf payload handed to the backend is always whole.
 * `limit` bounds the allocation to that many bytes (a window; the caller cuts it at an entry boundary).
 * Must NOT be called while already holding the session lock.
 */
export async function snapshotPendingBytes(
  sessionId: string,
  stream: SpoolStream,
  limit?: number
): Promise<PendingBytes | null> {
  return withSessionLock(sessionId, async () => {
    const status = await readStatus(sessionId);
    if (!status) return null; // session was swept
    const gate = await gateStreamLocked(sessionId, status, stream);
    if (!gate) return null;
    const cursor = status.cursors[stream];
    const bytes = await readRange(sessionId, stream, cursor, limit === undefined ? undefined : cursor + limit);
    return bytes ? { ...(await reductionFieldLocked(sessionId, status)), project: gate.project, cursor, bytes, more: limit !== undefined && bytes.length >= limit } : null;
  });
}

export interface PendingHookBatch {
  /** Project the session is bound to; sent as `X-CodeMie-Project`. */
  project: string;
  cursor: number;
  /** Complete, newline-terminated NDJSON records that may be sent. */
  records: string[];
  /** Exact number of source bytes consumed, including newlines and records that are not sent. */
  byteLength: number;
  /** Records read but not provably the sealed project's (sealed session only). */
  dropped: number;
  /** The records went through the only-this-project filter (sealed session). Bound snapshots are not filtered. */
  filtered: boolean;
}

/**
 * Consistent snapshot of the complete NDJSON records pending for hooks.
 *
 * The chunk is cut at the last newline byte, so an incomplete trailing record
 * stays pending and `byteLength` is a byte-exact acknowledgement amount.
 * Cutting on a newline is safe for UTF-8: `0x0a` cannot occur inside a
 * multi-byte sequence.
 * Must NOT be called while already holding the session lock.
 */
export async function snapshotPendingHookRecords(
  sessionId: string
): Promise<PendingHookBatch | null> {
  return withSessionLock(sessionId, async () => {
    const status = await readStatus(sessionId);
    if (!status) return null;
    const gate = await gateStreamLocked(sessionId, status, 'hooks');
    if (!gate) return null;

    const cursor = status.cursors.hooks;
    const pending = await readRange(sessionId, 'hooks', cursor, gate.limit);
    if (!pending) return null;

    const lastNewline = pending.lastIndexOf(NEWLINE);
    if (lastNewline < 0) {
      // Inside a sealed prefix nothing will ever complete a partial record (bytes after the seal
      // belong to the next batch), so consume it instead of waiting for it forever.
      return gate.limit === undefined
        ? null
        : { project: gate.project, cursor, records: [], byteLength: pending.length, dropped: 1, filtered: true };
    }

    const complete = pending.subarray(0, lastNewline + 1);
    let records = complete
      .toString('utf-8')
      .split('\n')
      .filter((line) => line.trim().length > 0);

    let dropped = 0;
    if (gate.onlyProject) {
      const only = gate.onlyProject;
      const kept = records.filter((record) => hookRecordIsProject(record, only));
      dropped = records.length - kept.length;
      records = kept;
    }

    return {
      project: gate.project,
      cursor,
      records,
      byteLength: complete.length,
      dropped,
      filtered: Boolean(gate.onlyProject),
    };
  });
}

export interface PendingNdjsonBatch {
  /** The session's reduction decision at snapshot time; absent = `off` (as on `main`). */
  reduction?: 'on' | 'unbound';
  /** Project the session is bound to; sent as `X-CodeMie-Project`. */
  project: string;
  /** Cursor the snapshot was taken from — pass it back when acknowledging. */
  cursor: number;
  /** Complete, newline-terminated NDJSON records that may be sent. */
  records: string[];
  /** Exact number of source bytes consumed, including the trailing newline of the last record. */
  byteLength: number;
}

/**
 * Consistent snapshot of the complete masked-JSON NDJSON records pending for one OTEL JSON stream.
 * Cuts at the last newline byte so an incomplete trailing record stays pending.
 * Must NOT be called while already holding the session lock.
 */
export async function snapshotPendingNdjsonRecords(
  sessionId: string,
  stream: SpoolStream
): Promise<PendingNdjsonBatch | null> {
  return withSessionLock(sessionId, async () => {
    const status = await readStatus(sessionId);
    if (!status) return null;
    const gate = await gateStreamLocked(sessionId, status, stream);
    if (!gate) return null;

    const cursor = status.cursors[stream];
    const pending = await readRange(sessionId, stream, cursor, gate.limit);
    if (!pending) return null;

    const lastNewline = pending.lastIndexOf(NEWLINE);
    if (lastNewline < 0) return null;

    const complete = pending.subarray(0, lastNewline + 1);
    const records = complete
      .toString('utf-8')
      .split('\n')
      .filter((line) => line.trim().length > 0);

    return { ...(await reductionFieldLocked(sessionId, status)), project: gate.project, cursor, records, byteLength: complete.length };
  });
}
