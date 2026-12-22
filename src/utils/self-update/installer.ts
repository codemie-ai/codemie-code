import fs from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { exec } from '../exec.js';
import { logger } from '../logger.js';
import { installToPrefix, isProcessAlive } from '../processes.js';
import { installIdentity, isInVersionsFolder } from '../install-identity.js';
import { NpmError, NpmErrorCode, SelfUpdateError } from '../errors.js';
import { comparePrereleaseVersions, compareVersions } from '../version-utils.js';
import { syncAfterInstall } from '../orca-plugin/offer.js';
import { getPlatformPackage } from '../../agents/plugins/codemie-code-binary.js';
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
import { acquireUpdateLock } from './update-lock.js';
import { clearUpdateState, recordAttemptStart, recordFailure } from './update-state.js';
import { pruneVersions } from './prune.js';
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
const KEYTAR_PROBE_TIMEOUT_MS = 30_000;
const START_PROBE_TIMEOUT_MS = 60_000;
const START_PROBE_KILL_GRACE_MS = 2_000;
const START_PROBE_REASON_MAX = 300;
/** Removed for the start check: these could lead its start-up code out of the throwaway home. */
const START_PROBE_UNSET_ENV = [
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
  'COPILOT_HOME',
  'GEMINI_HOME',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'CODEMIE_DEBUG',
];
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
 * Whether the opencode binary resolves from the running version, searched up to the filesystem root
 * as the CLI itself does (npm may hoist it). Some installs never have it: no package is published
 * for the platform, or optional dependencies are omitted.
 */
function opencodeResolvesInRunningVersion(): boolean {
  const { codeRoot } = installIdentity();
  return resolveOpencodeBinary(path.parse(codeRoot).root, codeRoot) !== null;
}

/**
 * Whether the running Node satisfies an `engines.node` range made of `>=`, `<` and `^` comparators
 * and `||`. A comparator in any other form counts as satisfied: the start check still decides.
 */
