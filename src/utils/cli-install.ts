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
const INSTALL_TIMEOUT_MS = 5 * 60 * 1000;
const START_CHECK_TIMEOUT_MS = 60 * 1000;
const POSTINSTALL_TIMEOUT_MS = 60 * 1000;

/** The longest an update can take. The update lock in cli-updater.ts must not expire before that. */
export const CLI_INSTALL_MAX_MS =
  NPM_CONFIG_TIMEOUT_MS + INSTALL_TIMEOUT_MS + START_CHECK_TIMEOUT_MS + POSTINSTALL_TIMEOUT_MS;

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
  const prefix = getCodemieNpmPrefix();
  if (!prefix) {
    // A dev checkout, `npm link` or another package manager's layout: there is no package folder to swap
    await installGlobal(CLI_PACKAGE_NAME, { version, force: true, timeout: INSTALL_TIMEOUT_MS });
    return;
  }

  const packageDir = getCodemiePackageDir(prefix);
  // Same volume as the package, so the renames cannot turn into copies
  const modulesDir = path.resolve(packageDir, '..', '..');
  await removeOrphanedWorkDirs(modulesDir);

  const workDir = await createWorkDir(version, modulesDir, packageDir);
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
    await swapPackage(packageDir, stagedPackageDir, previousDir);

    // The new version is in place and works: nothing below may report the update as failed
    await updateCommands(getNpmBinDir(stagedPrefix), getNpmBinDir(prefix), previousDir);
    if (existsSync(postinstallMarker)) {
      await runPostinstall(packageDir, prefix);
    }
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
  const result = await exec(process.execPath, [path.join(packageDir, 'bin', 'codemie.js'), '--version'], {
    cwd: home,
    // A home of its own: start-up migrations must not touch the user's files before the version is installed
    env: { HOME: home, USERPROFILE: home, CODEMIE_HOME: path.join(home, '.codemie'), NODE_ENV: 'test' },
    timeout: START_CHECK_TIMEOUT_MS,
    closeStdin: true
  });

  const printed = result.stdout.split(/\r?\n/).map(line => line.trim());
  if (result.code !== 0 || !printed.includes(version)) {
    logger.debug('Staged CLI start check failed', { code: result.code, stdout: result.stdout, stderr: result.stderr });
    throw new CliUpdateError(`CodeMie CLI ${version} was downloaded but does not start; the installed version is kept`);
  }
}

/** Put the staged package in place of the installed one, or leave the installed one where it was. */
async function swapPackage(packageDir: string, stagedPackageDir: string, previousDir: string): Promise<void> {
  try {
    await renameWithRetry(packageDir, previousDir);
  } catch (error) {
    throw new CliUpdateError(
      `The installed CodeMie CLI is in use and was not replaced (${getErrorMessage(error)}). ` +
        'Close agent sessions, run "codemie proxy stop", then "codemie self-update"'
    );
  }

  try {
    await renameWithRetry(stagedPackageDir, packageDir);
  } catch (error) {
    await renameWithRetry(previousDir, packageDir);
    throw new CliUpdateError(
      `The new CodeMie CLI could not be put in place, the installed version is kept (${getErrorMessage(error)})`
    );
  }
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
  try {
    for (const entry of await readdir(stagedBinDir, { withFileTypes: true })) {
      if (entry.isDirectory()) continue;
      const source = path.join(stagedBinDir, entry.name);
      const target = path.join(binDir, entry.name);
      const command = await readCommand(source);
      if (command === null || command === (await readCommand(target))) continue;

      const temp = `${target}${WORK_DIR_PREFIX}tmp`;
      await rm(temp, { force: true });
      if (entry.isSymbolicLink()) {
        await symlink(command, temp);
      } else {
        await copyFile(source, temp);
      }
      await renameWithRetry(temp, target);
    }
    await removeDroppedCommands(stagedBinDir, binDir, previousDir);
  } catch (error) {
    logger.warn(`CodeMie CLI was updated, but some of its commands were not: ${getErrorMessage(error)}`);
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

async function removeDir(dir: string): Promise<void> {
  try {
    await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch (error) {
    logger.debug(`Could not remove ${dir}, the next update will:`, error);
  }
}
