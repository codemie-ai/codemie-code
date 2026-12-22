import { mkdir, readdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { installIdentity, isInVersionsFolder } from '../install-identity.js';
import { logger } from '../logger.js';
import { isProcessAlive } from '../processes.js';
import { isValidVersionSegment } from './active-version.js';

/**
 * Leases on version folders: `<folder>/.leases/<pid>` keeps a folder from being pruned while that
 * process lives. `bin/handoff.js` writes the lease of every command it hands off.
 */
const LEASES_DIR = '.leases';

/** True when a live process holds a lease on `folder`; leases of dead processes are removed on the way. */
export async function hasLiveLease(folder: string): Promise<boolean> {
  const dir = path.join(folder, LEASES_DIR);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return false;
  }
  let live = false;
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    if (isProcessAlive(Number(name))) {
      live = true;
    } else {
      await unlink(path.join(dir, name)).catch(() => undefined);
    }
  }
  return live;
}

/**
 * Keeps the version folder this code runs from while the detached child `pid`, started from the same
 * folder, lives: the lease of this process ends with it. Does nothing outside a version folder. Never throws.
 */
export async function leaseVersionFolderFor(pid: number): Promise<void> {
  try {
    // <versions>/<v>/node_modules/@codemieai/code
    const folder = path.resolve(installIdentity().codeRoot, '..', '..', '..');
    if (!isValidVersionSegment(path.basename(folder)) || !isInVersionsFolder(folder)) return;
    const dir = path.join(folder, LEASES_DIR);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, String(pid)), `${pid}\n`, 'utf-8');
  } catch (error) {
    logger.debug(`[self-update] Could not keep the version folder for process ${pid}:`, error);
  }
}
