/**
 * Proxy command tests
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import chalk from 'chalk';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NPM_WIN32_SHIMS } from '../../../../../tests/helpers/npm-shims.js';
import { logger as fileGraphLogger } from '@/utils/logger.js';

vi.mock('../../../../utils/config.js', () => {
  const load = vi.fn();
  return {
  ConfigLoader: {
    load,
    listProfiles: vi.fn(),
    getActiveProfileName: vi.fn(),
    resolveProfileIdentity: vi.fn(),
    loadGlobalConfigProfile: vi.fn().mockResolvedValue({}),
    loadLocalConfigProfile: vi.fn().mockResolvedValue({}),
    // The profile's global analytics project: unless a test says otherwise, the project of the config `load` answers
    // for that name (read from the mock's implementation, so no `load` call is recorded for it).
    analyticsProjectOf: vi.fn(async (name?: string) => {
      const config = await load.getMockImplementation()?.(process.cwd(), name ? { name } : undefined);
      return (config as { codeMieProject?: string } | undefined)?.codeMieProject;
    }),
  },
  };
});
// No target profile (a local-mode daemon) unless a test names one: the analytics-project report stays silent.
vi.mock('../cold-start-target.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../cold-start-target.js')>()),
  coldStartTarget: vi.fn(async () => undefined),
}));
vi.mock('@/agents/core/evidence/hook-identity.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/agents/core/evidence/hook-identity.js')>();
  return { currentEvidenceIdentity: vi.fn(actual.currentEvidenceIdentity) };
});
vi.mock('@/agents/core/evidence/consent-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/agents/core/evidence/consent-store.js')>();
  return { ...actual, listConsents: vi.fn(actual.listConsents) };
});

vi.mock('../../../../providers/index.js', () => ({
  ProviderRegistry: {
    getProvider: vi.fn(),
  },
}));

vi.mock('../daemon-manager.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../daemon-manager.js')>();
  const checkStatus = vi.fn();
  return {
    isOlderDaemon: actual.isOlderDaemon,
    checkStatus,
    // The read without the lock finds the daemon `checkStatus` finds, unless a test says otherwise.
    readDaemonStatus: vi.fn((...args: Parameters<typeof actual.readDaemonStatus>) => checkStatus(...args)),
    readState: vi.fn(),
    writeState: vi.fn(),
    spawnDaemon: vi.fn(),
    stopDaemon: vi.fn(),
    readConnectionRecord: vi.fn(),
    writeConnectionRecord: vi.fn(),
    writeConnectionPort: vi.fn(),
    clearLegacyClientIdentity: vi.fn(),
    hasLegacyClientIdentity: vi.fn(),
    seedConnectionRecord: vi.fn(),
    isDaemonAlive: vi.fn(),
    DEFAULT_GATEWAY_KEY: actual.DEFAULT_GATEWAY_KEY,
    DEFAULT_STATE_FILE: actual.DEFAULT_STATE_FILE,
  };
});
// The local daemon's process is never spawned: a test answers the state it would write.
vi.mock('../daemon-process.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../daemon-process.js')>()),
  launchDaemonProcess: vi.fn(),
  daemonEntry: vi.fn(),
}));
// The CLI's own version is read from its package.json: every test pins it.
vi.mock('@/utils/cli-updater.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/cli-updater.js')>()),
  getCurrentCliVersion: vi.fn(async () => '0.17.0'),
}));

vi.mock('../doctor/compose.js', () => ({
  composeProxyDoctor: vi.fn(),
}));

vi.mock('../health-check.js', () => ({
  checkProxyHealth: vi.fn(),
}));

vi.mock('../connectors/claude-code-otlp-endpoint.js', () => ({
  checkClaudeCodeOtlpEndpoint: vi.fn().mockResolvedValue(null),
  readConfiguredOtlpPort: vi.fn().mockResolvedValue(null),
  refreshClaudeCodeOtlpEndpoint: vi.fn().mockResolvedValue(false),
}));

vi.mock('../analytics-connectors.js', () => ({
  hasActiveAnalyticsConnector: vi.fn().mockResolvedValue(false),
  // No connector holds a project list, so connect's scope confirmation asks nothing.
  ANALYTICS_CONNECTORS: [],
}));

vi.mock('../delivery-health.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../delivery-health.js')>()),
  collectDeliveryHealth: vi.fn().mockResolvedValue({ status: 'unknown', pendingBytes: 0 }),
}));

vi.mock('../connectors/desktop-connect.js', () => ({
  connectDesktop: vi.fn(),
}));
vi.mock('../connectors/desktop.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../connectors/desktop.js')>()),
  describeManagedSettingsOverride: vi.fn().mockReturnValue(null),
  getDesktopBaseDir: vi.fn().mockReturnValue('/mock/desktop/base'),
  getDesktopConfigPath: vi.fn(async () => '/mock/desktop/base/configLibrary/applied.json'),
  getCodeMieDesktopConfigPath: vi.fn(async () => '/mock/desktop/base/configLibrary/codemie.json'),
  mapCanonicalToDesktop: vi.fn().mockReturnValue([]),
  readDesktopGateway: vi.fn().mockResolvedValue(null),
}));

vi.mock('../connectors/vscode.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../connectors/vscode.js')>()),
  writeVsCodeLanguageModelsConfig: vi.fn(),
}));

// The PATH lookup of the first `codemie` finds none unless a test points it at an install of its own.
vi.mock('@/utils/processes.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/processes.js')>()),
  getCommandPath: vi.fn(async () => null),
}));

// The lookup of this install's own package runs as it is unless a test makes it fail.
vi.mock('@/utils/active-cli.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/utils/active-cli.js')>();
  return { ...actual, findFirstManifest: vi.fn(actual.findFirstManifest) };
});

vi.mock('../connectors/managed-mcp-remote.js', () => ({
  fetchManagedMcpServers: vi.fn().mockResolvedValue([]),
}));

vi.mock('../inspect-desktop.js', () => ({
  printDesktopInspection: vi.fn(),
}));

// The account's projects the project access check fetches (the network boundary); the real request unless a test sets one.
const userInfo = vi.hoisted(() => vi.fn());
vi.mock('@/providers/core/codemie-auth-helpers.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/providers/core/codemie-auth-helpers.js')>();
  return {
    ...actual,
    fetchCodeMieUserInfo: (...args: Parameters<typeof actual.fetchCodeMieUserInfo>) =>
      userInfo.getMockImplementation() ? userInfo(...args) : actual.fetchCodeMieUserInfo(...args),
  };
});

// The SSO cookie record stored for each URL the resolver looks up; no JWT and no global record are stored.
const storedCookies = vi.hoisted(() => vi.fn());
vi.mock('../../../../utils/security.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../utils/security.js')>()),
  CredentialStore: {
    getInstance: () => ({
      retrieveSSOCredentials: async (url?: string) => (url === undefined ? null : storedCookies(url)),
      retrieveJWTCredentials: async () => null,
      clearSSOCredentials: async () => undefined,
      clearJWTCredentials: async () => undefined,
    }),
  },
}));

vi.mock('../../../../cli/commands/skills/setup/sync.js', () => ({
  syncRegisteredSkills: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../../../cli/commands/skills/setup/sync-plugin.js', () => ({
  syncPluginSkills: vi.fn().mockResolvedValue(undefined),
}));

// These tests exercise the credential checks that run after the non-interactive
// guard for --claude-code-otlp; vitest has no TTY, so pretend there is one.
vi.mock('@/utils/interactive.js', () => ({
  isNonInteractiveEnvironment: vi.fn().mockReturnValue(false),
  canPromptForProject: vi.fn().mockReturnValue(true),
}));
// The Claude adapter's provider settings check has its own tests; here its gate finds no conflict and never reads real settings.
vi.mock('@/agents/plugins/claude/cloud-provider-conflict/gate.js', () => ({
  detectAndAsk: vi.fn(async () => ({ kind: 'proceed', token: { plan: null, deps: {} } })),
  applyConsented: vi.fn(async () => ({ backupDir: null, files: [], changed: [] })),
}));

/**
 * Every logger instance this file's module graphs wrote with: each vi.resetModules gives a graph its own, and code
 * of an earlier graph still writes with that graph's instance — the graph of this file's own imports included: a
 * mocked module first loaded there survives every reset. Each is closed before a temporary CODEMIE_HOME is
 * removed — Windows does not remove a directory that holds an open log file.
 */
const loggers = new Set<typeof fileGraphLogger>([fileGraphLogger]);
async function closeLoggers(): Promise<void> {
  loggers.add((await import('@/utils/logger.js')).logger);
  await Promise.all([...loggers].map((instance) => instance.close()));
}

/**
 * Runs `fn` with a CODEMIE_HOME of its own whose daemon lock another live process holds (this process's pid, no
 * start time), on a clock a second ahead at every read. `releaseAtRead` frees the lock at that clock read, as
 * the holder finishing; without it a lock wait reaches its budget in a few polls.
 */
async function withHeldLock<T>(fn: (lockPath: string) => Promise<T>, releaseAtRead?: number): Promise<T> {
  const home = await mkdtemp(join(tmpdir(), 'daemon-lock-'));
  const lockPath = join(home, 'proxy-daemon.lock');
  const previous = process.env.CODEMIE_HOME;
  process.env.CODEMIE_HOME = home;
  await writeFile(lockPath, JSON.stringify({ pid: process.pid }));
  const realNow = Date.now.bind(Date);
  let reads = 0;
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => {
    reads++;
    if (reads === releaseAtRead) unlinkSync(lockPath);
    return releaseAtRead === undefined ? realNow() + 1000 * reads : realNow();
  });
  try {
    return await fn(lockPath);
  } finally {
    clock.mockRestore();
    process.env.CODEMIE_HOME = previous;
    await closeLoggers();
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

/**
 * A home of its own, fresh for each test, for every client config, hook file and Desktop config a connect, a start,
 * a restart or a status reads, and a connect, a start or a restart moves to its named key; the record's identity
 * removal is pointed back at the module's mock once the test ends.
 */
/** A stored SSO login with its environment and verified owner: the background destination a connect saves is built from it. */
const SSO_LOGIN = { cookies: { session: 'c' }, apiUrl: 'https://example.com/code-assistant-api', email: 'u@example.com' };

let clientHome: string;
beforeEach(async () => {
  clientHome = await mkdtemp(join(tmpdir(), 'proxy-client-home-'));
  for (const name of ['HOME', 'USERPROFILE', 'CODEMIE_HOME', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME']) {
    vi.stubEnv(name, clientHome);
  }
  vi.stubEnv('CODEX_HOME', join(clientHome, '.codex'));
  vi.stubEnv('COPILOT_HOME', join(clientHome, '.copilot'));
  vi.stubEnv('PI_CODING_AGENT_DIR', join(clientHome, '.omp', 'agent'));
});
afterEach(async () => {
  const daemon = await import('../daemon-manager.js');
  vi.mocked(daemon.clearLegacyClientIdentity).mockReset();
  vi.mocked(daemon.hasLegacyClientIdentity).mockReset();
  userInfo.mockReset();
  vi.unstubAllEnvs();
  await closeLoggers();
  await rm(clientHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

interface ClientFiles {
  record: string;
  codex: string;
  vscode: string;
  desktop: string;
}

const olderCodexConfig = (key: string): string => [
  '# >>> codemie proxy connect (codex-desktop) header - managed block, do not edit',
  'model_provider = "codemie"',
  'model = "gpt-5"',
  '# <<< codemie proxy connect (codex-desktop) header',
  '',
  '# >>> codemie proxy connect (codex-desktop) provider - managed block, do not edit',
  '[model_providers.codemie]',
  'name = "CodeMie"',
  'base_url = "http://127.0.0.1:4001/v1"',
  'wire_api = "responses"',
  '[model_providers.codemie.http_headers]',
  `Authorization = "Bearer ${key}"`,
  '# <<< codemie proxy connect (codex-desktop) provider',
  '',
].join('\n');

/**
 * Under `home`: the connection record `record`, which the record's identity removal reads and rewrites; with `key`,
 * a Codex config, a VS Code Claude Code settings file and Claude Desktop's applied entry, each on port 4001 holding
 * `key`. Gives the four paths.
 */
async function arrangeClientFiles(home: string, record: Record<string, unknown>, key?: string): Promise<ClientFiles> {
  const { getClaudeDesktopBaseDir } = await import('@/telemetry/clients/claude-desktop/claude-desktop.paths.js');
  const { getVsCodeProductDir } = await import('../connectors/vscode.js');
  const files: ClientFiles = {
    record: join(home, 'proxy-connection.json'),
    codex: join(home, '.codex', 'config.toml'),
    vscode: join(getVsCodeProductDir(false), 'User', 'settings.json'),
    desktop: join(getClaudeDesktopBaseDir(), 'configLibrary', 'cfg.json'),
  };
  const writeAt = async (path: string, text: string): Promise<void> => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text);
  };
  await writeAt(files.record, JSON.stringify(record));
  if (key !== undefined) {
    await writeAt(files.codex, olderCodexConfig(key));
    await writeAt(files.vscode, JSON.stringify({
      'claudeCode.environmentVariables': [
        { name: 'ANTHROPIC_BASE_URL', value: 'http://127.0.0.1:4001' },
        { name: 'ANTHROPIC_AUTH_TOKEN', value: key },
      ],
    }));
    await writeAt(join(dirname(files.desktop), '_meta.json'), JSON.stringify({ appliedId: 'cfg' }));
    await writeAt(files.desktop, JSON.stringify({
      inferenceProvider: 'gateway', inferenceGatewayBaseUrl: 'http://127.0.0.1:4001', inferenceGatewayApiKey: key,
    }));
  }
  const daemon = await import('../daemon-manager.js');
  const actual = await vi.importActual<typeof import('../daemon-manager.js')>('../daemon-manager.js');
  vi.mocked(daemon.clearLegacyClientIdentity).mockImplementation(() => actual.clearLegacyClientIdentity(files.record));
  vi.mocked(daemon.hasLegacyClientIdentity).mockImplementation(() => actual.hasLegacyClientIdentity(files.record));
  return files;
}

/** A record an older CLI left: its client identity names Claude Desktop. */
const OLDER_RECORD = { version: 1, profile: 'work', clientType: 'claude-desktop', telemetryMode: 'claude-desktop', updatedAt: '' };

const MOVED_LINES = [
  chalk.green('✓ Claude Desktop moved to its own key — Restart Claude Desktop to apply changes.'),
  chalk.green('✓ VS Code Claude Code extension moved to its own key — Reload VS Code to apply changes.'),
  chalk.green('✓ Codex desktop moved to its own key — Quit and reopen the ChatGPT desktop app to apply the change.'),
];

/**
 * Each config of `files` holds its named key of `key`, `lines` print the three moved lines after the `✓ Proxy …` line,
 * and the record holds neither field of the older CLI's identity.
 */
async function expectMovedToNamedKeys(files: ClientFiles, key: string, lines: string[]): Promise<void> {
  expect(await readFile(files.codex, 'utf-8')).toContain(`Authorization = "Bearer ${key}.codex-desktop"`);
  expect(JSON.parse(await readFile(files.vscode, 'utf-8'))['claudeCode.environmentVariables']).toContainEqual(
    { name: 'ANTHROPIC_AUTH_TOKEN', value: `${key}.vscode-claude-code` }
  );
  expect(JSON.parse(await readFile(files.desktop, 'utf-8')).inferenceGatewayApiKey).toBe(`${key}.claude-desktop`);
  const proxyLine = lines.findIndex((line) => line.includes('✓ Proxy '));
  const moved = (line: string): boolean => line.includes('moved to its own key');
  expect(proxyLine).toBeGreaterThanOrEqual(0);
  expect(lines.filter(moved)).toEqual(MOVED_LINES);
  expect(lines.slice(proxyLine + 1).filter(moved)).toEqual(MOVED_LINES);
  const record = JSON.parse(await readFile(files.record, 'utf-8')) as Record<string, unknown>;
  expect(record).not.toHaveProperty('clientType');
  expect(record).not.toHaveProperty('telemetryMode');
}

// A test that connects Claude Desktop leaves the shared mock as it found it: not connected.
afterEach(async () => {
  const { readDesktopGateway } = await import('../connectors/desktop.js');
  vi.mocked(readDesktopGateway).mockResolvedValue(null);
});

describe('proxy connect --claude-desktop', () => {
  let consoleLogSpy: ReturnType<typeof vi.spyOn>;
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    // The signed-in account holds the profiles' project: a project access check that cannot be made stops connect.
    userInfo.mockResolvedValue({ applications: ['proj'], applications_admin: [] });

    consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((code?: string | number | null | undefined) => {
      throw new Error(`process.exit:${code}`);
    });
  });

  afterEach(() => {
    consoleLogSpy.mockRestore();
    consoleErrorSpy.mockRestore();
    exitSpy.mockRestore();
  });

  it('does not spawn the daemon when selected SSO profile has no stored credentials', async () => {
    const { ConfigLoader } = await import('../../../../utils/config.js');
    const { ProviderRegistry } = await import('../../../../providers/index.js');
    const { checkStatus } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    const { createProxyCommand } = await import('../index.js');

    vi.mocked(checkStatus).mockResolvedValue({ running: false, state: null });
    vi.mocked(ConfigLoader.load).mockResolvedValue({
      name: 'codemie-new',
      provider: 'ai-run-sso',
      baseUrl: 'https://codemie.lab.epam.com/code-assistant-api',
      codeMieUrl: 'https://codemie.lab.epam.com',
    } as Awaited<ReturnType<typeof ConfigLoader.load>>);
    vi.mocked(ProviderRegistry.getProvider).mockReturnValue({
      name: 'ai-run-sso',
      authType: 'sso',
    } as ReturnType<typeof ProviderRegistry.getProvider>);
    storedCookies.mockResolvedValue(null);

    const command = createProxyCommand();
    await expect(
      command.parseAsync(['connect', '--claude-desktop', '--profile', 'codemie-new'], { from: 'user' })
    ).rejects.toThrow('process.exit:1');

    expect(spawnDaemon).not.toHaveBeenCalled();
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      expect.stringContaining("No active CodeMie session for profile 'codemie-new'.")
    );
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      '  Sign in first — run: codemie profile login --url https://codemie.lab.epam.com'
    );
  });

  it('prints the bare login command when the selected profile is the active profile', async () => {
    const { ConfigLoader } = await import('../../../../utils/config.js');
    const { ProviderRegistry } = await import('../../../../providers/index.js');
    const { checkStatus } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    const { createProxyCommand } = await import('../index.js');

    vi.mocked(checkStatus).mockResolvedValue({ running: false, state: null });
    vi.mocked(ConfigLoader.getActiveProfileName).mockResolvedValue('codemie-new');
    vi.mocked(ConfigLoader.load).mockResolvedValue({
      name: 'codemie-new',
      provider: 'ai-run-sso',
      baseUrl: 'https://codemie.lab.epam.com/code-assistant-api',
      codeMieUrl: 'https://codemie.lab.epam.com',
    } as Awaited<ReturnType<typeof ConfigLoader.load>>);
    vi.mocked(ProviderRegistry.getProvider).mockReturnValue({
      name: 'ai-run-sso',
      authType: 'sso',
    } as ReturnType<typeof ProviderRegistry.getProvider>);
    storedCookies.mockResolvedValue(null);

    const command = createProxyCommand();
    await expect(
      command.parseAsync(['connect', '--claude-desktop', '--profile', 'codemie-new'], { from: 'user' })
    ).rejects.toThrow('process.exit:1');

    expect(spawnDaemon).not.toHaveBeenCalled();
    expect(consoleErrorSpy).toHaveBeenCalledWith('  Sign in first — run: codemie profile login');
    expect(consoleErrorSpy).not.toHaveBeenCalledWith(expect.stringContaining('--url'));
    vi.mocked(ConfigLoader.getActiveProfileName).mockReset();
  });

  it('checks both credential URLs and suggests the selected profile URL when workspace URL differs', async () => {
    const { ConfigLoader } = await import('../../../../utils/config.js');
    const { ProviderRegistry } = await import('../../../../providers/index.js');
    const { checkStatus } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    const { createProxyCommand } = await import('../index.js');

    vi.mocked(checkStatus).mockResolvedValue({ running: false, state: null });
    vi.mocked(ConfigLoader.load).mockResolvedValue({
      name: 'codemie-new',
      provider: 'ai-run-sso',
      baseUrl: 'https://codemie-preview.lab.epam.com/code-assistant-api',
      codeMieUrl: 'https://codemie.lab.epam.com',
    } as Awaited<ReturnType<typeof ConfigLoader.load>>);
    vi.mocked(ProviderRegistry.getProvider).mockReturnValue({
      name: 'ai-run-sso',
      authType: 'sso',
    } as ReturnType<typeof ProviderRegistry.getProvider>);
    const retrieveCookies = vi.fn().mockResolvedValue(null);
    storedCookies.mockImplementation(retrieveCookies);

    const command = createProxyCommand();
    await expect(
      command.parseAsync(['connect', '--claude-code-otlp', '--profile', 'codemie-new'], { from: 'user' })
    ).rejects.toThrow('process.exit:1');

    expect(spawnDaemon).not.toHaveBeenCalled();
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      '  Sign in first — run: codemie profile login --url https://codemie-preview.lab.epam.com'
    );
    expect(retrieveCookies).toHaveBeenNthCalledWith(
      1,
      'https://codemie-preview.lab.epam.com/code-assistant-api'
    );
    expect(retrieveCookies).toHaveBeenNthCalledWith(2, 'https://codemie.lab.epam.com');
  });

  it('suggests an explicit profile URL when CodeMie URL is unavailable', async () => {
    const { ConfigLoader } = await import('../../../../utils/config.js');
    const { ProviderRegistry } = await import('../../../../providers/index.js');
    const { checkStatus } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    const { createProxyCommand } = await import('../index.js');

    vi.mocked(checkStatus).mockResolvedValue({ running: false, state: null });
    vi.mocked(ConfigLoader.load).mockResolvedValue({
      name: 'codemie-new',
      provider: 'ai-run-sso',
      baseUrl: 'https://codemie.lab.epam.com/code-assistant-api',
    } as Awaited<ReturnType<typeof ConfigLoader.load>>);
    vi.mocked(ProviderRegistry.getProvider).mockReturnValue({
      name: 'ai-run-sso',
      authType: 'sso',
    } as ReturnType<typeof ProviderRegistry.getProvider>);
    storedCookies.mockResolvedValue(null);

    const command = createProxyCommand();
    await expect(
      command.parseAsync(['connect', '--claude-code-otlp', '--profile', 'codemie-new'], { from: 'user' })
    ).rejects.toThrow('process.exit:1');

    expect(spawnDaemon).not.toHaveBeenCalled();
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      '  Sign in first — run: codemie profile login --url https://codemie.lab.epam.com'
    );
  });

  it('prints Failed to verify credentials and exits 1 when the credential lookup throws', async () => {
    const { ConfigLoader } = await import('../../../../utils/config.js');
    const { ProviderRegistry } = await import('../../../../providers/index.js');
    const { checkStatus } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    const { createProxyCommand } = await import('../index.js');

    vi.mocked(checkStatus).mockResolvedValue({ running: false, state: null });
    vi.mocked(ConfigLoader.load).mockResolvedValue({
      name: 'codemie-new',
      provider: 'ai-run-sso',
      baseUrl: 'https://codemie.lab.epam.com/code-assistant-api',
      codeMieUrl: 'https://codemie.lab.epam.com',
    } as Awaited<ReturnType<typeof ConfigLoader.load>>);
    vi.mocked(ProviderRegistry.getProvider).mockReturnValue({
      name: 'ai-run-sso',
      authType: 'sso',
    } as ReturnType<typeof ProviderRegistry.getProvider>);
    storedCookies.mockRejectedValue(new Error('keychain locked'));

    const command = createProxyCommand();
    await expect(
      command.parseAsync(['connect', '--claude-desktop', '--profile', 'codemie-new'], { from: 'user' })
    ).rejects.toThrow('process.exit:1');

    expect(spawnDaemon).not.toHaveBeenCalled();
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      expect.stringContaining('Failed to verify credentials: keychain locked')
    );
    expect(consoleErrorSpy).not.toHaveBeenCalledWith(
      expect.stringContaining('No active CodeMie session')
    );
  });

  it('calls syncRegisteredSkills and syncPluginSkills when starting the daemon', async () => {
    const { ConfigLoader } = await import('../../../../utils/config.js');
    const { ProviderRegistry } = await import('../../../../providers/index.js');
    const { checkStatus } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    const { syncRegisteredSkills } = await import('../../../../cli/commands/skills/setup/sync.js');
    const { syncPluginSkills } = await import('../../../../cli/commands/skills/setup/sync-plugin.js');
    const { connectDesktop: writeDesktopConfig } = await import('../connectors/desktop-connect.js');
    const { createProxyCommand } = await import('../index.js');

    vi.mocked(checkStatus).mockResolvedValue({ running: false, state: null });
    vi.mocked(ConfigLoader.load).mockResolvedValue({
      name: 'test-profile',
      provider: 'ai-run-sso',
      baseUrl: 'https://example.com/api',
      codeMieUrl: 'https://example.com',
      codeMieProject: 'proj',
    } as Awaited<ReturnType<typeof ConfigLoader.load>>);
    vi.mocked(ProviderRegistry.getProvider).mockReturnValue({
      name: 'ai-run-sso',
      authType: 'sso',
    } as ReturnType<typeof ProviderRegistry.getProvider>);
    storedCookies.mockResolvedValue(SSO_LOGIN);
    vi.mocked(spawnDaemon).mockResolvedValue({
      url: 'http://localhost:4001',
      profile: 'test-profile',
      port: 4001,
      gatewayKey: 'gk',
      startedAt: new Date().toISOString(),
      telemetryMode: 'claude-desktop',
    } as Awaited<ReturnType<typeof spawnDaemon>>);
    vi.mocked(writeDesktopConfig).mockResolvedValue({ status: 'applied', profileId: 'p', configPath: '/desktop/config.json', listing: [], report: ['Restart Claude Desktop to apply changes.'], warnings: [] });

    const command = createProxyCommand();
    await command.parseAsync(['connect', '--claude-desktop', '--profile', 'test-profile'], { from: 'user' });

    expect(syncRegisteredSkills).toHaveBeenCalledWith('test-profile', process.cwd());
    expect(syncPluginSkills).toHaveBeenCalledOnce();
  });

  it('warns that a managed settings source overrides the config it just wrote', async () => {
    const { ConfigLoader } = await import('../../../../utils/config.js');
    const { ProviderRegistry } = await import('../../../../providers/index.js');
    const { checkStatus } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    const { connectDesktop: writeDesktopConfig } = await import('../connectors/desktop-connect.js');
    const { describeManagedSettingsOverride } = await import('../connectors/desktop.js');
    const { createProxyCommand } = await import('../index.js');

    vi.mocked(checkStatus).mockResolvedValue({ running: false, state: null });
    vi.mocked(ConfigLoader.load).mockResolvedValue({
      name: 'test-profile',
      provider: 'ai-run-sso',
      baseUrl: 'https://example.com/api',
      codeMieUrl: 'https://example.com',
      codeMieProject: 'proj',
    } as Awaited<ReturnType<typeof ConfigLoader.load>>);
    vi.mocked(ProviderRegistry.getProvider).mockReturnValue({
      name: 'ai-run-sso',
      authType: 'sso',
    } as ReturnType<typeof ProviderRegistry.getProvider>);
    storedCookies.mockResolvedValue(SSO_LOGIN);
    vi.mocked(spawnDaemon).mockResolvedValue({
      url: 'http://localhost:4001',
      profile: 'test-profile',
      port: 4001,
      gatewayKey: 'gk',
      startedAt: new Date().toISOString(),
      telemetryMode: 'claude-desktop',
    } as Awaited<ReturnType<typeof spawnDaemon>>);
    vi.mocked(writeDesktopConfig).mockResolvedValue({ status: 'applied', profileId: 'p', configPath: '/desktop/config.json', listing: [], report: ['Restart Claude Desktop to apply changes.'], warnings: [] });
    vi.mocked(describeManagedSettingsOverride).mockReturnValue(
      '/etc/claude-desktop/managed-settings.json exists. Claude Desktop applies managed settings instead of local configuration, so this write may have no effect.'
    );

    await createProxyCommand().parseAsync(['connect', '--claude-desktop', '--profile', 'test-profile'], {
      from: 'user',
    });

    expect(consoleLogSpy).toHaveBeenCalledWith(
      expect.stringContaining('/etc/claude-desktop/managed-settings.json')
    );
  });

  it('stays silent about managed settings when no managed source is present', async () => {
    const { ConfigLoader } = await import('../../../../utils/config.js');
    const { ProviderRegistry } = await import('../../../../providers/index.js');
    const { checkStatus } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    const { connectDesktop: writeDesktopConfig } = await import('../connectors/desktop-connect.js');
    const { describeManagedSettingsOverride } = await import('../connectors/desktop.js');
    const { createProxyCommand } = await import('../index.js');

    vi.mocked(checkStatus).mockResolvedValue({ running: false, state: null });
    vi.mocked(ConfigLoader.load).mockResolvedValue({
      name: 'test-profile',
      provider: 'ai-run-sso',
      baseUrl: 'https://example.com/api',
      codeMieUrl: 'https://example.com',
      codeMieProject: 'proj',
    } as Awaited<ReturnType<typeof ConfigLoader.load>>);
    vi.mocked(ProviderRegistry.getProvider).mockReturnValue({
      name: 'ai-run-sso',
      authType: 'sso',
    } as ReturnType<typeof ProviderRegistry.getProvider>);
    storedCookies.mockResolvedValue(SSO_LOGIN);
    vi.mocked(spawnDaemon).mockResolvedValue({
      url: 'http://localhost:4001',
      profile: 'test-profile',
      port: 4001,
      gatewayKey: 'gk',
      startedAt: new Date().toISOString(),
      telemetryMode: 'claude-desktop',
    } as Awaited<ReturnType<typeof spawnDaemon>>);
    vi.mocked(writeDesktopConfig).mockResolvedValue({ status: 'applied', profileId: 'p', configPath: '/desktop/config.json', listing: [], report: ['Restart Claude Desktop to apply changes.'], warnings: [] });
    vi.mocked(describeManagedSettingsOverride).mockReturnValue(null);

    await createProxyCommand().parseAsync(['connect', '--claude-desktop', '--profile', 'test-profile'], {
      from: 'user',
    });

    expect(consoleLogSpy).not.toHaveBeenCalledWith(expect.stringContaining('managed settings'));
  });

  it('--profile omitted, nothing stored, one SSO-backed profile: uses it without asking', async () => {
    const { ConfigLoader } = await import('../../../../utils/config.js');
    const { ProviderRegistry } = await import('../../../../providers/index.js');
    const { checkStatus } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    const { connectDesktop: writeDesktopConfig } = await import('../connectors/desktop-connect.js');
    const { createProxyCommand } = await import('../index.js');

    vi.mocked(ConfigLoader.load).mockResolvedValue({
      name: 'selected-profile',
      provider: 'ai-run-sso',
      baseUrl: 'https://example.com/api',
      codeMieUrl: 'https://example.com',
      codeMieProject: 'proj',
      model: 'selected-model',
    } as Awaited<ReturnType<typeof ConfigLoader.load>>);
    vi.mocked(ProviderRegistry.getProvider).mockReturnValue({
      name: 'ai-run-sso',
      authType: 'sso',
    } as ReturnType<typeof ProviderRegistry.getProvider>);
    storedCookies.mockResolvedValue(SSO_LOGIN);
    vi.mocked(checkStatus).mockResolvedValue({ running: false, state: null });
    vi.mocked(spawnDaemon).mockResolvedValue({
      url: 'http://localhost:4001',
      profile: 'selected-profile',
      port: 4001,
      gatewayKey: 'gk',
      startedAt: new Date().toISOString(),
      telemetryMode: 'claude-desktop',
    } as Awaited<ReturnType<typeof spawnDaemon>>);
    vi.mocked(writeDesktopConfig).mockResolvedValue({ status: 'applied', profileId: 'p', configPath: '/desktop/config.json', listing: [], report: ['Restart Claude Desktop to apply changes.'], warnings: [] });

    vi.mocked(ConfigLoader.listProfiles).mockResolvedValue(
      [{ name: 'selected-profile', profile: { provider: 'ai-run-sso' } }] as unknown as Awaited<ReturnType<typeof ConfigLoader.listProfiles>>
    );

    await createProxyCommand().parseAsync(['connect', '--claude-desktop'], { from: 'user' });

    expect(ConfigLoader.load).toHaveBeenCalledWith(process.cwd(), { name: 'selected-profile' });
    expect(spawnDaemon).toHaveBeenCalledWith(expect.objectContaining({
      profile: 'selected-profile',
    }));
  });

  it('a user-info request that fails: the one line on stderr, exit 1, no destination stored', async () => {
    const { ConfigLoader } = await import('../../../../utils/config.js');
    const { ProviderRegistry } = await import('../../../../providers/index.js');
    const { checkStatus, spawnDaemon } = await import('../daemon-manager.js');
    const { createProxyCommand } = await import('../index.js');

    vi.mocked(checkStatus).mockResolvedValue({ running: false, state: null });
    vi.mocked(ConfigLoader.load).mockResolvedValue({
      name: 'test-profile', provider: 'ai-run-sso', baseUrl: 'https://example.com/api', codeMieUrl: 'https://example.com', codeMieProject: 'proj',
    } as Awaited<ReturnType<typeof ConfigLoader.load>>);
    vi.mocked(ProviderRegistry.getProvider).mockReturnValue({ name: 'ai-run-sso', authType: 'sso' } as ReturnType<typeof ProviderRegistry.getProvider>);
    storedCookies.mockResolvedValue(SSO_LOGIN);
    userInfo.mockRejectedValue(new Error('Request timeout after 5000ms'));

    await expect(
      createProxyCommand().parseAsync(['connect', '--claude-desktop', '--profile', 'test-profile'], { from: 'user' })
    ).rejects.toThrow('process.exit:1');

    expect(consoleErrorSpy.mock.calls.map((call) => String(call[0])).join('\n')).toContain('Project access could not be checked: the projects of u@example.com could not be fetched. Nothing was saved.');
    expect(spawnDaemon).not.toHaveBeenCalled();
    expect(existsSync(join(clientHome, 'background-destination.json'))).toBe(false);
  });

  it('a connection record naming a profile no config holds, a destination stored: connects on the profile built from it', async () => {
    const { ConfigLoader } = await import('../../../../utils/config.js');
    const { ProviderRegistry } = await import('../../../../providers/index.js');
    const { checkStatus, spawnDaemon, readConnectionRecord } = await import('../daemon-manager.js');
    const { writeDesktopConfig } = await import('../connectors/desktop.js');
    const { writeStoredDestination } = await import('@/cli/commands/shared/analytics-collection/stored-destination.js');
    const { createProxyCommand } = await import('../index.js');

    await writeStoredDestination({
      project: 'kept-proj', environmentUrl: 'https://example.com/code-assistant-api', owner: 'u@example.com', loginUrl: 'https://example.com',
    });
    const storedFile = join(clientHome, 'background-destination.json');
    const before = await readFile(storedFile, 'utf-8');
    vi.mocked(readConnectionRecord).mockResolvedValue({ version: 1, profile: 'gone', updatedAt: '' });
    // No config holds `gone`: a legacy config answers its `default`, which is not SSO-backed.
    vi.mocked(ConfigLoader.load).mockResolvedValue({ name: 'default', provider: 'openai' } as Awaited<ReturnType<typeof ConfigLoader.load>>);
    vi.mocked(ProviderRegistry.getProvider).mockImplementation(
      (name: string) => (name === 'ai-run-sso' ? { name, authType: 'sso' } : undefined) as ReturnType<typeof ProviderRegistry.getProvider>
    );
    // The login stored for the destination's login address, and none for any other.
    storedCookies.mockImplementation(async (url: string) => (new URL(url).host === 'example.com' ? SSO_LOGIN : null));
    vi.mocked(checkStatus).mockResolvedValue({ running: false, state: null });
    vi.mocked(spawnDaemon).mockResolvedValue({
      url: 'http://127.0.0.1:4001', profile: 'gone', port: 4001, gatewayKey: 'gk', startedAt: new Date().toISOString(),
    });
    vi.mocked(writeDesktopConfig).mockResolvedValue({ configPath: '/path/to/config', activated: false });
    // An earlier case may have left an exit code: this one starts with none and puts the earlier one back.
    const exitCode = process.exitCode;
    process.exitCode = undefined;

    try {
      await createProxyCommand().parseAsync(['connect', '--claude-desktop'], { from: 'user' });
      expect(process.exitCode).toBeUndefined();
    } finally {
      process.exitCode = exitCode;
      vi.mocked(readConnectionRecord).mockReset();
      vi.mocked(ProviderRegistry.getProvider).mockReset();
    }

    expect(exitSpy).not.toHaveBeenCalled();
    const daemonOptions = vi.mocked(spawnDaemon).mock.calls[0][0];
    expect(daemonOptions).toMatchObject({ profile: 'gone', targetUrl: 'https://example.com/code-assistant-api' });
    // `--project` is passed only for a set project.
    expect(daemonOptions.project).toBeUndefined();
    expect(await readFile(storedFile, 'utf-8')).toBe(before);
  });
});

