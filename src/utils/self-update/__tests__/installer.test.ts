import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fsp, { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { getPlatformPackage } from '../../../agents/plugins/codemie-code-binary.js';

const execMock = vi.fn();
const identityMock = vi.fn();
const syncAfterInstallMock = vi.fn();
const pruneMock = vi.fn();
const elevatedMock = vi.fn(() => false);

vi.mock('../../exec.js', () => ({ exec: (...args: unknown[]) => execMock(...args) }));
vi.mock('../../install-identity.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../install-identity.js')>()),
  installIdentity: () => identityMock(),
}));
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
  /** `engines.node` of the package. */
  engine?: string;
  /** Source of bin/codemie.js. */
  binSource?: string;
}

/** Lays out what `npm install --prefix <root> @codemieai/code@<v>` leaves behind. */
async function plantTree(root: string, opts: TreeOptions = {}): Promise<void> {
  const pkgRoot = path.join(root, 'node_modules', '@codemieai', 'code');
  await mkdir(path.join(pkgRoot, 'bin'), { recursive: true });
  await writeFile(
    path.join(pkgRoot, 'package.json'),
    JSON.stringify({
      name: '@codemieai/code',
      version: opts.version ?? TARGET,
      bin: { codemie: './bin/codemie.js' },
      engines: { node: opts.engine ?? '>=20.0.0' },
    }),
    'utf-8'
  );
  if (opts.withBin !== false) await writeFile(path.join(pkgRoot, 'bin', 'codemie.js'), opts.binSource ?? '', 'utf-8');
  if (opts.withOpencode !== false) await plantOpencode(root);
}

/** Lays out what `npm install -g` leaves under `prefix`: the package and npm's command link. Returns the package root. */
async function plantGlobalInstall(prefix: string): Promise<string> {
  const windows = process.platform === 'win32';
  const root = path.join(prefix, ...(windows ? [] : ['lib']), 'node_modules', '@codemieai', 'code');
  await mkdir(path.join(root, 'bin'), { recursive: true });
  await writeFile(path.join(root, 'bin', 'codemie.js'), '', 'utf-8');
  await writeFile(path.join(root, 'package.json'), JSON.stringify({ version: '1.0.0', bin: { codemie: './bin/codemie.js' } }), 'utf-8');
  if (windows) {
    await writeFile(path.join(prefix, 'codemie.cmd'), '', 'utf-8');
  } else {
    await mkdir(path.join(prefix, 'bin'), { recursive: true });
    await symlink(path.join(root, 'bin', 'codemie.js'), path.join(prefix, 'bin', 'codemie'));
  }
  return root;
}

async function plantOpencode(root: string): Promise<void> {
  if (!PLATFORM_PKG) return;
  const binDir = path.join(root, 'node_modules', ...PLATFORM_PKG.split('/'), 'bin');
  await mkdir(binDir, { recursive: true });
  await writeFile(path.join(binDir, BIN_NAME), '', 'utf-8');
}

/** True for the call that starts a tree's own CLI (the other `node` calls are keytar probes). */
function isStart(command: unknown, args: unknown): boolean {
  return command === process.execPath && path.basename((args as string[])[0]) === 'codemie.js';
}

