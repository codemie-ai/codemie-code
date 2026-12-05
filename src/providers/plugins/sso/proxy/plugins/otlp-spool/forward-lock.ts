import { acquirePidLock, type PidLock, type PidLockOptions } from '@/utils/pid-lock.js';
import { statusFile } from './spool-paths.js';

/** The cross-process lock of one session in the current spool scope (the root, or a segment entered with `withSpoolSegment`). */
export function acquireForwardLock(sessionId: string, options: PidLockOptions): Promise<PidLock | null> {
  return acquirePidLock(`${statusFile(sessionId)}.forward.lock`, options);
}
