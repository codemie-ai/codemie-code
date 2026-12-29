import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile, access, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let tempDir: string;

vi.mock('@/utils/paths.js', () => ({
  getCodemiePath: (...parts: string[]) => join(tempDir, ...parts),
  getDirname: () => '/fake/dist/providers/plugins/sso',
}));
vi.mock('@/utils/processes.js', () => ({
  spawnDetached: vi.fn(),
  isProcessAlive: vi.fn(),
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, stat: vi.fn(actual.stat) };
});
vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs')>()),
  existsSync: vi.fn(() => true),
}));
vi.mock('@/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { existsSync, writeFileSync } from 'node:fs';
import { spawnDetached, isProcessAlive } from '@/utils/processes.js';
import {
  startDetachedSsoLogin,
  releaseLoginLockOnSuccess,
  releaseLoginLockOnFailure,
  waitForDetachedSsoLogin,
  describeLogin,
  getLastSignInAt,
  clearUnansweredStreak,
} from '../sso.detached-login.js';
import { backoffMs, unansweredStreak } from '../sso.login-lock.js';

const realStat = (await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')).stat;
const URL_ = 'https://codemie.example.com';
const source = { provider: 'ai-run-sso', baseUrl: URL_ };
const lockPath = (): string => join(tempDir, 'sso-login.lock');
const writeLock = (lock: unknown): Promise<void> => writeFile(lockPath(), typeof lock === 'string' ? lock : JSON.stringify(lock));
async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

describe('startDetachedSsoLogin', () => {
  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'sso-lock-'));
    vi.clearAllMocks();
    vi.mocked(existsSync).mockReturnValue(true);
    vi.mocked(spawnDetached).mockReturnValue(4242);
    vi.mocked(isProcessAlive).mockReturnValue(false);
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('starts a sign-in when there is no lock', async () => {
    expect(await startDetachedSsoLogin(URL_, 'user')).toBe('started');

    const [command, args, options] = vi.mocked(spawnDetached).mock.calls[0];
    expect(command).toBe(process.execPath);
    expect(args[1]).toBe('--url');
    expect(args[2]).toBe(URL_);
    expect(args[0]).toMatch(/sso-login\.js$/);
    expect(options).toEqual({ windowsHide: true });

    const lock = JSON.parse(await readFile(lockPath(), 'utf-8'));
    expect(lock).toMatchObject({ pid: 4242 });
  });

  it('reports in-progress for a fresh lock with a live pid', async () => {
    await writeLock({ pid: 1, startedAt: Date.now() - 5_000 });
    vi.mocked(isProcessAlive).mockReturnValue(true);

    expect(await startDetachedSsoLogin(URL_, 'user')).toBe('in-progress');
    expect(spawnDetached).not.toHaveBeenCalled();
  });

  it('reports cooldown for a dead pid within 30s', async () => {
    await writeLock({ pid: 1, startedAt: Date.now() - 5_000 });

    expect(await startDetachedSsoLogin(URL_, 'user')).toBe('cooldown');
    expect(spawnDetached).not.toHaveBeenCalled();
  });

  it('replaces a stale lock with a dead pid older than 30s', async () => {
    await writeLock({ pid: 1, startedAt: Date.now() - 31_000 });

    expect(await startDetachedSsoLogin(URL_, 'user')).toBe('started');
    expect(spawnDetached).toHaveBeenCalledTimes(1);
  });

  it('reports cooldown within 30s of a successful sign-in, even though its process has already exited (PR #655 review)', async () => {
    // The sign-in child's own process has exited after succeeding (isProcessAlive => false),
    // and its startedAt could be from well before the 30s window — succeededAt is the only
    // signal that a login just completed and repeated redirects should be damped.
    vi.mocked(isProcessAlive).mockReturnValue(false);
    await writeLock({ pid: 1, startedAt: Date.now() - 60_000, succeededAt: Date.now() - 5_000 });

    expect(await startDetachedSsoLogin(URL_, 'user')).toBe('signed-in-recently');
    expect(spawnDetached).not.toHaveBeenCalled();
  });

  it('does not report a successful sign-in as incomplete or send the user to `codemie profile login` during the post-success cooldown (EPMCDME-16568)', async () => {
    // `codemie profile login` signs in in-process without the lock, so following that advice
    // right after a successful sign-in opens yet another browser window.
    vi.mocked(isProcessAlive).mockReturnValue(false);
    await writeLock({ pid: 1, startedAt: Date.now() - 3_000, succeededAt: Date.now() - 1_000 });

    const text = describeLogin(await startDetachedSsoLogin(URL_, 'user'));

    expect(spawnDetached).not.toHaveBeenCalled();
    expect(text).not.toContain('did not complete');
    expect(text).not.toContain('codemie profile login');
    expect(text).toContain('re-send your prompt');
  });

  it('starts a new sign-in once the post-success cooldown has elapsed', async () => {
    vi.mocked(isProcessAlive).mockReturnValue(false);
    await writeLock({ pid: 1, startedAt: Date.now() - 60_000, succeededAt: Date.now() - 31_000 });

    expect(await startDetachedSsoLogin(URL_, 'user')).toBe('started');
    expect(spawnDetached).toHaveBeenCalledTimes(1);
  });

  it('starts a new sign-in once the cooldown elapses even if the succeeded process is still lingering (caught by blind review)', async () => {
    // A succeeded lock's own age (startedAt) and live pid must NOT fall through to the
    // isProcessAlive/LOCK_MAX_AGE_MS "in-progress" branch — that branch is for an unresolved
    // attempt, not a succeeded-but-slow-to-exit one. Without that split, this would wrongly
    // report 'in-progress' for up to 150s instead of releasing after the 30s cooldown.
    vi.mocked(isProcessAlive).mockReturnValue(true); // the succeeded process hasn't exited yet
    await writeLock({ pid: 1, startedAt: Date.now() - 40_000, succeededAt: Date.now() - 31_000 });

    expect(await startDetachedSsoLogin(URL_, 'user')).toBe('started');
    expect(spawnDetached).toHaveBeenCalledTimes(1);
  });

  it('replaces a lock with a live pid older than 150s', async () => {
    await writeLock({ pid: 1, startedAt: Date.now() - 151_000 });
    vi.mocked(isProcessAlive).mockReturnValue(true);

    expect(await startDetachedSsoLogin(URL_, 'user')).toBe('started');
  });

  it.each([['not json'], [{ pid: 'x' }], [{ startedAt: 1 }]])('treats an old corrupt lock (%j) as stale', async (lock) => {
    await writeLock(lock);
    const old = new Date(Date.now() - 10_000);
    await utimes(lockPath(), old, old);

    expect(await startDetachedSsoLogin(URL_, 'user')).toBe('started');
  });

  it.each([[''], ['not json']])('reports in-progress for a freshly written unreadable lock (%j)', async (lock) => {
    await writeLock(lock);

    expect(await startDetachedSsoLogin(URL_, 'user')).toBe('in-progress');
    expect(spawnDetached).not.toHaveBeenCalled();
  });

  it('fails and removes the lock when spawn returns -1', async () => {
    vi.mocked(spawnDetached).mockReturnValue(-1);

    expect(await startDetachedSsoLogin(URL_, 'user')).toBe('failed');
    expect(await exists(lockPath())).toBe(false);
  });

  it('fails and removes the lock when spawn throws', async () => {
    vi.mocked(spawnDetached).mockImplementation(() => {
      throw new Error('spawn failed');
    });

    expect(await startDetachedSsoLogin(URL_, 'user')).toBe('failed');
    expect(await exists(lockPath())).toBe(false);
  });

  it('fails and removes the lock when the child script is missing', async () => {
    vi.mocked(existsSync).mockReturnValue(false);

    expect(await startDetachedSsoLogin(URL_, 'user')).toBe('failed');
    expect(spawnDetached).not.toHaveBeenCalled();
    expect(await exists(lockPath())).toBe(false);
  });

  it('lets exactly one of two concurrent calls start a sign-in', async () => {
    vi.mocked(isProcessAlive).mockReturnValue(true);

    const results = await Promise.all([startDetachedSsoLogin(URL_, 'user'), startDetachedSsoLogin(URL_, 'user')]);

    expect([...results].sort()).toEqual(['in-progress', 'started']);
    expect(spawnDetached).toHaveBeenCalledTimes(1);
  });
});

