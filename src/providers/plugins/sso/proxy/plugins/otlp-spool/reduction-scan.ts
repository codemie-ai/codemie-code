import { getErrorMessage } from '@/utils/errors.js';
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import type { SessionStatus } from './session-status.js';
import { readHookReduction } from './spool-files.js';

/**
 * The one rule for "a decision exists" (no stamp is on `status.reduction`): the session's hooks were scanned for the
 * reduction stamp (`reductionScanned`), or the bounded hold settled (`reductionSettled`). Shared by the native intake, the
 * forwarder's snapshots and the folder move, so a session never counts as undecided for one and decided for the other.
 *
 * `projectScanned` alone is no decision: CLIs 0.17.5-0.17.8 set it on every hooks append and ignore the stamp, and they drop
 * `reductionScanned` from a status they rewrite. Such a session's hooks are read again (`scanHookReduction`).
 */
export function reductionDecided(status: SessionStatus): boolean {
  return Boolean(status.reductionScanned || status.reductionSettled);
}

/**
 * Reads the reduction stamp from the hooks on disk, once per session (`reductionScanned`). A file that cannot be read fails
 * nothing: the session stays unscanned, so it is not taken for `off`, and the next call reads the file again. Answers
 * whether `status` changed; the caller holds the session lock, rewrites the native tail when this turned reduction on, and
 * writes the status.
 */
export async function scanHookReduction(sessionId: string, status: SessionStatus): Promise<boolean> {
  if (status.reduction || status.reductionScanned) return false;
  try {
    if (await readHookReduction(sessionId)) status.reduction = true;
  } catch (err) {
    logger.debug('[otlp-spool] hooks file not scanned for the reduction stamp', ...sanitizeLogArgs({ sessionId, err: getErrorMessage(err) }));
    return false;
  }
  status.reductionScanned = true;
  return true;
}
