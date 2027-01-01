import { stat, unlink } from 'node:fs/promises';
import { logger } from '@/utils/logger.js';
import { sweepRecords } from '@/agents/core/evidence/record-store.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import {
  OTEL_JSON_STREAMS,
  OTEL_NATIVE_STREAMS,
  SPOOL_STREAMS,
  currentSpoolSegment,
  destinationRecordFile,
  heldFile,
  listReductionMarkerIds,
  listSessionIds,
  listSpoolSegments,
  reducingFile,
  reductionMarkerFile,
  segmentDestinationRecordFile,
  statusFile,
  streamFile,
  withSpoolSegment,
} from './spool-paths.js';
import { walkSpool } from './spool-walk.js';
import { withSessionLock } from './session-lock.js';
import { repairDestinationIntent } from './destination-intent.js';
import { createStatus, readStatus, type SessionStatus } from './session-status.js';
import { isSessionDrained, lastActivityMs, readSpoolState } from './spool-state.js';
import { abandonedSessionGraceMs, endedSessionGraceMs, evidenceRecordIdleDays } from './spool-config.js';

/**
 * Lightweight garbage collection for the OTLP spool.
 *
 * Two cleanup paths, both of which require every stream to be drained
 * (`fileSize === cursor`) so no undelivered bytes are ever destroyed:
 *
 * 1. Normally ended sessions (`endedAt` set): deleted once the end grace period
 *    has elapsed since the later of `endedAt` and the last spool-file write, so
 *    late hook/OTEL writes postpone cleanup.
 * 2. Abandoned sessions (no `endedAt`): deleted once the abandonment timeout has
 *    elapsed since the last spool-file write. Activity is read from spool-file
 *    mtimes, never from the status file, because cursor updates rewrite the
 *    status file without any new data arriving.
 *
 * Consequence: a live session that stays quiet (and fully drained) for longer
 * than the abandonment timeout may have its spool removed. That is safe — the
 * next producer write recreates the status and spool files from scratch.
 */
/** Adds to `pending` each session of the current segment (or the root) that still has undelivered spool bytes. */
async function addPendingHere(pending: Set<string>): Promise<void> {
  for (const sessionId of await listSessionIds()) {
    try {
      const status = (await readStatus(sessionId)) ?? createStatus();
      // An owed destination marker pins the record too: the marker is written for it later
      if (status.destinationIntent || !isSessionDrained(await readSpoolState(sessionId, status))) pending.add(sessionId);
    } catch {
      pending.add(sessionId); // unknown state: protect
    }
  }
}

/**
 * Sessions with undelivered spool bytes, here (the spool root or the current segment) and in every other destination
 * segment: evidence records are shared by all segments, so none of these may have its record evicted.
 */
export async function pendingSpoolSessionIds(): Promise<Set<string>> {
  const pending = new Set<string>();
  await addPendingHere(pending);
  const here = currentSpoolSegment();
  for (const segment of await listSpoolSegments()) {
    if (segment !== here) await withSpoolSegment(segment, () => addPendingHere(pending));
  }
  return pending;
}

/**
 * Sweeps the spool root and the proxy's own destination segment (`segment`) by the drained/grace rules, and removes
 * every session of another segment idle past the evidence idle limit, judged by its files' mtimes alone. The undelivered
 * sessions of every segment keep their evidence records.
 */
export async function sweepSpool(segment?: string): Promise<void> {
  const pending = new Set<string>();
  await walkSpool(segment, async (sessionIds) => {
    await removeOrphanMarkers();
    for (const sessionId of sessionIds) {
      try {
        const status = (await readStatus(sessionId)) ?? createStatus();
        // An owed destination marker pins the record too: the marker is written for it later
        if (status.destinationIntent || !isSessionDrained(await readSpoolState(sessionId, status))) pending.add(sessionId);
        await sweepSession(sessionId);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger.debug('[otlp-sweep] per-session error', ...sanitizeLogArgs({ sessionId, err: msg }));
      }
    }
  });
  for (const other of await listSpoolSegments()) {
    if (other === segment) continue;
    // Another proxy's undelivered sessions pin their evidence records as well (the records are shared).
    await withSpoolSegment(other, async () => {
      await addPendingHere(pending);
      await removeIdleSessions();
    });
  }
  // Evidence records have their own retention (90 d idle / file cap); records of sessions with
  // undelivered spool are never evicted. reserve:1 keeps room for the next new session.
  try {
    await sweepRecords({ pendingKeys: new Set(), pendingSessionIds: pending, reserve: 1 });
  } catch (err) {
    logger.debug('[otlp-sweep] record sweep error', ...sanitizeLogArgs({ err: err instanceof Error ? err.message : String(err) }));
  }
}

/**
 * Removes the reduction marker of a session that has nothing else left (an older CLI's sweep removes the status and
 * streams, never the marker) once it has been idle for the abandonment grace, so a reused session id does not inherit it.
 */
