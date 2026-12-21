import { stat, writeFile } from 'node:fs/promises';
import { getErrorMessage } from '@/utils/errors.js';
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import { reductionMarkerFile } from './spool-paths.js';

/**
 * The durable reduction marker of a session (`<id>.reduction`, an empty file beside its status). A CLI that predates the
 * marker rewrites the status without `reduction`; the marker, which it never touches, keeps the decision a hook stamped.
 */

/**
 * Sets `reduction` on `status` when the marker exists and the status lacks it. Only a missing file is no marker: one that
 * cannot be checked counts as there (fail closed), so a stamped session is never stored or sent in full over a read error.
 */
export async function applyReductionMarker<T extends { reduction?: true }>(sessionId: string, status: T): Promise<T> {
  if (status.reduction) return status;
  try {
    await stat(reductionMarkerFile(sessionId));
    status.reduction = true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return status; // no marker: the status says what it says
    logger.warn('[otlp-spool] reduction marker not readable; the session is treated as reduced', ...sanitizeLogArgs({ sessionId, err: getErrorMessage(err) }));
    status.reduction = true;
  }
  return status;
}

/**
 * Creates the marker when it is missing. Answers whether it exists afterwards; a failure is logged (warn) unless `quiet`,
 * because the status still carries the decision and the caller may retry.
 */
export async function ensureReductionMarker(sessionId: string, quiet = false): Promise<boolean> {
  try {
    await writeFile(reductionMarkerFile(sessionId), '', { flag: 'wx', mode: 0o600 });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return true;
    if (!quiet) logger.warn('[otlp-spool] reduction marker not written', ...sanitizeLogArgs({ sessionId, err: getErrorMessage(err) }));
    return false;
  }
}
