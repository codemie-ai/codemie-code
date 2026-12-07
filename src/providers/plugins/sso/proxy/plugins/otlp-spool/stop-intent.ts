import { access, unlink, writeFile } from 'node:fs/promises';
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import { writeStop, type StopReason } from '@/agents/core/evidence/stop-marker.js';
import { withSessionLock } from './session-lock.js';
import { readStatus, writeStatus, type SendRange, type SessionStatus } from './session-status.js';
import { statusFile } from './spool-paths.js';

/*
 * A stop that could not be written to its marker is never just logged. Where the caller can keep the data (retention, tick),
 * it leaves the backlog and hold untouched and retries (`tryStop`). After a send already happened (an unverified or final
 * answer) the intent is kept in the session status, the spool's own durable state, and in memory; `stopIntentPending`
 * refuses every later send and retries the marker. In-memory alone does not survive a restart: if the status write fails too
 * the intent is volatile and said so.
 *
 * A new-contract request is checkpointed in two phases. `sent`: before the POST, the status holds `sendCheckpoint` and the
 * exact byte range (`sendRange`). `answered`: as soon as any response arrives, a separate create-once file next to the status
 * (`<status>.answered`), so it survives a failed status write. Both are cleared once the outcome is processed. A checkpoint a
 * previous process left behind is read by its phase: answered (or a checkpoint with no recorded range) means an answer arrived
 * whose outcome could not be stored, which stops the session as `response_unverified`; sent without an answer means the
 * process died before the backend answered, so the same range is sent again (the backend dedupes by event id) and the
 * session goes on. A live concurrent sender is excluded by the forward lock, never by this file.
 */

const unwritten = new Map<string, StopReason>();
/** Sessions whose send checkpoint was set by THIS process. A checkpoint on disk that is not in here is a previous process's unresolved attempt. */
const inflight = new Set<string>();

/** This process has a request (or a failed checkpoint release) of the session in flight. */
export const holdsCheckpoint = (key: string): boolean => inflight.has(key);

const answeredFile = (sessionId: string): string => `${statusFile(sessionId)}.answered`;

/** The `answered` phase: a response of the checkpointed request arrived. Create-once, never throws. */
export async function markAnswered(sessionId: string): Promise<void> {
  await writeFile(answeredFile(sessionId), '', { flag: 'wx', mode: 0o600 }).catch(() => undefined);
}

const isAnswered = (sessionId: string): Promise<boolean> => access(answeredFile(sessionId)).then(() => true, () => false);
const clearAnswered = (sessionId: string): Promise<void> => unlink(answeredFile(sessionId)).catch(() => undefined);

/** Drops a resolved checkpoint from `status` (the caller writes it) and its answered file. */
export async function clearCheckpoint(sessionId: string, status: SessionStatus): Promise<void> {
  delete status.sendCheckpoint;
  delete status.sendRange;
  await clearAnswered(sessionId);
}

/** A previous process's checkpoint whose request got no answer before it died: the range to send again, else undefined. */
export async function interruptedRange(key: string, sessionId: string, status?: SessionStatus | null): Promise<SendRange | undefined> {
  const current = status === undefined ? await readStatus(sessionId) : status;
  if (!current?.sendCheckpoint || !current.sendRange || inflight.has(key)) return undefined;
  return (await isAnswered(sessionId)) ? undefined : current.sendRange;
}

/**
 * The stop a session owes: a recorded intent, or a previous process's checkpoint whose answer arrived but could not be
 * processed (answered, or no recorded range to resend). An interrupted send (no answer) owes nothing: it is sent again.
 */
export async function owedStop(key: string, sessionId: string, status: SessionStatus | null | undefined): Promise<StopReason | undefined> {
  const intent = unwritten.get(key) ?? status?.stopIntent;
  if (intent) return intent;
  if (!status?.sendCheckpoint || inflight.has(key)) return undefined;
  return !status.sendRange || (await isAnswered(sessionId)) ? 'response_unverified' : undefined;
}

