import { existsSync } from 'node:fs';
import { readdir, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { getDirname } from '@/utils/paths.js';
import { isProcessAlive, spawnDetached } from '@/utils/processes.js';
import { logger } from '@/utils/logger.js';
import { leaseVersionFolderFor } from '@/utils/self-update/version-lease.js';
import { normalizeUrlForKey } from '@/utils/credential-crypto.js';
import {
  backgroundHeldBack,
  carriedFields,
  getLockPath,
  lastAttemptAt,
  lastSignInOf,
  LOCK_MAX_AGE_MS,
  readLock,
  recordStreak,
  restartStreakAtLiveAttempt,
  sameLock,
  serialiseLockDecision,
  streakField,
  unansweredStreak,
  writeLockAtomically,
  type CompletedSignIn,
  type LoginLock,
} from '@/providers/plugins/sso/sso.login-lock.js';
import type { SignInOrigin } from '@/providers/plugins/sso/proxy/request-origin.js';

export { clearUnansweredStreak, getLastSignInAt } from '@/providers/plugins/sso/sso.login-lock.js';

export type DetachedLoginOutcome = 'started' | 'in-progress' | 'cooldown' | 'signed-in-recently' | 'failed';

const COOLDOWN_MS = 30_000;
const UNREADABLE_LOCK_GRACE_MS = 5_000;
/**
 * Minimum age before `sweepOrphanedTmpFiles` removes a lock-update tmp file (see
 * `writeLockAtomically`). Far longer than a `writeFile`+`rename` pair ever takes, so a tmp file
 * from an in-flight call elsewhere is never touched — only one orphaned by a crash between the
 * `writeFile` and the `rename` gets swept.
 */
const ORPHANED_TMP_MAX_AGE_MS = 60_000;

/** How long a hook waits for a detached sign-in; stays below the 180s UserPromptSubmit hook timeout. */
export const SSO_LOGIN_WAIT_MS = 150_000;
const LOGIN_WAIT_POLL_MS = 1_000;

export type LoginWaitResult = { status: 'succeeded' } | { status: 'failed'; error?: string } | { status: 'timeout' };

/**
 * Lock writes are not atomic (`wx` open and write, the child-pid rewrite truncates
 * first), so a concurrent reader can briefly see an empty lock.
 */
async function isRecentlyModified(lockPath: string): Promise<boolean> {
  try {
    const { mtimeMs } = await stat(lockPath);
    return Date.now() - mtimeMs < UNREADABLE_LOCK_GRACE_MS;
  } catch {
    return false;
  }
}

async function removeLock(lockPath: string): Promise<void> {
  try {
    await unlink(lockPath);
  } catch {
    // Already gone
  }
}

/**
 * Best-effort cleanup of `<lockPath>.<pid>.<ts>.tmp` files left behind by a `tryCreateLock` call
 * that crashed (killed process, OOM) between `link()` publishing the lock and its own `finally`
 * block's `unlink()` running — the only way such a tmp file can outlive its own call. Only
 * removes files older than `ORPHANED_TMP_MAX_AGE_MS` so an in-flight call's own tmp file, on
 * another process, is never touched.
 */
async function sweepOrphanedTmpFiles(lockPath: string): Promise<void> {
  try {
    const dir = dirname(lockPath);
    const prefix = `${basename(lockPath)}.`;
    for (const entry of await readdir(dir)) {
      if (!entry.startsWith(prefix) || !entry.endsWith('.tmp')) {
        continue;
      }
      const tmpPath = join(dir, entry);
      try {
        const { mtimeMs } = await stat(tmpPath);
        if (Date.now() - mtimeMs > ORPHANED_TMP_MAX_AGE_MS) {
          await unlink(tmpPath).catch(() => {});
        }
      } catch {
        // Already gone or unreadable — ignore.
      }
    }
  } catch (error) {
    logger.debug('[sso-detached-login] Failed to sweep orphaned lock tmp files:', error);
  }
}

/**
 * Creates the lock; returns false if it already exists. `wx` fails EEXIST if the path is
 * already taken, same guarantee a prior `link()`-based dance here aimed for, but a concurrent
 * reader can briefly see the file after `open` but before `write` completes (open and write are
 * separate syscalls). That race was investigated in #624 and concluded not to be the actual
 * cause of the lock-stealing bug it was fixing — `isRecentlyModified`'s grace period below
 * already treats an unreadable-but-just-written lock as "in-progress" rather than corrupt, which
 * is the only consequence this race can have. Simplified back to `wx` rather than keep machinery
 * guarding a race that grace period already covers.
 *
 * A background attempt carries the replaced lock's unanswered streak; a user-driven one starts a new
 * count, since the user is there to answer it.
 */
async function tryCreateLock(lockPath: string, origin: SignInOrigin, replaced: LoginLock | null = null): Promise<boolean> {
  const lock: LoginLock = {
    pid: process.pid,
    startedAt: Date.now(),
    ...carriedFields(lastSignInOf(replaced)),
    ...streakField(origin === 'background' ? unansweredStreak(replaced) : 0),
  };
  try {
    await writeFile(lockPath, JSON.stringify(lock), { flag: 'wx' });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      return false;
    }
    throw error;
  }
}

