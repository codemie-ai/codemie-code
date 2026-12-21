import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

describe('pruneVersions', () => {
  let home: string;
  let previousHome: string | undefined;

  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), 'codemie-prune-'));
    previousHome = process.env.CODEMIE_HOME;
    process.env.CODEMIE_HOME = home;
    await mkdir(path.join(home, 'versions'), { recursive: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.resetModules();
    vi.doUnmock('node:fs/promises');
    if (previousHome === undefined) delete process.env.CODEMIE_HOME;
    else process.env.CODEMIE_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  });

  async function plantVersions(...versions: string[]): Promise<void> {
    for (const v of versions) {
      await mkdir(path.join(home, 'versions', v, 'node_modules'), { recursive: true });
    }
  }

  async function plantPointer(version: string, previous?: string): Promise<void> {
    await writeFile(
      path.join(home, 'versions', 'active.json'),
      JSON.stringify({ schema: 1, version, globalDir: '/g', installedOver: '1.0.0', ...(previous ? { previous } : {}) }),
      'utf-8'
    );
  }

  async function plantLease(version: string, pid: number): Promise<void> {
    const dir = path.join(home, 'versions', version, '.leases');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, String(pid)), '', 'utf-8');
  }

  async function plantDaemon(version: string, pid: number): Promise<void> {
    await writeFile(path.join(home, 'proxy-daemon.json'), JSON.stringify({ pid, version }), 'utf-8');
  }

  async function remaining(): Promise<string[]> {
    return (await readdir(path.join(home, 'versions'))).sort();
  }

  /** Reports the given pids as dead (ESRCH) and every other pid as alive. */
  function deadPids(dead: number[]): void {
    vi.spyOn(process, 'kill').mockImplementation(((pid: number) => {
      if (dead.includes(pid)) throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
      return true;
    }) as typeof process.kill);
  }

  async function run(): Promise<void> {
    const { pruneVersions } = await import('../prune.js');
    await pruneVersions();
  }

  it('keeps the active and previous folders even when one is a lower semver than a pruned folder', async () => {
    await plantVersions('1.0.0', '2.0.0', '3.0.0', '9.0.0');
    await plantPointer('3.0.0', '1.0.0');

    await run();

    expect(await remaining()).toEqual(['1.0.0', '3.0.0', 'active.json']);
  });

  it('prunes nothing when there is no pointer', async () => {
    await plantVersions('1.0.0', '2.0.0');

    await run();

    expect(await remaining()).toEqual(['1.0.0', '2.0.0']);
  });

  it('never touches entries that are not valid version folders', async () => {
    await plantVersions('1.0.0', '2.0.0');
    await mkdir(path.join(home, 'versions', '.staging-1-abc'), { recursive: true });
    await mkdir(path.join(home, 'versions', 'not-a-version'), { recursive: true });
    await writeFile(path.join(home, 'versions', 'update-state.json'), '{}', 'utf-8');
    await plantPointer('2.0.0');

    await run();

    expect(await remaining()).toEqual(['.staging-1-abc', '2.0.0', 'active.json', 'not-a-version', 'update-state.json']);
  });

  it('keeps a folder whose lease PID is alive', async () => {
    await plantVersions('1.0.0', '2.0.0', '3.0.0');
    await plantPointer('3.0.0');
    await plantLease('1.0.0', 4242);
    deadPids([]);

    await run();

    expect(await remaining()).toEqual(['1.0.0', '3.0.0', 'active.json']);
  });

  it('keeps a folder whose lease PID is alive but not signalable (EPERM)', async () => {
    await plantVersions('1.0.0', '3.0.0');
    await plantPointer('3.0.0');
    await plantLease('1.0.0', 4242);
    vi.spyOn(process, 'kill').mockImplementation((() => {
      throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
    }) as typeof process.kill);

    await run();

    expect(await remaining()).toEqual(['1.0.0', '3.0.0', 'active.json']);
  });

  it('does not let a dead-PID lease protect its folder', async () => {
    await plantVersions('1.0.0', '2.0.0', '3.0.0');
    await plantPointer('3.0.0');
    await plantLease('1.0.0', 4242);
    await plantLease('2.0.0', 4243);
    deadPids([4242]);

    await run();

    expect(await remaining()).toEqual(['2.0.0', '3.0.0', 'active.json']);
  });

  it('keeps the folder of the running daemon version', async () => {
    await plantVersions('1.0.0', '2.0.0', '3.0.0');
    await plantPointer('3.0.0');
    await plantDaemon('1.0.0', 5150);
    deadPids([]);

    await run();

    expect(await remaining()).toEqual(['1.0.0', '3.0.0', 'active.json']);
  });

  it('does not protect a folder by the version of a dead daemon', async () => {
    await plantVersions('1.0.0', '3.0.0');
    await plantPointer('3.0.0');
    await plantDaemon('1.0.0', 5150);
    deadPids([5150]);

    await run();

    expect(await remaining()).toEqual(['3.0.0', 'active.json']);
  });

  it('swallows an rm error and still resolves', async () => {
    await plantVersions('1.0.0', '3.0.0');
    await plantPointer('3.0.0');
    vi.resetModules();
    vi.doMock('node:fs/promises', async (importOriginal) => {
      const actual = await importOriginal<typeof import('node:fs/promises')>();
      return { ...actual, rm: vi.fn().mockRejectedValue(new Error('EBUSY')) };
    });

    const { pruneVersions } = await import('../prune.js');
    await expect(pruneVersions()).resolves.toBeUndefined();
    vi.doUnmock('node:fs/promises');
  });
});
