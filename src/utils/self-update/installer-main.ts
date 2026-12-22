/**
 * Entry of the detached background installer (EPMCDME-19526).
 *
 * A command whose update check finds a newer release starts this file with
 * `node installer-main.js <version> [<global package root>]` and goes on without waiting. Its stdio
 * is ignored, so it reports only through the logger and the update state file.
 *
 * Static imports stay free of anything that reads the install identity at load time
 * (`orca-plugin/bundled.ts` does): the identity is set from argv first, and the installer is
 * imported after that.
 */

import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { logger } from '../logger.js';
import { INSTALL_IDENTITY_KEY, type InstallIdentity } from '../install-identity.js';
import { isValidVersionSegment } from './active-version.js';

/**
 * Binds the install identity to the global package the starting command ran under. Run directly,
 * this file would otherwise take its own folder (a `~/.codemie/versions/<v>` folder) as the global
 * package. The value lives in this process only.
 */
function bindIdentity(globalRoot: string | undefined): void {
  if (!globalRoot || !path.isAbsolute(globalRoot)) return;
  const slot = globalThis as unknown as Record<symbol, InstallIdentity | undefined>;
  if (slot[INSTALL_IDENTITY_KEY]) return;
  // dist/utils/self-update/installer-main.js sits three levels below its package root.
  const ownRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  let version = '';
  try {
    version = (JSON.parse(readFileSync(path.join(ownRoot, 'package.json'), 'utf-8')) as { version?: string }).version ?? '';
  } catch (error) {
    logger.debug('[installer-main] Could not read the running version:', error);
  }
  slot[INSTALL_IDENTITY_KEY] = {
    stableEntry: path.join(globalRoot, 'bin', 'codemie.js'),
    globalRoot,
    codeRoot: ownRoot,
    version,
    invokedAs: 'codemie',
  };
}

/**
 * Installs `argv[0]` in the background. Returns the exit code: 0 on success or a skip (another
 * install runs, this user cannot update, or a hand install won), 1 on failure. `runInstall` records its own failures;
 * only an unexpected throw is recorded here, with an attempt of its own when the installer had not
 * counted one yet.
 */
export async function runInstallerMain(argv: string[]): Promise<number> {
  const [target, globalRoot] = argv;
  if (!target || !isValidVersionSegment(target)) {
    logger.error('[installer-main] Refusing an invalid target version', { target });
    return 1;
  }
  bindIdentity(globalRoot);
  const startedAt = Date.now();

  try {
    const { runInstall } = await import('./installer.js');
    const result = await runInstall(target, { foreground: false });
    if (result.ok) {
      const { recordUpdateCheck } = await import('../cli-updater.js');
      await recordUpdateCheck();
      logger.info(`[installer-main] CodeMie ${result.version} installed; the next command uses it`);
      return 0;
    }
    if (result.skipped) {
      logger.debug(`[installer-main] Install of ${target} skipped: ${result.reason}`);
      if (result.skipped === 'global-changed') {
        // The hand-installed version stays until the next regular check
        const { recordUpdateCheck } = await import('../cli-updater.js');
        await recordUpdateCheck();
      }
      return 0;
    }
    logger.error(`[installer-main] Install of ${target} failed: ${result.reason}`);
    return 1;
  } catch (error) {
    logger.error('[installer-main] Install failed unexpectedly', error);
    try {
      const { readUpdateState, recordAttemptStart, recordFailure } = await import('./update-state.js');
      // A throw before the installer counted this run's attempt (a failed import, say) still counts
      // one, so the retries stay bounded and recordFailure has a state to write the reason into.
      const state = await readUpdateState();
      if (!state || state.target !== target || state.startedAt < startedAt) await recordAttemptStart(target);
      await recordFailure(String(error));
    } catch (recordError) {
      logger.debug('[installer-main] Could not record the failure:', recordError);
    }
    return 1;
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  runInstallerMain(process.argv.slice(2)).then(
    (code) => process.exit(code),
    () => process.exit(1)
  );
}