/**
 * Removes the lock only if it is still the one the caller judged stale. Between the caller's read
 * and this unlink another caller may have replaced it with a fresh lock, and unlinking that one
 * would let both start a browser. An unreadable lock counts as changed once it is freshly written.
 */
async function removeLockIfUnchanged(lockPath: string, judged: LoginLock | null): Promise<boolean> {
  const current = await readLock(lockPath);
  if (!sameLock(current, judged) || (current === null && (await isRecentlyModified(lockPath)))) {
    return false;
  }
  await removeLock(lockPath);
  return true;
}

/** The outcome that blocks a new login given the lock found, or null when the lock may be replaced. */
async function blockingOutcome(
  lockPath: string,
  existing: LoginLock | null,
  url: string,
  origin: SignInOrigin
): Promise<DetachedLoginOutcome | null> {
  if (existing?.succeededAt !== undefined) {
    // This attempt already resolved (succeeded) — never fall into the isProcessAlive/
    // LOCK_MAX_AGE_MS branch below, which is for an UNRESOLVED attempt only. Without this
    // split, a succeeded sign-in whose process lingers past COOLDOWN_MS but still within
    // LOCK_MAX_AGE_MS (150s) would be misread as "still in progress", extending the intended
    // 30s post-success cooldown to as long as 150s (caught by blind review). Damp repeated
    // sign-ins for a short cooldown after the most recent success instead (PR #655 review).
    // The cooldown damps repeated sign-ins for the URL that just signed in; a sign-in for another
    // URL is not a repeat. A lock without a URL (older versions) damps every URL.
    const sameUrl = existing.url === undefined || normalizeUrlForKey(existing.url) === normalizeUrlForKey(url);
    // Cooldown elapsed, or the success was for another URL: the lock may be replaced.
    return sameUrl && Date.now() - existing.succeededAt < COOLDOWN_MS ? 'signed-in-recently' : null;
  }
  if (existing) {
    const age = Date.now() - existing.startedAt;
    if (age < LOCK_MAX_AGE_MS && isProcessAlive(existing.pid)) {
      return 'in-progress';
    }
    if (age < COOLDOWN_MS) {
      return 'cooldown';
    }
    // Nobody answered the last tab: background traffic (model discovery, token counts) waits out the
    // backoff instead of opening another one, and after the cap opens none at all; a user's own request
    // is not held back. The streak is shared by every CodeMie URL (see `unansweredStreak`).
    return origin === 'background' && backgroundHeldBack(existing) ? 'cooldown' : null;
  }
  // Unreadable but just written: its owner is mid-write, not a corrupt lock.
  return (await isRecentlyModified(lockPath)) ? 'in-progress' : null;
}