function runningNodeSatisfies(range: string): boolean {
  const node = process.versions.node.split('-')[0];
  return range.split('||').some((alternative) =>
    alternative
      .replace(/(>=|<|\^)\s+/g, '$1')
      .trim()
      .split(/\s+/)
      .every((comparator) => {
        const match = /^(>=|<|\^)v?(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(comparator);
        if (!match) return true;
        const [, operator, major, minor = '0', patch = '0'] = match;
        const order = compareVersions(node, `${major}.${minor}.${patch}`);
        if (operator === '<') return order < 0;
        return order >= 0 && (operator === '>=' || node.split('.')[0] === major);
      })
  );
}

/**
 * Starts the tree's own `codemie --version` and returns why it does not report `target`, or null.
 * It runs in a throwaway home: start-up migrations write there and not to the user's files, and no
 * active-version pointer exists there, so the entry runs its own code. Under NODE_ENV=test
 * `bin/codemie.js` skips its update check, notices and Orca steps.
 */
async function probeStart(entry: string, target: string): Promise<string | null> {
  const home = await fs.mkdtemp(path.join(tmpdir(), 'codemie-verify-'));
  try {
    const { code, stdout, stderr } = await exec(process.execPath, [entry, '--version'], {
      cwd: home,
      env: { HOME: home, USERPROFILE: home, CODEMIE_HOME: path.join(home, '.codemie'), NODE_ENV: 'test' },
      unsetEnv: START_PROBE_UNSET_ENV,
      timeout: START_PROBE_TIMEOUT_MS,
      killGraceMs: START_PROBE_KILL_GRACE_MS,
      closeStdin: true,
      windowsHide: true,
    });
    if (code !== 0) {
      const lines = (stderr || stdout).split('\n').map((line) => line.trim());
      const detail = lines.find((line) => /error/i.test(line)) ?? lines[0];
      return `the installed CLI does not start (exit code ${code}): ${detail.slice(0, START_PROBE_REASON_MAX)}`;
    }
    // Migration progress is printed before the version
    const reported = stdout.trim().split('\n').pop()?.trim() ?? '';
    if (reported === target) return null;
    return `the installed CLI reports version "${reported.slice(0, START_PROBE_REASON_MAX)}", not ${target}`;
  } catch (error) {
    return `the installed CLI does not start: ${errorMessage(error)}`;
  } finally {
    await fs.rm(home, { recursive: true, force: true }).catch((error) => logger.debug(`[installer] could not remove ${home}:`, error));
  }
}

/**
 * Checks an installed tree (a staging folder or `versions/<v>`): the package version is `target`,
 * the running Node satisfies its `engines.node`, every bin entry exists, its CLI starts and reports
 * `target`, and keytar and the opencode binary work from it unless they do not in the running
 * version either. Returns why the tree is not usable, or null when it is.
 */
async function verifyTree(root: string, target: string): Promise<string | null> {
  const pkgRoot = path.join(root, 'node_modules', ...CODEMIE_PACKAGE_NAME.split('/'));
  const pkgJson = path.join(pkgRoot, 'package.json');
  let pkg: { version?: unknown; bin?: unknown; engines?: { node?: unknown } };
  try {
    pkg = JSON.parse(await fs.readFile(pkgJson, 'utf-8')) as typeof pkg;
  } catch {
    return `${CODEMIE_PACKAGE_NAME} package.json is missing or unreadable`;
  }
  if (pkg.version !== target) return `installed version ${String(pkg.version)} does not match ${target}`;
  const nodeRange = pkg.engines?.node;
  if (typeof nodeRange === 'string' && !runningNodeSatisfies(nodeRange)) {
    return `version ${target} needs Node.js ${nodeRange}, this is ${process.versions.node}`;
  }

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

  if (!resolveOpencodeBinary(root, pkgRoot)) {
    if (opencodeResolvesInRunningVersion()) return 'the codemie-opencode platform binary does not resolve';
    logger.debug('[installer] no codemie-opencode platform binary here, as in the running version; not blocking the update');
  }

  return probeStart(path.join(pkgRoot, bin.codemie), target);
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
 * gives them a fixed modification time, so the inode and change time tell a reinstall. The pointer
 * counts too: the hand install's postinstall deletes it last, maybe after its files were first read here.
 */
async function globalFingerprint(dir: string): Promise<string> {
  const { dev, ino, ctimeNs } = await fs.stat(path.join(dir, 'package.json'), { bigint: true });
  const pointer = await fs.readFile(pointerPath(), 'utf-8').catch(() => '');
  return [dev, ino, ctimeNs, pointer].join(':');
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

async function installLocked(target: string, progress: (line: string) => void): Promise<InstallResult> {
  const root = versionsRoot();
  let staging: string | null = null;
  try {
    // Counted first, so an installer that dies in any later step still uses up an attempt
    await recordAttemptStart(target);
    const globalPackage = await readGlobalPackage();
    if (comparePrereleaseVersions(globalPackage.version, target) === 1) {
      return await yieldToHandInstall(
        `the global CodeMie package is ${globalPackage.version}, newer than ${target}, so ${target} was not installed`
      );
    }
    await fs.mkdir(root, { recursive: true });
    await sweepLeftovers(root);

    if (await isCompleteTarget(versionDir(target), target)) {
      progress(`Version ${target} is already installed`);
    } else {
      staging = path.join(root, `${STAGING_PREFIX}${process.pid}-${randomBytes(4).toString('hex')}`);
      await fs.mkdir(staging, { recursive: true });
      progress(`Downloading ${CODEMIE_PACKAGE_NAME}@${target}…`);
      await downloadVersion(target, staging);

      progress('Verifying…');
      const problem = await verifyTree(staging, target);
      if (problem) throw new SelfUpdateError(problem);

      progress('Activating…');
      await placeVersion(staging, target);
      staging = null;
    }

    const pointer = await buildPointer(target, globalPackage);
    // Last step before the write. The version folder stays: it is complete, so the next update to
    // this version reuses it and any other update prunes it.
    if (await globalPackageChanged(globalPackage)) {
      return await yieldToHandInstall(
        `the global CodeMie package was changed by another install during this update, so ${target} was not activated`
      );
    }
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
 * lock itself; skips (`lock-held`) when another install runs, with the {@link UpdateBlocker} when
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
    return await installLocked(target, progress);
  } finally {
    stopHeartbeat();
    await lock.release();
  }
}
