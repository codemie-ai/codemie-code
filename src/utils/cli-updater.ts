/**
 * CLI Auto-Update Utilities
 *
 * Handles version checking and updating for the CodeMie CLI itself
 * (@codemieai/code package)
 *
 * Environment Variables:
 * - CODEMIE_AUTO_UPDATE=true (default): Install updates in the background without prompting; the next command uses them
 * - CODEMIE_AUTO_UPDATE=false: Prompt user before updating
 * - CODEMIE_UPDATE_CHECK_INTERVAL: Time between update checks in ms (default: 86400000 = 24h)
 *
 * CodeMie Connect installs (codemie-connect.json marker next to package.json) never self-update, and
 * neither does a copy that is not an npm global install (a git checkout, a project dependency, npx).
 */

import fs from 'fs/promises';
import path from 'path';
import chalk from 'chalk';
import { logger } from './logger.js';
import { getLatestVersion, spawnDetached } from './processes.js';
import { getNpmPrefixArgs } from './npm-prefix.js';
import { compareVersions, isValidSemanticVersion } from './version-utils.js';
import { getCodemiePath } from './paths.js';
import { activeVersion, codeRoot, installIdentity } from './install-identity.js';
import { parseBooleanEnv } from './env.js';
import { SelfUpdateError } from './errors.js';
import { readLockHolder, isLockLive } from './self-update/update-lock.js';
import type { InstallResult } from './self-update/installer.js';
import { describeInstallFailure, runForegroundInstall } from './self-update/foreground.js';
import { isElevatedProcess } from './self-update/elevation.js';
import {
  ELEVATED_UPDATE_ADVICE,
  UPDATE_BLOCKER_REASONS,
  isNpmGlobalInstall,
  updateBlocker
} from './self-update/update-eligibility.js';
import {
  readUpdateState,
  clearUpdateState,
  pendingTarget,
  shouldShowNotice,
  markNoticeShown,
  type UpdateState
} from './self-update/update-state.js';
import { verifyActiveCli, formatStaleWarning, type ActiveCliVerdict } from './active-cli.js';

export const CLI_PACKAGE_NAME = '@codemieai/code';

export const CODEMIE_CONNECT_UPDATE_MESSAGE =
  'This CodeMie CLI is part of CodeMie Connect. Update it from the CodeMie Connect app.';

// Rate limiting: Check for updates at most once per interval (default: 24 hours)
const UPDATE_CHECK_INTERVAL = parseInt(
  process.env.CODEMIE_UPDATE_CHECK_INTERVAL || '86400000',
  10
);
const LAST_CHECK_FILE = path.join(getCodemiePath(), '.last-update-check');

/**
 * Target version an elevated user was last told about. It lies outside `versions/`: created by root,
 * that folder would lock the user's own commands out of it.
 */
const ELEVATED_NOTICE_FILE = path.join(getCodemiePath(), '.update-elevated-notice');

/**
 * Get the version of the CLI that is running (the active version, which can be newer than the global package
 * while the code runs from a version folder).
 */
export async function getCurrentCliVersion(): Promise<string | null> {
  try {
    return activeVersion() || null;
  } catch (error) {
    logger.debug('Failed to read current CLI version:', error);
    return null;
  }
}

/**
 * Detect a CLI bundled in CodeMie Connect: a codemie-connect.json marker sits
 * next to the global package's package.json. Such installs are updated by the Connect app.
 */
export async function isCodemieConnectInstall(): Promise<boolean> {
  try {
    await fs.access(path.join(installIdentity().globalRoot, 'codemie-connect.json'));
    return true;
  } catch (error) {
    logger.debug('CodeMie Connect marker not found:', error);
    return false;
  }
}

/**
 * Check if we should perform an update check (rate limiting)
 * Only checks once per UPDATE_CHECK_INTERVAL (default: 24 hours)
 */
async function shouldCheckForUpdate(): Promise<boolean> {
  try {
    const lastCheckStr = await fs.readFile(LAST_CHECK_FILE, 'utf-8');
    const lastCheck = parseInt(lastCheckStr, 10);
    const now = Date.now();

    const shouldCheck = (now - lastCheck) > UPDATE_CHECK_INTERVAL;
    if (!shouldCheck) {
      logger.debug(`Skipping update check (last checked ${Math.floor((now - lastCheck) / 1000 / 60)} minutes ago)`);
    }
    return shouldCheck;
  } catch {
    // File doesn't exist or invalid - should check
    return true;
  }
}

/**
 * Record the time of the last update check. The background installer calls it after a success
 * and when a hand install overrode the update.
 */
export async function recordUpdateCheck(): Promise<void> {
  try {
    await fs.writeFile(LAST_CHECK_FILE, Date.now().toString(), 'utf-8');
    logger.debug('Recorded update check timestamp');
  } catch (error) {
    logger.debug('Failed to record update check time:', error);
  }
}

