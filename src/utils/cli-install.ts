/**
 * CodeMie CLI installer
 *
 * `npm install -g` moves the installed package aside first and only then downloads the new one.
 * Until it finishes there is no `codemie` command, so every hook in every open agent session fails,
 * and an npm that is killed halfway (`taskkill /F` on a timeout) leaves no CodeMie at all.
 *
 * Here npm installs into a work folder next to the package while the old version keeps working. The
 * new version is started once, then two renames put it in place. Its path does not change, so hooks
 * and PATH stay valid. A failure before the renames leaves the old version as it was.
 *
 * Where the package cannot be swapped like that, npm installs over it as before.
 */

import { constants, existsSync } from 'fs';
import {
  access,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  stat,
  symlink
} from 'fs/promises';
import path from 'path';
import { renameWithRetry } from './atomic-write.js';
import { CliUpdateError, getErrorMessage, parseNpmError } from './errors.js';
import { exec } from './exec.js';
import { logger } from './logger.js';
import { getCodemieNpmPrefix, getCodemiePackageDir, getNpmBinDir, NPM_CONFIG_TIMEOUT_MS } from './npm-prefix.js';
import { isWindows } from './platform.js';
import { installGlobal } from './processes.js';

export const CLI_PACKAGE_NAME = '@codemieai/code';

// The package is large: antivirus, a slow disk or a slow network can push an install past one minute.
const INSTALL_TIMEOUT_MS = 3 * 60 * 1000;
const START_CHECK_TIMEOUT_MS = 60 * 1000;
const POSTINSTALL_TIMEOUT_MS = 60 * 1000;

// About 10 seconds. Windows antivirus and indexers open the files npm has just written; npm waits for them too.
const PACKAGE_RENAME_ATTEMPTS = 32;
const PACKAGE_RENAME_MAX_MS = 10 * 1000;

/**
 * The longest an update can take: two config lookups, npm, the start check, three renames (out, in, back) and
 * then npm again when the package has to be installed in place. The lock in cli-updater.ts must outlast it.
 */
export const CLI_INSTALL_MAX_MS =
  2 * NPM_CONFIG_TIMEOUT_MS +
  INSTALL_TIMEOUT_MS +
  START_CHECK_TIMEOUT_MS +
  3 * PACKAGE_RENAME_MAX_MS +
  Math.max(INSTALL_TIMEOUT_MS, POSTINSTALL_TIMEOUT_MS);

// npm skips dot folders in node_modules, so a leftover work folder is never taken for a package.
const WORK_DIR_PREFIX = '.codemie-update-';
// Longer than any update takes, so the folder of an update that is still running is never removed.
const ORPHANED_WORK_DIR_MS = 60 * 60 * 1000;

/**
 * Tells scripts/postinstall.mjs that it runs in the work folder, not in the final location. The value is a
 * file the script creates: without it npm did not run the script (`ignore-scripts`), so neither may the updater.
 */
const STAGED_INSTALL_ENV = 'CODEMIE_STAGED_INSTALL';

/**
 * Install a version of the CodeMie CLI over the running one.
 *
 * @param version - Exact version to install
 * @throws {NpmError} If npm fails or the install folder is not writable; the installed version is untouched
 * @throws {CliUpdateError} If the new version does not start or cannot be put in place
 */
export async function installCliVersion(version: string): Promise<void> {
  // No prefix: a dev checkout, `npm link` or another package manager's layout, there is no package folder to swap
  const prefix = getCodemieNpmPrefix();
  if (!prefix || !(await installAside(version, prefix))) {
    await installGlobal(CLI_PACKAGE_NAME, { version, force: true, timeout: INSTALL_TIMEOUT_MS });
  }
}

/** Install next to the running version and swap. `false`: nothing was changed, the package cannot be swapped. */
async function installAside(version: string, prefix: string): Promise<boolean> {
  const packageDir = getCodemiePackageDir(prefix);
  // Same volume as the package, so it can be renamed into place
  const modulesDir = path.resolve(packageDir, '..', '..');
  const workDir = await createWorkDir(version, modulesDir, packageDir);
  await removeOrphanedWorkDirs(modulesDir);
  const previousDir = path.join(workDir, 'previous');
  const postinstallMarker = path.join(workDir, 'postinstall-allowed');
  try {
    const stagedPrefix = path.join(workDir, 'next');
    await mkdir(stagedPrefix);
    await installGlobal(CLI_PACKAGE_NAME, {
      version,
      timeout: INSTALL_TIMEOUT_MS,
      prefix: stagedPrefix,
      env: { [STAGED_INSTALL_ENV]: postinstallMarker }
    });

    const stagedPackageDir = getCodemiePackageDir(stagedPrefix);
    await assertStarts(stagedPackageDir, version, path.join(workDir, 'home'));
    if (!(await isOnlyPackage(path.resolve(stagedPackageDir, '..', '..')))) return false;
    if (!(await swapPackage(packageDir, stagedPackageDir, previousDir))) return false;

    // The new version is in place and works: nothing below may report the update as failed
    await updateCommands(getNpmBinDir(stagedPrefix), getNpmBinDir(prefix), previousDir);
    if (existsSync(postinstallMarker)) {
      await runPostinstall(packageDir, prefix);
    }
    return true;
  } finally {
    // Without a package folder the work folder holds the only copy of the old version
    if (existsSync(packageDir)) {
      await removeDir(workDir);
    }
  }
}