async function removeOrphanMarkers(): Promise<void> {
  for (const sessionId of await listReductionMarkerIds()) {
    try {
      await withSessionLock(sessionId, async () => {
        if ((await readStatus(sessionId)) !== null) return;
        if ((await lastActivityMs(await readSpoolState(sessionId, createStatus()))) !== null) return;
        const { mtimeMs } = await stat(reductionMarkerFile(sessionId));
        if (Date.now() - mtimeMs >= abandonedSessionGraceMs()) await unlink(reductionMarkerFile(sessionId));
      });
    } catch (err) {
      logger.debug('[otlp-sweep] orphan marker error', ...sanitizeLogArgs({ sessionId, err: err instanceof Error ? err.message : String(err) }));
    }
  }
}

async function sweepSession(sessionId: string): Promise<void> {
  // An owed destination marker keeps the status (the gate reads the intent meanwhile) until its write succeeds
  if (await repairDestinationIntent(sessionId)) return;
  // Cheap unlocked pre-scan to keep the sweep off the hot path...
  if (!(await isDeletable(sessionId))) return;

  await withSessionLock(sessionId, async () => {
    // ...then re-read status, sizes and mtimes under the lock before deleting.
    if (!(await isDeletable(sessionId))) return;
    await deleteSession(sessionId);
  });
}

async function isDeletable(sessionId: string): Promise<boolean> {
  const status = (await readStatus(sessionId)) ?? createStatus();
  if (status.destinationIntent) return false;
  const spool = await readSpoolState(sessionId, status);

  if (!isSessionDrained(spool)) return false;

  const activityMs = await lastActivityMs(spool);
  // Nothing on disk to clean up, except a status that only records a stamp loss: aged out like an abandoned session.
  const lossAt = Math.max(status.lastLoss?.at ?? 0, status.stampLoss?.at ?? 0);
  if (activityMs === null) return lossAt > 0 ? Date.now() - lossAt >= abandonedSessionGraceMs() : false;

  return isPastGrace(status, activityMs);
}

/**
 * Whether a session's grace has passed: the end grace after the later of `endedAt` and the last activity for an
 * ended session, the abandonment grace after the last activity otherwise.
 */
export function isPastGrace(status: Pick<SessionStatus, 'endedAt'>, activityMs: number): boolean {
  const idleSince =
    status.endedAt !== undefined ? Math.max(status.endedAt, activityMs) : activityMs;
  const timeoutMs =
    status.endedAt !== undefined ? endedSessionGraceMs() : abandonedSessionGraceMs();

  return Date.now() - idleSince >= timeoutMs;
}

/**
 * In a segment no proxy here walks: removes each session whose spool files were all last written longer ago than the
 * evidence idle limit. Nothing is opened (neither the files nor any evidence record) — only listed and stat'ed.
 */
async function removeIdleSessions(): Promise<void> {
  const idleMs = evidenceRecordIdleDays() * 86_400_000;
  for (const sessionId of await listSessionIds()) {
    try {
      const times = await Promise.all(
        [...SPOOL_STREAMS.map((s) => streamFile(sessionId, s)), ...OTEL_NATIVE_STREAMS.map((s) => heldFile(sessionId, s)), statusFile(sessionId)].map((path) =>
          stat(path).then((s) => s.mtimeMs, () => 0)
        )
      );
      if (Date.now() - Math.max(...times) >= idleMs) await deleteSession(sessionId);
    } catch (err) {
      logger.debug('[otlp-sweep] idle segment session error', ...sanitizeLogArgs({ sessionId, err: err instanceof Error ? err.message : String(err) }));
    }
  }
}

/**
 * Removes every stream file, held file, rewrite leftover, the reduction marker and the status of a session — and, for a session of a destination segment, the record of
 * its destination at the spool root. Called under the session lock. Answers whether all of them are gone: false when
 * one that exists could not be removed.
 */
export async function deleteSession(sessionId: string): Promise<boolean> {
  const paths = [
    ...SPOOL_STREAMS.map((s) => streamFile(sessionId, s)),
    ...OTEL_NATIVE_STREAMS.map((s) => heldFile(sessionId, s)),
    ...OTEL_JSON_STREAMS.map((s) => reducingFile(sessionId, s)), // a crash's leftover of a native tail rewrite
    reductionMarkerFile(sessionId), // before the status: a failed delete leaves a status that still carries the decision, never an orphan marker
    statusFile(sessionId),
  ];
  let gone = true;
  for (const path of paths) {
    try {
      await unlink(path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') gone = false; // a missing file is already gone
    }
  }
  if (currentSpoolSegment()) {
    let hadLocal = true;
    try {
      await unlink(segmentDestinationRecordFile(sessionId));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') hadLocal = false;
      else gone = false;
    }
    if (!hadLocal) {
      try {
        await unlink(destinationRecordFile(sessionId));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') gone = false;
      }
    }
  }
  logger.debug('[otlp-sweep] swept session', ...sanitizeLogArgs({ sessionId, gone }));
  return gone;
}
