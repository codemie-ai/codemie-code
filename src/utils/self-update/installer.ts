import fs from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { logger } from '../logger.js';
import { installToPrefix, isProcessAlive } from '../processes.js';
import { installIdentity, isInVersionsFolder } from '../install-identity.js';
import { NpmError, NpmErrorCode, SelfUpdateError } from '../errors.js';
import { comparePrereleaseVersions } from '../version-utils.js';
import { syncAfterInstall } from '../orca-plugin/offer.js';
import {
  CODEMIE_PACKAGE_NAME,
  isValidVersionSegment,
  pointerPath,
  readActiveVersion,
  versionDir,
  versionPackageRoot,
  versionsRoot,
  writeActiveVersion,
  type ActiveVersion,
} from './active-version.js';
import { acquireUpdateLock, type UpdateLock } from './update-lock.js';
import { clearUpdateState, recordAttemptStart, recordFailure } from './update-state.js';
import { pruneVersions } from './prune.js';
import { hasLiveLease } from './version-lease.js';
import { isCompleteTarget, verifyTree } from './verify-tree.js';
import { UPDATE_BLOCKER_REASONS, updateBlocker, type UpdateBlocker } from './update-eligibility.js';

/**
 * The installer every update path uses: installs a release into `~/.codemie/versions/<v>` with
 * `npm install --prefix`, never touching the global package, then points the active-version
 * pointer at it so the next command hands off to it.
 */

/** Set for npm's lifecycle scripts: `scripts/postinstall.mjs` skips its PATH and Orca steps under it. */
export const VERSIONED_INSTALL_ENV = 'CODEMIE_VERSIONED_INSTALL';

export type InstallResult =
  | { ok: true; version: string }
  | { ok: false; reason: string; skipped?: 'lock-held' | 'global-changed' | UpdateBlocker };

export interface InstallOptions {
  /** True for the manual paths (self-update, update); false for the detached background path. */
  foreground: boolean;
  /** Receives one line per step. */
  onProgress?: (line: string) => void;
}

const INSTALL_TIMEOUT_MS = 15 * 60_000;
const RENAME_LIMIT_MS = 60_000;
const RENAME_FIRST_DELAY_MS = 100;
const RENAME_MAX_DELAY_MS = 5_000;
const RENAME_RETRY_CODES = new Set(['EPERM', 'EBUSY']);
const STAGING_PREFIX = '.staging-';
const TRASH_PREFIX = '.trash-';

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Renames `from` to `to`, retrying EPERM/EBUSY (antivirus and indexers hold new files on Windows)
 * with doubling backoff until {@link RENAME_LIMIT_MS} has passed. Any other error is thrown at once.
 */
