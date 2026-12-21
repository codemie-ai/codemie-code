import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fsp, { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { getPlatformPackage } from '../../../agents/plugins/codemie-code-binary.js';

const execMock = vi.fn();
const identityMock = vi.fn();
const syncAfterInstallMock = vi.fn();
const pruneMock = vi.fn();
const elevatedMock = vi.fn(() => false);

vi.mock('../../exec.js', () => ({ exec: (...args: unknown[]) => execMock(...args) }));
vi.mock('../../install-identity.js', () => ({ installIdentity: () => identityMock() }));
vi.mock('../../orca-plugin/offer.js', () => ({ syncAfterInstall: (...args: unknown[]) => syncAfterInstallMock(...args) }));
vi.mock('../prune.js', () => ({ pruneVersions: () => pruneMock() }));
vi.mock('../elevation.js', () => ({ isElevatedProcess: () => elevatedMock() }));

const TARGET = '2.0.0';
const BIN_NAME = process.platform === 'win32' ? 'codemie.exe' : 'codemie';
const PLATFORM_PKG = getPlatformPackage();

interface TreeOptions {
  version?: string;
  withBin?: boolean;
  withOpencode?: boolean;
}

/** Lays out what `npm install --prefix <root> @codemieai/code@<v>` leaves behind. */
async function plantTree(root: string, opts: TreeOptions = {}): Promise<void> {
  const pkgRoot = path.join(root, 'node_modules', '@codemieai', 'code');
  await mkdir(path.join(pkgRoot, 'bin'), { recursive: true });
  await writeFile(
    path.join(pkgRoot, 'package.json'),
    JSON.stringify({ name: '@codemieai/code', version: opts.version ?? TARGET, bin: { codemie: './bin/codemie.js' } }),
    'utf-8'
  );
  if (opts.withBin !== false) await writeFile(path.join(pkgRoot, 'bin', 'codemie.js'), '', 'utf-8');
  if (opts.withOpencode !== false && PLATFORM_PKG) {
    const binDir = path.join(root, 'node_modules', ...PLATFORM_PKG.split('/'), 'bin');
    await mkdir(binDir, { recursive: true });
    await writeFile(path.join(binDir, BIN_NAME), '', 'utf-8');
  }
}

describe('runInstall', () => {
  let home: string;
  let globalRoot: string;
  let versions: string;
  let previousHome: string | undefined;
  let treeOptions: TreeOptions;
  let keytarCode: number;
  let keytarRunningCode: number;

  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), 'codemie-installer-'));
    previousHome = process.env.CODEMIE_HOME;
    process.env.CODEMIE_HOME = home;
    versions = path.join(home, 'versions');
    globalRoot = path.join(home, 'global', 'node_modules', '@codemieai', 'code');
    await mkdir(globalRoot, { recursive: true });
    await writeFile(path.join(globalRoot, 'package.json'), JSON.stringify({ version: '1.0.0' }), 'utf-8');
    identityMock.mockReturnValue({ globalRoot, stableEntry: '', codeRoot: globalRoot, version: '1.2.0', invokedAs: 'codemie' });

    treeOptions = {};
    keytarCode = 0;
    keytarRunningCode = 0;
    elevatedMock.mockReset();
    elevatedMock.mockReturnValue(false);
    execMock.mockReset();
    execMock.mockImplementation(async (command: string, args: string[]) => {
      if (command === 'npm') {
        await plantTree(args[args.indexOf('--prefix') + 1], treeOptions);
        return { code: 0, stdout: '', stderr: '' };
      }
      if (command === process.execPath) {
        // The probe's last argument is the package.json keytar is resolved from
        const fromRunningTree = args[args.length - 1] === path.join(globalRoot, 'package.json');
        const code = fromRunningTree ? keytarRunningCode : keytarCode;
        return { code, stdout: '', stderr: code ? 'no keytar' : '' };
      }
      return { code: 1, stdout: '', stderr: 'unexpected' };
    });
    syncAfterInstallMock.mockReset();
    syncAfterInstallMock.mockResolvedValue(undefined);
    pruneMock.mockReset();
    pruneMock.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.resetModules();
    if (previousHome === undefined) delete process.env.CODEMIE_HOME;
    else process.env.CODEMIE_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  });

  async function load(): Promise<typeof import('../installer.js')> {
    return import('../installer.js');
  }

  async function readPointer(): Promise<Record<string, unknown> | null> {
    try {
      return JSON.parse(await readFile(path.join(versions, 'active.json'), 'utf-8')) as Record<string, unknown>;
    } catch {
      return null;
    }
  }

  async function plantPointer(version: string): Promise<void> {
    await mkdir(versions, { recursive: true });
    await writeFile(
      path.join(versions, 'active.json'),
      JSON.stringify({ schema: 1, version, globalDir: globalRoot, installedOver: '1.0.0' }),
      'utf-8'
    );
  }

  async function stagingLeft(): Promise<string[]> {
    if (!existsSync(versions)) return [];
    return (await readdir(versions)).filter((name) => name.startsWith('.staging-'));
  }

  function npmCalls(): unknown[][] {
    return execMock.mock.calls.filter((call) => call[0] === 'npm');
  }

  describe('npm run', () => {
    it('installs into a unique staging prefix inside the versions root with scripts on, the env flag, windowsHide and a 15 min limit', async () => {
      const { runInstall } = await load();

      const result = await runInstall(TARGET, { foreground: false });

      expect(result).toEqual({ ok: true, version: TARGET });
      expect(npmCalls()).toHaveLength(1);
      const [, args, opts] = npmCalls()[0] as [string, string[], Record<string, unknown>];
      const prefix = args[args.indexOf('--prefix') + 1];
      expect(path.dirname(prefix)).toBe(versions);
      expect(path.basename(prefix)).toMatch(new RegExp(`^\\.staging-${process.pid}-[0-9a-f]+$`));
      expect(args).not.toContain('--ignore-scripts');
      expect(args).not.toContain('-g');
      expect(args).toContain(`@codemieai/code@${TARGET}`);
      expect(opts).toMatchObject({
        cwd: versions,
        env: expect.objectContaining({ CODEMIE_VERSIONED_INSTALL: '1' }),
        windowsHide: true,
        timeout: 900000,
      });
    });

    it('records the attempt before npm runs and clears the state on success', async () => {
      let stateDuringNpm: unknown = null;
      const plant = execMock.getMockImplementation()!;
      execMock.mockImplementation(async (command: string, args: string[], opts: unknown) => {
        if (command === 'npm') stateDuringNpm = JSON.parse(await readFile(path.join(versions, 'update-state.json'), 'utf-8'));
        return plant(command, args, opts);
      });
      const { runInstall } = await load();

      await runInstall(TARGET, { foreground: true });

      expect(stateDuringNpm).toMatchObject({ target: TARGET, attempts: 1 });
      expect(existsSync(path.join(versions, 'update-state.json'))).toBe(false);
    });

    it('reports progress lines for each step', async () => {
      const lines: string[] = [];
      const { runInstall } = await load();

      await runInstall(TARGET, { foreground: true, onProgress: (line) => lines.push(line) });

      expect(lines.length).toBeGreaterThanOrEqual(3);
      expect(lines.some((l) => l.includes(TARGET))).toBe(true);
    });
  });

  describe('verify failures', () => {
    const cases: Array<[string, () => void]> = [
      ['a version mismatch', () => { treeOptions = { version: '1.9.9' }; }],
      ['a missing entry point', () => { treeOptions = { withBin: false }; }],
      ['keytar that does not load while it loads in the running version', () => { keytarCode = 1; }],
    ];
    if (PLATFORM_PKG) cases.push(['an opencode binary that does not resolve', () => { treeOptions = { withOpencode: false }; }]);

    it.each(cases)('%s deletes staging, leaves the pointer alone and records the failure', async (_name, arrange) => {
      arrange();
      await plantPointer('1.5.0');
      const before = await readPointer();
      const { runInstall } = await load();

      const result = await runInstall(TARGET, { foreground: false });

      expect(result.ok).toBe(false);
      expect(await stagingLeft()).toEqual([]);
      expect(await readPointer()).toEqual(before);
      expect(existsSync(path.join(versions, TARGET))).toBe(false);
      const state = JSON.parse(await readFile(path.join(versions, 'update-state.json'), 'utf-8')) as Record<string, unknown>;
      expect(state.lastReason).toEqual(expect.any(String));
    });

    it('accepts a tree whose keytar does not load when it does not load in the running version either', async () => {
      keytarCode = 1;
      keytarRunningCode = 1;
      const { runInstall } = await load();

      const result = await runInstall(TARGET, { foreground: false });

      expect(result).toEqual({ ok: true, version: TARGET });
      expect((await readPointer())?.version).toBe(TARGET);
    });

    it('a failed npm run returns ok:false without throwing', async () => {
      execMock.mockResolvedValue({ code: 1, stdout: '', stderr: 'E404' });
      const { runInstall } = await load();

      const result = await runInstall(TARGET, { foreground: false });

      expect(result.ok).toBe(false);
      expect(await stagingLeft()).toEqual([]);
      expect(await readPointer()).toBeNull();
    });
  });

  describe('placing the version folder', () => {
    it('retries a rename refused with EPERM or EBUSY', async () => {
      const realRename = fsp.rename.bind(fsp);
      let refusals = 0;
      vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
        if (String(from).includes('.staging-') && refusals < 2) {
          refusals++;
          throw Object.assign(new Error('busy'), { code: refusals === 1 ? 'EPERM' : 'EBUSY' });
        }
        return realRename(from, to);
      });
      const { runInstall } = await load();

      const result = await runInstall(TARGET, { foreground: false });

      expect(result).toEqual({ ok: true, version: TARGET });
      expect(refusals).toBe(2);
      expect(existsSync(path.join(versions, TARGET, 'node_modules', '@codemieai', 'code', 'package.json'))).toBe(true);
    });

    it('gives up on a rename that stays refused after 60 s', async () => {
      let clock = 0;
      vi.spyOn(Date, 'now').mockImplementation(() => clock);
      const rename = vi.spyOn(fsp, 'rename').mockRejectedValue(Object.assign(new Error('busy'), { code: 'EBUSY' }));
      const slept: number[] = [];
      const { renameWithBackoff } = await load();

      await expect(
        renameWithBackoff('/a', '/b', async (ms) => { slept.push(ms); clock += ms; })
      ).rejects.toThrow('busy');

      const total = slept.reduce((a, b) => a + b, 0);
      expect(total).toBeGreaterThanOrEqual(55_000);
      expect(total).toBeLessThanOrEqual(60_000);
      expect(rename.mock.calls.length).toBeGreaterThan(2);
    });

    it('does not retry other rename errors', async () => {
      const rename = vi.spyOn(fsp, 'rename').mockRejectedValue(Object.assign(new Error('gone'), { code: 'ENOENT' }));
      const { renameWithBackoff } = await load();

      await expect(renameWithBackoff('/a', '/b', async () => undefined)).rejects.toThrow('gone');
      expect(rename).toHaveBeenCalledTimes(1);
    });

    it('reuses an existing complete target without running npm', async () => {
      await plantTree(path.join(versions, TARGET));
      await writeFile(path.join(versions, TARGET, 'marker'), 'x', 'utf-8');
      const { runInstall } = await load();

      const result = await runInstall(TARGET, { foreground: false });

      expect(result).toEqual({ ok: true, version: TARGET });
      expect(npmCalls()).toHaveLength(0);
      expect(existsSync(path.join(versions, TARGET, 'marker'))).toBe(true);
      expect((await readPointer())?.version).toBe(TARGET);
    });

    it('moves an incomplete target aside and installs in its place', async () => {
      await plantTree(path.join(versions, TARGET), { version: '1.9.9' });
      const { runInstall } = await load();

      const result = await runInstall(TARGET, { foreground: false });

      expect(result).toEqual({ ok: true, version: TARGET });
      const pkg = JSON.parse(
        await readFile(path.join(versions, TARGET, 'node_modules', '@codemieai', 'code', 'package.json'), 'utf-8')
      ) as { version: string };
      expect(pkg.version).toBe(TARGET);
      expect((await readdir(versions)).filter((n) => n.startsWith('.'))).toEqual([]);
    });
  });

  describe('pointer and after-steps', () => {
    it('writes the pointer before the Orca sync, then prunes', async () => {
      await plantPointer('1.5.0');
      const order: string[] = [];
      let pointerAtSync: Record<string, unknown> | null = null;
      syncAfterInstallMock.mockImplementation(async () => {
        order.push('orca');
        pointerAtSync = await readPointer();
      });
      pruneMock.mockImplementation(async () => { order.push('prune'); });
      const { runInstall } = await load();

      await runInstall(TARGET, { foreground: false });

      expect(pointerAtSync).toEqual({
        schema: 1,
        version: TARGET,
        globalDir: await realpath(globalRoot),
        installedOver: '1.0.0',
        previous: '1.5.0',
      });
      expect(order).toEqual(['orca', 'prune']);
    });

    it('runs the Orca sync for the installed version folder, not the running one', async () => {
      const { runInstall } = await load();

      await runInstall(TARGET, { foreground: false });

      expect(syncAfterInstallMock).toHaveBeenCalledWith(path.join(versions, TARGET, 'node_modules', '@codemieai', 'code'));
    });

    it('omits previous when there was no pointer', async () => {
      const { runInstall } = await load();

      await runInstall(TARGET, { foreground: false });

      expect(await readPointer()).not.toHaveProperty('previous');
    });

    it('still returns ok when the Orca sync throws', async () => {
      syncAfterInstallMock.mockRejectedValue(new Error('orca broke'));
      const { runInstall } = await load();

      const result = await runInstall(TARGET, { foreground: false });

      expect(result).toEqual({ ok: true, version: TARGET });
      expect(pruneMock).toHaveBeenCalled();
    });
  });

  describe('lock and preconditions', () => {
    it('records the attempt before sweeping leftovers, so an installer that dies early is still counted', async () => {
      let stateAtSweep: unknown = 'not swept';
      const realReaddir = fsp.readdir.bind(fsp);
      vi.spyOn(fsp, 'readdir').mockImplementation((async (dir: string, ...rest: unknown[]) => {
        if (dir === versions && stateAtSweep === 'not swept') {
          stateAtSweep = existsSync(path.join(versions, 'update-state.json'))
            ? JSON.parse(await readFile(path.join(versions, 'update-state.json'), 'utf-8'))
            : null;
        }
        return (realReaddir as (...a: unknown[]) => Promise<unknown>)(dir, ...rest);
      }) as typeof fsp.readdir);
      const { runInstall } = await load();

      await runInstall(TARGET, { foreground: false });

      expect(stateAtSweep).toMatchObject({ target: TARGET, attempts: 1 });
    });

    it('sweeps staging folders whose owner is dead, keeping live ones', async () => {
      await mkdir(path.join(versions, '.staging-999991-aa'), { recursive: true });
      await mkdir(path.join(versions, '.staging-999992-bb'), { recursive: true });
      vi.spyOn(process, 'kill').mockImplementation(((pid: number) => {
        if (pid === 999991) throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
        return true;
      }) as typeof process.kill);
      const { runInstall } = await load();

      await runInstall(TARGET, { foreground: false });

      expect(await stagingLeft()).toEqual(['.staging-999992-bb']);
    });

    it('skips without npm when another live process holds the lock', async () => {
      await writeFile(path.join(home, '.update-lock'), JSON.stringify({ pid: process.pid, token: 'other', heartbeatAt: Date.now() }), 'utf-8');
      const { runInstall } = await load();

      const result = await runInstall(TARGET, { foreground: false });

      expect(result).toMatchObject({ ok: false, skipped: 'lock-held' });
      expect(npmCalls()).toHaveLength(0);
    });

    it('releases the lock when done', async () => {
      const { runInstall } = await load();

      await runInstall(TARGET, { foreground: false });

      expect(existsSync(path.join(home, '.update-lock'))).toBe(false);
    });

    it('skips without npm or the lock when the global package is not writable', async () => {
      identityMock.mockReturnValue({ globalRoot: path.join(home, 'missing'), stableEntry: '', codeRoot: '', version: '1.0.0', invokedAs: 'codemie' });
      const { runInstall } = await load();

      const result = await runInstall(TARGET, { foreground: false });

      expect(result).toMatchObject({ ok: false, skipped: 'not-writable' });
      expect(execMock).not.toHaveBeenCalled();
      expect(existsSync(path.join(home, '.update-lock'))).toBe(false);
    });

    it('refuses an invalid target version', async () => {
      const { runInstall } = await load();

      const result = await runInstall('../evil', { foreground: false });

      expect(result.ok).toBe(false);
      expect(execMock).not.toHaveBeenCalled();
    });
  });

  describe('canWriteGlobalPackage', () => {
    it('is true for a writable global package root', async () => {
      const { canWriteGlobalPackage } = await load();
      expect(await canWriteGlobalPackage()).toBe(true);
    });

    it('is false when the process is elevated (root, or an Administrator token on Windows)', async () => {
      elevatedMock.mockReturnValue(true);
      const { canWriteGlobalPackage } = await load();
      expect(await canWriteGlobalPackage()).toBe(false);
    });
  });
});
