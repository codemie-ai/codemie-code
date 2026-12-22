/**
 * syncAfterInstall with a version folder as the package root: the real decision, installer and marker;
 * only the Orca CLI and the terminal are faked.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const orca = vi.hoisted(() => ({
  reference: '',
  installedHash: 'old',
  bundledHash: 'new',
  /** Exit code of a mutating call without `--approve`. */
  mutateCode: 0,
  mutations: [] as string[][],
}));
const prompt = vi.hoisted(() => vi.fn(async () => ({ confirm: true })));
const terminal = vi.hoisted(() => ({ interactive: false }));

vi.mock('inquirer', () => ({ default: { prompt } }));
vi.mock('@/utils/interactive.js', () => ({ canPromptUser: () => terminal.interactive }));
vi.mock('../detect.js', () => ({ detectOrca: async () => 'orca' }));
vi.mock('../runner.js', () => ({
  createRunner: () => async (args: string[]) => {
    const json = (value: unknown) => ({ code: 0, stdout: JSON.stringify(value), stderr: '' });
    if (args[1] === 'list') {
      const source = { reference: orca.reference, contentHash: orca.installedHash };
      return json({ result: { plugins: [{ pluginKey: 'local.codemie', source }] } });
    }
    if (args[1] === 'inspect') {
      return json({ result: { contentHash: orca.bundledHash, plugin: { pluginKey: 'local.codemie', needsApproval: true } } });
    }
    orca.mutations.push(args);
    if (args.includes('--approve') || orca.mutateCode === 0) return { code: 0, stdout: '', stderr: '' };
    return { code: orca.mutateCode, stdout: 'rerun with --approve ap1-x\n', stderr: '' };
  },
}));

const KEY = Symbol.for('codemie.install-identity');
const globals = globalThis as unknown as Record<symbol, unknown>;

let root: string;
let home: string;
let globalRoot: string;
let target: string;

const versionRoot = (version: string): string =>
  join(home, 'versions', version, 'node_modules', '@codemieai', 'code');
const pluginDir = (packageRoot: string): string => join(packageRoot, 'orca-plugin', 'codemie');
const pending = (): boolean => existsSync(join(home, 'orca-plugin-pending.json'));
const marker = async (): Promise<unknown> => JSON.parse(await readFile(join(home, 'orca-plugin.json'), 'utf8'));

async function makePackage(packageRoot: string): Promise<string> {
  await mkdir(pluginDir(packageRoot), { recursive: true });
  return packageRoot;
}

/** Loads the module as code running from `codeRoot` would. */
async function load(codeRoot: string): Promise<typeof import('../offer.js')> {
  globals[KEY] = {
    stableEntry: join(globalRoot, 'bin', 'codemie.js'),
    globalRoot,
    codeRoot,
    version: '1.0.0',
    invokedAs: 'codemie',
  };
  vi.resetModules();
  return import('../offer.js');
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'orca-sync-')));
  home = join(root, 'home');
  globalRoot = await makePackage(join(root, 'global', 'node_modules', '@codemieai', 'code'));
  target = await makePackage(versionRoot('2.0.0'));
  vi.stubEnv('CODEMIE_HOME', home);
  // syncAfterInstall does nothing under CI or a test runner.
  vi.stubEnv('CI', '');
  vi.stubEnv('NODE_ENV', '');
  vi.stubEnv('VITEST', '');
  Object.assign(orca, { reference: '', installedHash: 'old', bundledHash: 'new', mutateCode: 0, mutations: [] });
  terminal.interactive = false;
  prompt.mockClear();
  vi.spyOn(process.stdout, 'write').mockReturnValue(true);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  delete globals[KEY];
  await rm(root, { recursive: true, force: true });
});

describe('syncAfterInstall for a version folder', () => {
  it.each([
    ['the global package', async () => globalRoot],
    ['an earlier version folder', () => makePackage(versionRoot('1.5.0'))],
    ['a version folder that was already pruned', async () => versionRoot('1.4.0')],
  ])('re-points a plugin registered from %s without a question', async (_name, registered) => {
    orca.reference = pluginDir(await registered());
    const { syncAfterInstall } = await load(globalRoot);
    await syncAfterInstall(target);

    expect(orca.mutations).toEqual([['plugin', 'install', pluginDir(target)]]);
    expect(prompt).not.toHaveBeenCalled();
    expect(await marker()).toEqual({ packageRoot: globalRoot });
  });

  it('moves a registration off an old version folder even when the content is the same', async () => {
    orca.reference = pluginDir(versionRoot('1.4.0'));
    orca.installedHash = orca.bundledHash;
    const { syncAfterInstall } = await load(globalRoot);
    await syncAfterInstall(target);
    expect(orca.mutations).toEqual([['plugin', 'install', pluginDir(target)]]);
  });

  it('leaves a registration at the global package when the content is the same', async () => {
    orca.reference = pluginDir(globalRoot);
    orca.installedHash = orca.bundledHash;
    const { syncAfterInstall } = await load(globalRoot);
    await syncAfterInstall(target);
    expect(orca.mutations).toEqual([]);
    expect(await marker()).toEqual({ packageRoot: globalRoot });
  });

  it('re-points from a version folder back to a reinstalled global package', async () => {
    orca.reference = pluginDir(target);
    const { syncAfterInstall } = await load(globalRoot);
    await syncAfterInstall();
    expect(orca.mutations).toEqual([['plugin', 'install', pluginDir(globalRoot)]]);
  });

  it.each([true, false])('leaves a foreign checkout alone (exists=%s)', async (exists) => {
    const checkout = join(root, 'checkout');
    if (exists) await makePackage(checkout);
    orca.reference = pluginDir(checkout);
    const { syncAfterInstall } = await load(globalRoot);
    await syncAfterInstall(target);
    expect(orca.mutations).toEqual([]);
    await expect(marker()).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.skipIf(process.platform === 'win32')('leaves a checkout linked into the versions folder alone', async () => {
    const checkout = await makePackage(join(root, 'checkout'));
    await symlink(checkout, join(home, 'versions', '1.4.0'));
    orca.reference = pluginDir(join(home, 'versions', '1.4.0'));
    const { syncAfterInstall } = await load(globalRoot);
    await syncAfterInstall(target);
    expect(orca.mutations).toEqual([]);
  });

  it('stays pending when Orca wants approval in the background, then asks once in a terminal', async () => {
    orca.reference = pluginDir(globalRoot);
    orca.mutateCode = 3;
    const { syncAfterInstall, resumePluginSync } = await load(target);
    await syncAfterInstall(target);
    expect(orca.mutations).toEqual([['plugin', 'install', pluginDir(target)]]);
    expect(prompt).not.toHaveBeenCalled();
    expect(pending()).toBe(true);

    terminal.interactive = true;
    const wasTTY = process.stdout.isTTY;
    process.stdout.isTTY = true;
    try {
      await resumePluginSync();
    } finally {
      process.stdout.isTTY = wasTTY;
    }
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(orca.mutations.at(-1)).toEqual(['plugin', 'install', pluginDir(target), '--approve', 'ap1-x']);
    expect(pending()).toBe(false);
  });
});
