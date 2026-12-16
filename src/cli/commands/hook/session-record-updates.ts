/**
 * Single-field updates a hook makes on a live CodeMie session record: the transcript a SessionEnd
 * located, the id the start metric went out under.
 */
import type { SessionStore } from '@/agents/core/session/SessionStore.js';
import type { Session } from '@/agents/core/session/types.js';
import { reconcileLockPath } from '@/agents/core/session/stale-session-reconciliation.js';
import { isSharedTranscriptStore } from '@/agents/core/session/session-origin-audit.js';
import { transcriptExists } from '@/agents/core/session/no-transcript-correlation.js';
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import type { SessionEndOptions } from './session-end-options.js';
import { isOtherGeneration } from './own-generation.js';

/**
 * How long the start-id write waits for the record's reconcile lock: a short-lived holder — a
 * reconcile, the live wrapper, the previous generation's SessionEnd — releases within it; the bound
 * keeps a held lock from stalling the hook.
 */
const START_ID_LOCK_WAIT_MS = 2_000;

async function sessionStore(): Promise<SessionStore> {
  const { SessionStore } = await import('@/agents/core/session/SessionStore.js');
  return new SessionStore();
}

/** The session record as the store loads it; none when there is no record. */
export async function loadSessionRecord(sessionId: string): Promise<Session | null> {
  return (await sessionStore()).loadSession(sessionId);
}

/**
 * Whether the record is already completed: its SessionEnd flushed the run, and a Stop hook that
 * outlives it syncs nothing (with no later-record bound it would select a later run's session).
 */
export async function isCompletedRecord(sessionId: string, hookName: string): Promise<boolean> {
  if ((await loadSessionRecord(sessionId))?.status !== 'completed') return false;
  logger.debug(`[hook:${hookName}] Session ${sessionId} is already completed; nothing synced`);
  return true;
}

/** Whether the transcript is there. Returns false only when the file is confirmed missing. */
export function claudeTranscriptPresent(transcriptPath: string): boolean {
  try {
    return transcriptExists(transcriptPath);
  } catch {
    // transcriptExists throws when it cannot tell (for example EACCES "permission denied" or EIO
    // "disk error"). That is not the same as "the file is missing", so we assume it is there. We would
    // rather match the session to a file that may exist than leave a healthy session unmatched
    // because of a temporary read problem. Only a confirmed missing file keeps the record pending.
    return true;
  }
}

/**
 * Store the transcript a SessionEnd names on a record that has none, before the flush: a run killed
 * before its plugin's own session end never wrote the path, and pricing and the next-record bound
 * read it from the record. A record that already carries a path keeps it. Called by SessionEnd under the
 * record's reconcile lock (the handler holds it), so its save needs none of its own.
 */
export async function recordLocatedTranscript(record: Session, transcriptPath: string | undefined): Promise<boolean> {
  if (!transcriptPath || record.correlation?.agentSessionFile || isSharedTranscriptStore(transcriptPath)) return false;
  // Claude's announced path may name a file it never wrote: match only a transcript that is on disk
  if (record.agentName === 'claude' && !claudeTranscriptPresent(transcriptPath)) {
    // Claude writes the transcript after the first turn: a session closed before any prompt has none, and no metrics to lose
    if (record.activityStartedAt !== undefined || record.activeDurationMs > 0) {
      logger.warn('[hook:SessionEnd] Claude transcript is still absent; correlation stays pending and metrics may be missing');
    } else {
      logger.debug('[hook:SessionEnd] Claude session ended before any prompt; no transcript to correlate');
    }
    return false;
  }
  record.correlation = { ...record.correlation, status: 'matched', agentSessionFile: transcriptPath };
  await (await sessionStore()).saveSession(record);
  return true;
}

/** A live, current-generation Claude record still waiting for its transcript. */
function isPendingClaudeRecord(record: Session | null, eventSessionId: string | undefined): record is Session {
  return (
    !!record &&
    record.agentName === 'claude' &&
    record.status === 'active' &&
    record.correlation?.status === 'pending' &&
    !record.correlation.agentSessionFile &&
    !isOtherGeneration(record, eventSessionId)
  );
}

