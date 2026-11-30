import { createHash, randomBytes } from 'node:crypto';
import { readFile, writeFile, mkdir, rename, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { getCodemiePath } from '@/utils/paths.js';
import { logger } from '@/utils/logger.js';

const PIN_DIR = getCodemiePath('otlp-session-project');
const TTL_MS = 24 * 60 * 60 * 1000; // 24h - long enough for a `--resume`d session the next day.

/** Where a pinned project came from: `proxy` = the proxy profile's analytics project; absent = config or env. */
export type PinOrigin = 'proxy';

interface PinEntry {
  project: string;
  pinnedAt: number;
  origin?: PinOrigin;
}

/** A session's pinned project and, for a proxy-profile project, its origin. */
export interface PinnedProject {
  project: string;
  origin?: PinOrigin;
}

function toPinned(entry: PinEntry): PinnedProject {
  return entry.origin === 'proxy' ? { project: entry.project, origin: 'proxy' } : { project: entry.project };
}

/** `session_id` is hook-supplied input; hashed so it can never escape `PIN_DIR` as a path. */
function pinFile(sessionId: string): string {
  const hash = createHash('sha256').update(sessionId).digest('hex');
  return join(PIN_DIR, `${hash}.json`);
}

async function readPin(sessionId: string): Promise<PinEntry | undefined> {
  const file = pinFile(sessionId);
  try {
    const raw = await readFile(file, 'utf-8');
    const entry = JSON.parse(raw) as PinEntry;
    if (typeof entry.project === 'string' && entry.project && Date.now() - entry.pinnedAt < TTL_MS) {
      if (entry.origin === 'proxy') await refreshPin(file, entry);
      return entry;
    }
  } catch {
    return undefined;
  }
  // Expired: best-effort cleanup so a long-dead session's pin doesn't accumulate forever.
  try {
    await unlink(file);
  } catch {
    /* already gone, or a concurrent writer just replaced it: either is fine */
  }
  return undefined;
}

/**
 * A proxy-origin pin lives as long as its session is active: every read moves its `pinnedAt` to now.
 * Atomic (temp file in the pin's directory, then rename over the pin), so a concurrent hook of the same
 * session never reads a truncated pin. Best-effort; a failed rewrite leaves the pin as it was.
 */
async function refreshPin(file: string, entry: PinEntry): Promise<void> {
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify({ ...entry, pinnedAt: Date.now() } satisfies PinEntry));
    await rename(tmp, file);
  } catch (err) {
    await unlink(tmp).catch(() => undefined);
    logger.debug(`[session-project-pin] pin refresh failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * The project pinned for this session's first hook, with its origin, if any and not past its TTL
 * (a `proxy`-origin pin refreshes its TTL on every read). An origin other than `proxy` reads as absent.
 * `undefined` when unpinned (first hook of the session, or an expired/corrupt pin).
 */
export async function readPinnedProjectName(sessionId: string): Promise<PinnedProject | undefined> {
  if (!sessionId) {
    return undefined;
  }
  const entry = await readPin(sessionId);
  return entry ? toPinned(entry) : undefined;
}

/**
 * Pins `project` (already resolved, non-blank) as this session's project, for every later
 * hook to read back unchanged — the fix for a session whose cwd-resolved project would
 * otherwise be re-derived (and could drift) on every single hook.
 *
 * Hooks of one session can run concurrently, so the write is exclusive (`wx`): the first
 * hook to get here wins and every later/concurrent one, including this call's own loser,
 * reads back and returns the winner's value (project and origin) instead of its own — one
 * project per session, regardless of write order. `origin` is stored only for `proxy`.
 */
export async function pinProjectName(sessionId: string, project: string, origin?: PinOrigin): Promise<PinnedProject> {
  const own: PinnedProject = origin === 'proxy' ? { project, origin } : { project };
  if (!sessionId || !project) {
    return own;
  }
  const file = pinFile(sessionId);
  try {
    await mkdir(dirname(file), { recursive: true });
    const entry: PinEntry = { project, pinnedAt: Date.now(), ...(own.origin ? { origin: own.origin } : {}) };
    await writeFile(file, JSON.stringify(entry), { flag: 'wx' });
    return own;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      // One more read when the first sees no usable pin (e.g. the winner's `wx` file created but
      // not yet written): the winner's value, not ours, is the session's project.
      const existing = (await readPin(sessionId)) ?? (await readPin(sessionId));
      if (existing) {
        return toPinned(existing);
      }
      // Lost the race against a write that then expired or vanished before we could read it
      // back (astronomically unlikely at a 24h TTL): fall through and use our own value.
    } else {
      logger.debug(`[session-project-pin] pin write failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    return own;
  }
}