/** Create the work folder, or fail before the download when the package cannot be replaced afterwards. */
async function createWorkDir(version: string, modulesDir: string, packageDir: string): Promise<string> {
  try {
    // Moving a folder to another parent needs write access to both parents and to the folder itself
    for (const dir of [modulesDir, path.dirname(packageDir), packageDir]) {
      await access(dir, constants.W_OK);
    }
    return await mkdtemp(path.join(modulesDir, WORK_DIR_PREFIX));
  } catch (error) {
    throw parseNpmError(error, `Failed to install ${CLI_PACKAGE_NAME}@${version}`);
  }
}

/** Run `codemie --version` of the staged copy, so a broken download never replaces a working CLI. */
async function assertStarts(packageDir: string, version: string, home: string): Promise<void> {
  await mkdir(home);
  try {
    const { code, stdout, stderr } = await exec(
      process.execPath,
      [path.join(packageDir, 'bin', 'codemie.js'), '--version'],
      {
        cwd: home,
        // A home of its own: start-up migrations must not touch the user's files before the version is installed
        env: { HOME: home, USERPROFILE: home, CODEMIE_HOME: path.join(home, '.codemie'), NODE_ENV: 'test' },
        timeout: START_CHECK_TIMEOUT_MS,
        closeStdin: true
      }
    );
    if (code === 0 && stdout.split(/\r?\n/).some(line => line.trim() === version)) return;
    logger.debug('Staged CLI start check failed', { code, stdout, stderr });
  } catch (error) {
    // It hung, was killed by a signal or could not be run at all
    logger.debug('Staged CLI start check did not finish:', error);
  }
  throw new CliUpdateError(`CodeMie CLI ${version} was downloaded but does not start; the installed version is kept`);
}

/**
 * Whether npm put nothing next to the package. A peer dependency goes there: the start check finds it in the
 * work folder, but moving the package alone would leave it behind.
 */
async function isOnlyPackage(modulesDir: string): Promise<boolean> {
  const [scope, name] = CLI_PACKAGE_NAME.split('/');
  const others = [
    ...(await readdir(modulesDir)).filter(entry => entry !== scope),
    ...(await readdir(path.join(modulesDir, scope))).filter(entry => entry !== name)
  ].filter(entry => !entry.startsWith('.'));
  if (others.length > 0) {
    logger.debug(`Installing the CLI in place, it needs packages next to it: ${others.join(', ')}`);
  }
  return others.length === 0;
}

/** Whether a failed rename means that a running process holds the files. */
function isInUse(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === 'EBUSY' || code === 'EPERM' || (code === 'EACCES' && isWindows());
}

/**
 * Put the staged package in place of the installed one, or leave the installed one where it was.
 *
 * @returns `false` when the installed package cannot be moved at all: in a container it belongs to an image layer
 */
async function swapPackage(packageDir: string, stagedPackageDir: string, previousDir: string): Promise<boolean> {
  try {
    await renameWithRetry(packageDir, previousDir, PACKAGE_RENAME_ATTEMPTS);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'EXDEV') {
      logger.debug('Installing the CLI in place, its folder cannot be renamed:', error);
      return false;
    }
    throw new CliUpdateError(
      isInUse(error)
        ? `The installed CodeMie CLI is in use and was not replaced (${getErrorMessage(error)}). ` +
            'Close agent sessions, run "codemie proxy stop", then "codemie self-update"'
        : `The installed CodeMie CLI was not replaced (${getErrorMessage(error)})`
    );
  }

  try {
    await renameWithRetry(stagedPackageDir, packageDir, PACKAGE_RENAME_ATTEMPTS);
  } catch (error) {
    try {
      await renameWithRetry(previousDir, packageDir, PACKAGE_RENAME_ATTEMPTS);
    } catch (restoreError) {
      throw new CliUpdateError(
        `The update stopped halfway and the codemie command does not work now (${getErrorMessage(restoreError)}). ` +
          `Move "${previousDir}" back to "${packageDir}", or run "npm install -g ${CLI_PACKAGE_NAME}"`
      );
    }
    throw new CliUpdateError(
      `The new CodeMie CLI could not be put in place, the installed version is kept (${getErrorMessage(error)})`
    );
  }
  return true;
}

/** The files in npm's bin folder. On Windows it is the prefix itself, so it always exists and holds node_modules. */
async function listCommands(binDir: string): Promise<string[]> {
  if (!existsSync(binDir)) return [];
  return (await readdir(binDir, { withFileTypes: true })).filter(entry => !entry.isDirectory()).map(entry => entry.name);
}

