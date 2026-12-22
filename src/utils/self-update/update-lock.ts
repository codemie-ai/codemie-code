import fs from 'node:fs/promises';
import { randomBytes, randomUUID } from 'node:crypto';
import { getCodemiePath } from '../paths.js';
import { logger } from '../logger.js';
import { isProcessAlive } from '../processes.js';

/**
 * The update lock: one lock for every install, kept in `~/.codemie/.update-lock` (the file the
 * fixed-age lock used, so an older CodeMie and this one contend for the same file).
 *
 * The file holds `{ pid, token, heartbeatAt }` and is created with O_EXCL. While the owner runs it
 * refreshes the file's mtime every {@link HEARTBEAT_INTERVAL_MS}. The mtime is the heartbeat of
 * record: `heartbeatAt` in the content is only the acquire time, and {@link readLockHolder} reports
 * the mtime as `heartbeatAt`. A lock is live while its PID is alive and its heartbeat is younger than
 * {@link STALE_AFTER_MS}. There is no fixed-age rule, so a slow install is never taken over.
 * Only the owner's token releases it.
 */

/** How often the owner refreshes the lock's mtime. */
export const HEARTBEAT_INTERVAL_MS = 30_000;
/** A heartbeat older than three intervals counts as dead. */
export const STALE_AFTER_MS = 3 * HEARTBEAT_INTERVAL_MS;
/** How often {@link waitForLockRelease} re-checks the holder. */
const POLL_INTERVAL_MS = 1_000;
/** How often {@link waitForLockRelease} reports that it still waits. */
const STILL_WAITING_INTERVAL_MS = 60_000;

export interface LockHolder {
  /** PID of the process that took the lock (0 when the file carries no readable owner, e.g. an older CodeMie). */
  pid: number;
  token: string;
  /** Last heartbeat: the lock file's mtime. */
  heartbeatAt: number;
}

export interface UpdateLock {
  token: string;
  /**
   * False once another process took the lock over (this one slept through its heartbeats, or lost a
   * takeover race). Checked before anything that must have one writer.
   */
  isHeld(): Promise<boolean>;
  /** Removes the lock file, only when it still holds this lock's token. Never throws. */
  release(): Promise<void>;
  /** Refreshes the lock's mtime on an interval until the returned stop function is called. The timer never keeps the process alive. */
  startHeartbeat(): () => void;
}

function lockPath(): string {
  return getCodemiePath('.update-lock');
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException)?.code;
}

/**
 * Reads the current holder. Returns null when no lock file exists. A file whose content is empty or
 * unreadable (an older CodeMie's lock, or one caught between create and write) reads as a holder with
 * pid 0 and an empty token, so it is judged by its mtime alone.
 */
export async function readLockHolder(): Promise<LockHolder | null> {
  const file = lockPath();
  let mtimeMs: number;
  try {
    mtimeMs = (await fs.stat(file)).mtimeMs;
  } catch {
    return null;
  }

  let pid = 0;
  let token = '';
  try {
    const parsed = JSON.parse(await fs.readFile(file, 'utf-8')) as { pid?: unknown; token?: unknown };
    if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) pid = parsed.pid;
    if (typeof parsed.token === 'string') token = parsed.token;
  } catch {
    // Empty or partial content: fall back to the mtime
  }
  return { pid, token, heartbeatAt: mtimeMs };
}

/** True while the holder's PID is alive (when it has one) and its heartbeat is fresh. */
export function isLockLive(holder: LockHolder): boolean {
  if (Date.now() - holder.heartbeatAt >= STALE_AFTER_MS) return false;
  return holder.pid <= 0 || isProcessAlive(holder.pid);
}