describe('proxy command registration', () => {
  it('registers the analytics subcommand group (CR-004)', async () => {
    const { createProxyCommand } = await import('../index.js');
    const proxy = createProxyCommand();
    const analytics = proxy.commands.find((c) => c.name() === 'analytics');
    expect(analytics).toBeDefined();
    const subcommandNames = analytics!.commands.map((c) => c.name()).sort();
    expect(subcommandNames).toEqual(['connect-folder', 'consent', 'disable', 'disconnect-folder', 'enable', 'exclude', 'include', 'resend', 'status']);
  });
});

describe('proxy start', () => {
  let consoleLogSpy: ReturnType<typeof vi.spyOn>;
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((code?: string | number | null | undefined) => {
      throw new Error(`process.exit:${code}`);
    });
  });

  afterEach(() => {
    consoleLogSpy.mockRestore();
    consoleErrorSpy.mockRestore();
    exitSpy.mockRestore();
  });

  it.each([
    ['no model', undefined, undefined],
    ['a blank model', '  ', undefined],
    ['model m1', 'm1', 'm1'],
  ])('starts a daemon with the profile\'s model, given a config with %s', async (_label, configModel, expectedModel) => {
    const { ConfigLoader } = await import('../../../../utils/config.js');
    const { checkStatus } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    const { createProxyCommand } = await import('../index.js');

    vi.mocked(ConfigLoader.getActiveProfileName).mockResolvedValueOnce(null);
    vi.mocked(checkStatus).mockResolvedValue({ running: false, state: null });
    vi.mocked(ConfigLoader.load).mockResolvedValue({
      name: 'default',
      provider: 'ai-run-sso',
      baseUrl: 'https://example.com/api',
      codeMieProject: 'team-project',
      model: configModel,
    } as Awaited<ReturnType<typeof ConfigLoader.load>>);
    storedCookies.mockResolvedValue(SSO_LOGIN);
    vi.mocked(spawnDaemon).mockResolvedValue({
      url: 'http://127.0.0.1:4001',
      profile: 'default',
      port: 4001,
      gatewayKey: 'local-key',
      startedAt: new Date().toISOString(),
    });

    await createProxyCommand().parseAsync(['start'], { from: 'user' });

    const options = vi.mocked(spawnDaemon).mock.calls[0][0];
    expect(options).toMatchObject({
      targetUrl: 'https://example.com/api',
      profile: 'default',
      project: 'team-project',
    });
    if (expectedModel) {
      expect(options.model).toBe(expectedModel);
    } else {
      expect(options).not.toHaveProperty('model');
    }
    expect(ConfigLoader.load).toHaveBeenCalledWith(process.cwd(), undefined);
  });

  it('loads the config by the active profile\'s name when no --profile is given', async () => {
    const { ConfigLoader } = await import('../../../../utils/config.js');
    const { checkStatus } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    const { createProxyCommand } = await import('../index.js');

    vi.mocked(ConfigLoader.getActiveProfileName).mockResolvedValueOnce('work');
    vi.mocked(checkStatus).mockResolvedValue({ running: false, state: null });
    vi.mocked(ConfigLoader.load).mockResolvedValue({
      name: 'work',
      provider: 'ai-run-sso',
      baseUrl: 'https://example.com/api',
    } as Awaited<ReturnType<typeof ConfigLoader.load>>);
    storedCookies.mockResolvedValue(SSO_LOGIN);
    vi.mocked(spawnDaemon).mockResolvedValue({
      url: 'http://127.0.0.1:4001',
      profile: 'work',
      port: 4001,
      gatewayKey: 'local-key',
      startedAt: new Date().toISOString(),
    });

    await createProxyCommand().parseAsync(['start'], { from: 'user' });

    expect(ConfigLoader.load).toHaveBeenCalledWith(process.cwd(), { name: 'work' });
  });

  it('starts a daemon a later connect of the same profile reuses', async () => {
    const { ConfigLoader } = await import('../../../../utils/config.js');
    const { checkStatus } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    const { buildRequestedConfig, daemonMatchesRequest } = await import('../connect-orchestrator.js');
    const { createProxyCommand } = await import('../index.js');

    const config = {
      name: 'p',
      provider: 'ai-run-sso',
      baseUrl: 'https://example.com/api',
      codeMieProject: 'team-project',
      model: 'm1',
    } as Awaited<ReturnType<typeof ConfigLoader.load>>;
    vi.mocked(checkStatus).mockResolvedValue({ running: false, state: null });
    vi.mocked(ConfigLoader.load).mockResolvedValue(config);
    storedCookies.mockResolvedValue(SSO_LOGIN);
    vi.mocked(spawnDaemon).mockResolvedValue({
      url: 'http://127.0.0.1:4001',
      profile: 'p',
      port: 4001,
      gatewayKey: 'local-key',
      startedAt: new Date().toISOString(),
    });

    await createProxyCommand().parseAsync(['start'], { from: 'user' });

    const spawned = vi.mocked(spawnDaemon).mock.calls[0][0];
    const state = { ...spawned, url: 'http://127.0.0.1:4001', gatewayKey: 'local-key', startedAt: '' };
    expect(daemonMatchesRequest(state, await buildRequestedConfig('p', config, undefined, 4001))).toBe(true);
  });

  it('keeps explicit profile selection', async () => {
    const { ConfigLoader } = await import('../../../../utils/config.js');
    const { checkStatus } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    const { createProxyCommand } = await import('../index.js');

    vi.mocked(checkStatus).mockResolvedValue({ running: false, state: null });
    vi.mocked(ConfigLoader.load).mockResolvedValue({
      name: 'custom',
      provider: 'ai-run-sso',
      baseUrl: 'https://custom.example.com/api',
    } as Awaited<ReturnType<typeof ConfigLoader.load>>);
    storedCookies.mockResolvedValue(SSO_LOGIN);
    vi.mocked(spawnDaemon).mockResolvedValue({
      url: 'http://127.0.0.1:4001',
      profile: 'custom',
      port: 4001,
      gatewayKey: 'local-key',
      startedAt: new Date().toISOString(),
    });

    await createProxyCommand().parseAsync(['start', '--profile', 'custom'], { from: 'user' });

    expect(ConfigLoader.load).toHaveBeenCalledWith(process.cwd(), { name: 'custom' });
    expect(ConfigLoader.getActiveProfileName).not.toHaveBeenCalled();
  });

  describe('on a home whose record is the local folder', () => {
    const LOCAL_STATE = {
      pid: 5252, url: 'http://127.0.0.1:4001', profile: '', port: 4001, gatewayKey: 'codemie-proxy', mode: 'local' as const,
      startedAt: new Date().toISOString(),
    };

    it('no --profile → the local daemon is started and no profile daemon is spawned', async () => {
      const { writeLocalFolderDestination } = await import('@/cli/commands/shared/analytics-collection/stored-destination.js');
      const { spawnDaemon } = await import('../daemon-manager.js');
      const { launchDaemonProcess } = await import('../daemon-process.js');
      const { createProxyCommand } = await import('../index.js');
      await writeLocalFolderDestination();
      vi.mocked(launchDaemonProcess).mockResolvedValue(LOCAL_STATE);

      await createProxyCommand().parseAsync(['start'], { from: 'user' });

      expect(launchDaemonProcess).toHaveBeenCalledWith(expect.arrayContaining(['--mode', 'local']), expect.any(Number));
      expect(spawnDaemon).not.toHaveBeenCalled();
      expect(consoleLogSpy).toHaveBeenCalledWith('The local analytics proxy is running on http://127.0.0.1:4001.');
      expect(exitSpy).not.toHaveBeenCalled();
    });

    const customProfile = async (): Promise<void> => {
      const { ConfigLoader } = await import('@/utils/config.js');
      const { checkStatus, spawnDaemon } = await import('../daemon-manager.js');
      vi.mocked(checkStatus).mockResolvedValue({ running: false, state: null });
      vi.mocked(ConfigLoader.load).mockResolvedValue({
        name: 'custom', provider: 'ai-run-sso', baseUrl: 'https://custom.example.com/api', codeMieProject: 'custom-proj',
      } as Awaited<ReturnType<typeof ConfigLoader.load>>);
      storedCookies.mockResolvedValue(SSO_LOGIN);
      userInfo.mockResolvedValue({ applications: ['custom-proj'], applications_admin: [] });
      vi.mocked(spawnDaemon).mockResolvedValue({
        url: 'http://127.0.0.1:4001', profile: 'custom', port: 4001, gatewayKey: 'local-key', startedAt: new Date().toISOString(),
      });
    };

    it('--profile --yes → the profile\'s daemon is spawned, no local daemon started, the record holds its project', async () => {
      const { readBackgroundChoice, writeLocalFolderDestination } = await import('@/cli/commands/shared/analytics-collection/stored-destination.js');
      const { spawnDaemon } = await import('../daemon-manager.js');
      const { launchDaemonProcess } = await import('../daemon-process.js');
      const { createProxyCommand } = await import('../index.js');
      await writeLocalFolderDestination();
      await customProfile();

      await createProxyCommand().parseAsync(['start', '--profile', 'custom', '--yes'], { from: 'user' });

      expect(vi.mocked(spawnDaemon).mock.calls[0][0]).toMatchObject({ profile: 'custom', targetUrl: 'https://custom.example.com/api' });
      expect(launchDaemonProcess).not.toHaveBeenCalled();
      expect(consoleLogSpy).toHaveBeenCalledWith(
        'Project `custom-proj` (`https://example.com/code-assistant-api`) replaces the local folder. Sessions already stored are still delivered by the daily job; what the local proxy has not stored yet is dropped.'
      );
      expect(consoleLogSpy).toHaveBeenCalledWith(chalk.green('✓ Proxy running at http://127.0.0.1:4001  (profile: custom)'));
      expect(await readBackgroundChoice()).toMatchObject({
        kind: 'project',
        value: { project: 'custom-proj', environmentUrl: 'https://example.com/code-assistant-api', owner: 'u@example.com' },
      });
    });

    it('--profile with no terminal and no --yes → one line, nothing changes, exit 1', async () => {
      const { readBackgroundChoice, writeLocalFolderDestination } = await import('@/cli/commands/shared/analytics-collection/stored-destination.js');
      const { spawnDaemon } = await import('../daemon-manager.js');
      const { createProxyCommand } = await import('../index.js');
      const { isNonInteractiveEnvironment } = await import('@/utils/interactive.js');
      await writeLocalFolderDestination();
      await customProfile();
      vi.mocked(isNonInteractiveEnvironment).mockReturnValue(true);

      try {
        await expect(createProxyCommand().parseAsync(['start', '--profile', 'custom'], { from: 'user' })).rejects.toThrow('process.exit:1');
      } finally {
        vi.mocked(isNonInteractiveEnvironment).mockReturnValue(false);
      }

      expect(spawnDaemon).not.toHaveBeenCalled();
      expect(await readBackgroundChoice()).toEqual({ kind: 'local-folder' });
      expect(consoleErrorSpy.mock.calls.map((call) => String(call[0]))).toEqual([chalk.red([
        '✗ Project `custom-proj` (`https://example.com/code-assistant-api`) replaces the local folder. Sessions already stored are still delivered by the daily job; what the local proxy has not stored yet is dropped.',
        'Replacing the local folder needs confirmation, but no interactive terminal is available. Nothing was changed.',
        'Confirm it with --yes — run: codemie proxy start --profile custom --yes',
      ].join('\n'))]);
    });

    it('--profile --yes whose user-info request fails → the one line, exit 1, the local-folder record stays, no daemon', async () => {
      const { readBackgroundChoice, writeLocalFolderDestination } = await import('@/cli/commands/shared/analytics-collection/stored-destination.js');
      const { spawnDaemon } = await import('../daemon-manager.js');
      const { launchDaemonProcess } = await import('../daemon-process.js');
      const { createProxyCommand } = await import('../index.js');
      await writeLocalFolderDestination();
      await customProfile();
      userInfo.mockRejectedValue(new Error('Request timeout after 5000ms'));

      await expect(createProxyCommand().parseAsync(['start', '--profile', 'custom', '--yes'], { from: 'user' })).rejects.toThrow('process.exit:1');

      expect(consoleErrorSpy.mock.calls.map((call) => String(call[0])).join('\n')).toContain('Project access could not be checked: the projects of u@example.com could not be fetched. Nothing was saved.');
      expect(spawnDaemon).not.toHaveBeenCalled();
      expect(launchDaemonProcess).not.toHaveBeenCalled();
      expect(await readBackgroundChoice()).toEqual({ kind: 'local-folder' });
    });
  });

  it('over a live daemon whose state says mode local: that daemon is stopped and the profile\'s started, no conflict', async () => {
    const { ConfigLoader } = await import('@/utils/config.js');
    const { checkStatus, spawnDaemon, stopDaemon } = await import('../daemon-manager.js');
    const { createProxyCommand } = await import('../index.js');
    vi.mocked(checkStatus).mockResolvedValue({
      running: true,
      state: { pid: 5252, url: 'http://127.0.0.1:4001', profile: '', port: 4001, gatewayKey: 'codemie-proxy', mode: 'local', startedAt: new Date().toISOString() },
    });
    vi.mocked(ConfigLoader.load).mockResolvedValue({
      name: 'default', provider: 'ai-run-sso', baseUrl: 'https://example.com/api',
    } as Awaited<ReturnType<typeof ConfigLoader.load>>);
    storedCookies.mockResolvedValue(SSO_LOGIN);
    vi.mocked(spawnDaemon).mockResolvedValue({
      url: 'http://127.0.0.1:4001', profile: 'default', port: 4001, gatewayKey: 'local-key', startedAt: new Date().toISOString(),
    });

    await createProxyCommand().parseAsync(['start'], { from: 'user' });

    expect(vi.mocked(stopDaemon).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(spawnDaemon).mock.invocationCallOrder[0]);
    expect(vi.mocked(spawnDaemon).mock.calls[0][0]).toMatchObject({ profile: 'default' });
    expect(consoleLogSpy).toHaveBeenCalledWith(chalk.green('✓ Proxy running at http://127.0.0.1:4001  (profile: default)'));
    expect(consoleErrorSpy).not.toHaveBeenCalled();
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('--profile other chooses the upstream only: the stored destination is unchanged and gives the analytics values (AC1)', async () => {
    const { ConfigLoader } = await import('../../../../utils/config.js');
    const { checkStatus } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    const { writeStoredDestination } = await import('@/cli/commands/shared/analytics-collection/stored-destination.js');
    const { createProxyCommand } = await import('../index.js');

    await writeStoredDestination({
      project: 'X-proj', environmentUrl: 'https://x.example.com/code-assistant-api', owner: 'x@example.com', loginUrl: 'https://x.example.com',
    });
    const storedFile = join(clientHome, 'background-destination.json');
    const before = await readFile(storedFile, 'utf-8');
    vi.mocked(checkStatus).mockResolvedValue({ running: false, state: null });
    vi.mocked(ConfigLoader.load).mockResolvedValue({
      name: 'other',
      provider: 'ai-run-sso',
      baseUrl: 'https://other.example.com/api',
      codeMieUrl: 'https://other.example.com',
      codeMieProject: 'other-proj',
      ssoConfig: { apiUrl: 'https://other.example.com/code-assistant-api' },
    } as Awaited<ReturnType<typeof ConfigLoader.load>>);
    storedCookies.mockResolvedValue(SSO_LOGIN);
    vi.mocked(spawnDaemon).mockResolvedValue({
      url: 'http://127.0.0.1:4001', profile: 'other', port: 4001, gatewayKey: 'local-key', startedAt: new Date().toISOString(),
    });

    await createProxyCommand().parseAsync(['start', '--profile', 'other'], { from: 'user' });

    expect(vi.mocked(spawnDaemon).mock.calls[0][0]).toMatchObject({
      profile: 'other',
      targetUrl: 'https://other.example.com/api',
      // The request project (the attribution header of model requests) stays the launch profile's.
      project: 'other-proj',
      syncApiUrl: 'https://x.example.com/code-assistant-api',
      syncCodeMieUrl: 'https://x.example.com',
    });
    expect(await readFile(storedFile, 'utf-8')).toBe(before);
  });

  it('starts with no identity on Desktop\'s gateway port while Claude Desktop is connected and nothing else names a port', async () => {
    const { ConfigLoader } = await import('../../../../utils/config.js');
    const { checkStatus } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    const { readDesktopGateway } = await import('../connectors/desktop.js');
    const { createProxyCommand } = await import('../index.js');

    vi.mocked(readDesktopGateway).mockResolvedValue({ port: 4005 });
    vi.mocked(checkStatus).mockResolvedValue({ running: false, state: null });
    vi.mocked(ConfigLoader.load).mockResolvedValue({
      name: 'default',
      provider: 'ai-run-sso',
      baseUrl: 'https://example.com/api',
    } as Awaited<ReturnType<typeof ConfigLoader.load>>);
    storedCookies.mockResolvedValue(SSO_LOGIN);
    vi.mocked(spawnDaemon).mockResolvedValue({
      url: 'http://127.0.0.1:4005',
      profile: 'default',
      port: 4005,
      gatewayKey: 'local-key',
      telemetryMode: 'claude-desktop',
      startedAt: new Date().toISOString(),
    });

    await createProxyCommand().parseAsync(['start'], { from: 'user' });

    const options = vi.mocked(spawnDaemon).mock.calls[0][0];
    expect(options.port).toBe(4005);
    expect(options).not.toHaveProperty('clientType');
    expect(options).not.toHaveProperty('telemetryMode');
  });

  it('names a running daemon of another profile as a conflict without its client, and stops or spawns nothing', async () => {
    const { ConfigLoader } = await import('../../../../utils/config.js');
    const { checkStatus, stopDaemon } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    const { readDesktopGateway } = await import('../connectors/desktop.js');
    const { createProxyCommand } = await import('../index.js');

    vi.mocked(readDesktopGateway).mockResolvedValue({ port: 4005 });
    vi.mocked(checkStatus).mockResolvedValue({
      running: true,
      state: {
        pid: 4242,
        url: 'http://127.0.0.1:4005',
        profile: 'other',
        port: 4005,
        gatewayKey: 'local-key',
        clientType: 'codemie-daemon',
        provider: 'ai-run-sso',
        targetUrl: 'https://example.com/api',
        version: '0.17.0',
        consentProtocol: 1,
        startedAt: new Date().toISOString(),
      },
    });
    vi.mocked(ConfigLoader.load).mockResolvedValue({
      name: 'default',
      provider: 'ai-run-sso',
      baseUrl: 'https://example.com/api',
    } as Awaited<ReturnType<typeof ConfigLoader.load>>);
    storedCookies.mockResolvedValue(SSO_LOGIN);

    await expect(createProxyCommand().parseAsync(['start'], { from: 'user' })).rejects.toThrow('process.exit:1');

    expect(consoleErrorSpy).toHaveBeenCalledWith(chalk.red([
      '✗ A proxy is already running with different settings:',
      '  profile: other',
      '  port: 4005',
      '',
      'Stop it first:',
      '  codemie proxy stop',
    ].join('\n')));
    expect(stopDaemon).not.toHaveBeenCalled();
    expect(spawnDaemon).not.toHaveBeenCalled();
  });

  it('names a running daemon of the same settings on another port than the record\'s as a conflict, and stops or spawns nothing', async () => {
    const { ConfigLoader } = await import('../../../../utils/config.js');
    const { checkStatus, readConnectionRecord, stopDaemon } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    const { createProxyCommand } = await import('../index.js');

    vi.mocked(readConnectionRecord).mockResolvedValue({ version: 1, profile: 'default', port: 4001, updatedAt: '' });
    vi.mocked(checkStatus).mockResolvedValue({
      running: true,
      state: {
        pid: 4242,
        url: 'http://127.0.0.1:4005',
        profile: 'default',
        port: 4005,
        gatewayKey: 'local-key',
        project: 'proj',
        provider: 'ai-run-sso',
        targetUrl: 'https://example.com/api',
        version: '0.17.0',
        consentProtocol: 1,
        startedAt: new Date().toISOString(),
      },
    });
    vi.mocked(ConfigLoader.load).mockResolvedValue({
      name: 'default',
      provider: 'ai-run-sso',
      baseUrl: 'https://example.com/api',
      codeMieProject: 'proj',
    } as Awaited<ReturnType<typeof ConfigLoader.load>>);
    storedCookies.mockResolvedValue(SSO_LOGIN);

    await expect(createProxyCommand().parseAsync(['start'], { from: 'user' })).rejects.toThrow('process.exit:1');

    expect(consoleErrorSpy).toHaveBeenCalledWith(chalk.red([
      '✗ A proxy is already running with different settings:',
      '  profile: default',
      '  port: 4005',
      '  project: proj',
      '',
      'Stop it first:',
      '  codemie proxy stop',
    ].join('\n')));
    expect(stopDaemon).not.toHaveBeenCalled();
    expect(spawnDaemon).not.toHaveBeenCalled();
  });

  it.each([
    ['a matching CodeMie URL', 'https://custom.example.com'],
    ['a workspace URL for another environment', 'https://prod.example.com'],
    ['no CodeMie URL', undefined],
  ])('suggests explicit login for proxy start with %s', async (_description, codeMieUrl) => {
    const { ConfigLoader } = await import('../../../../utils/config.js');
    const { checkStatus } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    const { createProxyCommand } = await import('../index.js');
    const retrieveCookies = vi.fn().mockResolvedValue(null);

    vi.mocked(checkStatus).mockResolvedValue({ running: false, state: null });
    vi.mocked(ConfigLoader.load).mockResolvedValue({
      name: 'custom',
      provider: 'ai-run-sso',
      baseUrl: 'https://custom.example.com/code-assistant-api',
      codeMieUrl,
    } as Awaited<ReturnType<typeof ConfigLoader.load>>);
    storedCookies.mockImplementation(retrieveCookies);

    await expect(
      createProxyCommand().parseAsync(['start', '--profile', 'custom'], { from: 'user' })
    ).rejects.toThrow('process.exit:1');

    expect(spawnDaemon).not.toHaveBeenCalled();
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      '  Sign in first — run: codemie profile login --url https://custom.example.com'
    );
  });

  /** The SSO-backed profile `p` of the start-path table: project A, model m1, its URLs. */
  async function arrangeProfileP(overrides: Record<string, unknown> = {}) {
    const { ConfigLoader } = await import('../../../../utils/config.js');
    vi.mocked(ConfigLoader.load).mockResolvedValue({
      name: 'p', provider: 'ai-run-sso', baseUrl: 'https://t', codeMieProject: 'A', model: 'm1',
      ssoConfig: { apiUrl: 'https://s' }, codeMieUrl: 'https://c', ...overrides,
    } as Awaited<ReturnType<typeof ConfigLoader.load>>);
    vi.mocked(ConfigLoader.resolveProfileIdentity).mockResolvedValue(
      { state: 'own', profileName: 'p', shared: {}, identity: {} } as unknown as Awaited<ReturnType<typeof ConfigLoader.resolveProfileIdentity>>
    );
    storedCookies.mockResolvedValue(SSO_LOGIN);
    return ConfigLoader;
  }

  it('spawns the loaded config\'s values with its model when no daemon runs', async () => {
    const ConfigLoader = await arrangeProfileP();
    const { checkStatus, readConnectionRecord } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    const { createProxyCommand } = await import('../index.js');
    vi.mocked(checkStatus).mockResolvedValue({ running: false, state: null });
    vi.mocked(readConnectionRecord).mockResolvedValue(null);
    vi.mocked(spawnDaemon).mockResolvedValue({ pid: 5151, port: 4001, url: 'http://127.0.0.1:4001', profile: 'p', gatewayKey: 'codemie-proxy', startedAt: '' });

    try {
      await createProxyCommand().parseAsync(['start'], { from: 'user' });
    } finally {
      vi.mocked(ConfigLoader.resolveProfileIdentity).mockReset();
    }

    expect(vi.mocked(spawnDaemon).mock.calls[0][0]).toEqual({
      targetUrl: 'https://t', provider: 'ai-run-sso', profile: 'p', project: 'A', projectBinding: 'own',
      syncApiUrl: 'https://s', syncCodeMieUrl: 'https://c', port: 4001, writeRecord: true, profileDir: null, model: 'm1',
    });
  });

  it.each([
    ['model m1 and key k', { model: 'm1', gatewayKey: 'k' }, []],
    ['every value of the start-path table', {
      model: 'm2', gatewayKey: 'k', project: 'B', projectBinding: 'local', syncApiUrl: 'https://s2', syncCodeMieUrl: 'https://c2',
    }, []],
    ['model m1, key k and --profile p', { model: 'm1', gatewayKey: 'k' }, ['--profile', 'p']],
  ])('replaces a matching daemon of an older CLI from its own state on its port, with %s', async (_label, extra, args) => {
    // The command's config matches the daemon (a conflict otherwise) and names its own model and project.
    const ConfigLoader = await arrangeProfileP({ baseUrl: 'https://t2', provider: 'x', codeMieProject: extra.project, model: 'm-dir' });
    const { checkStatus, seedConnectionRecord, stopDaemon, writeConnectionRecord, writeState } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    const { createProxyCommand } = await import('../index.js');
    const older = {
      pid: 4242, port: 52311, url: 'http://127.0.0.1:52311', profile: 'p', targetUrl: 'https://t2', provider: 'x',
      startedAt: new Date().toISOString(), ...extra,
    };
    const { readState } = await import('../daemon-manager.js');
    vi.mocked(checkStatus).mockResolvedValue({ running: true, state: older });
    vi.mocked(readState).mockResolvedValue(older);
    const replaced = { ...older, pid: 5151, version: '0.17.0', consentProtocol: 1 };
    vi.mocked(spawnDaemon).mockResolvedValue(replaced);

    try {
      await createProxyCommand().parseAsync(['start', ...args], { from: 'user' });
    } finally {
      vi.mocked(ConfigLoader.resolveProfileIdentity).mockReset();
      vi.mocked(readState).mockReset();
    }

    expect(stopDaemon).toHaveBeenCalled();
    expect(writeState).toHaveBeenCalledWith(older);
    const { pid: _pid, url: _url, startedAt: _startedAt, ...values } = older;
    expect(vi.mocked(spawnDaemon).mock.calls[0][0]).toEqual({ ...values, writeRecord: false });
    if (args.length > 0) {
      expect(writeConnectionRecord).toHaveBeenCalledWith(replaced, 'p', { profileDir: null });
    } else {
      expect(seedConnectionRecord).toHaveBeenCalledWith(replaced);
      expect(writeConnectionRecord).not.toHaveBeenCalled();
    }
  });

  it('--profile p --port 4100 over a matching older daemon on 4100 records the profile, then the port', async () => {
    const ConfigLoader = await arrangeProfileP({ baseUrl: 'https://t2', provider: 'x', codeMieProject: undefined, model: 'm-dir' });
    const { checkStatus, readState, writeConnectionPort, writeConnectionRecord } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    const { createProxyCommand } = await import('../index.js');
    const older = {
      pid: 4242, port: 4100, url: 'http://127.0.0.1:4100', profile: 'p', targetUrl: 'https://t2', provider: 'x',
      startedAt: new Date().toISOString(), model: 'm1', gatewayKey: 'k',
    };
    vi.mocked(checkStatus).mockResolvedValue({ running: true, state: older });
    vi.mocked(readState).mockResolvedValue(older);
    const replaced = { ...older, pid: 5151, version: '0.17.0', consentProtocol: 1 };
    vi.mocked(spawnDaemon).mockResolvedValue(replaced);

    try {
      await createProxyCommand().parseAsync(['start', '--profile', 'p', '--port', '4100'], { from: 'user' });
    } finally {
      vi.mocked(ConfigLoader.resolveProfileIdentity).mockReset();
      vi.mocked(readState).mockReset();
    }

    expect(writeConnectionRecord).toHaveBeenCalledWith(replaced, 'p', { profileDir: null });
    expect(writeConnectionPort).toHaveBeenCalledWith(4100);
    expect(vi.mocked(writeConnectionRecord).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(writeConnectionPort).mock.invocationCallOrder[0]);
  });

  it('writes no record when the replacement of an older daemon fails to spawn', async () => {
    const ConfigLoader = await arrangeProfileP({ baseUrl: 'https://t2', provider: 'x', codeMieProject: undefined, model: 'm-dir' });
    const { checkStatus, readState, seedConnectionRecord, writeConnectionPort, writeConnectionRecord } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    const { createProxyCommand } = await import('../index.js');
    const older = {
      pid: 4242, port: 52311, url: 'http://127.0.0.1:52311', profile: 'p', targetUrl: 'https://t2', provider: 'x',
      startedAt: new Date().toISOString(), model: 'm1', gatewayKey: 'k',
    };
    vi.mocked(checkStatus).mockResolvedValue({ running: true, state: older });
    vi.mocked(readState).mockResolvedValue(older);
    vi.mocked(spawnDaemon).mockRejectedValue(new Error('spawn failed'));

    try {
      await expect(
        createProxyCommand().parseAsync(['start', '--profile', 'p'], { from: 'user' })
      ).rejects.toThrow('process.exit:1');
      expect(spawnDaemon).toHaveBeenCalled();
    } finally {
      vi.mocked(ConfigLoader.resolveProfileIdentity).mockReset();
      vi.mocked(readState).mockReset();
      vi.mocked(spawnDaemon).mockReset();
    }

    expect(writeConnectionRecord).not.toHaveBeenCalled();
    expect(seedConnectionRecord).not.toHaveBeenCalled();
    expect(writeConnectionPort).not.toHaveBeenCalled();
  });

  it.each([
    ['records it once the daemon runs on it', 4100, true],
    ['records nothing when the daemon fell back to another port', 60122, false],
  ])('--port 4100 over a record of 52311 asks for 4100 and %s', async (_label, upOn, recorded) => {
    await arrangeProfileP();
    const { checkStatus, readConnectionRecord, writeConnectionPort } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    const { createProxyCommand } = await import('../index.js');
    vi.mocked(checkStatus).mockResolvedValue({ running: false, state: null });
    vi.mocked(readConnectionRecord).mockResolvedValue({ version: 1, profile: 'p', updatedAt: '', port: 52311 });
    vi.mocked(spawnDaemon).mockResolvedValue({ pid: 5151, port: upOn, url: `http://127.0.0.1:${upOn}`, profile: 'p', gatewayKey: 'codemie-proxy', startedAt: '' });

    try {
      await createProxyCommand().parseAsync(['start', '--port', '4100'], { from: 'user' });
    } finally {
      vi.mocked(readConnectionRecord).mockReset();
    }

    expect(spawnDaemon).toHaveBeenCalledWith(expect.objectContaining({ port: 4100 }));
    expect(vi.mocked(writeConnectionPort).mock.calls.length > 0).toBe(recorded);
    if (recorded) expect(writeConnectionPort).toHaveBeenCalledWith(4100);
  });

  it('asks for the port recorded with the clients', async () => {
    await arrangeProfileP();
    const { checkStatus, readConnectionRecord } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    const { createProxyCommand } = await import('../index.js');
    vi.mocked(checkStatus).mockResolvedValue({ running: false, state: null });
    vi.mocked(readConnectionRecord).mockResolvedValue({ version: 1, profile: 'p', updatedAt: '', port: 52311 });
    vi.mocked(spawnDaemon).mockResolvedValue({ pid: 5151, port: 52311, url: 'http://127.0.0.1:52311', profile: 'p', gatewayKey: 'codemie-proxy', startedAt: '' });

    try {
      await createProxyCommand().parseAsync(['start'], { from: 'user' });
    } finally {
      vi.mocked(readConnectionRecord).mockReset();
    }

    expect(spawnDaemon).toHaveBeenCalledWith(expect.objectContaining({ port: 52311 }));
  });

  describe('start writes the connection record', () => {
    const validRecord = { version: 1 as const, profile: 'recorded', updatedAt: new Date().toISOString() };

    const setupStart = async (record: typeof validRecord | null) => {
      const { ConfigLoader } = await import('../../../../utils/config.js');
      const daemon = await import('../daemon-manager.js');
      const spawner = await import('../daemon-manager.js');
      const { createProxyCommand } = await import('../index.js');

      vi.mocked(daemon.checkStatus).mockResolvedValue({ running: false, state: null });
      vi.mocked(daemon.readConnectionRecord).mockResolvedValue(record);
      vi.mocked(ConfigLoader.load).mockImplementation(async (_cwd, options) => ({
        name: (options as { name?: string } | undefined)?.name ?? 'default',
        provider: 'ai-run-sso',
        baseUrl: 'https://example.com/api',
      }) as Awaited<ReturnType<typeof ConfigLoader.load>>);
      storedCookies.mockResolvedValue(SSO_LOGIN);
      vi.mocked(spawner.spawnDaemon).mockImplementation(async opts => ({
        url: 'http://127.0.0.1:4001',
        profile: opts.profile,
        port: 4001,
        gatewayKey: 'local-key',
        startedAt: new Date().toISOString(),
      }));

      return { daemon, spawner, command: createProxyCommand() };
    };

    it('writes the record when --profile is given, even if a valid record exists', async () => {
      const { spawner, command } = await setupStart(validRecord);

      await command.parseAsync(['start', '--profile', 'custom'], { from: 'user' });

      expect(vi.mocked(spawner.spawnDaemon).mock.calls[0][0]).toMatchObject({ writeRecord: true });
    });

    it('writes the record when there is no --profile and no valid record', async () => {
      const { spawner, command } = await setupStart(null);

      await command.parseAsync(['start'], { from: 'user' });

      expect(vi.mocked(spawner.spawnDaemon).mock.calls[0][0]).toMatchObject({ writeRecord: true });
    });

    it('leaves the record alone when there is no --profile and a valid record exists', async () => {
      const { spawner, command } = await setupStart(validRecord);

      await command.parseAsync(['start'], { from: 'user' });

      expect(vi.mocked(spawner.spawnDaemon).mock.calls[0][0]).toMatchObject({ writeRecord: false });
    });

    const printedLines = (): string[] => consoleLogSpy.mock.calls.map((call: unknown[]) => String(call[0]));

    /** A daemon of a current CLI already running for `profile` with the key `local-key` on port 4001. */
    const runningDefault = (profile = 'default') => ({
      pid: process.pid,
      port: 4001,
      url: 'http://127.0.0.1:4001',
      profile,
      gatewayKey: 'local-key',
      provider: 'ai-run-sso',
      targetUrl: 'https://example.com/api',
      version: '0.17.0',
      consentProtocol: 1,
      startedAt: new Date().toISOString(),
    });

    it('start --profile moves Codex, the VS Code Claude Code extension and Desktop off the shared key and drops the record\'s older identity', async () => {
      const { spawner, command } = await setupStart(validRecord);
      const files = await arrangeClientFiles(clientHome, OLDER_RECORD, 'local-key');

      await command.parseAsync(['start', '--profile', 'custom'], { from: 'user' });

      expect(vi.mocked(spawner.spawnDaemon).mock.calls[0][0]).toMatchObject({ profile: 'custom', writeRecord: true });
      await expectMovedToNamedKeys(files, 'local-key', printedLines());
    });

    it('start over a matching daemon already running moves the clients off the shared key and reports its analytics project', async () => {
      const { daemon, spawner, command } = await setupStart(validRecord);
      vi.mocked(daemon.checkStatus).mockResolvedValue({ running: true, state: runningDefault() });
      const files = await arrangeClientFiles(clientHome, OLDER_RECORD, 'local-key');
      const { ConfigLoader } = await import('../../../../utils/config.js');
      vi.mocked(ConfigLoader.analyticsProjectOf).mockResolvedValueOnce('P');
      const { hasActiveAnalyticsConnector: connected } = await import('../analytics-connectors.js');
      vi.mocked(connected).mockResolvedValue(true); // the analytics-project report needs a connected connector

      await command.parseAsync(['start'], { from: 'user' });

      expect(spawner.spawnDaemon).not.toHaveBeenCalled();
      await expectMovedToNamedKeys(files, 'local-key', printedLines());
      expect(printedLines()).toContain('Analytics project: P (profile default)');
      expect(ConfigLoader.analyticsProjectOf).toHaveBeenCalledWith('default');
    });

    it.each([
      ['a current version', '0.17.0'],
      ['an older version', '0.16.0'],
      ['no version', undefined],
    ])('start over a daemon of another profile with %s ends in the conflict, stops or spawns nothing and leaves every client config and the record byte for byte', async (_case, version) => {
      const { daemon, spawner, command } = await setupStart(validRecord);
      const { version: _version, ...state } = runningDefault('other');
      vi.mocked(daemon.checkStatus).mockResolvedValue({
        running: true,
        state: version === undefined ? state : { ...state, version },
      });
      const files = await arrangeClientFiles(clientHome, OLDER_RECORD, 'local-key');
      const before = await Promise.all(Object.values(files).map((path) => readFile(path, 'utf-8')));

      await expect(command.parseAsync(['start'], { from: 'user' })).rejects.toThrow('process.exit:1');

      expect(consoleErrorSpy).toHaveBeenCalledWith(chalk.red([
        '✗ A proxy is already running with different settings:',
        '  profile: other',
        '  port: 4001',
        '',
        'Stop it first:',
        '  codemie proxy stop',
      ].join('\n')));
      expect(daemon.stopDaemon).not.toHaveBeenCalled();
      expect(spawner.spawnDaemon).not.toHaveBeenCalled();
      expect(await Promise.all(Object.values(files).map((path) => readFile(path, 'utf-8')))).toEqual(before);
    });

    it('start over a daemon whose state holds no version replaces it and moves the clients with the replacement\'s key and port', async () => {
      const { daemon, spawner, command } = await setupStart(validRecord);
      // The replaced daemon holds a key of its own: only a move made with the replacement's state finds the configs.
      const { version: _version, ...older } = { ...runningDefault(), gatewayKey: 'old-key' };
      vi.mocked(daemon.checkStatus).mockResolvedValue({ running: true, state: older });
      const files = await arrangeClientFiles(clientHome, OLDER_RECORD, 'local-key');

      await command.parseAsync(['start'], { from: 'user' });

      expect(daemon.stopDaemon).toHaveBeenCalled();
      expect(vi.mocked(spawner.spawnDaemon).mock.calls[0][0]).toMatchObject({ port: 4001, gatewayKey: 'old-key' });
      await expectMovedToNamedKeys(files, 'local-key', printedLines());
    });

    it('start that finds no daemon at the first read and the matching one under the lock moves the clients', async () => {
      const { daemon, spawner, command } = await setupStart(validRecord);
      vi.mocked(daemon.readDaemonStatus).mockResolvedValueOnce({ running: false, state: null });
      vi.mocked(daemon.checkStatus).mockResolvedValue({ running: true, state: runningDefault() });
      const files = await arrangeClientFiles(clientHome, OLDER_RECORD, 'local-key');

      await command.parseAsync(['start'], { from: 'user' });

      expect(daemon.stopDaemon).not.toHaveBeenCalled();
      expect(spawner.spawnDaemon).not.toHaveBeenCalled();
      expect(printedLines()).toContain(chalk.green('✓ Proxy already running at http://127.0.0.1:4001  (profile: default)'));
      await expectMovedToNamedKeys(files, 'local-key', printedLines());
    });

    it.skipIf(process.platform === 'win32')('start beside a Codex config it cannot write warns once, moves the other clients, the exit code unchanged', async () => {
      if (process.getuid?.() === 0) return; // root bypasses file-mode permission checks; nothing to assert here.
      const { command } = await setupStart(validRecord);
      const files = await arrangeClientFiles(clientHome, OLDER_RECORD, 'local-key');
      const codex = await readFile(files.codex, 'utf-8');
      const exitCode = process.exitCode;

      await chmod(dirname(files.codex), 0o555);
      try {
        await command.parseAsync(['start', '--profile', 'custom'], { from: 'user' });
      } finally {
        await chmod(dirname(files.codex), 0o755);
      }

      expect(printedLines()).toContain(chalk.green('✓ Proxy running at http://127.0.0.1:4001  (profile: custom)'));
      expect(printedLines().filter((line) => line.includes('Codex desktop'))).toEqual([
        expect.stringMatching(/Warning: could not move Codex desktop to its own key: .*EACCES/),
      ]);
      expect(await readFile(files.codex, 'utf-8')).toBe(codex);
      expect(JSON.parse(await readFile(files.vscode, 'utf-8'))['claudeCode.environmentVariables']).toContainEqual(
        { name: 'ANTHROPIC_AUTH_TOKEN', value: 'local-key.vscode-claude-code' }
      );
      expect(JSON.parse(await readFile(files.desktop, 'utf-8')).inferenceGatewayApiKey).toBe('local-key.claude-desktop');
      expect(process.exitCode).toBe(exitCode);
    });

    it('start with no client config and a record without the older identity prints its own lines and the analytics project alone', async () => {
      const { command } = await setupStart(validRecord);
      const files = await arrangeClientFiles(clientHome, { version: 1, profile: 'work', updatedAt: '' });
      const record = await readFile(files.record, 'utf-8');
      const { ConfigLoader } = await import('../../../../utils/config.js');
      vi.mocked(ConfigLoader.analyticsProjectOf).mockResolvedValueOnce('P');
      const { hasActiveAnalyticsConnector: connected } = await import('../analytics-connectors.js');
      vi.mocked(connected).mockResolvedValue(true); // the analytics-project report needs a connected connector

      await command.parseAsync(['start', '--profile', 'custom'], { from: 'user' });

      expect(printedLines()).toEqual([
        'Starting proxy daemon...',
        chalk.green('✓ Proxy running at http://127.0.0.1:4001  (profile: custom)'),
        'Analytics project: P (profile custom)',
        // A record and no stored destination (AC18): `proxy start` says the destination is not saved
        chalk.yellow('Background destination not saved yet — run codemie proxy connect to save it'),
      ]);
      expect(ConfigLoader.analyticsProjectOf).toHaveBeenCalledWith('custom');
      expect(await readFile(files.record, 'utf-8')).toBe(record);
    });

    it('seeds the record from the daemon already running and spawns nothing', async () => {
      const { daemon, spawner, command } = await setupStart(validRecord);
      const running = {
        pid: process.pid,
        port: 4001,
        url: 'http://127.0.0.1:4001',
        profile: 'default',
        gatewayKey: 'local-key',
        provider: 'ai-run-sso',
        targetUrl: 'https://example.com/api',
        clientType: 'codemie-daemon',
        version: '0.17.0',
        consentProtocol: 1,
        startedAt: new Date().toISOString(),
      };
      vi.mocked(daemon.checkStatus).mockResolvedValue({ running: true, state: running });
      const { syncRegisteredSkills } = await import('../../../../cli/commands/skills/setup/sync.js');

      await withHeldLock(() => command.parseAsync(['start'], { from: 'user' }));

      expect(daemon.seedConnectionRecord).toHaveBeenCalledWith(running);
      expect(spawner.spawnDaemon).not.toHaveBeenCalled();
      // A matching current daemon ends the command before the preparation and the lock.
      expect(syncRegisteredSkills).not.toHaveBeenCalled();
    });

    it('rewrites the record for the running daemon when --profile is given, even if a valid record exists', async () => {
      const { daemon, spawner, command } = await setupStart(validRecord);
      const running = {
        pid: process.pid,
        port: 4001,
        url: 'http://127.0.0.1:4001',
        profile: 'custom',
        gatewayKey: 'local-key',
        provider: 'ai-run-sso',
        targetUrl: 'https://example.com/api',
        clientType: 'codemie-daemon',
        version: '0.17.0',
        consentProtocol: 1,
        startedAt: new Date().toISOString(),
      };
      vi.mocked(daemon.checkStatus).mockResolvedValue({ running: true, state: running });

      await command.parseAsync(['start', '--profile', 'custom'], { from: 'user' });

      expect(daemon.writeConnectionRecord).toHaveBeenCalledWith(running, 'custom', { profileDir: null });
      expect(daemon.seedConnectionRecord).not.toHaveBeenCalled();
      expect(spawner.spawnDaemon).not.toHaveBeenCalled();
    });
  });
});

