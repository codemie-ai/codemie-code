/**
 * Shared steps of the manual update paths (`codemie self-update`, `codemie update` for the
 * built-in agent): wait for an install that is already running, then run the installer in the
 * foreground and word its failure for the user.
 */

import { waitForLockRelease } from './update-lock.js';
import { runInstall, type InstallResult } from './installer.js';

/** Printed when a manual command finds a live install and waits for it. */
export const INSTALL_IN_PROGRESS_MESSAGE = 'An update is already installing…';

const MANUAL_INSTALL_COMMAND = 'npm install -g @codemieai/code';

/**
 * Install `target` in the foreground. When another install holds the update lock, reports it through
 * `onProgress`, waits for that install to end, then runs its own.
 *
 * @param target - Version to install
 * @param onProgress - Receives the wait notice and one line per installer step
 */
export async function runForegroundInstall(
  target: string,
  onProgress?: (line: string) => void
): Promise<InstallResult> {
  await waitForLockRelease(() => onProgress?.(INSTALL_IN_PROGRESS_MESSAGE));
  return runInstall(target, { foreground: true, onProgress });
}

/** One user-facing message for a failed foreground install. */
export function describeInstallFailure(result: Extract<InstallResult, { ok: false }>): string {
  if (result.skipped === 'not-writable') {
    return (
      'The global CodeMie package is not writable by this user, so CodeMie cannot update it. ' +
      `Update it with: ${MANUAL_INSTALL_COMMAND} (with sudo if it was installed that way).`
    );
  }
  if (result.skipped === 'lock-held') {
    return 'Another CodeMie install started in the meantime. Try again once it finishes.';
  }
  return `${result.reason.replace(/\.+$/, '')}. Run 'codemie doctor' for details.`;
}
