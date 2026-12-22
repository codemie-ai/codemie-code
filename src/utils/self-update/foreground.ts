/**
 * Shared steps of the manual update paths (`codemie self-update`, `codemie update` for the
 * built-in agent): wait for an install that is already running, then run the installer in the
 * foreground and word its failure for the user.
 */

import { installIdentity } from '../install-identity.js';
import { ELEVATED_UPDATE_ADVICE, UPDATE_BLOCKER_REASONS } from './update-eligibility.js';
import { waitForLockRelease } from './update-lock.js';
import { runInstall, type InstallResult } from './installer.js';

/** Printed when a manual command finds a live install and waits for it. */
export const INSTALL_IN_PROGRESS_MESSAGE = 'An update is already installing…';

const MANUAL_INSTALL_COMMAND = 'npm install -g @codemieai/code';

/** How many times a manual command tries to install while other installs keep retaking the lock. */
const MAX_INSTALL_ATTEMPTS = 5;
/** Attempts in a row that lose the lock with no live holder in sight: the lock cannot be created. */
const MAX_ATTEMPTS_WITHOUT_HOLDER = 2;

/**
 * Install `target` in the foreground. When another install holds the update lock, reports it through
 * `onProgress` (once), waits for that install to end, then runs its own. Waits again when yet another
 * install takes the lock in between, for up to {@link MAX_INSTALL_ATTEMPTS} attempts.
 *
 * @param target - Version to install
 * @param onProgress - Receives the wait notice and one line per installer step
 */
export async function runForegroundInstall(
  target: string,
  onProgress?: (line: string) => void
): Promise<InstallResult> {
  let noticeShown = false;
  let attemptsWithoutHolder = 0;

  for (let attempt = 1; ; attempt++) {
    let holderSeen = false;
    await waitForLockRelease(() => {
      holderSeen = true;
      if (!noticeShown) onProgress?.(INSTALL_IN_PROGRESS_MESSAGE);
      noticeShown = true;
    });

    const result = await runInstall(target, { foreground: true, onProgress });
    if (result.ok || result.skipped !== 'lock-held') return result;

    attemptsWithoutHolder = holderSeen ? 0 : attemptsWithoutHolder + 1;
    if (attempt >= MAX_INSTALL_ATTEMPTS || attemptsWithoutHolder >= MAX_ATTEMPTS_WITHOUT_HOLDER) return result;
  }
}

/** One user-facing message for a failed foreground install. */
export function describeInstallFailure(result: Extract<InstallResult, { ok: false }>): string {
  if (result.skipped === 'not-global') {
    return (
      `This CodeMie runs from ${installIdentity().globalRoot}, which is not a global npm install, so it does not ` +
      'update itself. Update that copy where it comes from: the git checkout, the project that depends on it, ' +
      'or the tool that installed it.'
    );
  }
  if (result.skipped === 'elevated') {
    return `${UPDATE_BLOCKER_REASONS.elevated}. ${ELEVATED_UPDATE_ADVICE}`;
  }
  if (result.skipped === 'not-writable') {
    return (
      'The global CodeMie package is not writable by this user, so CodeMie cannot update it. ' +
      `From an account that can write to it, run: ${MANUAL_INSTALL_COMMAND}`
    );
  }
  if (result.skipped === 'lock-held') {
    return 'Another CodeMie install started in the meantime. Try again once it finishes.';
  }
  if (result.skipped === 'global-changed') {
    return `${result.reason}. To see which version runs now, use: codemie --version`;
  }
  return `${result.reason.replace(/\.+$/, '')}. Run 'codemie doctor' for details.`;
}
