import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getCodemiePath } from '@/utils/paths.js';
import { logger } from '@/utils/logger.js';

/*
 * The start of a fresh session (startup or /clear) whose analytics project could not be looked up: the proxy lookup failed,
 * e.g. on an unreadable or unparsable global config. No record may be made from a fallback project, so the start's events
 * are kept here, already masked and bounded, and sent with the first hook whose lookup succeeds and makes the record.
 * One file per session, named by a path-free hash, 0600; a session that never makes its record leaves it only this long.
 */
export const UNRESOLVED_START_TTL_MS = 24 * 60 * 60 * 1000;

/** What a held start needs to be built later exactly as at its own hook: the payload, folder, hook time and agent fields. */
export interface HeldStart {
  agent: string;
  cwd: string;
  /** ISO time of the start hook: the fallback timestamp of its events. */
  hookTime: string;
  agentFields: Record<string, unknown>;
  payload: Record<string, unknown>[];
}

export function unresolvedStartDir(): string {
  return getCodemiePath('analytics', 'state', 'unresolved-starts');
}

function fileName(sessionId: string): string {
  return `${createHash('sha256').update(sessionId).digest('hex').slice(0, 32)}.json`;
}

async function liveFiles(now: number): Promise<string[]> {
  const dir = unresolvedStartDir();
  const live: string[] = [];
  for (const file of await readdir(dir).catch(() => [] as string[])) {
    if (!file.endsWith('.json')) continue;
    const info = await stat(join(dir, file)).catch(() => undefined);
    if (!info) continue;
    if (now - info.mtimeMs > UNRESOLVED_START_TTL_MS) await unlink(join(dir, file)).catch(() => undefined);
    else live.push(file);
  }
  return live;
}

/** Keeps a session's start until its project resolves. Durable (tmp + rename); `true` only when it is on disk. Never throws. */
export async function holdUnresolvedStart(sessionId: string, held: HeldStart, now: number = Date.now()): Promise<boolean> {
  if (!sessionId) return false;
  try {
    const dir = unresolvedStartDir();
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await liveFiles(now);
    const target = join(dir, fileName(sessionId));
    const tmp = `${target}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify({ v: 1, ...held }), { mode: 0o600 });
    try {
      await rename(tmp, target);
    } catch (error) {
      await unlink(tmp).catch(() => undefined);
      throw error;
    }
    return true;
  } catch (error) {
    logger.debug(`[unresolved-start] start not held: ${error instanceof Error ? error.name : 'error'}`);
    return false;
  }
}

/** The held start of this session for `agent`, if any and not expired. Never throws. */
export async function readUnresolvedStart(sessionId: string, agent: string, now: number = Date.now()): Promise<HeldStart | undefined> {
  if (!sessionId) return undefined;
  const file = join(unresolvedStartDir(), fileName(sessionId));
  try {
    const info = await stat(file);
    if (now - info.mtimeMs > UNRESOLVED_START_TTL_MS) return undefined;
    const parsed: unknown = JSON.parse(await readFile(file, 'utf-8'));
    if (typeof parsed !== 'object' || parsed === null) return undefined;
    const held = parsed as Partial<HeldStart> & { v?: unknown };
    if (held.v !== 1 || held.agent !== agent || typeof held.cwd !== 'string' || typeof held.hookTime !== 'string') return undefined;
    if (!Array.isArray(held.payload) || typeof held.agentFields !== 'object' || held.agentFields === null) return undefined;
    return { agent: held.agent, cwd: held.cwd, hookTime: held.hookTime, agentFields: held.agentFields, payload: held.payload };
  } catch {
    return undefined;
  }
}

/** Removes the held start once its events were taken with the session's first record. Never throws. */
export async function clearUnresolvedStart(sessionId: string): Promise<void> {
  if (!sessionId) return;
  await unlink(join(unresolvedStartDir(), fileName(sessionId))).catch(() => undefined);
}

/** How many session starts wait for their analytics project, for `proxy status` / `doctor`. Never throws. */
export async function countUnresolvedStarts(now: number = Date.now()): Promise<number> {
  return (await liveFiles(now)).length;
}