/** How often a lock that keeps changing under this call is re-judged before giving way to it. */
const MAX_LOCK_DECISIONS = 3;

/**
 * Returns the outcome that blocks a new login, or, once the lock is acquired, the lock it replaced
 * (null when there was none, or it was unreadable).
 */
function acquireLock(lockPath: string, url: string, origin: SignInOrigin): Promise<DetachedLoginOutcome | LoginLock | null> {
  return serialiseLockDecision(lockPath, async () => {
    await sweepOrphanedTmpFiles(lockPath);
    try {
      for (let decision = 0; decision < MAX_LOCK_DECISIONS; decision++) {
        if (await tryCreateLock(lockPath, origin)) {
          return null;
        }

        const existing = await readLock(lockPath);
        const blocked = await blockingOutcome(lockPath, existing, url, origin);
        if (blocked) {
          if (blocked === 'in-progress' && origin === 'user' && existing) {
            await restartStreakAtLiveAttempt(lockPath, existing);
          }
          return blocked;
        }

        // Stale or corrupt: replace it. Losing this race means another login just started.
        if (await removeLockIfUnchanged(lockPath, existing)) {
          return (await tryCreateLock(lockPath, origin, existing)) ? existing : 'in-progress';
        }
      }
      return 'in-progress';
    } catch (error) {
      logger.debug('[sso-detached-login] Failed to acquire lock:', error);
      return 'failed';
    }
  });
}

/**
 * Called by the detached sign-in process after a successful sign-in. Only the lock's owner may
 * update it. Marks the lock as succeeded (stamping `succeededAt`) rather than removing it
 * outright: a bare removal let every subsequent redirected response open a brand new browser
 * sign-in immediately, so a burst of still-ongoing redirects (e.g. the other proxied-request
 * consumers that don't yet pick up fresh credentials, or any other misconfiguration) opened the
 * browser again after every single one of them (PR #655 review). `acquireLock` damps repeated
 * sign-ins for the same URL for `COOLDOWN_MS` after `succeededAt`; after that window the lock is treated as stale
 * and replaced, so a genuinely NEW expiry later is never blocked for longer than one cooldown.
 */
export async function releaseLoginLockOnSuccess(): Promise<void> {
  try {
    const lockPath = getLockPath();
    const lock = await readLock(lockPath);
    if (lock?.pid === process.pid) {
      // The replaced sign-in of another URL stays recorded, so this success does not erase that URL's stamp.
      // `priorUnanswered` is left out on purpose: a completed sign-in ends the unanswered streak.
      const keepsOtherUrl = lock.lastSucceededUrl !== undefined
        && (lock.url === undefined || normalizeUrlForKey(lock.lastSucceededUrl) !== normalizeUrlForKey(lock.url));
      await writeLockAtomically(lockPath, {
        pid: lock.pid,
        startedAt: lock.startedAt,
        ...(lock.url !== undefined && { url: lock.url }),
        ...(keepsOtherUrl && { lastSucceededAt: lock.lastSucceededAt, lastSucceededUrl: lock.lastSucceededUrl }),
        succeededAt: Date.now(),
      });
      await recordStreak(lockPath, 0);
    }
  } catch (error) {
    logger.debug('[sso-detached-login] Failed to release lock:', error);
  }
}

/**
 * Called by the detached sign-in process after a failed sign-in, so a waiting hook can report the
 * child's error. Owner-only, like releaseLoginLockOnSuccess; acquireLock still treats the lock by
 * its (soon dead) pid, so cooldown/replace semantics are unchanged.
 */
export async function releaseLoginLockOnFailure(error: string): Promise<void> {
  try {
    const lockPath = getLockPath();
    const lock = await readLock(lockPath);
    if (lock?.pid === process.pid) {
      await writeLockAtomically(lockPath, { ...lock, failedAt: Date.now(), error });
    }
  } catch (err) {
    logger.debug('[sso-detached-login] Failed to stamp lock failure:', err);
  }
}