async function tryCreate(): Promise<UpdateLock | null> {
  const file = lockPath();
  const token = randomUUID();
  let handle;
  try {
    await fs.mkdir(getCodemiePath(), { recursive: true, mode: 0o700 });
    handle = await fs.open(file, 'wx');
  } catch (error) {
    if (errorCode(error) !== 'EEXIST') logger.debug('Could not create the update lock:', error);
    return null;
  }

  try {
    await handle.writeFile(JSON.stringify({ pid: process.pid, token, heartbeatAt: Date.now() }), 'utf-8');
  } catch (error) {
    logger.debug('Could not write the update lock:', error);
    await handle.close().catch(() => undefined);
    await fs.unlink(file).catch(() => undefined);
    return null;
  }
  await handle.close().catch(() => undefined);

  const isHeld = async (): Promise<boolean> => (await readLockHolder())?.token === token;

  return {
    token,
    isHeld,
    async release(): Promise<void> {
      if (!(await isHeld())) {
        logger.debug('Update lock not released (gone or owned by another process)');
        return;
      }
      await fs.unlink(file).catch(() => undefined);
      logger.debug('Released update lock');
    },
    startHeartbeat(): () => void {
      const timer = setInterval(() => {
        void (async () => {
          if (!(await isHeld())) return;
          const now = new Date();
          await fs.utimes(file, now, now);
        })().catch((error) => logger.debug('Update lock heartbeat failed:', error));
      }, HEARTBEAT_INTERVAL_MS);
      timer.unref();
      return () => clearInterval(timer);
    },
  };
}

/**
 * Moves a stale lock out of the way without ever deleting another holder's lock: the shared file is
 * renamed to a unique name first, and only a moved file that still holds `staleToken` is deleted. A
 * moved file with any other token (a contender took over in between) is linked back into place. When yet
 * another process created a lock meanwhile, that link fails and the moved lock is lost: its owner finds
 * out through {@link UpdateLock.isHeld} before it activates anything.
 *
 * @returns true when the stale lock is gone and this process may try to create its own
 */
async function takeOverStaleLock(staleToken: string): Promise<boolean> {
  const moved = `${lockPath()}.stale-${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    await fs.rename(lockPath(), moved);
  } catch (error) {
    // Gone already: another contender moved it; whoever creates the lock first wins
    return errorCode(error) === 'ENOENT';
  }

  let token = '';
  try {
    const parsed = JSON.parse(await fs.readFile(moved, 'utf-8')) as { token?: unknown };
    if (typeof parsed.token === 'string') token = parsed.token;
  } catch {
    // Empty or partial content: an older CodeMie's lock, matched by its empty token
  }

  if (token !== staleToken) {
    logger.debug('Update lock changed hands while taking it over; putting it back');
    await fs.link(moved, lockPath()).catch((error) => logger.debug('Could not put the update lock back:', error));
    await fs.unlink(moved).catch(() => undefined);
    return false;
  }
  await fs.unlink(moved).catch(() => undefined);
  return true;
}

/**
 * Takes the update lock, or returns null when a live holder owns it. A lock whose PID is dead or whose
 * heartbeat is stale is taken over once (see {@link takeOverStaleLock}); a process that loses that
 * race also gets null.
 */
export async function acquireUpdateLock(): Promise<UpdateLock | null> {
  const first = await tryCreate();
  if (first) {
    logger.debug('Acquired update lock');
    return first;
  }

  const holder = await readLockHolder();
  if (holder) {
    if (isLockLive(holder)) {
      logger.debug('Update lock already held by another process');
      return null;
    }
    logger.debug(`Taking over stale update lock (pid ${holder.pid}, last heartbeat ${Math.floor((Date.now() - holder.heartbeatAt) / 1000)}s ago)`);
    if (!(await takeOverStaleLock(holder.token))) return null;
  }

  const second = await tryCreate();
  logger.debug(second ? 'Acquired update lock after clearing stale lock' : 'Update lock already held by another process');
  return second;
}

/**
 * Waits while a live holder owns the lock. Calls `onWait` once at the start when there is one, then
 * polls the holder's liveness every `pollMs` and resolves when the lock is gone or its holder is dead.
 * `onStillWaiting` gets the minutes waited so far, once a minute. The wait ends by itself: an install is
 * limited in time, and a dead or sleeping holder goes stale.
 */
export async function waitForLockRelease(
  onWait: () => void,
  pollMs: number = POLL_INTERVAL_MS,
  onStillWaiting?: (minutes: number) => void
): Promise<void> {
  const held = async (): Promise<boolean> => {
    const holder = await readLockHolder();
    return holder !== null && isLockLive(holder);
  };

  if (!(await held())) return;
  onWait();
  const startedAt = Date.now();
  let reported = 0;
  while (await held()) {
    const intervals = Math.floor((Date.now() - startedAt) / STILL_WAITING_INTERVAL_MS);
    if (intervals > reported) {
      reported = intervals;
      onStillWaiting?.(Math.round((intervals * STILL_WAITING_INTERVAL_MS) / 60_000));
    }
    await new Promise<void>((resolve) => setTimeout(resolve, pollMs));
  }
}
