import { createHash, randomBytes } from 'node:crypto';
import { readFile, writeFile, mkdir, rename, unlink, readdir, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { getCodemiePath } from '@/utils/paths.js';
import { logger } from '@/utils/logger.js';

const PIN_DIR = getCodemiePath('otlp-session-project');
const TTL_MS = 24 * 60 * 60 * 1000; // 24h - long enough for a `--resume`d session the next day.
/** A proxy-origin pin is rewritten only once it is this old, not on every hook's read. */
const REFRESH_AFTER_MS = 60 * 60 * 1000;
/** A refresh temp file older than this was left by a killed hook (a live rewrite takes milliseconds). */
const ORPHAN_TMP_MS = 60 * 1000;

/** Where a pinned project came from: `proxy` = the proxy profile's analytics project; absent = config or env. */
export type PinOrigin = 'proxy';

interface PinEntry {
  project: string;
  pinnedAt: number;
  origin?: PinOrigin;
  /**
   * The destination a `proxy`-origin pin was taken under (its environment and login, as `spoolSegment` names them).
   * Absent on pins of older CLIs and on pins taken with no stored destination: those are bound to none.
   */
  dest?: string;
}

/** A pin taken under another destination (environment or login) than `binding` no longer names the session's project. */
function boundElsewhere(entry: PinEntry, binding: string | undefined): boolean {
  return binding !== undefined && entry.dest !== undefined && entry.dest !== binding;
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
      if (entry.origin === 'proxy' && Date.now() - entry.pinnedAt >= REFRESH_AFTER_MS) await refreshPin(file, entry);
      return entry;
    }
  } catch {
    return undefined;
  }
  // Expired: best-effort cleanup so a long-dead session's pin (and any temp file of it) doesn't accumulate forever.
  await removeOrphanTemps(file);
  try {
    await unlink(file);
  } catch {
    /* already gone, or a concurrent writer just replaced it: either is fine */
  }
  return undefined;
}

/**
 * A proxy-origin pin lives as long as its session is active: a read of a pin older than `REFRESH_AFTER_MS` moves its
 * `pinnedAt` to now. Atomic (temp file in the pin's directory, then rename over the pin), so a concurrent hook of the
 * same session never reads a truncated pin. Best-effort; a failed rewrite leaves the pin as it was. Temp files of
 * this pin that a killed hook left behind are removed first.
 */
async function refreshPin(file: string, entry: PinEntry): Promise<void> {
  await removeOrphanTemps(file);
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify({ ...entry, pinnedAt: Date.now() } satisfies PinEntry));
    await rename(tmp, file);
  } catch (err) {
    await unlink(tmp).catch(() => undefined);
    logger.debug(`[session-project-pin] pin refresh failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Removes `<pin>.<pid>.<rand>.tmp` files of `file` older than `ORPHAN_TMP_MS`. Best-effort. */
async function removeOrphanTemps(file: string): Promise<void> {
  try {
    const prefix = `${basename(file)}.`;
    const dir = dirname(file);
    for (const name of await readdir(dir)) {
      if (!name.startsWith(prefix) || !name.endsWith('.tmp')) continue;
      const path = join(dir, name);
      const { mtimeMs } = await stat(path).catch(() => ({ mtimeMs: Date.now() }));
      if (Date.now() - mtimeMs > ORPHAN_TMP_MS) await unlink(path).catch(() => undefined);
    }
  } catch {
    /* unreadable directory: nothing to clean */
  }
}

/**
 * The project pinned for this session's first hook, with its origin, if any and not past its TTL
 * (a `proxy`-origin pin refreshes its TTL on a read once it is an hour old). An origin other than `proxy` reads as absent.
 * `undefined` when unpinned (first hook of the session, or an expired/corrupt pin), and when the pin was taken under
 * another destination than `binding` (the stored destination's environment and login now): the session keeps its
 * project only across a project change on the same environment and login.
 */
export async function readPinnedProjectName(sessionId: string, binding?: string): Promise<PinnedProject | undefined> {
  if (!sessionId) {
    return undefined;
  }
  const entry = await readPin(sessionId);
  return entry && !boundElsewhere(entry, binding) ? toPinned(entry) : undefined;
}

/**
 * The destination the session's live pin was taken under (`dest`, as `spoolSegment` names it), whatever the stored
 * destination is now; undefined for an unpinned session or a pin bound to none.
 */
export async function readPinBinding(sessionId: string): Promise<string | undefined> {
  if (!sessionId) return undefined;
  return (await readPin(sessionId))?.dest;
}

/** Replaces the pin (temp file, then rename), so a concurrent hook of the session never reads a truncated one. */
async function replacePin(file: string, entry: PinEntry): Promise<void> {
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(entry));
    await rename(tmp, file);
  } catch (err) {
    await unlink(tmp).catch(() => undefined);
    logger.debug(`[session-project-pin] pin replace failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Pins `project` (already resolved, non-blank) as this session's project, for every later
 * hook to read back unchanged — the fix for a session whose cwd-resolved project would
 * otherwise be re-derived (and could drift) on every single hook.
 *
 * Hooks of one session can run concurrently, so the write is exclusive (`wx`): the first
 * hook to get here wins and every later/concurrent one, including this call's own loser,
 * reads back and returns the winner's value (project and origin) instead of its own — one
 * project per session, regardless of write order. `origin` is stored only for `proxy`. `binding` (the destination the
 * project was taken under) is stored with a `proxy` pin; a pin found under another destination is replaced by this one.
 */
export async function pinProjectName(sessionId: string, project: string, origin?: PinOrigin, binding?: string): Promise<PinnedProject> {
  const own: PinnedProject = origin === 'proxy' ? { project, origin } : { project };
  if (!sessionId || !project) {
    return own;
  }
  const file = pinFile(sessionId);
  try {
    await mkdir(dirname(file), { recursive: true });
    const entry: PinEntry = {
      project,
      pinnedAt: Date.now(),
      ...(own.origin ? { origin: own.origin, ...(binding ? { dest: binding } : {}) } : {}),
    };
    await writeFile(file, JSON.stringify(entry), { flag: 'wx' });
    return own;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      // One more read when the first sees no usable pin (e.g. the winner's `wx` file created but
      // not yet written): the winner's value, not ours, is the session's project.
      const existing = (await readPin(sessionId)) ?? (await readPin(sessionId));
      if (existing && own.origin && boundElsewhere(existing, binding)) {
        await replacePin(file, { project, pinnedAt: Date.now(), origin: own.origin, dest: binding });
        return own;
      }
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
