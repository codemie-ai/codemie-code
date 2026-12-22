import fs from 'node:fs/promises';
import path from 'node:path';
import { logger } from '../logger.js';
import { getCodemiePath } from '../paths.js';

/** When the registry was last asked for a newer CodeMie, kept in `~/.codemie/.last-update-check`. */

// Rate limiting: Check for updates at most once per interval (default: 24 hours)
const UPDATE_CHECK_INTERVAL = parseInt(process.env.CODEMIE_UPDATE_CHECK_INTERVAL || '86400000', 10);
const LAST_CHECK_FILE = path.join(getCodemiePath(), '.last-update-check');

/** Epoch ms of the last saved update check, or null when none was saved. */
export async function readLastCheck(): Promise<number | null> {
  try {
    const value = parseInt(await fs.readFile(LAST_CHECK_FILE, 'utf-8'), 10);
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

/** True when no check was saved within UPDATE_CHECK_INTERVAL (default: 24 hours). */
export async function shouldCheckForUpdate(): Promise<boolean> {
  const lastCheck = await readLastCheck();
  if (lastCheck === null) return true;
  const elapsed = Date.now() - lastCheck;
  if (elapsed > UPDATE_CHECK_INTERVAL) return true;
  logger.debug(`Skipping update check (last checked ${Math.floor(elapsed / 1000 / 60)} minutes ago)`);
  return false;
}

/**
 * Record the time of the last update check. The background installer calls it after a success, when a
 * hand install overrode the update, and when it could not count its attempt.
 */
export async function recordUpdateCheck(): Promise<void> {
  try {
    await fs.writeFile(LAST_CHECK_FILE, Date.now().toString(), 'utf-8');
    logger.debug('Recorded update check timestamp');
  } catch (error) {
    logger.debug('Failed to record update check time:', error);
  }
}