describe('replacing a stale lock under contention', () => {
  const OTHER_PID = 999;
  const readLockFile = async (): Promise<Record<string, unknown>> => JSON.parse(await readFile(lockPath(), 'utf-8'));

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'sso-lock-'));
    vi.clearAllMocks();
    vi.mocked(existsSync).mockReturnValue(true);
    vi.mocked(spawnDetached).mockReturnValue(4242);
    // Pid 1 is the dead owner of the stale lock; every other pid is a live sign-in.
    vi.mocked(isProcessAlive).mockImplementation((pid: number) => pid !== 1);
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('lets exactly one of many parallel calls over one stale lock start a sign-in', async () => {
    await writeLock({ pid: 1, startedAt: Date.now() - 31_000 });

    const results = await Promise.all(Array.from({ length: 8 }, () => startDetachedSsoLogin(URL_, 'user')));

    expect(results.filter((outcome) => outcome === 'started')).toHaveLength(1);
    expect(results.filter((outcome) => outcome === 'in-progress')).toHaveLength(7);
    expect(spawnDetached).toHaveBeenCalledTimes(1);
  });

  it('lets exactly one of many parallel calls over one corrupt, old lock start a sign-in', async () => {
    await writeLock('not json');
    const old = new Date(Date.now() - 10_000);
    await utimes(lockPath(), old, old);

    const results = await Promise.all(Array.from({ length: 8 }, () => startDetachedSsoLogin(URL_, 'user')));

    expect(results.filter((outcome) => outcome === 'started')).toHaveLength(1);
    expect(spawnDetached).toHaveBeenCalledTimes(1);
  });

  it('does not remove a lock that another process replaced after this call judged it stale', async () => {
    await writeLock({ pid: 1, startedAt: Date.now() - 31_000 });
    // The staleness check is the gap between reading the lock and removing it: another process
    // wins the replacement there.
    vi.mocked(isProcessAlive).mockImplementation((pid: number) => {
      if (pid === 1) {
        writeFileSync(lockPath(), JSON.stringify({ pid: OTHER_PID, startedAt: Date.now() }));
        return false;
      }
      return true;
    });

    expect(await startDetachedSsoLogin(URL_, 'user')).toBe('in-progress');

    expect(spawnDetached).not.toHaveBeenCalled();
    expect(await readLockFile()).toMatchObject({ pid: OTHER_PID });
  });

  it('does not remove a corrupt lock that was rewritten after this call judged it stale', async () => {
    await writeLock('not json');
    const old = new Date(Date.now() - 10_000);
    await utimes(lockPath(), old, old);
    // A corrupt lock has no process to ask about: the gap is the grace-period check of its mtime.
    vi.mocked(stat).mockImplementationOnce(async (...args: Parameters<typeof stat>) => {
      const before = await realStat(...args);
      writeFileSync(lockPath(), JSON.stringify({ pid: OTHER_PID, startedAt: Date.now() }));
      return before;
    });

    expect(await startDetachedSsoLogin(URL_, 'user')).toBe('in-progress');

    expect(spawnDetached).not.toHaveBeenCalled();
    expect(await readLockFile()).toMatchObject({ pid: OTHER_PID });
  });

  it('still replaces the stale lock when nothing changed it in between', async () => {
    await writeLock({ pid: 1, startedAt: Date.now() - 31_000 });

    expect(await startDetachedSsoLogin(URL_, 'user')).toBe('started');

    expect(await readLockFile()).toMatchObject({ pid: 4242 });
  });

  it('does not wedge later calls after a call fails inside the lock decision', async () => {
    await writeLock({ pid: 1, startedAt: Date.now() - 31_000 });
    vi.mocked(isProcessAlive).mockImplementationOnce(() => {
      throw new Error('process table unavailable');
    });

    expect(await startDetachedSsoLogin(URL_, 'user')).toBe('failed');
    expect(await startDetachedSsoLogin(URL_, 'user')).toBe('started');
  });
});

describe('releaseLoginLockOnSuccess', () => {
  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'sso-lock-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('stamps an owned lock as succeeded rather than removing it (PR #655 review: damp repeated sign-ins)', async () => {
    const startedAt = Date.now();
    await writeLock({ pid: process.pid, startedAt });

    await releaseLoginLockOnSuccess();

    expect(await exists(lockPath())).toBe(true);
    const lock = JSON.parse(await readFile(lockPath(), 'utf-8'));
    expect(lock).toMatchObject({ pid: process.pid, startedAt });
    expect(lock.succeededAt).toBeTypeOf('number');
  });

  it('leaves a lock owned by another process untouched', async () => {
    const lock = { pid: process.pid + 1, startedAt: 1000 };
    await writeLock(lock);

    await releaseLoginLockOnSuccess();

    expect(JSON.parse(await readFile(lockPath(), 'utf-8'))).toEqual(lock);
  });

  it('does nothing when there is no lock', async () => {
    await expect(releaseLoginLockOnSuccess()).resolves.toBeUndefined();
  });
});

