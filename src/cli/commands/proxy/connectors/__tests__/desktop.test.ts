/**
 * Desktop connector tests
 * @group unit
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { homedir, tmpdir } from 'os';
import { isAbsolute, join } from 'path';
import { writeFile, readFile, mkdir, rm, lstat, readdir, symlink, chmod } from 'fs/promises';
import { existsSync } from 'fs';

// A path whose file is deleted on its next lstat, before the call goes through.
const lstatRemoves = vi.hoisted(() => ({ path: undefined as string | undefined }));
// A rename onto `target` fails once `skip` earlier renames onto it have gone through (a crash between two state writes).
const renameFault = vi.hoisted(() => ({ target: undefined as string | undefined, skip: 0 }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    rename: async (from: Parameters<typeof actual.rename>[0], to: Parameters<typeof actual.rename>[1]) => {
      if (renameFault.target !== undefined && String(to) === renameFault.target) {
        if (renameFault.skip > 0) {
          renameFault.skip -= 1;
        } else {
          renameFault.target = undefined;
          throw new Error('injected: crash before the managed-state commit');
        }
      }
      return actual.rename(from, to);
    },
    lstat: async (p: Parameters<typeof actual.lstat>[0], ...rest: unknown[]) => {
      if (lstatRemoves.path !== undefined && String(p) === lstatRemoves.path) {
        lstatRemoves.path = undefined;
        await actual.rm(String(p), { force: true });
      }
      return (actual.lstat as (...a: unknown[]) => unknown)(p, ...rest);
    },
  };
});

import { logger } from '@/utils/logger.js';
import { getClaudeDesktopManagedSettingsPath } from '@/telemetry/clients/claude-desktop/claude-desktop.paths.js';
import {
  isDesktopPointedAtLocalProxy,
  readDesktopGatewayConfig,
} from '@/telemetry/clients/claude-desktop/claude-desktop.gateway.js';

import {
  buildGatewayConfig,
  cloneManagedEntry,
  CODEMIE_DESKTOP_CONFIG_NAME,
  getCodeMieDesktopConfigPath,
  resolveCodeMieDesktopConfig,
  DEFAULT_MANAGED_MCP_SERVERS,
  describeManagedSettingsOverride,
  type DesktopModel,
  fetchClaudeModels,
  getDesktopBaseDir,
  getDesktopConfigPath,
  getManagedMcpStatePath,
  isCodeMieOwnedDesktopEntry,
  type ManagedMcpServerEntry,
  mapCanonicalToDesktop,
  mergeManagedMcpServers,
  moveDesktopToNamedKey,
  readCodeMieDesktopGateway,
  readDesktopGateway,
  reconcileManagedMcpServers,
  removeDesktopConfig,
  resolveDesktopOAuth,
  selectDesktopClaudeModels,
  selectPreferredClaudeModels,
  summarizeManagedOauthShapes,
  writeDesktopConfig,
} from '../desktop.js';

const LOOPBACK_GATEWAY_CONFIG = JSON.stringify({
  inferenceProvider: 'gateway',
  inferenceGatewayBaseUrl: 'http://127.0.0.1:4001',
  inferenceGatewayApiKey: 'codemie-proxy',
});

interface ManagedRecordOnDisk {
  managedNames: string[];
  fingerprints: Record<string, string>;
  pendingFingerprints?: Record<string, string>;
}

/** The per-config records of the managed-MCP state file. */
async function readManagedRecords(statePath: string): Promise<Record<string, ManagedRecordOnDisk>> {
  return (JSON.parse(await readFile(statePath, 'utf-8')) as { configs: Record<string, ManagedRecordOnDisk> }).configs;
}

/** The one record of a state file that holds a single config. */
async function readOnlyManagedRecord(statePath: string): Promise<ManagedRecordOnDisk> {
  const records = Object.values(await readManagedRecords(statePath));
  expect(records).toHaveLength(1);
  return records[0];
}

const ids = (models: DesktopModel[]) => models.map((model) => model.id);

const selectDesktopIds = (available: string[]) =>
  ids(selectDesktopClaudeModels(available.map((id) => ({ id, isRouter: false }))));

// Mirrors the real gateway response shape — includes vertex/non-claude/dated
// variants so we exercise the filter and resolver logic together.
const MODEL_LIST_RESPONSE = {
  data: [
    { id: 'claude-sonnet-4-5-20250929' },
    { id: 'claude-4-5-sonnet' },
    { id: 'claude-sonnet-4-6' },
    { id: 'claude-sonnet-4-6-vertex' },
    { id: 'claude-opus-4-5-20251101' },
    { id: 'claude-opus-4-6-20260205' },
    { id: 'claude-opus-4-6-vertex' },
    { id: 'claude-opus-4-7' },
    { id: 'claude-haiku-4-5-20251001' },
    { id: 'gpt-5' },
    { id: 'codemie' },
  ],
};

// Mirrors the backend's structured oauth payload for EPMCDME-14072.
const OAUTH_CONFIG = {
  clientId: 'codemie-mcp-proxy',
  scope: 'openid profile email',
  callbackHost: 'localhost',
  callbackPort: 3118,
  authorizationUrl: 'https://auth.codemie.test/realms/codemie-prod/protocol/openid-connect/auth?kc_idp_hint=epam-oidc&prompt=login',
  tokenUrl: 'https://auth.codemie.test/realms/codemie-prod/protocol/openid-connect/token',
};

// OAUTH_CONFIG mirrors a backend payload that predates `authorizationServer`,
// so resolveDesktopOAuth fills the gap with its built-in CodeMie issuer. Every
// expectation built from that fixture has to account for the injected default.
const DEFAULT_ISSUER = ['https://auth.codemie.lab.epam.com/realms/codemie-prod'];

function withDefaultIssuer<T extends object>(oauth: T): T & { authorizationServer: string[] } {
  return { ...oauth, authorizationServer: DEFAULT_ISSUER };
}

describe('buildGatewayConfig', () => {
  it('returns correct gateway config shape', () => {
    expect(buildGatewayConfig('http://localhost:4001', 'codemie-proxy')).toEqual({
      inferenceProvider: 'gateway',
      inferenceGatewayBaseUrl: 'http://localhost:4001',
      inferenceGatewayApiKey: 'codemie-proxy',
      inferenceGatewayAuthScheme: 'bearer',
      inferenceCredentialKind: 'static',
    });
  });
});

describe('getDesktopBaseDir', () => {
  const originalPlatform = process.platform;
  const originalLocalAppData = process.env.LOCALAPPDATA;
  const originalXdgConfigHome = process.env.XDG_CONFIG_HOME;

  function simulatePlatform(value: string): void {
    Object.defineProperty(process, 'platform', { value, configurable: true });
  }

  function restoreEnv(key: string, value: string | undefined): void {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  afterEach(() => {
    simulatePlatform(originalPlatform);
    restoreEnv('LOCALAPPDATA', originalLocalAppData);
    restoreEnv('XDG_CONFIG_HOME', originalXdgConfigHome);
  });

  it('points to Claude-3p on the current platform', () => {
    const dir = getDesktopBaseDir();
    expect(dir).toMatch(/Claude-3p$/);
  });

  it('uses LOCALAPPDATA on windows (simulated)', () => {
    simulatePlatform('win32');
    process.env.LOCALAPPDATA = 'C:\\Users\\test\\AppData\\Local';
    expect(getDesktopBaseDir()).toBe(join('C:\\Users\\test\\AppData\\Local', 'Claude-3p'));
  });

  it('uses XDG_CONFIG_HOME on linux (simulated)', () => {
    simulatePlatform('linux');
    process.env.XDG_CONFIG_HOME = join(tmpdir(), 'xdg-config');
    expect(getDesktopBaseDir()).toBe(join(tmpdir(), 'xdg-config', 'Claude-3p'));
  });

  it('falls back to ~/.config on linux when XDG_CONFIG_HOME is unset (simulated)', () => {
    simulatePlatform('linux');
    delete process.env.XDG_CONFIG_HOME;
    expect(getDesktopBaseDir()).toBe(join(homedir(), '.config', 'Claude-3p'));
  });

  // The XDG spec treats an empty value as unset, and requires absolute paths;
  // Electron does the same. Without this, join('', 'Claude-3p') yields the
  // relative path 'Claude-3p' and the gateway key lands in the current
  // directory instead of Claude Desktop's config library.
  it.each([
    ['empty', ''],
    ['relative', '.config'],
    ['relative with a leading dot-slash', './config'],
  ])('ignores a %s XDG_CONFIG_HOME on linux (simulated)', (_label, value) => {
    simulatePlatform('linux');
    process.env.XDG_CONFIG_HOME = value;
    expect(getDesktopBaseDir()).toBe(join(homedir(), '.config', 'Claude-3p'));
  });

  it('never returns a relative base dir on linux, whatever XDG_CONFIG_HOME holds (simulated)', () => {
    simulatePlatform('linux');
    for (const value of ['', ' ', '.', '..', 'relative/path', './x']) {
      process.env.XDG_CONFIG_HOME = value;
      expect(isAbsolute(getDesktopBaseDir())).toBe(true);
    }
  });

  it('still throws on a platform Claude Desktop does not ship for (simulated)', () => {
    simulatePlatform('freebsd');
    expect(() => getDesktopBaseDir()).toThrow('not supported on platform');
  });
});

describe('describeManagedSettingsOverride', () => {
  const originalPlatform = process.platform;

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
  });

  it('resolves the managed settings file on linux', () => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    expect(getClaudeDesktopManagedSettingsPath()).toBe('/etc/claude-desktop/managed-settings.json');
  });

  it.each(['darwin', 'win32'])('reports no plain-file managed source on %s', (platform) => {
    Object.defineProperty(process, 'platform', { value: platform, configurable: true });
    expect(getClaudeDesktopManagedSettingsPath()).toBeNull();
  });

  it('returns null when the platform has no plain-file managed source', () => {
    expect(describeManagedSettingsOverride(null)).toBeNull();
  });

  it('returns null when the managed settings file does not exist', () => {
    expect(describeManagedSettingsOverride(join(tmpdir(), 'codemie-no-such-managed-settings.json')))
      .toBeNull();
  });

  it('names the file when it exists, because managed settings override local config', async () => {
    const dir = join(tmpdir(), `codemie-managed-settings-${Date.now()}`);
    await mkdir(dir, { recursive: true });
    const file = join(dir, 'managed-settings.json');
    await writeFile(file, '{}');
    try {
      const message = describeManagedSettingsOverride(file);
      expect(message).toContain(file);
      expect(message).toMatch(/may have no effect/i);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('fetchClaudeModels', () => {
  let originalFetch: typeof globalThis.fetch;
  beforeEach(() => { originalFetch = globalThis.fetch; });
  afterEach(() => { globalThis.fetch = originalFetch; });

  const mkHeaders = (ct: string) => ({ get: (h: string) => h === 'content-type' ? ct : null });

  it('returns Claude family ids and excludes vertex / non-claude entries', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      headers: mkHeaders('application/json'),
      json: async () => [
        { base_name: 'claude-sonnet-4-5-20250929' },
        { base_name: 'claude-4-5-sonnet' },
        { base_name: 'claude-sonnet-5' },
        { base_name: 'claude-sonnet-4-6' },
        { base_name: 'claude-opus-4-5-20251101' },
        { base_name: 'claude-opus-4-6-20260205' },
        { base_name: 'claude-opus-4-7' },
        { base_name: 'claude-opus-4-8' },
        { base_name: 'claude-opus-5' },
        { base_name: 'claude-haiku-4-5-20251001' },
        { base_name: 'claude-opus-4-6-vertex' },
        { base_name: 'gpt-5.5-2026-04-24' },
      ],
    }) as unknown as typeof globalThis.fetch;

    const models = await fetchClaudeModels('http://127.0.0.1:4001', 'codemie-proxy');
    expect(ids(models)).toEqual([
      'claude-sonnet-4-5-20250929',
      'claude-4-5-sonnet',
      'claude-sonnet-5',
      'claude-sonnet-4-6',
      'claude-opus-4-5-20251101',
      'claude-opus-4-6-20260205',
      'claude-opus-4-7',
      'claude-opus-4-8',
      'claude-opus-5',
      'claude-haiku-4-5-20251001',
    ]);
  });

  it('sends Authorization Bearer header with the gateway key', async () => {
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true, headers: mkHeaders('application/json'), json: async () => ({ data: [] }) });
    globalThis.fetch = fetchSpy as unknown as typeof globalThis.fetch;

    await fetchClaudeModels('http://127.0.0.1:4001', 'my-key');
    const [, init] = fetchSpy.mock.calls[0];
    expect(init.headers.Authorization).toBe('Bearer my-key');
  });

  it('omits project_id when no project is given', async () => {
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true, headers: mkHeaders('application/json'), json: async () => [] });
    globalThis.fetch = fetchSpy as unknown as typeof globalThis.fetch;

    await fetchClaudeModels('http://127.0.0.1:4001', 'my-key');
    const url = new URL(String(fetchSpy.mock.calls[0][0]));
    expect(url.pathname).toBe('/v1/llm_models');
    expect(url.searchParams.get('include_all')).toBe('true');
    expect(url.searchParams.has('project_id')).toBe(false);
  });

  it('narrows discovery to the profile project via project_id', async () => {
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true, headers: mkHeaders('application/json'), json: async () => [] });
    globalThis.fetch = fetchSpy as unknown as typeof globalThis.fetch;

    await fetchClaudeModels('http://127.0.0.1:4001', 'my-key', 'demo project&x=1');
    const url = new URL(String(fetchSpy.mock.calls[0][0]));
    expect(url.searchParams.get('include_all')).toBe('true');
    expect(url.searchParams.get('project_id')).toBe('demo project&x=1');
  });

  it('names the project when the backend does not find it', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false, status: 404, statusText: 'Not Found', headers: mkHeaders('application/json'),
    }) as unknown as typeof globalThis.fetch;

    await expect(fetchClaudeModels('http://127.0.0.1:4001', 'k', 'gone-project'))
      .rejects.toThrow(/project "gone-project" was not found/);
  });

  it('throws when fetch fails', async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new Error('network down')) as any;
    await expect(fetchClaudeModels('http://127.0.0.1:4001', 'codemie-proxy'))
      .rejects.toThrow('Local proxy model discovery could not reach');
  });

  it('returns null when the proxy upstream returns 5xx', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
      headers: mkHeaders('application/json'),
      json: async () => ({ data: [] }),
    }) as unknown as typeof globalThis.fetch;

    expect(await fetchClaudeModels('http://127.0.0.1:4001', 'codemie-proxy')).toBeNull();
  });

  it('throws when response is not ok', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({ ok: false, json: async () => ({}) }) as any;
    await expect(fetchClaudeModels('http://127.0.0.1:4001', 'codemie-proxy'))
      .rejects.toThrow('Local proxy model discovery failed');
  });

  it('returns vertex Claude ids when the catalog is vertex-only', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      headers: mkHeaders('application/json'),
      json: async () => [
        { base_name: 'gemini-2.5-flash' },
        { base_name: 'claude-sonnet-4-5-vertex' },
        { base_name: 'claude-sonnet-4-6-vertex' },
      ],
    }) as unknown as typeof globalThis.fetch;

    const models = await fetchClaudeModels('http://127.0.0.1:4001', 'codemie-proxy');
    expect(ids(models)).toEqual([
      'claude-sonnet-4-5-vertex',
      'claude-sonnet-4-6-vertex',
    ]);
  });

  it('prefers non-vertex Claude ids when both canonical and vertex entries exist', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      headers: mkHeaders('application/json'),
      json: async () => [
        { base_name: 'claude-sonnet-4-6' },
        { base_name: 'claude-sonnet-4-6-vertex' },
        { base_name: 'claude-opus-4-6-vertex' },
      ],
    }) as unknown as typeof globalThis.fetch;

    const models = await fetchClaudeModels('http://127.0.0.1:4001', 'codemie-proxy');
    expect(ids(models)).toEqual(['claude-sonnet-4-6']);
  });

  it('throws ConfigurationError with re-auth message when response is HTML (Keycloak redirect)', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      headers: mkHeaders('text/html; charset=utf-8'),
      json: async () => { throw new SyntaxError('Unexpected token '<''); },
    }) as unknown as typeof globalThis.fetch;

    await expect(fetchClaudeModels('http://127.0.0.1:4001', 'codemie-proxy'))
      .rejects.toThrow('SSO session may have expired');
  });

  it('throws ConfigurationError when response content-type is plain text (not JSON)', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      headers: mkHeaders('text/plain; charset=utf-8'),
      json: async () => { throw new SyntaxError('not json'); },
    }) as unknown as typeof globalThis.fetch;

    await expect(fetchClaudeModels('http://127.0.0.1:4001', 'codemie-proxy'))
      .rejects.toThrow('SSO session may have expired');
  });

  it('returns models when content-type is application/json (regression)', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      headers: mkHeaders('application/json; charset=utf-8'),
      json: async () => ({ data: [{ id: 'claude-sonnet-4-6' }] }),
    }) as unknown as typeof globalThis.fetch;

    const models = await fetchClaudeModels('http://127.0.0.1:4001', 'codemie-proxy');
    expect(ids(models)).toContain('claude-sonnet-4-6');
  });
});

describe('selectPreferredClaudeModels', () => {
  const available = [
    'claude-sonnet-4-5-20250929',
    'claude-4-5-sonnet',
    'claude-sonnet-4-6',
    'claude-opus-4-5-20251101',
    'claude-opus-4-6-20260205',
    'claude-opus-4-7',
    'claude-haiku-4-5-20251001',
  ];

  it('returns exact matches when present and dated fallbacks otherwise', () => {
    expect(selectPreferredClaudeModels(available)).toEqual([
      'claude-opus-4-7', // exact
      'claude-opus-4-6-20260205', // dated fallback
      'claude-sonnet-4-6', // exact
      'claude-haiku-4-5-20251001', // dated fallback
        ]);
  });

  it('preserves the order of the preferred list', () => {
    const result = selectPreferredClaudeModels(available, ['claude-haiku-4-5', 'claude-opus-4-7']);
    expect(result).toEqual(['claude-haiku-4-5-20251001', 'claude-opus-4-7']);
  });

  it('drops preferred entries with no match', () => {
    expect(selectPreferredClaudeModels(['claude-opus-4-7'], ['claude-opus-4-7', 'claude-imaginary-9-9']))
      .toEqual(['claude-opus-4-7']);
  });

  it('picks the latest dated variant when multiple exist', () => {
    expect(selectPreferredClaudeModels(
      ['claude-opus-4-6-20260101', 'claude-opus-4-6-20260205'],
      ['claude-opus-4-6']
    )).toEqual(['claude-opus-4-6-20260205']);
  });

  it('falls back to the vertex suffix when canonical and dated variants are absent', () => {
    expect(selectPreferredClaudeModels(
      ['claude-sonnet-4-5-vertex', 'claude-sonnet-4-6-vertex'],
      ['claude-sonnet-4-6']
    )).toEqual(['claude-sonnet-4-6-vertex']);
  });

  // A tenant whose catalog names Claude models version-first (version before
  // family), authored fresh here — never the root sample file.
  const VERSION_FIRST_CLAUDE_FIXTURE = ['claude-5-opus', 'claude-4-5-haiku', 'claude-4-6-sonnet'];

  it('resolves version-first Claude names for every preferred family', () => {
    const resolved = selectPreferredClaudeModels(VERSION_FIRST_CLAUDE_FIXTURE);
    expect(resolved).toContain('claude-5-opus');
    expect(resolved).toContain('claude-4-5-haiku');
    expect(resolved).toContain('claude-4-6-sonnet');
  });

  it('omits a preferred family with no match and still resolves the rest', () => {
    const resolved = selectPreferredClaudeModels(['claude-4-6-sonnet']);
    expect(resolved).toEqual(['claude-4-6-sonnet']);
  });

  it('never resolves a github-copilot-claude-* deployment', () => {
    const resolved = selectPreferredClaudeModels(['github-copilot-claude-sonnet-4-5']);
    expect(resolved).toEqual([]);
  });

  it('does not log a reordered match as missing', () => {
    const infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => {});
    try {
      const resolved = selectPreferredClaudeModels(VERSION_FIRST_CLAUDE_FIXTURE);
      expect(resolved).toContain('claude-5-opus');
      const record = infoSpy.mock.calls.find(
        ([message]) => typeof message === 'string' && message.includes('Preferred Claude model selection completed'),
      )?.[1] as any;
      expect(record).toBeDefined();
      expect(record.missingPreferredModels).not.toContain('claude-opus-5');
    } finally {
      infoSpy.mockRestore();
    }
  });
});

