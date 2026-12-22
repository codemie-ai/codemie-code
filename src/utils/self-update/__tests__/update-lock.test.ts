import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fsp, { chmod, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

describe('update lock', () => {
  let home: string;
  let previousHome: string | undefined;
  let lockPath: string;

  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), 'codemie-update-lock-'));
    previousHome = process.env.CODEMIE_HOME;
    process.env.CODEMIE_HOME = home;
    lockPath = path.join(home, '.update-lock');
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    if (previousHome === undefined) delete process.env.CODEMIE_HOME;
    else process.env.CODEMIE_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  });

  async function load(): Promise<typeof import('../update-lock.js')> {
    return import('../update-lock.js');
  }

  /** Writes a lock file as another process would, with the given mtime age. */
  async function plantLock(pid: number, token: string, ageMs: number): Promise<void> {
    await writeFile(lockPath, JSON.stringify({ pid, token, heartbeatAt: Date.now() - ageMs }), 'utf-8');
    const when = new Date(Date.now() - ageMs);
    await utimes(lockPath, when, when);
  }

  /** Makes `process.kill(pid, 0)` report the given pids as dead (ESRCH), everything else as alive. */
  function killPids(dead: Set<number>): void {
    vi.spyOn(process, 'kill').mockImplementation(((pid: number) => {
      if (dead.has(pid)) {
        throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
      }
      return true;
    }) as typeof process.kill);
  }

  describe('acquire', () => {
    it('creates the lock file holding this pid and a token', async () => {
      const { acquireUpdateLock, readLockHolder } = await load();
      const lock = await acquireUpdateLock();

      expect(lock).not.toBeNull();
      const holder = await readLockHolder();
      expect(holder?.pid).toBe(process.pid);
      expect(holder?.token).toBe(lock?.token);
    });

    it.skipIf(process.platform === 'win32')('creates a missing CodeMie home with mode 0700', async () => {
      const freshHome = path.join(home, 'fresh');
      process.env.CODEMIE_HOME = freshHome;
      const { acquireUpdateLock } = await load();

      expect(await acquireUpdateLock()).not.toBeNull();
      expect((await stat(freshHome)).mode & 0o777).toBe(0o700);
    });

    it.skipIf(process.platform === 'win32')('keeps the mode of an existing CodeMie home', async () => {
      await chmod(home, 0o755);
      const { acquireUpdateLock } = await load();

      expect(await acquireUpdateLock()).not.toBeNull();
      expect((await stat(home)).mode & 0o777).toBe(0o755);
    });

    it('returns null while a live holder owns the lock', async () => {
      const { acquireUpdateLock } = await load();
      const first = await acquireUpdateLock();
      const second = await acquireUpdateLock();

      expect(first).not.toBeNull();
      expect(second).toBeNull();
    });

    it('does not reclaim a lock whose pid is alive and heartbeat fresh, even when the file is older than 10 min', async () => {
      // Created 11 minutes ago, refreshed 5 seconds ago: a slow but healthy install
      await plantLock(424242, 'slow-holder', 11 * 60_000);
      const fresh = new Date(Date.now() - 5_000);
      await utimes(lockPath, fresh, fresh);
      killPids(new Set());

      const { acquireUpdateLock } = await load();

      expect(await acquireUpdateLock()).toBeNull();
      expect(JSON.parse(await readFile(lockPath, 'utf-8')).token).toBe('slow-holder');
    });

    it('reclaims a lock whose pid is dead', async () => {
      await plantLock(424242, 'dead-holder', 1_000);
      killPids(new Set([424242]));

      const { acquireUpdateLock, readLockHolder } = await load();
      const lock = await acquireUpdateLock();

      expect(lock).not.toBeNull();
      expect((await readLockHolder())?.token).toBe(lock?.token);
    });

    it('reclaims a lock whose heartbeat is older than 3 intervals', async () => {
      await plantLock(424242, 'silent-holder', 91_000);
      killPids(new Set());

      const { acquireUpdateLock } = await load();

      expect(await acquireUpdateLock()).not.toBeNull();
    });

    it('never deletes a lock another process took over from the same stale holder', async () => {
      await plantLock(424242, 'dead-holder', 1_000);
      killPids(new Set([424242]));
      // Another contender wins the takeover right before this one moves the stale file
      const realRename = fsp.rename.bind(fsp);
      const realUnlink = fsp.unlink.bind(fsp);
      let raced = false;
      const race = async (): Promise<void> => {
        if (raced) return;
        raced = true;
        await writeFile(lockPath, JSON.stringify({ pid: process.pid, token: 'winner', heartbeatAt: Date.now() }), 'utf-8');
      };
      vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
        if (String(from) === lockPath) await race();
        return realRename(from, to);
      });
      vi.spyOn(fsp, 'unlink').mockImplementation(async (file) => {
        if (String(file) === lockPath) await race();
        return realUnlink(file);
      });

      const { acquireUpdateLock } = await load();

      expect(await acquireUpdateLock()).toBeNull();
      expect(JSON.parse(await readFile(lockPath, 'utf-8')).token).toBe('winner');
    });

    it('treats an alive pid owned by another user (EPERM) as alive', async () => {
      await plantLock(424242, 'other-user', 1_000);
      vi.spyOn(process, 'kill').mockImplementation((() => {
        throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
      }) as typeof process.kill);

      const { acquireUpdateLock } = await load();

      expect(await acquireUpdateLock()).toBeNull();
    });

    it('treats an empty lock file (an older CodeMie) by its mtime alone', async () => {
      await writeFile(lockPath, '', 'utf-8');
      const { acquireUpdateLock } = await load();
      expect(await acquireUpdateLock()).toBeNull();

      const old = new Date(Date.now() - 120_000);
      await utimes(lockPath, old, old);
      expect(await acquireUpdateLock()).not.toBeNull();
    });
  });

  describe('release', () => {
    it('removes the lock file when the token is its own', async () => {
      const { acquireUpdateLock } = await load();
      const lock = await acquireUpdateLock();
      await lock?.release();

      await expect(stat(lockPath)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('leaves the file in place when it holds a foreign token', async () => {
      const { acquireUpdateLock } = await load();
      const lock = await acquireUpdateLock();
      await writeFile(lockPath, JSON.stringify({ pid: 424242, token: 'someone-else', heartbeatAt: Date.now() }), 'utf-8');

      await lock?.release();

      expect(JSON.parse(await readFile(lockPath, 'utf-8')).token).toBe('someone-else');
    });

    it('does not fail when the file is already gone', async () => {
      const { acquireUpdateLock } = await load();
      const lock = await acquireUpdateLock();
      await rm(lockPath);

      await expect(lock?.release()).resolves.toBeUndefined();
    });
  });

  describe('heartbeat', () => {
    it('refreshes the file mtime on every interval and stops when asked', async () => {
      const { acquireUpdateLock, readLockHolder } = await load();
      const lock = await acquireUpdateLock();
      const old = new Date(Date.now() - 80_000);
      await utimes(lockPath, old, old);
      const before = (await readLockHolder())?.heartbeatAt ?? 0;

      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const stop = lock?.startHeartbeat();
      await vi.advanceTimersByTimeAsync(30_000);
      stop?.();
      // Let the in-flight refresh finish
      vi.useRealTimers();
      await new Promise((resolve) => setTimeout(resolve, 50));

      const after = (await readLockHolder())?.heartbeatAt ?? 0;
      expect(after).toBeGreaterThan(before + 60_000);
    });

    it('does not keep the process alive', async () => {
      const unref = vi.fn();
      const setIntervalSpy = vi.spyOn(globalThis, 'setInterval').mockReturnValue({ unref } as unknown as NodeJS.Timeout);
      const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval').mockImplementation(() => undefined);

      const { acquireUpdateLock } = await load();
      const lock = await acquireUpdateLock();
      const stop = lock?.startHeartbeat();

      expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), 30_000);
      expect(unref).toHaveBeenCalled();
      stop?.();
      expect(clearIntervalSpy).toHaveBeenCalled();
    });
  });

  describe('isLockLive', () => {
    it('is true for an alive pid with a fresh heartbeat', async () => {
      killPids(new Set());
      const { isLockLive } = await load();
      expect(isLockLive({ pid: 1, token: 't', heartbeatAt: Date.now() - 10_000 })).toBe(true);
    });

    it('is false for a dead pid', async () => {
      killPids(new Set([7]));
      const { isLockLive } = await load();
      expect(isLockLive({ pid: 7, token: 't', heartbeatAt: Date.now() })).toBe(false);
    });

    it('is false once the heartbeat is older than 3 intervals', async () => {
      killPids(new Set());
      const { isLockLive } = await load();
      expect(isLockLive({ pid: 1, token: 't', heartbeatAt: Date.now() - 91_000 })).toBe(false);
    });
  });

  describe('waitForLockRelease', () => {
    it('resolves right away, without calling onWait, when nobody holds the lock', async () => {
      const { waitForLockRelease } = await load();
      const onWait = vi.fn();

      await waitForLockRelease(onWait);

      expect(onWait).not.toHaveBeenCalled();
    });

    it('calls onWait once and resolves when the holder dies', async () => {
      await plantLock(424242, 'holder', 1_000);
      const dead = new Set<number>();
      killPids(dead);
      const { waitForLockRelease } = await load();
      const onWait = vi.fn();

      let resolved = false;
      const waiting = waitForLockRelease(onWait, 10).then(() => { resolved = true; });

      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(resolved).toBe(false);
      expect(onWait).toHaveBeenCalledTimes(1);

      dead.add(424242);
      await waiting;

      expect(resolved).toBe(true);
      expect(onWait).toHaveBeenCalledTimes(1);
    });

    it('reports the minutes waited while the holder keeps running', async () => {
      await plantLock(424242, 'holder', 1_000);
      const dead = new Set<number>();
      killPids(dead);
      const { waitForLockRelease } = await load();
      const start = Date.now();
      let waited = 0;
      vi.spyOn(Date, 'now').mockImplementation(() => start + waited);
      const onStillWaiting = vi.fn((minutes: number) => { if (minutes === 1) dead.add(424242); });

      const waiting = waitForLockRelease(vi.fn(), 5, onStillWaiting);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(onStillWaiting).not.toHaveBeenCalled();
      waited = 61_000;
      await waiting;

      expect(onStillWaiting.mock.calls).toEqual([[1]]);
    });

    it('resolves when the holder releases the lock', async () => {
      const { acquireUpdateLock, waitForLockRelease } = await load();
      const lock = await acquireUpdateLock();

      const waiting = waitForLockRelease(vi.fn(), 10);
      await new Promise((resolve) => setTimeout(resolve, 50));
      await lock?.release();

      await expect(waiting).resolves.toBeUndefined();
    });
  });
});