/**
 * Polls the sign-in lock until the detached login succeeds, fails (stamped, lock gone, or child
 * died without stamping) or the deadline passes. Never throws.
 */
export async function waitForDetachedSsoLogin(
  opts: { timeoutMs?: number; pollMs?: number } = {}
): Promise<LoginWaitResult> {
  const { timeoutMs = SSO_LOGIN_WAIT_MS, pollMs = LOGIN_WAIT_POLL_MS } = opts;
  const deadline = Date.now() + timeoutMs;
  const lockPath = getLockPath();
  for (;;) {
    try {
      const lock = await readLock(lockPath);
      if (lock?.succeededAt !== undefined) {
        return { status: 'succeeded' };
      }
      if (lock?.failedAt !== undefined) {
        return { status: 'failed', ...(lock.error !== undefined && { error: lock.error }) };
      }
      // A mid-write lock reads as null briefly; only call it gone when it is not freshly modified.
      if (lock ? !isProcessAlive(lock.pid) : !(await isRecentlyModified(lockPath))) {
        return { status: 'failed', error: 'the sign-in process exited without completing' };
      }
    } catch (error) {
      logger.debug('[sso-detached-login] Failed to poll sign-in lock:', error);
    }
    if (Date.now() >= deadline) {
      return { status: 'timeout' };
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, Math.max(0, deadline - Date.now()))));
  }
}

/**
 * Drops the lock of an attempt that never started. When an earlier sign-in or an unanswered streak
 * is on record the lock is kept as a failed attempt with no process behind it (an old `startedAt`
 * makes `acquireLock` replace it at once for a user, and adds nothing to the streak), so neither is
 * lost with the file. It is stamped failed at `lastAttempt`, the replaced attempt's last sign of
 * life, so a spawn that opened no tab does not restart the background backoff either.
 */
async function discardAttempt(
  lockPath: string,
  replacedSignIn: CompletedSignIn | undefined,
  priorUnanswered: number,
  lastAttempt: number
): Promise<void> {
  await recordStreak(lockPath, priorUnanswered);
  if (replacedSignIn === undefined && priorUnanswered === 0) {
    await removeLock(lockPath);
    return;
  }
  try {
    await writeLockAtomically(lockPath, {
      pid: process.pid,
      startedAt: 0,
      failedAt: lastAttempt,
      error: 'the sign-in process could not be started',
      ...carriedFields(replacedSignIn),
      ...streakField(priorUnanswered),
    });
  } catch (error) {
    logger.debug('[sso-detached-login] Failed to keep the earlier sign-in time:', error);
    await removeLock(lockPath);
  }
}

/**
 * Start a browser SSO sign-in in a detached process without waiting for it.
 * A lock file prevents concurrent sign-ins and enforces a cooldown after a
 * failed attempt — or after a successful one (see releaseLoginLockOnSuccess).
 * A `'background'` origin (traffic nobody is waiting on) is also refused with `'cooldown'`
 * while the backoff after unanswered sign-ins runs (`backoffMs`); a `'user'` one is not.
 * `origin` defaults to `'background'`, the fail-safe: a caller acting for a waiting user passes `'user'`.
 * Never throws.
 */