describe('describeLogin', () => {
  it('describes a started sign-in', () => {
    expect(describeLogin('started')).toContain('opened automatically');
  });

  it('describes an in-progress sign-in', () => {
    expect(describeLogin('in-progress')).toContain('already in progress');
  });

  it('describes a cooldown', () => {
    expect(describeLogin('cooldown')).toContain('codemie profile login');
  });

  it('describes a recent sign-in as finished, asks to re-send, and names the cooldown seconds', () => {
    const text = describeLogin('signed-in-recently');
    expect(text).toContain('re-send your prompt');
    expect(text).toContain('wait about 30 seconds');
    expect(text).not.toContain('expired');
    expect(text).not.toContain('did not complete');
    expect(text).not.toContain('codemie profile login');
  });

  it('returns the generic failure text for an unexpected outcome instead of throwing', () => {
    const unexpected = 'surprise' as unknown as Parameters<typeof describeLogin>[0];

    expect(() => describeLogin(unexpected)).not.toThrow();
    expect(describeLogin(unexpected)).toBe(describeLogin('failed'));
  });

  it('describes a failure', () => {
    expect(describeLogin('failed')).toContain('Could not open the browser sign-in');
  });

  it('says the sign-in finished but this profile is still unauthenticated after a succeeded wait', () => {
    const text = describeLogin('cooldown', { wait: { status: 'succeeded' } });
    expect(text).toContain('sign-in finished');
    expect(text).toContain('still not authenticated');
    expect(text).not.toContain('did not complete');
    expect(text).toContain('re-send your prompt');
  });

  it('gives neutral text without the expected-expiry lead when no sign-in was attempted', () => {
    const text = describeLogin(undefined);
    expect(text).not.toContain('expired');
    expect(text).not.toContain('codemie profile login');
    expect(text).toContain('re-send your prompt');
  });
});

describe('releaseLoginLockOnFailure', () => {
  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'sso-lock-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('stamps an owned lock as failed with the error', async () => {
    await writeLock({ pid: process.pid, startedAt: 1000 });

    await releaseLoginLockOnFailure('Authentication cancelled by user');

    const lock = JSON.parse(await readFile(lockPath(), 'utf-8'));
    expect(lock).toMatchObject({ pid: process.pid, startedAt: 1000, error: 'Authentication cancelled by user' });
    expect(lock.failedAt).toBeTypeOf('number');
  });

  it('leaves a lock owned by another process untouched', async () => {
    const lock = { pid: process.pid + 1, startedAt: 1000 };
    await writeLock(lock);

    await releaseLoginLockOnFailure('x');

    expect(JSON.parse(await readFile(lockPath(), 'utf-8'))).toEqual(lock);
  });
});

describe('waitForDetachedSsoLogin', () => {
  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'sso-lock-'));
    vi.clearAllMocks();
    vi.mocked(isProcessAlive).mockReturnValue(true);
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('returns succeeded when succeededAt is stamped mid-wait', async () => {
    await writeLock({ pid: 1, startedAt: Date.now() });
    setTimeout(() => void writeLock({ pid: 1, startedAt: Date.now(), succeededAt: Date.now() }), 30);

    expect(await waitForDetachedSsoLogin({ timeoutMs: 2_000, pollMs: 10 })).toEqual({ status: 'succeeded' });
  });

  it('returns failed with the stamped error', async () => {
    await writeLock({ pid: 1, startedAt: Date.now(), failedAt: Date.now(), error: 'Authentication cancelled by user' });

    expect(await waitForDetachedSsoLogin({ timeoutMs: 2_000, pollMs: 10 })).toEqual({
      status: 'failed',
      error: 'Authentication cancelled by user',
    });
  });

  it('returns failed immediately when the lock pid died without stamping', async () => {
    vi.mocked(isProcessAlive).mockReturnValue(false);
    await writeLock({ pid: 1, startedAt: Date.now() });

    const result = await waitForDetachedSsoLogin({ timeoutMs: 2_000, pollMs: 10 });

    expect(result.status).toBe('failed');
  });

  it('returns failed when there is no lock', async () => {
    expect((await waitForDetachedSsoLogin({ timeoutMs: 2_000, pollMs: 10 })).status).toBe('failed');
  });

  it('returns timeout when the deadline passes with a live pid', async () => {
    await writeLock({ pid: 1, startedAt: Date.now() });

    expect(await waitForDetachedSsoLogin({ timeoutMs: 50, pollMs: 10 })).toEqual({ status: 'timeout' });
  });
});

describe('describeLogin variants', () => {
  it('auto-resume text says it will continue automatically', () => {
    const text = describeLogin('started', { resume: 'auto' });
    expect(text).toContain('expected');
    expect(text).toContain('continue automatically');
    expect(text).not.toContain('re-send');
  });

  it('manual text tells the user to re-send', () => {
    const text = describeLogin('started');
    expect(text).toContain('expected');
    expect(text).toContain('re-send your prompt');
  });

  it('failed wait names the error and recovery', () => {
    const text = describeLogin('started', { wait: { status: 'failed', error: 'X' } });
    expect(text).toContain('X');
    expect(text).toContain('codemie profile login');
  });

  it('timed-out wait tells the user to re-send', () => {
    expect(describeLogin('started', { wait: { status: 'timeout' } })).toContain('re-send your prompt');
  });
});

describe('getLastSignInAt', () => {
  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'sso-lock-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('returns the succeededAt of the lock', async () => {
    await writeLock({ pid: 1, startedAt: 1_000, succeededAt: 5_000 });

    expect(await getLastSignInAt(source)).toBe(5_000);
  });

  it('returns null when there is no lock', async () => {
    expect(await getLastSignInAt(source)).toBeNull();
  });

  it('returns null while an attempt that never followed a sign-in holds the lock', async () => {
    await writeLock({ pid: 1, startedAt: Date.now() });

    expect(await getLastSignInAt(source)).toBeNull();
  });

  it('returns null for a failed lock that never followed a sign-in', async () => {
    await writeLock({ pid: 1, startedAt: 1_000, failedAt: 2_000, error: 'boom' });

    expect(await getLastSignInAt(source)).toBeNull();
  });

  it('returns the carried-forward sign-in of a lock written over an earlier success', async () => {
    await writeLock({ pid: 1, startedAt: Date.now(), lastSucceededAt: 5_000 });

    expect(await getLastSignInAt(source)).toBe(5_000);
  });

  it('prefers the lock\'s own succeededAt over a carried-forward one', async () => {
    await writeLock({ pid: 1, startedAt: 1_000, succeededAt: 9_000, lastSucceededAt: 5_000 });

    expect(await getLastSignInAt(source)).toBe(9_000);
  });

  it('returns null for a corrupt lock', async () => {
    await writeLock('{not json');

    expect(await getLastSignInAt(source)).toBeNull();
  });

  it('resolves to null instead of rejecting when the lock cannot be read at all', async () => {
    await mkdir(lockPath());

    await expect(getLastSignInAt(source)).resolves.toBeNull();
  });
});

