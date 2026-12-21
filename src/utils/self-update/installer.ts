import fs from 'node:fs/promises';
import { constants as fsConstants, existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { exec } from '../exec.js';
import { logger } from '../logger.js';
import { installToPrefix, isProcessAlive } from '../processes.js';
import { installIdentity } from '../install-identity.js';
import { SelfUpdateError } from '../errors.js';
import { syncAfterInstall } from '../orca-plugin/offer.js';
import { getPlatformPackage } from '../../agents/plugins/codemie-code-binary.js';
import {
  CODEMIE_PACKAGE_NAME,
  isValidVersionSegment,
  readActiveVersion,
  versionDir,
  versionPackageRoot,
  versionsRoot,
  writeActiveVersion,
  type ActiveVersion,
} from './active-version.js';
import { acquireUpdateLock } from './update-lock.js';
import { clearUpdateState, recordAttemptStart, recordFailure } from './update-state.js';
import { pruneVersions } from './prune.js';
import { isElevatedProcess } from './elevation.js';

/**
 * The installer every update path uses: installs a release into `~/.codemie/versions/<v>` with
 * `npm install --prefix`, never touching the global package, then points the active-version
 * pointer at it so the next command hands off to it.
 */

/** Set for npm's lifecycle scripts: `scripts/postinstall.mjs` skips its PATH and Orca steps under it. */
export const VERSIONED_INSTALL_ENV = 'CODEMIE_VERSIONED_INSTALL';

export type InstallResult =
  | { ok: true; version: string }
  | { ok: false; reason: string; skipped?: 'lock-held' | 'not-writable' };

export interface InstallOptions {
  /** True for the manual paths (self-update, update); false for the detached background path. */
  foreground: boolean;
  /** Receives one line per step. */
  onProgress?: (line: string) => void;
}

const INSTALL_TIMEOUT_MS = 15 * 60_000;
const KEYTAR_PROBE_TIMEOUT_MS = 30_000;
const RENAME_LIMIT_MS = 60_000;
const RENAME_FIRST_DELAY_MS = 100;
const RENAME_MAX_DELAY_MS = 5_000;
const RENAME_RETRY_CODES = new Set(['EPERM', 'EBUSY']);
const STAGING_PREFIX = '.staging-';
const TRASH_PREFIX = '.trash-';
const LEASES_DIR = '.leases';

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * True when this process may install updates: the global package root is writable and the process
 * is not elevated (root, or an elevated Administrator on Windows): an elevated run must not leave
 * version folders the user's own commands then cannot use or prune, and the hand-off of an elevated
 * process never runs them. Installs CodeMie does not own (admin-owned, Connect) therefore stay on
 * their version.
 */
export async function canWriteGlobalPackage(): Promise<boolean> {
  if (isElevatedProcess()) return false;
  try {
    await fs.access(installIdentity().globalRoot, fsConstants.W_OK);
    return true;
  } catch {
    return false;
  }
}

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

/** Platform binary of `@codemieai/codemie-opencode` (or the wrapper's), looked up from `pkgRoot` up to `root` only. */
function resolveOpencodeBinary(root: string, pkgRoot: string): string | null {
  const binName = process.platform === 'win32' ? 'codemie.exe' : 'codemie';
  const candidates = [getPlatformPackage(), '@codemieai/codemie-opencode'].filter((p): p is string => !!p);
  for (const pkg of candidates) {
    let dir = pkgRoot;
    for (;;) {
      const bin = path.join(dir, 'node_modules', ...pkg.split('/'), 'bin', binName);
      if (existsSync(bin)) return bin;
      if (path.resolve(dir) === path.resolve(root)) break;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return null;
}

/** Exit code and output of `require('keytar')` resolved from `pkgJson`. */
async function probeKeytar(pkgJson: string, cwd: string): Promise<{ code: number; output: string }> {
  const probe = await exec(
    process.execPath,
    ['-e', "require('node:module').createRequire(process.argv[1])('keytar')", pkgJson],
    { cwd, timeout: KEYTAR_PROBE_TIMEOUT_MS, windowsHide: true, closeStdin: true }
  ).catch((error: unknown) => ({ code: 1, stdout: '', stderr: errorMessage(error) }));
  return { code: probe.code, output: probe.stderr || probe.stdout };
}

let runningKeytar: Promise<boolean> | undefined;

/**
 * Whether keytar loads from the running version. Where it does not (Linux without libsecret,
 * containers, WSL) CodeMie runs without the keychain, so a new tree that fails the same way is no
 * worse and must not block every update. Probed once per process.
 */
function keytarLoadsInRunningVersion(): Promise<boolean> {
  runningKeytar ??= (async () => {
    const root = installIdentity().codeRoot;
    return (await probeKeytar(path.join(root, 'package.json'), root)).code === 0;
  })();
  return runningKeytar;
}

/**
 * Checks an installed tree (a staging folder or `versions/<v>`): the package version is `target`,
 * every bin entry exists, keytar loads from the tree (unless it does not load in the running
 * version either), and the opencode binary resolves from it.
 * Returns why the tree is not usable, or null when it is.
 */
async function verifyTree(root: string, target: string): Promise<string | null> {
  const pkgRoot = path.join(root, 'node_modules', ...CODEMIE_PACKAGE_NAME.split('/'));
  const pkgJson = path.join(pkgRoot, 'package.json');
  let pkg: { version?: unknown; bin?: unknown };
  try {
    pkg = JSON.parse(await fs.readFile(pkgJson, 'utf-8')) as typeof pkg;
  } catch {
    return `${CODEMIE_PACKAGE_NAME} package.json is missing or unreadable`;
  }
  if (pkg.version !== target) return `installed version ${String(pkg.version)} does not match ${target}`;

  const bin = typeof pkg.bin === 'object' && pkg.bin !== null ? (pkg.bin as Record<string, unknown>) : {};
  if (typeof bin.codemie !== 'string') return 'the codemie entry point is not declared';
  for (const [name, rel] of Object.entries(bin)) {
    if (typeof rel !== 'string' || !existsSync(path.join(pkgRoot, rel))) return `entry point ${name} is missing`;
  }

  const keytar = await probeKeytar(pkgJson, root);
  if (keytar.code !== 0) {
    if (await keytarLoadsInRunningVersion()) return `keytar does not load: ${keytar.output}`.trim();
    logger.debug('[installer] keytar does not load here, as in the running version; not blocking the update');
  }

  if (!resolveOpencodeBinary(root, pkgRoot)) return 'the codemie-opencode platform binary does not resolve';
  return null;
}

/** True when `dir` exists, is owned by this user (the hand-off refuses other owners) and passes {@link verifyTree}. */
async function isCompleteTarget(dir: string, target: string): Promise<boolean> {
  try {
    const stat = await fs.stat(dir);
    if (!stat.isDirectory()) return false;
    if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) return false;
  } catch {
    return false;
  }
  return (await verifyTree(dir, target)) === null;
}

async function hasLiveLease(dir: string): Promise<boolean> {
  try {
    const names = await fs.readdir(path.join(dir, LEASES_DIR));
    return names.some((name) => /^\d+$/.test(name) && isProcessAlive(Number(name)));
  } catch {
    return false;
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

/** The pointer for `target`: written over the running global package, keeping the old active version as `previous`. */
async function buildPointer(target: string): Promise<ActiveVersion> {
  const { globalRoot } = installIdentity();
  const globalDir = await fs.realpath(globalRoot).catch(() => globalRoot);
  const globalPkg = JSON.parse(await fs.readFile(path.join(globalRoot, 'package.json'), 'utf-8')) as { version?: unknown };
  if (typeof globalPkg.version !== 'string' || !globalPkg.version) {
    throw new SelfUpdateError('the global package has no version');
  }
  const current = await readActiveVersion();
  const previous = current ? (current.version !== target ? current.version : current.previous) : undefined;
  return {
    schema: 1,
    version: target,
    globalDir,
    installedOver: globalPkg.version,
    ...(previous ? { previous } : {}),
  };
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

async function installLocked(target: string, progress: (line: string) => void): Promise<InstallResult> {
  const root = versionsRoot();
  let staging: string | null = null;
  try {
    // Counted first, so an installer that dies in any later step still uses up an attempt
    await recordAttemptStart(target);
    await fs.mkdir(root, { recursive: true });
    await sweepLeftovers(root);

    if (await isCompleteTarget(versionDir(target), target)) {
      progress(`Version ${target} is already installed`);
    } else {
      staging = path.join(root, `${STAGING_PREFIX}${process.pid}-${randomBytes(4).toString('hex')}`);
      await fs.mkdir(staging, { recursive: true });
      progress(`Downloading ${CODEMIE_PACKAGE_NAME}@${target}…`);
      await installToPrefix(CODEMIE_PACKAGE_NAME, target, staging, {
        cwd: root,
        env: { [VERSIONED_INSTALL_ENV]: '1' },
        windowsHide: true,
        timeout: INSTALL_TIMEOUT_MS,
      });

      progress('Verifying…');
      const problem = await verifyTree(staging, target);
      if (problem) throw new SelfUpdateError(problem);

      progress('Activating…');
      await placeVersion(staging, target);
      staging = null;
    }

    const pointer = await buildPointer(target);
    await writeActiveVersion(pointer);
  } catch (error) {
    if (staging) await fs.rm(staging, { recursive: true, force: true }).catch(() => undefined);
    const reason = errorMessage(error);
    logger.debug(`[installer] install of ${target} failed: ${reason}`);
    await recordFailure(reason).catch((e) => logger.debug('[installer] could not record the failure:', e));
    return { ok: false, reason };
  }

  progress(`CodeMie ${target} is installed`);
  await afterActivation(target);
  return { ok: true, version: target };
}

/**
 * Installs `target` into its own version folder and makes it the active version. Takes the update
 * lock itself; skips (`lock-held`) when another install runs and (`not-writable`) when this user
 * could not update the global package. Every failure is returned as `{ ok: false, reason }` and
 * recorded with `recordFailure`; a failure before the pointer write leaves the pointer alone.
 */
export async function runInstall(target: string, opts: InstallOptions): Promise<InstallResult> {
  const progress = (line: string): void => {
    logger.debug(`[installer] ${line}`);
    opts.onProgress?.(line);
  };
  if (!isValidVersionSegment(target)) return { ok: false, reason: `invalid version: ${target}` };
  if (!(await canWriteGlobalPackage())) {
    return { ok: false, reason: 'the global CodeMie package is not writable by this user', skipped: 'not-writable' };
  }

  const lock = await acquireUpdateLock();
  if (!lock) return { ok: false, reason: 'another CodeMie update is in progress', skipped: 'lock-held' };
  const stopHeartbeat = lock.startHeartbeat();
  try {
    return await installLocked(target, progress);
  } finally {
    stopHeartbeat();
    await lock.release();
  }
}