describe('selectDesktopClaudeModels', () => {
  it('puts Opus 5.5, Sonnet 5.5 and Haiku 5.5 first, then every other model', () => {
    const result = selectDesktopIds([
      'claude-sonnet-5',
      'claude-sonnet-5-5',
      'claude-opus-5',
      'claude-opus-5-5',
      'claude-haiku-4-5-20251001',
      'claude-haiku-5-5',
    ]);
    expect(result).toEqual([
      'claude-opus-5-5',
      'claude-sonnet-5-5',
      'claude-haiku-5-5',
      'claude-sonnet-5',
      'claude-opus-5',
      'claude-haiku-4-5-20251001',
    ]);
  });

  it('puts the highest-priority Haiku first', () => {
    const result = selectDesktopIds([
      'claude-haiku-4-5-20251001',
      'claude-haiku-5-5',
    ]);
    expect(result).toEqual(['claude-haiku-5-5', 'claude-haiku-4-5-20251001']);
  });

  it('puts Opus 4.8 first when the gateway serves it', () => {
    const result = selectDesktopIds([
      'claude-sonnet-4-6',
      'claude-opus-4-8',
      'claude-opus-4-7',
      'claude-opus-4-6-20260205',
      'claude-haiku-4-5-20251001',
    ]);
    expect(result).toEqual([
      'claude-opus-4-8',
      'claude-sonnet-4-6',
      'claude-haiku-4-5-20251001',
      'claude-opus-4-7',
      'claude-opus-4-6-20260205',
    ]);
  });

  it('puts the highest available opus first when 4.8 is absent', () => {
    const result = selectDesktopIds([
      'claude-sonnet-4-6',
      'claude-opus-4-7',
      'claude-opus-4-6-20260205',
      'claude-haiku-4-5-20251001',
    ]);
    expect(result).toEqual([
      'claude-opus-4-7',
      'claude-sonnet-4-6',
      'claude-haiku-4-5-20251001',
      'claude-opus-4-6-20260205',
    ]);
  });

  it('uses the next opus down when only 4.6 is available', () => {
    expect(selectDesktopIds(['claude-opus-4-6-20260205']))
      .toEqual(['claude-opus-4-6-20260205']);
  });

  it('puts a dated Opus 4.8 before older canonical opus ids', () => {
    expect(selectDesktopIds([
      'claude-opus-4-8-20260601',
      'claude-opus-4-7',
    ])).toEqual(['claude-opus-4-8-20260601', 'claude-opus-4-7']);
  });

  it('returns no opus entry when the gateway serves none', () => {
    expect(selectDesktopIds(['claude-sonnet-4-6', 'claude-haiku-4-5-20251001']))
      .toEqual(['claude-sonnet-4-6', 'claude-haiku-4-5-20251001']);
  });

  it('keeps unlisted and version-first ids at the end in catalog order', () => {
    expect(selectDesktopIds([
      'claude-opus-4-5',
      'claude-4-5-sonnet',
      'claude-sonnet-4-6',
      'claude-3-haiku-20240307',
    ])).toEqual([
      'claude-sonnet-4-6',
      'claude-opus-4-5',
      'claude-4-5-sonnet',
      'claude-3-haiku-20240307',
    ]);
  });

  it('puts routers between the curated pick and the other models', () => {
    expect(ids(selectDesktopClaudeModels([
      { id: 'claude-opus-5', isRouter: false },
      { id: 'claude-router-standard', isRouter: true },
      { id: 'claude-opus-5-5', isRouter: false },
    ]))).toEqual(['claude-opus-5-5', 'claude-router-standard', 'claude-opus-5']);
  });

  it('starts with the routers when no model matches the curated set', () => {
    expect(ids(selectDesktopClaudeModels([
      { id: 'claude-opus-4-5', isRouter: false },
      { id: 'claude-router-standard', isRouter: true },
    ]))).toEqual(['claude-router-standard', 'claude-opus-4-5']);
  });

  it('returns an empty list for an empty catalog', () => {
    expect(selectDesktopClaudeModels([])).toEqual([]);
  });
});

