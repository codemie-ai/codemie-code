import { readdir, readFile, rm, unlink } from 'node:fs/promises';
import path from 'node:path';
import { getCodemiePath } from '../paths.js';
import { logger } from '../logger.js';
import { isValidVersionSegment, readActiveVersion, versionDir, versionsRoot } from './active-version.js';

const LEASES_DIR = '.leases';

/** True when a process with this PID exists; EPERM means it exists but is not ours. */
function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

/**
 * True when a live process holds a lease on the folder. A lease is `<folder>/.leases/<pid>`;
 * a lease of a dead PID protects nothing and is removed on the way.
 */
async function hasLiveLease(version: string): Promise<boolean> {
  const dir = path.join(versionDir(version), LEASES_DIR);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return false;
  }
  let live = false;
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    if (isPidAlive(Number(name))) {
      live = true;
    } else {
      await unlink(path.join(dir, name)).catch(() => undefined);
    }
  }
  return live;
}

/**
 * Version recorded by the running proxy daemon, or null. Read straight from the daemon state file:
 * the daemon manager lives in the CLI layer, which utils must not import. A state whose PID is dead
 * is a leftover and protects nothing.
 */
async function runningDaemonVersion(): Promise<string | null> {
  try {
    const raw = await readFile(getCodemiePath('proxy-daemon.json'), 'utf-8');
    const state = JSON.parse(raw) as { pid?: unknown; version?: unknown };
    if (typeof state.version !== 'string' || !isValidVersionSegment(state.version)) return null;
    if (typeof state.pid === 'number' && !isPidAlive(state.pid)) return null;
    return state.version;
  } catch {
    return null;
  }
}

/**
 * Removes installed version folders that nothing needs. Kept: the active and previous folders from the
 * pointer (install order, never semver), folders with a lease held by a live PID, and the folder of the
 * running daemon's version. Without a pointer nothing is pruned. Best effort: never throws.
 */
export async function pruneVersions(): Promise<void> {
  try {
    const pointer = await readActiveVersion();
    if (!pointer) return;

    const keep = new Set<string>([pointer.version]);
    if (pointer.previous) keep.add(pointer.previous);
    const daemonVersion = await runningDaemonVersion();
    if (daemonVersion) keep.add(daemonVersion);

    const entries = await readdir(versionsRoot(), { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || !isValidVersionSegment(entry.name) || keep.has(entry.name)) continue;
      try {
        if (await hasLiveLease(entry.name)) continue;
        await rm(versionDir(entry.name), { recursive: true, force: true });
        logger.debug(`[self-update] Pruned version folder ${entry.name}`);
      } catch (error) {
        logger.debug(`[self-update] Could not prune version folder ${entry.name}`, error);
      }
    }
  } catch (error) {
    logger.debug('[self-update] Pruning failed', error);
  }
}
