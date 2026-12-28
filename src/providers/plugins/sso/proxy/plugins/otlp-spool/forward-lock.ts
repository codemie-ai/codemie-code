import { CodeMieError } from '@/utils/errors.js';
import { acquirePidLock, withPidLock, type PidLock, type PidLockOptions } from '@/utils/pid-lock.js';
import { statusFile } from './spool-paths.js';

/** The cross-process lock of one session in the current spool scope (the root, or a segment entered with `withSpoolSegment`). */
export function acquireForwardLock(sessionId: string, options: PidLockOptions): Promise<PidLock | null> {
  return acquirePidLock(`${statusFile(sessionId)}.forward.lock`, options);
}

/**
 * Runs `fn` under the cross-process lock of a session's held files. The session lock holds inside one process only, so an
 * append to a held file and the settle that reads and removes it take this one too. Throws when it stays held.
 */
export function withHeldLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
  return withPidLock(`${statusFile(sessionId)}.held.lock`, fn, () => new CodeMieError('the held native telemetry of the session is locked by another process'));
}
