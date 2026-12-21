import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { getCodemiePath } from '../paths.js';
import { logger } from '../logger.js';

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

export interface LockHolder {
  /** PID of the process that took the lock (0 when the file carries no readable owner, e.g. an older CodeMie). */
  pid: number;
  token: string;
  /** Last heartbeat: the lock file's mtime. */
  heartbeatAt: number;
}

export interface UpdateLock {
  token: string;
  /** Removes the lock file, only when it still holds this lock's token. Never throws. */
  release(): Promise<void>;
  /** Refreshes the lock's mtime on an interval until the returned stop function is called. The timer never keeps the process alive. */
  startHeartbeat(): () => void;
}

function lockPath(): string {
  return getCodemiePath('.update-lock');
}

/** Alive means signal 0 is delivered or refused for permissions (a process of another user). */
function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'EPERM';
  }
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
  return holder.pid <= 0 || isPidAlive(holder.pid);
}

async function tryCreate(): Promise<UpdateLock | null> {
  const file = lockPath();
  const token = randomUUID();
  let handle;
  try {
    await fs.mkdir(getCodemiePath(), { recursive: true });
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

  return {
    token,
    async release(): Promise<void> {
      const holder = await readLockHolder();
      if (!holder || holder.token !== token) {
        logger.debug('Update lock not released (gone or owned by another process)');
        return;
      }
      await fs.unlink(file).catch(() => undefined);
      logger.debug('Released update lock');
    },
    startHeartbeat(): () => void {
      const timer = setInterval(() => {
        void (async () => {
          const holder = await readLockHolder();
          if (!holder || holder.token !== token) return;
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
 * Takes the update lock, or returns null when a live holder owns it. A lock whose PID is dead or whose
 * heartbeat is stale is removed and taken once; a process that loses that race also gets null.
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
    // Re-check the token right before removing, so a lock another process just took over is not deleted
    const again = await readLockHolder();
    if (!again || again.token !== holder.token) {
      logger.debug('Update lock changed hands while checking it');
      return null;
    }
    logger.debug(`Removing stale update lock (pid ${holder.pid}, last heartbeat ${Math.floor((Date.now() - holder.heartbeatAt) / 1000)}s ago)`);
    await fs.unlink(lockPath()).catch(() => undefined);
  }

  const second = await tryCreate();
  logger.debug(second ? 'Acquired update lock after clearing stale lock' : 'Update lock already held by another process');
  return second;
}

/**
 * Waits while a live holder owns the lock. Calls `onWait` once at the start when there is one, then
 * polls the holder's liveness every `pollMs` and resolves when the lock is gone or its holder is dead.
 */
export async function waitForLockRelease(onWait: () => void, pollMs: number = POLL_INTERVAL_MS): Promise<void> {
  const held = async (): Promise<boolean> => {
    const holder = await readLockHolder();
    return holder !== null && isLockLive(holder);
  };

  if (!(await held())) return;
  onWait();
  while (await held()) {
    await new Promise<void>((resolve) => setTimeout(resolve, pollMs));
  }
}