/**
 * Record the transcript on a Claude record whose correlation is still pending: SessionStart found no
 * file yet (Claude writes it at the first prompt), so a later Stop or prompt matches it once it exists.
 * The existence stat and a record filter run before any lock, so other agents and matched records never take it; the lock is try-only (a held lock means the next hook
 * retries, never a wait); the record is re-read under it so a concurrent SessionEnd, start-id or
 * reconcile write is kept. Never throws: a failure must not break Stop or a prompt.
 */
export async function recordPendingTranscript(
  sessionId: string,
  transcriptPath: string | undefined,
  options: SessionEndOptions,
  eventSessionId?: string
): Promise<void> {
  try {
    if (!transcriptPath || isSharedTranscriptStore(transcriptPath)) return;
    // One presence rule with recordLocatedTranscript: only a confirmed-missing file keeps the record
    // pending; an unreadable-but-existing one (EACCES/EIO) counts as present.
    if (!claudeTranscriptPresent(transcriptPath)) return;
    // Filter before the lock so other agents and already-matched records never take it; re-checked under it
    if (!isPendingClaudeRecord(await loadSessionRecord(sessionId), eventSessionId)) return;

    let release: (() => Promise<void>) | undefined;
    if (!options.holdsReconcileLock) {
      const { acquirePidLock } = await import('@/utils/pid-lock.js');
      const lock = await acquirePidLock(reconcileLockPath(sessionId), {
        mode: 'try',
        pidOnlyLiveness: options.hookProcess === true,
        signal: options.abortSignal,
      });
      if (!lock) {
        logger.debug(`[hook] transcript of ${sessionId} not recorded: record locked; the next hook retries`);
        return;
      }
      release = () => lock.release();
    }
    try {
      const record = await loadSessionRecord(sessionId);
      if (!isPendingClaudeRecord(record, eventSessionId)) return;
      if (await recordLocatedTranscript(record, transcriptPath)) {
        logger.debug(`[hook] Session ${sessionId} matched to its transcript`, ...sanitizeLogArgs({ transcriptPath }));
      } else {
        logger.debug(`[hook] Session ${sessionId} not matched: transcript not recorded`, ...sanitizeLogArgs({ transcriptPath }));
      }
    } finally {
      await release?.().catch((error: unknown) => {
        logger.warn(`[hook] lock of ${sessionId} not released: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
  } catch (error) {
    logger.warn(`[hook] transcript not recorded for ${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Store the `session_id` the server accepted the start metric under on the record of the generation
 * it was issued for: the live record, `active`, not of another generation (agent session id unset,
 * that id, `'unknown'` or the CodeMie id itself). The load and the save run under the reconcile lock,
 * waited for up to {@link START_ID_LOCK_WAIT_MS}, never past `lockDeadlineMs`, what the SessionStart's
 * lock budget has left, nor past the hook's abort: a start that spent it on the previous generation tries once. A lock not
 * obtained, or a lock error, writes nothing and is logged, never thrown: the metric is already sent,
 * and the end metric falls back to the agent session id. A record of another generation is left
 * byte-identical.
 */
export async function recordStartMetricSessionId(
  sessionId: string,
  startMetricSessionId: string,
  options: SessionEndOptions,
  lockDeadlineMs: number
): Promise<void> {
  try {
    const { acquirePidLock } = await import('@/utils/pid-lock.js');
    const deadlineMs = Math.min(lockDeadlineMs, Date.now() + START_ID_LOCK_WAIT_MS);
    const lockOptions = { pidOnlyLiveness: options.hookProcess === true, signal: options.abortSignal };
    const lock = await acquirePidLock(
      reconcileLockPath(sessionId),
      deadlineMs <= Date.now() ? { mode: 'try', ...lockOptions } : { mode: 'wait', deadlineMs, ...lockOptions }
    );
    if (!lock) {
      logger.warn(`[hook:SessionStart] start metric id of ${sessionId} not stored: record locked; the end metric falls back to the agent session id`);
      return;
    }
    try {
      const { SessionStore } = await import('@/agents/core/session/SessionStore.js');
      const store = new SessionStore();
      const latest = await store.loadSession(sessionId);
      if (latest?.status === 'active' && !isOtherGeneration(latest, startMetricSessionId)) await store.saveSession({ ...latest, startMetricSessionId });
    } finally {
      // Its own catch: a failed release is not a failed store
      await lock.release().catch((error: unknown) => {
        logger.warn(`[hook:SessionStart] lock of ${sessionId} not released: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
  } catch (error) {
    logger.warn(`[hook:SessionStart] start id not stored for ${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
