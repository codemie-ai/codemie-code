import { randomUUID } from 'node:crypto';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import { renameWithRetry } from '@/utils/atomic-write.js';
import { getCodemiePath } from '@/utils/paths.js';
import { isProcessAlive } from '@/utils/processes.js';
import { logger } from '@/utils/logger.js';
import type { PlatformUrlSource } from '@/providers/core/codemie-auth-helpers.js';
import { normalizeUrlForKey } from '@/utils/credential-crypto.js';

export interface LoginLock {
  pid: number;
  startedAt: number;
  /** CodeMie URL this lock's own sign-in was started for; absent in locks written by older versions. */
  url?: string;
  /** Epoch millis when this lock's own sign-in succeeded, if it has (see releaseLoginLockOnSuccess). */
  succeededAt?: number;
  /**
   * `succeededAt` of the sign-in this lock replaced. Read only by `getLastSignInAt`: the cooldown
   * and in-progress decisions in `acquireLock` look at `succeededAt` alone, so a carried stamp can
   * neither trigger nor extend them.
   */
  lastSucceededAt?: number;
  /** CodeMie URL of the sign-in `lastSucceededAt` belongs to; absent when that lock had none. */
  lastSucceededUrl?: string;
  /** Epoch millis when this lock's own sign-in failed, if it has (see releaseLoginLockOnFailure). */
  failedAt?: number;
  /** The sign-in child's failure reason, stamped with failedAt. */
  error?: string;
  /**
   * Consecutive sign-ins that went unanswered before this lock's own attempt (see `unansweredStreak`).
   * This version writes it on every unresolved lock, 0 included, so its absence marks a lock an older
   * version wrote: `readLock` gives such a lock the streak recorded beside it (`recordStreak`). Absent
   * after a success, which reads as 0.
   */
  priorUnanswered?: number;
}

/** How long an unresolved sign-in counts as running while its process is alive. */
export const LOCK_MAX_AGE_MS = 150_000;

/** Background sign-ins wait this long after one unanswered attempt, doubling per further one. */
export const BACKOFF_BASE_MS = 15 * 60_000;
/** Cap of the background backoff. */
export const BACKOFF_MAX_MS = 60 * 60_000;
/**
 * Unanswered sign-ins after which background callers open no more tabs at all, however long they wait,
 * until the user acts (a user-driven sign-in) or a sign-in completes.
 */
export const MAX_UNANSWERED_BACKGROUND = 5;

/**
 * How many sign-ins in a row went unanswered, counting the lock's own attempt: 0 without a lock or after
 * a success. Time alone never resets it: only a user-driven sign-in or a completed one does. A lock kept
 * for an attempt that never started, or cleared by a completed sign-in (`startedAt` 0), opened no tab
 * that is still waiting, so it adds nothing to the streak it carries.
 *
 * There is one streak for every CodeMie URL, by design: it counts the tabs the person at this machine
 * left unanswered, whatever URL they were for, so the cap bounds them all together. A streak per URL in
 * the one lock would not: each URL replacing the other's lock would start its count again, and two
 * expired URLs would never reach the cap. A completed sign-in to any URL ends the streak.
 */
export function unansweredStreak(lock: LoginLock | null): number {
  if (lock === null || lock.succeededAt !== undefined) {
    return 0;
  }
  return (lock.priorUnanswered ?? 0) + (lock.startedAt > 0 ? 1 : 0);
}

/** When the lock's attempt last showed signs of life: its failure, else its start. */
export function lastAttemptAt(lock: LoginLock): number {
  return lock.failedAt ?? lock.startedAt;
}

/** How long background callers wait after the last of `streak` unanswered sign-ins. */
export function backoffMs(streak: number): number {
  return streak <= 0 ? 0 : Math.min(BACKOFF_BASE_MS * 2 ** (streak - 1), BACKOFF_MAX_MS);
}

/** Whether a background sign-in must not replace this unresolved attempt: backoff still running, or the cap reached. */
export function backgroundHeldBack(existing: LoginLock): boolean {
  const streak = unansweredStreak(existing);
  return streak >= MAX_UNANSWERED_BACKGROUND || Date.now() - lastAttemptAt(existing) < backoffMs(streak);
}

/** The lock field that carries an unanswered streak to the next lock: written on every unresolved lock, 0 included. */
export function streakField(streak: number): Pick<LoginLock, 'priorUnanswered'> {
  return { priorUnanswered: streak };
}