/**
 * Write-ahead checkpoint for a new-contract request (`sent` phase, with the request's exact range): durable before the POST;
 * false = send nothing. It is cleared by `endSend` once the outcome is processed, so a crash or storage failure after the
 * POST leaves it for `owedStop` / `interruptedRange`.
 */
export async function beginSend(key: string, sessionId: string, range: SendRange): Promise<boolean> {
  if (inflight.has(key)) {
    // An auth / stale-policy / contract-refresh retry of the same send: the checkpoint is already durable, but the first
    // response's answer must go, or a death during the retry would read as an answer that could not be processed.
    await clearAnswered(sessionId);
    return true;
  }
  try {
    await withSessionLock(sessionId, async () => {
      const status = await readStatus(sessionId);
      if (!status) throw new Error('no session status');
      await clearAnswered(sessionId); // a leftover answer belongs to an earlier, already resolved request
      status.sendCheckpoint = true;
      status.sendRange = { ...range };
      await writeStatus(sessionId, status);
    });
    inflight.add(key);
    return true;
  } catch {
    return false;
  }
}

/** Outcome processed. `keep` = a required stop is not yet recorded anywhere durable: the checkpoint stays. */
export async function endSend(key: string, sessionId: string, keep: boolean): Promise<void> {
  if (keep) return;
  try {
    await withSessionLock(sessionId, async () => {
      const status = await readStatus(sessionId);
      if (status?.sendCheckpoint) {
        delete status.sendCheckpoint;
        delete status.sendRange;
        await writeStatus(sessionId, status);
      }
      await clearAnswered(sessionId);
    });
    inflight.delete(key);
  } catch { /* stays set: this process keeps sending only on a fresh begin; a restart treats it as unresolved */ }
}

/** Writes the marker; false (never throws) when it could not be written. */
export async function tryStop(key: string, reason: StopReason, sessionId: string): Promise<boolean> {
  try {
    await writeStop(key, reason, sessionId);
    return true;
  } catch (err) {
    logger.warn('[otlp-stop] stop marker not written; publication stays blocked and the stop is retried', ...sanitizeLogArgs({ sessionId, reason, err: err instanceof Error ? err.message : String(err) }));
    return false;
  }
}

/** Outside the session lock. 'marker' = durable stop; 'intent' = durable intent in the session status; 'volatile' = this process only. */
export async function stopOrRecordIntent(key: string, reason: StopReason, sessionId: string): Promise<'marker' | 'intent' | 'volatile'> {
  if (await tryStop(key, reason, sessionId)) return 'marker';
  if (!unwritten.has(key)) unwritten.set(key, reason);
  try {
    await withSessionLock(sessionId, async () => {
      const status = await readStatus(sessionId);
      if (!status) throw new Error('no session status');
      status.stopIntent ??= reason;
      await writeStatus(sessionId, status);
    });
    return 'intent';
  } catch {
    logger.warn('[otlp-stop] stop intent held in memory only; a restart before the marker can be written loses it', ...sanitizeLogArgs({ sessionId, reason }));
    return 'volatile';
  }
}

/** True while a recorded stop intent is unresolved (callers must send nothing); each call retries the marker and then clears the intent. Outside the session lock. */
export async function stopIntentPending(key: string, sessionId: string): Promise<boolean> {
  const reason = await owedStop(key, sessionId, await readStatus(sessionId));
  if (!reason) return false;
  if (await tryStop(key, reason, sessionId)) {
    unwritten.delete(key);
    await withSessionLock(sessionId, async () => {
      const status = await readStatus(sessionId);
      if (status?.stopIntent || (status?.sendCheckpoint && !inflight.has(key))) {
        delete status.stopIntent;
        if (!inflight.has(key)) await clearCheckpoint(sessionId, status);
        await writeStatus(sessionId, status);
      }
    }).catch(() => undefined); // the marker exists; a leftover intent only retries an idempotent create-once write
  }
  return true;
}