describe('last sign-in surviving a newer attempt', () => {
  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'sso-lock-'));
    vi.clearAllMocks();
    vi.mocked(existsSync).mockReturnValue(true);
    vi.mocked(spawnDetached).mockReturnValue(4242);
    vi.mocked(isProcessAlive).mockReturnValue(false);
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  const readLockFile = async (): Promise<Record<string, unknown>> => JSON.parse(await readFile(lockPath(), 'utf-8'));

  it('still reports an earlier success while a newer in-progress attempt holds the lock', async () => {
    const succeededAt = Date.now() - 60_000;
    await writeLock({ pid: 1, startedAt: Date.now() - 90_000, succeededAt });

    expect(await startDetachedSsoLogin(URL_, 'user')).toBe('started');

    const lock = await readLockFile();
    expect(lock.succeededAt).toBeUndefined();
    expect(lock.pid).toBe(4242);
    expect(await getLastSignInAt(source)).toBe(succeededAt);
  });

  it('keeps it across two consecutive attempts that replace each other', async () => {
    const succeededAt = Date.now() - 60_000;
    await writeLock({ pid: 1, startedAt: Date.now() - 90_000, succeededAt });
    await startDetachedSsoLogin(URL_, 'user');
    await writeLock({ ...(await readLockFile()), startedAt: Date.now() - 40_000 });

    expect(await startDetachedSsoLogin(URL_, 'user')).toBe('started');

    expect(await getLastSignInAt(source)).toBe(succeededAt);
  });

  it('still reports an earlier success after the newer attempt failed', async () => {
    const succeededAt = Date.now() - 60_000;
    await writeLock({ pid: process.pid, startedAt: Date.now() - 90_000, succeededAt });
    vi.mocked(spawnDetached).mockReturnValue(process.pid);
    await startDetachedSsoLogin(URL_, 'user');

    await releaseLoginLockOnFailure('Authentication cancelled by user');

    expect(await readLockFile()).toMatchObject({ failedAt: expect.any(Number) });
    expect(await getLastSignInAt(source)).toBe(succeededAt);
  });

  it('still reports an earlier success when the newer attempt could not even be spawned', async () => {
    const succeededAt = Date.now() - 60_000;
    await writeLock({ pid: 1, startedAt: Date.now() - 90_000, succeededAt });
    vi.mocked(spawnDetached).mockReturnValue(-1);

    expect(await startDetachedSsoLogin(URL_, 'user')).toBe('failed');

    expect(await getLastSignInAt(source)).toBe(succeededAt);
  });

  it('a leftover lock from a failed spawn neither blocks nor delays the next attempt', async () => {
    await writeLock({ pid: 1, startedAt: Date.now() - 90_000, succeededAt: Date.now() - 60_000 });
    vi.mocked(spawnDetached).mockReturnValueOnce(-1);
    await startDetachedSsoLogin(URL_, 'user');
    vi.mocked(isProcessAlive).mockReturnValue(true);

    expect(await startDetachedSsoLogin(URL_, 'user')).toBe('started');
  });

  it('a new success replaces the carried-forward stamp', async () => {
    const earlier = Date.now() - 60_000;
    await writeLock({ pid: 1, startedAt: Date.now() - 90_000, succeededAt: earlier });
    vi.mocked(spawnDetached).mockReturnValue(process.pid);
    await startDetachedSsoLogin(URL_, 'user');

    await releaseLoginLockOnSuccess();

    const lock = await readLockFile();
    expect(lock.succeededAt).toBeTypeOf('number');
    expect(lock.succeededAt).toBeGreaterThan(earlier);
    expect(lock.lastSucceededAt).toBeUndefined();
    expect(await getLastSignInAt(source)).toBe(lock.succeededAt);
  });

  it('parses a lock written by an older version (no carried field)', async () => {
    await writeLock({ pid: 1, startedAt: Date.now() - 60_000, succeededAt: Date.now() - 31_000 });

    expect(await startDetachedSsoLogin(URL_, 'user')).toBe('started');
    expect(await getLastSignInAt(source)).not.toBeNull();
  });

  it('a carried-forward stamp does not trigger the post-success cooldown', async () => {
    await writeLock({ pid: 1, startedAt: Date.now() - 40_000, lastSucceededAt: Date.now() - 1_000 });

    expect(await startDetachedSsoLogin(URL_, 'user')).toBe('started');
  });

  it('a carried-forward stamp does not turn a post-failure cooldown or in-progress into anything else', async () => {
    await writeLock({ pid: 1, startedAt: Date.now() - 5_000, lastSucceededAt: Date.now() - 1_000 });
    expect(await startDetachedSsoLogin(URL_, 'user')).toBe('cooldown');

    vi.mocked(isProcessAlive).mockReturnValue(true);
    await writeLock({ pid: 1, startedAt: Date.now() - 5_000, lastSucceededAt: Date.now() - 1_000 });
    expect(await startDetachedSsoLogin(URL_, 'user')).toBe('in-progress');
  });

  it('keeps the post-success cooldown measured from succeededAt only', async () => {
    await writeLock({ pid: 1, startedAt: Date.now() - 60_000, succeededAt: Date.now() - 5_000, lastSucceededAt: 1_000 });

    expect(await startDetachedSsoLogin(URL_, 'user')).toBe('signed-in-recently');
  });
});

