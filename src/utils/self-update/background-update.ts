/**
 * Start of the detached background installer, and the one-line notices about background updates.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import chalk from 'chalk';
import { codeRoot, installIdentity } from '../install-identity.js';
import { logger } from '../logger.js';
import { getCodemiePath } from '../paths.js';
import { spawnDetached } from '../processes.js';
import { isElevatedProcess } from './elevation.js';
import { recordUpdateCheck } from './update-check-time.js';
import { ELEVATED_UPDATE_ADVICE, UPDATE_BLOCKER_REASONS, updateBlocker } from './update-eligibility.js';
import { markNoticeShown, shouldShowNotice, type UpdateState } from './update-state.js';

/**
 * Target version an elevated user was last told about. It lies outside `versions/`: created by root,
 * that folder would lock the user's own commands out of it.
 */
const ELEVATED_NOTICE_FILE = path.join(getCodemiePath(), '.update-elevated-notice');

/**
 * One stderr line, once per target version, after a background install failed or was interrupted.
 * Not in an elevated process: it would leave the user's state file owned by root, unreadable to the
 * user's own commands, and it never retries the update anyway.
 */
export async function showFailureNotice(state: UpdateState | null, lockLive: boolean): Promise<void> {
  if (!state || !shouldShowNotice(state, lockLive) || isElevatedProcess()) return;
  console.error(
    chalk.yellow(`⚠ CodeMie could not update to ${state.target} in the background. Run 'codemie doctor' for details.`)
  );
  await markNoticeShown(state.target);
}

/** One stderr line, once per target version, for an elevated user: CodeMie will not install `target`. */
export async function showElevatedNotice(target: string): Promise<void> {
  const shownFor = await fs.readFile(ELEVATED_NOTICE_FILE, 'utf-8').catch(() => '');
  if (shownFor.trim() === target) return;
  console.error(
    chalk.yellow(`⚠ CodeMie ${target} is available, but ${UPDATE_BLOCKER_REASONS.elevated}. ${ELEVATED_UPDATE_ADVICE}`)
  );
  await fs
    .writeFile(ELEVATED_NOTICE_FILE, target, 'utf-8')
    .catch((error) => logger.debug('Failed to record the elevated update notice:', error));
}

/**
 * Start the detached installer for `target` and return at once; the install runs on in its own
 * process and the next command hands off to the new version. Starts nothing (and saves the check
 * time, so the next command does not ask again) when this install or process must not update itself;
 * only an elevated user is told, because nothing else would say that updates are off. A process that
 * cannot start saves the check time too: it records no attempt, so nothing else would keep the next
 * commands from asking the registry and spawning again.
 */
export async function startBackgroundInstall(target: string): Promise<void> {
  const blocker = await updateBlocker();
  if (blocker) {
    logger.debug(`Not starting the update to ${target}: ${UPDATE_BLOCKER_REASONS[blocker]}`);
    if (blocker === 'elevated') await showElevatedNotice(target);
    await recordUpdateCheck();
    return;
  }
  const script = path.join(codeRoot(), 'dist', 'utils', 'self-update', 'installer-main.js');
  // The global root travels as an argument: run from a version folder, the installer could not tell it.
  const pid = spawnDetached(process.execPath, [script, target, installIdentity().globalRoot], { windowsHide: true });
  if (pid > 0) {
    logger.debug(`Started the background update to ${target} (pid ${pid})`);
  } else {
    logger.debug(`Could not start the background update to ${target}`);
    await recordUpdateCheck();
  }
}
