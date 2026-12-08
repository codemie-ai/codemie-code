/**
 * The managed MCP list `connectDesktop` writes, ported from the removed `writeDesktopConfig` tests (the old line is in each title)
 * @group unit
 */
import { describe, it, expect, vi } from 'vitest';
import { join } from 'node:path';
import { logger } from '@/utils/logger.js';
import { DEFAULT_MANAGED_MCP_SERVERS, mapCanonicalToDesktop, mergeManagedMcpServers } from '../desktop.js';
import { CODEMIE_MARKED, GATEWAY_KEY, useConnectHarness } from './desktop-connect.harness.js';

const OAUTH_CONFIG = {
  clientId: 'codemie-mcp-proxy',
  scope: 'openid profile email',
  callbackHost: 'localhost',
  callbackPort: 3118,
  authorizationUrl: 'https://auth.codemie.test/realms/codemie-prod/protocol/openid-connect/auth?kc_idp_hint=epam-oidc&prompt=login',
  tokenUrl: 'https://auth.codemie.test/realms/codemie-prod/protocol/openid-connect/token',
};

// The org catalog reaches the writer through `mapCanonicalToDesktop`, which fills in the CodeMie issuer for a structured
// oauth config that has none.
const DEFAULT_ISSUER = ['https://auth.codemie.lab.epam.com/realms/codemie-prod'];
const withIssuer = <T extends object>(oauth: T): T & { authorizationServer: string[] } => ({ ...oauth, authorizationServer: DEFAULT_ISSUER });

const BUNDLED_ORDER = ['Notion', 'Linear', 'Box', 'Canva', 'Vercel', 'Netlify', 'Miro'];

const canonical = (name: string, url: string, extra: Record<string, unknown> = {}): Record<string, unknown> =>
  ({ name, transport: 'http', url, ...extra });
const downgradeWarned = (spy: ReturnType<typeof vi.spyOn>): boolean =>
  spy.mock.calls.some(([message]) => typeof message === 'string' && /downgrade/i.test(message));