/** What a command in npm's bin folder runs: the link target on POSIX, the shim's text on Windows. */
async function readCommand(file: string): Promise<string | null> {
  try {
    return (await lstat(file)).isSymbolicLink() ? await readlink(file) : await readFile(file, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Add the commands that are new or changed in this version and remove the ones it no longer has. npm's links
 * and shims are relative to the prefix, so the staged ones are valid as they are; unchanged ones are not
 * touched, hooks may be running them.
 */
async function updateCommands(stagedBinDir: string, binDir: string, previousDir: string): Promise<void> {
  // npm links no commands with `bin-links=false`: then there is nothing to compare the installed ones with
  const files = await listCommands(stagedBinDir);
  if (files.length === 0) return;

  const failed: string[] = [];
  for (const file of files) {
    try {
      await updateCommand(path.join(stagedBinDir, file), path.join(binDir, file));
    } catch (error) {
      logger.warn(`Could not update the ${file} command: ${getErrorMessage(error)}`);
      failed.push(file);
    }
  }
  if (failed.length > 0) {
    logger.notice(`CodeMie CLI was updated, but these commands in ${binDir} were not: ${failed.join(', ')}`);
  }

  try {
    await removeDroppedCommands(stagedBinDir, binDir, previousDir);
  } catch (error) {
    logger.warn(`Could not remove the commands the new CLI version no longer has: ${getErrorMessage(error)}`);
  }
}

async function updateCommand(source: string, target: string): Promise<void> {
  const command = await readCommand(source);
  if (command === null || command === (await readCommand(target))) return;

  const temp = `${target}${WORK_DIR_PREFIX}tmp`;
  await rm(temp, { force: true });
  try {
    if ((await lstat(source)).isSymbolicLink()) {
      await symlink(command, temp);
    } else {
      await copyFile(source, temp);
    }
    await renameWithRetry(temp, target);
  } finally {
    // npm's bin folder is on PATH; after a successful rename there is nothing left to remove
    await rm(temp, { force: true });
  }
}

/** Remove the commands of the previous version that the new one does not have, as an in-place npm install does. */
async function removeDroppedCommands(stagedBinDir: string, binDir: string, previousDir: string): Promise<void> {
  const manifest = JSON.parse(await readFile(path.join(previousDir, 'package.json'), 'utf8')) as {
    bin?: Record<string, string>;
  };
  const files = Object.keys(manifest.bin ?? {}).flatMap(name =>
    isWindows() ? [name, `${name}.cmd`, `${name}.ps1`] : [name]
  );
  for (const file of files) {
    if ((await readCommand(path.join(stagedBinDir, file))) !== null) continue;
    // The name may belong to another package by now
    const command = (await readCommand(path.join(binDir, file)))?.replaceAll('\\', '/');
    const isOurs = isWindows()
      ? command?.includes(`/node_modules/${CLI_PACKAGE_NAME}/`)
      : command?.startsWith(`../lib/node_modules/${CLI_PACKAGE_NAME}/`);
    if (isOurs) {
      await rm(path.join(binDir, file), { force: true });
    }
  }
}

/** Run the package's postinstall from its final location: it records the package path (Orca plugin, PATH). */
async function runPostinstall(packageDir: string, prefix: string): Promise<void> {
  try {
    const result = await exec(process.execPath, [path.join(packageDir, 'scripts', 'postinstall.mjs')], {
      cwd: packageDir,
      env: { npm_config_global: 'true', npm_config_prefix: prefix },
      // The same settings in upper case, inherited from the user's environment, could win over the ones above
      unsetEnv: ['NPM_CONFIG_GLOBAL', 'NPM_CONFIG_PREFIX'],
      timeout: POSTINSTALL_TIMEOUT_MS,
      closeStdin: true
    });
    logger.debug(`CLI postinstall exited with code ${result.code}`);
  } catch (error) {
    logger.debug('CLI postinstall failed:', error);
  }
}

/** Remove work folders of updates that were interrupted, or whose old files were still in use on Windows. */
async function removeOrphanedWorkDirs(modulesDir: string): Promise<void> {
  try {
    for (const name of await readdir(modulesDir)) {
      if (!name.startsWith(WORK_DIR_PREFIX)) continue;
      const dir = path.join(modulesDir, name);
      if (Date.now() - (await stat(dir)).mtimeMs > ORPHANED_WORK_DIR_MS) {
        await removeDir(dir);
      }
    }
  } catch (error) {
    logger.debug('Could not clean up old CLI update folders:', error);
  }
}

/**
 * Without `maxRetries`: Node repeats it at every folder level, so one file in use deep in the old version (a
 * running .exe on Windows) would keep the user's command waiting for minutes.
 */
async function removeDir(dir: string): Promise<void> {
  try {
    await rm(dir, { recursive: true, force: true });
  } catch (error) {
    logger.debug(`Could not remove ${dir}, the next update will:`, error);
  }
}