function isStreak(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

export function getLockPath(): string {
  return getCodemiePath('sso-login.lock');
}

/**
 * Older versions rewrite the lock without `priorUnanswered`, which would start the streak again each time
 * one of them opens a tab: a proxy daemon started before an upgrade, or a second install sharing
 * ~/.codemie. So this version also records, in a file older versions never touch, the streak of the last
 * lock it wrote, and a lock without the field takes its earlier streak from there.
 */
interface StreakRecord {
  unanswered: number;
  /** When it was recorded: a sign-in completed after it ended that streak. */
  at: number;
}

function streakPath(lockPath: string): string {
  return `${lockPath}.streak`;
}

/** Records the unanswered streak of the lock just written; 0 removes the record. Never throws. */
export async function recordStreak(lockPath: string, streak: number): Promise<void> {
  try {
    if (streak > 0) {
      await writeFileAtomically(streakPath(lockPath), JSON.stringify({ unanswered: streak, at: Date.now() }));
    } else {
      await unlink(streakPath(lockPath));
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      logger.debug('[sso-detached-login] Failed to record the unanswered sign-in streak:', error);
    }
  }
}

/** The streak an older version's lock dropped: the recorded one, unless a sign-in completed since. */
async function droppedStreak(lockPath: string, lock: Pick<LoginLock, 'lastSucceededAt'>): Promise<number> {
  try {
    const record = JSON.parse(await readFile(streakPath(lockPath), 'utf-8')) as Partial<StreakRecord> | null;
    if (!isStreak(record?.unanswered) || typeof record.at !== 'number') {
      return 0;
    }
    return (lock.lastSucceededAt ?? 0) > record.at ? 0 : record.unanswered;
  } catch {
    return 0;
  }
}

export async function readLock(lockPath: string): Promise<LoginLock | null> {
  try {
    const lock = JSON.parse(await readFile(lockPath, 'utf-8')) as Partial<LoginLock> | null;
    if (typeof lock?.pid !== 'number' || typeof lock.startedAt !== 'number') {
      return null;
    }
    const olderVersion = !('priorUnanswered' in lock) && typeof lock.succeededAt !== 'number';
    return {
      pid: lock.pid,
      startedAt: lock.startedAt,
      ...(typeof lock.url === 'string' && { url: lock.url }),
      ...(typeof lock.succeededAt === 'number' && { succeededAt: lock.succeededAt }),
      ...(typeof lock.lastSucceededAt === 'number' && { lastSucceededAt: lock.lastSucceededAt }),
      ...(typeof lock.lastSucceededUrl === 'string' && { lastSucceededUrl: lock.lastSucceededUrl }),
      ...(typeof lock.failedAt === 'number' && { failedAt: lock.failedAt }),
      ...(typeof lock.error === 'string' && { error: lock.error }),
      ...(isStreak(lock.priorUnanswered) && { priorUnanswered: lock.priorUnanswered }),
      ...(olderVersion && streakField(await droppedStreak(lockPath, lock))),
    };
  } catch {
    return null;
  }
}

/**
 * Writes `data` to `path` through a temp file and `rename()`, which is atomic on the same filesystem, so
 * a concurrent reader sees the old content or the new one, never a partial write (a plain `writeFile`
 * truncates first). The temp name has a `randomUUID()`: several requests racing in one process can land
 * in the same millisecond, and a pid+timestamp name would let one overwrite another's pending temp file.
 * `<lockPath>.<pid>.<uuid>.tmp` names are what a crash can orphan for the lock's tmp sweep.
 */
async function writeFileAtomically(path: string, data: string): Promise<void> {
  const tmpPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(tmpPath, data);
  // On Windows a concurrent reader holding the file open makes the rename fail with EPERM for a moment: retry it.
  await renameWithRetry(tmpPath, path).catch(async (error) => {
    await unlink(tmpPath).catch(() => {});
    throw error;
  });
}

/** Atomically replaces an existing lock's content (see `writeFileAtomically`). */
export function writeLockAtomically(lockPath: string, lock: LoginLock): Promise<void> {
  return writeFileAtomically(lockPath, JSON.stringify(lock));
}

/** What decides whether two reads of a lock are the same lock. */
export function sameLock(a: LoginLock | null, b: LoginLock | null): boolean {
  if (a === null || b === null) {
    return a === b;
  }
  return a.pid === b.pid && a.startedAt === b.startedAt && a.succeededAt === b.succeededAt && a.failedAt === b.failedAt;
}

/**
 * Replacing a stale lock is read-judge-remove-create, so two callers judging the same stale lock
 * could each remove the other's fresh one. Callers in this process are serialised per lock path;
 * `removeLockIfUnchanged` covers other processes. A rare change between its read and unlink
 * remains open — the lock file has no atomic compare-and-delete.
 */
const lockDecisionTails = new Map<string, Promise<void>>();

export async function serialiseLockDecision<T>(lockPath: string, decide: () => Promise<T>): Promise<T> {
  const previous = lockDecisionTails.get(lockPath) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => gate);
  lockDecisionTails.set(lockPath, tail);
  await previous;
  try {
    return await decide();
  } finally {
    release();
    if (lockDecisionTails.get(lockPath) === tail) {
      lockDecisionTails.delete(lockPath);
    }
  }
}

/**
 * A user's own request met a sign-in still in progress: the user is there to answer its tab, so the
 * earlier unanswered ones no longer count and only this attempt does, as if the user had started it.
 * Call it inside `serialiseLockDecision`; a lock replaced since `live` was read is left alone. Never throws.
 */