describe('connectDesktop managed MCP list (ported from writeDesktopConfig)', () => {
  const h = useConnectHarness();
  const CODEMIE_ENTRY = { appliedId: 'reuse-id', entries: [{ id: 'reuse-id', name: 'CodeMie Proxy' }] };

  it('creates <uuid>.json and _meta.json with the CodeMie entry when there is no library (:654)', async () => {
    const result = await h.connect();

    expect(result.configPath?.startsWith(h.libDir)).toBe(true);
    expect(result.configPath).toMatch(/[0-9a-f-]{36}\.json$/);
    const config = await h.readJson(result.configPath as string);
    expect(config.inferenceProvider).toBe('gateway');
    expect(config.inferenceGatewayBaseUrl).toBe('http://127.0.0.1:4001');
    expect(config.inferenceGatewayApiKey).toBe(`${GATEWAY_KEY}.claude-desktop`);
    expect(config.inferenceGatewayAuthScheme).toBe('bearer');
    const meta = await h.readJson(h.metaPath) as { appliedId: string; entries: unknown[] };
    expect(meta.entries).toEqual([{ id: meta.appliedId, name: 'CodeMie Proxy' }]);
    expect(result.configPath).toBe(join(h.libDir, `${meta.appliedId}.json`));
  });

  it('writes org MCP servers beside the bundled defaults and records their names for revocation (:1086)', async () => {
    h.fetchCatalog.mockResolvedValue([canonical('sample', 'https://mcp.example.com/mcp/sample', { oauth: true })]);

    await h.connect();

    const names = (await h.writtenServers()).map((s) => s.name);
    expect(names).toContain('sample');
    expect(names).toContain('Notion');
    const { id } = await h.codemieProfile();
    expect((await h.records())[id].managedNames).toEqual(expect.arrayContaining(['sample', 'Notion']));
  });

  it('revokes a managed server removed from the org list on the next run, in the profile and in the marker (:1102)', async () => {
    h.fetchCatalog.mockResolvedValue([canonical('sample', 'https://mcp.example.com/mcp/sample', { oauth: true })]);
    await h.connect();
    h.fetchCatalog.mockResolvedValue([]);

    await h.connect();

    expect((await h.writtenServers()).some((s) => s.name === 'sample')).toBe(false);
    const { id } = await h.codemieProfile();
    expect((await h.records())[id].managedNames).not.toContain('sample');
  });

  it('does not duplicate a public default the org catalog echoes (:1151)', async () => {
    h.fetchCatalog.mockResolvedValue([canonical('Notion', 'https://mcp.notion.com/mcp', { oauth: true })]);

    await h.connect();

    expect((await h.writtenServers()).filter((s) => s.name === 'Notion')).toHaveLength(1);
  });

  it('writes a structured oauth object intact (:1161)', async () => {
    h.fetchCatalog.mockResolvedValue([canonical('onehub_core', 'https://mcp.example.com/mcp/onehub_core', { oauth: { ...OAUTH_CONFIG, audience: 'onehub' } })]);

    await h.connect();

    const onehub = (await h.writtenServers()).find((s) => s.name === 'onehub_core');
    expect(onehub?.oauth).toEqual(withIssuer({ ...OAUTH_CONFIG, audience: 'onehub' }));
  });

  it('writes oauth: true for a legacy auth enum entry (:1178)', async () => {
    h.fetchCatalog.mockResolvedValue([canonical('legacy', 'https://mcp.example.com/mcp/legacy', { auth: 'oauth' })]);

    await h.connect();

    expect((await h.writtenServers()).find((s) => s.name === 'legacy')?.oauth).toBe(true);
  });

  it('resolves an entry that carries no auth at all to oauth: false, as the mapper does (:1189)', async () => {
    h.fetchCatalog.mockResolvedValue([canonical('no_oauth_key', 'https://mcp.internal.test/mcp/no-oauth-key')]);

    await h.connect();

    expect((await h.writtenServers()).find((s) => s.name === 'no_oauth_key')?.oauth).toBe(false);
  });

  it('lets a backend entry replace the bundled default it collides with by name (:1207)', async () => {
    h.fetchCatalog.mockResolvedValue([canonical('notion', 'https://mcp.internal.test/mcp/notion', { oauth: { ...OAUTH_CONFIG } })]);

    await h.connect();

    const notion = (await h.writtenServers()).filter((s) => s.name.toLowerCase() === 'notion');
    expect(notion).toHaveLength(1);
    expect(notion[0].url).toBe('https://mcp.internal.test/mcp/notion');
    expect(notion[0].oauth).toEqual(withIssuer(OAUTH_CONFIG));
  });

  it('lets a backend entry replace the bundled default it collides with by url (:1221)', async () => {
    h.fetchCatalog.mockResolvedValue([canonical('notion_internal', 'https://mcp.notion.com/mcp', { oauth: { ...OAUTH_CONFIG } })]);

    await h.connect();

    const servers = await h.writtenServers();
    expect(servers.filter((s) => s.url === 'https://mcp.notion.com/mcp')).toHaveLength(1);
    expect(servers.some((s) => s.name === 'Notion')).toBe(false);
    expect(servers.find((s) => s.name === 'notion_internal')?.oauth).toEqual(withIssuer(OAUTH_CONFIG));
  });

  it('keeps an org entry that shadowed a bundled default by name when the next fetch fails (:1234)', async () => {
    h.fetchCatalog.mockResolvedValue([canonical('notion', 'https://mcp.internal.corp/notion', { oauth: { ...OAUTH_CONFIG } })]);
    await h.connect();
    h.fetchCatalog.mockResolvedValue(null);

    await h.connect();

    const servers = await h.writtenServers();
    const notion = servers.filter((s) => s.name.toLowerCase() === 'notion');
    expect(notion).toHaveLength(1);
    expect(notion[0].url).toBe('https://mcp.internal.corp/notion');
    expect(notion[0].oauth).toEqual(withIssuer(OAUTH_CONFIG));
    expect(servers.some((s) => s.url === 'https://mcp.notion.com/mcp')).toBe(false);
  });

  it('keeps an org entry that shadowed a bundled default by url when the next fetch fails (:1253)', async () => {
    h.fetchCatalog.mockResolvedValue([canonical('notion_internal', 'https://mcp.notion.com/mcp', { oauth: { ...OAUTH_CONFIG } })]);
    await h.connect();
    h.fetchCatalog.mockResolvedValue(null);

    await h.connect();

    const servers = await h.writtenServers();
    expect(servers.filter((s) => s.url === 'https://mcp.notion.com/mcp')).toHaveLength(1);
    expect(servers.find((s) => s.name === 'notion_internal')?.oauth).toEqual(withIssuer(OAUTH_CONFIG));
    expect(servers.some((s) => s.name === 'Notion')).toBe(false);
  });

  it('still seeds every bundled default, in order, on a first run whose fetch failed (:1268)', async () => {
    h.fetchCatalog.mockResolvedValue(null);

    await h.connect();

    expect((await h.writtenServers()).map((s) => s.name)).toEqual(BUNDLED_ORDER);
  });

  it('keeps user servers with spaces, dots, a managed url, or a bundled default\'s name in another letter case (:1276)', async () => {
    await h.seed(CODEMIE_ENTRY, {
      'reuse-id': {
        managedMcpServers: JSON.stringify([
          { name: 'my server', url: 'https://a.example', transport: 'http' },
          { name: 'corp.tools', url: 'https://mcp.notion.com/mcp', transport: 'http' },
          { name: 'notion', url: 'https://c.example', transport: 'http' },
        ]),
      },
    });

    await h.connect();

    const names = (await h.writtenServers()).map((s) => s.name);
    expect(names).toContain('my server');
    expect(names).toContain('corp.tools');
    expect(names).toContain('notion');
    expect(names).toContain('Notion');
  });

  it('keeps a user server named like a bundled default in another letter case on a reconnect that wrote that default before', async () => {
    await h.seed(CODEMIE_ENTRY, {
      'reuse-id': {
        managedMcpServers: JSON.stringify([{ name: 'notion', url: 'https://c.example', transport: 'http' }]),
      },
    });
    await h.connect();
    await h.connect();

    const names = (await h.writtenServers()).map((s) => s.name);
    expect(names.filter((name) => name === 'notion')).toHaveLength(1);
    expect(names.filter((name) => name === 'Notion')).toHaveLength(1);
  });

  it('forwards a backend entry with no auth verbatim when it collides with a default by url, and warns of the downgrade (:1330)', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    h.fetchCatalog.mockResolvedValue([canonical('notion_internal', 'https://mcp.notion.com/mcp', { auth: 'none' })]);

    await h.connect();

    const notion = (await h.writtenServers()).filter((s) => s.url === 'https://mcp.notion.com/mcp');
    expect(notion).toHaveLength(1);
    expect(notion[0].name).toBe('notion_internal');
    expect(notion[0].oauth).toBe(false);
    expect(downgradeWarned(warn)).toBe(true);
  });

  it('forwards oauth: false verbatim when a backend entry resolves to no auth for the same url (:1359)', async () => {
    h.fetchCatalog.mockResolvedValue([canonical('notion_internal', 'https://mcp.notion.com/mcp', { auth: 'none' })]);

    await h.connect();

    const notion = (await h.writtenServers()).filter((s) => s.url === 'https://mcp.notion.com/mcp');
    expect(notion).toHaveLength(1);
    expect(notion[0].oauth).toBe(false);
  });

  it('writes every colliding backend entry as published, even when a sibling collides by name (:1372)', async () => {
    h.fetchCatalog.mockResolvedValue([
      canonical('Notion', 'https://mcp.internal.test/mcp/notion', { oauth: { ...OAUTH_CONFIG } }),
      canonical('notion_alt', 'https://mcp.notion.com/mcp', { auth: 'none' }),
    ]);

    await h.connect();

    const servers = await h.writtenServers();
    const publicNotion = servers.filter((s) => s.url === 'https://mcp.notion.com/mcp');
    expect(publicNotion).toHaveLength(1);
    expect(publicNotion[0].name).toBe('notion_alt');
    expect(publicNotion[0].oauth).toBe(false);
    expect(servers.find((s) => s.url === 'https://mcp.internal.test/mcp/notion')?.oauth).toEqual(withIssuer(OAUTH_CONFIG));
  });

  it('drops a bundled default that collides by name with a trailing-slash url variant, with no downgrade warning (:1392)', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    h.fetchCatalog.mockResolvedValue([canonical('Notion', 'https://mcp.notion.com/mcp/', { auth: 'none' })]);

    await h.connect();

    const servers = await h.writtenServers();
    const notion = servers.filter((s) => s.name.toLowerCase() === 'notion');
    expect(notion).toHaveLength(1);
    expect(notion[0].url).toBe('https://mcp.notion.com/mcp/');
    expect(notion[0].oauth).toBe(false);
    expect(servers.some((s) => s.url === 'https://mcp.notion.com/mcp')).toBe(false);
    expect(downgradeWarned(warn)).toBe(false);
  });

  it('keeps a previously managed internal server when the backend later reports it without auth (:1424)', async () => {
    h.fetchCatalog.mockResolvedValue([canonical('notion', 'https://mcp.internal.corp/notion', { oauth: { ...OAUTH_CONFIG } })]);
    await h.connect();
    h.fetchCatalog.mockResolvedValue([canonical('notion', 'https://mcp.internal.corp/notion', { oauth: false })]);

    await h.connect();

    const servers = await h.writtenServers();
    const notion = servers.filter((s) => s.name.toLowerCase() === 'notion');
    expect(notion).toHaveLength(1);
    expect(notion[0].url).toBe('https://mcp.internal.corp/notion');
    expect(notion[0].oauth).toBe(false);
    expect(servers.some((s) => s.url === 'https://mcp.notion.com/mcp')).toBe(false);
  });

  it('warns once when a colliding backend entry downgrades a bundled default, without the old per-entry payload (:1448)', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    h.fetchCatalog.mockResolvedValue([canonical('notion_internal', 'https://mcp.notion.com/mcp')]);

    await h.connect();

    const record = warn.mock.calls.find(([message]) => typeof message === 'string' && /downgrade/i.test(message))?.[1] as Record<string, unknown> | undefined;
    expect(record?.oauthDowngradeCount).toBe(1);
  });

  it('logs the managed server count and the defaults an org entry displaced, so a composed list can be read from the daemon log (:1086 diagnostic)', async () => {
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
    h.fetchCatalog.mockResolvedValue([canonical('Notion', 'https://mcp.notion.com/mcp/', { auth: 'none' })]);

    await h.connect();

    const record = info.mock.calls.find(([message]) => typeof message === 'string' && /managed MCP list/i.test(message))?.[1] as Record<string, unknown> | undefined;
    expect(record?.managedMcpServerCount).toBe((await h.writtenServers()).length);
    expect(record?.displacedDefaults).toEqual(['Notion']);
  });

  it('logs how many of the written servers carry structured OAuth, the legacy flag or no auth, counted over the written list', async () => {
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
    h.fetchCatalog.mockResolvedValue([canonical('Notion', 'https://mcp.notion.com/mcp/', { auth: 'none' })]);

    await h.connect();

    const record = info.mock.calls.find(([message]) => typeof message === 'string' && /managed MCP list/i.test(message))?.[1] as Record<string, number> | undefined;
    const written = await h.writtenServers() as { oauth?: unknown }[];
    expect(record?.oauthConfiguredCount).toBe(written.filter((server) => typeof server.oauth === 'object' && server.oauth !== null).length);
    expect(record?.oauthFlaggedCount).toBe(written.filter((server) => server.oauth === true).length);
    expect((record?.oauthConfiguredCount ?? 0) + (record?.oauthFlaggedCount ?? 0) + (record?.noAuthCount ?? 0)).toBe(written.length);
  });

  it('does not warn about a downgrade when a backend entry only reuses a default name at another endpoint (:1464)', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    h.fetchCatalog.mockResolvedValue([canonical('notion', 'https://mcp.internal.corp/notion', { auth: 'none' })]);

    await h.connect();

    expect(downgradeWarned(warn)).toBe(false);
  });

  it('keeps non-colliding bundled defaults, still ordered before org entries (:1601)', async () => {
    h.fetchCatalog.mockResolvedValue([canonical('onehub_core', 'https://mcp.internal.test/mcp/onehub_core', { oauth: { ...OAUTH_CONFIG } })]);

    await h.connect();

    const names = (await h.writtenServers()).map((s) => s.name);
    expect(names.slice(0, 7)).toEqual(BUNDLED_ORDER);
    expect(names[7]).toBe('onehub_core');
  });

  it('connects a vertex-only catalog (:952)', async () => {
    h.fetchModels.mockResolvedValue([
      { id: 'claude-sonnet-4-5-vertex', isRouter: false },
      { id: 'claude-sonnet-4-6-vertex', isRouter: false },
    ]);

    const result = await h.connect();

    expect((await h.readJson(result.configPath as string)).inferenceProvider).toBe('gateway');
  });

  it('keeps an MCP server the user added to the CodeMie profile, beside the defaults (:846)', async () => {
    const userServer = { name: 'teamtools', url: 'https://tools.example.com/mcp', transport: 'http', oauth: false };
    await h.seed(CODEMIE_ENTRY, { 'reuse-id': { ...CODEMIE_MARKED, managedMcpServers: JSON.stringify([userServer]) } });

    await h.connect();

    const servers = await h.writtenServers();
    expect(servers).toContainEqual(userServer);
    expect(servers.some((s) => s.name === 'Notion')).toBe(true);
  });
});