describe('proxy stop', () => {
  let consoleLogSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    consoleLogSpy.mockRestore();
  });

  it('waits for the lock another start holds, then stops the daemon that start left running', async () => {
    const { checkStatus, stopDaemon } = await import('../daemon-manager.js');
    const { createProxyCommand } = await import('../index.js');
    const started = { pid: 5151, port: 4001, url: 'http://127.0.0.1:4001', profile: 'p', gatewayKey: 'k', startedAt: '' };
    const lockAtRead: boolean[] = [];

    await withHeldLock(async (lockPath) => {
      vi.mocked(checkStatus).mockImplementation(async () => {
        // The lock this stop holds names its own start time; the other holder's names none.
        lockAtRead.push(JSON.parse(await readFile(lockPath, 'utf-8')).startedAt !== undefined);
        return { running: true, state: started };
      });
      await createProxyCommand().parseAsync(['stop'], { from: 'user' });
      expect(existsSync(lockPath)).toBe(false);
    }, 3);

    expect(lockAtRead).toEqual([true]);
    expect(stopDaemon).toHaveBeenCalled();
    expect(consoleLogSpy).toHaveBeenCalledWith(chalk.green('✓ Proxy stopped'));
  });
});

describe('proxy inspect desktop', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  /** No daemon alive; the state file is read from `clientHome`, written there when `kept` is given. */
  async function inspectWithoutDaemon(kept?: Record<string, unknown>) {
    const statePath = join(clientHome, 'proxy-daemon.json');
    if (kept) await writeFile(statePath, JSON.stringify(kept));
    const daemon = await import('../daemon-manager.js');
    const actual = await vi.importActual<typeof import('../daemon-manager.js')>('../daemon-manager.js');
    vi.mocked(daemon.checkStatus).mockResolvedValue({ running: false, state: null });
    vi.mocked(daemon.readState).mockImplementation(() => actual.readState(statePath));
    const { printDesktopInspection } = await import('../inspect-desktop.js');
    const { createProxyCommand } = await import('../index.js');

    await createProxyCommand().parseAsync(['inspect', 'desktop'], { from: 'user' });

    return vi.mocked(printDesktopInspection).mock.calls;
  }

  it('reads the kept state of a daemon that is not running', async () => {
    const kept = { pid: 4242, port: 4001, url: 'http://127.0.0.1:4001', profile: 'p', gatewayKey: 'k', startedAt: '2026-11-17T00:00:00.000Z' };

    expect(await inspectWithoutDaemon(kept)).toEqual([[false, kept, { limit: 5 }]]);
  });

  it('reads no state when there is no state file', async () => {
    expect(await inspectWithoutDaemon()).toEqual([[false, null, { limit: 5 }]]);
  });

  it('still works, and prints one deprecation notice to stderr pointing to proxy doctor --verbose', async () => {
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      expect(await inspectWithoutDaemon()).toHaveLength(1);
      const notices = stderrSpy.mock.calls.map((call) => String(call[0])).join('').split('\n').filter(Boolean);
      expect(notices).toHaveLength(1);
      expect(notices[0]).toContain('codemie proxy inspect desktop');
      expect(notices[0]).toContain('codemie proxy doctor --verbose');
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it('is hidden from the proxy help, as is its inspect group', async () => {
    const { createProxyCommand } = await import('../index.js');
    const proxy = createProxyCommand();
    const inspect = proxy.commands.find((c) => c.name() === 'inspect')!;

    expect(proxy.helpInformation()).not.toMatch(/^\s+inspect\b/m);
    expect(inspect.helpInformation()).not.toMatch(/^\s+desktop\b/m);
  });
});

describe('proxy connect --vscode', () => {
  let consoleLogSpy: ReturnType<typeof vi.spyOn>;
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((code?: string | number | null | undefined) => {
      throw new Error(`process.exit:${code}`);
    });

    const { ProviderRegistry } = await import('../../../../providers/index.js');
    const { writeVsCodeLanguageModelsConfig } = await import('../connectors/vscode.js');
    vi.mocked(ProviderRegistry.getProvider).mockReturnValue({
      name: 'ai-run-sso',
      authType: 'sso',
    } as ReturnType<typeof ProviderRegistry.getProvider>);
    storedCookies.mockResolvedValue(SSO_LOGIN);
    vi.mocked(writeVsCodeLanguageModelsConfig).mockResolvedValue({
      configPath: '/mock/chatLanguageModels.json',
      requiresSecretConfiguration: false,
      modelCount: 5,
    });
  });

  afterEach(() => {
    consoleLogSpy.mockRestore();
    consoleErrorSpy.mockRestore();
    exitSpy.mockRestore();
  });

  it('uses an explicit profile without requiring its model for VS Code', async () => {
    const { ConfigLoader } = await import('../../../../utils/config.js');
    const { checkStatus } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    const { writeVsCodeLanguageModelsConfig } = await import('../connectors/vscode.js');
    const { createProxyCommand } = await import('../index.js');
    vi.mocked(ConfigLoader.load).mockResolvedValue({
      name: 'custom',
      provider: 'ai-run-sso',
      baseUrl: 'https://custom.example.com/api',
      codeMieProject: 'team-project',
      codeMieUrl: 'https://custom.example.com',
    } as Awaited<ReturnType<typeof ConfigLoader.load>>);
    vi.mocked(checkStatus).mockResolvedValue({ running: false, state: null });
    vi.mocked(spawnDaemon).mockResolvedValue({
      pid: process.pid,
      port: 4001,
      url: 'http://127.0.0.1:4001',
      profile: 'custom',
      gatewayKey: 'local-key',
      provider: 'ai-run-sso',
      targetUrl: 'https://custom.example.com/api',
      project: 'team-project',
      clientType: 'vscode-byok',
      startedAt: new Date().toISOString(),
    });

    await createProxyCommand().parseAsync(
      ['connect', '--vscode', '--profile', 'custom'],
      { from: 'user' }
    );

    expect(ConfigLoader.load).toHaveBeenCalledWith(process.cwd(), { name: 'custom' });
    const daemonOptions = vi.mocked(spawnDaemon).mock.calls[0][0];
    expect(daemonOptions).toMatchObject({
      profile: 'custom',
      project: 'team-project',
    });
    expect(daemonOptions).not.toHaveProperty('clientType');
    expect(daemonOptions).not.toHaveProperty('model');
    expect(writeVsCodeLanguageModelsConfig).toHaveBeenCalledWith(
      'http://127.0.0.1:4001',
      'local-key',
      false,
      'team-project'
    );
  });

  it('reuses a matching daemon when the profile model is unchanged', async () => {
    const { ConfigLoader } = await import('../../../../utils/config.js');
    const { checkStatus, stopDaemon } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    const { checkProxyHealth } = await import('../health-check.js');
    const { writeVsCodeLanguageModelsConfig } = await import('../connectors/vscode.js');
    const { createProxyCommand } = await import('../index.js');
    vi.mocked(ConfigLoader.load).mockResolvedValue({
      name: 'custom',
      provider: 'ai-run-sso',
      baseUrl: 'https://custom.example.com/api',
      model: 'shared-profile-model',
      codeMieProject: 'team-project',
      codeMieUrl: 'https://custom.example.com',
    } as Awaited<ReturnType<typeof ConfigLoader.load>>);
    vi.mocked(checkStatus).mockResolvedValue({
      running: true,
      state: {
        pid: process.pid,
        port: 4001,
        url: 'http://127.0.0.1:4001',
        profile: 'custom',
        gatewayKey: 'local-key',
        provider: 'ai-run-sso',
        targetUrl: 'https://custom.example.com/api',
        project: 'team-project',
        model: 'shared-profile-model',
        clientType: 'vscode-byok',
        version: '0.17.0',
        consentProtocol: 1,
        startedAt: new Date().toISOString(),
      },
    });
    vi.mocked(checkProxyHealth).mockResolvedValue({ healthy: true, level: 'deep', code: 'ok' });

    await createProxyCommand().parseAsync(['connect', '--vscode', '--profile', 'custom'], { from: 'user' });

    expect(stopDaemon).not.toHaveBeenCalled();
    expect(spawnDaemon).not.toHaveBeenCalled();
    expect(writeVsCodeLanguageModelsConfig).toHaveBeenCalledWith(
      'http://127.0.0.1:4001',
      'local-key',
      false,
      'team-project'
    );
  });

  it('restarts a matching daemon when the profile model changed', async () => {
    const { ConfigLoader } = await import('../../../../utils/config.js');
    const { checkStatus, stopDaemon } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    const { checkProxyHealth } = await import('../health-check.js');
    const { createProxyCommand } = await import('../index.js');
    vi.mocked(ConfigLoader.load).mockResolvedValue({
      name: 'custom',
      provider: 'ai-run-sso',
      baseUrl: 'https://custom.example.com/api',
      model: 'new-profile-model',
      codeMieProject: 'team-project',
      codeMieUrl: 'https://custom.example.com',
    } as Awaited<ReturnType<typeof ConfigLoader.load>>);
    vi.mocked(checkStatus).mockResolvedValue({
      running: true,
      state: {
        pid: process.pid,
        port: 4001,
        url: 'http://127.0.0.1:4001',
        profile: 'custom',
        gatewayKey: 'local-key',
        provider: 'ai-run-sso',
        targetUrl: 'https://custom.example.com/api',
        project: 'team-project',
        model: 'old-profile-model',
        clientType: 'vscode-byok',
        startedAt: new Date().toISOString(),
      },
    });
    vi.mocked(checkProxyHealth).mockResolvedValue({ healthy: true, level: 'deep', code: 'ok' });
    vi.mocked(spawnDaemon).mockResolvedValue({
      pid: process.pid,
      port: 4001,
      url: 'http://127.0.0.1:4001',
      profile: 'custom',
      gatewayKey: 'local-key',
      clientType: 'vscode-byok',
      model: 'new-profile-model',
      startedAt: new Date().toISOString(),
    } as Awaited<ReturnType<typeof spawnDaemon>>);

    await createProxyCommand().parseAsync(['connect', '--vscode', '--profile', 'custom'], { from: 'user' });

    expect(stopDaemon).toHaveBeenCalled();
    expect(spawnDaemon).toHaveBeenCalled();
  });

});

