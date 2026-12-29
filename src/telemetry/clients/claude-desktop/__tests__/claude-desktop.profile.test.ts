/**
 * The Claude Desktop profile module: the only key table for both profile layouts, its library reader, the
 * classifier of whose profile is whose, and the emitter. Real temp directories, the real v2 fixtures.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigurationError } from '@/utils/errors.js';
import { BEDROCK } from '@/agents/plugins/claude/cloud-provider-conflict/provider.js';
import {
  DESKTOP_BEDROCK_KEY_PREFIX,
  FLAT_KEYS,
  UNCONFIRMED_KEYS,
  classify,
  hasCodeMieShape,
  normalizeProfile,
  profilePath,
  withGatewayKey,
  writeProfile,
  type NormalizedProfile,
} from '../claude-desktop.profile.js';
import { readAppliedProfile, readLibrary } from '../claude-desktop.library.js';

function fixture(name: string): Record<string, unknown> {
  return JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf-8')) as Record<string, unknown>;
}

const LOCAL_KEY = 'codemie-proxy';

const flatGateway = (fields: Record<string, unknown> = {}): Record<string, unknown> => ({
  inferenceProvider: 'gateway',
  inferenceGatewayBaseUrl: 'http://127.0.0.1:4001',
  inferenceGatewayApiKey: 'codemie-proxy.claude-desktop',
  inferenceCredentialKind: 'static',
  ...fields,
});

const v2Gateway = (fields: Record<string, unknown> = {}): Record<string, unknown> => ({
  $schemaVersion: 2,
  inference: { provider: 'gateway', baseUrl: 'http://127.0.0.1:4001', credential: { kind: 'static', apiKey: 'codemie-proxy.claude-desktop' } },
  ...fields,
});

describe('normalizeProfile', () => {
  it('reads a flat profile and the v2 sample into the same shape', () => {
    const sample = fixture('desktop-profile-v2-sample.json');
    const servers = ((sample.mcp as Record<string, unknown>).managedServers as unknown[]);
    const flat = flatGateway({
      inferenceGatewayBaseUrl: 'http://127.0.0.1:50272',
      modelDiscoveryEnabled: true,
      coworkEgressAllowedHosts: JSON.stringify(['*']),
      managedMcpServers: JSON.stringify(servers),
    });

    const fromFlat = normalizeProfile(flat);
    const fromV2 = normalizeProfile(sample);

    expect(fromV2.layout).toBe('v2');
    expect(fromFlat.layout).toBe('flat');
    const layoutFree = (shape: NormalizedProfile): unknown => ({ ...shape, layout: null, listForm: null, skippedOwned: null });
    expect(layoutFree(fromV2)).toEqual(layoutFree(fromFlat));
    expect(fromV2.provider).toBe('gateway');
    expect(fromV2.gatewayUrl).toBe('http://127.0.0.1:50272');
    expect(fromV2.mcpServers.map((server) => server.name)).toEqual(['Notion', 'expertise_search']);
    expect(fromV2.hosts).toEqual(['*']);
    expect(fromV2.skippedOwned).toEqual([]);
  });

  it('reads the full v2 fixture: marketplaces, workspace settings as ordinary settings, nothing lost', () => {
    const shape = normalizeProfile(fixture('desktop-profile-v2-full-fixture.json'));

    expect(shape.marketplaces).toEqual([
      { source: 'github', repo: 'anthropics/claude-plugins-official' },
      { source: 'github', repo: 'anthropics/claude-for-legal' },
    ]);
    expect(shape.hosts).toEqual(['*.corp.example.com']);
    expect(shape.mcpServers).toHaveLength(2);
    expect(shape.other.map((entry) => entry.path).sort()).toEqual([
      'workspace.allowedFolders',
      'workspace.builtinToolPolicy',
      'workspace.disabledBuiltinTools',
      'workspace.egressProxyUrl',
      'workspace.organizationInstructions',
    ]);
    expect(shape.other.find((entry) => entry.path === 'workspace.organizationInstructions')?.value).toBe('Always answer in british english');
    expect(shape.skippedOwned).toEqual([]);
    expect(shape.unrecognisedPlugin).toEqual([]);
    expect(shape.switches).toEqual({});
  });

  it.each([
    ['flat, as a JSON string', flatGateway({ managedMcpServers: '[{"name":"a","url":"https://a"}]', coworkEgressAllowedHosts: '["a.com"]' }), 'string'],
    ['flat, as an array', flatGateway({ managedMcpServers: [{ name: 'a', url: 'https://a' }], coworkEgressAllowedHosts: ['a.com'] }), 'array'],
    ['v2, as an array', v2Gateway({ mcp: { managedServers: [{ name: 'a', url: 'https://a' }] }, workspace: { allowedEgressHosts: ['a.com'] } }), 'array'],
    ['v2, as a JSON string', v2Gateway({ mcp: { managedServers: '[{"name":"a","url":"https://a"}]' }, workspace: { allowedEgressHosts: '["a.com"]' } }), 'string'],
  ])('reads both list keys of %s', (_case, raw, form) => {
    const shape = normalizeProfile(raw);
    expect(shape.mcpServers).toEqual([{ name: 'a', url: 'https://a' }]);
    expect(shape.hosts).toEqual(['a.com']);
    expect(shape.listForm).toEqual({ mcp: form, hosts: form });
  });

  it('has no host list when the profile holds none, and an unreadable one is not an empty list', () => {
    expect(normalizeProfile(flatGateway()).hosts).toBeNull();
    expect(normalizeProfile(flatGateway({ coworkEgressAllowedHosts: '{not json' })).hosts).toBeNull();
  });

  it('keeps inferenceGatewayAuthScheme optional: absent or present, the same shape', () => {
    const without = normalizeProfile(flatGateway());
    const withScheme = normalizeProfile(flatGateway({ inferenceGatewayAuthScheme: 'bearer' }));
    expect(without.provider).toBe('gateway');
    expect(withScheme.provider).toBe('gateway');
    expect(without.gatewayUrl).toBe(withScheme.gatewayUrl);
    expect(withScheme.skippedOwned).toEqual([]);
  });

  it.each([
    ['the shared key', 'codemie-proxy', 'local'],
    ['the named Desktop key', 'codemie-proxy.claude-desktop', 'local'],
    ['another client\'s named key', 'codemie-proxy.codex-desktop', 'plain'],
    ['a user key', 'sk-user-own', 'plain'],
    ['a sealed key', '__sealed__:v1:QUJD', 'sealed'],
    ['no key', undefined, 'none'],
  ])('tells the key kind with %s', (_case, key, kind) => {
    const raw = flatGateway({ inferenceGatewayApiKey: key });
    expect(normalizeProfile(raw, LOCAL_KEY).keyKind).toBe(kind);
  });

  it('never takes a sealed key for a value to write', () => {
    expect(normalizeProfile(flatGateway({ inferenceGatewayApiKey: '__sealed__:v1:QUJD' })).gatewayKey).toBeUndefined();
  });

  describe('ownership', () => {
    it('lists every unmapped flat key starting with inference as skipped, never as another setting', () => {
      const shape = normalizeProfile(flatGateway({ inferenceFoo: 1, inferenceCredentialHelper: '/bin/x', inferenceModels: ['m'], userSetting: 'keep' }));
      expect(shape.skippedOwned.sort()).toEqual(['inferenceCredentialHelper', 'inferenceFoo', 'inferenceModels']);
      expect(shape.other).toEqual([{ path: 'userSetting', value: 'keep' }]);
    });

    it('lists an unmapped leaf under inference or models of v2 as skipped, never as another setting', () => {
      const raw = v2Gateway({ models: { discoveryEnabled: true, list: ['m'] }, userSetting: 1 });
      (raw.inference as Record<string, unknown>).x = 7;
      ((raw.inference as Record<string, unknown>).credential as Record<string, unknown>).helper = '/bin/x';
      const shape = normalizeProfile(raw);
      expect(shape.skippedOwned.sort()).toEqual(['inference.credential.helper', 'inference.x', 'models.list']);
      expect(shape.other).toEqual([{ path: 'userSetting', value: 1 }]);
    });
  });

  describe('plugin settings that are not mapped', () => {
    it('names an unmapped flat key containing marketplace or plugin, and keeps it out of the other settings', () => {
      const shape = normalizeProfile(flatGateway({ extraKnownMarketplaces: { a: 1 }, enabledPluginsMap: {}, plain: true }));
      expect(shape.unrecognisedPlugin.sort()).toEqual(['enabledPluginsMap', 'extraKnownMarketplaces']);
      expect(shape.other).toEqual([{ path: 'plain', value: true }]);
    });

    it('names an unmapped v2 path under plugins', () => {
      const shape = normalizeProfile(v2Gateway({ plugins: { marketplaces: [{ source: 'github', repo: 'a/b' }], autoUpdate: true } }));
      expect(shape.marketplaces).toHaveLength(1);
      expect(shape.unrecognisedPlugin).toEqual(['plugins.autoUpdate']);
    });
  });

  it('reads the switches of both layouts', () => {
    const flat = normalizeProfile(flatGateway({
      [FLAT_KEYS.marketplaces]: [{ source: 'github', repo: 'a/b' }],
      [FLAT_KEYS.userMarketplaces]: true,
      [FLAT_KEYS.userPlugins]: false,
    }));
    expect(flat.marketplaces).toEqual([{ source: 'github', repo: 'a/b' }]);
    expect(flat.switches).toEqual({ userMarketplaces: true, userPlugins: false });
    expect(flat.unrecognisedPlugin).toEqual([]);

    const v2Raw = v2Gateway({ plugins: {} });
    const [pluginsKey, marketplacesSwitch] = UNCONFIRMED_KEYS.v2.userMarketplaces.split('.');
    const [, pluginsSwitch] = UNCONFIRMED_KEYS.v2.userPlugins.split('.');
    (v2Raw[pluginsKey] as Record<string, unknown>)[marketplacesSwitch] = true;
    (v2Raw[pluginsKey] as Record<string, unknown>)[pluginsSwitch] = true;
    const v2 = normalizeProfile(v2Raw);
    expect(v2.switches).toEqual({ userMarketplaces: true, userPlugins: true });
    expect(v2.unrecognisedPlugin).toEqual([]);
  });

  it('reports non-object entries and an unparseable list', () => {
    const unparseable = normalizeProfile(flatGateway({ managedMcpServers: '{nope' }));
    expect(unparseable.mcpServers).toEqual([]);
    expect(unparseable.mcpUnreadable).toBe(true);
    expect(unparseable.mcpDroppedCount).toBeUndefined();

    const mixed = normalizeProfile(flatGateway({ managedMcpServers: [7, { name: 'a', url: 'https://a' }, 'text'] }));
    expect(mixed.mcpServers).toEqual([{ name: 'a', url: 'https://a' }]);
    expect(mixed.mcpDroppedCount).toBe(2);
    expect(JSON.stringify(mixed)).not.toContain('text');
    expect(mixed.mcpUnreadable).toBeUndefined();

    const clean = normalizeProfile(flatGateway({ managedMcpServers: [{ name: 'a', url: 'https://a' }] }));
    expect(clean.mcpDroppedCount).toBeUndefined();
    expect(clean.mcpUnreadable).toBeUndefined();
  });

  it('reads a flat allowedPluginMarketplaces whole, every field of every entry kept', () => {
    const entries = [
      { source: 'github', repo: 'acme/plugins', ref: 'main', credentialKind: 'pat', installationPreference: 'auto_install' },
      { source: 'github', repo: 'acme/more', manifestSha256: 'abc123' },
    ];
    const shape = normalizeProfile(flatGateway({ allowedPluginMarketplaces: entries }));
    expect(shape.marketplaces).toEqual(entries);
    expect(shape.unrecognisedPlugin).toEqual([]);
    expect(shape.skippedOwned).toEqual([]);
  });

  it('reads a flat allowedPluginMarketplaces stored as a JSON string, as it does the other flat lists', () => {
    const entries = [{ source: 'github', repo: 'acme/plugins', ref: 'main' }];
    const shape = normalizeProfile(flatGateway({ allowedPluginMarketplaces: JSON.stringify(entries) }));
    expect(shape.marketplaces).toEqual(entries);
    expect(shape.unrecognisedPlugin).toEqual([]);
    expect(shape.skippedOwned).toEqual([]);
  });

  it('names a flat allowedPluginMarketplaces that cannot be read as a list, and copies nothing', () => {
    const shape = normalizeProfile(flatGateway({ allowedPluginMarketplaces: '{not json' }));
    expect(shape.marketplaces).toEqual([]);
    expect(shape.unrecognisedPlugin).toEqual(['allowedPluginMarketplaces']);
  });

  it('names the real flat switch keys userPluginMarketplacesEnabled and userPluginUploadsEnabled', () => {
    expect(FLAT_KEYS.userMarketplaces).toBe('userPluginMarketplacesEnabled');
    expect(FLAT_KEYS.userPlugins).toBe('userPluginUploadsEnabled');
    const shape = normalizeProfile(flatGateway({ userPluginMarketplacesEnabled: false, userPluginUploadsEnabled: true }));
    expect(shape.switches).toEqual({ userMarketplaces: false, userPlugins: true });
    expect(shape.unrecognisedPlugin).toEqual([]);
  });

  it('reads anything that is not an object as an empty flat profile', () => {
    for (const raw of [null, 7, 'x', []]) {
      const shape = normalizeProfile(raw);
      expect(shape.layout).toBe('flat');
      expect(shape.provider).toBeUndefined();
      expect(shape.mcpServers).toEqual([]);
    }
  });
});

describe('classify', () => {
  const codemie = (fields: Record<string, unknown> = {}): NormalizedProfile => normalizeProfile(flatGateway(fields));

  it('takes a loopback gateway with the local key and a record naming it for the CodeMie profile', () => {
    expect(classify(codemie(), 'p1', 'whatever', { codemieProfileId: 'p1' }, LOCAL_KEY)).toBe('codemie');
  });

  it('takes a sealed key on the recorded loopback profile for the CodeMie profile', () => {
    const shape = codemie({ inferenceGatewayApiKey: '__sealed__:v1:QUJD' });
    expect(classify(shape, 'p1', 'x', { codemieProfileId: 'p1' }, LOCAL_KEY)).toBe('codemie');
  });

  it('works for a v2 profile, with no auth scheme anywhere', () => {
    const shape = normalizeProfile(fixture('desktop-profile-v2-sample.json'));
    expect(classify(shape, 'p1', 'x', { codemieProfileId: 'p1' }, LOCAL_KEY)).toBe('codemie');
  });

  it('drops the record when the recorded profile holds a key that is not the local one: it is the user\'s own local gateway', () => {
    const shape = codemie({ inferenceGatewayApiKey: 'sk-user-own' });
    expect(classify(shape, 'p1', 'CodeMie Proxy', { codemieProfileId: 'p1' }, LOCAL_KEY)).toBe('user');
  });

  it('adopts by the exact name "CodeMie Proxy" only when no record exists', () => {
    expect(classify(codemie(), 'p1', 'CodeMie Proxy', null, LOCAL_KEY)).toBe('codemie');
    expect(classify(normalizeProfile({ managedMcpServers: '[]' }), 'p1', 'CodeMie Proxy', null, LOCAL_KEY)).toBe('codemie');
    expect(classify(codemie(), 'p1', 'CodeMie Proxy', { codemieProfileId: 'p2' }, LOCAL_KEY)).toBe('legacy');
    // A record that names no profile (it was dropped) leaves the name rule open, like no record at all.
    expect(classify(codemie(), 'p1', 'CodeMie Proxy', { codemieProfileId: null }, LOCAL_KEY)).toBe('codemie');
  });

  it('calls a loopback gateway profile named "not a CodeMie Proxy" legacy when no record exists', () => {
    expect(classify(codemie(), 'p1', 'not a CodeMie Proxy', null, LOCAL_KEY)).toBe('legacy');
  });

  it('calls a loopback gateway profile with the shape connect writes legacy, and any other local gateway the user\'s', () => {
    // the local key is enough
    expect(classify(codemie(), 'p1', 'Mine', null, LOCAL_KEY)).toBe('legacy');
    // a sealed key only counts with the rest of the written shape: static credentials, discovery on, no host limit
    const sealedShape = { inferenceGatewayApiKey: '__sealed__:v1:QUJD', modelDiscoveryEnabled: true, coworkEgressAllowedHosts: '["*"]' };
    expect(classify(codemie(sealedShape), 'p1', 'Mine', { codemieProfileId: 'p9' }, LOCAL_KEY)).toBe('legacy');
    // the user's own local gateway (a plain key of its own, or a sealed one with another shape) is theirs, not CodeMie's
    expect(classify(codemie({ inferenceGatewayApiKey: 'sk-x' }), 'p1', 'Mine', null, LOCAL_KEY)).toBe('user');
    expect(classify(codemie({ inferenceGatewayApiKey: '__sealed__:v1:QUJD' }), 'p1', 'Mine', null, LOCAL_KEY)).toBe('user');
    expect(classify(codemie({ ...sealedShape, coworkEgressAllowedHosts: '["a.example"]' }), 'p1', 'Mine', null, LOCAL_KEY)).toBe('user');
  });

  describe('a CodeMie profile that holds an imported host list', () => {
    const imported = { inferenceGatewayApiKey: '__sealed__:v1:QUJD', modelDiscoveryEnabled: true, coworkEgressAllowedHosts: '["github.com","127.0.0.1"]' };

    it('is still CodeMie\'s by the record\'s id, whatever its host list', () => {
      expect(classify(codemie(imported), 'p1', 'Mine', { codemieProfileId: 'p1' }, LOCAL_KEY)).toBe('codemie');
    });

    it('is still CodeMie\'s by the name "CodeMie Proxy" when no record names a profile', () => {
      expect(classify(codemie(imported), 'p1', 'CodeMie Proxy', null, LOCAL_KEY)).toBe('codemie');
      expect(classify(codemie(imported), 'p1', 'CodeMie Proxy', { codemieProfileId: null }, LOCAL_KEY)).toBe('codemie');
    });

    it('is not taken for CodeMie\'s by shape alone: its limited host list makes it the user\'s', () => {
      expect(hasCodeMieShape(normalizeProfile(flatGateway(imported)), LOCAL_KEY)).toBe(false);
      expect(classify(codemie(imported), 'p1', 'Mine', null, LOCAL_KEY)).toBe('user');
    });
  });

  it('calls a gateway on a non-loopback URL a user profile, even when it is named "CodeMie Proxy"', () => {
    const shape = codemie({ inferenceGatewayBaseUrl: 'https://gateway.example.com' });
    expect(classify(shape, 'p1', 'Mine', null, LOCAL_KEY)).toBe('user');
    expect(classify(shape, 'p1', 'CodeMie Proxy', null, LOCAL_KEY)).toBe('user');
    expect(classify(shape, 'p1', 'x', { codemieProfileId: 'p1' }, LOCAL_KEY)).toBe('user');
  });

  it('calls everything else other', () => {
    expect(classify(normalizeProfile({ inferenceProvider: 'bedrock' }), 'p1', 'Mine', null, LOCAL_KEY)).toBe('other');
    expect(classify(normalizeProfile({ managedMcpServers: '[]' }), 'p1', 'Mine', null, LOCAL_KEY)).toBe('other');
    expect(classify(normalizeProfile({ inferenceProvider: 'bedrock' }), 'p1', 'CodeMie Proxy', null, LOCAL_KEY)).toBe('other');
  });
});

describe('profilePath', () => {
  const lib = join(tmpdir(), 'lib-x');

  it('is the file of a safe id in the library', () => {
    expect(profilePath(lib, 'abc-123')).toBe(join(lib, 'abc-123.json'));
  });

  it.each([['_meta'], ['_META'], ['../x'], ['a/b'], ['a\\b'], ['a..b'], [''], ['.'], ['a\0b']])('refuses the id %j', (id) => {
    expect(() => profilePath(lib, id)).toThrow(ConfigurationError);
  });
});

describe('library on disk', () => {
  let baseDir: string;
  let libDir: string;

  beforeEach(async () => {
    baseDir = await mkdtemp(join(tmpdir(), 'desktop-profile-lib-'));
    libDir = join(baseDir, 'configLibrary');
    await mkdir(libDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(baseDir, { recursive: true, force: true });
  });

  const writeJson = (name: string, value: unknown): Promise<void> => writeFile(join(libDir, name), typeof value === 'string' ? value : JSON.stringify(value));

  describe('readLibrary', () => {
    it('reads the index and every listed profile once, keeping the index\'s unknown fields', async () => {
      await writeJson('_meta.json', { appliedId: 'b', entries: [{ id: 'a', name: 'Mine' }, { id: 'b', name: 'CodeMie Proxy' }], desktopOwn: { x: 1 } });
      await writeJson('a.json', fixture('desktop-profile-v2-full-fixture.json'));
      await writeJson('b.json', flatGateway());

      const library = await readLibrary(baseDir);

      expect(library.baseDir).toBe(baseDir);
      expect(library.libDir).toBe(libDir);
      expect(library.meta).toEqual({ appliedId: 'b', entries: [{ id: 'a', name: 'Mine' }, { id: 'b', name: 'CodeMie Proxy' }], desktopOwn: { x: 1 } });
      expect([...library.profiles.keys()]).toEqual(['a', 'b']);
      expect(library.profiles.get('a')?.name).toBe('Mine');
      expect(library.profiles.get('a')?.shape.layout).toBe('v2');
      expect(library.profiles.get('b')?.shape.layout).toBe('flat');
      expect(library.profiles.get('b')?.raw).toEqual(flatGateway());
      expect(library.profiles.get('a')?.hash).toMatch(/^[0-9a-f]{64}$/);
      expect(library.profiles.get('a')?.hash).not.toBe(library.profiles.get('b')?.hash);
    });

    it('changes a profile\'s hash when the file changes', async () => {
      await writeJson('_meta.json', { entries: [{ id: 'a', name: 'Mine' }] });
      await writeJson('a.json', flatGateway());
      const before = (await readLibrary(baseDir)).profiles.get('a')?.hash;
      await writeJson('a.json', flatGateway({ extra: 1 }));
      expect((await readLibrary(baseDir)).profiles.get('a')?.hash).not.toBe(before);
    });

    it('is an empty library when Desktop has no index yet', async () => {
      const library = await readLibrary(baseDir);
      expect(library.meta).toEqual({});
      expect(library.profiles.size).toBe(0);
    });

    it('throws a ConfigurationError naming a listed profile file that is missing', async () => {
      await writeJson('_meta.json', { entries: [{ id: 'gone', name: 'Lost' }] });
      const error = await readLibrary(baseDir).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ConfigurationError);
      expect((error as Error).message).toContain(join(libDir, 'gone.json'));
    });

    it('throws naming an unparseable index', async () => {
      await writeJson('_meta.json', '{not json');
      const error = await readLibrary(baseDir).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ConfigurationError);
      expect((error as Error).message).toContain(join(libDir, '_meta.json'));
    });

    it('throws naming a listed profile file that does not parse or is not an object', async () => {
      await writeJson('_meta.json', { entries: [{ id: 'a', name: 'A' }] });
      await writeJson('a.json', '{nope');
      await expect(readLibrary(baseDir)).rejects.toThrow(join(libDir, 'a.json'));
      await writeJson('a.json', '[1]');
      await expect(readLibrary(baseDir)).rejects.toThrow(join(libDir, 'a.json'));
    });

    it.each([
      ['an index that is not an object', '[1]'],
      ['entries that are not a list', JSON.stringify({ entries: 'x' })],
      ['an entry with no id', JSON.stringify({ entries: [{ name: 'x' }] })],
      ['an entry whose id is not a safe file name', JSON.stringify({ entries: [{ id: '../x', name: 'x' }] })],
      ['an entry whose id is _meta', JSON.stringify({ entries: [{ id: '_meta', name: 'x' }] })],
    ])('throws a ConfigurationError for %s', async (_case, text) => {
      await writeJson('_meta.json', text);
      await expect(readLibrary(baseDir)).rejects.toBeInstanceOf(ConfigurationError);
    });
  });

  describe('readAppliedProfile', () => {
    it('gives the applied entry with its path, shape and raw value', async () => {
      await writeJson('_meta.json', { appliedId: 'a' });
      await writeJson('a.json', v2Gateway());
      const applied = await readAppliedProfile(baseDir);
      expect(applied.kind).toBe('entry');
      if (applied.kind !== 'entry') return;
      expect(applied.id).toBe('a');
      expect(applied.path).toBe(join(libDir, 'a.json'));
      expect(applied.shape.layout).toBe('v2');
      expect(applied.shape.provider).toBe('gateway');
    });

    it.each([
      ['no index', async () => {}, 'no-meta'],
      ['an unparseable index', () => writeJson('_meta.json', '{x'), 'meta-unreadable'],
      ['an index without appliedId', () => writeJson('_meta.json', { entries: [] }), 'no-applied'],
      ['an unsafe appliedId', () => writeJson('_meta.json', { appliedId: '../a' }), 'unsafe-id'],
      ['an appliedId that is not a string', () => writeJson('_meta.json', { appliedId: 7 }), 'unsafe-id'],
      ['an applied entry that is missing', () => writeJson('_meta.json', { appliedId: 'a' }), 'entry-missing'],
    ])('tells %s apart', async (_case, arrange, kind) => {
      await arrange();
      expect((await readAppliedProfile(baseDir)).kind).toBe(kind);
    });

    it('tells an applied entry that does not parse apart from a missing one', async () => {
      await writeJson('_meta.json', { appliedId: 'a' });
      await writeJson('a.json', '{x');
      expect((await readAppliedProfile(baseDir)).kind).toBe('entry-unreadable');
    });
  });

  it('moves a profile\'s key in either layout, leaving every other field', async () => {
    const flat = flatGateway({ userOwn: { nested: true } });
    expect(withGatewayKey(flat, 'k.claude-desktop')).toEqual({ ...flat, inferenceGatewayApiKey: 'k.claude-desktop' });
    const v2 = v2Gateway({ mcp: { managedServers: [] } });
    const moved = withGatewayKey(v2, 'k.claude-desktop');
    expect(moved).toEqual({ ...v2, inference: { provider: 'gateway', baseUrl: 'http://127.0.0.1:4001', credential: { kind: 'static', apiKey: 'k.claude-desktop' } } });
    expect((v2.inference as { credential: { apiKey: string } }).credential.apiKey).toBe('codemie-proxy.claude-desktop');
  });
});

describe('writeProfile', () => {
  const servers = [{ name: 'a', url: 'https://a', transport: 'http' }];
  const base: Partial<NormalizedProfile> = {
    provider: 'gateway',
    gatewayUrl: 'http://127.0.0.1:4001',
    gatewayKey: 'codemie-proxy.claude-desktop',
    modelDiscovery: true,
    mcpServers: servers,
    hosts: ['a.com', '127.0.0.1'],
  };

  it('writes v2 with $schemaVersion, real arrays and the nested paths of the fixture', () => {
    expect(writeProfile(base, 'v2')).toEqual({
      $schemaVersion: 2,
      inference: { provider: 'gateway', baseUrl: 'http://127.0.0.1:4001', credential: { kind: 'static', apiKey: 'codemie-proxy.claude-desktop' } },
      models: { discoveryEnabled: true },
      mcp: { managedServers: servers },
      workspace: { allowedEgressHosts: ['a.com', '127.0.0.1'] },
    });
  });

  it('writes flat lists as JSON strings for a new profile', () => {
    const written = writeProfile(base, 'flat');
    expect(written).toEqual({
      inferenceProvider: 'gateway',
      inferenceGatewayBaseUrl: 'http://127.0.0.1:4001',
      inferenceGatewayApiKey: 'codemie-proxy.claude-desktop',
      inferenceGatewayAuthScheme: 'bearer',
      inferenceCredentialKind: 'static',
      modelDiscoveryEnabled: true,
      coworkEgressAllowedHosts: JSON.stringify(['a.com', '127.0.0.1']),
      managedMcpServers: JSON.stringify(servers),
    });
  });

  it('keeps each flat list in the form the existing profile holds it in', () => {
    const existing = flatGateway({ managedMcpServers: [], coworkEgressAllowedHosts: '["*"]' });
    const written = writeProfile(base, 'flat', existing);
    expect(written.managedMcpServers).toEqual(servers);
    expect(written.coworkEgressAllowedHosts).toBe(JSON.stringify(['a.com', '127.0.0.1']));
  });

  it('writes only the connection for a shape that holds nothing else (the connection alone, as the connect path writes it)', () => {
    expect(writeProfile({ provider: 'gateway', gatewayUrl: 'http://localhost:4001', gatewayKey: 'k' }, 'flat')).toEqual({
      inferenceProvider: 'gateway',
      inferenceGatewayBaseUrl: 'http://localhost:4001',
      inferenceGatewayApiKey: 'k',
      inferenceGatewayAuthScheme: 'bearer',
      inferenceCredentialKind: 'static',
    });
  });

  it('writes nothing for a list the shape does not hold', () => {
    const written = writeProfile({ provider: 'gateway', gatewayUrl: 'http://127.0.0.1:4001', gatewayKey: 'k' }, 'flat');
    expect(written).not.toHaveProperty('managedMcpServers');
    expect(written).not.toHaveProperty('coworkEgressAllowedHosts');
  });

  it('writes marketplaces, switches and other settings, which never override the connection keys', () => {
    const shape: Partial<NormalizedProfile> = {
      ...base,
      marketplaces: [{ source: 'github', repo: 'a/b' }],
      switches: { userMarketplaces: true, userPlugins: true },
      other: [{ path: 'workspace.egressProxyUrl', value: 'http://p:80' }, { path: 'userSetting', value: 1 }],
    };
    const v2 = writeProfile(shape, 'v2');
    expect((v2.plugins as Record<string, unknown>).marketplaces).toEqual([{ source: 'github', repo: 'a/b' }]);
    expect((v2.workspace as Record<string, unknown>).egressProxyUrl).toBe('http://p:80');
    expect((v2.workspace as Record<string, unknown>).allowedEgressHosts).toEqual(['a.com', '127.0.0.1']);
    expect(v2.userSetting).toBe(1);

    const flat = writeProfile({ ...shape, other: [{ path: 'userSetting', value: 1 }, { path: 'inferenceProvider', value: 'bedrock' }] }, 'flat');
    expect(flat.userSetting).toBe(1);
    expect(flat.inferenceProvider).toBe('gateway');
  });

  it('writes the flat marketplace list under allowedPluginMarketplaces, entries verbatim', () => {
    const entries = [{ source: 'github', repo: 'a/b', ref: 'v1', installationPreference: 'auto_install' }];
    const written = writeProfile({ ...base, marketplaces: entries, switches: { userMarketplaces: true, userPlugins: false } }, 'flat');
    expect(written.allowedPluginMarketplaces).toEqual(entries);
    expect(written.userPluginMarketplacesEnabled).toBe(true);
    expect(written.userPluginUploadsEnabled).toBe(false);
    expect(written).not.toHaveProperty('allowUserMarketplaces');
    expect(written).not.toHaveProperty('allowUserPlugins');
    expect(written).not.toHaveProperty('pluginMarketplaces');
  });

  it('writes the flat marketplace list back as a JSON string when the existing profile holds it as one', () => {
    const entries = [{ source: 'github', repo: 'a/b' }];
    const existing = { allowedPluginMarketplaces: JSON.stringify([{ source: 'github', repo: 'old/one' }]) };
    const written = writeProfile({ ...base, marketplaces: entries }, 'flat', existing);
    expect(written.allowedPluginMarketplaces).toBe(JSON.stringify(entries));
    expect(normalizeProfile(written, LOCAL_KEY).marketplaces).toEqual(entries);
  });

  it.each(['flat', 'v2'] as const)('is read back by normalizeProfile as the shape it was given (%s)', (layout) => {
    const shape: Partial<NormalizedProfile> = {
      ...base,
      marketplaces: [{ source: 'github', repo: 'a/b' }],
      switches: { userMarketplaces: true, userPlugins: false },
      other: [{ path: layout === 'v2' ? 'workspace.egressProxyUrl' : 'egressProxyUrl', value: 'http://p:80' }],
    };
    const back = normalizeProfile(writeProfile(shape, layout), LOCAL_KEY);
    expect(back.layout).toBe(layout);
    expect(back.provider).toBe('gateway');
    expect(back.gatewayUrl).toBe(shape.gatewayUrl);
    expect(back.gatewayKey).toBe(shape.gatewayKey);
    expect(back.keyKind).toBe('local');
    expect(back.mcpServers).toEqual(servers);
    expect(back.hosts).toEqual(shape.hosts);
    expect(back.marketplaces).toEqual(shape.marketplaces);
    expect(back.switches).toEqual(shape.switches);
    expect(back.other).toEqual(shape.other);
    expect(back.skippedOwned).toEqual([]);
    expect(back.unrecognisedPlugin).toEqual([]);
  });
});

describe('the documented duplicate of the plugin layer', () => {
  it('shares the Bedrock key prefix with the Claude plugin\'s cloud-provider-conflict descriptor', () => {
    expect(BEDROCK.desktopKeyPrefix).toBe(DESKTOP_BEDROCK_KEY_PREFIX);
    expect(DESKTOP_BEDROCK_KEY_PREFIX.startsWith('inference')).toBe(true);
  });

  it('reads the provider from the key the plugin-layer resolver reads in the applied flat config', () => {
    const resolver = readFileSync(new URL('../../../../agents/plugins/claude/cloud-provider-conflict/resolver.ts', import.meta.url), 'utf-8');
    expect(resolver).toContain(`const flagKey = '${FLAT_KEYS.provider}'`);
  });
});