export async function restartStreakAtLiveAttempt(lockPath: string, live: LoginLock): Promise<void> {
  if ((live.priorUnanswered ?? 0) === 0) {
    return;
  }
  try {
    if (!sameLock(await readLock(lockPath), live)) {
      return;
    }
    const restarted: LoginLock = { ...live, ...streakField(0) };
    await writeLockAtomically(lockPath, restarted);
    await recordStreak(lockPath, unansweredStreak(restarted));
  } catch (error) {
    logger.debug('[sso-detached-login] Failed to restart the unanswered sign-in streak:', error);
  }
}

/**
 * Called after any browser sign-in completed (`CodeMieSSO.authenticate`, so `codemie profile login`
 * too, which never takes the lock): ends the unanswered streak, so background sign-ins are no longer
 * held back. Any process may call it. A finished attempt is kept as one that opened no tab
 * (`startedAt` 0, as `discardAttempt` does), with its sign-in record intact; a live attempt keeps its
 * start, so it still reads as in progress, and loses only the earlier streak. The read-modify-write is
 * serialised with this process's lock decisions, and a lock another process replaced since the read is
 * left alone. Never throws.
 */
export async function clearUnansweredStreak(): Promise<void> {
  const lockPath = getLockPath();
  await serialiseLockDecision(lockPath, async () => {
    try {
      await recordStreak(lockPath, 0);
      const lock = await readLock(lockPath);
      if (lock === null || unansweredStreak(lock) === 0) {
        return;
      }
      const live = Date.now() - lock.startedAt < LOCK_MAX_AGE_MS && isProcessAlive(lock.pid);
      if (!sameLock(await readLock(lockPath), lock)) {
        return;
      }
      await writeLockAtomically(lockPath, { ...lock, ...streakField(0), ...(!live && { startedAt: 0 }) });
    } catch (error) {
      logger.debug('[sso-detached-login] Failed to clear the unanswered sign-in streak:', error);
    }
  });
}

export interface CompletedSignIn {
  at: number;
  /** URL the sign-in was for; undefined when the lock that recorded it predates URL tracking. */
  url?: string;
}

/** The most recent completed sign-in a lock knows about: its own, else the one it replaced. */
export function lastSignInOf(lock: LoginLock | null): CompletedSignIn | undefined {
  if (lock?.succeededAt !== undefined) {
    return { at: lock.succeededAt, ...(lock.url !== undefined && { url: lock.url }) };
  }
  if (lock?.lastSucceededAt !== undefined) {
    return { at: lock.lastSucceededAt, ...(lock.lastSucceededUrl !== undefined && { url: lock.lastSucceededUrl }) };
  }
  return undefined;
}

/** The lock fields that carry a replaced sign-in over to the next lock. */
export function carriedFields(signIn: CompletedSignIn | undefined): Pick<LoginLock, 'lastSucceededAt' | 'lastSucceededUrl'> {
  return signIn
    ? { lastSucceededAt: signIn.at, ...(signIn.url !== undefined && { lastSucceededUrl: signIn.url }) }
    : {};
}

/**
 * Time of the last completed sign-in for the CodeMie URL `source` resolves to, which survives a
 * newer in-progress or failed attempt taking over the lock; null when none is known. The lock
 * holds the sign-in it recorded and the one it replaced, and the one recorded for another URL is
 * not returned. A sign-in without a recorded URL, or a source that resolves to no URL, always
 * matches. Never throws: callers rely on an unreadable lock reading as no sign-in.
 */
export async function getLastSignInAt(source: PlatformUrlSource): Promise<number | null> {
  try {
    const lock = await readLock(getLockPath());
    const own = lock?.succeededAt !== undefined
      ? { at: lock.succeededAt, ...(lock.url !== undefined && { url: lock.url }) }
      : undefined;
    const carried = lock?.lastSucceededAt !== undefined
      ? { at: lock.lastSucceededAt, ...(lock.lastSucceededUrl !== undefined && { url: lock.lastSucceededUrl }) }
      : undefined;
    for (const signIn of [own, carried]) {
      if (signIn && (signIn.url === undefined || (await resolvesToUrl(source, signIn.url)))) {
        return signIn.at;
      }
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Whether the CodeMie URL `source` resolves to is `url`. Anything that cannot be told counts as a
 * match, so a sign-in is never hidden by a failure here. The resolver is loaded on demand: its
 * module pulls in the HTTP client, which this module (used by every hook) must not load up front.
 */
async function resolvesToUrl(source: PlatformUrlSource, url: string): Promise<boolean> {
  try {
    const { getPlatformUrl } = await import('@/providers/core/codemie-auth-helpers.js');
    const wanted = getPlatformUrl(source);
    return wanted === undefined || normalizeUrlForKey(wanted) === normalizeUrlForKey(url);
  } catch (error) {
    logger.debug('[sso-detached-login] Failed to resolve the sign-in URL of a source:', error);
    return true;
  }
}