describe('proxy status', () => {
  const runningState = {
    pid: process.pid,
    port: 4001,
    url: 'http://127.0.0.1:4001',
    profile: 'work',
    gatewayKey: 'local-key',
    project: 'team-project',
    version: '0.17.0',
    consentProtocol: 1,
    startedAt: new Date().toISOString(),
  };
  type Sections = Awaited<ReturnType<(typeof import('../doctor/compose.js'))['composeProxyDoctor']>>['sections'];
  const OK_SECTIONS: Sections = [{ id: 'daemon', status: 'ok', message: 'Running' }];
  const ISSUES_LINE = chalk.yellow('Issues found — run: codemie proxy doctor');
  let consoleLogSpy: ReturnType<typeof vi.spyOn>;
  let stderrSpy: ReturnType<typeof vi.spyOn>;

  async function arrangeStatus(
    state: Record<string, unknown> | null,
    sections: Sections = OK_SECTIONS
  ): Promise<void> {
    const { checkStatus } = await import('../daemon-manager.js');
    const { composeProxyDoctor } = await import('../doctor/compose.js');
    vi.mocked(checkStatus).mockResolvedValue(
      state
        ? { running: true, state: state as Awaited<ReturnType<typeof checkStatus>>['state'] }
        : { running: false, state: null }
    );
    vi.mocked(composeProxyDoctor).mockReset().mockResolvedValue({ sections, nothingConnected: false });
  }

  async function runStatus(args: string[]): Promise<string[]> {
    const { createProxyCommand } = await import('../index.js');
    consoleLogSpy.mockClear();
    await createProxyCommand().parseAsync(args, { from: 'user' });
    return consoleLogSpy.mock.calls.map((call) => String(call[0]));
  }

  async function runStatusJson(args: string[] = []): Promise<Record<string, unknown>> {
    return JSON.parse((await runStatus(['status', '--json', ...args])).join('\n')) as Record<string, unknown>;
  }

  const stderrText = (): string => stderrSpy.mock.calls.map((call) => String(call[0])).join('');

  beforeEach(() => {
    consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  afterEach(async () => {
    consoleLogSpy.mockRestore();
    stderrSpy.mockRestore();
    const { getCommandPath } = await import('@/utils/processes.js');
    vi.mocked(getCommandPath).mockResolvedValue(null);
  });

  it('prints the facts only: state, URL, port, masked key, profile, project, version and uptime', async () => {
    await arrangeStatus(runningState);

    const lines = await runStatus(['status']);

    expect(lines).toEqual([
      `Status:  ${chalk.green('running, healthy')}`,
      '  URL:     http://127.0.0.1:4001',
      '  Port:    4001',
      '  API Key: ****',
      '  Client keys: ****.<client> — written by codemie proxy connect',
      '  Profile: work',
      '  Project: team-project',
      '  Version: 0.17.0',
      lines[8],
    ]);
    expect(lines[8]).toMatch(/^ {2}Uptime: {2}\d+s$/);
    expect(lines.join('\n')).not.toContain('local-key');
  });

  describe('on a home whose record is the local folder', () => {
    // eslint-disable-next-line no-control-regex -- strips chalk colours
    const plain = (line: string): string => line.replace(/\u001b\[[0-9;]*m/g, '');
    const LOCAL_RUNNING = { ...runningState, profile: '', project: undefined, mode: 'local', gatewayKey: 'codemie-proxy' };
    const INSTALL_HINT = 'Run the `codemie analytics sync install` line your team lead shared.';

    beforeEach(async () => {
      const { writeLocalFolderDestination } = await import('@/cli/commands/shared/analytics-collection/stored-destination.js');
      await writeLocalFolderDestination();
    });

    it('running: the local rows in place of Profile and Project; the keys of --json unchanged', async () => {
      await arrangeStatus(LOCAL_RUNNING, [
        ...OK_SECTIONS,
        { id: 'local', status: 'warn', message: 'Local analytics folder is missing (/h/analytics/sessions)', hint: INSTALL_HINT },
      ]);

      const lines = (await runStatus(['status'])).map(plain);
      const payload = await runStatusJson();

      expect(lines.slice(5, 7)).toEqual(['  Local analytics folder is missing (/h/analytics/sessions)', `    ${INSTALL_HINT}`]);
      expect(lines.some((line) => line.startsWith('  Profile:') || line.startsWith('  Project:'))).toBe(false);
      expect(Object.keys(payload).sort()).toEqual(['apiKey', 'port', 'profile', 'status', 'uptimeSec', 'url', 'version']);
    });

    it('stopped: the local rows of the collection alone, no composition run, no Profile or Project', async () => {
      await arrangeStatus(null);
      const { composeProxyDoctor } = await import('../doctor/compose.js');

      const lines = (await runStatus(['status'])).map(plain);

      expect(lines[0]).toBe('Status: stopped');
      expect(lines).toContain(`  Local analytics folder is missing (${join(clientHome, 'analytics', 'sessions')})`);
      expect(lines.some((line) => line.startsWith('  Profile:') || line.startsWith('  Project:'))).toBe(false);
      expect(composeProxyDoctor).not.toHaveBeenCalled();
      expect(await runStatus(['status', '--json'])).toEqual([JSON.stringify({ status: 'stopped' }, null, 2)]);
    });

    it('stopped: one session moved and not delivered, one in the local spool → the one count row, no row per session', async () => {
      await arrangeStatus(null);
      const folder = join(clientHome, 'analytics', 'sessions');
      const spool = join(clientHome, 'analytics', 'spool');
      await mkdir(folder, { recursive: true });
      await mkdir(spool, { recursive: true });
      await writeFile(join(folder, 's-moved.hooks.jsonl'), '{}\n');
      await writeFile(join(spool, 's-open.hooks.ndjson'), '{}\n');

      const lines = (await runStatus(['status'])).map(plain);

      expect(lines[0]).toBe('Status: stopped');
      const count = lines.indexOf('  Sessions of the last 7 days: 1 not moved yet, 1 moved — 1 not delivered yet');
      expect(count).toBeGreaterThan(0);
      expect(lines[count + 1]).toBe('    Run `codemie proxy analytics status` for the list.');
      expect(lines.filter((line) => line.includes('s-moved') || line.includes('s-open'))).toEqual([]);
    });
  });

  it('a backend machine whose report holds the error section of an unreadable destination: Profile and Project printed', async () => {
    await arrangeStatus(runningState, [
      ...OK_SECTIONS,
      { id: 'local', status: 'error', message: 'The background destination could not be read: EACCES' },
    ]);

    const lines = await runStatus(['status']);

    expect(lines).toContain('  Profile: work');
    expect(lines).toContain('  Project: team-project');
  });

  describe('analytics project', () => {
    // eslint-disable-next-line no-control-regex -- strips chalk colours
    const plain = (line: string): string => line.replace(/\u001b\[[0-9;]*m/g, '');
    async function arrangeTarget(target: unknown, project: string | undefined): Promise<void> {
      const { hasActiveAnalyticsConnector: connected } = await import('../analytics-connectors.js');
      vi.mocked(connected).mockResolvedValue(true); // the analytics-project report needs a connected connector
      const { coldStartTarget } = await import('../cold-start-target.js');
      const { ConfigLoader } = await import('../../../../utils/config.js');
      vi.mocked(coldStartTarget).mockResolvedValue(target as Awaited<ReturnType<typeof coldStartTarget>>);
      vi.mocked(ConfigLoader.analyticsProjectOf).mockResolvedValue(project);
    }

    afterEach(async () => {
      const { coldStartTarget } = await import('../cold-start-target.js');
      vi.mocked(coldStartTarget).mockResolvedValue(undefined);
    });

    /** A running daemon: the composition (mocked) carries the analytics-project sections the real plan builds. */
    async function arrangeRunning(target: unknown, project: string | undefined): Promise<void> {
      await arrangeTarget(target, project);
      const { analyticsProjectSections } = await import('../analytics-project-report.js');
      await arrangeStatus(runningState, [...OK_SECTIONS, ...(await analyticsProjectSections())]);
    }

    it("prints the proxy profile's analytics project after the unchanged Project line", async () => {
      await arrangeRunning({ kind: 'state', profile: 'work', state: runningState }, 'P');
      const lines = (await runStatus(['status'])).map(plain);
      const at = lines.indexOf('  Project: team-project');
      expect(at).toBeGreaterThan(0);
      expect(lines[at + 1]).toBe('  Analytics project: P (profile work)');
    });

    it('a running daemon prints the sections of the composition and does not compute the findings again', async () => {
      await arrangeRunning({ kind: 'state', profile: 'work', state: runningState }, 'P');
      const { ConfigLoader } = await import('../../../../utils/config.js');
      vi.mocked(ConfigLoader.analyticsProjectOf).mockClear();
      const lines = (await runStatus(['status'])).map(plain);
      expect(lines).toContain('  Analytics project: P (profile work)');
      expect(ConfigLoader.analyticsProjectOf).not.toHaveBeenCalled();
    });

    it("warns when the proxy profile has no analytics project", async () => {
      await arrangeRunning({ kind: 'state', profile: 'work', state: runningState }, undefined);
      const lines = (await runStatus(['status'])).map(plain);
      expect(lines.some((line) => line.includes("Analytics project: none") && line.includes("fall back to the folder's project"))).toBe(true);
    });

    it("stopped, with no state and no connection record: the folder's profile is not reported, connect is named (AC18)", async () => {
      await arrangeStatus(null);
      await arrangeTarget(undefined, 'P');
      const daemon = await import('../daemon-manager.js');
      vi.mocked(daemon.readConnectionRecord).mockResolvedValue(null);
      const lines = (await runStatus(['status'])).map(plain);
      expect(lines[0]).toBe('Status: stopped');
      expect(lines.some((line) => line.includes('Analytics project'))).toBe(false);
      expect(lines.some((line) => line.includes('run codemie proxy connect'))).toBe(true);
    });

    it('folder consents for another project no longer cover the analytics project for new sessions, which wait for consent: the grant command is named', async () => {
      const { currentEvidenceIdentity } = await import('@/agents/core/evidence/hook-identity.js');
      const { listConsents } = await import('@/agents/core/evidence/consent-store.js');
      vi.mocked(currentEvidenceIdentity).mockResolvedValueOnce({ api_identity: 'a', owner_hash: 'o' });
      vi.mocked(listConsents).mockResolvedValueOnce({ kind: 'ok', entries: [{ api_identity: 'a', owner_hash: 'o', folder: '/work/repo', project: 'epm-cdme', id: 'i' }] });
      const daemon = await import('../daemon-manager.js');
      vi.mocked(daemon.readConnectionRecord).mockResolvedValue({ version: 1, profile: 'work', updatedAt: '', port: 4001 });
      await arrangeRunning({ kind: 'state', profile: 'work', state: runningState }, 'P');
      const lines = (await runStatus(['status'])).map(plain);
      expect(lines.some((line) => line.includes('Consent for project P: not answered') && line.includes('folder consents no longer cover it for new sessions, which wait for consent'))).toBe(true);
      expect(lines.some((line) => line.includes('codemie proxy analytics consent grant'))).toBe(true);
    });
  });

  it('omits the Project line when the daemon has no project', async () => {
    await arrangeStatus({ ...runningState, project: undefined });

    const lines = await runStatus(['status']);

    expect(lines.some((line) => line.startsWith('  Project:'))).toBe(false);
  });

  it('--show-key prints the key in full, on the API Key and the Client keys lines', async () => {
    await arrangeStatus(runningState);

    const lines = await runStatus(['status', '--show-key']);

    expect(lines).toContain('  API Key: local-key');
    expect(lines).toContain('  Client keys: local-key.<client> — written by codemie proxy connect');
  });

  it('prints the version of a daemon of an older CLI as a fact, with no repair advice', async () => {
    await arrangeStatus({ ...runningState, version: undefined });

    const lines = await runStatus(['status']);

    expect(lines).toContain('  Version: older CLI');
    expect(lines.some((line) => line.includes('restart'))).toBe(false);
  });

  it('prints one Issues found line when the doctor composition reports a warning', async () => {
    await arrangeStatus(runningState, [
      ...OK_SECTIONS,
      { id: 'clients', status: 'warn', message: 'Codex desktop points at port 52311', hint: 'x — run: codemie proxy connect --codex-desktop' },
      { id: 'cli-path', status: 'warn', message: 'An older CodeMie CLI is first on PATH' },
    ]);

    const lines = await runStatus(['status']);

    expect(lines.at(-1)).toBe(ISSUES_LINE);
    expect(lines.filter((line) => line.includes('Issues found'))).toHaveLength(1);
    expect(lines.some((line) => line.includes('Codex desktop') || line.includes('older CodeMie CLI'))).toBe(false);
    const { composeProxyDoctor } = await import('../doctor/compose.js');
    expect(composeProxyDoctor).toHaveBeenCalledWith({ authProbe: false, verbose: false });
  });

  it('prints the Issues found line for an error, and none for info sections', async () => {
    await arrangeStatus(runningState, [...OK_SECTIONS, { id: 'delivery', status: 'error', message: 'Analytics delivery: unhealthy' }]);
    expect((await runStatus(['status'])).at(-1)).toBe(ISSUES_LINE);

    await arrangeStatus(runningState, [...OK_SECTIONS, { id: 'clients', status: 'info', message: 'No clients connected' }]);
    expect((await runStatus(['status'])).some((line) => line.includes('Issues found'))).toBe(false);
  });

  it('reports a daemon whose /health fails as running but unhealthy, with no reason and the Issues line', async () => {
    await arrangeStatus(runningState, [{ id: 'daemon', status: 'error', message: 'Proxy not responding on http://127.0.0.1:4001' }]);

    const lines = await runStatus(['status']);
    const payload = await runStatusJson();

    expect(lines[0]).toBe(`Status:  ${chalk.yellow('running but UNHEALTHY')}`);
    expect(lines.some((line) => line.includes('Reason:') || line.includes('not responding'))).toBe(false);
    expect(lines.at(-1)).toBe(ISSUES_LINE);
    expect(payload.status).toBe('unhealthy');
    expect(payload).not.toHaveProperty('reason');
  });

  it('emits JSON with only the facts and the masked key (running, healthy)', async () => {
    await arrangeStatus(runningState, [...OK_SECTIONS, { id: 'clients', status: 'warn', message: 'shared key' }]);

    const printed = await runStatus(['status', '--json']);
    const payload = JSON.parse(printed.join('\n')) as Record<string, unknown>;

    expect(payload).toEqual({
      status: 'healthy',
      apiKey: '****',
      url: 'http://127.0.0.1:4001',
      port: 4001,
      profile: 'work',
      project: 'team-project',
      version: '0.17.0',
      uptimeSec: payload.uptimeSec,
    });
    expect(typeof payload.uptimeSec).toBe('number');
    expect(printed.join('\n')).not.toContain('Issues found');
    expect(printed.join('\n')).not.toContain('local-key');
  });

  it('emits JSON with the key in full under --show-key, null version for an older CLI and no project when unset', async () => {
    await arrangeStatus({ ...runningState, version: undefined, project: undefined });

    const payload = await runStatusJson(['--show-key']);

    expect(payload.apiKey).toBe('local-key');
    expect(payload.version).toBeNull();
    expect(payload).not.toHaveProperty('project');
  });

  it('carries none of the old diagnostic fields in JSON', async () => {
    await arrangeStatus({ ...runningState, health: 'unhealthy', healthReason: 'timed out once' }, [
      ...OK_SECTIONS,
      { id: 'claude-code-otlp', status: 'error', message: 'mismatch' },
    ]);

    const payload = await runStatusJson();

    for (const key of [
      'level', 'reason', 'lastRecordedIssue', 'otlpEndpointMismatch', 'desktop', 'analytics',
      'clientPortMismatch', 'clientSharedKey', 'olderCliOnPath', 'hooksOfAnotherInstall', 'analyticsClients',
    ]) {
      expect(payload).not.toHaveProperty(key);
    }
  });

  it('prints no recorded give-up reason in the text', async () => {
    await arrangeStatus({ ...runningState, health: 'unhealthy', healthReason: 'timed out once' });

    const lines = await runStatus(['status']);

    expect(lines.some((line) => line.includes('timed out once'))).toBe(false);
  });

  it('emits { status: "stopped" } JSON and "Status: stopped" text when the daemon is not running, composing nothing', async () => {
    await arrangeStatus(null);
    const { composeProxyDoctor } = await import('../doctor/compose.js');
    const daemon = await import('../daemon-manager.js');
    vi.mocked(daemon.readConnectionRecord).mockResolvedValue(null);

    // With neither a record nor a stored destination the only other line says to run connect (AC18)
    expect((await runStatus(['status'])).filter((line) => !line.includes('No background destination — run codemie proxy connect'))).toEqual(['Status: stopped']);
    expect(await runStatus(['status', '--json'])).toEqual([JSON.stringify({ status: 'stopped' }, null, 2)]);
    expect(composeProxyDoctor).not.toHaveBeenCalled();
  });

  describe('--deep (deprecated)', () => {
    it('still runs the authenticated check and prints one deprecation notice to stderr pointing to proxy doctor', async () => {
      await arrangeStatus({ ...runningState, health: 'unhealthy', healthReason: 'timed out once' }, [
        ...OK_SECTIONS,
        { id: 'auth', status: 'ok', message: 'Signed in to CodeMie' },
        { id: 'upstream', status: 'ok', message: 'CodeMie reachable through the proxy' },
      ]);
      const { writeState } = await import('../daemon-manager.js');
      const { composeProxyDoctor } = await import('../doctor/compose.js');

      const lines = await runStatus(['status', '--deep']);

      expect(lines[0]).toBe(`Status:  ${chalk.green('running, healthy (upstream OK)')}`);
      expect(lines.some((line) => line.includes('timed out once'))).toBe(false);
      expect(composeProxyDoctor).toHaveBeenCalledWith({ authProbe: true, verbose: false });
      expect(writeState).not.toHaveBeenCalled();
      const notices = stderrText().split('\n').filter(Boolean);
      expect(notices).toHaveLength(1);
      expect(notices[0]).toContain('codemie proxy status --deep');
      expect(notices[0]).toContain('codemie proxy doctor');
    });

    it('reports a failed upstream check as unhealthy with the Issues line', async () => {
      await arrangeStatus(runningState, [...OK_SECTIONS, { id: 'upstream', status: 'error', message: 'CodeMie did not answer' }]);

      const lines = await runStatus(['status', '--deep']);

      expect(lines[0]).toBe(`Status:  ${chalk.yellow('running but UNHEALTHY')}`);
      expect(lines.at(-1)).toBe(ISSUES_LINE);
    });

    it('under --json keeps the facts-only payload on stdout and the one notice on stderr', async () => {
      await arrangeStatus(runningState);

      const payload = await runStatusJson(['--deep']);

      expect(payload.status).toBe('healthy');
      expect(payload).not.toHaveProperty('level');
      expect(stderrText().split('\n').filter(Boolean)).toHaveLength(1);
    });

    it('is hidden from the status help', async () => {
      const { createProxyCommand } = await import('../index.js');
      const status = createProxyCommand().commands.find((c) => c.name() === 'status')!;

      expect(status.helpInformation()).not.toContain('--deep');
      expect(status.helpInformation()).toContain('--show-key');
    });
  });

  /**
   * The client and PATH notices and the Desktop collection `proxy doctor` reads, built from their collectors.
   * Gives the notice lines and the JSON fields they make.
   */
  async function diagnose(): Promise<{ lines: string[]; payload: Record<string, unknown> }> {
    const { checkStatus } = await import('../daemon-manager.js');
    const delivery = await import('../analytics-delivery-lines.js');
    const { findOlderCliOnPath, formatOlderCliWarning } = await import('../connect-orchestrator.js');
    const state = (await checkStatus()).state!;
    const [desktop, clients, olderCli] = await Promise.all([
      delivery.collectDesktopCollection(state),
      delivery.collectClientNotices(state),
      findOlderCliOnPath(),
    ]);
    const lines: string[] = [];
    const payload: Record<string, unknown> = {};
    if (desktop) payload.desktop = desktop;
    lines.push(...clients.lines);
    if (clients.clientPortMismatch.length > 0) payload.clientPortMismatch = clients.clientPortMismatch;
    if (clients.clientSharedKey.length > 0) payload.clientSharedKey = clients.clientSharedKey;
    if (olderCli) {
      lines.push(chalk.yellow(`  ${formatOlderCliWarning(olderCli)}`));
      payload.olderCliOnPath = olderCli;
    }
    if (clients.hooksOfAnotherInstall.length > 0) payload.hooksOfAnotherInstall = clients.hooksOfAnotherInstall;
    return { lines, payload };
  }

  describe('Desktop collection (the collector proxy doctor reads)', () => {
    const desktopState = {
      pid: process.pid,
      port: 4001,
      url: 'http://127.0.0.1:4001',
      profile: 'work',
      gatewayKey: 'local-key',
      version: '0.17.0',
      consentProtocol: 1,
      startedAt: new Date().toISOString(),
    };

    async function arrangeDesktop(gatewayPort: number, state: Record<string, unknown>): Promise<void> {
      const { checkStatus } = await import('../daemon-manager.js');
      const { readDesktopGateway } = await import('../connectors/desktop.js');
      vi.mocked(checkStatus).mockResolvedValue({
        running: true,
        state: { ...desktopState, ...state } as Awaited<ReturnType<typeof checkStatus>>['state'],
      });
      vi.mocked(readDesktopGateway).mockResolvedValue({ port: gatewayPort });
    }

    it('gives collecting once the daemon noticed Desktop on its own port', async () => {
      await arrangeDesktop(4001, { desktopConnectedSince: '2026-11-16T10:00:00.000Z' });

      expect((await diagnose()).payload.desktop).toEqual({ connected: true, collecting: true });
    });

    async function writeAnalyticsPreferences(content: string): Promise<void> {
      await writeFile(join(clientHome, 'claude-analytics.json'), content);
    }

    it('gives not collecting, with the enable command, once analytics were disabled', async () => {
      await arrangeDesktop(4001, { desktopConnectedSince: '2026-11-16T10:00:00.000Z' });
      await writeAnalyticsPreferences(JSON.stringify({ enabled: false }));

      expect((await diagnose()).payload.desktop).toEqual({
        connected: true,
        collecting: false,
        analyticsDisabled: true,
        reason: 'analytics are disabled',
        remedy: 'run: codemie proxy analytics enable --claude-otlp',
      });
    });

    it('gives not collecting, naming the file, while the analytics preferences file is unreadable', async () => {
      await arrangeDesktop(4001, { desktopConnectedSince: '2026-11-16T10:00:00.000Z' });
      await writeAnalyticsPreferences('{not json');

      const desktop = (await diagnose()).payload.desktop as { collecting: boolean; reason: string };

      expect(desktop.collecting).toBe(false);
      expect(desktop.reason).toContain('claude-analytics.json');
    });

    it('says Desktop is not connected yet while the daemon has not noticed it on its own port', async () => {
      await arrangeDesktop(4001, {});

      expect((await diagnose()).payload.desktop).toEqual({
        connected: true,
        collecting: false,
        reason: 'Desktop is not connected to this proxy yet',
      });
    });

    it('gives no Desktop collection for a daemon whose state has no version', async () => {
      await arrangeDesktop(4001, { version: undefined, telemetryMode: 'claude-desktop', clientType: 'claude-desktop' });

      expect((await diagnose()).payload).not.toHaveProperty('desktop');
    });

    it('names both ports when Desktop points at another port than the daemon listens on', async () => {
      await arrangeDesktop(4001, { port: 4002, url: 'http://127.0.0.1:4002' });

      expect((await diagnose()).payload.desktop).toEqual({
        connected: true,
        collecting: false,
        reason: 'Claude Desktop points at port 4001, the proxy listens on 4002',
        remedy: 'run: codemie proxy connect --claude-desktop',
      });
    });
  });

  describe('the client notices proxy doctor reads (once printed by the status)', () => {
    // This install: the package these sources run from.
    const ownPackage = fileURLToPath(new URL('../../../../../', import.meta.url));
    const ownScript = join(ownPackage, 'bin', 'codemie.js');
    const baseState = {
      pid: process.pid,
      port: 60122,
      url: 'http://127.0.0.1:60122',
      profile: 'work',
      gatewayKey: 'codemie-proxy',
      version: '0.17.0',
      consentProtocol: 1,
      startedAt: new Date().toISOString(),
    };

    beforeEach(async () => {
      const { checkStatus } = await import('../daemon-manager.js');
      const { hasActiveAnalyticsConnector } = await import('../analytics-connectors.js');
      vi.mocked(checkStatus).mockResolvedValue({ running: true, state: baseState });
      vi.mocked(hasActiveAnalyticsConnector).mockResolvedValue(false);
    });

    async function status(): Promise<string[]> {
      return (await diagnose()).lines;
    }

    async function statusJson(): Promise<Record<string, unknown>> {
      return (await diagnose()).payload;
    }

    async function writeFileAt(path: string, content: string): Promise<void> {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, content);
    }

    async function codexConfig(text: string): Promise<void> {
      await writeFileAt(join(clientHome, '.codex', 'config.toml'), text);
    }

    const managedCodex = (baseUrl: string, authorization: string): string => [
      '# >>> codemie proxy connect (codex-desktop) header - managed block, do not edit',
      'model_provider = "codemie"',
      'model = "gpt-5"',
      '# <<< codemie proxy connect (codex-desktop) header',
      '',
      '# >>> codemie proxy connect (codex-desktop) provider - managed block, do not edit',
      '[model_providers.codemie]',
      'name = "CodeMie"',
      `base_url = "${baseUrl}"`,
      'wire_api = "responses"',
      '[model_providers.codemie.http_headers]',
      `Authorization = "${authorization}"`,
      '# <<< codemie proxy connect (codex-desktop) provider',
      '',
    ].join('\n');

    async function extensionSettings(insiders: boolean, baseUrl: string, token: string): Promise<void> {
      const { getVsCodeProductDir } = await import('../connectors/vscode.js');
      await writeFileAt(join(getVsCodeProductDir(insiders), 'User', 'settings.json'), JSON.stringify({
        'claudeCode.environmentVariables': [
          { name: 'ANTHROPIC_BASE_URL', value: baseUrl },
          { name: 'ANTHROPIC_AUTH_TOKEN', value: token },
        ],
      }));
    }

    const win32 = process.platform === 'win32';
    /** A hook command's path: quoted on win32, where a temporary home may hold a space; a POSIX path as is. */
    const hookPath = (path: string): string => (win32 ? `"${path}"` : path);

    /**
     * An install of another CodeMie CLI under the home, the way this platform's npm lays it out: its package, its
     * script and its shim — `bin/codemie`, a symlink into the package; on win32 `codemie.cmd` in the prefix.
     */
    async function otherInstall(version = '0.16.6'): Promise<{ script: string; shim: string }> {
      const prefix = join(clientHome, 'other-prefix');
      const pkg = win32
        ? join(prefix, 'node_modules', '@codemieai', 'code')
        : join(prefix, 'lib', 'node_modules', '@codemieai', 'code');
      const script = join(pkg, 'bin', 'codemie.js');
      await writeFileAt(join(pkg, 'package.json'), JSON.stringify({ name: '@codemieai/code', version }));
      await writeFileAt(script, '');
      if (win32) {
        const shim = join(prefix, 'codemie.cmd');
        await writeFileAt(shim, NPM_WIN32_SHIMS['codemie.cmd']);
        return { script, shim };
      }
      const shim = join(prefix, 'bin', 'codemie');
      await mkdir(dirname(shim), { recursive: true });
      await symlink(script, shim);
      return { script, shim };
    }

    /** A win32 npm prefix of this install: its `node_modules/@codemieai/code` a junction to this package, and shim `name`. */
    async function ownWin32Shim(name: keyof typeof NPM_WIN32_SHIMS): Promise<string> {
      const prefix = join(clientHome, 'own-prefix');
      const link = join(prefix, 'node_modules', '@codemieai', 'code');
      await mkdir(dirname(link), { recursive: true });
      await symlink(ownPackage, link, 'junction');
      const shim = join(prefix, name);
      await writeFileAt(shim, NPM_WIN32_SHIMS[name]);
      return shim;
    }

    async function copilotCliHooks(script: string): Promise<void> {
      await writeFileAt(join(clientHome, '.copilot', 'hooks', 'codemie-copilot-cli-hooks.json'), JSON.stringify({
        version: 1,
        hooks: { sessionStart: [{ exec: process.execPath, args: [script, 'hook', '--agent', 'copilot-cli-otlp'], timeoutSec: 30 }] },
      }));
    }

    async function claudeCodeHooks(command: string): Promise<void> {
      await writeFileAt(join(clientHome, '.claude', 'settings.json'), JSON.stringify({
        hooks: { SessionStart: [{ hooks: [{ type: 'command', command }] }] },
      }));
    }

    const yellow = (text: string): string => chalk.yellow(text);

    it('names a Codex config set up for another port, in the text and the JSON', async () => {
      await codexConfig(managedCodex('http://127.0.0.1:52311/v1', 'Bearer codemie-proxy.codex-desktop'));

      expect(await status()).toContain(yellow(
        '  Codex desktop: points at port 52311, the proxy listens on 60122 — run: codemie proxy connect --codex-desktop'
      ));
      expect((await statusJson()).clientPortMismatch).toEqual([
        { client: 'codex-desktop', configuredPort: 52311, flag: '--codex-desktop' },
      ]);
    });

    it('names an extension config holding the shared key, and none holding its named key', async () => {
      await extensionSettings(false, 'http://127.0.0.1:60122', 'codemie-proxy');

      expect(await status()).toContain(yellow(
        '  VS Code Claude Code extension: uses the shared key — run: codemie proxy connect --vscode-claude-code'
      ));
      expect((await statusJson()).clientSharedKey).toEqual([{ client: 'vscode-claude-code', flag: '--vscode-claude-code' }]);

      await extensionSettings(false, 'http://127.0.0.1:60122', 'codemie-proxy.vscode-claude-code');
      expect((await status()).some((line) => line.includes('VS Code Claude Code extension'))).toBe(false);
    });

    it('names an extension config holding a key the proxy refuses', async () => {
      await extensionSettings(false, 'http://127.0.0.1:60122', 'another-daemon-key.vscode-claude-code');

      expect(await status()).toContain(yellow(
        '  VS Code Claude Code extension: points at a local gateway with a key this proxy does not accept — if it should use CodeMie, run: codemie proxy connect --vscode-claude-code'
      ));
      expect((await statusJson()).clientSharedKey).toEqual([
        { client: 'vscode-claude-code', flag: '--vscode-claude-code', refused: true },
      ]);
    });

    describe('under a daemon whose state has no version', () => {
      beforeEach(async () => {
        const { checkStatus } = await import('../daemon-manager.js');
        vi.mocked(checkStatus).mockResolvedValue({ running: true, state: { ...baseState, version: undefined } });
      });

      it('names no extension config holding the shared key', async () => {
        await extensionSettings(false, 'http://127.0.0.1:60122', 'codemie-proxy');

        const lines = await status();

        expect(lines.some((line) => line.includes('uses the shared key'))).toBe(false);
        expect(await statusJson()).not.toHaveProperty('clientSharedKey');
      });

      it('names no Desktop config holding a plain key the proxy does not accept', async () => {
        const { getClaudeDesktopBaseDir } = await import('@/telemetry/clients/claude-desktop/claude-desktop.paths.js');
        const libDir = join(getClaudeDesktopBaseDir(), 'configLibrary');
        await writeFileAt(join(libDir, '_meta.json'), JSON.stringify({ appliedId: 'cfg' }));
        await writeFileAt(join(libDir, 'cfg.json'), JSON.stringify({
          inferenceProvider: 'gateway',
          inferenceGatewayBaseUrl: 'http://127.0.0.1:60122',
          inferenceGatewayApiKey: 'other-key',
        }));

        expect((await status()).some((line) => line.includes('Claude Desktop:'))).toBe(false);
        expect(await statusJson()).not.toHaveProperty('clientSharedKey');
      });

      it('still names an extension config on another loopback port', async () => {
        await extensionSettings(false, 'http://127.0.0.1:4001', 'codemie-proxy');

        expect(await status()).toContain(yellow(
          '  VS Code Claude Code extension: points at port 4001, the proxy listens on 60122 — ' +
          'run: codemie proxy connect --vscode-claude-code'
        ));
        expect((await statusJson()).clientPortMismatch).toEqual([
          { client: 'vscode-claude-code', configuredPort: 4001, flag: '--vscode-claude-code' },
        ]);
      });
    });

    it('names the Insiders and the stable extension settings on different ports each on its own line', async () => {
      await extensionSettings(false, 'http://127.0.0.1:4001', 'codemie-proxy.vscode-claude-code');
      await extensionSettings(true, 'http://127.0.0.1:4002', 'codemie-proxy.vscode-claude-code');

      const lines = await status();
      expect(lines).toContain(yellow(
        '  VS Code Claude Code extension: points at port 4001, the proxy listens on 60122 — ' +
        'run: codemie proxy connect --vscode-claude-code'
      ));
      expect(lines).toContain(yellow(
        '  VS Code Insiders Claude Code extension: points at port 4002, the proxy listens on 60122 — ' +
        'run: codemie proxy connect --vscode-claude-code --insiders'
      ));
      expect((await statusJson()).clientPortMismatch).toEqual([
        { client: 'vscode-claude-code', configuredPort: 4001, flag: '--vscode-claude-code' },
        { client: 'vscode-claude-code', configuredPort: 4002, flag: '--vscode-claude-code --insiders' },
      ]);
    });

    it('names nothing for a Codex config whose managed block was removed by hand', async () => {
      await codexConfig('[model_providers.codemie]\nbase_url = "http://127.0.0.1:52311/v1"\n');

      const payload = await statusJson();
      expect(payload).not.toHaveProperty('clientPortMismatch');
      expect(payload).not.toHaveProperty('clientSharedKey');
    });

    it('names nothing for an unreadable reader file and does not fail', async () => {
      await codexConfig('# >>> codemie proxy connect (codex-desktop) provider - managed block, do not edit\n[[[');

      const lines = await status();
      expect(lines.some((line) => line.includes('Codex desktop'))).toBe(false);
    });

    it('names Desktop on another port by its Desktop collection alone, with no client notice line', async () => {
      const { readDesktopGateway } = await import('../connectors/desktop.js');
      const { getClaudeDesktopBaseDir } = await import('@/telemetry/clients/claude-desktop/claude-desktop.paths.js');
      const libDir = join(getClaudeDesktopBaseDir(), 'configLibrary');
      await writeFileAt(join(libDir, '_meta.json'), JSON.stringify({ appliedId: 'cfg' }));
      await writeFileAt(join(libDir, 'cfg.json'), JSON.stringify({
        inferenceProvider: 'gateway',
        inferenceGatewayBaseUrl: 'http://127.0.0.1:4001',
        inferenceGatewayApiKey: 'codemie-proxy.claude-desktop',
      }));
      vi.mocked(readDesktopGateway).mockResolvedValue({ port: 4001 });

      const { lines, payload } = await diagnose();

      expect(payload.desktop).toEqual({
        connected: true,
        collecting: false,
        reason: 'Claude Desktop points at port 4001, the proxy listens on 60122',
        remedy: 'run: codemie proxy connect --claude-desktop',
      });
      expect(lines.some((line) => line.includes('Claude Desktop'))).toBe(false);
    });

    it('names a Desktop config holding the shared key', async () => {
      const { getClaudeDesktopBaseDir } = await import('@/telemetry/clients/claude-desktop/claude-desktop.paths.js');
      const libDir = join(getClaudeDesktopBaseDir(), 'configLibrary');
      await writeFileAt(join(libDir, '_meta.json'), JSON.stringify({ appliedId: 'cfg' }));
      await writeFileAt(join(libDir, 'cfg.json'), JSON.stringify({
        inferenceProvider: 'gateway',
        inferenceGatewayBaseUrl: 'http://127.0.0.1:60122',
        inferenceGatewayApiKey: 'codemie-proxy',
      }));

      expect(await status()).toContain(yellow(
        '  Claude Desktop: uses the shared key — run: codemie proxy connect --claude-desktop'
      ));
      expect((await statusJson()).clientSharedKey).toEqual([{ client: 'claude-desktop', flag: '--claude-desktop' }]);
    });

    describe('a Desktop config whose key Desktop has sealed', () => {
      /** Desktop's applied config sealed on `port`, read by the real reader; the daemon's state with `extra`. */
      async function sealedDesktop(port: number, extra: Record<string, unknown>): Promise<void> {
        const { getClaudeDesktopBaseDir } = await import('@/telemetry/clients/claude-desktop/claude-desktop.paths.js');
        const libDir = join(getClaudeDesktopBaseDir(), 'configLibrary');
        await writeFileAt(join(libDir, '_meta.json'), JSON.stringify({ appliedId: 'cfg' }));
        await writeFileAt(join(libDir, 'cfg.json'), JSON.stringify({
          inferenceProvider: 'gateway',
          inferenceGatewayBaseUrl: `http://127.0.0.1:${port}`,
          inferenceGatewayApiKey: '__sealed__:v1:QUJD',
        }));
        const actual = await vi.importActual<typeof import('../connectors/desktop.js')>('../connectors/desktop.js');
        const { readDesktopGateway } = await import('../connectors/desktop.js');
        vi.mocked(readDesktopGateway).mockImplementation(() => actual.readDesktopGateway());
        const { checkStatus, readState } = await import('../daemon-manager.js');
        const state = { ...baseState, ...extra } as Awaited<ReturnType<typeof checkStatus>>['state'];
        vi.mocked(checkStatus).mockResolvedValue({ running: true, state });
        vi.mocked(readState).mockResolvedValue(state);
      }

      afterEach(async () => {
        const { readDesktopGateway } = await import('../connectors/desktop.js');
        const { readState } = await import('../daemon-manager.js');
        vi.mocked(readDesktopGateway).mockReset().mockResolvedValue(null);
        vi.mocked(readState).mockReset();
      });

      it.each([
        [
          'on the daemon\'s port, Desktop noticed',
          60122,
          { desktopConnectedSince: '2026-11-16T10:00:00.000Z' },
          { connected: true, collecting: true },
        ],
        [
          'on the daemon\'s port, not noticed yet',
          60122,
          {},
          { connected: true, collecting: false, reason: 'Desktop is not connected to this proxy yet' },
        ],
        [
          'on another port',
          4123,
          {},
          {
            connected: true,
            collecting: false,
            reason: 'Claude Desktop points at port 4123, the proxy listens on 60122',
            remedy: 'run: codemie proxy connect --claude-desktop',
          },
        ],
      ])('%s: the Desktop collection and no key line', async (_case, port, extra, desktop) => {
        await sealedDesktop(port, extra);

        const lines = await status();
        const payload = await statusJson();

        expect(lines.some((printed) => printed.includes('Claude Desktop:'))).toBe(false);
        expect(payload.desktop).toEqual(desktop);
        expect(payload).not.toHaveProperty('clientSharedKey');
      });

      it('edge: the daemon of an older CLI: no key line and no Desktop collection', async () => {
        await sealedDesktop(60122, { version: undefined });

        const lines = await status();
        const payload = await statusJson();

        expect(lines.some((printed) => printed.includes('Claude Desktop:'))).toBe(false);
        expect(payload).not.toHaveProperty('desktop');
        expect(payload).not.toHaveProperty('clientSharedKey');
      });
    });

    it('names a Desktop config holding a key the proxy refuses', async () => {
      const { getClaudeDesktopBaseDir } = await import('@/telemetry/clients/claude-desktop/claude-desktop.paths.js');
      const libDir = join(getClaudeDesktopBaseDir(), 'configLibrary');
      await writeFileAt(join(libDir, '_meta.json'), JSON.stringify({ appliedId: 'cfg' }));
      await writeFileAt(join(libDir, 'cfg.json'), JSON.stringify({
        inferenceProvider: 'gateway',
        inferenceGatewayBaseUrl: 'http://127.0.0.1:60122',
        inferenceGatewayApiKey: 'other-key',
      }));

      expect(await status()).toContain(yellow(
        '  Claude Desktop: points at a local gateway with a key this proxy does not accept — if it should use CodeMie, run: codemie proxy connect --claude-desktop'
      ));
      expect((await statusJson()).clientSharedKey).toEqual([
        { client: 'claude-desktop', flag: '--claude-desktop', refused: true },
      ]);
    });

    it.each([
      [false, 'VS Code BYOK', '--vscode'],
      [true, 'VS Code Insiders BYOK', '--vscode --insiders'],
    ])('names BYOK models on another port (insiders: %s)', async (insiders, label, flag) => {
      const { getVsCodeProductDir } = await import('../connectors/vscode.js');
      await writeFileAt(join(getVsCodeProductDir(insiders), 'User', 'chatLanguageModels.json'), JSON.stringify([{
        name: 'CodeMie',
        vendor: 'customendpoint',
        models: [{ id: 'claude-sonnet-4-6', url: 'http://127.0.0.1:52311/v1/chat/completions' }],
      }]));

      expect(await status()).toContain(yellow(
        `  ${label}: points at port 52311, the proxy listens on 60122 — run: codemie proxy connect ${flag}`
      ));
      expect((await statusJson()).clientPortMismatch).toEqual([
        { client: 'vscode-byok', configuredPort: 52311, flag },
      ]);
    });

    it('warns about an older install first on PATH, and says nothing when the lookup finds none', async () => {
      const { getCommandPath } = await import('@/utils/processes.js');
      const { shim } = await otherInstall('0.16.6');
      vi.mocked(getCommandPath).mockResolvedValue(shim);

      expect(await status()).toContain(yellow(
        `  Warning: an older CodeMie CLI is first on PATH: ${shim} (0.16.6). ` +
        'Its hooks start an older proxy, which can refuse the keys of the connected clients.'
      ));
      expect((await statusJson()).olderCliOnPath).toEqual({ path: shim, version: '0.16.6' });

      vi.mocked(getCommandPath).mockResolvedValue(null);
      expect((await status()).some((line) => line.includes('older CodeMie CLI'))).toBe(false);
      expect(await statusJson()).not.toHaveProperty('olderCliOnPath');
    });

    it('names Copilot CLI hooks that run another install, and none that run this one', async () => {
      const { script } = await otherInstall();
      await copilotCliHooks(script);

      expect(await status()).toContain(yellow(
        `  Copilot CLI hooks: run another install (${script}) — run: codemie proxy connect --copilot-otlp`
      ));
      expect((await statusJson()).hooksOfAnotherInstall).toEqual([
        { connector: 'copilot-cli-otlp', path: script, flag: '--copilot-otlp' },
      ]);

      await copilotCliHooks(ownScript);
      expect((await status()).some((line) => line.includes('Copilot CLI hooks'))).toBe(false);
    });

    it.each([
      ['resolves a directory that does not exist', () => ({ dir: join(clientHome, 'missing-install'), manifest: {} })],
      ['rejects', () => { throw new Error('lookup failed'); }],
    ])('names no hooks of another install and succeeds when the lookup of its own install %s', async (_case, lookup) => {
      const { findFirstManifest } = await import('@/utils/active-cli.js');
      const { script } = await otherInstall();
      await copilotCliHooks(script);
      vi.mocked(findFirstManifest).mockImplementationOnce(async () => lookup());

      const lines = await status();

      expect(lines.some((line) => line.includes('run another install'))).toBe(false);
    });

    it('names Copilot Chat hooks that run another install', async () => {
      const { script } = await otherInstall();
      await writeFileAt(join(clientHome, 'hooks', 'copilot-chat-hooks.json'), JSON.stringify({
        hooks: { SessionStart: [{ type: 'command', command: `"${process.execPath}" "${script}" hook --agent copilot-chat-otlp` }] },
      }));

      expect(await status()).toContain(yellow(
        `  Copilot Chat hooks: run another install (${script}) — run: codemie proxy connect --copilot-otlp`
      ));
      expect((await statusJson()).hooksOfAnotherInstall).toEqual([
        { connector: 'copilot-chat-otlp', path: script, flag: '--copilot-otlp' },
      ]);
    });

    it('reads the clients\' configs while the PATH lookup is still open', async () => {
      const { getCommandPath } = await import('@/utils/processes.js');
      const pending: Array<(path: string | null) => void> = [];
      vi.mocked(getCommandPath).mockImplementation(() => new Promise((resolve) => pending.push(resolve)));
      const { shim } = await otherInstall();
      await codexConfig(managedCodex('http://127.0.0.1:52311/v1', 'Bearer codemie-proxy.codex-desktop'));
      await claudeCodeHooks(`${hookPath(shim)} hook --agent claude-code-otlp`);

      const printed = status();
      // Two lookups open — the older-CLI check's and the one for Claude Code's hooks of another install — means the
      // reader loop has read the Codex config and Claude Code's settings.
      await vi.waitFor(() => expect(pending).toHaveLength(2));
      await rm(join(clientHome, '.codex'), { recursive: true, force: true });
      await rm(join(clientHome, '.claude'), { recursive: true, force: true });
      for (const release of pending) release(null);

      const lines = await printed;
      expect(lines).toContain(yellow(
        '  Codex desktop: points at port 52311, the proxy listens on 60122 — run: codemie proxy connect --codex-desktop'
      ));
      expect(lines).toContain(yellow(
        `  Claude Code hooks: run another install (${shim}) — run: codemie proxy connect --claude-otlp`
      ));
    });

    it('names Claude Code hooks whose command is the absolute path of another install', async () => {
      const { shim } = await otherInstall();
      await claudeCodeHooks(`${hookPath(shim)} hook --agent claude-code-otlp`);

      expect(await status()).toContain(yellow(
        `  Claude Code hooks: run another install (${shim}) — run: codemie proxy connect --claude-otlp`
      ));
    });

    it('gives the PATH remedy when the other install of the hooks is also first on PATH', async () => {
      const { getCommandPath } = await import('@/utils/processes.js');
      const { shim } = await otherInstall();
      vi.mocked(getCommandPath).mockResolvedValue(shim);
      await claudeCodeHooks(`${hookPath(shim)} hook --agent claude-code-otlp`);

      expect(await status()).toContain(yellow(
        `  Claude Code hooks: run another install (${shim}) — ` +
        'put this install first on PATH, then run: codemie proxy connect --claude-otlp'
      ));
    });

    it.each([
      ['a bare codemie command', async () => 'codemie hook --agent claude-code-otlp'],
      [
        win32
          ? 'this install\'s own shim, npm\'s sh shim in a prefix linked to its package (win32 npm makes no symlink)'
          : 'this install\'s own shim, a symlink into its package',
        async () => {
          if (win32) return `${hookPath(await ownWin32Shim('codemie'))} hook --agent claude-code-otlp`;
          const shim = join(clientHome, 'own-prefix', 'bin', 'codemie');
          await mkdir(dirname(shim), { recursive: true });
          await symlink(ownScript, shim);
          return `${shim} hook --agent claude-code-otlp`;
        },
      ],
      ['this install\'s codemie.cmd', async () => {
        if (win32) return `${hookPath(await ownWin32Shim('codemie.cmd'))} hook --agent claude-code-otlp`;
        const cmd = join(clientHome, 'own-prefix', 'codemie.cmd');
        await mkdir(dirname(cmd), { recursive: true });
        await symlink(ownScript, cmd);
        return `"${cmd}" hook --agent claude-code-otlp`;
      }],
      ['node with this install\'s own script', async () => `"${process.execPath}" "${ownScript}" hook --agent claude-code-otlp`],
    ])('names no Claude Code hooks for %s', async (_case, command) => {
      await claudeCodeHooks(await command());

      expect((await status()).some((line) => line.includes('Claude Code hooks'))).toBe(false);
    });

    it('names no client, no older CLI and no hooks when no reader finds a file', async () => {
      expect(await status()).toEqual([]);
      const payload = await statusJson();
      for (const key of ['clientPortMismatch', 'clientSharedKey', 'olderCliOnPath', 'hooksOfAnotherInstall']) {
        expect(payload).not.toHaveProperty(key);
      }
    });
  });
});

describe('proxy restart', () => {
  let consoleLogSpy: ReturnType<typeof vi.spyOn>;
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;
  let exitSpy: ReturnType<typeof vi.spyOn>;

  const runningState = {
    pid: 4242,
    url: 'http://127.0.0.1:4001',
    profile: 'work',
    port: 4001,
    clientType: 'claude-desktop',
    telemetryMode: 'claude-desktop' as const,
    gatewayKey: 'k',
    model: 'm',
    project: 'recorded-project',
    startedAt: new Date().toISOString(),
  };

  const setup = async (
    status: { running: boolean; state: (typeof runningState & { projectBinding?: string }) | null },
    spawnedPort = 4001,
    configName = 'work',
    resolvedBinding = 'own'
  ) => {
    const { ConfigLoader } = await import('../../../../utils/config.js');
    const daemon = await import('../daemon-manager.js');
    const spawner = await import('../daemon-manager.js');
    const { createProxyCommand } = await import('../index.js');

    // The read before the preparation and the first read under the lock: the daemon being restarted.
    // Later calls (the pre-spawn re-check): nothing running, as after a real stop.
    vi.mocked(daemon.readDaemonStatus).mockResolvedValue(status);
    vi.mocked(daemon.readConnectionRecord).mockReset();
    vi.mocked(daemon.checkStatus)
      .mockReset()
      .mockResolvedValueOnce(status)
      .mockResolvedValue({ running: false, state: null });
    vi.mocked(daemon.stopDaemon).mockResolvedValue(undefined);
    vi.mocked(ConfigLoader.load).mockImplementation(async (_cwd, options) => ({
      name: (options as { name?: string } | undefined)?.name ?? configName,
      provider: 'ai-run-sso',
      baseUrl: 'https://example.com/api',
      codeMieProject: 'config-project',
    }) as Awaited<ReturnType<typeof ConfigLoader.load>>);
    vi.mocked(ConfigLoader.resolveProfileIdentity).mockImplementation(async (_cwd, name) => ({
      state: resolvedBinding,
      profileName: name ?? configName,
      shared: {},
    }) as unknown as Awaited<ReturnType<typeof ConfigLoader.resolveProfileIdentity>>);
    storedCookies.mockResolvedValue(SSO_LOGIN);
    vi.mocked(spawner.spawnDaemon).mockImplementation(async opts => ({
      pid: 5151,
      url: `http://127.0.0.1:${spawnedPort}`,
      profile: opts.profile,
      port: spawnedPort,
      gatewayKey: opts.gatewayKey ?? 'codemie-proxy',
      startedAt: new Date().toISOString(),
    }));

    return { ConfigLoader, daemon, spawner, command: createProxyCommand() };
  };

  const loggedOutput = (): string =>
    consoleLogSpy.mock.calls.map((call: unknown[]) => call.join(' ')).join('\n');
  const errorOutput = (): string =>
    consoleErrorSpy.mock.calls.map((call: unknown[]) => call.join(' ')).join('\n');

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((code?: string | number | null | undefined) => {
      throw new Error(`process.exit:${code}`);
    });
  });

  afterEach(() => {
    consoleLogSpy.mockRestore();
    consoleErrorSpy.mockRestore();
    exitSpy.mockRestore();
  });

  describe('--profile other with a stored destination (AC1)', () => {
    const STORED = {
      project: 'X-proj', environmentUrl: 'https://x.example.com/code-assistant-api', owner: 'x@example.com', loginUrl: 'https://x.example.com',
    };
    const FROM_X = { syncApiUrl: 'https://x.example.com/code-assistant-api', syncCodeMieUrl: 'https://x.example.com' };

    it.each([
      ['a running daemon', true],
      ['no daemon running', false],
    ])('%s: spawns on the other profile with the stored analytics values and writes no destination', async (_label, running) => {
      const { writeStoredDestination } = await import('@/cli/commands/shared/analytics-collection/stored-destination.js');
      await writeStoredDestination(STORED);
      const storedFile = join(clientHome, 'background-destination.json');
      const before = await readFile(storedFile, 'utf-8');
      const { spawner, command } = await setup(running ? { running: true, state: runningState } : { running: false, state: null }, 4001, 'other');

      await command.parseAsync(['restart', '--profile', 'other'], { from: 'user' });

      expect(vi.mocked(spawner.spawnDaemon).mock.calls[0][0]).toMatchObject({ profile: 'other', ...FROM_X });
      expect(vi.mocked(spawner.spawnDaemon).mock.calls[0][0].project).not.toBe('X-proj');
      expect(await readFile(storedFile, 'utf-8')).toBe(before);
    });

    it('no --profile, a running daemon whose profile no config holds: re-spawned on the profile built from the stored destination', async () => {
      const { writeStoredDestination } = await import('@/cli/commands/shared/analytics-collection/stored-destination.js');
      await writeStoredDestination(STORED);
      const { ConfigLoader, spawner, command } = await setup({ running: true, state: { ...runningState, profile: 'gone' } });
      // No config holds `gone`: the loader answers the built-in default profile for it.
      vi.mocked(ConfigLoader.load).mockResolvedValue({ name: 'default', provider: 'openai' } as Awaited<ReturnType<typeof ConfigLoader.load>>);

      await command.parseAsync(['restart'], { from: 'user' });

      expect(vi.mocked(spawner.spawnDaemon).mock.calls[0][0]).toMatchObject({
        profile: 'gone',
        targetUrl: 'https://x.example.com/code-assistant-api',
        port: 4001,
        gatewayKey: 'k',
      });
    });

    describe('a running daemon whose profile the global config holds', () => {
      afterEach(async () => {
        const { ConfigLoader } = await import('../../../../utils/config.js');
        vi.mocked(ConfigLoader.loadGlobalConfigProfile).mockResolvedValue({});
      });

      it('with no baseUrl: re-spawned on the profile built from the stored destination', async () => {
        const { writeStoredDestination } = await import('@/cli/commands/shared/analytics-collection/stored-destination.js');
        await writeStoredDestination(STORED);
        const { ConfigLoader, spawner, command } = await setup({ running: true, state: runningState });
        vi.mocked(ConfigLoader.loadGlobalConfigProfile).mockResolvedValue({ name: 'work' });
        vi.mocked(ConfigLoader.load).mockResolvedValue({ name: 'work', provider: 'ai-run-sso' } as Awaited<ReturnType<typeof ConfigLoader.load>>);

        await command.parseAsync(['restart'], { from: 'user' });

        expect(vi.mocked(spawner.spawnDaemon).mock.calls[0][0]).toMatchObject({
          profile: 'work',
          targetUrl: 'https://x.example.com/code-assistant-api',
          port: 4001,
          gatewayKey: 'k',
        });
      });

      it('with a baseUrl: re-spawned on that profile\'s own target', async () => {
        const { writeStoredDestination } = await import('@/cli/commands/shared/analytics-collection/stored-destination.js');
        await writeStoredDestination(STORED);
        const { ConfigLoader, spawner, command } = await setup({ running: true, state: runningState });
        vi.mocked(ConfigLoader.loadGlobalConfigProfile).mockResolvedValue({ name: 'work' });

        await command.parseAsync(['restart'], { from: 'user' });

        expect(vi.mocked(spawner.spawnDaemon).mock.calls[0][0]).toMatchObject({
          profile: 'work',
          targetUrl: 'https://example.com/api',
          port: 4001,
          gatewayKey: 'k',
        });
      });
    });
  });

  it('re-spawns a running daemon with its port, key and model, no identity, and the profile\'s current project (AC12)', async () => {
    const { ConfigLoader, daemon, spawner, command } = await setup({ running: true, state: runningState });

    await command.parseAsync(['restart'], { from: 'user' });

    expect(daemon.stopDaemon).toHaveBeenCalledTimes(1);
    expect(vi.mocked(daemon.stopDaemon).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(spawner.spawnDaemon).mock.invocationCallOrder[0]);
    expect(ConfigLoader.load).toHaveBeenCalledWith(process.cwd(), { name: 'work' });
    expect(vi.mocked(spawner.spawnDaemon).mock.calls[0][0]).not.toHaveProperty('clientType');
    expect(vi.mocked(spawner.spawnDaemon).mock.calls[0][0]).not.toHaveProperty('telemetryMode');
    expect(vi.mocked(spawner.spawnDaemon).mock.calls[0][0]).toMatchObject({
      profile: 'work',
      port: 4001,
      gatewayKey: 'k',
      model: 'm',
      // Re-read from the profile, not the recorded state: a profile that gained its own
      // project since the daemon started bills it after the restart (EPMCDME-15411).
      project: 'config-project',
      projectBinding: 'own',
    });
    expect(errorOutput()).not.toContain('already running with different settings');
    expect(loggedOutput()).toContain('✓ Proxy restarted at http://127.0.0.1:4001');
  });

  describe('a restart from another directory keeps the project (PR #758 review, finding 6)', () => {
    it('a project recorded from a repo config (local) is kept, though the profile resolves elsewhere', async () => {
      const { spawner, command } = await setup({ running: true, state: { ...runningState, projectBinding: 'local' } }, 4001, 'work', 'own');

      await command.parseAsync(['restart'], { from: 'user' });

      expect(vi.mocked(spawner.spawnDaemon).mock.calls[0][0]).toMatchObject({ project: 'recorded-project', projectBinding: 'local', gatewayKey: 'k' });
    });

    it('an unowned profile keeps the recorded project (state file from an older CLI, no binding)', async () => {
      const { spawner, command } = await setup({ running: true, state: runningState }, 4001, 'work', 'unowned');

      await command.parseAsync(['restart'], { from: 'user' });

      expect(vi.mocked(spawner.spawnDaemon).mock.calls[0][0]).toMatchObject({ project: 'recorded-project' });
    });

    it('a profile that is now off CodeMie drops the recorded project', async () => {
      const { ConfigLoader, spawner, command } = await setup({ running: true, state: runningState }, 4001, 'work', 'none');
      vi.mocked(ConfigLoader.load).mockResolvedValue({ name: 'work', provider: 'ai-run-sso', baseUrl: 'https://example.com/api' } as Awaited<ReturnType<typeof ConfigLoader.load>>);

      await command.parseAsync(['restart'], { from: 'user' });

      expect(vi.mocked(spawner.spawnDaemon).mock.calls[0][0].project).toBeUndefined();
      expect(vi.mocked(spawner.spawnDaemon).mock.calls[0][0].projectBinding).toBe('none');
    });
  });

  it('switches only the profile when --profile is given', async () => {
    const { ConfigLoader, spawner, command } = await setup({ running: true, state: runningState });

    vi.mocked(ConfigLoader.analyticsProjectOf).mockResolvedValueOnce('P');
      const { hasActiveAnalyticsConnector: connected } = await import('../analytics-connectors.js');
      vi.mocked(connected).mockResolvedValue(true); // the analytics-project report needs a connected connector

    await command.parseAsync(['restart', '--profile', 'other'], { from: 'user' });

    expect(ConfigLoader.load).toHaveBeenCalledWith(process.cwd(), { name: 'other' });
    expect(vi.mocked(spawner.spawnDaemon).mock.calls[0][0]).toMatchObject({
      profile: 'other',
      port: 4001,
      project: 'config-project',
    });
    // The report names the restarted profile, never the one the daemon ran on before.
    expect(loggedOutput()).toContain('Analytics project: P (profile other)');
    expect(ConfigLoader.analyticsProjectOf).toHaveBeenCalledWith('other');
    expect(ConfigLoader.analyticsProjectOf).not.toHaveBeenCalledWith('work');
    // The old profile's model may not exist on the new profile's tenant.
    expect(vi.mocked(spawner.spawnDaemon).mock.calls[0][0].model).toBeUndefined();
  });

  it('starts with the new profile\'s own model when --profile is given', async () => {
    const { ConfigLoader, spawner, command } = await setup({ running: true, state: runningState });
    vi.mocked(ConfigLoader.load).mockImplementation(async (_cwd, options) => ({
      name: (options as { name?: string } | undefined)?.name ?? 'work',
      provider: 'ai-run-sso',
      baseUrl: 'https://example.com/api',
      codeMieProject: 'config-project',
      model: 'm1',
    }) as Awaited<ReturnType<typeof ConfigLoader.load>>);

    await command.parseAsync(['restart', '--profile', 'other'], { from: 'user' });

    expect(ConfigLoader.load).toHaveBeenCalledWith(process.cwd(), { name: 'other' });
    expect(vi.mocked(spawner.spawnDaemon).mock.calls[0][0]).toMatchObject({ profile: 'other', model: 'm1' });
  });

  it('leaves the running daemon untouched when SSO credentials are missing', async () => {
    const { daemon, spawner, command } = await setup({ running: true, state: runningState });
    storedCookies.mockResolvedValue(null);

    await expect(command.parseAsync(['restart'], { from: 'user' })).rejects.toThrow('process.exit:1');

    expect(daemon.stopDaemon).not.toHaveBeenCalled();
    expect(spawner.spawnDaemon).not.toHaveBeenCalled();
  });

  it('leaves the running daemon untouched when the profile has no base URL', async () => {
    const { ConfigLoader, daemon, command } = await setup({ running: true, state: runningState });
    vi.mocked(ConfigLoader.load).mockResolvedValue(
      { name: 'work', provider: 'ai-run-sso' } as Awaited<ReturnType<typeof ConfigLoader.load>>
    );

    await expect(command.parseAsync(['restart'], { from: 'user' })).rejects.toThrow('process.exit:1');

    expect(daemon.stopDaemon).not.toHaveBeenCalled();
    expect(errorOutput()).toContain('No API URL configured');
  });

  it('leaves the running daemon untouched when the profile cannot be loaded', async () => {
    const { ConfigLoader, daemon, command } = await setup({ running: true, state: runningState });
    vi.mocked(ConfigLoader.load).mockRejectedValue(new Error("Profile 'typo' not found"));

    await expect(
      command.parseAsync(['restart', '--profile', 'typo'], { from: 'user' })
    ).rejects.toThrow('process.exit:1');

    expect(daemon.stopDaemon).not.toHaveBeenCalled();
  });

  it('syncs skills before stopping the running daemon', async () => {
    const { daemon, command } = await setup({ running: true, state: runningState });
    const { syncRegisteredSkills } = await import('../../../../cli/commands/skills/setup/sync.js');

    await command.parseAsync(['restart'], { from: 'user' });

    expect(vi.mocked(syncRegisteredSkills).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(daemon.stopDaemon).mock.invocationCallOrder[0]);
  });

  it('stops a daemon that started during the restart window before re-spawning', async () => {
    const { daemon, spawner, command } = await setup({ running: true, state: runningState });
    vi.mocked(daemon.checkStatus)
      .mockReset()
      .mockResolvedValueOnce({ running: true, state: runningState })
      .mockResolvedValueOnce({ running: true, state: { ...runningState, pid: 777, clientType: 'claude-code-otlp' } })
      .mockResolvedValue({ running: false, state: null });

    await command.parseAsync(['restart'], { from: 'user' });

    expect(daemon.stopDaemon).toHaveBeenCalledTimes(2);
    expect(vi.mocked(daemon.stopDaemon).mock.invocationCallOrder[1])
      .toBeLessThan(vi.mocked(spawner.spawnDaemon).mock.invocationCallOrder[0]);
    expect(vi.mocked(spawner.spawnDaemon).mock.calls[0][0]).toMatchObject({ port: 4001, gatewayKey: 'k' });
  });

  describe('on a home whose record is the local folder', () => {
    const LOCAL_STATE = {
      pid: 5252, url: 'http://127.0.0.1:4001', profile: '', port: 4001, gatewayKey: 'codemie-proxy', mode: 'local' as const,
      startedAt: new Date().toISOString(),
    };

    it('no --profile → the local daemon is restarted and no profile daemon is spawned', async () => {
      const { writeLocalFolderDestination } = await import('@/cli/commands/shared/analytics-collection/stored-destination.js');
      const { launchDaemonProcess } = await import('../daemon-process.js');
      const { spawner, command } = await setup({ running: false, state: null });
      await writeLocalFolderDestination();
      vi.mocked(launchDaemonProcess).mockResolvedValue(LOCAL_STATE);

      await command.parseAsync(['restart'], { from: 'user' });

      expect(launchDaemonProcess).toHaveBeenCalledWith(expect.arrayContaining(['--mode', 'local']), expect.any(Number));
      expect(spawner.spawnDaemon).not.toHaveBeenCalled();
      expect(loggedOutput()).toContain('The local analytics proxy is running on http://127.0.0.1:4001.');
      expect(exitSpy).not.toHaveBeenCalled();
    });

    it('--profile --yes → the profile\'s daemon is spawned, no local daemon started, the record holds its project', async () => {
      const { readBackgroundChoice, writeLocalFolderDestination } = await import('@/cli/commands/shared/analytics-collection/stored-destination.js');
      const { launchDaemonProcess } = await import('../daemon-process.js');
      const { ConfigLoader, spawner, command } = await setup({ running: false, state: null }, 4001, 'other');
      // The profile's analytics project is the config's own: no value an earlier case queued is left.
      vi.mocked(ConfigLoader.analyticsProjectOf).mockReset();
      userInfo.mockResolvedValue({ applications: ['config-project'], applications_admin: [] });
      await writeLocalFolderDestination();

      await command.parseAsync(['restart', '--profile', 'other', '--yes'], { from: 'user' });

      expect(vi.mocked(spawner.spawnDaemon).mock.calls[0][0]).toMatchObject({ profile: 'other' });
      expect(launchDaemonProcess).not.toHaveBeenCalled();
      expect(await readBackgroundChoice()).toMatchObject({
        kind: 'project',
        value: { project: 'config-project', environmentUrl: 'https://example.com/code-assistant-api', owner: 'u@example.com' },
      });
    });

    it('--profile --yes whose start fails → the local-folder record stays', async () => {
      const { readBackgroundChoice, writeLocalFolderDestination } = await import('@/cli/commands/shared/analytics-collection/stored-destination.js');
      const { ConfigLoader, spawner, command } = await setup({ running: false, state: null }, 4001, 'other');
      vi.mocked(ConfigLoader.analyticsProjectOf).mockReset();
      userInfo.mockResolvedValue({ applications: ['config-project'], applications_admin: [] });
      vi.mocked(spawner.spawnDaemon).mockRejectedValue(new Error('port in use'));
      await writeLocalFolderDestination();

      await expect(command.parseAsync(['restart', '--profile', 'other', '--yes'], { from: 'user' })).rejects.toThrow('process.exit:1');

      expect(await readBackgroundChoice()).toEqual({ kind: 'local-folder' });
    });

    it('--profile --yes whose user-info request fails → the one line, exit 1, the local-folder record stays, no daemon', async () => {
      const { readBackgroundChoice, writeLocalFolderDestination } = await import('@/cli/commands/shared/analytics-collection/stored-destination.js');
      const { launchDaemonProcess } = await import('../daemon-process.js');
      const { ConfigLoader, spawner, command } = await setup({ running: false, state: null }, 4001, 'other');
      vi.mocked(ConfigLoader.analyticsProjectOf).mockReset();
      userInfo.mockRejectedValue(new Error('Request timeout after 5000ms'));
      await writeLocalFolderDestination();

      await expect(command.parseAsync(['restart', '--profile', 'other', '--yes'], { from: 'user' })).rejects.toThrow('process.exit:1');

      expect(errorOutput()).toContain('Project access could not be checked: the projects of u@example.com could not be fetched. Nothing was saved.');
      expect(spawner.spawnDaemon).not.toHaveBeenCalled();
      expect(launchDaemonProcess).not.toHaveBeenCalled();
      expect(await readBackgroundChoice()).toEqual({ kind: 'local-folder' });
    });
  });

  it('over a live daemon whose state says mode local: that daemon is stopped and the profile\'s started, no conflict', async () => {
    const localState = {
      pid: 5252, url: 'http://127.0.0.1:4001', profile: '', port: 4001, gatewayKey: 'codemie-proxy', mode: 'local', startedAt: new Date().toISOString(),
    } as unknown as typeof runningState;
    const { daemon, spawner, command } = await setup({ running: true, state: localState }, 4001, 'default');

    await command.parseAsync(['restart'], { from: 'user' });

    expect(vi.mocked(daemon.stopDaemon).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(spawner.spawnDaemon).mock.invocationCallOrder[0]);
    expect(vi.mocked(spawner.spawnDaemon).mock.calls[0][0]).toMatchObject({ profile: 'default' });
    expect(errorOutput()).toBe('');
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('behaves like start when the recorded daemon is not running', async () => {
    const { DEFAULT_DAEMON_PORT } = await import('../connect-orchestrator.js');
    const { daemon, spawner, command } = await setup({ running: false, state: runningState }, DEFAULT_DAEMON_PORT, 'default');

    await command.parseAsync(['restart'], { from: 'user' });

    expect(daemon.stopDaemon).not.toHaveBeenCalled();
    const options = vi.mocked(spawner.spawnDaemon).mock.calls[0][0];
    expect(options).toMatchObject({
      profile: 'default',
      port: DEFAULT_DAEMON_PORT,
    });
    expect(options).not.toHaveProperty('clientType');
    expect(options).not.toHaveProperty('telemetryMode');
    expect(options).not.toHaveProperty('gatewayKey');
    expect(options).not.toHaveProperty('model');
  });

  it('stops the new daemon and fails when it could not rebind the recorded port', async () => {
    const { daemon, command } = await setup({ running: true, state: runningState }, 54321);

    await expect(command.parseAsync(['restart'], { from: 'user' })).rejects.toThrow('process.exit:1');

    expect(daemon.stopDaemon).toHaveBeenCalledTimes(2);
    expect(errorOutput()).toContain('4001');
    // A plain re-run would hit the not-running branch and drop the identity,
    // so the error names what is lost and the command that restores the port.
    expect(errorOutput()).not.toContain('run: codemie proxy restart');
    expect(errorOutput().replace(/\s+/g, ' ')).toContain('codemie proxy start --port 4001 --profile work');
    expect(errorOutput().replace(/\s+/g, ' ')).toContain('port 4001 and its gateway key');
    expect(loggedOutput()).not.toContain('✓');
  });

  it('names the new daemon\'s pid and port and the restore command when the new daemon on another port could not be stopped', async () => {
    const { ToolExecutionError } = await import('@/utils/errors.js');
    const { daemon, command } = await setup({ running: true, state: runningState }, 54321);
    const { logger } = await import('@/utils/logger.js');
    const warnSpy = vi.spyOn(logger, 'warn');
    vi.mocked(daemon.stopDaemon)
      .mockResolvedValueOnce(true)
      .mockRejectedValueOnce(new ToolExecutionError(
        'proxy-daemon',
        'the process at pid 5151 could not be confirmed as the proxy daemon (no answer), so it was not stopped; ' +
          'if Task Manager shows it as node.exe running CodeMie, end it, else restart Windows; then run the command again'
      ));

    await expect(command.parseAsync(['restart'], { from: 'user' })).rejects.toThrow('process.exit:1');

    // The message wraps; compare it as one line.
    const output = errorOutput().replace(/\s+/g, ' ');
    expect(output).toContain('could not rebind port 4001; it came up on 54321 as pid 5151 and could not be stopped');
    expect(output).toContain('could not be stopped (its cause is in the CodeMie log)');
    expect(output).toContain(
      'If the process at pid 5151 is the CodeMie proxy (on Windows, Task Manager shows it as node.exe running CodeMie), ' +
        'end it, else restart the machine; then free port 4001 and run'
    );
    expect(output).toContain('codemie proxy start --port 4001 --profile work');
    expect(warnSpy).toHaveBeenCalledWith(
      '[restart] The daemon on the unexpected port could not be stopped',
      expect.objectContaining({
        pid: 5151,
        port: 54321,
        cause: expect.stringContaining('the process at pid 5151 could not be confirmed as the proxy daemon (no answer)'),
      })
    );
    warnSpy.mockRestore();
    expect(output.split('Tool proxy-daemon failed')).toHaveLength(2);
    expect(output).not.toContain('run the command again');
    expect(output).not.toContain('Nothing is running now');
    expect(loggedOutput()).not.toContain('✓');
    expect(daemon.writeConnectionRecord).not.toHaveBeenCalled();
  });

  it('names the racing daemon\'s pid and port and the restore command when a daemon started during the restart could not be stopped', async () => {
    const { ToolExecutionError } = await import('@/utils/errors.js');
    const { daemon, spawner, command } = await setup({ running: true, state: runningState });
    const racing = { ...runningState, pid: 6262, port: 4002 };
    // The read under the lock: the daemon being restarted; the re-check after its stop: a daemon a hook started.
    vi.mocked(daemon.checkStatus)
      .mockReset()
      .mockResolvedValueOnce({ running: true, state: runningState })
      .mockResolvedValueOnce({ running: true, state: racing })
      .mockResolvedValue({ running: false, state: null });
    const { logger } = await import('@/utils/logger.js');
    const warnSpy = vi.spyOn(logger, 'warn');
    vi.mocked(daemon.stopDaemon)
      .mockResolvedValueOnce(true)
      .mockRejectedValueOnce(new ToolExecutionError(
        'proxy-daemon',
        'the process at pid 6262 could not be confirmed as the proxy daemon (no answer), so it was not stopped; ' +
          'if Task Manager shows it as node.exe running CodeMie, end it, else restart Windows; then run the command again'
      ));

    await expect(command.parseAsync(['restart'], { from: 'user' })).rejects.toThrow('process.exit:1');

    const calls = warnSpy.mock.calls;
    warnSpy.mockRestore();
    const output = errorOutput().replace(/\s+/g, ' ');
    expect(output).toContain(
      'Proxy was stopped, but a daemon started meanwhile on port 4002 as pid 6262 could not be stopped ' +
        '(its cause is in the CodeMie log)'
    );
    expect(output).toContain('If the process at pid 6262 is the CodeMie proxy');
    expect(output).toContain('then free port 4001 and run: codemie proxy start --port 4001 --profile work');
    expect(calls).toContainEqual([
      '[restart] The daemon started during the restart could not be stopped',
      expect.objectContaining({
        pid: 6262,
        port: 4002,
        cause: expect.stringContaining('the process at pid 6262 could not be confirmed as the proxy daemon (no answer)'),
      }),
    ]);
    expect(output.split('Tool proxy-daemon failed')).toHaveLength(2);
    expect(output).not.toContain('run the command again');
    expect(output).not.toContain('Nothing is running now');
    expect(spawner.spawnDaemon).not.toHaveBeenCalled();
    expect(daemon.writeConnectionRecord).not.toHaveBeenCalled();
  });

  it('names the lost identity and the restore command when the re-spawn fails', async () => {
    const { spawner, command } = await setup({ running: true, state: runningState });
    vi.mocked(spawner.spawnDaemon).mockRejectedValue(new Error('Daemon failed to start within 5 seconds'));

    await expect(command.parseAsync(['restart'], { from: 'user' })).rejects.toThrow('process.exit:1');

    // The message wraps; compare it as one line.
    const output = errorOutput().replace(/\s+/g, ' ');
    expect(output).toContain('Daemon failed to start within 5 seconds');
    expect(output).toContain('codemie proxy start --port 4001 --profile work');
    expect(output).toContain('port 4001 and its gateway key');
    expect(loggedOutput()).not.toContain('✓');
  });

  it.each(['claude-code-otlp', 'vscode-byok'])('spawns with no identity when the state names %s', async (clientType) => {
    const { spawner, command } = await setup({ running: true, state: { ...runningState, clientType } });

    await command.parseAsync(['restart'], { from: 'user' });

    expect(vi.mocked(spawner.spawnDaemon).mock.calls[0][0]).not.toHaveProperty('clientType');
    expect(vi.mocked(spawner.spawnDaemon).mock.calls[0][0]).not.toHaveProperty('telemetryMode');
  });

  it('re-spawns a running daemon of an older CLI whose state has no model with the global profile\'s model', async () => {
    const { ConfigLoader, spawner, command } = await setup({ running: true, state: { ...runningState, model: undefined } as typeof runningState });
    // The global config answers the same on every read: the restart finds the profile there before it reads the model.
    vi.mocked(ConfigLoader.loadGlobalConfigProfile).mockResolvedValue({ name: 'work', model: 'global-model' });

    try {
      await command.parseAsync(['restart'], { from: 'user' });
    } finally {
      vi.mocked(ConfigLoader.loadGlobalConfigProfile).mockResolvedValue({});
    }

    expect(ConfigLoader.loadGlobalConfigProfile).toHaveBeenCalledWith('work');
    expect(vi.mocked(spawner.spawnDaemon).mock.calls[0][0].model).toBe('global-model');
  });

  it('re-spawns a running daemon whose state has no model with the loaded config\'s when the global profile has none', async () => {
    const { ConfigLoader, spawner, command } = await setup({ running: true, state: { ...runningState, model: undefined } as typeof runningState });
    vi.mocked(ConfigLoader.loadGlobalConfigProfile).mockResolvedValueOnce({});
    vi.mocked(ConfigLoader.load).mockResolvedValue({
      name: 'work', provider: 'ai-run-sso', baseUrl: 'https://example.com/api', codeMieProject: 'config-project', model: 'm1',
    } as Awaited<ReturnType<typeof ConfigLoader.load>>);

    await command.parseAsync(['restart'], { from: 'user' });

    expect(vi.mocked(spawner.spawnDaemon).mock.calls[0][0].model).toBe('m1');
  });

  it('keeps the state\'s model over the loaded config\'s when no --profile is given', async () => {
    const { ConfigLoader, spawner, command } = await setup({ running: true, state: runningState });
    vi.mocked(ConfigLoader.load).mockResolvedValue({
      name: 'work', provider: 'ai-run-sso', baseUrl: 'https://example.com/api', codeMieProject: 'config-project', model: 'm1',
    } as Awaited<ReturnType<typeof ConfigLoader.load>>);

    await command.parseAsync(['restart'], { from: 'user' });

    expect(vi.mocked(spawner.spawnDaemon).mock.calls[0][0].model).toBe('m');
  });

  it.each([
    ['disappeared', { running: false, state: null }],
    ['was replaced by another run', { running: true, state: { ...runningState, pid: 9191 } }],
    ['was restarted with another start time', { running: true, state: { ...runningState, startedAt: '2026-01-01T00:00:00.000Z' } }],
  ])('fails, touching nothing, when the daemon %s during the preparation', async (_label, underLock) => {
    const { daemon, spawner, command } = await setup({ running: true, state: runningState });
    vi.mocked(daemon.checkStatus).mockReset().mockResolvedValue(underLock as Awaited<ReturnType<typeof daemon.checkStatus>>);
    const files = await arrangeClientFiles(clientHome, OLDER_RECORD, 'k');
    const before = await Promise.all(Object.values(files).map((path) => readFile(path, 'utf-8')));

    await expect(command.parseAsync(['restart'], { from: 'user' })).rejects.toThrow('process.exit:1');

    expect(errorOutput()).toContain('The proxy changed while restarting; run the command again.');
    expect(daemon.stopDaemon).not.toHaveBeenCalled();
    expect(spawner.spawnDaemon).not.toHaveBeenCalled();
    expect(await Promise.all(Object.values(files).map((path) => readFile(path, 'utf-8')))).toEqual(before);
  });

  it.each([
    ['the record\'s profile and port', ['restart'], 'recorded'],
    ['--profile p2 and the record\'s port', ['restart', '--profile', 'p2'], 'p2'],
  ])('starts a stopped daemon with %s', async (_label, argv, profile) => {
    const { ConfigLoader, daemon, spawner, command } = await setup({ running: false, state: null }, 52311, 'default');
    vi.mocked(daemon.readConnectionRecord).mockResolvedValue({ version: 1, profile: 'recorded', updatedAt: '', port: 52311 });

    await command.parseAsync(argv, { from: 'user' });

    expect(ConfigLoader.load).toHaveBeenCalledWith(process.cwd(), { name: profile });
    expect(vi.mocked(spawner.spawnDaemon).mock.calls[0][0]).toMatchObject({ profile, port: 52311 });
  });

  it('starts a stopped daemon with no record on the active profile\'s name', async () => {
    const { ConfigLoader, daemon, spawner, command } = await setup({ running: false, state: null }, 4001, 'work');
    vi.mocked(daemon.readConnectionRecord).mockResolvedValue(null);
    vi.mocked(ConfigLoader.getActiveProfileName).mockResolvedValueOnce('work');

    await command.parseAsync(['restart'], { from: 'user' });

    expect(ConfigLoader.load).toHaveBeenCalledWith(process.cwd(), { name: 'work' });
    expect(vi.mocked(spawner.spawnDaemon).mock.calls[0][0]).toMatchObject({ profile: 'work', port: 4001 });
  });

  it('starts a stopped daemon with the loaded config\'s values and its model', async () => {
    const { ConfigLoader, daemon, spawner, command } = await setup({ running: false, state: null }, 4001, 'p');
    vi.mocked(daemon.readConnectionRecord).mockResolvedValue(null);
    vi.mocked(ConfigLoader.load).mockResolvedValue({
      name: 'p', provider: 'ai-run-sso', baseUrl: 'https://t', codeMieProject: 'A', model: 'm1',
      ssoConfig: { apiUrl: 'https://s' }, codeMieUrl: 'https://c',
    } as Awaited<ReturnType<typeof ConfigLoader.load>>);

    await command.parseAsync(['restart'], { from: 'user' });

    expect(vi.mocked(spawner.spawnDaemon).mock.calls[0][0]).toEqual({
      targetUrl: 'https://t', provider: 'ai-run-sso', profile: 'p', project: 'A', projectBinding: 'own',
      syncApiUrl: 'https://s', syncCodeMieUrl: 'https://c', port: 4001, writeRecord: true, profileDir: null, model: 'm1',
    });
  });

  it('starts a stopped daemon without a model when the profile\'s model is blank', async () => {
    const { ConfigLoader, daemon, spawner, command } = await setup({ running: false, state: null }, 4001, 'p');
    vi.mocked(daemon.readConnectionRecord).mockResolvedValue(null);
    vi.mocked(ConfigLoader.load).mockResolvedValue({
      name: 'p', provider: 'ai-run-sso', baseUrl: 'https://t', codeMieProject: 'A', model: '  ',
    } as Awaited<ReturnType<typeof ConfigLoader.load>>);

    await command.parseAsync(['restart'], { from: 'user' });

    expect(vi.mocked(spawner.spawnDaemon).mock.calls[0][0]).not.toHaveProperty('model');
  });

  it('starts without a model when --profile names a profile whose model is blank', async () => {
    const { ConfigLoader, spawner, command } = await setup({ running: true, state: runningState });
    vi.mocked(ConfigLoader.load).mockResolvedValue({
      name: 'other', provider: 'ai-run-sso', baseUrl: 'https://example.com/api', codeMieProject: 'config-project', model: '  ',
    } as Awaited<ReturnType<typeof ConfigLoader.load>>);

    await command.parseAsync(['restart', '--profile', 'other'], { from: 'user' });

    expect(vi.mocked(spawner.spawnDaemon).mock.calls[0][0].model).toBeUndefined();
  });

  describe('while Claude Desktop is connected', () => {
    async function connectDesktop(port: number): Promise<void> {
      const { readDesktopGateway } = await import('../connectors/desktop.js');
      vi.mocked(readDesktopGateway).mockResolvedValue({ port });
    }

    it.each([
      ['on the gateway port', 4001],
      ['on its own port, not the gateway port', 4002],
    ])('re-spawns a running daemon with no identity %s and records it', async (_label, port) => {
      const onPort = { ...runningState, clientType: 'claude-code-otlp', port, url: `http://127.0.0.1:${port}` };
      const { daemon, spawner, command } = await setup({ running: true, state: onPort }, port);
      await connectDesktop(4001);
      vi.mocked(daemon.readConnectionRecord).mockResolvedValue(null);

      await command.parseAsync(['restart'], { from: 'user' });

      const [spawned] = vi.mocked(spawner.spawnDaemon).mock.calls[0];
      expect(spawned.port).toBe(port);
      expect(spawned).not.toHaveProperty('clientType');
      expect(spawned).not.toHaveProperty('telemetryMode');
      expect(daemon.writeConnectionRecord).toHaveBeenCalledWith(expect.objectContaining({ port }), 'work', {});
      expect(loggedOutput()).toContain(`✓ Proxy restarted at http://127.0.0.1:${port}`);
    });

    it('stops a replacement that could not rebind the running daemon port', async () => {
      const onOwnPort = { ...runningState, port: 4002, url: 'http://127.0.0.1:4002' };
      const { daemon, command } = await setup({ running: true, state: onOwnPort }, 54321);
      await connectDesktop(4001);

      await expect(command.parseAsync(['restart'], { from: 'user' })).rejects.toThrow('process.exit:1');

      expect(daemon.stopDaemon).toHaveBeenCalledTimes(2);
      expect(errorOutput().replace(/\s+/g, ' ')).toContain('codemie proxy start --port 4002');
      expect(loggedOutput()).not.toContain('✓');
    });

    it.each([
      ['comes up there', 4005],
      ['comes up off that port', 62000],
    ])('starts a stopped daemon with no identity on Desktop\'s gateway port when nothing else names one, and %s', async (_label, upOn) => {
      const { daemon, spawner, command } = await setup({ running: false, state: null }, upOn, 'default');
      await connectDesktop(4005);

      await command.parseAsync(['restart'], { from: 'user' });

      expect(daemon.stopDaemon).not.toHaveBeenCalled();
      const [spawned] = vi.mocked(spawner.spawnDaemon).mock.calls[0];
      expect(spawned).toMatchObject({ port: 4005, writeRecord: true });
      expect(spawned).not.toHaveProperty('clientType');
      expect(spawned).not.toHaveProperty('telemetryMode');
      expect(loggedOutput()).toContain(`✓ Proxy restarted at http://127.0.0.1:${upOn}`);
    });
  });

  describe('restart writes the connection record', () => {
    const validRecord = { version: 1 as const, profile: 'recorded', updatedAt: new Date().toISOString() };

    it('defers the write of a running restart to after the port check', async () => {
      const { spawner, command } = await setup({ running: true, state: runningState });

      await command.parseAsync(['restart'], { from: 'user' });

      expect(vi.mocked(spawner.spawnDaemon).mock.calls[0][0]).toMatchObject({ writeRecord: false });
    });

    it('writes the restarted daemon\'s profile when there is no valid record', async () => {
      const { daemon, command } = await setup({ running: true, state: runningState });
      vi.mocked(daemon.readConnectionRecord).mockResolvedValue(null);

      await command.parseAsync(['restart'], { from: 'user' });

      expect(daemon.writeConnectionRecord).toHaveBeenCalledTimes(1);
      expect(daemon.writeConnectionRecord).toHaveBeenCalledWith(
        expect.objectContaining({ profile: 'work', port: 4001 }),
        'work',
        {}
      );
    });

    it('writes the switched profile when --profile is given, even if a valid record exists', async () => {
      const { daemon, command } = await setup({ running: true, state: runningState });
      vi.mocked(daemon.readConnectionRecord).mockResolvedValue(validRecord);

      await command.parseAsync(['restart', '--profile', 'other'], { from: 'user' });

      expect(daemon.writeConnectionRecord).toHaveBeenCalledWith(
        expect.objectContaining({ profile: 'other' }),
        'other',
        { profileDir: null }
      );
    });

    it('leaves the record alone when there is no --profile and a valid record exists', async () => {
      const { daemon, command } = await setup({ running: true, state: runningState });
      vi.mocked(daemon.readConnectionRecord).mockResolvedValue(validRecord);

      await command.parseAsync(['restart'], { from: 'user' });

      expect(daemon.writeConnectionRecord).not.toHaveBeenCalled();
    });

    it('a restart of a running daemon moves the clients off the shared key and drops the record\'s older identity', async () => {
      const { daemon, command } = await setup({ running: true, state: runningState });
      vi.mocked(daemon.readConnectionRecord).mockResolvedValue(null);
      const files = await arrangeClientFiles(clientHome, OLDER_RECORD, 'k');

      await command.parseAsync(['restart'], { from: 'user' });

      expect(daemon.writeConnectionRecord).toHaveBeenCalledWith(expect.objectContaining({ profile: 'work' }), 'work', {});
      await expectMovedToNamedKeys(files, 'k', consoleLogSpy.mock.calls.map((call: unknown[]) => String(call[0])));
    });

    it('a restart with no daemon running starts one and moves the clients off the shared key', async () => {
      const { daemon, spawner, command } = await setup({ running: false, state: null }, 4001, 'default');
      const files = await arrangeClientFiles(clientHome, OLDER_RECORD, 'codemie-proxy');

      await command.parseAsync(['restart'], { from: 'user' });

      expect(daemon.stopDaemon).not.toHaveBeenCalled();
      expect(vi.mocked(spawner.spawnDaemon).mock.calls[0][0]).toMatchObject({ profile: 'default', port: 4001 });
      await expectMovedToNamedKeys(
        files, 'codemie-proxy', consoleLogSpy.mock.calls.map((call: unknown[]) => String(call[0]))
      );
    });

    it('writes nothing when the new daemon could not rebind the recorded port', async () => {
      const { daemon, command } = await setup({ running: true, state: runningState }, 54321);
      vi.mocked(daemon.readConnectionRecord).mockResolvedValue(null);

      await expect(command.parseAsync(['restart'], { from: 'user' })).rejects.toThrow('process.exit:1');

      expect(daemon.writeConnectionRecord).not.toHaveBeenCalled();
    });

    it.each([
      ['--profile is given', ['restart', '--profile', 'other'], validRecord, true],
      ['there is no valid record', ['restart'], null, true],
      ['a valid record exists and there is no --profile', ['restart'], validRecord, false],
    ])('decides the stopped-restart write when %s', async (_description, argv, record, expected) => {
      const { DEFAULT_DAEMON_PORT } = await import('../connect-orchestrator.js');
      const { daemon, spawner, command } = await setup({ running: false, state: null }, DEFAULT_DAEMON_PORT, 'default');
      vi.mocked(daemon.readConnectionRecord).mockResolvedValue(record);

      await command.parseAsync(argv, { from: 'user' });

      expect(vi.mocked(spawner.spawnDaemon).mock.calls[0][0]).toMatchObject({ writeRecord: expected });
      expect(daemon.writeConnectionRecord).not.toHaveBeenCalled();
    });
  });
});

describe('proxy connect: which Claude client routes were typed', () => {
  const connectTargets = vi.fn(async () => ({ wired: false, targets: new Set<string>() }));

  beforeEach(() => {
    vi.resetModules();
    connectTargets.mockClear();
    vi.doMock('../connect-orchestrator.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../connect-orchestrator.js')>()),
      connectTargets,
    }));
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.doUnmock('../connect-orchestrator.js');
    vi.restoreAllMocks();
  });

  async function connectWith(...args: string[]): Promise<{ explicitRoutes?: unknown; targets: Record<string, boolean> }> {
    const { createProxyCommand } = await import('../index.js');
    await createProxyCommand().parseAsync(['connect', ...args], { from: 'user' });
    expect(connectTargets).toHaveBeenCalledTimes(1);
    return (connectTargets.mock.calls[0] as unknown as [{ explicitRoutes?: unknown; targets: Record<string, boolean> }])[0];
  }

  it('--claude-otlp implies both clients but types neither', async () => {
    const options = await connectWith('--claude-otlp');
    expect(options.targets).toMatchObject({ claudeDesktop: true, vscodeClaudeCode: true });
    expect(options.explicitRoutes).toEqual({ claudeDesktop: false, vscodeClaudeCode: false });
  });

  it('--include-personal-subscriptions is registered and maps to includePersonalSubscriptions: true', async () => {
    const { createProxyCommand } = await import('../index.js');
    const connect = createProxyCommand().commands.find((command) => command.name() === 'connect');
    expect(connect?.options.some((option) => option.long === '--include-personal-subscriptions')).toBe(true);

    const withFlag = await connectWith('--claude-otlp', '--include-personal-subscriptions') as { includePersonalSubscriptions?: boolean };
    expect(withFlag.includePersonalSubscriptions).toBe(true);
  });

  it('includePersonalSubscriptions is false without the flag', async () => {
    const withoutFlag = await connectWith('--claude-otlp') as { includePersonalSubscriptions?: boolean };
    expect(withoutFlag.includePersonalSubscriptions).toBe(false);
  });

  it('a typed --claude-desktop or --vscode-claude-code is explicit, with or without --claude-otlp', async () => {
    expect((await connectWith('--claude-desktop')).explicitRoutes).toEqual({ claudeDesktop: true, vscodeClaudeCode: false });
    connectTargets.mockClear();
    expect((await connectWith('--claude-otlp', '--vscode-claude-code')).explicitRoutes)
      .toEqual({ claudeDesktop: false, vscodeClaudeCode: true });
  });
});