describe('background sign-in backoff', () => {
  const MIN = 60_000;
  const T0 = Date.UTC(2026, 11, 21, 9, 0, 0);
  const readLockFile = async (): Promise<Record<string, unknown>> => JSON.parse(await readFile(lockPath(), 'utf-8'));

  /** The sign-in child gives up two minutes after it started; returns the failure time. */
  async function failCurrentAttempt(): Promise<number> {
    vi.setSystemTime(Date.now() + 2 * MIN);
    await releaseLoginLockOnFailure('timed out');
    return Date.now();
  }

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'sso-lock-'));
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
    vi.mocked(existsSync).mockReturnValue(true);
    vi.mocked(spawnDetached).mockReturnValue(process.pid);
    vi.mocked(isProcessAlive).mockReturnValue(false);
  });

  afterEach(async () => {
    vi.useRealTimers();
    await rm(tempDir, { recursive: true, force: true });
  });

  // @case codemie-cli-endlessly-opens-new_TC_001
  it('waits 15, 30, then 60 minutes (capped) after each unanswered attempt before a background sign-in', async () => {
    const idleStart = Date.now();
    const signInStartedAt: number[] = [idleStart];
    expect(await startDetachedSsoLogin(URL_, 'background')).toBe('started');

    for (const [streak, waitMin] of [[1, 15], [2, 30], [3, 60], [4, 60]] as const) {
      const failedAt = await failCurrentAttempt();

      vi.setSystemTime(failedAt + (waitMin - 1) * MIN);
      expect(await startDetachedSsoLogin(URL_, 'background')).toBe('cooldown');
      expect(spawnDetached).toHaveBeenCalledTimes(streak);

      vi.setSystemTime(failedAt + (waitMin + 1) * MIN);
      expect(await startDetachedSsoLogin(URL_, 'background')).toBe('started');
      expect(spawnDetached).toHaveBeenCalledTimes(streak + 1);
      expect(await readLockFile()).toMatchObject({ priorUnanswered: streak });
      signInStartedAt.push(Date.now());
    }

    // AC-4: an idle 2-hour window opens at most 4 background sign-in attempts — the 15/30/60
    // (capped) escalation above lands its 4th spawnDetached call inside the first 120 idle
    // minutes, and its 5th only once that window has passed.
    const TWO_HOURS = 120 * MIN;
    const withinFirstTwoHours = signInStartedAt.filter((startedAt) => startedAt - idleStart < TWO_HOURS);
    expect(withinFirstTwoHours).toHaveLength(4);
    expect(signInStartedAt[4] - idleStart).toBeGreaterThanOrEqual(TWO_HOURS);
  });

  it('refuses a 6th background sign-in after 5 unanswered ones, even hours later', async () => {
    expect(await startDetachedSsoLogin(URL_, 'background')).toBe('started');
    for (const waitMin of [15, 30, 60, 60]) {
      const failedAt = await failCurrentAttempt();
      vi.setSystemTime(failedAt + (waitMin + 1) * MIN);
      expect(await startDetachedSsoLogin(URL_, 'background')).toBe('started');
    }
    const fifthFailedAt = await failCurrentAttempt();

    for (const laterMin of [61, 3 * 60, 24 * 60]) {
      vi.setSystemTime(fifthFailedAt + laterMin * MIN);
      expect(await startDetachedSsoLogin(URL_, 'background')).toBe('cooldown');
    }
    expect(spawnDetached).toHaveBeenCalledTimes(5);
  });

  it('starts a user-driven sign-in at once after the cap, and resets the count', async () => {
    await writeLock({ pid: 1, startedAt: T0 - 3 * 60 * MIN, failedAt: T0 - 178 * MIN, priorUnanswered: 4, url: URL_ });
    expect(await startDetachedSsoLogin(URL_, 'background')).toBe('cooldown');

    expect(await startDetachedSsoLogin(URL_, 'user')).toBe('started');
    expect((await readLockFile()).priorUnanswered).toBe(0);

    // That attempt goes unanswered too: background waits 15 minutes again, not forever.
    const failedAt = await failCurrentAttempt();
    vi.setSystemTime(failedAt + 16 * MIN);
    expect(await startDetachedSsoLogin(URL_, 'background')).toBe('started');
  });

  it('lets a user-driven sign-in start a minute after an unanswered one, resetting the count', async () => {
    await startDetachedSsoLogin(URL_, 'background');
    const failedAt = await failCurrentAttempt();

    vi.setSystemTime(failedAt + MIN);
    expect(await startDetachedSsoLogin(URL_, 'user')).toBe('started');
    expect((await readLockFile()).priorUnanswered).toBe(0);
  });

  it('restarts the count when a user request reuses the tab a background sign-in has open', async () => {
    const lock = { pid: process.pid, startedAt: T0 - MIN, url: URL_, priorUnanswered: 4 };
    await writeLock(lock);
    await writeFile(`${lockPath()}.streak`, JSON.stringify({ unanswered: 5, at: T0 - MIN }));
    vi.mocked(isProcessAlive).mockReturnValue(true);

    expect(await startDetachedSsoLogin(URL_, 'user')).toBe('in-progress');
    expect(spawnDetached).not.toHaveBeenCalled();
    expect(await readLockFile()).toEqual({ ...lock, priorUnanswered: 0 });
    expect(JSON.parse(await readFile(`${lockPath()}.streak`, 'utf-8'))).toMatchObject({ unanswered: 1 });

    // The reused tab goes unanswered: background waits 15 minutes for that one tab, not forever.
    vi.mocked(isProcessAlive).mockReturnValue(false);
    const failedAt = await failCurrentAttempt();
    vi.setSystemTime(failedAt + 14 * MIN);
    expect(await startDetachedSsoLogin(URL_, 'background')).toBe('cooldown');
    vi.setSystemTime(failedAt + 16 * MIN);
    expect(await startDetachedSsoLogin(URL_, 'background')).toBe('started');
  });

  it('keeps the count when a background request meets the open tab', async () => {
    const lock = { pid: 1, startedAt: T0 - MIN, url: URL_, priorUnanswered: 4 };
    await writeLock(lock);
    vi.mocked(isProcessAlive).mockReturnValue(true);

    expect(await startDetachedSsoLogin(URL_, 'background')).toBe('in-progress');
    expect(await readLockFile()).toEqual(lock);
  });

  it('leaves alone a lock another process put in place while a user request judged the open tab', async () => {
    await writeLock({ pid: 1, startedAt: T0 - MIN, url: URL_, priorUnanswered: 4 });
    const replacement = { pid: 2, startedAt: T0, url: URL_, priorUnanswered: 3 };
    vi.mocked(isProcessAlive).mockImplementationOnce(() => {
      writeFileSync(lockPath(), JSON.stringify(replacement));
      return true;
    });

    expect(await startDetachedSsoLogin(URL_, 'user')).toBe('in-progress');
    expect(await readLockFile()).toEqual(replacement);
  });

  it('backs off on a lock written by an older version (no streak, dead pid, three minutes old)', async () => {
    await writeLock({ pid: 1, startedAt: T0 - 3 * MIN, url: URL_ });

    expect(await startDetachedSsoLogin(URL_, 'background')).toBe('cooldown');
    expect(spawnDetached).not.toHaveBeenCalled();
    expect(await startDetachedSsoLogin(URL_, 'user')).toBe('started');
  });

  it('lets exactly one of two background calls that arrive together after the backoff start a sign-in', async () => {
    await writeLock({ pid: 1, startedAt: T0 - 20 * MIN, failedAt: T0 - 16 * MIN });
    vi.mocked(spawnDetached).mockReturnValue(4242);
    vi.mocked(isProcessAlive).mockImplementation((pid: number) => pid !== 1);

    const outcomes = await Promise.all([
      startDetachedSsoLogin(URL_, 'background'),
      startDetachedSsoLogin(URL_, 'background'),
    ]);

    expect(outcomes.sort()).toEqual(['in-progress', 'started']);
    expect(spawnDetached).toHaveBeenCalledTimes(1);
  });

  it('resets the streak once a sign-in succeeds', async () => {
    await writeLock({ pid: 1, startedAt: T0 - 5 * MIN, succeededAt: T0 - 2 * MIN, priorUnanswered: 3 });

    expect(await startDetachedSsoLogin(URL_, 'background')).toBe('started');
    expect((await readLockFile()).priorUnanswered).toBe(0);
  });

  it('drops the streak from the lock when the sign-in succeeds', async () => {
    await writeLock({ pid: 1, startedAt: T0 - 40 * MIN, failedAt: T0 - 38 * MIN, priorUnanswered: 1 });
    expect(await startDetachedSsoLogin(URL_, 'background')).toBe('started');
    expect(await readLockFile()).toMatchObject({ priorUnanswered: 2 });

    await releaseLoginLockOnSuccess();

    expect((await readLockFile()).priorUnanswered).toBeUndefined();
  });

  it('keeps a streak however long ago its last attempt ended', async () => {
    await writeLock({ pid: 1, startedAt: T0 - 3 * 24 * 60 * MIN, failedAt: T0 - 3 * 24 * 60 * MIN, priorUnanswered: 4 });

    expect(await startDetachedSsoLogin(URL_, 'background')).toBe('cooldown');
    expect(spawnDetached).not.toHaveBeenCalled();
  });

  it('keeps the streak when the next sign-in cannot be spawned', async () => {
    await writeLock({ pid: 1, startedAt: T0 - 20 * MIN, failedAt: T0 - 16 * MIN });
    vi.mocked(spawnDetached).mockReturnValue(-1);

    expect(await startDetachedSsoLogin(URL_, 'background')).toBe('failed');

    expect(await readLockFile()).toMatchObject({ priorUnanswered: 1 });
    // No tab was opened, so the streak did not grow and a user-driven sign-in is not held back.
    vi.mocked(spawnDetached).mockReturnValue(4242);
    expect(await startDetachedSsoLogin(URL_, 'user')).toBe('started');
  });

  it.each([[-1], [1.5], ['2'], [null]])('ignores an invalid streak (%j) in the lock', async (priorUnanswered) => {
    await writeLock({ pid: 1, startedAt: T0 - 20 * MIN, failedAt: T0 - 16 * MIN, priorUnanswered });

    expect(await startDetachedSsoLogin(URL_, 'background')).toBe('started');
    expect(await readLockFile()).toMatchObject({ priorUnanswered: 1 });
  });

  it('treats a call that names no origin as background', async () => {
    await writeLock({ pid: 1, startedAt: T0 - 3 * MIN, failedAt: T0 - 2 * MIN, url: URL_ });

    expect(await startDetachedSsoLogin(URL_)).toBe('cooldown');
    expect(spawnDetached).not.toHaveBeenCalled();
  });

  it('does not restart the backoff for a sign-in that could not be spawned', async () => {
    // One unanswered tab whose child gave up 16 minutes ago: a background sign-in may start.
    await writeLock({ pid: 1, startedAt: T0 - 20 * MIN, failedAt: T0 - 16 * MIN, priorUnanswered: 0 });
    vi.mocked(spawnDetached).mockReturnValueOnce(-1);
    expect(await startDetachedSsoLogin(URL_, 'background')).toBe('failed');

    // No tab opened, so the 15 minutes still count from the last one, not from the failed spawn.
    vi.setSystemTime(T0 + MIN);
    expect(await startDetachedSsoLogin(URL_, 'background')).toBe('started');
  });

  it('counts unanswered sign-ins of every CodeMie URL together', async () => {
    await writeLock({ pid: 1, startedAt: T0 - 20 * MIN, failedAt: T0 - 10 * MIN, priorUnanswered: 0, url: 'https://other.example.com' });

    expect(await startDetachedSsoLogin(URL_, 'background')).toBe('cooldown');
    expect(await startDetachedSsoLogin(URL_, 'user')).toBe('started');
  });

  describe('a lock rewritten by an older version, which knows no streak', () => {
    it('carries the streak this version recorded, so the backoff keeps growing', async () => {
      expect(await startDetachedSsoLogin(URL_, 'background')).toBe('started');
      const failedAt = await failCurrentAttempt();
      // The older version opens the next tab and nobody answers it either.
      vi.setSystemTime(failedAt + 20 * MIN);
      await writeLock({ pid: 1, startedAt: Date.now(), url: URL_ });

      // Two unanswered tabs: background waits 30 minutes, not 15.
      vi.setSystemTime(Date.now() + 20 * MIN);
      expect(await startDetachedSsoLogin(URL_, 'background')).toBe('cooldown');
      vi.setSystemTime(Date.now() + 11 * MIN);
      expect(await startDetachedSsoLogin(URL_, 'background')).toBe('started');
      expect(await readLockFile()).toMatchObject({ priorUnanswered: 2 });
    });

    it('drops the recorded streak once a sign-in completed after it', async () => {
      expect(await startDetachedSsoLogin(URL_, 'background')).toBe('started');
      const failedAt = await failCurrentAttempt();
      // The older version's sign-in succeeded; its next attempt carries that sign-in.
      vi.setSystemTime(failedAt + 20 * MIN);
      await writeLock({ pid: 1, startedAt: Date.now(), url: URL_, lastSucceededAt: Date.now() - MIN, lastSucceededUrl: URL_ });

      vi.setSystemTime(Date.now() + 16 * MIN);
      expect(await startDetachedSsoLogin(URL_, 'background')).toBe('started');
      expect(await readLockFile()).toMatchObject({ priorUnanswered: 1 });
    });

    it('drops the recorded streak once `codemie profile login` completes', async () => {
      expect(await startDetachedSsoLogin(URL_, 'background')).toBe('started');
      const failedAt = await failCurrentAttempt();
      await clearUnansweredStreak();
      vi.setSystemTime(failedAt + 20 * MIN);
      await writeLock({ pid: 1, startedAt: Date.now(), url: URL_ });

      vi.setSystemTime(Date.now() + 16 * MIN);
      expect(await startDetachedSsoLogin(URL_, 'background')).toBe('started');
      expect(await readLockFile()).toMatchObject({ priorUnanswered: 1 });
    });
  });
});