describe('writeDesktopConfig', () => {
  let baseDir: string;
  let libDir: string;
  let metaPath: string;
  let statePath: string;
  let originalFetch: typeof globalThis.fetch;

  beforeEach(async () => {
    baseDir = join(tmpdir(), `desktop-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    libDir = join(baseDir, 'configLibrary');
    metaPath = join(libDir, '_meta.json');
    statePath = join(baseDir, 'managed-state.json');
    await rm(baseDir, { recursive: true, force: true });
    originalFetch = globalThis.fetch;
    // Default: stub fetch to return our model list so writeDesktopConfig can check the catalog.
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      headers: { get: (h: string) => h === 'content-type' ? 'application/json' : null },
      json: async () => MODEL_LIST_RESPONSE,
    }) as unknown as typeof globalThis.fetch;
  });

  afterEach(() => { globalThis.fetch = originalFetch; });

  it('creates configLibrary/<UUID>.json + _meta.json when no existing config', async () => {
    const { configPath: written } = await writeDesktopConfig('http://localhost:4001', 'codemie-proxy', baseDir, [], statePath);
    expect(existsSync(libDir)).toBe(true);
    expect(existsSync(metaPath)).toBe(true);
    expect(written.startsWith(libDir)).toBe(true);
    expect(written).toMatch(/[0-9a-f-]{36}\.json$/);

    const config = JSON.parse(await readFile(written, 'utf-8'));
    expect(config.inferenceProvider).toBe('gateway');
    expect(config.inferenceGatewayBaseUrl).toBe('http://localhost:4001');
    expect(config.inferenceGatewayApiKey).toBe('codemie-proxy.claude-desktop');
    expect(config.inferenceGatewayAuthScheme).toBe('bearer');

    const meta = JSON.parse(await readFile(metaPath, 'utf-8'));
    expect(meta.appliedId).toBeDefined();
    expect(meta.entries).toEqual([{ id: meta.appliedId, name: 'CodeMie Proxy' }]);
    expect(written).toBe(join(libDir, `${meta.appliedId}.json`));
  });

  it('checks the profile project\'s models and leaves the list to Desktop discovery', async () => {
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      headers: { get: () => 'application/json' },
      json: async () => [{ base_name: 'claude-router-standard' }, { base_name: 'claude-router-premium' }],
    });
    globalThis.fetch = fetchSpy as unknown as typeof globalThis.fetch;

    const { configPath: written } = await writeDesktopConfig(
      'http://127.0.0.1:4001', 'codemie-proxy', baseDir, [], statePath, 'router-demo'
    );
    expect(new URL(String(fetchSpy.mock.calls[0][0])).searchParams.get('project_id')).toBe('router-demo');
    const config = JSON.parse(await readFile(written, 'utf-8'));
    // Desktop asks the proxy's GET /v1/models on every start instead of reading a fixed list.
    expect(config.inferenceModels).toBeUndefined();
    expect(config.modelDiscoveryEnabled).toBe(true);
  });

  it('explains when the profile project allows no Claude models', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      headers: { get: () => 'application/json' },
      json: async () => [{ base_name: 'grok-4-6' }],
    }) as unknown as typeof globalThis.fetch;

    await expect(writeDesktopConfig('http://127.0.0.1:4001', 'k', baseDir, [], statePath, 'no-claude'))
      .rejects.toThrow(/Project "no-claude" does not allow any Claude models/);
  });

  it('connects a project whose Claude models match none of the curated set', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      headers: { get: () => 'application/json' },
      json: async () => [{ base_name: 'claude-opus-4-5-20251101' }, { base_name: 'claude-3-haiku-20240307' }],
    }) as unknown as typeof globalThis.fetch;

    const { configPath: written } = await writeDesktopConfig('http://127.0.0.1:4001', 'k', baseDir, [], statePath, 'legacy-claude');
    const config = JSON.parse(await readFile(written, 'utf-8'));
    expect(config.modelDiscoveryEnabled).toBe(true);
  });

  it('still writes the config when the upstream model catalog fails', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
      headers: { get: () => 'application/json' },
    }) as unknown as typeof globalThis.fetch;

    const { configPath: written } = await writeDesktopConfig('http://127.0.0.1:4001', 'k', baseDir, [], statePath, 'p1');
    const config = JSON.parse(await readFile(written, 'utf-8'));
    expect(config.modelDiscoveryEnabled).toBe(true);
  });

  it('appends and activates a CodeMie Proxy entry when the applied entry has no file', async () => {
    const existingId = 'existing-uuid-1234';
    await mkdir(libDir, { recursive: true });
    await writeFile(metaPath, JSON.stringify({
      appliedId: existingId,
      entries: [{ id: existingId, name: 'Default' }],
    }), 'utf-8');

    const result = await writeDesktopConfig('http://localhost:4001', 'codemie-proxy', baseDir, [], statePath);

    const meta = JSON.parse(await readFile(metaPath, 'utf-8'));
    expect(meta.appliedId).toMatch(/^[0-9a-f-]{36}$/);
    expect(meta.entries).toEqual([
      { id: existingId, name: 'Default' },
      { id: meta.appliedId, name: 'CodeMie Proxy' },
    ]);
    expect(result).toEqual({ configPath: join(libDir, `${meta.appliedId}.json`), activated: true, switchedFrom: 'Default' });
    expect(existsSync(join(libDir, `${existingId}.json`))).toBe(false);
  });

  it('keeps the name of an applied entry that already points at the local proxy', async () => {
    const existingId = 'renamed-codemie';
    await mkdir(libDir, { recursive: true });
    await writeFile(metaPath, JSON.stringify({
      appliedId: existingId,
      entries: [{ id: existingId, name: 'Default' }],
    }), 'utf-8');
    await writeFile(join(libDir, `${existingId}.json`), LOOPBACK_GATEWAY_CONFIG, 'utf-8');

    const result = await writeDesktopConfig('http://localhost:4001', 'codemie-proxy', baseDir, [], statePath);

    expect(result).toEqual({ configPath: join(libDir, `${existingId}.json`), activated: false });
    const meta = JSON.parse(await readFile(metaPath, 'utf-8'));
    expect(meta).toEqual({ appliedId: existingId, entries: [{ id: existingId, name: 'Default' }] });
  });

  it('writes the entry the connect gate resolved, even when this key would not pick the applied one', async () => {
    const otherDaemonConfig = JSON.stringify({
      inferenceProvider: 'gateway',
      inferenceGatewayBaseUrl: 'http://127.0.0.1:4001',
      inferenceGatewayApiKey: 'another-daemon-key',
    });
    await mkdir(libDir, { recursive: true });
    await writeFile(metaPath, JSON.stringify({ appliedId: 'm', entries: [{ id: 'm', name: 'Default' }] }), 'utf-8');
    await writeFile(join(libDir, 'm.json'), otherDaemonConfig, 'utf-8');
    const gatePath = join(libDir, 'gate-resolved.json');

    const result = await writeDesktopConfig(
      'http://127.0.0.1:4001', 'codemie-proxy', baseDir, [], statePath, undefined, gatePath
    );

    expect(result).toEqual({ configPath: gatePath, activated: true, switchedFrom: 'Default' });
    expect(await readFile(join(libDir, 'm.json'), 'utf-8')).toBe(otherDaemonConfig);
    expect(JSON.parse(await readFile(metaPath, 'utf-8'))).toEqual({
      appliedId: 'gate-resolved',
      entries: [{ id: 'm', name: 'Default' }, { id: 'gate-resolved', name: 'CodeMie Proxy' }],
    });
  });

  describe('while another config is applied', () => {
    const CODEMIE_ID = 'codemie-c';
    const OTHER_ID = 'qa-other';
    const OTHER_CONFIG = JSON.stringify({
      inferenceProvider: 'gateway',
      inferenceGatewayBaseUrl: 'https://qa-gateway.example.com',
      inferenceGatewayApiKey: 'qa-key',
    }, null, 2);
    const USER_SERVER = { name: 'teamtools', url: 'https://tools.example.com/mcp', transport: 'http', oauth: false };

    beforeEach(async () => {
      await mkdir(libDir, { recursive: true });
      await writeFile(metaPath, JSON.stringify({
        appliedId: OTHER_ID,
        entries: [{ id: CODEMIE_ID, name: 'CodeMie Proxy' }, { id: OTHER_ID, name: 'QA Other Gateway' }],
        extra: 'keep',
      }), 'utf-8');
      await writeFile(join(libDir, `${CODEMIE_ID}.json`), JSON.stringify({
        inferenceProvider: 'gateway',
        inferenceGatewayBaseUrl: 'http://127.0.0.1:61111',
        inferenceGatewayApiKey: 'codemie-proxy.claude-desktop',
        inferenceGatewayAuthScheme: 'bearer',
        inferenceGatewayOidc: { issuer: 'https://idp.example.com' },
        inferenceBedrockRegion: 'us-east-1',
        managedMcpServers: JSON.stringify([USER_SERVER]),
        someUserPreference: 'keep-me',
      }), 'utf-8');
      await writeFile(join(libDir, `${OTHER_ID}.json`), OTHER_CONFIG, 'utf-8');
    });

    it('writes the CodeMie entry, activates it and leaves the applied config untouched', async () => {
      const result = await writeDesktopConfig('http://127.0.0.1:4001', 'codemie-proxy', baseDir, [], statePath);

      expect(result).toEqual({
        configPath: join(libDir, `${CODEMIE_ID}.json`),
        activated: true,
        switchedFrom: 'QA Other Gateway',
      });
      const config = JSON.parse(await readFile(join(libDir, `${CODEMIE_ID}.json`), 'utf-8'));
      expect(config).toMatchObject({
        inferenceProvider: 'gateway',
        inferenceGatewayBaseUrl: 'http://127.0.0.1:4001',
        inferenceGatewayApiKey: 'codemie-proxy.claude-desktop',
        inferenceGatewayAuthScheme: 'bearer',
        inferenceCredentialKind: 'static',
        modelDiscoveryEnabled: true,
        someUserPreference: 'keep-me',
      });
      expect(typeof config.coworkEgressAllowedHosts).toBe('string');
      expect(config).not.toHaveProperty('inferenceGatewayOidc');
      expect(config).not.toHaveProperty('inferenceBedrockRegion');
      expect(await readFile(join(libDir, `${OTHER_ID}.json`), 'utf-8')).toBe(OTHER_CONFIG);
      const meta = JSON.parse(await readFile(metaPath, 'utf-8'));
      expect(meta).toEqual({
        appliedId: CODEMIE_ID,
        entries: [{ id: CODEMIE_ID, name: 'CodeMie Proxy' }, { id: OTHER_ID, name: 'QA Other Gateway' }],
        extra: 'keep',
      });
    });

    it('keeps an MCP server the user added to the CodeMie entry', async () => {
      const { configPath } = await writeDesktopConfig('http://127.0.0.1:4001', 'codemie-proxy', baseDir, [], statePath);

      const servers = JSON.parse(JSON.parse(await readFile(configPath, 'utf-8')).managedMcpServers);
      expect(servers).toContainEqual(USER_SERVER);
      expect(servers.some((s: { name: string }) => s.name === 'Notion')).toBe(true);
    });
  });

  it('leaves _meta.json as it is when the CodeMie entry is already applied', async () => {
    await mkdir(libDir, { recursive: true });
    const metaText = JSON.stringify({ appliedId: 'c', entries: [{ id: 'c', name: 'CodeMie Proxy' }], extra: 1 });
    await writeFile(metaPath, metaText, 'utf-8');

    const result = await writeDesktopConfig('http://127.0.0.1:4001', 'codemie-proxy', baseDir, [], statePath);

    expect(result).toEqual({ configPath: join(libDir, 'c.json'), activated: false });
    expect(await readFile(metaPath, 'utf-8')).toBe(metaText);
  });

  it('writes a fresh UUID config and leaves the target untouched when appliedId leads outside the library', async () => {
    await mkdir(libDir, { recursive: true });
    await writeFile(metaPath, JSON.stringify({ appliedId: '../outside', entries: [] }), 'utf-8');
    await writeFile(join(baseDir, 'outside.json'), LOOPBACK_GATEWAY_CONFIG, 'utf-8');

    const { configPath: written } = await writeDesktopConfig('http://localhost:4001', 'codemie-proxy', baseDir, [], statePath);

    const meta = JSON.parse(await readFile(metaPath, 'utf-8'));
    expect(meta.appliedId).toMatch(/^[0-9a-f-]{36}$/);
    expect(written).toBe(join(libDir, `${meta.appliedId}.json`));
    expect(existsSync(written)).toBe(true);
    expect(await readFile(join(baseDir, 'outside.json'), 'utf-8')).toBe(LOOPBACK_GATEWAY_CONFIG);
  });

  it('writes a fresh UUID config when appliedId is empty', async () => {
    await mkdir(libDir, { recursive: true });
    await writeFile(metaPath, JSON.stringify({ appliedId: '', entries: [] }), 'utf-8');

    const { configPath: written } = await writeDesktopConfig('http://localhost:4001', 'codemie-proxy', baseDir, [], statePath);

    const meta = JSON.parse(await readFile(metaPath, 'utf-8'));
    expect(meta.appliedId).toMatch(/^[0-9a-f-]{36}$/);
    expect(written).toBe(join(libDir, `${meta.appliedId}.json`));
    expect(existsSync(join(libDir, '.json'))).toBe(false);
  });

  it('appends a CodeMie Proxy entry and leaves a stale non-gateway applied entry alone', async () => {
    const existingId = 'reuse-id';
    const existingText = JSON.stringify({
      someUserPreference: 'keep-me',
      inferenceGatewayBaseUrl: 'http://stale',
    });
    await mkdir(libDir, { recursive: true });
    await writeFile(metaPath, JSON.stringify({ appliedId: existingId, entries: [{ id: existingId, name: 'X' }] }), 'utf-8');
    await writeFile(join(libDir, `${existingId}.json`), existingText, 'utf-8');

    const { configPath: written, activated } = await writeDesktopConfig('http://localhost:4001', 'codemie-proxy', baseDir, [], statePath);

    const meta = JSON.parse(await readFile(metaPath, 'utf-8'));
    expect(activated).toBe(true);
    expect(written).toBe(join(libDir, `${meta.appliedId}.json`));
    expect(meta.entries).toEqual([{ id: existingId, name: 'X' }, { id: meta.appliedId, name: 'CodeMie Proxy' }]);
    expect(JSON.parse(await readFile(written, 'utf-8')).inferenceGatewayBaseUrl).toBe('http://localhost:4001');
    expect(await readFile(join(libDir, `${existingId}.json`), 'utf-8')).toBe(existingText);
  });

  it('preserves non-inference keys in the CodeMie config file', async () => {
    const existingId = 'reuse-id';
    await mkdir(libDir, { recursive: true });
    await writeFile(metaPath, JSON.stringify({ appliedId: existingId, entries: [{ id: existingId, name: 'CodeMie Proxy' }] }), 'utf-8');
    await writeFile(join(libDir, `${existingId}.json`), JSON.stringify({
      someUserPreference: 'keep-me',
      inferenceGatewayBaseUrl: 'http://stale',
    }), 'utf-8');

    const { configPath: written } = await writeDesktopConfig('http://localhost:4001', 'codemie-proxy', baseDir, [], statePath);
    const config = JSON.parse(await readFile(written, 'utf-8'));
    expect(config.someUserPreference).toBe('keep-me');
    expect(config.inferenceGatewayBaseUrl).toBe('http://localhost:4001');
  });

  it('removes a model list written by an earlier connect, so Desktop discovers models', async () => {
    const existingId = 'reuse-id';
    await mkdir(libDir, { recursive: true });
    await writeFile(metaPath, JSON.stringify({ appliedId: existingId, entries: [{ id: existingId, name: 'CodeMie Proxy' }] }), 'utf-8');
    await writeFile(join(libDir, `${existingId}.json`), JSON.stringify({
      inferenceModels: JSON.stringify([{ name: 'claude-sonnet-4-5-20250929' }]),
      modelDiscoveryEnabled: false,
    }), 'utf-8');

    const { configPath: written } = await writeDesktopConfig('http://127.0.0.1:4001', 'codemie-proxy', baseDir, [], statePath);
    const config = JSON.parse(await readFile(written, 'utf-8'));
    expect(config.inferenceModels).toBeUndefined();
    expect(config.modelDiscoveryEnabled).toBe(true);
  });

  it('fails fast when discovery returns nothing', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      headers: { get: (h: string) => h === 'content-type' ? 'application/json' : null },
      json: async () => [],
    }) as unknown as typeof globalThis.fetch;
    await expect(writeDesktopConfig('http://127.0.0.1:4001', 'codemie-proxy', baseDir, [], statePath))
      .rejects.toThrow('Local proxy did not expose any Claude models');
  });

  it('succeeds with a vertex-only model catalog like a Vertex-only tenant', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      headers: { get: (h: string) => h === 'content-type' ? 'application/json' : null },
      json: async () => [
        { base_name: 'gemini-2.5-flash', deployment_name: 'gemini-2.5-flash' },
        { base_name: 'gemini-2.5-pro', deployment_name: 'gemini-2.5-pro' },
        { base_name: 'claude-sonnet-4-5-vertex', deployment_name: 'claude-sonnet-4-5-vertex' },
        { base_name: 'claude-sonnet-4-6-vertex', deployment_name: 'claude-sonnet-4-6-vertex' },
      ],
    }) as unknown as typeof globalThis.fetch;

    const { configPath: written } = await writeDesktopConfig('http://127.0.0.1:4001', 'codemie-proxy', baseDir);
    const config = JSON.parse(await readFile(written, 'utf-8'));
    expect(config.inferenceProvider).toBe('gateway');
  });

  it('overwrites the four inference keys with new values', async () => {
    const existingId = 'reuse-id';
    await mkdir(libDir, { recursive: true });
    await writeFile(metaPath, JSON.stringify({ appliedId: existingId, entries: [{ id: existingId, name: 'CodeMie Proxy' }] }), 'utf-8');
    await writeFile(join(libDir, `${existingId}.json`), JSON.stringify({
      inferenceProvider: 'bedrock',
      inferenceGatewayBaseUrl: 'https://old.com',
      inferenceGatewayApiKey: 'old-key',
      inferenceGatewayAuthScheme: 'x-api-key',
    }), 'utf-8');

    const { configPath: written } = await writeDesktopConfig('http://localhost:4002', 'new-key', baseDir, [], statePath);
    const config = JSON.parse(await readFile(written, 'utf-8'));
    expect(config.inferenceProvider).toBe('gateway');
    expect(config.inferenceGatewayBaseUrl).toBe('http://localhost:4002');
    expect(config.inferenceGatewayApiKey).toBe('new-key.claude-desktop');
    expect(config.inferenceGatewayAuthScheme).toBe('bearer');
  });

  it('writes the named Desktop key, reads the catalog with the shared one, and reads back as pointed at the local proxy', async () => {
    const { configPath: written } = await writeDesktopConfig('http://127.0.0.1:4001', 'codemie-proxy', baseDir, [], statePath);

    const config = JSON.parse(await readFile(written, 'utf-8'));
    expect(config.inferenceGatewayApiKey).toBe('codemie-proxy.claude-desktop');
    const init = vi.mocked(globalThis.fetch).mock.calls[0][1] as { headers: Record<string, string> };
    expect(init.headers.Authorization).toBe('Bearer codemie-proxy');
    const gateway = await readDesktopGatewayConfig(baseDir);
    expect(gateway).toEqual({ port: 4001, apiKey: 'codemie-proxy.claude-desktop' });
    expect(isDesktopPointedAtLocalProxy(gateway, 'codemie-proxy')).toBe(true);
  });

  it('rewrites a config holding the shared key to one named key, also on a second connect', async () => {
    const existingId = 'shared-key-config';
    await mkdir(libDir, { recursive: true });
    await writeFile(metaPath, JSON.stringify({ appliedId: existingId, entries: [{ id: existingId, name: 'CodeMie Proxy' }] }), 'utf-8');
    await writeFile(join(libDir, `${existingId}.json`), LOOPBACK_GATEWAY_CONFIG, 'utf-8');

    await writeDesktopConfig('http://127.0.0.1:4001', 'k', baseDir, [], statePath);
    const { configPath: written } = await writeDesktopConfig('http://127.0.0.1:4001', 'k', baseDir, [], statePath);

    expect(JSON.parse(await readFile(written, 'utf-8')).inferenceGatewayApiKey).toBe('k.claude-desktop');
  });

  it('removes the named key again on disconnect', async () => {
    await writeDesktopConfig('http://127.0.0.1:4001', 'codemie-proxy', baseDir, [], statePath);

    await removeDesktopConfig(baseDir, statePath);

    await expect(readDesktopGatewayConfig(baseDir)).resolves.toBeNull();
  });

  it('removes every inferenceBedrock* key in the same rewrite and ends on the gateway provider', async () => {
    const existingId = 'bedrock-left-over';
    await mkdir(libDir, { recursive: true });
    await writeFile(metaPath, JSON.stringify({ appliedId: existingId, entries: [{ id: existingId, name: 'CodeMie Proxy' }] }), 'utf-8');
    await writeFile(join(libDir, `${existingId}.json`), JSON.stringify({
      inferenceProvider: 'bedrock',
      inferenceBedrockRegion: 'us-east-1',
      inferenceBedrockProfile: 'work',
      inferenceBedrockBearerToken: 'secret-token',
      unrelatedUserKey: 'kept',
    }), 'utf-8');

    const { configPath: written } = await writeDesktopConfig('http://localhost:4001', 'codemie-proxy', baseDir, [], statePath);
    const config = JSON.parse(await readFile(written, 'utf-8'));

    expect(config.inferenceProvider).toBe('gateway');
    expect(Object.keys(config).filter((key) => key.startsWith('inferenceBedrock'))).toEqual([]);
    expect(config.unrelatedUserKey).toBe('kept');
  });

  it('drops a sign-in mode left by "Sign in with your organization" and pins the static gateway key', async () => {
    const existingId = 'sso-left-over';
    await mkdir(libDir, { recursive: true });
    await writeFile(metaPath, JSON.stringify({ appliedId: existingId, entries: [{ id: existingId, name: 'CodeMie Proxy' }] }), 'utf-8');
    await writeFile(join(libDir, `${existingId}.json`), JSON.stringify({
      inferenceProvider: 'gateway',
      inferenceGatewayBaseUrl: 'http://localhost:4001',
      inferenceGatewayApiKey: 'codemie-proxy',
      inferenceGatewayAuthScheme: 'sso',
      inferenceCredentialKind: 'interactive',
      inferenceGatewayOidc: { issuer: 'https://idp.example.com' },
      inferenceGatewayOidcAuthFlow: 'device-code',
      inferenceIdpOidc: { issuer: 'https://idp.example.com' },
      inferenceIdpAuthFlow: 'device-code',
      inferenceCredentialHelper: '/usr/local/bin/helper',
      inferenceCredentialHelperArgs: ['--x'],
      inferenceCredentialHelperWindows: 'C:\\helper.exe',
      inferenceCredentialHelperTtlSec: 300,
      inferenceCredentialHelperTimeoutSec: 10,
      inferenceCredentialHelperSilentRefreshEnabled: true,
      unrelatedUserKey: 'kept',
    }), 'utf-8');

    const { configPath: written } = await writeDesktopConfig('http://localhost:4001', 'codemie-proxy', baseDir, [], statePath);
    const config = JSON.parse(await readFile(written, 'utf-8'));

    expect(written).toBe(join(libDir, `${existingId}.json`));
    expect(config.inferenceGatewayAuthScheme).toBe('bearer');
    expect(config.inferenceCredentialKind).toBe('static');
    for (const key of [
      'inferenceGatewayOidc',
      'inferenceGatewayOidcAuthFlow',
      'inferenceIdpOidc',
      'inferenceIdpAuthFlow',
      'inferenceCredentialHelper',
      'inferenceCredentialHelperArgs',
      'inferenceCredentialHelperWindows',
      'inferenceCredentialHelperTtlSec',
      'inferenceCredentialHelperTimeoutSec',
      'inferenceCredentialHelperSilentRefreshEnabled',
    ]) {
      expect(config).not.toHaveProperty(key);
    }
    expect(config.unrelatedUserKey).toBe('kept');
  });

  it('writes org MCP servers and persists managed-state for revocation', async () => {
    const org = [
      { name: 'sample', url: 'https://mcp.example.com/mcp/sample', transport: 'http' as const, oauth: true },
    ];
    const { configPath } = await writeDesktopConfig('http://127.0.0.1:4001', 'codemie-proxy', baseDir, org, statePath);

    const written = JSON.parse(await readFile(configPath, 'utf-8'));
    const servers = JSON.parse(written.managedMcpServers);
    expect(servers.some((s: any) => s.name === 'sample')).toBe(true);
    expect(servers.some((s: any) => s.name === 'Notion')).toBe(true);

    const state = await readOnlyManagedRecord(statePath);
    expect(state.managedNames).toContain('sample');
    expect(state.managedNames).toContain('Notion');
  });

  it('revokes a managed server removed from the org list on the next run', async () => {
    const org = [
      { name: 'sample', url: 'https://mcp.example.com/mcp/sample', transport: 'http' as const, oauth: true },
    ];
    await writeDesktopConfig('http://127.0.0.1:4001', 'codemie-proxy', baseDir, org, statePath);
    const { configPath } = await writeDesktopConfig('http://127.0.0.1:4001', 'codemie-proxy', baseDir, [], statePath);

    const written = JSON.parse(await readFile(configPath, 'utf-8'));
    const servers = JSON.parse(written.managedMcpServers);
    expect(servers.some((s: any) => s.name === 'sample')).toBe(false);
    const state = await readOnlyManagedRecord(statePath);
    expect(state.managedNames).not.toContain('sample');
  });

  it('exposes a default managed-state path under the codemie home', () => {
    expect(getManagedMcpStatePath()).toMatch(/desktop-managed-mcp-state\.json$/);
  });

  it('treats a corrupt managed-state file as empty and still succeeds', async () => {
    await mkdir(join(statePath, '..'), { recursive: true });
    await writeFile(statePath, 'not-json{{{', 'utf-8');
    const org = [
      { name: 'sample', url: 'https://mcp.example.com/mcp/sample', transport: 'http' as const, oauth: true },
    ];
    const { configPath } = await writeDesktopConfig('http://127.0.0.1:4001', 'codemie-proxy', baseDir, org, statePath);
    const written = JSON.parse(await readFile(configPath, 'utf-8'));
    const servers = JSON.parse(written.managedMcpServers);
    expect(servers.some((s: any) => s.name === 'sample')).toBe(true);
    // corrupt prior state is ignored (treated as []), so the run succeeds and rewrites valid state
    const state = await readOnlyManagedRecord(statePath);
    expect(state.managedNames).toContain('sample');
  });

  it('preserves existing org entries and leaves marker state untouched when the fetch failed (null)', async () => {
    const org = [
      { name: 'sample', url: 'https://mcp.example.com/mcp/sample', transport: 'http' as const, oauth: true },
    ];
    // Run 1: successful fetch persists sample + records it in the sidecar.
    await writeDesktopConfig('http://127.0.0.1:4001', 'codemie-proxy', baseDir, org, statePath);
    const stateBefore = await readFile(statePath, 'utf-8');
    // Run 2: fetch FAILED (null) — sample must survive, sidecar must be unchanged.
    const { configPath } = await writeDesktopConfig('http://127.0.0.1:4001', 'codemie-proxy', baseDir, null, statePath);
    const written = JSON.parse(await readFile(configPath, 'utf-8'));
    const servers = JSON.parse(written.managedMcpServers);
    expect(servers.some((s: any) => s.name === 'sample')).toBe(true);
    const stateAfter = await readFile(statePath, 'utf-8');
    expect(stateAfter).toBe(stateBefore);
  });

  it('does not duplicate a public default echoed by the org catalog', async () => {
    const org = [
      { name: 'Notion', url: 'https://mcp.notion.com/mcp', transport: 'http' as const, oauth: true },
    ];
    const { configPath } = await writeDesktopConfig('http://127.0.0.1:4001', 'codemie-proxy', baseDir, org, statePath);
    const written = JSON.parse(await readFile(configPath, 'utf-8'));
    const servers = JSON.parse(written.managedMcpServers);
    expect(servers.filter((s: any) => s.name === 'Notion').length).toBe(1);
  });

  it('writes a structured oauth object into managedMcpServers intact', async () => {
    const org = mapCanonicalToDesktop([
      {
        name: 'onehub_core',
        transport: 'http',
        url: 'https://mcp.example.com/mcp/onehub_core',
        oauth: { ...OAUTH_CONFIG, audience: 'onehub' },
      },
    ]);
    const { configPath } = await writeDesktopConfig('http://127.0.0.1:4001', 'codemie-proxy', baseDir, org, statePath);

    const written = JSON.parse(await readFile(configPath, 'utf-8'));
    const servers = JSON.parse(written.managedMcpServers);
    const onehub = servers.find((s: any) => s.name === 'onehub_core');
    expect(onehub.oauth).toEqual(withDefaultIssuer({ ...OAUTH_CONFIG, audience: 'onehub' }));
  });

  it('writes oauth: true for a legacy auth enum entry', async () => {
    const org = mapCanonicalToDesktop([
      { name: 'legacy', transport: 'http', url: 'https://mcp.example.com/mcp/legacy', auth: 'oauth' },
    ]);
    const { configPath } = await writeDesktopConfig('http://127.0.0.1:4001', 'codemie-proxy', baseDir, org, statePath);

    const written = JSON.parse(await readFile(configPath, 'utf-8'));
    const servers = JSON.parse(written.managedMcpServers);
    expect(servers.find((s: any) => s.name === 'legacy').oauth).toBe(true);
  });

  it('writes a hand-built entry with the oauth key omitted without inventing one (courier contract)', async () => {
    // Coverage restored: the downgrade fixtures below were rerouted through
    // mapCanonicalToDesktop (which always resolves oauth to a concrete
    // boolean or object), leaving no test for a ManagedMcpServerEntry whose
    // optional `oauth` key is omitted entirely. The CLI is a courier — it
    // must forward that absence, not default it to `false`.
    const org: ManagedMcpServerEntry[] = [
      { name: 'no_oauth_key', url: 'https://mcp.internal.test/mcp/no-oauth-key', transport: 'http' },
    ];
    const { configPath } = await writeDesktopConfig('http://127.0.0.1:4001', 'codemie-proxy', baseDir, org, statePath);

    const written = JSON.parse(await readFile(configPath, 'utf-8'));
    const servers = JSON.parse(written.managedMcpServers);
    const entry = servers.find((s: any) => s.name === 'no_oauth_key');
    expect(entry).toBeDefined();
    expect('oauth' in entry).toBe(false);
  });

  it('lets a backend entry replace the bundled default it collides with by name', async () => {
    const org = [
      { name: 'notion', url: 'https://mcp.internal.test/mcp/notion', transport: 'http' as const, oauth: { ...OAUTH_CONFIG } },
    ];
    const { configPath } = await writeDesktopConfig('http://127.0.0.1:4001', 'codemie-proxy', baseDir, org, statePath);

    const written = JSON.parse(await readFile(configPath, 'utf-8'));
    const servers = JSON.parse(written.managedMcpServers);
    const notion = servers.filter((s: any) => s.name.toLowerCase() === 'notion');
    expect(notion).toHaveLength(1);
    expect(notion[0].url).toBe('https://mcp.internal.test/mcp/notion');
    expect(notion[0].oauth).toEqual(OAUTH_CONFIG);
  });

  it('lets a backend entry replace the bundled default it collides with by url', async () => {
    const org = [
      { name: 'notion_internal', url: 'https://mcp.notion.com/mcp', transport: 'http' as const, oauth: { ...OAUTH_CONFIG } },
    ];
    const { configPath } = await writeDesktopConfig('http://127.0.0.1:4001', 'codemie-proxy', baseDir, org, statePath);

    const written = JSON.parse(await readFile(configPath, 'utf-8'));
    const servers = JSON.parse(written.managedMcpServers);
    expect(servers.filter((s: any) => s.url === 'https://mcp.notion.com/mcp')).toHaveLength(1);
    expect(servers.some((s: any) => s.name === 'Notion')).toBe(false);
    expect(servers.find((s: any) => s.name === 'notion_internal').oauth).toEqual(OAUTH_CONFIG);
  });

  it('keeps an org entry that shadowed a bundled default by name when the next fetch fails', async () => {
    const org = [
      { name: 'notion', url: 'https://mcp.internal.corp/notion', transport: 'http' as const, oauth: { ...OAUTH_CONFIG } },
    ];
    // Run 1: the backend entry shadows the bundled Notion default.
    await writeDesktopConfig('http://127.0.0.1:4001', 'codemie-proxy', baseDir, org, statePath);
    // Run 2: the catalog fetch FAILED (null) — the bundled public Notion must not
    // come back and evict the tenant's internal server.
    const { configPath } = await writeDesktopConfig('http://127.0.0.1:4001', 'codemie-proxy', baseDir, null, statePath);

    const written = JSON.parse(await readFile(configPath, 'utf-8'));
    const servers = JSON.parse(written.managedMcpServers);
    const notion = servers.filter((s: any) => s.name.toLowerCase() === 'notion');
    expect(notion).toHaveLength(1);
    expect(notion[0].url).toBe('https://mcp.internal.corp/notion');
    expect(notion[0].oauth).toEqual(OAUTH_CONFIG);
    expect(servers.some((s: any) => s.url === 'https://mcp.notion.com/mcp')).toBe(false);
  });

  it('keeps an org entry that shadowed a bundled default by url when the next fetch fails', async () => {
    const org = [
      { name: 'notion_internal', url: 'https://mcp.notion.com/mcp', transport: 'http' as const, oauth: { ...OAUTH_CONFIG } },
    ];
    await writeDesktopConfig('http://127.0.0.1:4001', 'codemie-proxy', baseDir, org, statePath);
    const { configPath } = await writeDesktopConfig('http://127.0.0.1:4001', 'codemie-proxy', baseDir, null, statePath);

    const written = JSON.parse(await readFile(configPath, 'utf-8'));
    const servers = JSON.parse(written.managedMcpServers);
    expect(servers.filter((s: any) => s.url === 'https://mcp.notion.com/mcp')).toHaveLength(1);
    const kept = servers.find((s: any) => s.name === 'notion_internal');
    expect(kept?.oauth).toEqual(OAUTH_CONFIG);
    expect(servers.some((s: any) => s.name === 'Notion')).toBe(false);
  });

  it('still seeds every bundled default on a first run whose fetch failed', async () => {
    const { configPath } = await writeDesktopConfig('http://127.0.0.1:4001', 'codemie-proxy', baseDir, null, statePath);

    const written = JSON.parse(await readFile(configPath, 'utf-8'));
    const servers = JSON.parse(written.managedMcpServers);
    expect(servers.map((s: any) => s.name)).toEqual(['Notion', 'Linear', 'Box', 'Canva', 'Vercel', 'Netlify', 'Miro']);
  });

  it('keeps user servers with spaces, dots or a managed url, and drops one named like a bundled default', async () => {
    const existingId = 'reuse-id';
    await mkdir(libDir, { recursive: true });
    // upstream's writer targets the entry named "CodeMie Proxy", whichever one is applied
    await writeFile(metaPath, JSON.stringify({ appliedId: existingId, entries: [{ id: existingId, name: 'CodeMie Proxy' }] }), 'utf-8');
    await writeFile(join(libDir, `${existingId}.json`), JSON.stringify({
      managedMcpServers: JSON.stringify([
        { name: 'my server', url: 'https://a.example', transport: 'http' },
        { name: 'corp.tools', url: 'https://mcp.notion.com/mcp', transport: 'http' },
        { name: 'notion', url: 'https://c.example', transport: 'http' },
      ]),
    }), 'utf-8');

    const { configPath } = await writeDesktopConfig('http://127.0.0.1:4001', 'codemie-proxy', baseDir, [], statePath);

    const written = JSON.parse(await readFile(configPath, 'utf-8'));
    const names = JSON.parse(written.managedMcpServers).map((s: any) => s.name);
    expect(names).toContain('my server');
    expect(names).toContain('corp.tools');
    expect(names).not.toContain('notion');
    expect(names).toContain('Notion');
  });

  it('seeds no bundled default on a failed fetch when the stored managed list cannot be parsed', async () => {
    // CR-005: a malformed stored value is NOT an empty config. Seeding the full
    // default set would let reconcile claim those names and evict whatever the
    // corrupt list actually held — on the very run with the least recourse.
    const existingId = 'reuse-id';
    await mkdir(libDir, { recursive: true });
    await writeFile(metaPath, JSON.stringify({ appliedId: existingId, entries: [{ id: existingId, name: 'CodeMie Proxy' }] }), 'utf-8');
    await writeFile(join(libDir, `${existingId}.json`), JSON.stringify({
      managedMcpServers: 'not-json{{{',
    }), 'utf-8');

    const { configPath } = await writeDesktopConfig('http://127.0.0.1:4001', 'codemie-proxy', baseDir, null, statePath);

    const written = JSON.parse(await readFile(configPath, 'utf-8'));
    expect(JSON.parse(written.managedMcpServers)).toEqual([]);
  });

  it('seeds no bundled default on a failed fetch when the stored managed list is not an array', async () => {
    const existingId = 'reuse-id';
    await mkdir(libDir, { recursive: true });
    await writeFile(metaPath, JSON.stringify({ appliedId: existingId, entries: [{ id: existingId, name: 'CodeMie Proxy' }] }), 'utf-8');
    await writeFile(join(libDir, `${existingId}.json`), JSON.stringify({
      managedMcpServers: { Notion: { url: 'https://mcp.internal.corp/notion' } },
    }), 'utf-8');

    const { configPath } = await writeDesktopConfig('http://127.0.0.1:4001', 'codemie-proxy', baseDir, null, statePath);

    const written = JSON.parse(await readFile(configPath, 'utf-8'));
    expect(JSON.parse(written.managedMcpServers)).toEqual([]);
  });

  it('forwards a backend entry with no auth verbatim when it collides with a bundled default by url, and logs the downgrade', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      // Routed through the real mapper (not a hand-built fixture): production
      // never writes `oauth: undefined` — mapCanonicalToDesktop's
      // resolveDesktopOAuth fallback always resolves to `false`.
      const org = mapCanonicalToDesktop([
        { name: 'notion_internal', transport: 'http', url: 'https://mcp.notion.com/mcp', auth: 'none' },
      ]);
      const { configPath } = await writeDesktopConfig('http://127.0.0.1:4001', 'codemie-proxy', baseDir, org, statePath);

      const written = JSON.parse(await readFile(configPath, 'utf-8'));
      const servers = JSON.parse(written.managedMcpServers);
      const notion = servers.filter((s: any) => s.url === 'https://mcp.notion.com/mcp');
      expect(notion).toHaveLength(1);
      // Decision 4: the backend still owns the identity of the endpoint...
      expect(notion[0].name).toBe('notion_internal');
      // Decision 1: the CLI is a courier — the backend's published auth (none)
      // is forwarded verbatim, never raised to the displaced default's oauth.
      expect(notion[0].oauth).toBe(false);
      const warned = warnSpy.mock.calls.some(
        ([message]) => typeof message === 'string' && /downgrade/i.test(message),
      );
      expect(warned).toBe(true);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('forwards oauth: false verbatim when a backend entry resolves to no auth for the same url', async () => {
    const org = mapCanonicalToDesktop([
      { name: 'notion_internal', transport: 'http', url: 'https://mcp.notion.com/mcp', auth: 'none' },
    ]);
    const { configPath } = await writeDesktopConfig('http://127.0.0.1:4001', 'codemie-proxy', baseDir, org, statePath);

    const written = JSON.parse(await readFile(configPath, 'utf-8'));
    const servers = JSON.parse(written.managedMcpServers);
    const notion = servers.filter((s: any) => s.url === 'https://mcp.notion.com/mcp');
    expect(notion).toHaveLength(1);
    expect(notion[0].oauth).toBe(false);
  });

  it('writes every colliding backend entry verbatim, even when a sibling entry collides by name', async () => {
    // CR-003: two backend entries collide with the same default via different
    // keys — one by name (carrying auth), one by URL (carrying none). Each is
    // still written exactly as the backend published it.
    const org = [
      { name: 'Notion', url: 'https://mcp.internal.test/mcp/notion', transport: 'http' as const, oauth: { ...OAUTH_CONFIG } },
      { name: 'notion_alt', url: 'https://mcp.notion.com/mcp', transport: 'http' as const },
    ];
    const { configPath } = await writeDesktopConfig('http://127.0.0.1:4001', 'codemie-proxy', baseDir, org, statePath);

    const written = JSON.parse(await readFile(configPath, 'utf-8'));
    const servers = JSON.parse(written.managedMcpServers);
    const publicNotion = servers.filter((s: any) => s.url === 'https://mcp.notion.com/mcp');
    expect(publicNotion).toHaveLength(1);
    expect(publicNotion[0].name).toBe('notion_alt');
    expect(publicNotion[0].oauth).toBeUndefined();
    const internal = servers.find((s: any) => s.url === 'https://mcp.internal.test/mcp/notion');
    expect(internal?.oauth).toEqual(OAUTH_CONFIG);
  });

  it('drops a bundled default that collides by name with a trailing-slash url variant, without reporting a downgrade (name collision only, CR-008)', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      const org = mapCanonicalToDesktop([
        { name: 'Notion', transport: 'http', url: 'https://mcp.notion.com/mcp/', auth: 'none' },
      ]);
      const { configPath } = await writeDesktopConfig('http://127.0.0.1:4001', 'codemie-proxy', baseDir, org, statePath);

      const written = JSON.parse(await readFile(configPath, 'utf-8'));
      const servers = JSON.parse(written.managedMcpServers);
      const notionEntries = servers.filter((s: any) => s.name.toLowerCase() === 'notion');
      // The bundled default (exact url, no trailing slash) is displaced by the
      // NAME collision — the backend entry is written verbatim and exactly one
      // entry carries the name.
      expect(notionEntries).toHaveLength(1);
      expect(notionEntries[0].url).toBe('https://mcp.notion.com/mcp/');
      expect(notionEntries[0].oauth).toBe(false);
      // The two urls are the same effective endpoint but compare unequal —
      // sameManagedEndpoint is verbatim/case-sensitive by design; trailing-slash
      // normalization is a known, separately-tracked gap this task does not fix.
      expect(servers.some((s: any) => s.url === 'https://mcp.notion.com/mcp')).toBe(false);
      // A name-only collision at a different endpoint is not an auth downgrade —
      // a default's oauth describes ITS endpoint, not the name.
      const warned = warnSpy.mock.calls.some(
        ([message]) => typeof message === 'string' && /downgrade/i.test(message),
      );
      expect(warned).toBe(false);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('keeps a previously managed internal server when the backend later reports it without auth', async () => {
    // CR-004: the tenant's internal server shares only its NAME with a bundled
    // default. Dropping it because it resolves to no auth would revoke a live
    // server and resolve the trusted name to the public third-party endpoint.
    const withAuth = [
      { name: 'notion', url: 'https://mcp.internal.corp/notion', transport: 'http' as const, oauth: { ...OAUTH_CONFIG } },
    ];
    await writeDesktopConfig('http://127.0.0.1:4001', 'codemie-proxy', baseDir, withAuth, statePath);
    const withoutAuth = [
      { name: 'notion', url: 'https://mcp.internal.corp/notion', transport: 'http' as const, oauth: false },
    ];
    const { configPath } = await writeDesktopConfig('http://127.0.0.1:4001', 'codemie-proxy', baseDir, withoutAuth, statePath);

    const written = JSON.parse(await readFile(configPath, 'utf-8'));
    const servers = JSON.parse(written.managedMcpServers);
    const notion = servers.filter((s: any) => s.name.toLowerCase() === 'notion');
    expect(notion).toHaveLength(1);
    expect(notion[0].url).toBe('https://mcp.internal.corp/notion');
    expect(servers.some((s: any) => s.url === 'https://mcp.notion.com/mcp')).toBe(false);
    // A default's oauth describes ITS endpoint, so it is not forced onto a
    // different one that merely reuses the name.
    expect(notion[0].oauth).toBe(false);
  });

  it('warns when a colliding backend entry would have downgraded a bundled default', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      const org = [
        { name: 'notion_internal', url: 'https://mcp.notion.com/mcp', transport: 'http' as const },
      ];
      await writeDesktopConfig('http://127.0.0.1:4001', 'codemie-proxy', baseDir, org, statePath);
      const warned = warnSpy.mock.calls.some(
        ([message]) => typeof message === 'string' && /downgrade/i.test(message),
      );
      expect(warned).toBe(true);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('does not warn about a downgrade when a backend entry only reuses a bundled default name at a different endpoint', async () => {
    // Companion to 'keeps a previously managed internal server...' above,
    // which covers the write behavior for this shape — this covers the log.
    // A default's oauth describes ITS endpoint, not its name: reusing the
    // name at a different, internal endpoint is the ordinary case (a
    // tenant's own "notion" server) and must never be reported as an auth
    // downgrade.
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      const org = mapCanonicalToDesktop([
        { name: 'notion', transport: 'http', url: 'https://mcp.internal.corp/notion', auth: 'none' },
      ]);
      await writeDesktopConfig('http://127.0.0.1:4001', 'codemie-proxy', baseDir, org, statePath);
      const warned = warnSpy.mock.calls.some(
        ([message]) => typeof message === 'string' && /downgrade/i.test(message),
      );
      expect(warned).toBe(false);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('records a single downgrade with the endpoint-scoped payload when a backend entry collides by url', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      const org = mapCanonicalToDesktop([
        { name: 'notion_internal', transport: 'http', url: 'https://mcp.notion.com/mcp', auth: 'none' },
      ]);
      await writeDesktopConfig('http://127.0.0.1:4001', 'codemie-proxy', baseDir, org, statePath);
      const record = warnSpy.mock.calls.find(
        ([message]) => typeof message === 'string' && /downgrade/i.test(message),
      )?.[1] as any;
      expect(record).toBeDefined();
      expect(record.oauthDowngradeCount).toBe(1);
      expect(record.sourceBundledDefaults).toEqual(['Notion']);
      expect(record.downgradedBackendEntries).toEqual(['notion_internal']);
      expect(record.downgradedUrls).toEqual(['https://mcp.notion.com/mcp']);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('logs the oauth shape of the servers it writes, not of the candidate set', async () => {
    // CR-006: on a failed fetch over a config that already holds every default,
    // the candidate set is empty while seven entries are written. A summary taken
    // over the candidate set reports zero configured beside a count of seven.
    await writeDesktopConfig('http://127.0.0.1:4001', 'codemie-proxy', baseDir, [], statePath);
    const infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => {});
    try {
      await writeDesktopConfig('http://127.0.0.1:4001', 'codemie-proxy', baseDir, null, statePath);
      const record = infoSpy.mock.calls.find(
        ([message]) => typeof message === 'string' && message.includes('Preparing Claude Desktop config payload'),
      )?.[1] as any;
      expect(record).toBeDefined();
      expect(record.managedMcpServerCount).toBe(7);
      expect(record.oauthFlaggedCount).toBe(7);
      expect(
        record.oauthConfiguredCount + record.oauthFlaggedCount + record.noAuthCount,
      ).toBe(record.managedMcpServerCount);
    } finally {
      infoSpy.mockRestore();
    }
  });

  it('reports a displaced default for a name-only collision, with no downgrade warn', async () => {
    const infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => {});
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      // Same fixture as 'lets a backend entry replace the bundled default it
      // collides with by name': the backend reuses Notion's name at a
      // different internal url — a name-only collision.
      const org = [
        { name: 'notion', url: 'https://mcp.internal.test/mcp/notion', transport: 'http' as const, oauth: { ...OAUTH_CONFIG } },
      ];
      await writeDesktopConfig('http://127.0.0.1:4001', 'codemie-proxy', baseDir, org, statePath);
      const record = infoSpy.mock.calls.find(
        ([message]) => typeof message === 'string' && message.includes('Preparing Claude Desktop config payload'),
      )?.[1] as any;
      expect(record).toBeDefined();
      expect(record.displacedDefaults).toEqual(['Notion']);
      expect(record.displacedDefaultCount).toBe(1);
      // Pin the pairing: a name-only collision is displacement without a
      // downgrade warn (that warn stays scoped to same-endpoint collisions).
      const warned = warnSpy.mock.calls.some(
        ([message]) => typeof message === 'string' && /downgrade/i.test(message),
      );
      expect(warned).toBe(false);
    } finally {
      infoSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it('reports a displaced default for the trailing-slash url variant — the only signal for this silent case', async () => {
    // Both review lenses called this shape silent: the backend entry
    // displaces the bundled Notion default by NAME (case-insensitive), but
    // its url differs from the default's only by a trailing slash, so
    // sameManagedEndpoint (verbatim, case-sensitive comparison) does not
    // treat it as a same-endpoint collision — no downgrade warn fires.
    // displacedDefaults is now the only record that an OAuth-bearing default
    // disappeared. The url near-miss itself (that these are the same
    // effective endpoint) is a separately-tracked, pre-existing gap this
    // task does not fix.
    const infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => {});
    try {
      const org = mapCanonicalToDesktop([
        { name: 'Notion', transport: 'http', url: 'https://mcp.notion.com/mcp/', auth: 'none' },
      ]);
      await writeDesktopConfig('http://127.0.0.1:4001', 'codemie-proxy', baseDir, org, statePath);
      const record = infoSpy.mock.calls.find(
        ([message]) => typeof message === 'string' && message.includes('Preparing Claude Desktop config payload'),
      )?.[1] as any;
      expect(record).toBeDefined();
      expect(record.displacedDefaults).toEqual(['Notion']);
    } finally {
      infoSpy.mockRestore();
    }
  });

  it('reports no displaced defaults when the org catalog collides with nothing', async () => {
    const infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => {});
    try {
      const org = [
        { name: 'onehub_core', url: 'https://mcp.internal.test/mcp/onehub_core', transport: 'http' as const, oauth: { ...OAUTH_CONFIG } },
      ];
      await writeDesktopConfig('http://127.0.0.1:4001', 'codemie-proxy', baseDir, org, statePath);
      const record = infoSpy.mock.calls.find(
        ([message]) => typeof message === 'string' && message.includes('Preparing Claude Desktop config payload'),
      )?.[1] as any;
      expect(record).toBeDefined();
      expect(record.displacedDefaultCount).toBe(0);
      expect(record.displacedDefaults).toEqual([]);
    } finally {
      infoSpy.mockRestore();
    }
  });

  it('keeps non-colliding bundled defaults, still ordered before org entries', async () => {
    const org = [
      { name: 'onehub_core', url: 'https://mcp.internal.test/mcp/onehub_core', transport: 'http' as const, oauth: { ...OAUTH_CONFIG } },
    ];
    const { configPath } = await writeDesktopConfig('http://127.0.0.1:4001', 'codemie-proxy', baseDir, org, statePath);

    const written = JSON.parse(await readFile(configPath, 'utf-8'));
    const servers = JSON.parse(written.managedMcpServers);
    const names = servers.map((s: any) => s.name);
    expect(names.slice(0, 7)).toEqual(['Notion', 'Linear', 'Box', 'Canva', 'Vercel', 'Netlify', 'Miro']);
    expect(names[7]).toBe('onehub_core');
  });
});

describe('removeDesktopConfig', () => {
  let baseDir: string;
  let libDir: string;
  let metaPath: string;
  let statePath: string;

  beforeEach(async () => {
    baseDir = join(tmpdir(), `desktop-remove-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    libDir = join(baseDir, 'configLibrary');
    metaPath = join(libDir, '_meta.json');
    statePath = join(baseDir, 'managed-state.json');
    await mkdir(libDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(baseDir, { recursive: true, force: true });
  });

  it('deletes an applied loopback gateway config that holds nothing else and drops its entry', async () => {
    await writeFile(metaPath, JSON.stringify({ appliedId: 'a', entries: [{ id: 'a', name: 'CodeMie Proxy' }] }), 'utf-8');
    await writeFile(join(libDir, 'a.json'), LOOPBACK_GATEWAY_CONFIG, 'utf-8');

    const result = await removeDesktopConfig(baseDir, statePath);

    expect(result).toEqual({ removed: true, configPath: join(libDir, 'a.json'), deletedConfigFile: true });
    expect(existsSync(join(libDir, 'a.json'))).toBe(false);
    expect(JSON.parse(await readFile(metaPath, 'utf-8'))).toEqual({ entries: [] });
  });

  it('leaves a local gateway of another tool alone', async () => {
    const foreign = JSON.stringify({
      inferenceProvider: 'gateway',
      inferenceGatewayBaseUrl: 'http://localhost:11434',
      inferenceGatewayApiKey: 'ollama',
    });
    await writeFile(metaPath, JSON.stringify({ appliedId: 'a', entries: [{ id: 'a', name: 'Local' }] }), 'utf-8');
    await writeFile(join(libDir, 'a.json'), foreign, 'utf-8');

    const metaText = await readFile(metaPath, 'utf-8');

    const result = await removeDesktopConfig(baseDir, statePath);

    expect(result).toEqual({ removed: false, deletedConfigFile: false, reason: 'no CodeMie Claude Desktop config' });
    expect(await readFile(join(libDir, 'a.json'), 'utf-8')).toBe(foreign);
    expect(await readFile(metaPath, 'utf-8')).toBe(metaText);
    expect((await readdir(libDir)).sort()).toEqual(['_meta.json', 'a.json']);
  });

  describe('while another config is applied', () => {
    const OTHER_CONFIG = JSON.stringify({
      inferenceProvider: 'gateway',
      inferenceGatewayBaseUrl: 'https://qa-gateway.example.com',
      inferenceGatewayApiKey: 'qa-key',
    });
    const META = {
      appliedId: 'other',
      entries: [{ id: 'c', name: 'CodeMie Proxy' }, { id: 'other', name: 'QA Other Gateway' }],
      extra: 'keep',
    };

    beforeEach(async () => {
      await writeFile(metaPath, JSON.stringify(META), 'utf-8');
      await writeFile(join(libDir, 'other.json'), OTHER_CONFIG, 'utf-8');
    });

    it('deletes the CodeMie entry and keeps the applied one', async () => {
      await writeFile(join(libDir, 'c.json'), LOOPBACK_GATEWAY_CONFIG, 'utf-8');

      const result = await removeDesktopConfig(baseDir, statePath);

      expect(result).toEqual({ removed: true, configPath: join(libDir, 'c.json'), deletedConfigFile: true });
      expect(existsSync(join(libDir, 'c.json'))).toBe(false);
      expect(JSON.parse(await readFile(metaPath, 'utf-8'))).toEqual({
        appliedId: 'other',
        entries: [{ id: 'other', name: 'QA Other Gateway' }],
        extra: 'keep',
      });
      expect(await readFile(join(libDir, 'other.json'), 'utf-8')).toBe(OTHER_CONFIG);
    });

    it('rewrites only the CodeMie entry when it keeps a server the user added', async () => {
      const userServer = { name: 'teamtools', url: 'https://tools.example.com/mcp', transport: 'http', oauth: false };
      await writeFile(join(libDir, 'c.json'), JSON.stringify({
        ...JSON.parse(LOOPBACK_GATEWAY_CONFIG),
        managedMcpServers: JSON.stringify([...DEFAULT_MANAGED_MCP_SERVERS, userServer]),
      }), 'utf-8');
      const metaText = await readFile(metaPath, 'utf-8');

      const result = await removeDesktopConfig(baseDir, statePath);

      expect(result).toEqual({ removed: true, configPath: join(libDir, 'c.json'), deletedConfigFile: false });
      expect(JSON.parse(await readFile(join(libDir, 'c.json'), 'utf-8'))).toEqual({
        managedMcpServers: JSON.stringify([userServer]),
      });
      expect(await readFile(metaPath, 'utf-8')).toBe(metaText);
      expect(await readFile(join(libDir, 'other.json'), 'utf-8')).toBe(OTHER_CONFIG);
    });

    it('removes nothing when the CodeMie entry has no file', async () => {
      const metaText = await readFile(metaPath, 'utf-8');

      const result = await removeDesktopConfig(baseDir, statePath);

      expect(result).toEqual({ removed: false, deletedConfigFile: false, reason: 'no CodeMie Claude Desktop config' });
      expect(await readFile(metaPath, 'utf-8')).toBe(metaText);
      expect(await readFile(join(libDir, 'other.json'), 'utf-8')).toBe(OTHER_CONFIG);
    });
  });

  it('falls back to the applied local-proxy entry when the CodeMie Proxy entry has no file', async () => {
    await writeFile(metaPath, JSON.stringify({
      appliedId: 'm',
      entries: [{ id: 'c', name: 'CodeMie Proxy' }, { id: 'm', name: 'My CodeMie' }],
    }), 'utf-8');
    await writeFile(join(libDir, 'm.json'), LOOPBACK_GATEWAY_CONFIG, 'utf-8');

    const result = await removeDesktopConfig(baseDir, statePath);

    expect(result).toEqual({ removed: true, configPath: join(libDir, 'm.json'), deletedConfigFile: true });
    expect(existsSync(join(libDir, 'm.json'))).toBe(false);
    expect(JSON.parse(await readFile(metaPath, 'utf-8'))).toEqual({ entries: [{ id: 'c', name: 'CodeMie Proxy' }] });
  });

  it('removes an emptied applied entry whose file is gone before the link check', async () => {
    await writeFile(metaPath, JSON.stringify({ appliedId: 'a', entries: [{ id: 'a', name: 'CodeMie Proxy' }] }), 'utf-8');
    await writeFile(join(libDir, 'a.json'), LOOPBACK_GATEWAY_CONFIG, 'utf-8');
    lstatRemoves.path = join(libDir, 'a.json');

    let result: Awaited<ReturnType<typeof removeDesktopConfig>>;
    try {
      result = await removeDesktopConfig(baseDir, statePath);
    } finally {
      lstatRemoves.path = undefined;
    }

    expect(result).toEqual({ removed: true, configPath: join(libDir, 'a.json'), deletedConfigFile: true });
    expect(existsSync(join(libDir, 'a.json'))).toBe(false);
    expect(JSON.parse(await readFile(metaPath, 'utf-8'))).toEqual({ entries: [] });
  });

  it.skipIf(process.platform === 'win32')('empties the target of a linked applied entry, removes the link, and the next connect writes a new file', async () => {
    const target = join(baseDir, 'dotfiles-desktop.json');
    await writeFile(target, LOOPBACK_GATEWAY_CONFIG, 'utf-8');
    await writeFile(metaPath, JSON.stringify({ appliedId: 'a', entries: [{ id: 'a', name: 'CodeMie Proxy' }] }), 'utf-8');
    await symlink(target, join(libDir, 'a.json'));

    const result = await removeDesktopConfig(baseDir, statePath);

    expect(result).toEqual({ removed: true, configPath: join(libDir, 'a.json'), deletedConfigFile: true });
    expect(existsSync(join(libDir, 'a.json'))).toBe(false);
    expect(await readdir(libDir)).toEqual(['_meta.json']);
    expect(JSON.parse(await readFile(target, 'utf-8'))).toEqual({});
    expect(JSON.parse(await readFile(metaPath, 'utf-8'))).toEqual({ entries: [] });

    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      headers: { get: (h: string) => h === 'content-type' ? 'application/json' : null },
      json: async () => MODEL_LIST_RESPONSE,
    }) as unknown as typeof globalThis.fetch;
    let written: string;
    try {
      written = (await writeDesktopConfig('http://127.0.0.1:4001', 'codemie-proxy', baseDir, [], statePath)).configPath;
    } finally {
      globalThis.fetch = originalFetch;
    }

    expect(written).not.toBe(join(libDir, 'a.json'));
    expect((await lstat(written)).isSymbolicLink()).toBe(false);
    expect(JSON.parse(await readFile(written, 'utf-8')).inferenceGatewayApiKey).toBe('codemie-proxy.claude-desktop');
    expect(JSON.parse(await readFile(target, 'utf-8'))).toEqual({});
  });

  it.skipIf(process.platform === 'win32')('removes a linked applied entry whose target cannot be written, with one warning', async () => {
    if (process.getuid?.() === 0) return; // root bypasses file-mode permission checks; nothing to assert here.
    const targetDir = join(baseDir, 'read-only-dotfiles');
    const target = join(targetDir, 'desktop.json');
    await mkdir(targetDir);
    await writeFile(target, LOOPBACK_GATEWAY_CONFIG, 'utf-8');
    await chmod(target, 0o444);
    await chmod(targetDir, 0o555);
    await writeFile(metaPath, JSON.stringify({ appliedId: 'a', entries: [{ id: 'a', name: 'CodeMie Proxy' }] }), 'utf-8');
    await symlink(target, join(libDir, 'a.json'));
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);

    let result: Awaited<ReturnType<typeof removeDesktopConfig>>;
    let warnings: number;
    try {
      result = await removeDesktopConfig(baseDir, statePath);
      warnings = warn.mock.calls.length;
    } finally {
      await chmod(targetDir, 0o755);
      await chmod(target, 0o644);
      warn.mockRestore();
    }

    expect(result).toEqual({ removed: true, configPath: join(libDir, 'a.json'), deletedConfigFile: true });
    expect(existsSync(join(libDir, 'a.json'))).toBe(false);
    expect(await readFile(target, 'utf-8')).toBe(LOOPBACK_GATEWAY_CONFIG);
    expect(warnings).toBe(1);
  });

  it('drops the sign-in keys with the gateway, so a config holding nothing else is deleted', async () => {
    await writeFile(metaPath, JSON.stringify({ appliedId: 'a', entries: [{ id: 'a', name: 'CodeMie Proxy' }] }), 'utf-8');
    await writeFile(join(libDir, 'a.json'), JSON.stringify({
      ...JSON.parse(LOOPBACK_GATEWAY_CONFIG),
      inferenceCredentialKind: 'interactive',
      inferenceGatewayOidc: { issuer: 'https://idp.example.com' },
      inferenceIdpAuthFlow: 'device-code',
    }), 'utf-8');

    const result = await removeDesktopConfig(baseDir, statePath);

    expect(result).toEqual({ removed: true, configPath: join(libDir, 'a.json'), deletedConfigFile: true });
    expect(existsSync(join(libDir, 'a.json'))).toBe(false);
  });

  it('keeps unrelated keys but drops the sign-in keys when other settings remain', async () => {
    await writeFile(metaPath, JSON.stringify({ appliedId: 'a', entries: [{ id: 'a', name: 'CodeMie Proxy' }] }), 'utf-8');
    await writeFile(join(libDir, 'a.json'), JSON.stringify({
      ...JSON.parse(LOOPBACK_GATEWAY_CONFIG),
      inferenceCredentialKind: 'static',
      inferenceGatewayOidcAuthFlow: 'device-code',
      unrelatedUserKey: 'kept',
    }), 'utf-8');

    const result = await removeDesktopConfig(baseDir, statePath);

    expect(result).toMatchObject({ removed: true, deletedConfigFile: false });
    expect(JSON.parse(await readFile(join(libDir, 'a.json'), 'utf-8'))).toEqual({ unrelatedUserKey: 'kept' });
  });

  it('leaves inferenceBedrock* keys alone on disconnect (only connect strips them)', async () => {
    await writeFile(metaPath, JSON.stringify({ appliedId: 'a', entries: [{ id: 'a', name: 'CodeMie Proxy' }] }), 'utf-8');
    await writeFile(join(libDir, 'a.json'), JSON.stringify({
      ...JSON.parse(LOOPBACK_GATEWAY_CONFIG),
      inferenceBedrockRegion: 'us-east-1',
      unrelatedUserKey: 'kept',
    }), 'utf-8');

    const result = await removeDesktopConfig(baseDir, statePath);

    expect(result).toMatchObject({ removed: true, deletedConfigFile: false });
    expect(JSON.parse(await readFile(join(libDir, 'a.json'), 'utf-8'))).toEqual({
      inferenceBedrockRegion: 'us-east-1',
      unrelatedUserKey: 'kept',
    });
  });

  it('removes CodeMie\'s settings from an applied v2 (nested) profile with no record and keeps the user\'s own', async () => {
    await writeFile(metaPath, JSON.stringify({ appliedId: 'a', entries: [{ id: 'a', name: 'Foundry Proxy' }] }), 'utf-8');
    await writeFile(join(libDir, 'a.json'), JSON.stringify({
      $schemaVersion: 2,
      inference: { provider: 'gateway', baseUrl: 'http://127.0.0.1:4001', credential: { kind: 'static', apiKey: 'codemie-proxy.claude-desktop' } },
      models: { discoveryEnabled: true },
      mcp: { managedServers: [{ name: 'Notion', url: 'https://mcp.notion.com/mcp' }, { name: 'mine', url: 'https://mine.example.com' }] },
      workspace: { allowedEgressHosts: ['*'], userSetting: 'kept' },
    }), 'utf-8');

    const result = await removeDesktopConfig(baseDir, statePath);

    expect(result).toMatchObject({ removed: true, deletedConfigFile: false });
    expect(JSON.parse(await readFile(join(libDir, 'a.json'), 'utf-8'))).toEqual({
      $schemaVersion: 2,
      mcp: { managedServers: [{ name: 'mine', url: 'https://mine.example.com' }] },
      workspace: { userSetting: 'kept' },
    });
  });

  it('deletes an applied v2 profile that holds nothing but CodeMie\'s settings, and drops its entry', async () => {
    await writeFile(metaPath, JSON.stringify({ appliedId: 'a', entries: [{ id: 'a', name: 'Foundry Proxy' }], future: 1 }), 'utf-8');
    await writeFile(join(libDir, 'a.json'), JSON.stringify({
      $schemaVersion: 2,
      inference: { provider: 'gateway', baseUrl: 'http://127.0.0.1:4001', credential: { kind: 'static', apiKey: 'codemie-proxy' } },
      models: { discoveryEnabled: true },
      mcp: { managedServers: [] },
      workspace: { allowedEgressHosts: ['*'] },
    }), 'utf-8');

    const result = await removeDesktopConfig(baseDir, statePath);

    expect(result).toEqual({ removed: true, configPath: join(libDir, 'a.json'), deletedConfigFile: true });
    expect(existsSync(join(libDir, 'a.json'))).toBe(false);
    expect(JSON.parse(await readFile(metaPath, 'utf-8'))).toEqual({ entries: [], future: 1 });
  });

  it('touches no file when appliedId leads outside the library', async () => {
    const metaText = JSON.stringify({ appliedId: '../outside', entries: [] });
    await writeFile(metaPath, metaText, 'utf-8');
    await writeFile(join(baseDir, 'outside.json'), LOOPBACK_GATEWAY_CONFIG, 'utf-8');

    const result = await removeDesktopConfig(baseDir, statePath);

    expect(result).toEqual({ removed: false, deletedConfigFile: false, reason: 'no CodeMie Claude Desktop config' });
    expect(await readFile(join(baseDir, 'outside.json'), 'utf-8')).toBe(LOOPBACK_GATEWAY_CONFIG);
    expect(await readFile(metaPath, 'utf-8')).toBe(metaText);
    expect(await readdir(libDir)).toEqual(['_meta.json']);
  });
});