describe('mergeManagedMcpServers contracts the old log payloads carried (:1486-1583)', () => {
  const entry = (name: string, url: string, extra: Record<string, unknown> = {}): ReturnType<typeof mapCanonicalToDesktop>[number] =>
    mapCanonicalToDesktop([{ name, transport: 'http', url, ...extra } as never])[0];

  it('reports the displaced default for a name-only collision, and no downgrade (:1528)', () => {
    const result = mergeManagedMcpServers(DEFAULT_MANAGED_MCP_SERVERS, [entry('notion', 'https://mcp.internal.test/mcp/notion', { oauth: { ...OAUTH_CONFIG } })]);

    expect(result.displacedDefaults).toEqual(['Notion']);
    expect(result.oauthDowngrades).toEqual([]);
  });

  it('reports the displaced default for the trailing-slash url variant (:1557)', () => {
    const result = mergeManagedMcpServers(DEFAULT_MANAGED_MCP_SERVERS, [entry('Notion', 'https://mcp.notion.com/mcp/', { auth: 'none' })]);

    expect(result.displacedDefaults).toEqual(['Notion']);
    expect(result.managed.some((e) => e.url === 'https://mcp.notion.com/mcp')).toBe(false);
  });

  it('reports no displaced default when the org catalog collides with nothing (:1583)', () => {
    const result = mergeManagedMcpServers(DEFAULT_MANAGED_MCP_SERVERS, [entry('onehub_core', 'https://mcp.internal.test/mcp/onehub_core', { oauth: { ...OAUTH_CONFIG } })]);

    expect(result.displacedDefaults).toEqual([]);
    expect(result.managed.map((e) => e.name).slice(0, 7)).toEqual(BUNDLED_ORDER);
  });

  it('names one downgrade, with the default, the backend entry and its url, for a colliding no-auth entry (:1448, :1486)', () => {
    const result = mergeManagedMcpServers(DEFAULT_MANAGED_MCP_SERVERS, [entry('notion_internal', 'https://mcp.notion.com/mcp', { auth: 'none' })]);

    expect(result.oauthDowngrades).toEqual([{ defaultName: 'Notion', backendName: 'notion_internal', url: 'https://mcp.notion.com/mcp' }]);
  });

  it('names no downgrade when a backend entry only reuses a default name at another endpoint (:1464)', () => {
    const result = mergeManagedMcpServers(DEFAULT_MANAGED_MCP_SERVERS, [entry('notion', 'https://mcp.internal.corp/notion', { auth: 'none' })]);

    expect(result.oauthDowngrades).toEqual([]);
  });

  it('forwards an entry whose oauth key is omitted without inventing one (:1189, courier contract)', () => {
    const result = mergeManagedMcpServers([], [{ name: 'no_oauth_key', url: 'https://mcp.internal.test/mcp/no-oauth-key', transport: 'http' }]);

    expect('oauth' in result.managed[0]).toBe(false);
  });
});