/**
 * Check if auto-update is enabled (default: true)
 * Reads CODEMIE_AUTO_UPDATE environment variable
 *
 * @returns true if auto-update should happen silently, false if prompt required
 */
export function isAutoUpdateEnabled(): boolean {
  return parseBooleanEnv(process.env.CODEMIE_AUTO_UPDATE, true);
}

/**
 * Result of checking for CLI updates
 */
export interface CliUpdateCheckResult {
  /** Current CLI version */
  currentVersion: string;
  /** Latest available version from npm */
  latestVersion: string;
  /** True if update available */
  hasUpdate: boolean;
}

/**
 * Check if a CLI update is available
 * Fast check with 5-second timeout
 *
 * @returns Update check result, or null if check fails
 */
export async function checkForCliUpdate(): Promise<CliUpdateCheckResult | null> {
  try {
    const currentVersion = await getCurrentCliVersion();
    if (!currentVersion) {
      logger.debug('Could not determine current CLI version');
      return null;
    }

    // Validate current version format
    if (!isValidSemanticVersion(currentVersion)) {
      logger.error('Invalid current CLI version format', { version: currentVersion });
      return null;
    }

    // Fast check with 5-second timeout
    const latestVersion = await getLatestVersion(CLI_PACKAGE_NAME, { timeout: 5000 });
    if (!latestVersion) {
      logger.debug('Could not fetch latest CLI version from npm');
      return null;
    }

    // SECURITY: Validate version string from npm registry before using
    if (!isValidSemanticVersion(latestVersion)) {
      logger.error('Invalid version format received from npm registry (potential security issue)', {
        version: latestVersion,
        source: 'npm'
      });
      return null;
    }

    const hasUpdate = compareVersions(currentVersion, latestVersion) < 0;

    return {
      currentVersion,
      latestVersion,
      hasUpdate
    };
  } catch (error) {
    logger.debug('CLI update check failed:', error);
    return null;
  }
}

/**
 * Prompt user to update CLI
 *
 * @param result - Update check result
 * @returns True if user confirms update, false otherwise
 */
export async function promptForCliUpdate(result: CliUpdateCheckResult): Promise<boolean> {
  // Box: 47 total width (45 dashes + 2 corners)
  // Content area: 47 - 4 (two borders + two leading spaces) = 43 chars
  const contentWidth = 43;

  // Title: "📦 CodeMie CLI Update Available" (30 string chars, 31 visual width due to emoji)
  const titleVisualWidth = 31; // Emoji takes 2 visual columns
  const titlePadding = ' '.repeat(Math.max(0, contentWidth - titleVisualWidth));

  // Build content lines with proper padding
  const currentLine = `Current: ${result.currentVersion}`;
  const currentPadding = ' '.repeat(Math.max(0, contentWidth - currentLine.length));

  const latestLine = `Latest:  ${result.latestVersion}`;
  const latestPadding = ' '.repeat(Math.max(0, contentWidth - latestLine.length));

  console.log();
  console.log(chalk.yellow('┌─────────────────────────────────────────────┐'));
  console.log(chalk.yellow('│  ') + chalk.bold('📦 CodeMie CLI Update Available') + titlePadding + chalk.yellow('│'));
  console.log(chalk.yellow('│─────────────────────────────────────────────│'));
  console.log(chalk.yellow('│  ') + currentLine + currentPadding + chalk.yellow('│'));
  console.log(chalk.yellow('│  ') + chalk.green(latestLine) + latestPadding + chalk.yellow('│'));
  console.log(chalk.yellow('└─────────────────────────────────────────────┘'));
  console.log();

  const inquirer = (await import('inquirer')).default;
  const { shouldUpdate } = await inquirer.prompt<{ shouldUpdate: boolean }>([
    {
      type: 'confirm',
      name: 'shouldUpdate',
      message: 'Would you like to update now?',
      default: true
    }
  ]);

  return shouldUpdate;
}

/**
 * Print the outcome of a foreground install and the manual fallback on failure.
 *
 * @returns true when the version is installed
 */
async function reportForegroundInstall(target: string, result: InstallResult): Promise<boolean> {
  if (result.ok) return true;

  console.log();
  if (result.skipped === 'lock-held') {
    console.error(chalk.yellow('⚠ Another CodeMie update is in progress. Run the command again once it finishes.'));
    console.log();
    return false;
  }
  if (result.skipped === 'elevated' || result.skipped === 'not-global' || result.skipped === 'global-changed') {
    console.error(chalk.red(`✗ Failed to update CodeMie CLI to ${target}: ${describeInstallFailure(result)}`));
    console.log();
    return false;
  }
  console.error(chalk.red(`✗ Failed to update CodeMie CLI to ${target}: ${result.reason}`));
  console.log();
  const [, prefix] = await getNpmPrefixArgs();
  const prefixFlag = prefix ? ` --prefix "${prefix}"` : '';
  console.log(chalk.yellow('  You can update by hand with:'));
  console.log(chalk.white(`    npm install -g ${CLI_PACKAGE_NAME}@${target}${prefixFlag}`));
  console.log(chalk.dim(`  💡 Run 'codemie doctor' for details.`));
  console.log();
  return false;
}