describe('proxy connect: --from and --import', () => {
  const connectTargets = vi.fn(async () => undefined);

  beforeEach(() => {
    vi.resetModules();
    connectTargets.mockClear();
    vi.doMock('../connect-orchestrator.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../connect-orchestrator.js')>()),
      connectTargets,
    }));
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.doUnmock('../connect-orchestrator.js');
    vi.restoreAllMocks();
  });

  async function connectWith(...args: string[]): Promise<{ from?: string; import?: unknown; yes?: boolean }> {
    const { createProxyCommand } = await import('../index.js');
    await createProxyCommand().parseAsync(['connect', ...args], { from: 'user' });
    expect(connectTargets).toHaveBeenCalledTimes(1);
    return (connectTargets.mock.calls[0] as unknown as [{ from?: string; import?: unknown; yes?: boolean }])[0];
  }

  it('parses --from and a category list on --claude-desktop', async () => {
    const options = await connectWith('--claude-desktop', '--from', 'Work', '--import', 'mcp,plugins');
    expect(options.from).toBe('Work');
    expect(options.import).toEqual(['mcp', 'plugins']);
  });

  it('parses --import all and none', async () => {
    expect((await connectWith('--claude-desktop', '--import', 'all')).import).toBe('all');
    connectTargets.mockClear();
    expect((await connectWith('--claude-desktop', '--import', 'none')).import).toBe('none');
  });

  it('passes the same options through the implicit --claude-otlp route', async () => {
    const options = await connectWith('--claude-otlp', '--from', 'Work', '--import', 'settings');
    expect(options.from).toBe('Work');
    expect(options.import).toEqual(['settings']);
  });

  it('leaves both undefined when omitted, and --yes does not imply an import', async () => {
    const options = await connectWith('--claude-desktop', '--yes');
    expect(options.from).toBeUndefined();
    expect(options.import).toBeUndefined();
    expect(options.yes).toBe(true);
  });

  it('rejects an unknown --import category with a ConfigurationError and connects nothing', async () => {
    const { createProxyCommand } = await import('../index.js');
    const { ConfigurationError } = await import('@/utils/errors.js');
    await expect(
      createProxyCommand().parseAsync(['connect', '--claude-desktop', '--import', 'bogus'], { from: 'user' })
    ).rejects.toThrow(ConfigurationError);
    expect(connectTargets).not.toHaveBeenCalled();
  });

  it('registers both options with help text', async () => {
    const { createProxyCommand } = await import('../index.js');
    const connect = createProxyCommand().commands.find((command) => command.name() === 'connect');
    const from = connect?.options.find((option) => option.long === '--from');
    const importOption = connect?.options.find((option) => option.long === '--import');
    expect(from?.description).toContain('Claude Desktop');
    expect(importOption?.description).toContain('mcp');
    expect(importOption?.description).toContain('plugins');
    expect(importOption?.description).toContain('settings');
  });
});

describe('proxy connect help of the routing flags', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  async function description(long: string): Promise<string> {
    const { createProxyCommand } = await import('../index.js');
    const connect = createProxyCommand().commands.find((command) => command.name() === 'connect');
    return connect?.options.find((option) => option.long === long)?.description ?? '';
  }

  it('--claude-desktop says it routes the model requests through the proxy', async () => {
    const text = await description('--claude-desktop');
    expect(text).toContain('through the proxy');
    expect(text).toContain('model');
    expect(text).toContain('MCP');
  });

  it('--vscode-claude-code says it routes the extension through the proxy', async () => {
    expect(await description('--vscode-claude-code')).toContain('through the proxy');
  });

  it('--yes says it also replaces the local folder with the project', async () => {
    expect(await description('--yes')).toContain('replaces the local folder with the project without asking');
  });
});

