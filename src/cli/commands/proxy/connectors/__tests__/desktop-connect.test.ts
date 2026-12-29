/**
 * Claude Desktop connect flow: read, classify, pick the source, list, choose, apply, report
 * @group unit
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';

// A path listed in `failOn` rejects instead of being written; `onWrite` sees every atomic write before it happens.
const writes = vi.hoisted(() => ({ failOn: undefined as string | undefined, onWrite: undefined as ((path: string) => void) | undefined }));
vi.mock('@/utils/atomic-write.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/utils/atomic-write.js')>();
  return {
    ...actual,
    writeJsonFileAtomic: async (filePath: string, data: unknown, options?: Parameters<typeof actual.writeJsonFileAtomic>[2]) => {
      writes.onWrite?.(filePath);
      if (writes.failOn !== undefined && filePath.endsWith(writes.failOn)) throw new Error('disk full');
      return actual.writeJsonFileAtomic(filePath, data, options);
    },
  };
});

import { ConfigurationError } from '@/utils/errors.js';
import { logger } from '@/utils/logger.js';
import type { DaemonState } from '../../daemon-manager.js';
import { connectDesktop, type DesktopConnectOptions, type DesktopConnectSeams } from '../desktop-connect.js';
import { getDesktopStatePath, readDesktopState } from '../desktop-library.js';
import { IMPORT_NOTHING, type Category } from '../desktop-import.js';

const GATEWAY_KEY = 'test-gw-key';

const USER_SERVERS = [
  { name: 'My Server', url: 'https://mcp.mine.example/sse', transport: 'sse' },
  { name: 'a.b', url: 'https://mcp.dots.example/mcp', transport: 'http', oauth: true },
];

function userProfile(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    inferenceProvider: 'gateway',
    inferenceGatewayBaseUrl: 'https://gateway.example.com',
    inferenceGatewayApiKey: 'user-secret-key',
    managedMcpServers: JSON.stringify(USER_SERVERS),
    coworkEgressAllowedHosts: JSON.stringify(['github.com']),
    someSetting: 'user-value',
    ...extra,
  };
}

// What an earlier connect left: a sealed key beside the rest of the shape connect writes. A sealed local gateway with
// any other shape is the user's own, not CodeMie's.
const LEGACY_PROFILE = {
  inferenceProvider: 'gateway',
  inferenceGatewayBaseUrl: 'http://127.0.0.1:4001',
  inferenceGatewayApiKey: '__sealed__:v1:QUJD',
  inferenceCredentialKind: 'static',
  modelDiscoveryEnabled: true,
  coworkEgressAllowedHosts: '["*"]',
};

function daemonState(overrides: Partial<DaemonState> = {}): DaemonState {
  return {
    pid: 1,
    port: 4001,
    url: 'http://127.0.0.1:4001',
    profile: 'p',
    gatewayKey: GATEWAY_KEY,
    syncCodeMieUrl: 'https://codemie.example.com',
    startedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('connectDesktop', () => {
  let root: string;
  let baseDir: string;
  let libDir: string;
  let metaPath: string;
  let printed: string[];
  let confirmCategory: ReturnType<typeof vi.fn>;
  let pickSource: ReturnType<typeof vi.fn>;
  let fetchModels: ReturnType<typeof vi.fn>;
  let fetchCatalog: ReturnType<typeof vi.fn>;

  async function seed(meta: Record<string, unknown>, profiles: Record<string, unknown>): Promise<void> {
    await mkdir(libDir, { recursive: true });
    await writeFile(metaPath, JSON.stringify(meta, null, 2), 'utf-8');
    for (const [id, content] of Object.entries(profiles)) {
      await writeFile(join(libDir, `${id}.json`), JSON.stringify(content, null, 2), 'utf-8');
    }
  }

  async function readJson(path: string): Promise<Record<string, unknown>> {
    return JSON.parse(await readFile(path, 'utf-8')) as Record<string, unknown>;
  }

  function seams(): DesktopConnectSeams {
    return {
      prompts: {
        pickSource: pickSource as unknown as DesktopConnectSeams['prompts']['pickSource'],
        confirmCategory: confirmCategory as unknown as DesktopConnectSeams['prompts']['confirmCategory'],
      },
      fetchCatalog: fetchCatalog as unknown as DesktopConnectSeams['fetchCatalog'],
      fetchModels: fetchModels as unknown as DesktopConnectSeams['fetchModels'],
      baseDir,
      print: (line) => printed.push(line),
    };
  }

  function options(overrides: Partial<DesktopConnectOptions> = {}): DesktopConnectOptions {
    return { interactive: false, state: daemonState(), ...overrides };
  }

  /** The CodeMie profile the run wrote: the `_meta.json` entry named "CodeMie Proxy". */
  async function codemieProfile(): Promise<{ id: string; profile: Record<string, unknown> }> {
    const meta = await readJson(metaPath);
    const entry = (meta.entries as { id: string; name: string }[]).find((e) => e.name === 'CodeMie Proxy');
    if (!entry) throw new Error('no CodeMie Proxy entry');
    return { id: entry.id, profile: await readJson(join(libDir, `${entry.id}.json`)) };
  }

  function servers(profile: Record<string, unknown>): { name: string }[] {
    return JSON.parse(profile.managedMcpServers as string) as { name: string }[];
  }

  async function snapshotLibrary(): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    if (!existsSync(libDir)) return out;
    for (const file of await readdir(libDir)) out[file] = await readFile(join(libDir, file), 'utf-8');
    return out;
  }

  const ONE_USER_META = { appliedId: 'user-1', entries: [{ id: 'user-1', name: 'Work gateway' }], keep: { unknown: true } };

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'desktop-connect-'));
    baseDir = join(root, 'Claude-3p');
    libDir = join(baseDir, 'configLibrary');
    metaPath = join(libDir, '_meta.json');
    vi.stubEnv('CODEMIE_HOME', join(root, '.codemie'));
    printed = [];
    confirmCategory = vi.fn(async () => true);
    pickSource = vi.fn(async (names: string[]) => names[0]);
    fetchModels = vi.fn(async () => [{ id: 'claude-x', isRouter: false }]);
    fetchCatalog = vi.fn(async () => []);
  });

  afterEach(async () => {
    writes.failOn = undefined;
    writes.onWrite = undefined;
    vi.unstubAllEnvs();
    await logger.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('non-interactive with no --import leaves the user profile byte-identical, applies the CodeMie profile and returns the found-items line', async () => {
    await seed(ONE_USER_META, { 'user-1': userProfile() });
    const before = await readFile(join(libDir, 'user-1.json'), 'utf-8');

    const result = await connectDesktop(options(), seams());

    expect(await readFile(join(libDir, 'user-1.json'), 'utf-8')).toBe(before);
    expect(result.status).toBe('applied');
    const meta = await readJson(metaPath);
    const { id, profile } = await codemieProfile();
    expect(meta.appliedId).toBe(id);
    expect(meta.keep).toEqual({ unknown: true });
    expect(profile.inferenceGatewayBaseUrl).toBe('http://127.0.0.1:4001');
    expect(servers(profile).map((s) => s.name)).not.toContain('My Server');
    const found = result.listing.find((line) => line.includes('Found in'));
    expect(found).toContain('Work gateway');
    expect(found).toContain('MCP servers (2): My Server, a.b');
    expect(result.listing.join('\n')).toContain('--import mcp,settings');
    expect(confirmCategory).not.toHaveBeenCalled();
  });

  describe('step 1: strict read', () => {
    it('aborts with nothing written and names the unreadable profile file', async () => {
      await seed(ONE_USER_META, { 'user-1': userProfile() });
      await writeFile(join(libDir, 'user-1.json'), '{ broken', 'utf-8');
      const before = await snapshotLibrary();

      const error = await connectDesktop(options(), seams()).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ConfigurationError);
      expect((error as Error).message).toContain(join(libDir, 'user-1.json'));
      expect(await snapshotLibrary()).toEqual(before);
      expect(existsSync(getDesktopStatePath())).toBe(false);
    });

    it('aborts when a listed profile file is missing, naming it', async () => {
      await seed({ appliedId: 'gone', entries: [{ id: 'gone', name: 'Gone' }] }, {});
      const error = await connectDesktop(options(), seams()).catch((e: unknown) => e);
      expect((error as Error).message).toContain(join(libDir, 'gone.json'));
      expect(existsSync(getDesktopStatePath())).toBe(false);
    });

    it('does not ask the models or the catalog before the read succeeds', async () => {
      await seed(ONE_USER_META, { 'user-1': userProfile() });
      await writeFile(join(libDir, 'user-1.json'), 'nope', 'utf-8');
      await connectDesktop(options(), seams()).catch(() => undefined);
      expect(fetchModels).not.toHaveBeenCalled();
      expect(fetchCatalog).not.toHaveBeenCalled();
    });
  });

  describe('step 3: the source', () => {
    const TWO_USERS = {
      meta: { appliedId: 'none', entries: [{ id: 'user-a', name: 'Alpha' }, { id: 'user-b', name: 'Beta' }] },
      profiles: {
        'user-a': userProfile({ managedMcpServers: JSON.stringify([{ name: 'from-alpha', url: 'https://a.example/mcp' }]) }),
        'user-b': userProfile({ managedMcpServers: JSON.stringify([{ name: 'from-beta', url: 'https://b.example/mcp' }]) }),
      },
    };

    it('takes the only candidate', async () => {
      await seed({ entries: [{ id: 'user-a', name: 'Alpha' }] }, { 'user-a': TWO_USERS.profiles['user-a'] });
      await connectDesktop(options({ import: 'all' }), seams());
      expect(servers((await codemieProfile()).profile).map((s) => s.name)).toContain('from-alpha');
    });

    it('takes the applied user profile among several', async () => {
      await seed({ ...TWO_USERS.meta, appliedId: 'user-b' }, TWO_USERS.profiles);
      await connectDesktop(options({ import: 'all' }), seams());
      const names = servers((await codemieProfile()).profile).map((s) => s.name);
      expect(names).toContain('from-beta');
      expect(names).not.toContain('from-alpha');
      expect(pickSource).not.toHaveBeenCalled();
    });

    it('asks which one with a terminal when none is applied', async () => {
      await seed(TWO_USERS.meta, TWO_USERS.profiles);
      pickSource.mockResolvedValue('Beta');
      await connectDesktop(options({ interactive: true, import: 'all' }), seams());
      expect(pickSource).toHaveBeenCalledWith(['Alpha', 'Beta']);
      expect(servers((await codemieProfile()).profile).map((s) => s.name)).toContain('from-beta');
    });

    it('"Import nothing" gives the same profile as --import none on the same library', async () => {
      await seed(TWO_USERS.meta, TWO_USERS.profiles);
      pickSource.mockResolvedValue(IMPORT_NOTHING);
      const asked = await connectDesktop(options({ interactive: true }), seams());
      expect(asked.status).toBe('applied');
      const { profile } = await codemieProfile();

      await logger.close();
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      await mkdir(root, { recursive: true });
      await seed(TWO_USERS.meta, TWO_USERS.profiles);
      const none = await connectDesktop(options({ interactive: true, import: 'none' }), seams());
      expect(none.status).toBe('applied');
      expect((await codemieProfile()).profile).toEqual(profile);
      expect(confirmCategory).not.toHaveBeenCalled();
    });

    it('no terminal, no --import, several profiles and none applied: connects, imports nothing, and prints the profiles and the option that imports', async () => {
      await seed(TWO_USERS.meta, TWO_USERS.profiles);

      const result = await connectDesktop(options(), seams());

      expect(result.status).toBe('applied');
      expect(servers((await codemieProfile()).profile).map((s) => s.name)).not.toContain('from-alpha');
      expect(pickSource).not.toHaveBeenCalled();
      const text = result.listing.join('\n');
      expect(text).toContain('Alpha');
      expect(text).toContain('Beta');
      expect(text).toContain('--from <profile> --import');
    });

    it('no terminal, categories given, several profiles and none applied: a source is needed, so it stops naming --from and --import none', async () => {
      await seed(TWO_USERS.meta, TWO_USERS.profiles);
      const before = await snapshotLibrary();

      const error = await connectDesktop(options({ import: ['mcp'] }), seams()).catch((e: unknown) => e);

      expect((error as Error).message).toContain('none of your own profiles is applied');
      expect((error as Error).message).toContain('--from');
      expect((error as Error).message).toContain('--import none');
      expect((error as Error).message).toContain('Alpha');
      expect((error as Error).message).toContain('Beta');
      expect(await snapshotLibrary()).toEqual(before);
      expect(existsSync(getDesktopStatePath())).toBe(false);
    });

    it('takes --from by raw name or by id without asking', async () => {
      await seed(TWO_USERS.meta, TWO_USERS.profiles);
      await connectDesktop(options({ from: 'Beta', import: 'all' }), seams());
      expect(servers((await codemieProfile()).profile).map((s) => s.name)).toContain('from-beta');
      await logger.close();
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      await mkdir(root, { recursive: true });
      await seed(TWO_USERS.meta, TWO_USERS.profiles);
      await connectDesktop(options({ from: 'user-a', import: 'all' }), seams());
      expect(servers((await codemieProfile()).profile).map((s) => s.name)).toContain('from-alpha');
      expect(pickSource).not.toHaveBeenCalled();
    });

    it('a reconnect with several user profiles and CodeMie\'s applied needs no question and no --from', async () => {
      await seed({ ...TWO_USERS.meta, appliedId: 'user-b' }, TWO_USERS.profiles);
      await connectDesktop(options({ import: 'all' }), seams());
      const { id } = await codemieProfile();
      expect((await readJson(metaPath)).appliedId).toBe(id);

      // refresh with nothing to choose: no throw, no prompt
      await expect(connectDesktop(options(), seams())).resolves.toMatchObject({ status: 'applied' });
      await expect(connectDesktop(options({ import: 'none' }), seams())).resolves.toMatchObject({ status: 'applied' });
      const interactive = await connectDesktop(options({ interactive: true }), seams());
      expect(interactive.status).toBe('applied');
      expect(pickSource).not.toHaveBeenCalled();
      expect(servers((await codemieProfile()).profile).map((s) => s.name)).toContain('from-beta');
    });

    it('--import none with several user profiles and none applied imports nothing and does not throw', async () => {
      await seed(TWO_USERS.meta, TWO_USERS.profiles);
      const result = await connectDesktop(options({ import: 'none' }), seams());
      expect(result.status).toBe('applied');
      expect(pickSource).not.toHaveBeenCalled();
    });

    it('--from naming a legacy profile or a name nobody has is an error with no change', async () => {
      await seed(
        { entries: [{ id: 'old', name: 'Earlier' }, { id: 'user-a', name: 'Alpha' }] },
        { old: LEGACY_PROFILE, 'user-a': TWO_USERS.profiles['user-a'] }
      );
      const before = await snapshotLibrary();
      const legacyError = await connectDesktop(options({ from: 'Earlier' }), seams()).catch((e: unknown) => e);
      expect(legacyError).toBeInstanceOf(ConfigurationError);
      expect((legacyError as Error).message).toContain('re-enter');
      const unknown = await connectDesktop(options({ from: 'Nope' }), seams()).catch((e: unknown) => e);
      expect(unknown).toBeInstanceOf(ConfigurationError);
      expect((unknown as Error).message).toContain('Alpha');
      expect(await snapshotLibrary()).toEqual(before);
      expect(existsSync(getDesktopStatePath())).toBe(false);
    });

    it('--from naming the CodeMie profile is an error with no change', async () => {
      await seed({ entries: [{ id: 'user-a', name: 'Alpha' }] }, { 'user-a': TWO_USERS.profiles['user-a'] });
      await connectDesktop(options(), seams());
      const before = await snapshotLibrary();
      const error = await connectDesktop(options({ from: 'CodeMie Proxy' }), seams()).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ConfigurationError);
      expect((error as Error).message).toContain("CodeMie's");
      expect(await snapshotLibrary()).toEqual(before);
    });

    it('never offers a legacy profile and tells the user to re-enter earlier values', async () => {
      await seed(
        { appliedId: 'old', entries: [{ id: 'old', name: 'not a CodeMie Proxy' }] },
        { old: LEGACY_PROFILE }
      );
      const before = await readFile(join(libDir, 'old.json'), 'utf-8');

      const result = await connectDesktop(options({ interactive: true }), seams());

      expect(pickSource).not.toHaveBeenCalled();
      expect(confirmCategory).not.toHaveBeenCalled();
      expect(result.warnings.join('\n')).toContain('re-enter');
      expect(result.warnings.join('\n')).toContain('not a CodeMie Proxy');
      expect(await readFile(join(libDir, 'old.json'), 'utf-8')).toBe(before);
      const state = await readDesktopState();
      expect(state?.legacyProfiles.map((l) => l.id)).toEqual(['old']);
      // the other-provider path: the CodeMie profile is applied, and the account-plugins note is printed
      const { profile } = await codemieProfile();
      expect(profile.userPluginMarketplacesEnabled).toBe(true);
      expect(profile.userPluginUploadsEnabled).toBe(true);
      expect(profile).not.toHaveProperty('allowUserMarketplaces');
      expect(profile).not.toHaveProperty('allowUserPlugins');
      expect(result.report.join('\n')).toContain('claude.ai account plugins do not carry over');
    });
  });

  describe('step 5: choosing', () => {
    it('with a terminal asks one question per category that has items, and imports only the accepted', async () => {
      await seed(ONE_USER_META, { 'user-1': userProfile() });
      confirmCategory.mockImplementation(async (category: Category) => category === 'mcp');

      const result = await connectDesktop(options({ interactive: true }), seams());

      expect(confirmCategory.mock.calls.map((call) => call[0])).toEqual(['mcp', 'settings']);
      expect(confirmCategory).toHaveBeenCalledWith('mcp', ['My Server', 'a.b']);
      const { profile } = await codemieProfile();
      expect(servers(profile).map((s) => s.name)).toEqual(expect.arrayContaining(['My Server', 'a.b']));
      expect(profile.someSetting).toBeUndefined();
      expect(result.report.join('\n')).toContain('My Server');
    });

    it('--import answers without asking, with or without a terminal', async () => {
      await seed(ONE_USER_META, { 'user-1': userProfile() });
      await connectDesktop(options({ interactive: true, import: ['settings'] }), seams());
      expect(confirmCategory).not.toHaveBeenCalled();
      const { profile } = await codemieProfile();
      expect(profile.someSetting).toBe('user-value');
      expect(servers(profile).map((s) => s.name)).not.toContain('My Server');
    });

    it('--import none imports nothing and does not ask', async () => {
      await seed(ONE_USER_META, { 'user-1': userProfile() });
      await connectDesktop(options({ interactive: true, import: 'none' }), seams());
      expect(confirmCategory).not.toHaveBeenCalled();
      const { profile } = await codemieProfile();
      expect(profile.someSetting).toBeUndefined();
    });

    it('a cancelled prompt returns cancelled and writes nothing', async () => {
      await seed(ONE_USER_META, { 'user-1': userProfile() });
      const before = await snapshotLibrary();
      confirmCategory.mockResolvedValue(null);

      const result = await connectDesktop(options({ interactive: true }), seams());

      expect(result.status).toBe('cancelled');
      expect(await snapshotLibrary()).toEqual(before);
      expect(existsSync(getDesktopStatePath())).toBe(false);
    });

    it('a cancelled source prompt returns cancelled and writes nothing', async () => {
      await seed(
        { entries: [{ id: 'user-a', name: 'Alpha' }, { id: 'user-b', name: 'Beta' }] },
        { 'user-a': userProfile(), 'user-b': userProfile() }
      );
      const before = await snapshotLibrary();
      pickSource.mockResolvedValue(null);
      const result = await connectDesktop(options({ interactive: true }), seams());
      expect(result.status).toBe('cancelled');
      expect(await snapshotLibrary()).toEqual(before);
    });
  });

  describe('steps 4 and 6: statements, warnings and apply', () => {
    it('prints the projects statement without counts', async () => {
      await seed(ONE_USER_META, { 'user-1': userProfile() });
      const result = await connectDesktop(options(), seams());
      const line = result.listing.find((l) => l.includes('Projects')) ?? '';
      expect(line).toContain('earlier gateway profile stay available');
      expect(line).toContain('Claude login do not appear');
      expect(line).not.toMatch(/\d/);
    });

    /** Runs connect and records, per warn-level line naming `needle`, whether the CodeMie profile existed at that moment. */
    async function connectWatching(opts: Partial<DesktopConnectOptions>, needle: string): Promise<{ result: Awaited<ReturnType<typeof connectDesktop>>; seen: boolean[]; lines: string[] }> {
      const seen: boolean[] = [];
      const lines: string[] = [];
      const result = await connectDesktop(options(opts), {
        ...seams(),
        print: (line, level) => {
          printed.push(line);
          if (level === 'warn' && line.includes(needle)) {
            lines.push(line);
            seen.push(existsSync(getDesktopStatePath()));
          }
        },
      });
      return { result, seen, lines };
    }

    const MARKETPLACES = [{ source: 'github', repo: 'acme/plugins', ref: 'main' }];

    it('warns about the marketplaces it will not carry before anything is written, and then applies', async () => {
      await seed(ONE_USER_META, { 'user-1': userProfile({ allowedPluginMarketplaces: MARKETPLACES }) });
      const { result, seen, lines } = await connectWatching({ import: ['mcp'] }, 'acme/plugins');

      expect(seen).toEqual([false]);
      expect(result.warnings.join('\n')).toContain('acme/plugins');
      expect(lines[0]).toContain('uninstalls');
      expect(lines[0]).toContain('next sync');
      expect(lines[0]).toContain('not reinstalled');
      expect(lines[0]).not.toContain('auto_install');
      expect(result.status).toBe('applied');
    });

    it('--import none warns about the marketplaces of the source before anything is written', async () => {
      await seed(ONE_USER_META, { 'user-1': userProfile({ allowedPluginMarketplaces: MARKETPLACES }) });
      const { result, seen } = await connectWatching({ import: 'none' }, 'acme/plugins');
      expect(seen).toEqual([false]);
      expect(result.status).toBe('applied');
    });

    it('several user profiles, none remembered, a legacy profile applied: warns about its marketplaces first', async () => {
      await seed(
        { appliedId: 'old', entries: [{ id: 'old', name: 'Earlier' }, { id: 'user-a', name: 'Alpha' }, { id: 'user-b', name: 'Beta' }] },
        { old: { ...LEGACY_PROFILE, allowedPluginMarketplaces: MARKETPLACES }, 'user-a': userProfile(), 'user-b': userProfile() }
      );
      const { result, seen } = await connectWatching({ import: 'none' }, 'acme/plugins');
      expect(seen).toEqual([false]);
      expect(result.status).toBe('applied');
    });

    it('a reconnect whose applied profile is CodeMie\'s own, with no source to remember, stays silent about plugins', async () => {
      // Two user profiles and nothing applied: the first connect imports nothing, so no source is recorded and the
      // reconnect (CodeMie's profile applied) has none to pick - the no-source branch.
      await seed(
        { entries: [{ id: 'user-a', name: 'Alpha' }, { id: 'user-b', name: 'Beta' }] },
        { 'user-a': userProfile({ allowedPluginMarketplaces: MARKETPLACES }), 'user-b': userProfile({ allowedPluginMarketplaces: MARKETPLACES }) }
      );
      await connectDesktop(options({ from: 'user-b', import: 'none' }), seams());
      printed.length = 0;
      pickSource.mockClear();

      const result = await connectDesktop(options({ import: 'none' }), seams());

      expect(pickSource).not.toHaveBeenCalled();
      expect(result.listing.join('\n')).not.toContain('Found in');
      expect(result.warnings).toEqual([]);
    });

    it('also names the plugin sources of the applied profile when another profile is the source', async () => {
      await seed(
        { appliedId: 'user-a', entries: [{ id: 'user-a', name: 'Alpha' }, { id: 'user-b', name: 'Beta' }] },
        {
          'user-a': userProfile({ allowedPluginMarketplaces: [{ source: 'github', repo: 'alpha/plugins' }] }),
          'user-b': userProfile({ allowedPluginMarketplaces: MARKETPLACES }),
        }
      );

      const { lines } = await connectWatching({ from: 'user-b', import: ['plugins'] }, 'alpha/plugins');

      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('alpha/plugins');
      expect(lines[0]).not.toContain('acme/plugins');
    });

    it('an unrecognised plugin setting is named in exactly one warning, also when plugins are accepted', async () => {
      await seed(ONE_USER_META, { 'user-1': userProfile({ enabledPluginsMap: { a: true } }) });
      const { lines } = await connectWatching({ import: ['plugins'] }, 'enabledPluginsMap');
      expect(lines).toHaveLength(1);
    });

    it('no terminal and no --import: the loss warning is printed and the profile is applied', async () => {
      await seed(ONE_USER_META, { 'user-1': userProfile({ allowedPluginMarketplaces: [{ source: 'github', repo: 'acme/plugins', ref: 'main' }] }) });
      const result = await connectDesktop(options(), seams());
      expect(result.status).toBe('applied');
      expect(result.warnings.join('\n')).toContain('acme/plugins');
    });

    it('copies a flat source marketplace list verbatim, every field, when plugins are accepted', async () => {
      const entries = [
        { source: 'github', repo: 'acme/plugins', ref: 'main', credentialKind: 'pat', installationPreference: 'auto_install' },
        { source: 'github', repo: 'acme/more', manifestSha256: 'abc' },
      ];
      await seed(ONE_USER_META, { 'user-1': userProfile({ allowedPluginMarketplaces: entries, userPluginUploadsEnabled: false }) });
      await connectDesktop(options({ import: ['plugins'] }), seams());
      const { profile } = await codemieProfile();
      expect(profile.allowedPluginMarketplaces).toEqual(entries);
      expect(profile.userPluginUploadsEnabled).toBe(false);
      expect(profile).not.toHaveProperty('pluginMarketplaces');
    });

    it('writes a v2 source plugins.marketplaces into an existing flat CodeMie profile under allowedPluginMarketplaces', async () => {
      const entries = [{ source: 'github', repo: 'acme/v2', ref: 'dev' }];
      await seed({ entries: [{ id: 'cm', name: 'CodeMie Proxy' }, { id: 'user-v2', name: 'V2' }], appliedId: 'user-v2' }, {
        cm: {
          inferenceProvider: 'gateway',
          inferenceGatewayBaseUrl: 'http://127.0.0.1:4001',
          inferenceGatewayApiKey: `${GATEWAY_KEY}.claude-desktop`,
        },
        'user-v2': {
          $schemaVersion: 2,
          inference: { provider: 'gateway', baseUrl: 'https://gateway.example.com', credential: { kind: 'static', apiKey: 'user-secret-key' } },
          plugins: { marketplaces: entries },
        },
      });
      await connectDesktop(options({ import: ['plugins'] }), seams());
      const { profile } = await codemieProfile();
      expect(profile.allowedPluginMarketplaces).toEqual(entries);
      expect(profile).not.toHaveProperty('pluginMarketplaces');
    });

    it('a failed model check changes nothing', async () => {
      await seed(ONE_USER_META, { 'user-1': userProfile() });
      const before = await snapshotLibrary();
      fetchModels.mockRejectedValue(new ConfigurationError('Local proxy model discovery failed'));
      await expect(connectDesktop(options(), seams())).rejects.toThrow('model discovery failed');
      expect(await snapshotLibrary()).toEqual(before);
      expect(existsSync(getDesktopStatePath())).toBe(false);
    });

    it('a project with no Claude models changes nothing', async () => {
      await seed(ONE_USER_META, { 'user-1': userProfile() });
      const before = await snapshotLibrary();
      fetchModels.mockResolvedValue([]);
      await expect(connectDesktop(options(), seams())).rejects.toThrow(ConfigurationError);
      expect(await snapshotLibrary()).toEqual(before);
    });

    it('a failed org-catalog fetch keeps what an earlier connect wrote and revokes nothing', async () => {
      await seed(ONE_USER_META, { 'user-1': userProfile() });
      fetchCatalog.mockResolvedValue([{ name: 'heroes', transport: 'http', url: 'https://h.example/mcp', oauth: true }]);
      await connectDesktop(options(), seams());
      expect(servers((await codemieProfile()).profile).map((s) => s.name)).toContain('heroes');

      fetchCatalog.mockResolvedValue(null);
      await connectDesktop(options(), seams());
      expect(servers((await codemieProfile()).profile).map((s) => s.name)).toContain('heroes');
    });

    it.each([
      ['bad JSON text', '{not json'],
      ['a JSON object', JSON.stringify({ name: 'x' })],
    ])('a failed org fetch with an unreadable stored managed list (%s) seeds no bundled defaults', async (_label, stored) => {
      await seed(
        { appliedId: 'cm', entries: [{ id: 'cm', name: 'CodeMie Proxy' }] },
        {
          cm: {
            inferenceProvider: 'gateway',
            inferenceGatewayBaseUrl: 'http://127.0.0.1:4001',
            inferenceGatewayApiKey: `${GATEWAY_KEY}.claude-desktop`,
            managedMcpServers: stored,
          },
        }
      );
      fetchCatalog.mockResolvedValue(null);

      await connectDesktop(options({ import: 'none' }), seams());

      expect(servers((await codemieProfile()).profile)).toEqual([]);
    });

    it('a failed org fetch with a stored managed list that is a number seeds no bundled defaults', async () => {
      await seed(
        { appliedId: 'cm', entries: [{ id: 'cm', name: 'CodeMie Proxy' }] },
        {
          cm: {
            inferenceProvider: 'gateway',
            inferenceGatewayBaseUrl: 'http://127.0.0.1:4001',
            inferenceGatewayApiKey: `${GATEWAY_KEY}.claude-desktop`,
            managedMcpServers: 42,
          },
        }
      );
      fetchCatalog.mockResolvedValue(null);

      await connectDesktop(options({ import: 'none' }), seams());

      expect(servers((await codemieProfile()).profile)).toEqual([]);
    });

    it('a successful org-catalog fetch that drops a server revokes it', async () => {
      await seed(ONE_USER_META, { 'user-1': userProfile() });
      fetchCatalog.mockResolvedValue([{ name: 'heroes', transport: 'http', url: 'https://h.example/mcp', oauth: true }]);
      await connectDesktop(options(), seams());
      fetchCatalog.mockResolvedValue([]);
      await connectDesktop(options(), seams());
      expect(servers((await codemieProfile()).profile).map((s) => s.name)).not.toContain('heroes');
    });

    it('keeps an imported server named like one CodeMie managed before: it differs from what CodeMie wrote, so it is the user\'s', async () => {
      await seed(ONE_USER_META, { 'user-1': userProfile({ managedMcpServers: JSON.stringify([{ name: 'Heroes', url: 'https://mine.example/h' }]) }) });
      // the org published "heroes" on an earlier connect: the marker holds the name and a fingerprint of what CodeMie wrote
      fetchCatalog.mockResolvedValue([{ name: 'heroes', transport: 'http', url: 'https://h.example/mcp', oauth: true }]);
      await connectDesktop(options(), seams());
      // the org no longer publishes it: CodeMie's own "heroes" goes, the user's "Heroes" does not match its fingerprint and stays
      fetchCatalog.mockResolvedValue([]);
      const result = await connectDesktop(options({ import: ['mcp'] }), seams());

      const names = servers((await codemieProfile()).profile).map((s) => s.name);
      expect(names).toContain('Heroes');
      expect(names).not.toContain('heroes');
      expect(result.report.join('\n')).not.toContain('Not imported: Heroes');
      expect((await readDesktopState())?.imported.mcp).toContain('Heroes');
    });

    it('names an imported server that is not in the written list, and keeps it out of imported', async () => {
      await seed(ONE_USER_META, { 'user-1': userProfile({ managedMcpServers: JSON.stringify([{ name: 'Heroes', url: 'https://mine.example/h' }]) }) });
      // an org entry of the same name, in the same run: the first compose already names the collision and skips it
      fetchCatalog.mockResolvedValue([{ name: 'heroes', transport: 'http', url: 'https://h.example/mcp', oauth: true }]);
      const result = await connectDesktop(options({ import: ['mcp'] }), seams());

      expect(servers((await codemieProfile()).profile).map((s) => s.name)).not.toContain('Heroes');
      expect(result.report.join('\n')).toContain('Heroes');
      expect((await readDesktopState())?.imported.mcp).not.toContain('Heroes');
    });

    it('keeps the union of imports across reconnects when a later one imports nothing', async () => {
      await seed(ONE_USER_META, { 'user-1': userProfile() });
      await connectDesktop(options({ import: ['mcp'] }), seams());
      await connectDesktop(options({ import: ['settings'] }), seams());
      await connectDesktop(options({ import: 'none' }), seams());
      const state = await readDesktopState();
      expect(state?.imported.mcp).toEqual(['My Server', 'a.b']);
      expect(state?.imported.settings).toEqual(['someSetting']);
      expect(state?.sourceProfile?.id).toBe('user-1');
    });

    it('reuses the CodeMie profile on every connect', async () => {
      await seed(ONE_USER_META, { 'user-1': userProfile() });
      await connectDesktop(options(), seams());
      const first = await codemieProfile();
      await connectDesktop(options({ import: 'all' }), seams());
      const second = await codemieProfile();
      expect(second.id).toBe(first.id);
      const meta = await readJson(metaPath);
      expect((meta.entries as { name: string }[]).filter((e) => e.name === 'CodeMie Proxy')).toHaveLength(1);
      expect(servers(second.profile).map((s) => s.name)).toContain('My Server');
    });

    it('writes the connection as CodeMie\'s whatever the source holds', async () => {
      await seed(ONE_USER_META, { 'user-1': userProfile() });
      await connectDesktop(options({ import: 'all' }), seams());
      const { profile } = await codemieProfile();
      expect(profile.inferenceProvider).toBe('gateway');
      expect(profile.inferenceGatewayBaseUrl).toBe('http://127.0.0.1:4001');
      expect(profile.inferenceGatewayApiKey).toBe(`${GATEWAY_KEY}.claude-desktop`);
      expect(profile.modelDiscoveryEnabled).toBe(true);
      expect(profile.inferenceGatewayApiKey).not.toBe('user-secret-key');
    });

    it('records the state: the profile, what was imported, and where from', async () => {
      await seed(ONE_USER_META, { 'user-1': userProfile() });
      await connectDesktop(options({ import: ['mcp'] }), seams());
      const state = await readDesktopState();
      const { id } = await codemieProfile();
      expect(state).toMatchObject({
        codemieProfileId: id,
        applied: true,
        previousAppliedId: 'user-1',
        sourceProfile: { kind: 'profile', id: 'user-1', name: 'Work gateway' },
        imported: { mcp: ['My Server', 'a.b'] },
      });
    });

    it('the host list follows the source: kept plus the gateway host, never * when the user had a list', async () => {
      await seed(ONE_USER_META, { 'user-1': userProfile() });
      const result = await connectDesktop(options({ import: 'all' }), seams());
      const { profile } = await codemieProfile();
      expect(JSON.parse(profile.coworkEgressAllowedHosts as string)).toEqual(['github.com', '127.0.0.1']);
      expect(result.report.join('\n')).toMatch(/hosts.*127\.0\.0\.1/i);
    });

    it('every category declined leaves the gateway host as the only allowed host', async () => {
      await seed(ONE_USER_META, { 'user-1': userProfile() });
      await connectDesktop(options({ import: 'none' }), seams());
      expect(JSON.parse((await codemieProfile()).profile.coworkEgressAllowedHosts as string)).toEqual(['127.0.0.1']);
    });

    it('a source with no host limit, or no source, keeps the no-limit list', async () => {
      await seed(ONE_USER_META, { 'user-1': userProfile({ coworkEgressAllowedHosts: undefined }) });
      await connectDesktop(options({ import: 'all' }), seams());
      expect(JSON.parse((await codemieProfile()).profile.coworkEgressAllowedHosts as string)).toEqual(['*']);
    });
  });

  describe('step 7: the report', () => {
    it('names the applied profile, what was imported from where, skips, collisions, added hosts and the restart', async () => {
      await seed(ONE_USER_META, {
        'user-1': userProfile({
          managedMcpServers: JSON.stringify([...USER_SERVERS, { name: 'Heroes', url: 'https://mine.example/h' }]),
          sealedThing: '__sealed__:v1:AAAA',
        }),
      });
      fetchCatalog.mockResolvedValue([{ name: 'heroes', transport: 'http', url: 'https://h.example/mcp', oauth: true }]);

      const result = await connectDesktop(options({ import: 'all' }), seams());
      const text = result.report.join('\n');

      expect(text).toContain('CodeMie Proxy');
      expect(text).toContain('Work gateway');
      expect(text).toContain('My Server');
      expect(text).toContain('sealedThing');
      expect(text).toContain('Heroes');
      expect(text).toContain('organisation');
      expect(text).toContain('127.0.0.1');
      expect(text).toContain('Restart Claude Desktop');
      expect(text.toLowerCase()).not.toContain('connector');
    });

    it('shows every profile-derived name through displayName', async () => {
      await seed({ appliedId: 'user-1', entries: [{ id: 'user-1', name: 'Evil\u001b[2J gateway' }] }, {
        'user-1': userProfile({ managedMcpServers: JSON.stringify([{ name: 'bad\u001b[31m name', url: 'https://x.example/mcp' }]) }),
      });
      const result = await connectDesktop(options({ import: 'all' }), seams());
      const everything = [...result.listing, ...result.report, ...result.warnings, ...printed].join('\n');
      // eslint-disable-next-line no-control-regex
      expect(everything).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f]/);
      expect(everything).toContain('bad[31m name');
    });

    it('says what an unset import means when there is no user profile: the account-plugins note, nothing about connectors', async () => {
      await seed({}, {});
      const result = await connectDesktop(options(), seams());
      const text = result.report.join('\n');
      expect(text).toContain('claude.ai account plugins do not carry over');
      expect(text.toLowerCase()).not.toContain('connector');
      const { profile } = await codemieProfile();
      expect(profile.userPluginMarketplacesEnabled).toBe(true);
      expect(profile.userPluginUploadsEnabled).toBe(true);
    });
  });

  it('says so when the recorded CodeMie profile was edited into a user gateway, leaving it unchanged', async () => {
    await seed({ appliedId: 'cm', entries: [{ id: 'cm', name: 'CodeMie Proxy' }] }, {
      cm: { inferenceProvider: 'gateway', inferenceGatewayBaseUrl: 'http://127.0.0.1:4001', inferenceGatewayApiKey: `${GATEWAY_KEY}.claude-desktop` },
    });
    await connectDesktop(options(), seams());
    // the user now edits the recorded profile into their own gateway
    await writeFile(join(libDir, 'cm.json'), JSON.stringify(userProfile()), 'utf-8');
    const before = await readFile(join(libDir, 'cm.json'), 'utf-8');

    const result = await connectDesktop(options(), seams());

    expect(result.warnings.join('\n')).toContain('no longer CodeMie');
    expect(await readFile(join(libDir, 'cm.json'), 'utf-8')).toBe(before);
  });

  describe('managed-MCP marker journal', () => {
    const CODEMIE_MARKED = {
      inferenceProvider: 'gateway',
      inferenceGatewayBaseUrl: 'http://127.0.0.1:4001',
      inferenceGatewayApiKey: `${GATEWAY_KEY}.claude-desktop`,
      managedMcpServers: '[]',
    };
    const markerPath = (): string => join(root, '.codemie', 'proxy', 'desktop-managed-mcp-state.json');
    const heroes = { name: 'heroes', transport: 'http', url: 'https://h.example/mcp', oauth: true };
    const extra = { name: 'extra-org', transport: 'http', url: 'https://x.example/mcp', oauth: true };
    type MarkerRecord = { managedNames: string[]; fingerprints: Record<string, string>; pendingFingerprints?: Record<string, string> };
    const records = (text: string): Record<string, MarkerRecord> => (JSON.parse(text) as { configs: Record<string, MarkerRecord> }).configs;

    const OLD_SERVER = { name: 'oldserver', url: 'https://mine.example.com/mcp', transport: 'http', oauth: false };

    it('adopts an untied marker state when the existing profile is CodeMie-written', async () => {
      await seed(
        { appliedId: 'b', entries: [{ id: 'b', name: 'CodeMie Proxy' }] },
        { b: { ...CODEMIE_MARKED, managedMcpServers: JSON.stringify([OLD_SERVER]) } }
      );
      await mkdir(join(root, '.codemie', 'proxy'), { recursive: true });
      await writeFile(markerPath(), JSON.stringify({ managedNames: ['oldserver'] }), 'utf-8');

      await connectDesktop(options({ import: 'none' }), seams());

      expect(servers((await codemieProfile()).profile).map((s) => s.name)).not.toContain('oldserver');
    });

    it('ignores an untied marker state when the existing profile is not CodeMie-written', async () => {
      await seed(
        { appliedId: 'b', entries: [{ id: 'b', name: 'CodeMie Proxy' }] },
        { b: { someUserPreference: 'x', managedMcpServers: JSON.stringify([OLD_SERVER]) } }
      );
      await mkdir(join(root, '.codemie', 'proxy'), { recursive: true });
      await writeFile(markerPath(), JSON.stringify({ managedNames: ['oldserver'] }), 'utf-8');

      await connectDesktop(options({ import: 'none' }), seams());

      expect(servers((await codemieProfile()).profile)).toContainEqual(OLD_SERVER);
    });

    it('a source that changed during prepare leaves the marker file untouched', async () => {
      await seed(ONE_USER_META, { 'user-1': userProfile() });
      await mkdir(join(root, '.codemie', 'proxy'), { recursive: true });
      await writeFile(markerPath(), JSON.stringify({ configs: { other: { managedNames: ['x'], fingerprints: {} } }, managedNames: ['x'] }), 'utf-8');
      const before = await readFile(markerPath(), 'utf-8');
      fetchCatalog.mockImplementation(async () => {
        await writeFile(join(libDir, 'user-1.json'), JSON.stringify(userProfile({ someSetting: 'changed' })), 'utf-8');
        return [heroes];
      });

      await expect(connectDesktop(options({ import: 'all' }), seams())).rejects.toThrow('changed while CodeMie was preparing');

      expect(await readFile(markerPath(), 'utf-8')).toBe(before);
    });

    it('a failed _meta.json write restores the marker to its prior record', async () => {
      await seed(ONE_USER_META, { 'user-1': userProfile() });
      fetchCatalog.mockResolvedValue([heroes]);
      await connectDesktop(options(), seams());
      const { id } = await codemieProfile();
      const prior = records(await readFile(markerPath(), 'utf-8'))[id];
      fetchCatalog.mockResolvedValue([heroes, extra]);
      writes.failOn = '_meta.json';

      const attempt = connectDesktop(options({ import: 'none' }), seams());

      await expect(attempt).rejects.toThrow('Already written');
      expect(records(await readFile(markerPath(), 'utf-8'))[id]).toEqual(prior);
    });

    it('beforeWrite records the union, afterWrite the exact set', async () => {
      await seed(ONE_USER_META, { 'user-1': userProfile() });
      fetchCatalog.mockResolvedValue([heroes, extra]);
      await connectDesktop(options(), seams());
      const { id } = await codemieProfile();
      fetchCatalog.mockResolvedValue([heroes]);
      let beforeWrite: MarkerRecord | undefined;
      writes.onWrite = (path) => {
        if (beforeWrite === undefined && path.endsWith(`${id}.json`)) beforeWrite = records(readFileSync(markerPath(), 'utf-8'))[id];
      };

      await connectDesktop(options({ import: 'none' }), seams());

      expect(beforeWrite?.managedNames).toEqual(expect.arrayContaining(['heroes', 'extra-org']));
      expect(beforeWrite?.pendingFingerprints).toBeDefined();
      const after = records(await readFile(markerPath(), 'utf-8'))[id];
      expect(after.managedNames).toContain('heroes');
      expect(after.managedNames).not.toContain('extra-org');
    });

    it('history is read for the profile the apply writes', async () => {
      await seed(
        { appliedId: 'cm-b', entries: [{ id: 'cm-a', name: 'CodeMie Proxy' }, { id: 'cm-b', name: 'CodeMie Proxy' }] },
        { 'cm-a': CODEMIE_MARKED, 'cm-b': CODEMIE_MARKED }
      );
      await mkdir(join(root, '.codemie', 'proxy'), { recursive: true });
      await writeFile(markerPath(), JSON.stringify({ configs: { 'cm-b': { managedNames: ['old-org'], fingerprints: {} } } }), 'utf-8');
      let beforeWrite: MarkerRecord | undefined;
      writes.onWrite = (path) => {
        if (beforeWrite === undefined && path.endsWith('.json')) beforeWrite = records(readFileSync(markerPath(), 'utf-8'))['cm-b'];
      };

      const result = await connectDesktop(options({ import: 'none' }), seams());

      expect(result.profileId).toBe('cm-b');
      expect(beforeWrite?.managedNames).toContain('old-org');
    });

    it('a record with a null codemieProfileId does not union its imported names into a profile found by name', async () => {
      await seed(
        { appliedId: 'user-1', entries: [{ id: 'user-1', name: 'Work gateway' }, { id: 'cm', name: 'CodeMie Proxy' }] },
        { 'user-1': userProfile({ managedMcpServers: JSON.stringify([{ name: 'new', url: 'https://new.example/mcp' }]) }), cm: CODEMIE_MARKED }
      );
      await mkdir(join(root, '.codemie', 'proxy'), { recursive: true });
      await writeFile(getDesktopStatePath(), JSON.stringify({
        version: 1, baseDir, codemieProfileId: null, applied: false, previousAppliedId: null, sourceProfile: null,
        imported: { mcp: ['old'], marketplaces: [], settings: [] }, legacyProfiles: [],
      }), 'utf-8');

      await connectDesktop(options({ import: ['mcp'] }), seams());

      expect((await readDesktopState())?.imported.mcp).toEqual(['new']);
    });
  });

  describe('merged with the upstream writer: one marker, one lock, one finder', () => {
    const CODEMIE_MARKED = {
      inferenceProvider: 'gateway',
      inferenceGatewayBaseUrl: 'http://127.0.0.1:4001',
      inferenceGatewayApiKey: `${GATEWAY_KEY}.claude-desktop`,
      managedMcpServers: '[]',
    };

    it('writes the managed-MCP record upstream\'s way: per config, with sha256 fingerprints', async () => {
      await seed(ONE_USER_META, { 'user-1': userProfile() });
      fetchCatalog.mockResolvedValue([{ name: 'heroes', transport: 'http', url: 'https://h.example/mcp', oauth: true }]);

      await connectDesktop(options(), seams());

      const { id } = await codemieProfile();
      const marker = await readJson(join(root, '.codemie', 'proxy', 'desktop-managed-mcp-state.json'));
      const record = (marker.configs as Record<string, { managedNames: string[]; fingerprints: Record<string, string> }>)[id];
      expect(record.managedNames).toContain('heroes');
      expect(record.fingerprints.heroes).toMatch(/^[0-9a-f]{64}$/);
      expect(existsSync(join(root, '.codemie', 'proxy', 'desktop-managed-mcp-state.json.tmp'))).toBe(false);
    });

    it('takes the one Desktop-config lock next to that marker, and releases it', async () => {
      await seed(ONE_USER_META, { 'user-1': userProfile() });
      const lockFile = join(root, '.codemie', 'proxy', 'desktop-managed-mcp-state.json.lock');
      let heldDuringFetch: boolean | undefined;
      fetchModels.mockImplementation(async () => { heldDuringFetch = existsSync(lockFile); return []; });
      fetchModels.mockResolvedValueOnce(null);
      fetchCatalog.mockImplementation(async () => { heldDuringFetch = existsSync(lockFile); return null; });

      await connectDesktop(options(), seams());

      expect(heldDuringFetch).toBe(false);           // the network is never fetched under the lock
      expect(existsSync(lockFile)).toBe(false);      // and nothing is left behind
      expect(existsSync(join(root, '.codemie', 'proxy', 'desktop-profile.lock'))).toBe(false); // no second lock
    });

    it('finds CodeMie\'s entry through upstream\'s finder: the one named "CodeMie Proxy" is reused, not duplicated', async () => {
      await seed(
        { appliedId: 'user-1', entries: [{ id: 'user-1', name: 'Work gateway' }, { id: 'cm', name: 'CodeMie Proxy' }] },
        { 'user-1': userProfile(), cm: CODEMIE_MARKED }
      );

      const result = await connectDesktop(options(), seams());

      expect(result.profileId).toBe('cm');
      expect(((await readJson(metaPath)).entries as unknown[])).toHaveLength(2);
    });

    it('reports the name of the profile it switched Desktop away from', async () => {
      await seed(ONE_USER_META, { 'user-1': userProfile() });

      const result = await connectDesktop(options(), seams());

      expect(result.switchedFrom).toBe('Work gateway');
      expect(result.configPath).toBe(join(libDir, `${result.profileId}.json`));
    });

    it('reports no switch when the CodeMie profile was already the applied one', async () => {
      await seed(
        { appliedId: 'cm', entries: [{ id: 'cm', name: 'CodeMie Proxy' }] },
        { cm: CODEMIE_MARKED }
      );

      const result = await connectDesktop(options(), seams());

      expect(result.switchedFrom).toBeUndefined();
    });

    it('writes to the entry the orchestrator inspected earlier (the pin)', async () => {
      await seed(
        { appliedId: 'user-1', entries: [{ id: 'user-1', name: 'Work gateway' }, { id: 'cm', name: 'CodeMie Proxy' }] },
        { 'user-1': userProfile(), cm: CODEMIE_MARKED }
      );

      const result = await connectDesktop(options({ targetConfigPath: join(libDir, 'cm.json') }), seams());

      expect(result.profileId).toBe('cm');
    });

    it('stops with nothing written when the CodeMie entry changed since the orchestrator inspected it', async () => {
      await seed(
        { appliedId: 'user-1', entries: [{ id: 'user-1', name: 'Work gateway' }, { id: 'cm', name: 'CodeMie Proxy' }] },
        { 'user-1': userProfile(), cm: CODEMIE_MARKED }
      );
      const before = await snapshotLibrary();

      const attempt = connectDesktop(options({ targetConfigPath: join(libDir, 'older-entry.json') }), seams());

      await expect(attempt).rejects.toThrow(ConfigurationError);
      await expect(attempt).rejects.toThrow('configuration changed while connecting');
      expect(await snapshotLibrary()).toEqual(before);
    });

    it('still finds a CodeMie profile that holds an imported host list, by the record\'s id and by its name', async () => {
      await seed(ONE_USER_META, { 'user-1': userProfile() });
      // first connect imports the user's settings, so the CodeMie profile holds the user's host list (not `["*"]`)
      await connectDesktop(options({ import: 'all' }), seams());
      const first = await codemieProfile();
      const hosts = JSON.parse(first.profile.coworkEgressAllowedHosts as string) as string[];
      expect(hosts).toContain('github.com');
      expect(hosts).not.toContain('*');

      // by the record's id: a reconnect reuses that profile and makes no second one
      const second = await connectDesktop(options({ import: 'none' }), seams());
      expect(second.profileId).toBe(first.id);
      expect(((await readJson(metaPath)).entries as unknown[])).toHaveLength(2);

      // by its name, once the record is gone: still the same profile
      await rm(getDesktopStatePath(), { force: true });
      const third = await connectDesktop(options({ import: 'none' }), seams());
      expect(third.profileId).toBe(first.id);
      expect(((await readJson(metaPath)).entries as unknown[])).toHaveLength(2);
    });
  });
});