export async function renameWithBackoff(
  from: string,
  to: string,
  sleep: (ms: number) => Promise<void> = delay
): Promise<void> {
  const deadline = Date.now() + RENAME_LIMIT_MS;
  let wait = RENAME_FIRST_DELAY_MS;
  for (;;) {
    try {
      await fs.rename(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      const left = deadline - Date.now();
      if (!code || !RENAME_RETRY_CODES.has(code) || left <= 0) throw error;
      logger.debug(`[installer] rename ${code}, retrying in ${Math.min(wait, left)}ms`);
      await sleep(Math.min(wait, left));
      wait = Math.min(wait * 2, RENAME_MAX_DELAY_MS);
    }
  }
}

/** Removes a moved-aside folder unless a live process still holds a lease in it (the sweep retries later). */
async function removeIfUnheld(dir: string): Promise<void> {
  if (await hasLiveLease(dir)) return;
  await fs.rm(dir, { recursive: true, force: true }).catch((error) => logger.debug(`[installer] could not remove ${dir}:`, error));
}

/** Under the lock: removes staging folders whose owner PID is dead and moved-aside folders nothing holds. */
async function sweepLeftovers(root: string): Promise<void> {
  let names: string[];
  try {
    names = await fs.readdir(root);
  } catch {
    return;
  }
  for (const name of names) {
    const full = path.join(root, name);
    if (name.startsWith(STAGING_PREFIX)) {
      const pid = Number(name.slice(STAGING_PREFIX.length).split('-')[0]);
      if (pid === process.pid || !isProcessAlive(pid)) {
        await fs.rm(full, { recursive: true, force: true }).catch((error) => logger.debug(`[installer] could not sweep ${name}:`, error));
      }
    } else if (name.startsWith(TRASH_PREFIX)) {
      await removeIfUnheld(full);
    }
  }
}

/** Moves the staging folder to `versions/<target>`; an existing incomplete target is moved aside first. */
async function placeVersion(staging: string, target: string): Promise<void> {
  const dest = versionDir(target);
  if (existsSync(dest)) {
    if (await isCompleteTarget(dest, target)) {
      await fs.rm(staging, { recursive: true, force: true });
      return;
    }
    const aside = path.join(versionsRoot(), `${TRASH_PREFIX}${target}-${process.pid}-${randomBytes(4).toString('hex')}`);
    await renameWithBackoff(dest, aside);
    await removeIfUnheld(aside);
  }
  await renameWithBackoff(staging, dest);
}

/** The global package as it was when an install started. */
interface GlobalPackage {
  /** Real path of the package, in the form `bin/handoff.js` compares. */
  dir: string;
  version: string;
  /** Differs after every npm install of the package, one of the same version included. */
  fingerprint: string;
}

/**
 * Identity of the global package's files plus the pointer. npm unpacks a package into new files but
 * gives them a fixed modification time, so the inode and creation time tell a reinstall. The change
 * time would not do: a chmod or a remount moves it too. The pointer counts as well: the hand install's postinstall deletes it last, maybe after its files were first read here.
 */
async function globalFingerprint(dir: string): Promise<string> {
  const { dev, ino, birthtimeNs } = await fs.stat(path.join(dir, 'package.json'), { bigint: true });
  const pointer = await fs.readFile(pointerPath(), 'utf-8').catch(() => '');
  return [dev, ino, birthtimeNs, pointer].join(':');
}

/** Reads the global package; throws when a pointer must not be bound to it. */
async function readGlobalPackage(): Promise<GlobalPackage> {
  // Not fs.promises.realpath: that is the native form, which can differ in case or drive letter
  // from the one the hand-off computes, and the hand-off would then ignore the pointer.
  const dir = realpathSync(installIdentity().globalRoot);
  if (isInVersionsFolder(dir)) {
    throw new SelfUpdateError(`the global package ${dir} lies inside the versions folder, which updates prune`);
  }
  const fingerprint = await globalFingerprint(dir);
  const pkg = JSON.parse(await fs.readFile(path.join(dir, 'package.json'), 'utf-8')) as { version?: unknown };
  if (typeof pkg.version !== 'string' || !pkg.version) throw new SelfUpdateError('the global package has no version');
  return { dir, version: pkg.version, fingerprint };
}

/** True when the package was replaced since `before` was read, or npm is replacing it right now. */
async function globalPackageChanged(before: GlobalPackage): Promise<boolean> {
  return (await globalFingerprint(before.dir).catch(() => null)) !== before.fingerprint;
}

/** The pointer for `target`: written over the global package, keeping the old active version as `previous`. */
async function buildPointer(target: string, globalPackage: GlobalPackage): Promise<ActiveVersion> {
  const current = await readActiveVersion();
  const previous = current ? (current.version !== target ? current.version : current.previous) : undefined;
  return {
    schema: 1,
    version: target,
    globalDir: globalPackage.dir,
    installedOver: globalPackage.version,
    ...(previous ? { previous } : {}),
  };
}

/**
 * Ends an install that a hand install of the global package overrides. That is no failure: the
 * attempt is dropped, so nothing is retried or reported before the next regular update check.
 */
async function yieldToHandInstall(reason: string): Promise<InstallResult> {
  logger.debug(`[installer] ${reason}`);
  await clearUpdateState().catch((error) => logger.debug('[installer] could not clear the update state:', error));
  return { ok: false, reason, skipped: 'global-changed' };
}

/**
 * Steps after the pointer is written. None of them can undo the install, and none throws. The Orca
 * sync registers the plugin shipped in the installed version folder, never the running one's.
 */
async function afterActivation(target: string): Promise<void> {
  try {
    await syncAfterInstall(versionPackageRoot(target));
  } catch (error) {
    logger.debug('[installer] Orca plugin sync failed after install:', error);
  }
  await pruneVersions();
  await clearUpdateState().catch((error) => logger.debug('[installer] could not clear the update state:', error));
}

/**
 * Runs npm for `target` into `staging`. The general npm permission hint advises sudo, which CodeMie's
 * own update refuses, so a permission error is worded here instead.
 */
async function downloadVersion(target: string, staging: string): Promise<void> {
  const root = versionsRoot();
  try {
    await installToPrefix(CODEMIE_PACKAGE_NAME, target, staging, {
      cwd: root,
      env: { [VERSIONED_INSTALL_ENV]: '1' },
      windowsHide: true,
      timeout: INSTALL_TIMEOUT_MS,
    });
  } catch (error) {
    if (!(error instanceof NpmError) || error.code !== NpmErrorCode.PERMISSION_ERROR) throw error;
    throw new SelfUpdateError(
      `Failed to install ${CODEMIE_PACKAGE_NAME}@${target}: ${errorMessage(error.originalError ?? error)}\n` +
        `Hint: check that your user owns ${root} and the npm cache (npm config get cache)`
    );
  }
}

/** Downloads `target` into a staging folder, verifies it and moves it to `versions/<target>`. Leaves no staging folder behind. */
async function stageVersion(target: string, progress: (line: string) => void): Promise<void> {
  const staging = path.join(versionsRoot(), `${STAGING_PREFIX}${process.pid}-${randomBytes(4).toString('hex')}`);
  try {
    await fs.mkdir(staging, { recursive: true });
    progress(`Downloading ${CODEMIE_PACKAGE_NAME}@${target}…`);
    await downloadVersion(target, staging);

    progress('Verifying…');
    const problem = await verifyTree(staging, target);
    if (problem) throw new SelfUpdateError(problem);

    progress('Activating…');
    await placeVersion(staging, target);
  } catch (error) {
    await fs.rm(staging, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Points the active-version pointer at `target`, unless the global package or the lock changed hands
 * during the install. Returns why it did not, or null. The version folder stays either way: it is
 * complete, so the next update to this version reuses it and any other update prunes it.
 */
async function activate(target: string, globalPackage: GlobalPackage, lock: UpdateLock): Promise<InstallResult | null> {
  const pointer = await buildPointer(target, globalPackage);
  // Another installer owns the pointer and the update state now
  if (!(await lock.isHeld())) return { ok: false, reason: 'another CodeMie update took over', skipped: 'lock-held' };
  if (await globalPackageChanged(globalPackage)) {
    return yieldToHandInstall(
      `the global CodeMie package was changed by another install during this update, so ${target} was not activated`
    );
  }
  await writeActiveVersion(pointer);
  return null;
}

async function installLocked(
  target: string,
  progress: (line: string) => void,
  lock: UpdateLock
): Promise<InstallResult> {
  try {
    // Counted first, so an installer that dies in any later step still uses up an attempt
    await recordAttemptStart(target);
    const globalPackage = await readGlobalPackage();
    if (comparePrereleaseVersions(globalPackage.version, target) === 1) {
      return await yieldToHandInstall(
        `the global CodeMie package is ${globalPackage.version}, newer than ${target}, so ${target} was not installed`
      );
    }
    await fs.mkdir(versionsRoot(), { recursive: true });
    await sweepLeftovers(versionsRoot());

    if (await isCompleteTarget(versionDir(target), target)) progress(`Version ${target} is already installed`);
    else await stageVersion(target, progress);

    const notActivated = await activate(target, globalPackage, lock);
    if (notActivated) return notActivated;
  } catch (error) {
    const reason = errorMessage(error);
    logger.debug(`[installer] install of ${target} failed: ${reason}`);
    // After a takeover the state belongs to the other installer's attempt
    if (await lock.isHeld()) {
      await recordFailure(reason).catch((e) => logger.debug('[installer] could not record the failure:', e));
    }
    return { ok: false, reason };
  }

  progress(`CodeMie ${target} is installed`);
  await afterActivation(target);
  return { ok: true, version: target };
}

/**
 * Installs `target` into its own version folder and makes it the active version. Takes the update
 * lock itself; skips (`lock-held`) when another install runs or took the lock over meanwhile, with the {@link UpdateBlocker} when
 * this install or process must not update itself, and (`global-changed`) when the user installed the
 * global package by hand meanwhile. Every other failure is returned as `{ ok: false, reason }` and
 * recorded with `recordFailure`; a failure before the pointer write leaves the pointer alone.
 */
export async function runInstall(target: string, opts: InstallOptions): Promise<InstallResult> {
  const progress = (line: string): void => {
    logger.debug(`[installer] ${line}`);
    opts.onProgress?.(line);
  };
  if (!isValidVersionSegment(target)) return { ok: false, reason: `invalid version: ${target}` };
  const blocker = await updateBlocker();
  if (blocker) return { ok: false, reason: UPDATE_BLOCKER_REASONS[blocker], skipped: blocker };

  const lock = await acquireUpdateLock();
  if (!lock) return { ok: false, reason: 'another CodeMie update is in progress', skipped: 'lock-held' };
  const stopHeartbeat = lock.startHeartbeat();
  try {
    return await installLocked(target, progress, lock);
  } finally {
    stopHeartbeat();
    await lock.release();
  }
}