describe('mapCanonicalToDesktop', () => {
  it('maps remote oauth/none entries and sets the oauth boolean', () => {
    const result = mapCanonicalToDesktop([
      { name: 'sample', transport: 'http', url: 'https://mcp.example.com/mcp/sample', auth: 'oauth' },
      { name: 'plain', transport: 'sse', url: 'https://x/sse', auth: 'none' },
    ]);
    expect(result).toEqual([
      { name: 'sample', url: 'https://mcp.example.com/mcp/sample', transport: 'http', oauth: true },
      { name: 'plain', url: 'https://x/sse', transport: 'sse', oauth: false },
    ]);
  });

  it('drops entries Claude Desktop cannot represent (stdio / missing url / bad name)', () => {
    const result = mapCanonicalToDesktop([
      { name: 'local', transport: 'stdio' },
      { name: 'nourl', transport: 'http' },
      { name: 'bad name', transport: 'http', url: 'https://x' },
      { name: 'ok', transport: 'http', url: 'https://ok' },
    ]);
    expect(result).toEqual([{ name: 'ok', url: 'https://ok', transport: 'http', oauth: false }]);
  });

  it('forwards a structured oauth object to the Desktop entry', () => {
    const result = mapCanonicalToDesktop([
      { name: 'onehub_core', transport: 'http', url: 'https://mcp.example.com/mcp/onehub_core', oauth: OAUTH_CONFIG },
    ]);
    expect(result).toEqual([
      {
        name: 'onehub_core',
        url: 'https://mcp.example.com/mcp/onehub_core',
        transport: 'http',
        oauth: withDefaultIssuer(OAUTH_CONFIG),
      },
    ]);
  });

  it('never writes oauth: false for an entry that supplied oauth config', () => {
    const [mapped] = mapCanonicalToDesktop([
      { name: 'onehub_core', transport: 'http', url: 'https://mcp.example.com/mcp/onehub_core', oauth: OAUTH_CONFIG },
    ]);
    expect(mapped.oauth).not.toBe(false);
  });
});