/**
 * Install a CLI version in the foreground with progress, into its own version folder. The running
 * command is not replaced: the next command runs the new version. When another install is running,
 * says so, waits for it to end, then installs (the shared manual-update path).
 *
 * @param latestVersion - Version to install
 * @param silent - If true, print no progress and report the outcome to the debug log only
 * @throws SelfUpdateError with the installer's reason when the install fails
 */
export async function updateCli(latestVersion: string, silent = false): Promise<void> {
  if (!silent) {
    console.log();
    console.log(chalk.cyan(`📦 Updating CodeMie CLI to ${latestVersion}...`));
  }

  const result = await runForegroundInstall(
    latestVersion,
    silent ? undefined : (line) => console.log(chalk.dim(`  ${line}`))
  );
  if (!(await reportForegroundInstall(latestVersion, result))) {
    logger.error('CLI update failed', { targetVersion: latestVersion, error: result.ok ? '' : result.reason, silent });
    throw new SelfUpdateError(result.ok ? 'update failed' : result.reason);
  }

  await reportUpdateResult(latestVersion, silent);
}

/**
 * Report a successful update: check whether the codemie first on PATH is the one just updated,
 * then print the outcome (debug-only in silent mode). A failure here must never reach the
 * install failure branch or change the exit code.
 *
 * @param latestVersion - Version that was just installed
 * @param silent - If true, log to debug only
 */
export async function reportUpdateResult(latestVersion: string, silent: boolean): Promise<void> {
  let verdict: ActiveCliVerdict = { status: 'unknown', reason: 'active install check did not run' };
  try {
    verdict = await verifyActiveCli(latestVersion, { withHint: !silent });
  } catch (error) {
    logger.debug('Active codemie check failed:', error);
  }

  if (silent) {
    logger.debug(`CodeMie CLI updated to ${latestVersion}`);
    if (verdict.status === 'stale') {
      logger.debug(
        `Active codemie ${verdict.active.path} is version ${verdict.active.version}, older than installed ${latestVersion}`
      );
    }
    return;
  }

  console.log();
  console.log(chalk.green(`✓ CodeMie CLI ${latestVersion} installed; the next command uses ${latestVersion}.`));
  console.log();
  if (verdict.status === 'stale') {
    for (const line of formatStaleWarning(verdict)) {
      console.log(line.startsWith('    ') ? chalk.white(line) : chalk.yellow(line));
    }
  } else if (verdict.status !== 'current') {
    // We couldn't verify which codemie is first on PATH, so don't assert it's already current.
    console.log(chalk.dim('  💡 Open a new terminal to make sure you pick up the new version.'));
  }
  console.log();
}