describe('runInstall', () => {
  let home: string;
  let globalRoot: string;
  let versions: string;
  let previousHome: string | undefined;
  let treeOptions: TreeOptions;
  let keytarCode: number;
  let keytarRunningCode: number;
  let startCli: (entry: string) => Promise<{ code: number; stdout: string; stderr: string }>;

  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), 'codemie-installer-'));
    previousHome = process.env.CODEMIE_HOME;
    process.env.CODEMIE_HOME = home;
    versions = path.join(home, 'versions');
    globalRoot = await plantGlobalInstall(path.join(home, 'global'));
    identityMock.mockReturnValue({ globalRoot, stableEntry: '', codeRoot: globalRoot, version: '1.2.0', invokedAs: 'codemie' });

    treeOptions = {};
    keytarCode = 0;
    keytarRunningCode = 0;
    startCli = async () => ({ code: 0, stdout: TARGET, stderr: '' });
    elevatedMock.mockReset();
    elevatedMock.mockReturnValue(false);
    execMock.mockReset();
    execMock.mockImplementation(async (command: string, args: string[]) => {
      if (command === 'npm') {
        await plantTree(args[args.indexOf('--prefix') + 1], treeOptions);
        return { code: 0, stdout: '', stderr: '' };
      }
      if (isStart(command, args)) return startCli(args[0]);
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
      // An inherited global=true would otherwise turn this into a global install
      expect(args).toEqual(expect.arrayContaining(['--global=false', '--location=project']));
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
        if (command === 'npm') stateDuringNpm = JSON.parse(await readFile(path.join(home, 'update-state.json'), 'utf-8'));
        return plant(command, args, opts);
      });
      const { runInstall } = await load();

      await runInstall(TARGET, { foreground: true });

      expect(stateDuringNpm).toMatchObject({ target: TARGET, attempts: 1 });
      expect(existsSync(path.join(home, 'update-state.json'))).toBe(false);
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
    const cases: Array<[string, () => void | Promise<void>]> = [
      ['a release that needs a newer Node', () => { treeOptions = { engine: '>=999.0.0' }; }],
      ['a release whose every Node range excludes this one', () => { treeOptions = { engine: '^1.0.0 || <2' }; }],
      ['a CLI that exits with an error', () => { startCli = async () => ({ code: 1, stdout: '', stderr: 'Error: Cannot find module' }); }],
      ['a CLI that hangs until the time limit', () => { startCli = async () => { throw new Error('Command timed out'); }; }],
      ['a CLI that starts as another version', () => { startCli = async () => ({ code: 0, stdout: '1.9.9', stderr: '' }); }],
      ['a version mismatch', () => { treeOptions = { version: '1.9.9' }; }],
      ['a missing entry point', () => { treeOptions = { withBin: false }; }],
      ['keytar that does not load while it loads in the running version', () => { keytarCode = 1; }],
    ];
    if (PLATFORM_PKG) {
      cases.push(['an opencode binary that resolves only in the running version', async () => {
        treeOptions = { withOpencode: false };
        await plantOpencode(path.join(home, 'global'));
      }]);
    }

    it.each(cases)('%s deletes staging, leaves the pointer alone and records the failure', async (_name, arrange) => {
      await arrange();
      await plantPointer('1.5.0');
      const before = await readPointer();
      const { runInstall } = await load();

      const result = await runInstall(TARGET, { foreground: false });

      expect(result.ok).toBe(false);
      expect(await stagingLeft()).toEqual([]);
      expect(await readPointer()).toEqual(before);
      expect(existsSync(path.join(versions, TARGET))).toBe(false);
      const state = JSON.parse(await readFile(path.join(home, 'update-state.json'), 'utf-8')) as Record<string, unknown>;
      expect(state.lastReason).toEqual(expect.any(String));
    });

    // chmod does not stop root, and does not make a folder read-only on Windows
    it.skipIf(process.platform === 'win32' || process.geteuid?.() === 0)(
      'a versions folder that cannot be written is counted and reported like any other failure',
      async () => {
        await mkdir(versions, { recursive: true });
        await fsp.chmod(versions, 0o555);
        const { runInstall } = await load();
        const { readUpdateState, shouldShowNotice } = await import('../update-state.js');

        try {
          expect((await runInstall(TARGET, { foreground: false })).ok).toBe(false);

          const state = await readUpdateState();
          expect(state).toMatchObject({ target: TARGET, attempts: 1, lastReason: expect.stringContaining('EACCES') });
          expect(shouldShowNotice(state, false)).toBe(true);
        } finally {
          await fsp.chmod(versions, 0o755);
        }
      }
    );

    it('accepts a tree whose keytar does not load when it does not load in the running version either', async () => {
      keytarCode = 1;
      keytarRunningCode = 1;
      const { runInstall } = await load();

      const result = await runInstall(TARGET, { foreground: false });

      expect(result).toEqual({ ok: true, version: TARGET });
      expect((await readPointer())?.version).toBe(TARGET);
    });

    it('accepts a tree without the opencode binary when the running version has none either', async () => {
      treeOptions = { withOpencode: false };
      const { runInstall } = await load();

      const result = await runInstall(TARGET, { foreground: false });

      expect(result).toEqual({ ok: true, version: TARGET });
      expect((await readPointer())?.version).toBe(TARGET);
    });

    it.each(['^1.0.0 || >= 20', `^${process.versions.node}`, 'lts/*'])('accepts engines.node %s', async (engine) => {
      treeOptions = { engine };
      const { runInstall } = await load();

      expect(await runInstall(TARGET, { foreground: false })).toEqual({ ok: true, version: TARGET });
    });

    it('starts the tree with --version in a throwaway home, never the real one, and removes it', async () => {
      const report = path.join(home, 'start-report.json');
      treeOptions = {
        binSource: `
          const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
          const env = process.env;
          fs.mkdirSync(env.CODEMIE_HOME, { recursive: true });
          fs.writeFileSync(path.join(env.CODEMIE_HOME, 'migrations.json'), '{}');
          fs.writeFileSync(${JSON.stringify(report)}, JSON.stringify({
            argv: process.argv.slice(2), codemieHome: env.CODEMIE_HOME, home: os.homedir(),
            cwd: process.cwd(), nodeEnv: env.NODE_ENV, claudeDir: env.CLAUDE_CONFIG_DIR ?? null,
          }));
          console.log('Running migrations');
          console.log('${TARGET}');`,
      };
      vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(home, 'claude'));
      const { exec: realExec } = await vi.importActual<typeof import('../../exec.js')>('../../exec.js');
      const fake = execMock.getMockImplementation()!;
      execMock.mockImplementation((command: string, args: string[], opts: Record<string, unknown>) =>
        isStart(command, args) ? realExec(command, args, opts) : fake(command, args, opts)
      );
      const { runInstall } = await load();

      const result = await runInstall(TARGET, { foreground: false });
      vi.unstubAllEnvs();

      expect(result).toEqual({ ok: true, version: TARGET });
      expect(existsSync(report)).toBe(true);
      const seen = JSON.parse(await readFile(report, 'utf-8')) as Record<string, string>;
      expect(seen).toMatchObject({ argv: ['--version'], nodeEnv: 'test', claudeDir: null });
      expect(seen.codemieHome.startsWith(seen.home)).toBe(true);
      expect(seen.home).not.toBe(home);
      expect(path.basename(seen.cwd)).toBe(path.basename(seen.home));
      expect(existsSync(seen.home)).toBe(false);
      expect(existsSync(path.join(home, 'migrations.json'))).toBe(false);
      const startCall = execMock.mock.calls.find((call) => isStart(call[0], call[1]))!;
      expect((startCall[2] as { timeout?: number }).timeout).toBeGreaterThan(0);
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

    it('replaces an existing target that does not start with a fresh download', async () => {
      await plantTree(path.join(versions, TARGET));
      const marker = path.join(versions, TARGET, 'marker');
      await writeFile(marker, 'x', 'utf-8');
      startCli = async (entry) =>
        entry.startsWith(path.join(versions, TARGET) + path.sep)
          ? { code: 1, stdout: '', stderr: 'Error: Cannot find module' }
          : { code: 0, stdout: TARGET, stderr: '' };
      const { runInstall } = await load();

      const result = await runInstall(TARGET, { foreground: false });

      expect(result).toEqual({ ok: true, version: TARGET });
      expect(npmCalls()).toHaveLength(1);
      expect(existsSync(marker)).toBe(false);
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
        globalDir: realpathSync(globalRoot),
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

  describe('binding the pointer to the global package', () => {
    it('refuses to bind it to a package inside the versions folder, before downloading', async () => {
      const inside = await plantGlobalInstall(path.join(versions, '1.9.0'));
      identityMock.mockReturnValue({ globalRoot: inside, stableEntry: '', codeRoot: inside, version: '1.9.0', invokedAs: 'codemie' });
      const { runInstall } = await load();

      const result = await runInstall(TARGET, { foreground: false });

      expect(result.ok ? '' : result.reason).toContain('versions folder');
      expect(await readPointer()).toBeNull();
      expect(npmCalls()).toHaveLength(0);
    });

    // Only these systems find one folder under two spellings
    it.runIf(process.platform === 'darwin' || process.platform === 'win32')(
      'writes the path as the hand-off resolves it, not with the case stored on disk',
      async () => {
        const spelled = globalRoot.replace(`${path.sep}global${path.sep}`, `${path.sep}GLOBAL${path.sep}`);
        identityMock.mockReturnValue({ globalRoot: spelled, stableEntry: '', codeRoot: globalRoot, version: '1.0.0', invokedAs: 'codemie' });
        const { runInstall } = await load();

        expect(await runInstall(TARGET, { foreground: false })).toEqual({ ok: true, version: TARGET });

        expect((await readPointer())?.globalDir).toBe(realpathSync(spelled));
      }
    );
  });

  describe('a hand install of the global package', () => {
    /** Replaces the global package with fresh files, as `npm install -g` does. */
    async function reinstallGlobal(version: string): Promise<void> {
      await rm(globalRoot, { recursive: true, force: true });
      await mkdir(path.join(globalRoot, 'bin'), { recursive: true });
      await writeFile(path.join(globalRoot, 'bin', 'codemie.js'), '', 'utf-8');
      await writeFile(path.join(globalRoot, 'package.json'), JSON.stringify({ version, bin: { codemie: './bin/codemie.js' } }), 'utf-8');
    }

    /** Runs `change` while npm downloads the update. */
    function duringDownload(change: () => Promise<void>): void {
      const plant = execMock.getMockImplementation()!;
      execMock.mockImplementation(async (command: string, args: string[], opts: unknown) => {
        if (command === 'npm') await change();
        return plant(command, args, opts);
      });
    }

    const changes: Array<[string, () => Promise<void>]> = [
      ['installs a newer version', () => reinstallGlobal('2.0.1')],
      ['reinstalls the same version', () => reinstallGlobal('1.0.0')],
      ['has not put its package back yet', () => rm(globalRoot, { recursive: true, force: true })],
    ];

    it.each(changes)('that %s during the download is not overridden, and leaves nothing to retry', async (_name, change) => {
      duringDownload(change);
      const { runInstall } = await load();

      const result = await runInstall(TARGET, { foreground: false });

      expect(result).toMatchObject({ ok: false, skipped: 'global-changed' });
      expect(await readPointer()).toBeNull();
      expect(existsSync(path.join(home, 'update-state.json'))).toBe(false);
      expect(await stagingLeft()).toEqual([]);
      expect(syncAfterInstallMock).not.toHaveBeenCalled();
      expect(existsSync(path.join(home, '.update-lock'))).toBe(false);
    });

    it('whose postinstall only now deletes the pointer is not overridden', async () => {
      await plantPointer('1.5.0');
      duringDownload(() => rm(path.join(versions, 'active.json')));
      const { runInstall } = await load();

      const result = await runInstall(TARGET, { foreground: false });

      expect(result).toMatchObject({ ok: false, skipped: 'global-changed' });
      expect(await readPointer()).toBeNull();
    });

    it('is not seen in a mere permission change of the global package', async () => {
      duringDownload(async () => {
        await fsp.chmod(path.join(globalRoot, 'package.json'), 0o600);
      });
      const { runInstall } = await load();

      expect(await runInstall(TARGET, { foreground: false })).toEqual({ ok: true, version: TARGET });
    });

    it('that is already newer than the target stops the install before the download', async () => {
      await reinstallGlobal('2.0.1');
      const { runInstall } = await load();

      const result = await runInstall(TARGET, { foreground: false });

      expect(result).toMatchObject({ ok: false, skipped: 'global-changed', reason: expect.stringContaining('2.0.1') });
      expect(npmCalls()).toHaveLength(0);
      expect(await readPointer()).toBeNull();
      expect(existsSync(path.join(home, 'update-state.json'))).toBe(false);
    });
  });

  describe('lock and preconditions', () => {
    it('records the attempt before sweeping leftovers, so an installer that dies early is still counted', async () => {
      let stateAtSweep: unknown = 'not swept';
      const realReaddir = fsp.readdir.bind(fsp);
      vi.spyOn(fsp, 'readdir').mockImplementation((async (dir: string, ...rest: unknown[]) => {
        if (dir === versions && stateAtSweep === 'not swept') {
          stateAtSweep = existsSync(path.join(home, 'update-state.json'))
            ? JSON.parse(await readFile(path.join(home, 'update-state.json'), 'utf-8'))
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

    it('does not activate, or touch the failure state, after another installer took the lock over', async () => {
      const plant = execMock.getMockImplementation()!;
      execMock.mockImplementation(async (command: string, args: string[], opts: unknown) => {
        if (command === 'npm') {
          await writeFile(path.join(home, '.update-lock'), JSON.stringify({ pid: process.pid, token: 'other', heartbeatAt: Date.now() }), 'utf-8');
        }
        return plant(command, args, opts);
      });
      const { runInstall } = await load();

      const result = await runInstall(TARGET, { foreground: false });

      expect(result).toMatchObject({ ok: false, skipped: 'lock-held' });
      expect(await readPointer()).toBeNull();
      expect(pruneMock).not.toHaveBeenCalled();
      expect(JSON.parse(await readFile(path.join(home, 'update-state.json'), 'utf-8'))).not.toHaveProperty('lastReason');
      expect(JSON.parse(await readFile(path.join(home, '.update-lock'), 'utf-8'))).toMatchObject({ token: 'other' });
    });

    it('releases the lock when done', async () => {
      const { runInstall } = await load();

      await runInstall(TARGET, { foreground: false });

      expect(existsSync(path.join(home, '.update-lock'))).toBe(false);
    });

    const blocked: Array<[string, () => void | Promise<void>]> = [
      ['not-global', async () => {
        const checkout = path.join(home, 'checkout');
        await mkdir(checkout);
        await writeFile(path.join(checkout, 'package.json'), JSON.stringify({ version: '1.0.0' }), 'utf-8');
        identityMock.mockReturnValue({ globalRoot: checkout, stableEntry: '', codeRoot: checkout, version: '1.0.0', invokedAs: 'codemie' });
      }],
      ['elevated', () => { elevatedMock.mockReturnValue(true); }],
    ];

    it.each(blocked)('skips as %s without npm, the lock or a version folder', async (skipped, arrange) => {
      await arrange();
      const { runInstall } = await load();

      const result = await runInstall(TARGET, { foreground: false });

      expect(result).toMatchObject({ ok: false, skipped });
      expect(execMock).not.toHaveBeenCalled();
      expect(existsSync(path.join(home, '.update-lock'))).toBe(false);
      expect(existsSync(versions)).toBe(false);
    });

    it('explains an npm permission error without advising sudo', async () => {
      execMock.mockResolvedValue({ code: 1, stdout: '', stderr: 'npm error code EACCES' });
      const { runInstall } = await load();

      const result = await runInstall(TARGET, { foreground: true });

      const reason = result.ok ? '' : result.reason;
      expect(reason).toContain('EACCES');
      expect(reason).toContain('npm cache');
      expect(reason).not.toMatch(/sudo|elevated permissions/);
    });

    it('refuses an invalid target version', async () => {
      const { runInstall } = await load();

      const result = await runInstall('../evil', { foreground: false });

      expect(result.ok).toBe(false);
      expect(execMock).not.toHaveBeenCalled();
    });
  });
});