export async function startDetachedSsoLogin(
  codeMieUrl: string,
  origin: SignInOrigin = 'background'
): Promise<DetachedLoginOutcome> {
  const lockPath = getLockPath();

  const acquired = await acquireLock(lockPath, codeMieUrl, origin);
  if (typeof acquired === 'string') {
    return acquired;
  }

  const ownLock = await readLock(lockPath);
  const replacedSignIn = lastSignInOf(ownLock);
  const priorUnanswered = ownLock?.priorUnanswered ?? 0;
  const lastAttempt = acquired === null ? Date.now() : lastAttemptAt(acquired);

  try {
    const script = join(getDirname(import.meta.url), '../../../bin/sso-login.js');
    if (!existsSync(script)) {
      throw new Error(`Child script not found: ${script}`);
    }

    const pid = spawnDetached(process.execPath, [script, '--url', codeMieUrl], { windowsHide: true });
    if (pid <= 0) {
      throw new Error('Failed to spawn sign-in process');
    }
    await leaseVersionFolderFor(pid);

    await writeLockAtomically(lockPath, {
      pid,
      startedAt: Date.now(),
      url: codeMieUrl,
      ...carriedFields(replacedSignIn),
      ...streakField(priorUnanswered),
    });
    await recordStreak(lockPath, priorUnanswered + 1);
    return 'started';
  } catch (error) {
    logger.debug('[sso-detached-login] Failed to start sign-in:', error);
    await discardAttempt(lockPath, replacedSignIn, priorUnanswered, lastAttempt);
    return 'failed';
  }
}

const EXPIRED_LEAD = 'Your CodeMie sign-in session has expired — this is expected and not a problem with your prompt.';
const MANUAL_RESUME = 'After login completes, re-send your prompt.';
const OPEN_FAILED = `${EXPIRED_LEAD}\nCould not open the browser sign-in automatically. Run \`codemie profile login\`. ${MANUAL_RESUME}`;

/**
 * All user-facing re-auth text lives here. `resume: 'auto'` is for hooks that wait for the sign-in.
 * An undefined outcome means no browser sign-in was attempted (API key, unexpected gate error), so
 * the expiry is not assumed and no `codemie profile login` is suggested.
 */
export function describeLogin(
  outcome: DetachedLoginOutcome | undefined,
  opts: { resume?: 'auto' | 'manual'; wait?: LoginWaitResult } = {}
): string {
  const { resume = 'manual', wait } = opts;
  if (outcome === undefined && !wait) {
    return 'CodeMie could not verify your credentials. Check your CodeMie API key or profile configuration, then re-send your prompt.';
  }
  if (wait?.status === 'failed') {
    return `${EXPIRED_LEAD}\nThe browser sign-in did not complete: ${wait.error ?? 'unknown error'}.\nRun \`codemie profile login\` to sign in. ${MANUAL_RESUME}`;
  }
  if (wait?.status === 'succeeded') {
    // Reached only when the post-sign-in re-check still failed, e.g. the login was for another profile/URL.
    return `${EXPIRED_LEAD}\nThe browser sign-in finished, but this CodeMie profile is still not authenticated (the sign-in may have been for a different profile or URL).\nRun \`codemie profile login\` for this profile. ${MANUAL_RESUME}`;
  }
  if (wait?.status === 'timeout') {
    return `${EXPIRED_LEAD}\nThe browser sign-in did not finish in time.\nComplete it, or run \`codemie profile login\`. ${MANUAL_RESUME}`;
  }
  switch (outcome) {
    case 'started':
    case 'in-progress': {
      const opened =
        outcome === 'started'
          ? 'A browser sign-in window has been opened automatically.'
          : 'A browser sign-in is already in progress.';
      const next =
        resume === 'auto'
          ? 'Finish signing in and your prompt will continue automatically.'
          : `Complete the sign-in. ${MANUAL_RESUME}\nIf you closed the browser window, run \`codemie profile login\`.`;
      return `${EXPIRED_LEAD}\n${opened}\n${next}`;
    }
    case 'cooldown':
      return `${EXPIRED_LEAD}\nThe previous sign-in attempt did not complete. Run \`codemie profile login\`. ${MANUAL_RESUME}`;
    case 'signed-in-recently':
      return `A sign-in finished moments ago; re-send your prompt. If it is rejected again, wait about ${Math.round(COOLDOWN_MS / 1000)} seconds and re-send: a new sign-in then opens automatically.`;
    case 'failed':
    case undefined:
      return OPEN_FAILED;
    default: {
      // Compile-time exhaustiveness only: the caller must never see a throw for an unexpected value.
      const unexpected: never = outcome;
      void unexpected;
      return OPEN_FAILED;
    }
  }
}
