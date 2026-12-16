import { createHash } from 'node:crypto';
import { mkdir, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getCodemiePath } from '@/utils/paths.js';
import { logger } from '@/utils/logger.js';

/*
 * Sessions a hook has reduced (EPMCDME-17748). The decision is sticky: once one hook of a session reduced its events,
 * every later hook of that session reduces too, whatever folder it reports (a Copilot session has no pinned project dir,
 * so a cwd that leaves the opted-in project would otherwise send its later events unreduced). It goes from off to on,
 * never back. Holds a path-free hash of agent and session id and a timestamp, never an identity.
 */

/** A marker that no reduced hook refreshed for this long is dropped. */
export const REDUCED_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** A reduced hook rewrites a marker older than this, so an active session's marker never expires. */
const REFRESH_AFTER_MS = 24 * 60 * 60 * 1000;

export function reducedSessionDir(): string {
  return getCodemiePath('analytics', 'state', 'reduced-sessions');
}

function markerName(agentName: string, sessionId: string): string {
  return `${createHash('sha256').update(`${agentName}\0${sessionId}`).digest('hex').slice(0, 32)}.json`;
}

async function markerAge(agentName: string, sessionId: string, now: number): Promise<number | undefined> {
  try {
    const info = await stat(join(reducedSessionDir(), markerName(agentName, sessionId)));
    return now - info.mtimeMs;
  } catch {
    return undefined;
  }
}

async function pruneExpired(now: number): Promise<void> {
  const dir = reducedSessionDir();
  for (const file of await readdir(dir).catch(() => [] as string[])) {
    if (!file.endsWith('.json')) continue;
    const info = await stat(join(dir, file)).catch(() => undefined);
    if (info && now - info.mtimeMs > REDUCED_SESSION_TTL_MS) await unlink(join(dir, file)).catch(() => undefined);
  }
}

/** Notes that this session was reduced. Durable (tmp + rename), written only when missing or stale. Never throws. */
export async function markReducedSession(agentName: string, sessionId: string, now: number = Date.now()): Promise<void> {
  if (!sessionId) return;
  const age = await markerAge(agentName, sessionId, now);
  if (age !== undefined && age <= REFRESH_AFTER_MS) return;
  try {
    const dir = reducedSessionDir();
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await pruneExpired(now);
    const target = join(dir, markerName(agentName, sessionId));
    const tmp = `${target}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify({ v: 1, at: now }), { mode: 0o600 });
    try {
      await rename(tmp, target);
    } catch (error) {
      await unlink(tmp).catch(() => undefined);
      throw error;
    }
  } catch (error) {
    logger.debug(`[reduced-session] marker not written: ${error instanceof Error ? error.name : 'error'}`);
  }
}

/** Whether an earlier hook of this session reduced it and the marker has not expired. Never throws. */
export async function isReducedSession(agentName: string, sessionId: string, now: number = Date.now()): Promise<boolean> {
  if (!sessionId) return false;
  const age = await markerAge(agentName, sessionId, now);
  return age !== undefined && age <= REDUCED_SESSION_TTL_MS;
}