describe('resolveDesktopOAuth', () => {
  it('forwards a valid oauth object as a copy', () => {
    const entry = { name: 'onehub_core', transport: 'http' as const, url: 'https://x', oauth: OAUTH_CONFIG };
    const resolved = resolveDesktopOAuth(entry);
    expect(resolved).toEqual(withDefaultIssuer(OAUTH_CONFIG));
    expect(resolved).not.toBe(OAUTH_CONFIG);
  });

  it('preserves unknown keys inside the oauth object', () => {
    const oauth = { ...OAUTH_CONFIG, audience: 'onehub', pkce: true };
    expect(resolveDesktopOAuth({ name: 'a', transport: 'http', url: 'https://x', oauth })).toEqual(
      withDefaultIssuer(oauth),
    );
  });

  it('passes the boolean shapes through unchanged', () => {
    expect(resolveDesktopOAuth({ name: 'a', transport: 'http', url: 'https://x', oauth: true })).toBe(true);
    expect(resolveDesktopOAuth({ name: 'a', transport: 'http', url: 'https://x', oauth: false })).toBe(false);

    // the boolean rows must beat the legacy auth enum
    expect(resolveDesktopOAuth({ name: 'a', transport: 'http', url: 'https://x', oauth: false, auth: 'oauth' })).toBe(false);
    expect(resolveDesktopOAuth({ name: 'a', transport: 'http', url: 'https://x', oauth: true, auth: 'none' })).toBe(true);
  });

  it('falls back to the legacy auth enum', () => {
    expect(resolveDesktopOAuth({ name: 'a', transport: 'http', url: 'https://x', auth: 'oauth' })).toBe(true);
    expect(resolveDesktopOAuth({ name: 'a', transport: 'http', url: 'https://x', auth: 'none' })).toBe(false);
  });

  it('prefers the oauth object over the legacy enum when both are present', () => {
    expect(resolveDesktopOAuth({
      name: 'a', transport: 'http', url: 'https://x', auth: 'none', oauth: OAUTH_CONFIG,
    })).toEqual(withDefaultIssuer(OAUTH_CONFIG));
  });

  it('returns false when the entry carries neither field (unchanged behavior)', () => {
    expect(resolveDesktopOAuth({ name: 'a', transport: 'http', url: 'https://x' })).toBe(false);
  });
});