describe('unansweredStreak and backoffMs', () => {
  const NOW = 10 * 60 * 60_000;

  it('counts no streak without a lock or after a success, and never forgets one with time', () => {
    expect(unansweredStreak(null)).toBe(0);
    expect(unansweredStreak({ pid: 1, startedAt: NOW - 60_000, succeededAt: NOW - 1_000, priorUnanswered: 2 })).toBe(0);
    expect(unansweredStreak({ pid: 1, startedAt: 1, failedAt: 2, priorUnanswered: 2 })).toBe(3);
  });

  it('counts the lock\'s own attempt on top of the earlier ones, but not an attempt that never started', () => {
    expect(unansweredStreak({ pid: 1, startedAt: NOW - 60_000 })).toBe(1);
    expect(unansweredStreak({ pid: 1, startedAt: NOW - 60_000, priorUnanswered: 2 })).toBe(3);
    expect(unansweredStreak({ pid: 1, startedAt: 0, failedAt: NOW - 60_000, priorUnanswered: 2 })).toBe(2);
  });

  it('doubles from 15 minutes and caps at 60', () => {
    expect([0, 1, 2, 3, 4, 10].map(backoffMs)).toEqual([0, 15, 30, 60, 60, 60].map((m) => m * 60_000));
  });
});

describe('clearUnansweredStreak (a sign-in completed outside the detached child, e.g. `codemie profile login`)', () => {
  const readLockFile = async (): Promise<Record<string, unknown>> => JSON.parse(await readFile(lockPath(), 'utf-8'));

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'sso-lock-'));
    vi.clearAllMocks();
    vi.mocked(existsSync).mockReturnValue(true);
    vi.mocked(spawnDetached).mockReturnValue(4242);
    vi.mocked(isProcessAlive).mockReturnValue(false);
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('clears a capped streak, so background sign-ins may start again, and keeps the recorded sign-in', async () => {
    const lastSucceededAt = Date.now() - 5 * 3_600_000;
    await writeLock({
      pid: 1, startedAt: Date.now() - 60_000, failedAt: Date.now() - 50_000, priorUnanswered: 4,
      url: URL_, lastSucceededAt, lastSucceededUrl: URL_,
    });
    expect(await startDetachedSsoLogin(URL_, 'background')).toBe('cooldown');

    await clearUnansweredStreak();

    const lock = await readLockFile();
    expect(lock.priorUnanswered).toBe(0);
    expect(lock).toMatchObject({ pid: 1, url: URL_, lastSucceededAt, lastSucceededUrl: URL_ });
    expect(await getLastSignInAt(source)).toBe(lastSucceededAt);
    expect(await startDetachedSsoLogin(URL_, 'background')).toBe('started');
  });

  it('keeps a live attempt in progress and only drops the earlier streak', async () => {
    const startedAt = Date.now() - 10_000;
    await writeLock({ pid: 1, startedAt, priorUnanswered: 3 });
    vi.mocked(isProcessAlive).mockReturnValue(true);

    await clearUnansweredStreak();

    expect(await readLockFile()).toEqual({ pid: 1, startedAt, priorUnanswered: 0 });
    expect(await startDetachedSsoLogin(URL_, 'background')).toBe('in-progress');
  });

  it('leaves alone a lock another process put in place while the streak was being cleared', async () => {
    await writeLock({ pid: 1, startedAt: Date.now() - 10_000, priorUnanswered: 3 });
    const replacement = { pid: 2, startedAt: Date.now(), url: URL_, priorUnanswered: 0 };
    vi.mocked(isProcessAlive).mockImplementationOnce(() => {
      writeFileSync(lockPath(), JSON.stringify(replacement));
      return false;
    });

    await clearUnansweredStreak();

    expect(await readLockFile()).toEqual(replacement);
  });

  it('leaves a lock without a streak, a succeeded lock, or no lock at all untouched', async () => {
    await clearUnansweredStreak();
    expect(await exists(lockPath())).toBe(false);

    const succeeded = { pid: 1, startedAt: 1_000, succeededAt: 2_000, priorUnanswered: 2 };
    await writeLock(succeeded);
    await clearUnansweredStreak();
    expect(await readLockFile()).toEqual(succeeded);
  });

  it('never throws', async () => {
    await mkdir(lockPath());

    await expect(clearUnansweredStreak()).resolves.toBeUndefined();
  });
});

