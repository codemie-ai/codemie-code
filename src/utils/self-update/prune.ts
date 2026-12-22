import { readdir, readFile, rm } from 'node:fs/promises';
import { getCodemiePath } from '../paths.js';
import { logger } from '../logger.js';
import { isProcessAlive } from '../processes.js';
import { PROXY_DAEMON_STATE_FILE } from '../proxy-daemon-state-file.js';
import { isValidVersionSegment, readActiveVersion, versionDir, versionsRoot } from './active-version.js';
import { hasLiveLease } from './version-lease.js';

/**
 * Version recorded by the running proxy daemon, or null. Read straight from the daemon state file:
 * the daemon manager lives in the CLI layer, which utils must not import. A state whose PID is dead
 * is a leftover and protects nothing.
 */
async function runningDaemonVersion(): Promise<string | null> {
  try {
    const raw = await readFile(getCodemiePath(PROXY_DAEMON_STATE_FILE), 'utf-8');
    const state = JSON.parse(raw) as { pid?: unknown; version?: unknown };
    if (typeof state.version !== 'string' || !isValidVersionSegment(state.version)) return null;
    if (typeof state.pid === 'number' && !isProcessAlive(state.pid)) return null;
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
        if (await hasLiveLease(versionDir(entry.name))) continue;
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