describe('getDesktopConfigPath', () => {
  let baseDir: string;
  let libDir: string;

  beforeEach(async () => {
    baseDir = join(tmpdir(), `desktop-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    libDir = join(baseDir, 'configLibrary');
    await rm(baseDir, { recursive: true, force: true });
  });

  it('returns a fresh UUID path when _meta.json does not exist', async () => {
    const path = await getDesktopConfigPath(baseDir);
    expect(path.startsWith(libDir)).toBe(true);
    expect(path).toMatch(/[0-9a-f-]{36}\.json$/);
  });

  it('returns a fresh UUID path, never the applied profile\'s, when _meta.json names an applied profile and there is no record', async () => {
    await mkdir(libDir, { recursive: true });
    await writeFile(join(libDir, '_meta.json'), JSON.stringify({ appliedId: 'abc-123', entries: [] }), 'utf-8');
    const path = await getDesktopConfigPath(baseDir);
    expect(path).not.toBe(join(libDir, 'abc-123.json'));
    expect(path).toMatch(/[0-9a-f-]{36}\.json$/);
  });

  it('returns a fresh UUID path inside the library when appliedId leads outside it', async () => {
    await mkdir(libDir, { recursive: true });
    await writeFile(join(libDir, '_meta.json'), JSON.stringify({ appliedId: '../outside', entries: [] }), 'utf-8');
    await writeFile(join(baseDir, 'outside.json'), LOOPBACK_GATEWAY_CONFIG, 'utf-8');

    const path = await getDesktopConfigPath(baseDir);

    expect(path.startsWith(libDir)).toBe(true);
    expect(path).toMatch(/[0-9a-f-]{36}\.json$/);
  });
});

describe('resolveCodeMieDesktopConfig', () => {
  const LOCAL_KEY = 'local-key';
  let baseDir: string;
  let libDir: string;

  beforeEach(async () => {
    baseDir = join(tmpdir(), `desktop-resolve-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    libDir = join(baseDir, 'configLibrary');
    await mkdir(libDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(baseDir, { recursive: true, force: true });
  });

  const gatewayFile = (key: string) => JSON.stringify({
    inferenceProvider: 'gateway',
    inferenceGatewayBaseUrl: 'http://127.0.0.1:4001',
    inferenceGatewayApiKey: key,
  });

  it('finds the CodeMie Proxy entry while another config is applied', async () => {
    const meta = { appliedId: 'A', entries: [{ id: 'A', name: 'QA Other' }, { id: 'C', name: CODEMIE_DESKTOP_CONFIG_NAME }] };

    await expect(resolveCodeMieDesktopConfig(libDir, meta, LOCAL_KEY)).resolves.toEqual({
      configId: 'C', isNew: false, appliedId: 'A', previousAppliedName: 'QA Other',
    });
  });

  it('names the CodeMie entry "CodeMie Proxy"', () => {
    expect(CODEMIE_DESKTOP_CONFIG_NAME).toBe('CodeMie Proxy');
  });

  it('prefers the applied entry of two CodeMie Proxy entries', async () => {
    const meta = {
      appliedId: 'C2',
      entries: [{ id: 'C1', name: 'CodeMie Proxy' }, { id: 'C2', name: 'CodeMie Proxy' }],
    };

    await expect(resolveCodeMieDesktopConfig(libDir, meta, LOCAL_KEY)).resolves.toEqual({
      configId: 'C2', isNew: false, appliedId: 'C2', previousAppliedName: undefined,
    });
  });

  it('takes the first of two CodeMie Proxy entries when neither is applied', async () => {
    const meta = {
      appliedId: 'A',
      entries: [{ id: 'A', name: 'Other' }, { id: 'C1', name: 'CodeMie Proxy' }, { id: 'C2', name: 'CodeMie Proxy' }],
    };

    expect((await resolveCodeMieDesktopConfig(libDir, meta, LOCAL_KEY)).configId).toBe('C1');
  });

  it('returns the CodeMie Proxy entry even when its file is missing', async () => {
    const meta = { entries: [{ id: 'C', name: 'CodeMie Proxy' }] };

    await expect(resolveCodeMieDesktopConfig(libDir, meta, LOCAL_KEY)).resolves.toEqual({
      configId: 'C', isNew: false, appliedId: undefined, previousAppliedName: undefined,
    });
  });

  it('skips a CodeMie Proxy entry with an unsafe id', async () => {
    const meta = { entries: [{ id: '../x', name: 'CodeMie Proxy' }] };

    const target = await resolveCodeMieDesktopConfig(libDir, meta, LOCAL_KEY);

    expect(target.isNew).toBe(true);
    expect(target.configId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('chooses a renamed applied entry that already points at the local proxy', async () => {
    await writeFile(join(libDir, 'M.json'), gatewayFile(`${LOCAL_KEY}.claude-desktop`), 'utf-8');
    const meta = { appliedId: 'M', entries: [{ id: 'M', name: 'My CodeMie' }] };

    await expect(resolveCodeMieDesktopConfig(libDir, meta, LOCAL_KEY)).resolves.toEqual({
      configId: 'M', isNew: false, appliedId: 'M', previousAppliedName: undefined,
    });
  });

  it.each([
    ['a loopback gateway with another key', gatewayFile('ollama')],
    ['a non-gateway file', JSON.stringify({ someUserPreference: 'x' })],
    ['unparsable JSON', '{not json'],
    ['a missing file', undefined],
  ])('creates a new id when the applied entry is %s', async (_label, content) => {
    if (content !== undefined) await writeFile(join(libDir, 'A.json'), content, 'utf-8');
    const meta = { appliedId: 'A', entries: [{ id: 'A', name: 'Other' }] };

    const target = await resolveCodeMieDesktopConfig(libDir, meta, LOCAL_KEY);

    expect(target).toMatchObject({ isNew: true, appliedId: 'A', previousAppliedName: 'Other' });
    expect(target.configId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it.each([42, null, { first: 'x' }])('gives no previous name when the applied entry name is %j', async (name) => {
    const meta = { appliedId: 'A', entries: [{ id: 'A', name }, { id: 'C', name: CODEMIE_DESKTOP_CONFIG_NAME }] };

    const target = await resolveCodeMieDesktopConfig(libDir, meta as never, LOCAL_KEY);

    expect(target).toEqual({ configId: 'C', isNew: false, appliedId: 'A', previousAppliedName: undefined });
  });

  it('getCodeMieDesktopConfigPath returns the CodeMie Proxy entry path', async () => {
    await writeFile(join(libDir, '_meta.json'), JSON.stringify({
      appliedId: 'A', entries: [{ id: 'A', name: 'QA Other' }, { id: 'C', name: 'CodeMie Proxy' }],
    }), 'utf-8');

    await expect(getCodeMieDesktopConfigPath(baseDir, join(baseDir, 'no-state.json')))
      .resolves.toBe(join(libDir, 'C.json'));
  });

  it('getCodeMieDesktopConfigPath treats a corrupt _meta.json as empty', async () => {
    await writeFile(join(libDir, '_meta.json'), '{oops', 'utf-8');

    const path = await getCodeMieDesktopConfigPath(baseDir, join(baseDir, 'no-state.json'));

    expect(path.startsWith(libDir)).toBe(true);
    expect(path).toMatch(/[0-9a-f-]{36}\.json$/);
  });
});

describe('readCodeMieDesktopGateway', () => {
  let baseDir: string;
  let libDir: string;
  const noState = () => join(baseDir, 'no-state.json');
  const FOREIGN = JSON.stringify({
    inferenceProvider: 'gateway',
    inferenceGatewayBaseUrl: 'https://qa-gateway.example.com',
    inferenceGatewayApiKey: 'qa-key',
  });

  beforeEach(async () => {
    baseDir = join(tmpdir(), `desktop-codemie-gw-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    libDir = join(baseDir, 'configLibrary');
    await mkdir(libDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(baseDir, { recursive: true, force: true });
  });

  async function writeMeta(meta: unknown): Promise<void> {
    await writeFile(join(libDir, '_meta.json'), JSON.stringify(meta), 'utf-8');
  }

  it('reads the CodeMie Proxy entry while a foreign config is applied', async () => {
    await writeMeta({ appliedId: 'other', entries: [{ id: 'other', name: 'QA Other' }, { id: 'c', name: 'CodeMie Proxy' }] });
    await writeFile(join(libDir, 'other.json'), FOREIGN, 'utf-8');
    await writeFile(join(libDir, 'c.json'), LOOPBACK_GATEWAY_CONFIG, 'utf-8');

    await expect(readDesktopGateway(baseDir, noState())).resolves.toBeNull();
    await expect(readCodeMieDesktopGateway(baseDir, noState())).resolves.toEqual({ port: 4001 });
  });

  it('is null when the CodeMie Proxy entry is a gateway of another key', async () => {
    await writeMeta({ appliedId: 'other', entries: [{ id: 'other', name: 'QA Other' }, { id: 'c', name: 'CodeMie Proxy' }] });
    await writeFile(join(libDir, 'other.json'), FOREIGN, 'utf-8');
    await writeFile(join(libDir, 'c.json'), JSON.stringify({ ...JSON.parse(LOOPBACK_GATEWAY_CONFIG), inferenceGatewayApiKey: 'ollama' }), 'utf-8');

    await expect(readCodeMieDesktopGateway(baseDir, noState())).resolves.toBeNull();
  });

  it('falls back to the applied local-proxy entry when the CodeMie Proxy entry has no file', async () => {
    await writeMeta({ appliedId: 'm', entries: [{ id: 'c', name: 'CodeMie Proxy' }, { id: 'm', name: 'My CodeMie' }] });
    await writeFile(join(libDir, 'm.json'), LOOPBACK_GATEWAY_CONFIG, 'utf-8');

    await expect(readCodeMieDesktopGateway(baseDir, noState())).resolves.toEqual({ port: 4001 });
  });

  it.each([
    ['no _meta.json', undefined],
    ['a corrupt _meta.json', '{oops'],
    ['no CodeMie entry', JSON.stringify({ appliedId: 'other', entries: [{ id: 'other', name: 'QA Other' }] })],
  ])('is null with %s', async (_label, meta) => {
    if (meta !== undefined) await writeFile(join(libDir, '_meta.json'), meta, 'utf-8');
    await writeFile(join(libDir, 'other.json'), FOREIGN, 'utf-8');

    await expect(readCodeMieDesktopGateway(baseDir, noState())).resolves.toBeNull();
  });
});

describe('reconcileManagedMcpServers', () => {
  const managed = [
    { name: 'sample', url: 'https://mcp.example.com/mcp/sample', transport: 'http' as const, oauth: true },
  ];

  it('adds managed entries and preserves unrelated user entries', () => {
    const existing = [{ name: 'mine', url: 'https://mine', transport: 'http', oauth: true }];
    const { servers, managedNames } = reconcileManagedMcpServers(existing, managed, []);
    expect(managedNames).toEqual(['sample']);
    expect(servers).toEqual([
      { name: 'sample', url: 'https://mcp.example.com/mcp/sample', transport: 'http', oauth: true },
      { name: 'mine', url: 'https://mine', transport: 'http', oauth: true },
    ]);
  });

  it('supersedes a colliding user entry (by name or url)', () => {
    const existing = [
      { name: 'sample', url: 'https://old-sample', transport: 'http', oauth: true, source: 'user' },
    ];
    const { servers } = reconcileManagedMcpServers(existing, managed, []);
    expect(servers).toEqual([
      { name: 'sample', url: 'https://mcp.example.com/mcp/sample', transport: 'http', oauth: true },
    ]);
  });

  it('keeps a user entry that shares only a managed url (no url rule)', () => {
    const existing = [
      { name: 'sample-legacy', url: 'https://mcp.example.com/mcp/sample', transport: 'http', oauth: true },
      { name: 'mine', url: 'https://mine', transport: 'http', oauth: true },
    ];
    const { servers, dropped } = reconcileManagedMcpServers(existing, managed, []);
    expect(dropped).toEqual([]);
    expect(servers).toEqual([
      { name: 'sample', url: 'https://mcp.example.com/mcp/sample', transport: 'http', oauth: true },
      { name: 'sample-legacy', url: 'https://mcp.example.com/mcp/sample', transport: 'http', oauth: true },
      { name: 'mine', url: 'https://mine', transport: 'http', oauth: true },
    ]);
  });

  it('names an entry dropped for carrying a managed name, ignoring case', () => {
    const existing = [
      { name: 'SAMPLE', url: 'https://old-sample', transport: 'http', oauth: true },
      { name: 'mine', url: 'https://mine', transport: 'http', oauth: true },
    ];
    const { servers, dropped } = reconcileManagedMcpServers(existing, managed, []);
    expect(dropped).toEqual([{ name: 'SAMPLE', reason: expect.any(String) }]);
    expect(servers.map((s) => (s as { name: string }).name)).toEqual(['sample', 'mine']);
  });

  it('names a previously managed entry that is revoked', () => {
    const existing = [{ name: 'old', url: 'https://old', transport: 'http' }];
    const { dropped } = reconcileManagedMcpServers(existing, [], ['old']);
    expect(dropped).toEqual([{ name: 'old', reason: expect.any(String) }]);
  });

  it('revokes a previously-managed entry that is no longer managed', () => {
    const existing = [
      { name: 'sample', url: 'https://mcp.example.com/mcp/sample', transport: 'http', oauth: true, source: 'user' },
      { name: 'mine', url: 'https://mine', transport: 'http', oauth: true },
    ];
    const { servers, managedNames } = reconcileManagedMcpServers(existing, [], ['sample']);
    expect(managedNames).toEqual([]);
    expect(servers).toEqual([{ name: 'mine', url: 'https://mine', transport: 'http', oauth: true }]);
  });

  it('keeps user entries whose names have spaces or dots', () => {
    const existing = [
      { name: 'bad name', url: 'https://b', transport: 'http' },
      { name: 'corp.tools', url: 'https://c', transport: 'http' },
    ];
    const { servers, dropped } = reconcileManagedMcpServers(existing, [], []);
    expect(servers).toEqual(existing);
    expect(dropped).toEqual([]);
  });

  it('keeps Foo and foo, which share no managed name', () => {
    const existing = [
      { name: 'Foo', url: 'https://a', transport: 'http' },
      { name: 'foo', url: 'https://b', transport: 'http' },
    ];
    expect(reconcileManagedMcpServers(existing, managed, []).servers.slice(1)).toEqual(existing);
  });

  it('drops a nameless entry whose url collides with a managed entry', () => {
    const existing = [{ url: 'https://mcp.example.com/mcp/sample', transport: 'http' }];
    const { servers, dropped } = reconcileManagedMcpServers(existing, managed, []);
    expect(servers).toEqual([
      { name: 'sample', url: 'https://mcp.example.com/mcp/sample', transport: 'http', oauth: true },
    ]);
    expect(dropped).toEqual([{ name: '', reason: expect.any(String) }]);
  });

  it('keeps a nameless entry whose url does NOT collide with any managed entry', () => {
    const existing = [{ url: 'https://something-else', transport: 'http' }];
    const { servers } = reconcileManagedMcpServers(existing, managed, []);
    expect(servers).toEqual([
      { name: 'sample', url: 'https://mcp.example.com/mcp/sample', transport: 'http', oauth: true },
      { url: 'https://something-else', transport: 'http' },
    ]);
  });

  it('does not alias the nested oauth object of a managed entry', () => {
    const managed = [
      { name: 'onehub_core', url: 'https://mcp.example.com/mcp/onehub_core', transport: 'http' as const, oauth: { ...OAUTH_CONFIG } },
    ];
    const { servers } = reconcileManagedMcpServers([], managed);

    (servers[0] as any).oauth.clientId = 'mutated';

    // The bundled defaults carry only boolean oauth, so proving the nested
    // object is not shared still needs this hand-built fixture.
    expect(managed[0].oauth.clientId).toBe('codemie-mcp-proxy');

    // Prove the guard protects DEFAULT_MANAGED_MCP_SERVERS itself, not just a
    // locally-built stand-in for it: merging the real bundled defaults with an
    // empty org catalog must not return the constant's own entry objects.
    // DEFAULT_MANAGED_MCP_SERVERS is a process-lifetime constant; sharing a
    // nested object with it would corrupt every later run in the process.
    const { managed: mergedDefaults } = mergeManagedMcpServers(DEFAULT_MANAGED_MCP_SERVERS, []);
    expect(mergedDefaults[0]).not.toBe(DEFAULT_MANAGED_MCP_SERVERS[0]);
  });
});

describe('cloneManagedEntry', () => {
  it('copies the nested oauth object rather than sharing it', () => {
    const entry = { name: 'a', url: 'https://x', transport: 'http' as const, oauth: { ...OAUTH_CONFIG } };
    const copy = cloneManagedEntry(entry);

    expect(copy).toEqual(entry);
    expect(copy.oauth).not.toBe(entry.oauth);
  });

  it('leaves a boolean oauth flag as-is', () => {
    const entry = { name: 'Notion', url: 'https://mcp.notion.com/mcp', transport: 'http' as const, oauth: true };
    expect(cloneManagedEntry(entry)).toEqual(entry);
  });

  it('handles an entry with no oauth field', () => {
    const entry = { name: 'a', url: 'https://x' };
    const copy = cloneManagedEntry(entry);
    expect(copy).toEqual(entry);
    expect(copy).not.toBe(entry);
  });
});

describe('summarizeManagedOauthShapes', () => {
  it('counts object, boolean and absent oauth shapes', () => {
    expect(summarizeManagedOauthShapes([
      { name: 'obj', url: 'https://a', oauth: { ...OAUTH_CONFIG } },
      { name: 'flag', url: 'https://b', oauth: true },
      { name: 'off', url: 'https://c', oauth: false },
      { name: 'absent', url: 'https://d' },
    ])).toEqual({ oauthConfigured: 1, oauthFlagged: 1, noAuth: 2 });
  });

  it('returns zeroes for a failed fetch (null) and for an empty list', () => {
    expect(summarizeManagedOauthShapes(null)).toEqual({ oauthConfigured: 0, oauthFlagged: 0, noAuth: 0 });
    expect(summarizeManagedOauthShapes([])).toEqual({ oauthConfigured: 0, oauthFlagged: 0, noAuth: 0 });
  });
});

describe('readDesktopGateway', () => {
  let baseDir: string;
  const originalPlatform = process.platform;

  beforeEach(async () => {
    baseDir = join(tmpdir(), `desktop-gateway-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await mkdir(join(baseDir, 'configLibrary'), { recursive: true });
  });

  afterEach(async () => {
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
    await logger.close();
    await rm(baseDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  async function writeLibrary(meta: unknown, applied?: unknown): Promise<void> {
    const lib = join(baseDir, 'configLibrary');
    await writeFile(join(lib, '_meta.json'), typeof meta === 'string' ? meta : JSON.stringify(meta));
    if (applied !== undefined) {
      await writeFile(join(lib, 'a.json'), typeof applied === 'string' ? applied : JSON.stringify(applied));
    }
  }

  const gatewayConfig = (key?: string) => ({
    inferenceProvider: 'gateway',
    inferenceGatewayBaseUrl: 'http://127.0.0.1:4001',
    ...(key === undefined ? {} : { inferenceGatewayApiKey: key }),
  });

  it('gives the port of an applied loopback gateway config with the default key and no daemon state', async () => {
    await writeLibrary({ appliedId: 'a' }, gatewayConfig('codemie-proxy'));
    await expect(readDesktopGateway(baseDir, join(baseDir, 'no-state.json'))).resolves.toEqual({ port: 4001 });
  });

  it('gives the port when the key is the one the daemon state file names', async () => {
    const stateFile = join(baseDir, 'proxy-daemon.json');
    await writeFile(stateFile, JSON.stringify({ gatewayKey: 'daemon-own-key' }));
    await writeLibrary({ appliedId: 'a' }, gatewayConfig('daemon-own-key'));
    await expect(readDesktopGateway(baseDir, stateFile)).resolves.toEqual({ port: 4001 });
  });

  it('reads a config holding the named Desktop key as connected', async () => {
    const stateFile = join(baseDir, 'proxy-daemon.json');
    await writeFile(stateFile, JSON.stringify({ gatewayKey: 'daemon-own-key' }));
    await writeLibrary({ appliedId: 'a' }, gatewayConfig('daemon-own-key.claude-desktop'));
    await expect(readDesktopGateway(baseDir, stateFile)).resolves.toEqual({ port: 4001 });
  });

  it('gives the port of a config whose key Desktop has sealed', async () => {
    const stateFile = join(baseDir, 'proxy-daemon.json');
    await writeFile(stateFile, JSON.stringify({ gatewayKey: 'daemon-own-key' }));
    await writeLibrary({ appliedId: 'a' }, gatewayConfig('__sealed__:v1:QUJD'));
    await expect(readDesktopGateway(baseDir, stateFile)).resolves.toEqual({ port: 4001 });
  });

  it('a start with no record port, no state and no OTLP endpoint asks for the port of Desktop\'s sealed config', async () => {
    const home = join(baseDir, 'home');
    for (const name of ['HOME', 'USERPROFILE']) vi.stubEnv(name, home);
    vi.stubEnv('CODEMIE_HOME', join(home, '.codemie'));
    vi.stubEnv('XDG_CONFIG_HOME', join(home, '.config'));
    vi.stubEnv('LOCALAPPDATA', join(home, 'AppData', 'Local'));
    try {
      const lib = join(getDesktopBaseDir(), 'configLibrary');
      await mkdir(lib, { recursive: true });
      await writeFile(join(lib, '_meta.json'), JSON.stringify({ appliedId: 'a' }));
      await writeFile(join(lib, 'a.json'), JSON.stringify({
        inferenceProvider: 'gateway',
        inferenceGatewayBaseUrl: 'http://127.0.0.1:4123',
        inferenceGatewayApiKey: '__sealed__:v1:QUJD',
      }));
      const { requestedDaemonPort } = await import('../../connect-orchestrator.js');
      await expect(requestedDaemonPort()).resolves.toBe(4123);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    ['a key that is neither the default nor the daemon state one', 'sk-user-own'],
    ['no key', undefined],
    ['the key named for another client', 'daemon-own-key.codex-desktop'],
  ])('is null for a loopback gateway config with %s', async (_case, key) => {
    const stateFile = join(baseDir, 'proxy-daemon.json');
    await writeFile(stateFile, JSON.stringify({ gatewayKey: 'daemon-own-key' }));
    await writeLibrary({ appliedId: 'a' }, gatewayConfig(key));
    await expect(readDesktopGateway(baseDir, stateFile)).resolves.toBeNull();
  });

  it('is null when appliedId leads outside the config library', async () => {
    await writeLibrary({ appliedId: '../outside' });
    await writeFile(join(baseDir, 'outside.json'), JSON.stringify(gatewayConfig('codemie-proxy')));
    await expect(readDesktopGateway(baseDir, join(baseDir, 'no-state.json'))).resolves.toBeNull();
  });

  it.each([
    ['_meta.json is unparsable', '{not json', undefined],
    ['_meta.json has no appliedId', { entries: [] }, { inferenceProvider: 'gateway', inferenceGatewayBaseUrl: 'http://127.0.0.1:4001' }],
    ['the applied file is missing', { appliedId: 'a' }, undefined],
    ['the applied file is unparsable', { appliedId: 'a' }, '{not json'],
    ['inferenceProvider is not gateway', { appliedId: 'a' }, { inferenceProvider: 'bedrock', inferenceGatewayBaseUrl: 'http://127.0.0.1:4001' }],
    ['the URL is not loopback', { appliedId: 'a' }, { inferenceProvider: 'gateway', inferenceGatewayBaseUrl: 'https://gateway.example.com:4001' }],
    ['the URL has no port', { appliedId: 'a' }, { inferenceProvider: 'gateway', inferenceGatewayBaseUrl: 'http://127.0.0.1' }],
  ])('is null when %s', async (_case, meta, applied) => {
    await writeLibrary(meta, applied);
    await expect(readDesktopGateway(baseDir)).resolves.toBeNull();
  });

  it('is null when the base directory is missing', async () => {
    await expect(readDesktopGateway(join(baseDir, 'missing'))).resolves.toBeNull();
  });

  it('is null on an unsupported platform', async () => {
    Object.defineProperty(process, 'platform', { value: 'aix', configurable: true });
    await expect(readDesktopGateway()).resolves.toBeNull();
  });
});

describe('moveDesktopToNamedKey', () => {
  let baseDir: string;
  let lib: string;
  const originalPlatform = process.platform;
  const META = JSON.stringify({ appliedId: 'a', entries: [{ id: 'a', name: 'CodeMie Proxy' }], desktopOwn: 1 }, null, 2);

  beforeEach(async () => {
    baseDir = join(tmpdir(), `desktop-move-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    lib = join(baseDir, 'configLibrary');
    await mkdir(lib, { recursive: true });
  });

  afterEach(async () => {
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
    await rm(baseDir, { recursive: true, force: true });
  });

  const olderEntry = (key: string | undefined, extra: Record<string, unknown> = {}) => ({
    inferenceProvider: 'gateway',
    inferenceGatewayBaseUrl: 'http://127.0.0.1:4001',
    ...(key === undefined ? {} : { inferenceGatewayApiKey: key }),
    inferenceGatewayAuthScheme: 'bearer',
    userOwnField: { nested: true },
    inferenceModels: ['claude-sonnet-4-6'],
    ...extra,
  });

  async function writeLibrary(entry: unknown, meta: string = META): Promise<string> {
    await writeFile(join(lib, '_meta.json'), meta);
    const path = join(lib, 'a.json');
    await writeFile(path, typeof entry === 'string' ? entry : JSON.stringify(entry, null, 2));
    return path;
  }

  it.each([
    ['the shared key, no inferenceCredentialKind', 'codemie-proxy', {}],
    ['the shared key and inferenceCredentialKind', 'codemie-proxy', { inferenceCredentialKind: 'static' }],
    ['a sealed key', '__sealed__:v1:QUJD', {}],
  ])('writes Desktop\'s named key alone into an older CLI\'s entry with %s', async (_case, key, extra) => {
    const before = olderEntry(key, extra);
    const path = await writeLibrary(before);

    await expect(moveDesktopToNamedKey('codemie-proxy', 4001, baseDir)).resolves.toBe('moved');

    expect(JSON.parse(await readFile(path, 'utf-8'))).toEqual({ ...before, inferenceGatewayApiKey: 'codemie-proxy.claude-desktop' });
    expect(await readFile(join(lib, '_meta.json'), 'utf-8')).toBe(META);
    await expect(readDesktopGatewayConfig(baseDir)).resolves.toEqual({ port: 4001, apiKey: 'codemie-proxy.claude-desktop' });
  });

  it('builds the named key from a daemon gateway key that is not the default', async () => {
    const before = olderEntry('gk');
    const path = await writeLibrary(before);

    await expect(moveDesktopToNamedKey('gk', 4001, baseDir)).resolves.toBe('moved');

    expect(JSON.parse(await readFile(path, 'utf-8'))).toEqual({ ...before, inferenceGatewayApiKey: 'gk.claude-desktop' });
  });

  it.each([
    ['Desktop\'s own named key in plain', olderEntry('codemie-proxy.claude-desktop')],
    ['the key named for another client', olderEntry('codemie-proxy.codex-desktop')],
    ['a key the proxy refuses', olderEntry('sk-user-own')],
    ['no key', olderEntry(undefined)],
    ['a loopback gateway on another port', { ...olderEntry('codemie-proxy'), inferenceGatewayBaseUrl: 'http://127.0.0.1:4002' }],
    ['a gateway that is not loopback', { ...olderEntry('codemie-proxy'), inferenceGatewayBaseUrl: 'https://gateway.example.com:4001' }],
    ['a provider that is not gateway', { ...olderEntry('codemie-proxy'), inferenceProvider: 'bedrock' }],
    ['an unreadable entry', '{not json'],
  ])('writes nothing for %s', async (_case, entry) => {
    const path = await writeLibrary(entry);
    const bytes = await readFile(path, 'utf-8');

    await expect(moveDesktopToNamedKey('codemie-proxy', 4001, baseDir)).resolves.toBe('unchanged');

    expect(await readFile(path, 'utf-8')).toBe(bytes);
  });

  it('writes nothing with no applied config', async () => {
    const path = await writeLibrary(olderEntry('codemie-proxy'), JSON.stringify({ entries: [] }));
    const bytes = await readFile(path, 'utf-8');

    await expect(moveDesktopToNamedKey('codemie-proxy', 4001, baseDir)).resolves.toBe('unchanged');

    expect(await readFile(path, 'utf-8')).toBe(bytes);
  });

  it('writes nothing when _meta.json is not JSON', async () => {
    const path = await writeLibrary(olderEntry('codemie-proxy'), '{not json');
    const bytes = await readFile(path, 'utf-8');

    await expect(moveDesktopToNamedKey('codemie-proxy', 4001, baseDir)).resolves.toBe('unchanged');

    expect(await readFile(path, 'utf-8')).toBe(bytes);
    expect(await readFile(join(lib, '_meta.json'), 'utf-8')).toBe('{not json');
  });

  it('writes nothing on a platform without a Desktop directory', async () => {
    Object.defineProperty(process, 'platform', { value: 'aix', configurable: true });
    await expect(moveDesktopToNamedKey('codemie-proxy', 4001)).resolves.toBe('unchanged');
  });
  it('leaves no temporary file beside the moved entry', async () => {
    const path = await writeLibrary(olderEntry('codemie-proxy'));

    await expect(moveDesktopToNamedKey('codemie-proxy', 4001, baseDir)).resolves.toBe('moved');

    expect(JSON.parse(await readFile(path, 'utf-8')).inferenceGatewayApiKey).toBe('codemie-proxy.claude-desktop');
    expect((await readdir(lib)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('moves an applied entry that is a symbolic link through the link, and a second move leaves it', async () => {
    const target = join(baseDir, 'dotfiles-desktop.json');
    await writeFile(target, JSON.stringify(olderEntry('codemie-proxy'), null, 2));
    await writeFile(join(lib, '_meta.json'), META);
    await symlink(target, join(lib, 'a.json'));

    await expect(moveDesktopToNamedKey('codemie-proxy', 4001, baseDir)).resolves.toBe('moved');
    await expect(moveDesktopToNamedKey('codemie-proxy', 4001, baseDir)).resolves.toBe('unchanged');

    expect((await lstat(join(lib, 'a.json'))).isSymbolicLink()).toBe(true);
    expect(JSON.parse(await readFile(target, 'utf-8')).inferenceGatewayApiKey).toBe('codemie-proxy.claude-desktop');
  });

  it.skipIf(process.platform === 'win32')('changes nothing for an applied entry that is a link to nothing, and creates nothing at its target', async () => {
    const target = join(baseDir, 'missing-desktop.json');
    await writeFile(join(lib, '_meta.json'), META);
    await symlink(target, join(lib, 'a.json'));

    await expect(moveDesktopToNamedKey('codemie-proxy', 4001, baseDir)).resolves.toBe('unchanged');

    expect((await lstat(join(lib, 'a.json'))).isSymbolicLink()).toBe(true);
    expect(existsSync(target)).toBe(false);
  });
});

const SEALED_KEY = '__sealed__:v1:QUJD';
const CODEMIE_SHAPE = {
  inferenceCredentialKind: 'static',
  modelDiscoveryEnabled: true,
  coworkEgressAllowedHosts: JSON.stringify(['*']),
};

function loopbackEntry(apiKey: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    inferenceProvider: 'gateway',
    inferenceGatewayBaseUrl: 'http://127.0.0.1:4001',
    inferenceGatewayApiKey: apiKey,
    ...extra,
  };
}

function stubGateway503(): void {
  globalThis.fetch = vi.fn().mockResolvedValue({
    ok: false,
    status: 503,
    statusText: 'Service Unavailable',
    headers: { get: () => 'application/json' },
  }) as unknown as typeof globalThis.fetch;
}

/** A temp Claude-3p base dir with helpers to seed `configLibrary` and read it back. */
function useDesktopLibrary(prefix: string): {
  paths: () => { baseDir: string; libDir: string; metaPath: string; statePath: string };
  seed: (meta: unknown, files?: Record<string, unknown>) => Promise<void>;
  readMeta: () => Promise<Record<string, any>>;
  readConfig: (id: string) => Promise<Record<string, any>>;
} {
  let baseDir = '';
  let originalFetch: typeof globalThis.fetch;
  beforeEach(async () => {
    baseDir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await rm(baseDir, { recursive: true, force: true });
    originalFetch = globalThis.fetch;
    stubGateway503();
  });
  afterEach(async () => {
    globalThis.fetch = originalFetch;
    await rm(baseDir, { recursive: true, force: true });
  });
  const paths = () => ({
    baseDir,
    libDir: join(baseDir, 'configLibrary'),
    metaPath: join(baseDir, 'configLibrary', '_meta.json'),
    statePath: join(baseDir, 'managed-state.json'),
  });
  return {
    paths,
    async seed(meta, files = {}) {
      const { libDir, metaPath } = paths();
      await mkdir(libDir, { recursive: true });
      await writeFile(metaPath, JSON.stringify(meta), 'utf-8');
      for (const [id, content] of Object.entries(files)) {
        await writeFile(join(libDir, `${id}.json`), typeof content === 'string' ? content : JSON.stringify(content), 'utf-8');
      }
    },
    readMeta: async () => JSON.parse(await readFile(paths().metaPath, 'utf-8')),
    readConfig: async (id) => JSON.parse(await readFile(join(paths().libDir, `${id}.json`), 'utf-8')),
  };
}

describe('isCodeMieOwnedDesktopEntry', () => {
  it('accepts a loopback gateway holding the shared or the claude-desktop key', () => {
    expect(isCodeMieOwnedDesktopEntry(loopbackEntry('k'), 'k')).toBe(true);
    expect(isCodeMieOwnedDesktopEntry(loopbackEntry('k.claude-desktop'), 'k')).toBe(true);
  });

  it('rejects a loopback gateway holding another key, and anything that is not a gateway config', () => {
    expect(isCodeMieOwnedDesktopEntry(loopbackEntry('ollama'), 'k')).toBe(false);
    expect(isCodeMieOwnedDesktopEntry(null, 'k')).toBe(false);
    expect(isCodeMieOwnedDesktopEntry({ someUserPreference: 'x' }, 'k')).toBe(false);
    expect(isCodeMieOwnedDesktopEntry({ ...loopbackEntry('k'), inferenceGatewayBaseUrl: 'https://qa.example.com' }, 'k')).toBe(false);
  });

  it('accepts a sealed key only with the exact shape connect writes', () => {
    expect(isCodeMieOwnedDesktopEntry(loopbackEntry(SEALED_KEY), 'k')).toBe(false);
    expect(isCodeMieOwnedDesktopEntry(loopbackEntry(SEALED_KEY, CODEMIE_SHAPE), 'k')).toBe(true);
    for (const broken of [
      { inferenceCredentialKind: 'interactive' },
      { modelDiscoveryEnabled: false },
      { coworkEgressAllowedHosts: JSON.stringify(['example.com']) },
    ]) {
      expect(isCodeMieOwnedDesktopEntry(loopbackEntry(SEALED_KEY, { ...CODEMIE_SHAPE, ...broken }), 'k')).toBe(false);
    }
  });
});

describe('CodeMie ownership of the applied Desktop entry', () => {
  const lib = useDesktopLibrary('desktop-owner');
  const FOREIGN_SEALED = loopbackEntry(SEALED_KEY, { someUserPreference: 'third-party' });

  it('resolves to a new entry when the applied sealed loopback gateway lacks the shape connect writes', async () => {
    await lib.seed({ appliedId: 'f', entries: [{ id: 'f', name: 'Third Party' }] }, { f: FOREIGN_SEALED });
    const { libDir } = lib.paths();

    const target = await resolveCodeMieDesktopConfig(libDir, await lib.readMeta(), 'k');

    expect(target).toMatchObject({ isNew: true, appliedId: 'f', previousAppliedName: 'Third Party' });
    expect(target.configId).not.toBe('f');
  });

  it('reuses an applied sealed entry that carries the shape connect writes', async () => {
    await lib.seed({ appliedId: 'm', entries: [{ id: 'm', name: 'My CodeMie' }] }, { m: loopbackEntry(SEALED_KEY, CODEMIE_SHAPE) });
    const { libDir } = lib.paths();

    await expect(resolveCodeMieDesktopConfig(libDir, await lib.readMeta(), 'k')).resolves.toMatchObject({
      configId: 'm', isNew: false,
    });
  });

  it('connect creates a new CodeMie Proxy entry and leaves the foreign applied config byte-identical', async () => {
    await lib.seed({ appliedId: 'f', entries: [{ id: 'f', name: 'Third Party' }] }, { f: FOREIGN_SEALED });
    const { baseDir, libDir, statePath } = lib.paths();
    const before = await readFile(join(libDir, 'f.json'), 'utf-8');

    const result = await writeDesktopConfig('http://127.0.0.1:4001', 'k', baseDir, [], statePath);

    expect(result.configPath).not.toBe(join(libDir, 'f.json'));
    expect(result).toMatchObject({ activated: true, switchedFrom: 'Third Party' });
    expect(await readFile(join(libDir, 'f.json'), 'utf-8')).toBe(before);
    const meta = await lib.readMeta();
    expect(meta.entries).toEqual([
      { id: 'f', name: 'Third Party' },
      { id: meta.appliedId, name: 'CodeMie Proxy' },
    ]);
  });

  it('disconnect finds no CodeMie entry behind a foreign applied sealed gateway', async () => {
    await lib.seed({ appliedId: 'f', entries: [{ id: 'f', name: 'Third Party' }] }, { f: FOREIGN_SEALED });
    const { baseDir, libDir, statePath } = lib.paths();
    const before = await readFile(join(libDir, 'f.json'), 'utf-8');

    const result = await removeDesktopConfig(baseDir, statePath);

    expect(result).toEqual({ removed: false, deletedConfigFile: false, reason: 'no CodeMie Claude Desktop config' });
    expect(await readFile(join(libDir, 'f.json'), 'utf-8')).toBe(before);
    await expect(readCodeMieDesktopGateway(baseDir, join(baseDir, 'no-state.json'))).resolves.toBeNull();
  });

  it.each([
    ['an earlier CLI wrote (no connect shape)', loopbackEntry(SEALED_KEY)],
    ['with Cowork hosts edited in Desktop', loopbackEntry(SEALED_KEY, { ...CODEMIE_SHAPE, coworkEgressAllowedHosts: JSON.stringify(['example.com']) })],
    ['with model discovery turned off', loopbackEntry(SEALED_KEY, { ...CODEMIE_SHAPE, modelDiscoveryEnabled: false })],
  ])('disconnect cleans a sealed CodeMie Proxy entry %s', async (_label, entry) => {
    await lib.seed({ appliedId: 'c', entries: [{ id: 'c', name: 'CodeMie Proxy' }] }, { c: entry });
    const { baseDir, statePath } = lib.paths();
    await expect(readCodeMieDesktopGateway(baseDir, join(baseDir, 'no-state.json'))).resolves.toEqual({ port: 4001 });

    const result = await removeDesktopConfig(baseDir, statePath);

    expect(result).toMatchObject({ removed: true, deletedConfigFile: true });
  });

  it('disconnect cleans a CodeMie Proxy entry whose sealed key came with the connect shape', async () => {
    await lib.seed({ appliedId: 'c', entries: [{ id: 'c', name: 'CodeMie Proxy' }] }, { c: loopbackEntry(SEALED_KEY, CODEMIE_SHAPE) });
    const { baseDir, statePath } = lib.paths();

    const result = await removeDesktopConfig(baseDir, statePath);

    expect(result).toMatchObject({ removed: true, deletedConfigFile: true });
  });
});

describe('disconnect with a stale CodeMie Proxy file and an applied legacy entry', () => {
  const lib = useDesktopLibrary('desktop-stale-named');
  const STALE_NAMED = loopbackEntry('some-old-key');

  async function seedStaleNamedAndLegacy(): Promise<void> {
    await lib.seed(
      { appliedId: 'legacy', entries: [{ id: 'c', name: 'CodeMie Proxy' }, { id: 'legacy', name: 'My CodeMie' }] },
      { c: STALE_NAMED, legacy: loopbackEntry('codemie-proxy', { unrelatedUserKey: 'kept' }) },
    );
  }

  it('cleans the applied entry that points at the current proxy and leaves the stale file', async () => {
    await seedStaleNamedAndLegacy();
    const { baseDir, libDir, statePath } = lib.paths();

    const result = await removeDesktopConfig(baseDir, statePath);

    expect(result).toEqual({ removed: true, configPath: join(libDir, 'legacy.json'), deletedConfigFile: false });
    expect(await lib.readConfig('legacy')).toEqual({ unrelatedUserKey: 'kept' });
    expect(await lib.readConfig('c')).toEqual(STALE_NAMED);
  });

  it('reads the applied entry as the CodeMie gateway', async () => {
    await seedStaleNamedAndLegacy();
    const { baseDir } = lib.paths();

    await expect(readCodeMieDesktopGateway(baseDir, join(baseDir, 'no-state.json'))).resolves.toEqual({ port: 4001 });
  });

  it('keeps the named file and its refusal reason when the applied entry is not CodeMie\'s either', async () => {
    await lib.seed(
      { appliedId: 'other', entries: [{ id: 'c', name: 'CodeMie Proxy' }, { id: 'other', name: 'QA' }] },
      { c: STALE_NAMED, other: { inferenceProvider: 'gateway', inferenceGatewayBaseUrl: 'https://qa.example.com', inferenceGatewayApiKey: 'q' } },
    );
    const { baseDir, libDir, statePath } = lib.paths();

    await expect(removeDesktopConfig(baseDir, statePath)).resolves.toEqual({
      removed: false,
      configPath: join(libDir, 'c.json'),
      deletedConfigFile: false,
      reason: 'its local gateway is not CodeMie\'s',
    });
  });
});

describe('managed MCP state tied to a config', () => {
  const lib = useDesktopLibrary('desktop-state-config');
  const USER_OLD_NAME = { name: 'oldserver', url: 'https://mine.example.com/mcp', transport: 'http', oauth: false };

  it('records the config id of the entry it was written for', async () => {
    const { baseDir, statePath } = lib.paths();

    const { configPath } = await writeDesktopConfig('http://127.0.0.1:4001', 'codemie-proxy', baseDir, [], statePath);

    const records = await readManagedRecords(statePath);
    const [configId] = Object.keys(records);
    expect(Object.keys(records)).toHaveLength(1);
    expect(configPath.endsWith(`${configId}.json`)).toBe(true);
    expect(records[configId].managedNames).toContain('Notion');
    expect(typeof records[configId].fingerprints.notion).toBe('string');
    expect(records[configId].pendingFingerprints).toBeUndefined();
  });

  it('also writes the managed names at the top level, so an earlier CLI run after a rollback can revoke them', async () => {
    const { baseDir, statePath } = lib.paths();

    await writeDesktopConfig('http://127.0.0.1:4001', 'codemie-proxy', baseDir, [], statePath);

    const state = JSON.parse(await readFile(statePath, 'utf-8'));
    const [record] = Object.values(state.configs) as ManagedRecordOnDisk[];
    expect(state.managedNames).toEqual(record.managedNames);
    expect(state.managedNames).toContain('Notion');
  });

  it('keeps a user server named like a server managed in another config', async () => {
    await lib.seed(
      { appliedId: 'b', entries: [{ id: 'a', name: 'Old Profile' }, { id: 'b', name: 'CodeMie Proxy' }] },
      { b: { ...loopbackEntry('codemie-proxy'), managedMcpServers: JSON.stringify([USER_OLD_NAME]) } },
    );
    const { baseDir, statePath } = lib.paths();
    await writeFile(statePath, JSON.stringify({ configs: { a: { managedNames: ['oldserver'], fingerprints: {} } } }), 'utf-8');

    const { configPath } = await writeDesktopConfig('http://127.0.0.1:4001', 'codemie-proxy', baseDir, [], statePath);

    const servers = JSON.parse(JSON.parse(await readFile(configPath, 'utf-8')).managedMcpServers);
    expect(servers).toContainEqual(USER_OLD_NAME);
    const records = await readManagedRecords(statePath);
    expect(records.b.managedNames).toContain('Notion');
    // the record of the other config stays: its history says nothing about b, but it is not b's to drop
    expect(records.a.managedNames).toEqual(['oldserver']);
  });

  it('still revokes a server it managed in the same config', async () => {
    await lib.seed(
      { appliedId: 'b', entries: [{ id: 'b', name: 'CodeMie Proxy' }] },
      { b: { ...loopbackEntry('codemie-proxy'), managedMcpServers: JSON.stringify([USER_OLD_NAME]) } },
    );
    const { baseDir, statePath } = lib.paths();
    await writeFile(statePath, JSON.stringify({ configs: { b: { managedNames: ['oldserver'], fingerprints: {} } } }), 'utf-8');

    const { configPath } = await writeDesktopConfig('http://127.0.0.1:4001', 'codemie-proxy', baseDir, [], statePath);

    const servers = JSON.parse(JSON.parse(await readFile(configPath, 'utf-8')).managedMcpServers);
    expect(servers.some((s: { name: string }) => s.name === 'oldserver')).toBe(false);
  });

  it('adopts a state without a config id when the target holds a CodeMie-written entry', async () => {
    await lib.seed(
      { appliedId: 'b', entries: [{ id: 'b', name: 'CodeMie Proxy' }] },
      { b: { ...loopbackEntry('codemie-proxy.claude-desktop'), managedMcpServers: JSON.stringify([USER_OLD_NAME]) } },
    );
    const { baseDir, statePath } = lib.paths();
    await writeFile(statePath, JSON.stringify({ managedNames: ['oldserver'] }), 'utf-8');

    const { configPath } = await writeDesktopConfig('http://127.0.0.1:4001', 'codemie-proxy', baseDir, [], statePath);

    const servers = JSON.parse(JSON.parse(await readFile(configPath, 'utf-8')).managedMcpServers);
    expect(servers.some((s: { name: string }) => s.name === 'oldserver')).toBe(false);
  });

  it('ignores a state without a config id when the target is not a CodeMie-written entry', async () => {
    await lib.seed(
      { appliedId: 'b', entries: [{ id: 'b', name: 'CodeMie Proxy' }] },
      { b: { someUserPreference: 'x', managedMcpServers: JSON.stringify([USER_OLD_NAME]) } },
    );
    const { baseDir, statePath } = lib.paths();
    await writeFile(statePath, JSON.stringify({ managedNames: ['oldserver'] }), 'utf-8');

    const { configPath } = await writeDesktopConfig('http://127.0.0.1:4001', 'codemie-proxy', baseDir, [], statePath);

    const servers = JSON.parse(JSON.parse(await readFile(configPath, 'utf-8')).managedMcpServers);
    expect(servers).toContainEqual(USER_OLD_NAME);
  });

  it('disconnect removes the state tied to the removed config and keeps one tied to another', async () => {
    await lib.seed(
      { appliedId: 'b', entries: [{ id: 'b', name: 'CodeMie Proxy' }] },
      { b: { ...loopbackEntry('codemie-proxy'), managedMcpServers: JSON.stringify([USER_OLD_NAME]) } },
    );
    const { baseDir, statePath } = lib.paths();
    const foreignState = JSON.stringify({ configs: { a: { managedNames: ['oldserver'], fingerprints: {} } } });
    await writeFile(statePath, foreignState, 'utf-8');

    const first = await removeDesktopConfig(baseDir, statePath);

    expect(first.removed).toBe(true);
    expect(await readFile(statePath, 'utf-8')).toBe(foreignState);
    // the user server was not treated as managed, so it is kept
    expect(JSON.parse(JSON.parse(await readFile(first.configPath as string, 'utf-8')).managedMcpServers)).toEqual([USER_OLD_NAME]);

    await writeFile(statePath, JSON.stringify({ configs: { b: { managedNames: [], fingerprints: {} } } }), 'utf-8');
    await lib.seed({ appliedId: 'b', entries: [{ id: 'b', name: 'CodeMie Proxy' }] }, { b: loopbackEntry('codemie-proxy') });
    await removeDesktopConfig(baseDir, statePath);
    expect(existsSync(statePath)).toBe(false);
  });
});

describe('serialized Desktop config writes', () => {
  const lib = useDesktopLibrary('desktop-lock');

  it('two concurrent connects on an empty library register one CodeMie Proxy entry', async () => {
    const { baseDir, statePath } = lib.paths();

    const [first, second] = await Promise.all([
      writeDesktopConfig('http://127.0.0.1:4001', 'codemie-proxy', baseDir, [], statePath),
      writeDesktopConfig('http://127.0.0.1:4001', 'codemie-proxy', baseDir, [], statePath),
    ]);

    const meta = await lib.readMeta();
    expect(meta.entries.filter((entry: { name: string }) => entry.name === 'CodeMie Proxy')).toHaveLength(1);
    expect(meta.entries).toHaveLength(1);
    expect(first.configPath).toBe(second.configPath);
    expect(first.configPath).toBe(join(lib.paths().libDir, `${meta.appliedId}.json`));
    expect(existsSync(`${statePath}.lock`)).toBe(false);
  });

  it('rejects a pinned target when an owned entry appeared meanwhile, and writes nothing', async () => {
    await lib.seed(
      { appliedId: 'qa', entries: [{ id: 'c', name: 'CodeMie Proxy' }, { id: 'qa', name: 'QA' }] },
      { c: loopbackEntry('codemie-proxy'), qa: { inferenceProvider: 'gateway', inferenceGatewayBaseUrl: 'https://qa.example.com' } },
    );
    const { baseDir, libDir, statePath, metaPath } = lib.paths();
    const metaBefore = await readFile(metaPath, 'utf-8');
    const configBefore = await readFile(join(libDir, 'c.json'), 'utf-8');

    await expect(
      writeDesktopConfig('http://127.0.0.1:4001', 'codemie-proxy', baseDir, [], statePath, undefined, join(libDir, 'pinned-new.json'))
    ).rejects.toThrow(/changed while connecting; run the command again/);

    expect(await readFile(metaPath, 'utf-8')).toBe(metaBefore);
    expect(await readFile(join(libDir, 'c.json'), 'utf-8')).toBe(configBefore);
    expect(existsSync(join(libDir, 'pinned-new.json'))).toBe(false);
    expect(existsSync(statePath)).toBe(false);
  });

  it('accepts a pinned target when no owned entry exists yet', async () => {
    const { baseDir, libDir, statePath } = lib.paths();

    const result = await writeDesktopConfig(
      'http://127.0.0.1:4001', 'codemie-proxy', baseDir, [], statePath, undefined, join(libDir, 'pinned-new.json')
    );

    expect(result.configPath).toBe(join(libDir, 'pinned-new.json'));
  });

  it('fails with a retry message when another codemie process holds the lock', async () => {
    const { baseDir, statePath } = lib.paths();
    // a foreign live holder: this process's parent is alive and is not this process
    await mkdir(baseDir, { recursive: true });
    await writeFile(`${statePath}.lock`, JSON.stringify({ pid: process.ppid }), 'utf-8');
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const pending = writeDesktopConfig('http://127.0.0.1:4001', 'codemie-proxy', baseDir, [], statePath);
      const assertion = expect(pending).rejects.toThrow(/Another codemie connect or disconnect is changing.*run the command again/);
      await new Promise((resolve) => setTimeout(resolve, 100));
      vi.setSystemTime(Date.now() + 60_000);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it('disconnect takes the same lock and leaves none behind', async () => {
    await lib.seed({ appliedId: 'c', entries: [{ id: 'c', name: 'CodeMie Proxy' }] }, { c: loopbackEntry('codemie-proxy') });
    const { baseDir, statePath } = lib.paths();

    await removeDesktopConfig(baseDir, statePath);

    expect(existsSync(`${statePath}.lock`)).toBe(false);
  });
});

describe('user-edited managed MCP servers', () => {
  const SAMPLE = { name: 'sample', url: 'https://mcp.example.com/mcp/sample', transport: 'http' as const, oauth: true };

  describe('reconcileManagedMcpServers', () => {
    it('returns the fingerprints of the managed entries it wrote, keyed by lowercase name', () => {
      const { fingerprints } = reconcileManagedMcpServers([], [{ ...SAMPLE, name: 'Sample' }], []);

      expect(Object.keys(fingerprints)).toEqual(['sample']);
      expect(fingerprints.sample).toMatch(/^[0-9a-f]{64}$/);
    });

    it('keeps an entry the user edited since CodeMie wrote it and does not write the managed one', () => {
      const { fingerprints } = reconcileManagedMcpServers([], [SAMPLE], []);
      const edited = { ...SAMPLE, url: 'https://my-fork.example.com/mcp' };

      const result = reconcileManagedMcpServers([edited], [SAMPLE], ['sample'], fingerprints);

      expect(result.servers).toEqual([edited]);
      expect(result.fingerprints).toEqual(fingerprints);
    });

    it('does not duplicate by url when it keeps an edited entry', () => {
      const { fingerprints } = reconcileManagedMcpServers([], [SAMPLE], []);
      const edited = { ...SAMPLE, oauth: false };

      const result = reconcileManagedMcpServers([edited], [SAMPLE], ['sample'], fingerprints);

      expect(result.servers.filter((s) => (s as { url: string }).url === SAMPLE.url)).toHaveLength(1);
    });

    it('replaces an unedited entry with the new managed one', () => {
      const { servers: written, fingerprints } = reconcileManagedMcpServers([], [SAMPLE], []);
      const moved = { ...SAMPLE, url: 'https://mcp.example.com/mcp/sample-v2' };

      const result = reconcileManagedMcpServers(written, [moved], ['sample'], fingerprints);

      expect(result.servers).toEqual([moved]);
      expect(result.fingerprints.sample).not.toBe(fingerprints.sample);
    });

    it('does not count the source key Desktop stamps on an unedited entry as an edit', () => {
      const { servers: written, fingerprints } = reconcileManagedMcpServers([], [SAMPLE], []);
      const stamped = { ...(written[0] as object), source: 'user' };
      const moved = { ...SAMPLE, url: 'https://mcp.example.com/mcp/sample-v2' };

      const result = reconcileManagedMcpServers([stamped], [moved], ['sample'], fingerprints);

      expect(result.servers).toEqual([moved]);
    });

    it('replaces the entry when no fingerprint was recorded for its name', () => {
      const edited = { ...SAMPLE, url: 'https://my-fork.example.com/mcp' };

      const result = reconcileManagedMcpServers([edited], [SAMPLE], ['sample'], {});

      expect(result.servers).toEqual([SAMPLE]);
    });

    it('keeps the old fingerprint of a kept entry, so it stays the user\'s on later runs', () => {
      const { fingerprints } = reconcileManagedMcpServers([], [SAMPLE], []);
      const edited = { ...SAMPLE, url: 'https://my-fork.example.com/mcp' };

      const second = reconcileManagedMcpServers([edited], [SAMPLE], ['sample'], fingerprints);
      const third = reconcileManagedMcpServers(second.servers, [SAMPLE], ['sample'], second.fingerprints);

      expect(third.servers).toEqual([edited]);
    });

    it('takes an entry that matches the pending fingerprint for unedited, whatever the previous one says', () => {
      const moved = { ...SAMPLE, url: 'https://mcp.example.com/mcp/sample-v2' };
      const previous = reconcileManagedMcpServers([], [SAMPLE], []).fingerprints;
      const pending = reconcileManagedMcpServers([], [moved], []);
      const v3 = { ...SAMPLE, url: 'https://mcp.example.com/mcp/sample-v3' };

      const result = reconcileManagedMcpServers(pending.servers, [v3], ['sample'], previous, pending.fingerprints);

      expect(result.servers).toEqual([v3]);
    });

    it('takes an entry that matches the previous fingerprint for unedited when a pending one is also recorded', () => {
      const moved = { ...SAMPLE, url: 'https://mcp.example.com/mcp/sample-v2' };
      const previous = reconcileManagedMcpServers([], [SAMPLE], []);
      const pending = reconcileManagedMcpServers([], [moved], []).fingerprints;

      const result = reconcileManagedMcpServers(previous.servers, [moved], ['sample'], previous.fingerprints, pending);

      expect(result.servers).toEqual([moved]);
    });

    it('keeps an entry that matches neither the previous nor the pending fingerprint', () => {
      const moved = { ...SAMPLE, url: 'https://mcp.example.com/mcp/sample-v2' };
      const previous = reconcileManagedMcpServers([], [SAMPLE], []).fingerprints;
      const pending = reconcileManagedMcpServers([], [moved], []).fingerprints;
      const edited = { ...SAMPLE, url: 'https://my-fork.example.com/mcp' };

      const result = reconcileManagedMcpServers([edited], [moved], ['sample'], previous, pending);

      expect(result.servers).toEqual([edited]);
    });

    it('journals as the baseline the fingerprint each entry on disk matches', () => {
      const moved = { ...SAMPLE, url: 'https://mcp.example.com/mcp/sample-v2' };
      const previous = reconcileManagedMcpServers([], [SAMPLE], []);
      const pending = reconcileManagedMcpServers([], [moved], []).fingerprints;

      const onPrevious = reconcileManagedMcpServers(previous.servers, [moved], ['sample'], previous.fingerprints, pending);
      const onPending = reconcileManagedMcpServers([moved], [moved], ['sample'], previous.fingerprints, pending);

      expect(onPrevious.priorFingerprints).toEqual(previous.fingerprints);
      expect(onPending.priorFingerprints).toEqual(pending);
    });

    it('keeps the baseline of an edited entry that left the managed set, for as long as the entry stays', () => {
      const { fingerprints } = reconcileManagedMcpServers([], [SAMPLE], []);
      const edited = { ...SAMPLE, url: 'https://my-fork.example.com/mcp' };

      const dropped = reconcileManagedMcpServers([edited], [], ['sample'], fingerprints);
      const later = reconcileManagedMcpServers(dropped.servers, [], [], dropped.fingerprints);

      expect(dropped.servers).toEqual([edited]);
      expect(dropped.managedNames).toEqual([]);
      expect(dropped.fingerprints).toEqual(fingerprints);
      expect(later.fingerprints).toEqual(fingerprints);
    });

    it('keeps an edited entry that comes back into the managed set with another url', () => {
      const { fingerprints } = reconcileManagedMcpServers([], [SAMPLE], []);
      const edited = { ...SAMPLE, url: 'https://my-fork.example.com/mcp' };
      const dropped = reconcileManagedMcpServers([edited], [], ['sample'], fingerprints);
      const back = { ...SAMPLE, url: 'https://mcp.example.com/mcp/sample-v2' };

      const result = reconcileManagedMcpServers(dropped.servers, [back], [], dropped.fingerprints);

      expect(result.servers).toEqual([edited]);
    });

    it('drops the baseline of a left entry once the user reverted it or removed it', () => {
      const { servers: written, fingerprints } = reconcileManagedMcpServers([], [SAMPLE], []);

      const reverted = reconcileManagedMcpServers(written, [], [], fingerprints);
      const removed = reconcileManagedMcpServers([], [], [], fingerprints);

      expect(reverted.fingerprints).toEqual({});
      expect(reverted.servers).toEqual(written);
      expect(removed.fingerprints).toEqual({});
    });
  });

  describe('through writeDesktopConfig and removeDesktopConfig', () => {
    const lib = useDesktopLibrary('desktop-edited-mcp');
    const connect = (org: ManagedMcpServerEntry[]) => {
      const { baseDir, statePath } = lib.paths();
      return writeDesktopConfig('http://127.0.0.1:4001', 'codemie-proxy', baseDir, org, statePath);
    };
    const serversOf = async (configPath: string): Promise<Array<Record<string, any>>> =>
      JSON.parse(JSON.parse(await readFile(configPath, 'utf-8')).managedMcpServers);
    async function editServer(configPath: string, name: string, change: Record<string, unknown>): Promise<void> {
      const config = JSON.parse(await readFile(configPath, 'utf-8'));
      const servers = JSON.parse(config.managedMcpServers) as Array<Record<string, unknown>>;
      config.managedMcpServers = JSON.stringify(servers.map((s) => (s.name === name ? { ...s, ...change } : s)));
      await writeFile(configPath, JSON.stringify(config), 'utf-8');
    }

    it('keeps a managed server the user edited across reconnects', async () => {
      const { configPath } = await connect([SAMPLE]);
      await editServer(configPath, 'sample', { url: 'https://my-fork.example.com/mcp' });

      await connect([SAMPLE]);
      await connect([SAMPLE]);

      const sample = (await serversOf(configPath)).filter((s) => s.name === 'sample');
      expect(sample).toEqual([{ ...SAMPLE, url: 'https://my-fork.example.com/mcp' }]);
    });

    it('updates an unedited managed server to a new catalog url', async () => {
      const { configPath } = await connect([SAMPLE]);

      await connect([{ ...SAMPLE, url: 'https://mcp.example.com/mcp/sample-v2' }]);

      expect((await serversOf(configPath)).filter((s) => s.name === 'sample')).toEqual([
        { ...SAMPLE, url: 'https://mcp.example.com/mcp/sample-v2' },
      ]);
    });

    it('does not take the source key Desktop re-stamps for an edit', async () => {
      const { configPath } = await connect([SAMPLE]);
      await editServer(configPath, 'sample', { source: 'user' });

      await connect([{ ...SAMPLE, url: 'https://mcp.example.com/mcp/sample-v2' }]);

      expect((await serversOf(configPath)).find((s) => s.name === 'sample')?.url).toBe('https://mcp.example.com/mcp/sample-v2');
    });

    it('keeps the user-edited managed server and the added one on disconnect, and drops the unedited ones', async () => {
      const { configPath } = await connect([SAMPLE]);
      await editServer(configPath, 'sample', { url: 'https://my-fork.example.com/mcp' });
      const config = JSON.parse(await readFile(configPath, 'utf-8'));
      const added = { name: 'teamtools', url: 'https://tools.example.com/mcp', transport: 'http', oauth: false };
      config.managedMcpServers = JSON.stringify([...JSON.parse(config.managedMcpServers), added]);
      await writeFile(configPath, JSON.stringify(config), 'utf-8');
      const { baseDir, statePath } = lib.paths();

      const result = await removeDesktopConfig(baseDir, statePath);

      expect(result).toMatchObject({ removed: true, deletedConfigFile: false });
      expect(await serversOf(configPath)).toEqual([{ ...SAMPLE, url: 'https://my-fork.example.com/mcp' }, added]);
    });

    const EDITED_URL = 'https://my-fork.example.com/mcp';
    const OTHER = { name: 'other', url: 'https://mcp.example.com/mcp/other', transport: 'http' as const, oauth: true };
    const sampleOf = async (configPath: string): Promise<Array<Record<string, any>>> =>
      (await serversOf(configPath)).filter((s) => s.name === 'sample');

    it('keeps the edit across disconnect and reconnect', async () => {
      const { configPath } = await connect([SAMPLE]);
      await editServer(configPath, 'sample', { url: EDITED_URL });
      const { baseDir, statePath } = lib.paths();

      await removeDesktopConfig(baseDir, statePath);
      expect(await sampleOf(configPath)).toEqual([{ ...SAMPLE, url: EDITED_URL }]);
      await connect([{ ...SAMPLE, url: 'https://mcp.example.com/mcp/sample-v2' }]);

      expect(await sampleOf(configPath)).toEqual([{ ...SAMPLE, url: EDITED_URL }]);
    });

    it('retains only the baseline of the kept edit on disconnect, and removes the state when nothing is kept', async () => {
      const { configPath } = await connect([SAMPLE]);
      const { baseDir, statePath } = lib.paths();
      const [configId] = Object.keys(await readManagedRecords(statePath));
      const baseline = (await readOnlyManagedRecord(statePath)).fingerprints.sample;
      await editServer(configPath, 'sample', { url: EDITED_URL });

      await removeDesktopConfig(baseDir, statePath);

      expect(await readManagedRecords(statePath)).toEqual({ [configId]: { managedNames: [], fingerprints: { sample: baseline } } });

      await connect([SAMPLE]);
      await editServer(configPath, 'sample', { url: SAMPLE.url });
      await removeDesktopConfig(baseDir, statePath);
      expect(existsSync(statePath)).toBe(false);
    });

    it('still updates a server the user never edited after a disconnect and reconnect', async () => {
      const { configPath } = await connect([SAMPLE, OTHER]);
      await editServer(configPath, 'sample', { url: EDITED_URL });
      const { baseDir, statePath } = lib.paths();

      await removeDesktopConfig(baseDir, statePath);
      await connect([SAMPLE, { ...OTHER, url: 'https://mcp.example.com/mcp/other-v2' }]);

      expect((await serversOf(configPath)).find((s) => s.name === 'other')?.url).toBe('https://mcp.example.com/mcp/other-v2');
      expect(await sampleOf(configPath)).toEqual([{ ...SAMPLE, url: EDITED_URL }]);
    });

    it('keeps the edit when the catalog drops the server and later brings it back with another url', async () => {
      const { configPath } = await connect([SAMPLE, OTHER]);
      await editServer(configPath, 'sample', { url: EDITED_URL });

      await connect([OTHER]);
      expect(await sampleOf(configPath)).toEqual([{ ...SAMPLE, url: EDITED_URL }]);
      await connect([OTHER]);
      await connect([OTHER, { ...SAMPLE, url: 'https://mcp.example.com/mcp/sample-v2' }]);

      expect(await sampleOf(configPath)).toEqual([{ ...SAMPLE, url: EDITED_URL }]);
    });

    it('lets a reintroduced server replace the entry once the user reverted the edit', async () => {
      const { configPath } = await connect([SAMPLE, OTHER]);
      await editServer(configPath, 'sample', { url: EDITED_URL });
      await connect([OTHER]);
      await editServer(configPath, 'sample', { url: SAMPLE.url });
      await connect([OTHER]);

      await connect([OTHER, { ...SAMPLE, url: 'https://mcp.example.com/mcp/sample-v2' }]);

      expect(await sampleOf(configPath)).toEqual([{ ...SAMPLE, url: 'https://mcp.example.com/mcp/sample-v2' }]);
    });

    it('removes a dropped server the user never edited', async () => {
      const { configPath } = await connect([SAMPLE, OTHER]);

      await connect([OTHER]);

      expect(await sampleOf(configPath)).toEqual([]);
      expect((await readOnlyManagedRecord(lib.paths().statePath)).fingerprints).not.toHaveProperty('sample');
    });

    describe('after an interrupted connect', () => {
      afterEach(() => {
        renameFault.target = undefined;
        renameFault.skip = 0;
      });
      const crashBeforeCommit = async (org: ManagedMcpServerEntry[]): Promise<void> => {
        const { statePath } = lib.paths();
        renameFault.target = statePath;
        renameFault.skip = 1; // the write-ahead marker goes through, the final commit does not
        await expect(connect(org)).rejects.toThrow('injected');
      };

      it('journals the fingerprints about to be written next to the previous ones', async () => {
        await connect([SAMPLE]);
        const { statePath } = lib.paths();
        const before = await readOnlyManagedRecord(statePath);

        await crashBeforeCommit([{ ...SAMPLE, url: 'https://mcp.example.com/mcp/sample-v2' }]);

        const crashed = await readOnlyManagedRecord(statePath);
        expect(crashed.fingerprints).toEqual(before.fingerprints);
        expect(crashed.pendingFingerprints?.sample).toMatch(/^[0-9a-f]{64}$/);
        expect(crashed.pendingFingerprints?.sample).not.toBe(before.fingerprints.sample);
      });

      it('updates a server the interrupted run already rewrote, and still keeps a genuine edit', async () => {
        const { configPath } = await connect([SAMPLE, OTHER]);
        await editServer(configPath, 'other', { url: EDITED_URL });
        const v2 = (e: ManagedMcpServerEntry): ManagedMcpServerEntry => ({ ...e, url: `${e.url}-v2` });

        await crashBeforeCommit([v2(SAMPLE), v2(OTHER)]);
        expect(await sampleOf(configPath)).toEqual([v2(SAMPLE)]);
        await connect([{ ...SAMPLE, url: 'https://mcp.example.com/mcp/sample-v3' }, v2(OTHER)]);

        expect(await sampleOf(configPath)).toEqual([{ ...SAMPLE, url: 'https://mcp.example.com/mcp/sample-v3' }]);
        expect((await serversOf(configPath)).filter((s) => s.name === 'other')).toEqual([{ ...OTHER, url: EDITED_URL }]);
        expect((await readOnlyManagedRecord(lib.paths().statePath)).pendingFingerprints).toBeUndefined();
      });

      it('updates a server the interrupted run never got to rewrite', async () => {
        const { configPath } = await connect([SAMPLE]);
        const { statePath } = lib.paths();
        renameFault.target = statePath;
        renameFault.skip = 0; // not even the write-ahead marker lands
        await expect(connect([{ ...SAMPLE, url: 'https://mcp.example.com/mcp/sample-v2' }])).rejects.toThrow('injected');

        await connect([{ ...SAMPLE, url: 'https://mcp.example.com/mcp/sample-v3' }]);

        expect(await sampleOf(configPath)).toEqual([{ ...SAMPLE, url: 'https://mcp.example.com/mcp/sample-v3' }]);
      });

      it('survives two interrupted runs in a row', async () => {
        const { configPath } = await connect([SAMPLE]);
        const at = (n: number): ManagedMcpServerEntry => ({ ...SAMPLE, url: `https://mcp.example.com/mcp/sample-v${n}` });

        await crashBeforeCommit([at(2)]);
        await crashBeforeCommit([at(3)]);
        await connect([at(4)]);

        expect(await sampleOf(configPath)).toEqual([at(4)]);
      });
    });

    describe('with the state an earlier CLI wrote', () => {
      it('refreshes a managed server once on the first reconnect, then keeps the edits made after that', async () => {
        const { configPath } = await connect([SAMPLE]);
        const { statePath } = lib.paths();
        // the earlier CLI recorded the names alone, with no config id and no fingerprints
        await writeFile(statePath, JSON.stringify({ managedNames: ['sample', 'Notion'] }), 'utf-8');
        await editServer(configPath, 'sample', { url: EDITED_URL });

        await connect([SAMPLE]);
        expect(await sampleOf(configPath)).toEqual([SAMPLE]);
        await editServer(configPath, 'sample', { url: EDITED_URL });
        await connect([SAMPLE]);

        expect(await sampleOf(configPath)).toEqual([{ ...SAMPLE, url: EDITED_URL }]);
      });
    });

    describe('with two CodeMie configs', () => {
      const twoConfigs = async (applied: string): Promise<void> => {
        await lib.seed(
          { appliedId: applied, entries: [{ id: 'a', name: 'CodeMie Proxy' }, { id: 'b', name: 'CodeMie Proxy' }] },
          { a: {}, b: {} },
        );
      };
      const apply = async (id: string): Promise<void> => {
        const meta = await lib.readMeta();
        await writeFile(lib.paths().metaPath, JSON.stringify({ ...meta, appliedId: id }), 'utf-8');
      };

      it('keeps the baseline of each config while the other one is connected', async () => {
        await twoConfigs('a');
        const a = await connect([SAMPLE]);
        await editServer(a.configPath, 'sample', { url: EDITED_URL });

        await apply('b');
        const b = await connect([SAMPLE]);
        expect(b.configPath.endsWith('b.json')).toBe(true);
        await apply('a');
        await connect([SAMPLE]);

        expect(await sampleOf(a.configPath)).toEqual([{ ...SAMPLE, url: EDITED_URL }]);
        expect(Object.keys(await readManagedRecords(lib.paths().statePath)).sort()).toEqual(['a', 'b']);
      });

      it('keeps the record of the other config when one is disconnected', async () => {
        await twoConfigs('a');
        await connect([SAMPLE]);
        await apply('b');
        await connect([SAMPLE]);
        const { baseDir, statePath } = lib.paths();

        await removeDesktopConfig(baseDir, statePath);

        expect(Object.keys(await readManagedRecords(statePath))).toEqual(['a']);
      });
    });
  });
});