describe('last sign-in per CodeMie URL', () => {
  const URL_A = 'https://a.example.com';
  const URL_B = 'https://b.example.com';
  const sourceFor = (url: string): { provider: string; baseUrl: string } => ({ provider: 'ai-run-sso', baseUrl: url });
  const readLockFile = async (): Promise<Record<string, unknown>> => JSON.parse(await readFile(lockPath(), 'utf-8'));

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'sso-lock-'));
    vi.clearAllMocks();
    vi.mocked(existsSync).mockReturnValue(true);
    vi.mocked(spawnDetached).mockReturnValue(4242);
    vi.mocked(isProcessAlive).mockReturnValue(false);
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('does not return the stamp of a sign-in on URL A for a source on URL B', async () => {
    await writeLock({ pid: 1, startedAt: 1_000, succeededAt: 5_000, url: URL_A });

    expect(await getLastSignInAt(sourceFor(URL_B))).toBeNull();
  });

  it('returns the stamp for a source that resolves to the same URL', async () => {
    await writeLock({ pid: 1, startedAt: 1_000, succeededAt: 5_000, url: URL_A });

    expect(await getLastSignInAt(sourceFor(URL_A))).toBe(5_000);
  });

  it('compares URLs normalised: case, trailing slash and path do not matter', async () => {
    await writeLock({ pid: 1, startedAt: 1_000, succeededAt: 5_000, url: 'https://A.Example.com/' });

    expect(await getLastSignInAt(sourceFor('https://a.example.com/code-assistant-api'))).toBe(5_000);
    expect(await getLastSignInAt({ codeMieUrl: URL_A })).toBe(5_000);
  });

  it('resolves the source URL the way the stored credentials do: workspace URL for a non-CodeMie provider', async () => {
    await writeLock({ pid: 1, startedAt: 1_000, succeededAt: 5_000, url: URL_A });

    expect(await getLastSignInAt({ provider: 'litellm', baseUrl: URL_B, codeMieUrl: URL_A })).toBe(5_000);
    expect(await getLastSignInAt({ provider: 'litellm', baseUrl: URL_A, codeMieUrl: URL_B })).toBeNull();
  });

  it('keeps matching a lock without a URL (written by an older version)', async () => {
    await writeLock({ pid: 1, startedAt: 1_000, succeededAt: 5_000 });
    expect(await getLastSignInAt(sourceFor(URL_B))).toBe(5_000);

    await writeLock({ pid: 1, startedAt: Date.now(), lastSucceededAt: 6_000 });
    expect(await getLastSignInAt(sourceFor(URL_B))).toBe(6_000);
  });

  it('keeps matching when the source resolves to no URL', async () => {
    await writeLock({ pid: 1, startedAt: 1_000, succeededAt: 5_000, url: URL_A });

    expect(await getLastSignInAt({})).toBe(5_000);
  });

  it('checks a carried-forward stamp against the URL it was made for, not the newer attempt\'s', async () => {
    await writeLock({ pid: 1, startedAt: Date.now(), url: URL_B, lastSucceededAt: 5_000, lastSucceededUrl: URL_A });

    expect(await getLastSignInAt(sourceFor(URL_A))).toBe(5_000);
    expect(await getLastSignInAt(sourceFor(URL_B))).toBeNull();
  });

  it('records the URL of the sign-in it starts, and keeps it when that sign-in succeeds', async () => {
    vi.mocked(spawnDetached).mockReturnValue(process.pid);

    expect(await startDetachedSsoLogin(URL_A, 'user')).toBe('started');
    expect(await readLockFile()).toMatchObject({ url: URL_A });

    await releaseLoginLockOnSuccess();

    expect(await readLockFile()).toMatchObject({ url: URL_A, succeededAt: expect.any(Number) });
    expect(await getLastSignInAt(sourceFor(URL_A))).not.toBeNull();
    expect(await getLastSignInAt(sourceFor(URL_B))).toBeNull();
  });

  it('keeps the replaced sign-in of another URL when the newer sign-in succeeds', async () => {
    const succeededAt = Date.now() - 60_000;
    await writeLock({ pid: 1, startedAt: Date.now() - 90_000, succeededAt, url: URL_A });
    vi.mocked(spawnDetached).mockReturnValue(process.pid);
    expect(await startDetachedSsoLogin(URL_B, 'user')).toBe('started');

    await releaseLoginLockOnSuccess();

    expect(await readLockFile()).toMatchObject({
      url: URL_B,
      succeededAt: expect.any(Number),
      lastSucceededAt: succeededAt,
      lastSucceededUrl: URL_A,
    });
    expect(await getLastSignInAt(sourceFor(URL_A))).toBe(succeededAt);
    expect(await getLastSignInAt(sourceFor(URL_B))).not.toBeNull();
  });

  it('carries an earlier sign-in together with its URL across a newer attempt on another URL', async () => {
    const succeededAt = Date.now() - 60_000;
    await writeLock({ pid: 1, startedAt: Date.now() - 90_000, succeededAt, url: URL_A });

    expect(await startDetachedSsoLogin(URL_B, 'user')).toBe('started');

    expect(await readLockFile()).toMatchObject({ url: URL_B, lastSucceededAt: succeededAt, lastSucceededUrl: URL_A });
    expect(await getLastSignInAt(sourceFor(URL_A))).toBe(succeededAt);
    expect(await getLastSignInAt(sourceFor(URL_B))).toBeNull();
  });

  it('keeps the carried URL across two consecutive attempts, a failed attempt and a spawn failure', async () => {
    const succeededAt = Date.now() - 60_000;
    await writeLock({ pid: 1, startedAt: Date.now() - 90_000, succeededAt, url: URL_A });
    await startDetachedSsoLogin(URL_B, 'user');
    await writeLock({ ...(await readLockFile()), startedAt: Date.now() - 40_000 });
    expect(await startDetachedSsoLogin(URL_B, 'user')).toBe('started');
    expect(await getLastSignInAt(sourceFor(URL_A))).toBe(succeededAt);
    expect(await getLastSignInAt(sourceFor(URL_B))).toBeNull();

    vi.mocked(spawnDetached).mockReturnValue(process.pid);
    await writeLock({ ...(await readLockFile()), startedAt: Date.now() - 40_000 });
    await startDetachedSsoLogin(URL_B, 'user');
    await releaseLoginLockOnFailure('cancelled');
    expect(await getLastSignInAt(sourceFor(URL_A))).toBe(succeededAt);
    expect(await getLastSignInAt(sourceFor(URL_B))).toBeNull();

    vi.mocked(spawnDetached).mockReturnValue(-1);
    await writeLock({ ...(await readLockFile()), startedAt: Date.now() - 40_000 });
    expect(await startDetachedSsoLogin(URL_B, 'user')).toBe('failed');
    expect(await getLastSignInAt(sourceFor(URL_A))).toBe(succeededAt);
    expect(await getLastSignInAt(sourceFor(URL_B))).toBeNull();
  });

  describe('post-success cooldown per URL', () => {
    it('starts a sign-in for URL B within the cooldown of a success on URL A, carrying A\'s stamp', async () => {
      const succeededAt = Date.now() - 5_000;
      await writeLock({ pid: 1, startedAt: Date.now() - 60_000, succeededAt, url: URL_A });

      expect(await startDetachedSsoLogin(URL_B, 'user')).toBe('started');

      expect(spawnDetached).toHaveBeenCalledTimes(1);
      expect(await readLockFile()).toMatchObject({ url: URL_B, lastSucceededAt: succeededAt, lastSucceededUrl: URL_A });
    });

    it('still reports signed-in-recently for URL A within the cooldown of a success on URL A', async () => {
      await writeLock({ pid: 1, startedAt: Date.now() - 60_000, succeededAt: Date.now() - 5_000, url: URL_A });

      expect(await startDetachedSsoLogin(URL_A, 'user')).toBe('signed-in-recently');
      expect(spawnDetached).not.toHaveBeenCalled();
    });

    it('compares the URLs normalised: case, trailing slash and path do not make them differ', async () => {
      await writeLock({ pid: 1, startedAt: Date.now() - 60_000, succeededAt: Date.now() - 5_000, url: 'https://A.Example.com/' });

      expect(await startDetachedSsoLogin('https://a.example.com/code-assistant-api')).toBe('signed-in-recently');
      expect(spawnDetached).not.toHaveBeenCalled();
    });

    it('keeps blocking on a success recorded without a URL (written by an older version)', async () => {
      await writeLock({ pid: 1, startedAt: Date.now() - 60_000, succeededAt: Date.now() - 5_000 });

      expect(await startDetachedSsoLogin(URL_B, 'user')).toBe('signed-in-recently');
      expect(spawnDetached).not.toHaveBeenCalled();
    });
  });

  it('does not change the in-progress or post-failure decisions across URLs', async () => {
    await writeLock({ pid: 1, startedAt: Date.now() - 5_000, url: URL_A });
    expect(await startDetachedSsoLogin(URL_B, 'user')).toBe('cooldown');

    vi.mocked(isProcessAlive).mockReturnValue(true);
    expect(await startDetachedSsoLogin(URL_B, 'user')).toBe('in-progress');
    expect(spawnDetached).not.toHaveBeenCalled();
  });
});
