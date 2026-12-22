/**
 * Whether the running install may update itself through version folders, and why not. Only an npm
 * global install does: a git checkout, a project's own copy or the npx cache must keep running the
 * code that is there. Uses the file system alone and never runs npm.
 */

import fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { installIdentity } from '../install-identity.js';
import { logger } from '../logger.js';
import { getCodemieNpmPrefix, getNpmBinDir } from '../npm-prefix.js';
import { isElevatedProcess } from './elevation.js';

/** Why an update must not start. */
export type UpdateBlocker = 'not-global' | 'elevated' | 'not-writable';

/** One reason per blocker, for the debug log and the install result. */
export const UPDATE_BLOCKER_REASONS: Record<UpdateBlocker, string> = {
  'not-global': 'this CodeMie is not a global npm install',
  elevated: 'CodeMie does not update itself in an elevated process (root or Administrator)',
  'not-writable': 'the global CodeMie package is not writable by this user',
};

/** What an elevated user can do instead. */
export const ELEVATED_UPDATE_ADVICE =
  'Run CodeMie without elevation, or update it by hand with: npm install -g @codemieai/code';

/**
 * True when the global package root is where `npm install -g` puts it, under any prefix, and npm's
 * commands lead to it: `<prefix>\codemie.cmd` on Windows, and elsewhere a link in `<prefix>/bin` into
 * the package (any of its commands, because another package can take over one name). Links are
 * followed first, so an npm-linked checkout is judged by its real folder.
 */
export async function isNpmGlobalInstall(): Promise<boolean> {
  try {
    const root = await fs.realpath(installIdentity().globalRoot);
    const prefix = getCodemieNpmPrefix(root);
    if (!prefix) return false;
    // On Windows the prefix is only returned when npm's codemie.cmd is in it
    if (process.platform === 'win32') return true;

    const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf-8')) as { bin?: unknown };
    const names = typeof pkg.bin === 'object' && pkg.bin !== null ? Object.keys(pkg.bin) : [];
    for (const name of names) {
      const target = await fs.realpath(path.join(getNpmBinDir(prefix), name)).catch(() => null);
      if (target?.startsWith(root + path.sep)) return true;
    }
    return false;
  } catch (error) {
    logger.debug('[self-update] Could not tell whether this is a global npm install:', error);
    return false;
  }
}

/**
 * True when this process can create files in `dir`. On Windows `fs.access` ignores the folder's
 * permissions (ACLs), so a uniquely named file is created there and removed again.
 */
export async function canWriteFolder(dir: string): Promise<boolean> {
  if (process.platform !== 'win32') {
    return fs.access(dir, fsConstants.W_OK).then(
      () => true,
      () => false
    );
  }

  const probe = path.join(dir, `.codemie-write-test-${process.pid}-${randomBytes(6).toString('hex')}`);
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(probe, 'wx');
  } catch {
    return false;
  }
  try {
    await handle.close();
  } catch (error) {
    logger.debug(`[self-update] Could not close ${probe}:`, error);
  } finally {
    // `recursive` turns the retries on: antivirus and indexers hold new files for a moment
    await fs
      .rm(probe, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      .catch((error) => logger.debug(`[self-update] Could not remove ${probe}:`, error));
  }
  return true;
}

/**
 * Why this process must not install updates, or null when it may. An elevated process is refused
 * because it would leave version folders the user's own commands cannot use or prune, and the
 * hand-off of an elevated process never runs them. The install kind comes first: running a checkout
 * without elevation would not make it updatable.
 */
export async function updateBlocker(): Promise<UpdateBlocker | null> {
  if (!(await isNpmGlobalInstall())) return 'not-global';
  if (isElevatedProcess()) return 'elevated';
  return (await canWriteFolder(installIdentity().globalRoot)) ? null : 'not-writable';
}
