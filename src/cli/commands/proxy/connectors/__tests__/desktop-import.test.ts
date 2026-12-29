/**
 * Pure list/compose module of the Claude Desktop gateway import.
 * @group unit
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  compose,
  displayName,
  listSource,
  lostPlugins,
  requiredEgressHosts,
  summarizeNames,
  summarizeOauthShapes,
  type Category,
} from '../desktop-import.js';
import { normalizeProfile, type NormalizedProfile } from '@/telemetry/clients/claude-desktop/claude-desktop.profile.js';

const ALL: Category[] = ['mcp', 'plugins', 'settings'];

function fixture(name: string): Record<string, unknown> {
  return JSON.parse(
    readFileSync(
      new URL(`../../../../../telemetry/clients/claude-desktop/__tests__/fixtures/${name}`, import.meta.url),
      'utf-8'
    )
  ) as Record<string, unknown>;
}

function shape(partial: Partial<NormalizedProfile> = {}): NormalizedProfile {
  return {
    layout: 'flat',
    keyKind: 'plain',
    mcpServers: [],
    hosts: null,
    marketplaces: [],
    switches: {},
    other: [],
    skippedOwned: [],
    unrecognisedPlugin: [],
    listForm: { mcp: 'string', hosts: 'string' },
    ...partial,
  };
}

const bundled = [{ name: 'Notion', url: 'https://mcp.notion.com/mcp', transport: 'http', oauth: true }];
const org = [{ name: 'heroes', url: 'https://mcp.heroes.internal/mcp', transport: 'http', oauth: true }];
const managed = { org, bundled };
const none = { org: [], bundled: [] };

describe('displayName', () => {
  it('strips control characters and caps the length', () => {
    expect(displayName('a\u001b[31mb\nc\u0000d')).toBe('a[31mbcd');
    const long = displayName('x'.repeat(500));
    expect(long.length).toBeLessThanOrEqual(80);
    expect(long.endsWith('…')).toBe(true);
  });

  it('leaves a plain name with spaces and dots alone', () => {
    expect(displayName('My Server v1.2')).toBe('My Server v1.2');
  });
});

describe('requiredEgressHosts', () => {
  it('returns the 127.0.0.1 placeholder', () => {
    expect(requiredEgressHosts()).toEqual(['127.0.0.1']);
  });
});

describe('compose MCP servers', () => {
  it('imports a user server named like a bundled one apart from letter case, and Foo and foo, in source key order', () => {
    const source = shape({
      mcpServers: [
        { name: 'notion', url: 'https://mine.example/notion', transport: 'http' },
        { name: 'Foo', url: 'https://a.example', transport: 'http' },
        { name: 'foo', url: 'https://b.example', transport: 'http' },
      ],
    });

    const result = compose(source, new Set<Category>(['mcp']), managed);

    expect(result.collisions).toEqual([]);
    expect(result.imported.mcp).toEqual(['notion', 'Foo', 'foo']);
    expect((result.shape.mcpServers ?? []).map((s) => s.name)).toEqual(['notion', 'Foo', 'foo']);
  });

  it('skips a user server with the exact name of a bundled one and names the collision', () => {
    const source = shape({ mcpServers: [{ name: 'Notion', url: 'https://mine.example/notion', transport: 'http' }] });

    const result = compose(source, new Set<Category>(['mcp']), managed);

    expect(result.collisions).toEqual([{ name: 'Notion', with: 'bundled' }]);
    expect(result.imported.mcp).toEqual([]);
  });

  it('skips a user server named like an org one, ignoring case, and names the collision', () => {
    const source = shape({ mcpServers: [{ name: 'Heroes', url: 'https://mine.example/h', transport: 'http' }] });

    const result = compose(source, new Set<Category>(['mcp']), managed);

    expect(result.collisions).toEqual([{ name: 'Heroes', with: 'org' }]);
    expect(result.imported.mcp).toEqual([]);
    expect(result.shape.mcpServers).toEqual([]);
  });

  it('keeps each server object verbatim with its own key order', () => {
    const server = { name: 'mine', url: 'https://mine.example', transport: 'http', oauth: { mode: 'dcr' } };
    const result = compose(shape({ mcpServers: [server] }), new Set<Category>(['mcp']), none);

    const imported = (result.shape.mcpServers ?? [])[0];
    expect(Object.keys(imported)).toEqual(['name', 'url', 'transport', 'oauth']);
    expect(imported).toEqual(server);
  });

  it('imports names with spaces and dots', () => {
    const source = shape({
      mcpServers: [
        { name: 'my server', url: 'https://a.example', transport: 'http' },
        { name: 'corp.tools', url: 'https://b.example', transport: 'http' },
      ],
    });

    const result = compose(source, new Set<Category>(['mcp']), none);

    expect(result.imported.mcp).toEqual(['my server', 'corp.tools']);
  });

  it('applies no URL rule against a managed URL', () => {
    const source = shape({ mcpServers: [{ name: 'alias', url: 'https://mcp.notion.com/mcp', transport: 'http' }] });

    const result = compose(source, new Set<Category>(['mcp']), managed);

    expect(result.imported.mcp).toEqual(['alias']);
    expect(result.collisions).toEqual([]);
  });

  it('reports names through displayName but keeps the server object as the source holds it', () => {
    const raw = 'ev\u001b[2Jil';
    const result = compose(shape({ mcpServers: [{ name: raw, url: 'https://x.example' }] }), new Set<Category>(['mcp']), managed);

    expect(result.imported.mcp).toEqual(['ev[2Jil']);
    expect((result.shape.mcpServers ?? [])[0].name).toBe(raw);
  });

  it('skips a nameless server that points at a managed URL and names it', () => {
    const server = { url: 'https://mcp.notion.com/mcp', transport: 'http' };
    const source = shape({ mcpServers: [server] });

    const result = compose(source, new Set<Category>(['mcp']), managed);

    expect(result.shape.mcpServers).toEqual([]);
    expect(result.skipped).toEqual([{ item: '(no name) #1', reason: expect.any(String) }]);
  });

  it('skips an MCP server with a sealed value and names it', () => {
    const sealed = { name: 'secret', url: 'https://s.example', env: { TOKEN: '__sealed__:abc' } };
    const plain = { name: 'plain', url: 'https://p.example' };

    const result = compose(shape({ mcpServers: [sealed, plain] }), new Set<Category>(['mcp']), none);

    expect(result.shape.mcpServers).toEqual([plain]);
    expect(result.imported.mcp).toEqual(['plain']);
    expect(result.skipped).toEqual([{ item: 'secret', reason: expect.stringContaining('sealed') }]);
  });

  it('names a sealed nameless server by position, never by its content', () => {
    const plain = { name: 'plain', url: 'https://p.example' };
    const sealed = { url: 'https://s.example/?token=SECRET', env: { TOKEN: '__sealed__:abc' } };

    const result = compose(shape({ mcpServers: [plain, sealed] }), new Set<Category>(['mcp']), none);

    expect(result.skipped).toEqual([{ item: '(no name) #2', reason: expect.stringContaining('sealed') }]);
    expect(JSON.stringify(result.skipped)).not.toContain('SECRET');
  });

  it('keeps two nameless servers apart', () => {
    const one = { url: 'https://one.example', transport: 'http' };
    const two = { url: 'https://two.example', transport: 'http' };

    const result = compose(shape({ mcpServers: [one, two] }), new Set<Category>(['mcp']), none);

    expect(result.shape.mcpServers).toEqual([one, two]);
    expect(result.imported.mcp).toEqual(['(no name)', '(no name)']);
  });

  it('names a dropped nameless server by position, never by its content', () => {
    const dropped = { url: 'https://mcp.notion.com/mcp', transport: 'http', headers: { Authorization: 'Bearer SECRET' } };
    const kept = { url: 'https://other.example', transport: 'http' };

    const result = compose(shape({ mcpServers: [dropped, kept] }), new Set<Category>(['mcp']), managed);

    expect(result.shape.mcpServers).toEqual([kept]);
    expect(result.skipped).toEqual([{ item: '(no name) #1', reason: expect.any(String) }]);
    expect(JSON.stringify(result.skipped)).not.toContain('SECRET');
  });

  it('names a non-object MCP entry and an unreadable MCP list as skipped', () => {
    const entries = compose(shape({ mcpDroppedCount: 2 }), new Set<Category>(['mcp']), none);
    expect(entries.skipped.map((s) => s.item)).toEqual(['(non-object entry 1)', '(non-object entry 2)']);

    const list = compose(shape({ mcpUnreadable: true }), new Set<Category>(['mcp']), none);
    expect(list.skipped).toEqual([{ item: 'MCP servers', reason: expect.stringContaining('could not be read') }]);
  });

  it('imports no servers when mcp is declined', () => {
    const source = shape({ mcpServers: [{ name: 'mine', url: 'https://m.example' }] });

    const result = compose(source, new Set<Category>(['plugins']), managed);

    expect(result.shape.mcpServers).toEqual([]);
    expect(result.imported.mcp).toEqual([]);
  });
});

describe('compose other settings', () => {
  it('copies unowned settings and skips sealed values with a reason', () => {
    const source = shape({
      other: [
        { path: 'theme', value: 'dark' },
        { path: 'workspace.proxyToken', value: '__sealed__:abcdef' },
      ],
    });

    const result = compose(source, new Set<Category>(['settings']), none);

    expect(result.shape.other).toEqual([{ path: 'theme', value: 'dark' }]);
    expect(result.imported.settings).toEqual(['theme']);
    expect(result.skipped).toEqual([{ item: 'workspace.proxyToken', reason: expect.stringContaining('sealed') }]);
  });

  it('names settings of the other layout as skipped instead of writing them as literal keys', () => {
    const v2Source = shape({
      layout: 'v2',
      other: [{ path: 'workspace.egressProxyUrl', value: 'https://p.example' }],
    });
    const flatSource = shape({ other: [{ path: 'theme', value: 'dark' }] });

    const intoFlat = compose(v2Source, new Set<Category>(['settings']), none, shape({ layout: 'flat' }));
    expect(intoFlat.shape.layout).toBe('flat');
    expect(intoFlat.shape.other).toEqual([]);
    expect(intoFlat.imported.settings).toEqual([]);
    expect(intoFlat.skipped).toContainEqual({ item: 'workspace.egressProxyUrl', reason: expect.stringContaining('layout') });

    const intoV2 = compose(flatSource, new Set<Category>(['settings']), none, shape({ layout: 'v2' }));
    expect(intoV2.shape.other).toEqual([]);
    expect(intoV2.imported.settings).toEqual([]);
    expect(intoV2.skipped.map((entry) => entry.item)).toEqual(['theme']);
  });

  it('names owned gateway settings as skipped and never copies them', () => {
    const source = shape({ skippedOwned: ['inferenceGatewayAuthScheme', 'inferenceBedrockRegion'] });

    const result = compose(source, new Set<Category>(['settings']), none);

    expect(result.shape.other).toEqual([]);
    expect(result.skipped.map((s) => s.item)).toEqual(['inferenceGatewayAuthScheme', 'inferenceBedrockRegion']);
    expect(result.skipped[0].reason).toContain("CodeMie's");
  });

  it('never takes the connection from the source', () => {
    const source = shape({ provider: 'gateway', gatewayUrl: 'https://corp.example', gatewayKey: 'secret-key', modelDiscovery: false });

    const result = compose(source, new Set(ALL), none);

    expect(result.shape.provider).toBeUndefined();
    expect(result.shape.gatewayUrl).toBeUndefined();
    expect(result.shape.gatewayKey).toBeUndefined();
    expect(result.shape.modelDiscovery).toBeUndefined();
  });
});

describe('compose egress hosts', () => {
  const limited = shape({ hosts: ['github.com', '*.corp.example'] });

  it('keeps a limited list and adds the required hosts, naming them', () => {
    const result = compose(limited, new Set(ALL), none);

    expect(result.shape.hosts).toEqual(['github.com', '*.corp.example', '127.0.0.1']);
    expect(result.addedHosts).toEqual(['127.0.0.1']);
  });

  it('does not add a required host the list already holds', () => {
    const result = compose(shape({ hosts: ['127.0.0.1', 'github.com'] }), new Set(ALL), none);

    expect(result.shape.hosts).toEqual(['127.0.0.1', 'github.com']);
    expect(result.addedHosts).toEqual([]);
  });

  it('keeps the list when only other settings is declined', () => {
    const result = compose(limited, new Set<Category>(['mcp', 'plugins']), none);

    expect(result.shape.hosts).toEqual(['github.com', '*.corp.example', '127.0.0.1']);
  });

  it('uses the required hosts only when everything is declined', () => {
    const result = compose(limited, new Set<Category>(), none);

    expect(result.shape.hosts).toEqual(['127.0.0.1']);
    expect(result.addedHosts).toEqual(['127.0.0.1']);
  });

  it('writes * when the source has no limit', () => {
    expect(compose(shape({ hosts: null }), new Set(ALL), none).shape.hosts).toEqual(['*']);
    expect(compose(shape({ hosts: ['*'] }), new Set(ALL), none).shape.hosts).toEqual(['*']);
    expect(compose(shape({ hosts: ['*'] }), new Set<Category>(), none).shape.hosts).toEqual(['*']);
  });

  it('writes * when there is no source', () => {
    const result = compose(null, new Set<Category>(), none);

    expect(result.shape.hosts).toEqual(['*']);
    expect(result.addedHosts).toEqual([]);
  });

  it('never writes * for a source host list that is present but unreadable, and names it as skipped', () => {
    const source = shape({ hosts: null, hostsUnreadable: true });

    const first = compose(source, new Set(ALL), none);
    expect(first.shape.hosts).toEqual(['127.0.0.1']);
    expect(first.skipped).toContainEqual({ item: 'allowed hosts', reason: expect.stringContaining('could not be read') });

    const again = compose(source, new Set(ALL), none, shape({ hosts: ['github.com'] }));
    expect(again.shape.hosts).toEqual(['github.com', '127.0.0.1']);
  });

  it('keeps the existing host list when a reconnect imports nothing', () => {
    const existing = shape({ hosts: ['github.com', '127.0.0.1'] });

    const result = compose(limited, new Set<Category>(), none, existing);

    expect(result.shape.hosts).toEqual(['github.com', '127.0.0.1']);
    expect(result.addedHosts).toEqual([]);
  });

  it('adds only a missing required host to the existing list when a reconnect imports nothing', () => {
    const result = compose(limited, new Set<Category>(), none, shape({ hosts: ['github.com'] }));

    expect(result.shape.hosts).toEqual(['github.com', '127.0.0.1']);
    expect(result.addedHosts).toEqual(['127.0.0.1']);
  });

  it('adds no host of an imported MCP server', () => {
    const source = shape({ hosts: ['github.com'], mcpServers: [{ name: 'mine', url: 'https://mcp.mine.example/mcp' }] });

    const result = compose(source, new Set(ALL), none);

    expect(result.shape.hosts).toEqual(['github.com', '127.0.0.1']);
  });
});

describe('compose plugins', () => {
  const marketplaces = [{ source: 'github', repo: 'acme/plugins' }, { source: 'github', repo: 'acme/more' }];

  it('carries the marketplaces and both switches together', () => {
    const source = shape({ marketplaces, switches: { userMarketplaces: false, userPlugins: true } });

    const result = compose(source, new Set<Category>(['plugins']), none);

    expect(result.shape.marketplaces).toEqual(marketplaces);
    expect(result.shape.switches).toEqual({ userMarketplaces: false, userPlugins: true });
    expect(result.imported.marketplaces).toEqual(['acme/plugins', 'acme/more']);
  });

  it('turns both switches on when there is no user gateway profile', () => {
    const result = compose(null, new Set<Category>(), none);

    expect(result.shape.switches).toEqual({ userMarketplaces: true, userPlugins: true });
  });

  it('writes both switches true without a source even when the existing profile has false', () => {
    const existing = shape({ switches: { userMarketplaces: false, userPlugins: false } });

    const result = compose(null, new Set<Category>(), none, existing);

    expect(result.shape.switches).toEqual({ userMarketplaces: true, userPlugins: true });
  });

  it('declining plugins leaves the marketplaces out of the profile', () => {
    const source = shape({ marketplaces, unrecognisedPlugin: ['plugins.extraRegistry'] });

    const result = compose(source, new Set<Category>(['mcp', 'settings']), none);

    expect(result.shape.marketplaces).toEqual([]);
    expect(lostPlugins(source, result.shape.marketplaces ?? [])).toEqual(['acme/plugins', 'acme/more', 'plugins.extraRegistry']);
  });

  it('does not copy unrecognised plugin settings even when plugins are accepted, and names them as skipped', () => {
    const result = compose(shape({ unrecognisedPlugin: ['pluginX'] }), new Set<Category>(['plugins']), none);

    expect(result.skipped).toEqual([{ item: 'pluginX', reason: expect.any(String) }]);
  });
});

describe('lostPlugins', () => {
  const marketplaces = [{ source: 'github', repo: 'acme/plugins', ref: 'main' }, { source: 'github', repo: 'acme/more' }];

  it('names an unrecognised plugin setting even when plugins are accepted', () => {
    const source = shape({ unrecognisedPlugin: ['pluginX'] });
    const result = compose(source, new Set<Category>(['plugins']), none);

    expect(lostPlugins(source, result.shape.marketplaces ?? [])).toEqual(['pluginX']);
  });

  it('names no marketplace the written list holds, compared by content', () => {
    const source = shape({ marketplaces });

    expect(lostPlugins(source, [{ ...marketplaces[0] }, { source: 'github', repo: 'acme/more' }])).toEqual([]);
    expect(lostPlugins(source, [marketplaces[1]])).toEqual(['acme/plugins']);
  });

  it('is empty without a subject', () => {
    expect(lostPlugins(null, [])).toEqual([]);
  });
});

describe('compose on reconnect', () => {
  const existing = shape({
    mcpServers: [
      { name: 'Notion', url: 'https://mcp.notion.com/mcp', transport: 'http', oauth: true },
      { name: 'mine', url: 'https://old.example', transport: 'http' },
      { name: 'kept', url: 'https://kept.example', transport: 'http' },
    ],
    marketplaces: [{ source: 'github', repo: 'acme/old' }],
    switches: { userMarketplaces: true, userPlugins: true },
    other: [{ path: 'theme', value: 'light' }, { path: 'zoom', value: 1 }],
    hosts: ['old.example'],
  });

  it('replaces same-named servers and leaves the others when mcp is accepted', () => {
    const source = shape({ mcpServers: [{ name: 'mine', url: 'https://new.example', transport: 'http' }] });

    const result = compose(source, new Set<Category>(['mcp']), managed, existing);

    expect(result.shape.mcpServers).toEqual([
      { name: 'Notion', url: 'https://mcp.notion.com/mcp', transport: 'http', oauth: true },
      { name: 'mine', url: 'https://new.example', transport: 'http' },
      { name: 'kept', url: 'https://kept.example', transport: 'http' },
    ]);
  });

  it('leaves the existing content of a declined category alone', () => {
    const source = shape({
      mcpServers: [{ name: 'mine', url: 'https://new.example' }],
      marketplaces: [{ source: 'github', repo: 'acme/new' }],
      other: [{ path: 'theme', value: 'dark' }],
    });

    const result = compose(source, new Set<Category>(), managed, existing);

    expect(result.shape.mcpServers).toEqual(existing.mcpServers);
    expect(result.shape.marketplaces).toEqual(existing.marketplaces);
    expect(result.shape.switches).toEqual(existing.switches);
    expect(result.shape.other).toEqual(existing.other);
  });

  it('replaces a same-path setting and keeps the others when settings is accepted', () => {
    const source = shape({ other: [{ path: 'theme', value: 'dark' }] });

    const result = compose(source, new Set<Category>(['settings']), none, existing);

    expect(result.shape.other).toEqual([{ path: 'theme', value: 'dark' }, { path: 'zoom', value: 1 }]);
  });

  it('adds a new marketplace to the existing ones and does not repeat one it already holds', () => {
    const source = shape({ marketplaces: [{ source: 'github', repo: 'acme/old' }, { source: 'github', repo: 'acme/new' }] });

    const result = compose(source, new Set<Category>(['plugins']), none, existing);

    expect(result.shape.marketplaces).toEqual([
      { source: 'github', repo: 'acme/old' },
      { source: 'github', repo: 'acme/new' },
    ]);
  });

  it('still names collisions of a re-imported server', () => {
    const source = shape({ mcpServers: [{ name: 'Notion', url: 'https://x.example' }] });

    const result = compose(source, new Set<Category>(['mcp']), managed, existing);

    expect(result.collisions).toEqual([{ name: 'Notion', with: 'bundled' }]);
  });
});

describe('listSource', () => {
  it('lists each category by name through displayName, from the v2 full fixture', () => {
    const source = normalizeProfile(fixture('desktop-profile-v2-full-fixture.json'));

    const listing = listSource(source);

    expect(listing.mcp).toEqual(['Notion', 'Linear']);
    expect(listing.plugins).toEqual(
      expect.arrayContaining(['anthropics/claude-plugins-official', 'anthropics/claude-for-legal'])
    );
    expect(listing.settings).toEqual(expect.arrayContaining(['workspace.organizationInstructions']));
    expect(listing.settings).not.toContain('inference.provider');
    expect(listing.unrecognisedPlugin).toEqual([]);
  });

  it('strips control characters from names and lists unrecognised plugin paths', () => {
    const source = shape({
      mcpServers: [{ name: 'bad\u001bname' }],
      unrecognisedPlugin: ['pluginX'],
      other: [{ path: 'a\u0007b', value: 1 }],
    });

    const listing = listSource(source);

    expect(listing.mcp).toEqual(['badname']);
    expect(listing.unrecognisedPlugin).toEqual(['pluginX']);
    expect(listing.settings).toEqual(['ab']);
  });

  it('composes the v2 full fixture end to end', () => {
    const source = normalizeProfile(fixture('desktop-profile-v2-full-fixture.json'));

    const result = compose(source, new Set(ALL), managed);

    expect(result.collisions).toEqual([{ name: 'Notion', with: 'bundled' }]);
    expect(result.imported.mcp).toEqual(['Linear']);
    expect(result.imported.marketplaces).toHaveLength(2);
    expect(result.shape.hosts).toEqual(['*.corp.example.com', '127.0.0.1']);
  });
});

describe('summarizeNames', () => {
  it('lists every name up to the cap', () => {
    expect(summarizeNames(['a', 'b', 'c'])).toBe('a, b, c');
  });

  it('shows a list one over the cap whole, because "and 1 more" hides a name and saves no space', () => {
    expect(summarizeNames(['a', 'b', 'c', 'd'])).toBe('a, b, c, d');
  });

  it('shows the first names and counts the rest beyond that', () => {
    expect(summarizeNames(['a', 'b', 'c', 'd', 'e'])).toBe('a, b, c and 2 more');
  });

  it('strips control characters from every shown name', () => {
    expect(summarizeNames(['ev\u001bil'])).toBe('evil');
  });
});

describe('summarizeOauthShapes', () => {
  it('counts structured OAuth, the legacy flag and everything else, so the three add up to the list', () => {
    const servers = [
      { name: 'a', oauth: { clientId: 'x' } },
      { name: 'b', oauth: true },
      { name: 'c', oauth: false },
      { name: 'd' },
      'not a record',
      { name: 'e', oauth: { clientId: 'y' } },
    ];

    expect(summarizeOauthShapes(servers)).toEqual({ oauthConfigured: 2, oauthFlagged: 1, noAuth: 3 });
  });

  it('is all zero for an empty list', () => {
    expect(summarizeOauthShapes([])).toEqual({ oauthConfigured: 0, oauthFlagged: 0, noAuth: 0 });
  });
});