/** Epoch ms of the last saved update check, or null when none was saved. */
async function readLastCheck(): Promise<number | null> {
  try {
    const value = parseInt(await fs.readFile(LAST_CHECK_FILE, 'utf-8'), 10);
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

/** One stderr line, once per target version, after a background install failed or was interrupted. */
async function showFailureNotice(state: UpdateState | null, lockLive: boolean): Promise<void> {
  if (!state || !shouldShowNotice(state, lockLive)) return;
  console.error(
    chalk.yellow(`⚠ CodeMie could not update to ${state.target} in the background. Run 'codemie doctor' for details.`)
  );
  await markNoticeShown(state.target);
}

/** One stderr line, once per target version, for an elevated user: CodeMie will not install `target`. */
async function showElevatedNotice(target: string): Promise<void> {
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
 * only an elevated user is told, because nothing else would say that updates are off. A process that cannot start saves the check time too: it records no attempt, so nothing else would
 * keep the next commands from asking the registry and spawning again.
 */
async function startBackgroundInstall(target: string): Promise<void> {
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

/**
 * Returns the state that still applies: null when the running version has already reached its target
 * (a hand install, or an update finished by another route). Such a state is also removed, except
 * while an install runs (`lockLive`), which may still write to it.
 */
async function liveUpdateState(state: UpdateState | null, lockLive: boolean): Promise<UpdateState | null> {
  if (!state) return null;
  const current = await getCurrentCliVersion();
  const reached =
    !isValidSemanticVersion(state.target) ||
    (current !== null && isValidSemanticVersion(current) && compareVersions(current, state.target) >= 0);
  if (!reached) return state;
  if (!lockLive) await clearUpdateState();
  return null;
}

/**
 * Prompt mode (CODEMIE_AUTO_UPDATE=false): ask, and install in the foreground when accepted. The check
 * time is saved before asking, so a declined, aborted or failed prompt waits for the next regular
 * check. An accepted attempt starts after that time, which is how the next command knows to offer a
 * failed one again. An elevated user is told instead of asked: the install would be refused.
 */
async function promptAndUpdate(result: CliUpdateCheckResult): Promise<void> {
  await recordUpdateCheck();

  if (isElevatedProcess()) {
    await showElevatedNotice(result.latestVersion);
    return;
  }

  if (!(await promptForCliUpdate(result))) {
    console.log(chalk.dim('  Skipping update. You can update later with:'));
    console.log(chalk.white(`    codemie self-update`));
    console.log();
    console.log(chalk.dim('  💡 To enable auto-update: export CODEMIE_AUTO_UPDATE=true'));
    console.log();
    return;
  }

  try {
    await updateCli(result.latestVersion, false);
  } catch {
    // Reported by updateCli; the command goes on on the current version
  }
}

/**
 * Check for CLI updates and handle them (background install or prompt).
 * This is the main entry point called from bin/codemie.js.
 *
 * Behavior:
 * - CODEMIE_AUTO_UPDATE=true (default): a newer version is installed by a detached installer
 *   process; this command goes on at once on the current version and the next command uses the
 *   new one. A failed install stays pending in the update state and is retried by the next
 *   commands without asking the registry, up to 3 retries; then the regular check returns.
 * - CODEMIE_AUTO_UPDATE=false: prompt, and install in the foreground when accepted; the command
 *   then goes on. When an accepted install fails, the next commands offer it again, up to 3
 *   retries. A declined or aborted prompt waits for the regular check.
 *
 * The check time is saved when no update is found, before a prompt, after a background success (by
 * the installer) or once the retries are used up, so a failed install does not wait for the next
 * check. While another install holds the update lock nothing starts and the registry is not asked.
 *
 * Non-blocking: failures are logged and never stop the command.
 */
export async function checkAndPromptForUpdate(): Promise<void> {
  // CodeMie Connect installs are updated by the Connect app, never by the CLI
  if (await isCodemieConnectInstall()) {
    return;
  }

  try {
    // A git checkout or a project's own copy keeps its code. It returns before the shared update
    // state and check time, which belong to the global install.
    if (!(await isNpmGlobalInstall())) {
      logger.debug(`Skipping the update check: ${UPDATE_BLOCKER_REASONS['not-global']}`);
      return;
    }

    const recorded = await readUpdateState();
    const holder = await readLockHolder();
    const lockLive = holder !== null && isLockLive(holder);
    const state = await liveUpdateState(recorded, lockLive);
    await showFailureNotice(state, lockLive);

    if (lockLive) {
      logger.debug('A CodeMie update is in progress, skipping the update check');
      return;
    }

    const autoUpdate = isAutoUpdateEnabled();

    if (state) {
      const lastCheck = await readLastCheck();
      const attemptedSinceCheck = lastCheck === null || lastCheck < state.startedAt;
      const pending = pendingTarget(state, false);
      if (pending && autoUpdate) {
        logger.debug(`Retrying the background update to ${pending} (attempt ${state.attempts + 1})`);
        await startBackgroundInstall(pending);
        return;
      }
      if (pending && attemptedSinceCheck) {
        logger.debug(`Offering the failed update to ${pending} again (attempt ${state.attempts + 1})`);
        const currentVersion = (await getCurrentCliVersion()) ?? 'unknown';
        await promptAndUpdate({ currentVersion, latestVersion: pending, hasUpdate: true });
        return;
      }
      // Retries used up: start the regular check interval from now
      if (!pending && attemptedSinceCheck) {
        logger.debug(`Update to ${state.target} failed after all retries; next try at the next update check`);
        await recordUpdateCheck();
        return;
      }
    }

    // Rate limiting - only check once per interval (default: 24h)
    if (!(await shouldCheckForUpdate())) {
      return;
    }

    const result = await checkForCliUpdate();

    // No update available or check failed
    if (!result || !result.hasUpdate) {
      await recordUpdateCheck();
      return;
    }

    if (autoUpdate) {
      logger.debug(`Updating CLI in the background: ${result.currentVersion} → ${result.latestVersion}`);
      await startBackgroundInstall(result.latestVersion);
      return;
    }

    await promptAndUpdate(result);
  } catch (error) {
    logger.error('CLI update check failed', {
      error: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
      autoUpdate: isAutoUpdateEnabled()
    });
    logger.debug('CLI update check failed (non-blocking):', error);
  }
}
