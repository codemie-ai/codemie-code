/**
 * connect-orchestrator unit tests
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import stripAnsi from 'strip-ansi';
import { chmod, lstat, mkdtemp, mkdir, readFile, symlink, unlink, utimes, writeFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { NPM_WIN32_SHIMS } from '../../../../../tests/helpers/npm-shims.js';
import {
  daemonMatchesRequest,
  type ConnectOptions,
  type RequestedDaemonConfig,
} from '../connect-orchestrator.js';
import { toSSOAuth } from '../../../../providers/plugins/sso/auth/selection.js';
import type { SSOAuth } from '../../../../providers/plugins/sso/auth/types.js';

/** A resolved cookie login for the test profile host. */
function storedCookieAuth(): SSOAuth {
  return toSSOAuth({ type: 'cookie', record: { cookies: { session: 't' }, apiUrl: 'https://x.example.com/api' } }, 'https://x.example.com');
}

vi.mock('../../../../utils/config.js', () => {
  const load = vi.fn();
  return {
  ConfigLoader: {
    load,
    listProfiles: vi.fn(),
    getActiveProfileName: vi.fn(),
    // No config holds a profile unless a test says otherwise: the profile a connect loads is recorded with no folder.
    loadLocalConfigProfile: vi.fn(async () => ({})),
    loadGlobalConfigProfile: vi.fn(async () => ({})),
    resolveProfileIdentity: vi.fn(),
    // The profile's global analytics project: unless a test says otherwise, the project of the config `load` answers
    // for that name (read from the mock's implementation, so no `load` call is recorded for it).
    analyticsProjectOf: vi.fn(async (name?: string) => {
      const config = await load.getMockImplementation()?.(process.cwd(), name ? { name } : undefined);
      return (config as { codeMieProject?: string } | undefined)?.codeMieProject;
    }),
  },
  };
});
vi.mock('../../../../providers/index.js', () => ({
  ProviderRegistry: { getProvider: vi.fn() },
}));
// The account's projects the project access check fetches (the network boundary): an answer with no project lists.
vi.mock('../../../../providers/core/codemie-auth-helpers.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../providers/core/codemie-auth-helpers.js')>()),
  fetchCodeMieUserInfo: vi.fn(async () => ({})),
}));
vi.mock('../daemon-manager.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../daemon-manager.js')>();
  return {
    isDaemonAlive: actual.isDaemonAlive,
    isOlderDaemon: actual.isOlderDaemon,
    lacksConsentProtocol: actual.lacksConsentProtocol,
    checkStatus: vi.fn(),
    readState: vi.fn(),
    writeState: vi.fn(),
    stopDaemon: vi.fn(),
    readConnectionRecord: vi.fn(),
    writeConnectionRecord: vi.fn(),
    clearLegacyClientIdentity: vi.fn(),
    hasLegacyClientIdentity: vi.fn(),
    seedConnectionRecord: vi.fn(),
    spawnDaemon: vi.fn(),
  };
});
// The CLI's own version is read from its package.json: every test pins it.
vi.mock('@/utils/cli-updater.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/cli-updater.js')>()),
  getCurrentCliVersion: vi.fn(async () => '0.17.0'),
}));
vi.mock('@/utils/processes.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/processes.js')>()),
  spawnDetached: vi.fn(),
  resolveRepositoryName: vi.fn(async () => 'owner/repo'),
  // The start comparison runs `ps`; the test that exercises it switches this to the real one with `ps` mocked
  isOwnerAlive: vi.fn(async () => true),
  // The PATH lookup of the first `codemie` finds none unless a test points it at an install of its own.
  getCommandPath: vi.fn(async () => null),
}));
vi.mock('../health-check.js', () => ({
  checkProxyHealth: vi.fn(),
  // No proxy answers: a daemon that fails its start check reads gone
  fetchProxyHealth: vi.fn(async () => { throw new TypeError('fetch failed'); }),
}));
vi.mock('../connectors/desktop-connect.js', () => ({
  connectDesktop: vi.fn(),
}));
vi.mock('../connectors/desktop.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../connectors/desktop.js')>()),
  getDesktopBaseDir: vi.fn().mockReturnValue('/mock/desktop/base'),
  getDesktopConfigPath: vi.fn(async () => '/mock/desktop/base/configLibrary/applied.json'),
  getCodeMieDesktopConfigPath: vi.fn(async () => '/mock/desktop/base/configLibrary/codemie.json'),
  mapCanonicalToDesktop: vi.fn().mockReturnValue([]),
  describeManagedSettingsOverride: vi.fn().mockReturnValue(null),
  readDesktopGateway: vi.fn().mockResolvedValue(null),
}));
vi.mock('../connectors/vscode.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../connectors/vscode.js')>()),
  writeVsCodeLanguageModelsConfig: vi.fn(),
}));
vi.mock('../connectors/omp.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../connectors/omp.js')>()),
  writeOmpExtension: vi.fn(),
}));
vi.mock('../connectors/vscode-claude-code.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../connectors/vscode-claude-code.js')>()),
  writeVsCodeClaudeCodeConfig: vi.fn(),
  getVsCodeClaudeCodeSettingsPath: vi.fn(() => '/mock/vscode/User/settings.json'),
}));
vi.mock('../connectors/claude-code-otlp.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../connectors/claude-code-otlp.js')>()),
  writeClaudeCodeOtlpConfig: vi.fn().mockResolvedValue({
    written: true,
    path: '/mock/claude/settings.json',
    backupPath: null,
    hookEvents: 8,
    envVars: 9,
    allowlist: ['/repo/project'],
  }),
}));
// What each Claude client is configured with today is decided by the detector; a test names the decision it needs.
vi.mock('../claude-client-config-state.js', () => ({
  decideVsCodeRoute: vi.fn(async () => 'route'),
  decideDesktopRoute: vi.fn(async () => 'route'),
  unreadableDesktopConfigPath: vi.fn(async () => null),
}));
vi.mock('../connectors/copilot-chat-otlp.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../connectors/copilot-chat-otlp.js')>()),
  writeCopilotChatOtlpConfig: vi.fn().mockResolvedValue({
    settingsPath: '/mock/vscode/settings.json', hookFilePath: '/mock/vscode/hooks.json', hookEvents: 8, allowlist: [],
  }),
}));
vi.mock('../connectors/copilot-cli-otlp.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../connectors/copilot-cli-otlp.js')>()),
  writeCopilotCliOtlpConfig: vi.fn().mockResolvedValue({ hookFilePath: '/mock/copilot/hooks.json', hookEvents: 8, allowlist: [] }),
}));
// The Claude Desktop application is looked up under the test's own home only.
vi.mock('@/telemetry/clients/claude-desktop/claude-desktop.paths.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/telemetry/clients/claude-desktop/claude-desktop.paths.js')>()),
  getClaudeDesktopAppCandidates: vi.fn(() => [join(clientHome, 'Applications', 'Claude.app')]),
}));
vi.mock('../connectors/claude-code-otlp-endpoint.js', () => ({
  readConfiguredOtlpPort: vi.fn().mockResolvedValue(null),
  refreshClaudeCodeOtlpEndpoint: vi.fn().mockResolvedValue(false),
}));
vi.mock('../connectors/managed-mcp-remote.js', () => ({
  fetchManagedMcpServers: vi.fn().mockResolvedValue([]),
}));
vi.mock('../../../../providers/integration/setup-ui.js', () => ({
  displaySetupInstructions: vi.fn(),
}));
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
vi.mock('@/agents/plugins/claude-code-otlp/claude-code-otlp.allowlist.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/agents/plugins/claude-code-otlp/claude-code-otlp.allowlist.js')>()),
  getClaudeSettingsPath: vi.fn(),
  readAllowlistState: vi.fn().mockResolvedValue({ kind: 'absent' }),
}));
vi.mock('@/utils/project-root.js', () => ({
  resolveProjectRoot: vi.fn().mockReturnValue('/mock/project'),
}));
vi.mock('../prompts/analytics-confirmation.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../prompts/analytics-confirmation.js')>()),
  promptAnalyticsConfirmation: vi.fn().mockResolvedValue('enable'),
  promptScopeDropConfirmation: vi.fn().mockResolvedValue('confirm'),
}));
// The work consent a connect records has its own tests (connect-consent.test.ts); here only the calls are observed.
vi.mock('../connect-consent.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../connect-consent.js')>()),
  recordConnectConsent: vi.fn(async () => ({ label: 'Personal subscription analytics', ok: true })),
}));
// Each analytics connector's tracking scope, as its readScope reads it; every test starts in user scope.
const scopeReads = vi.hoisted(() => ({
  values: {} as Record<string, Array<{ scope: 'user' | 'project'; paths: string[] } | { invalid: string }>>,
}));
vi.mock('../analytics-connectors.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../analytics-connectors.js')>();
  return {
    ...actual,
    // The analytics-project report needs a connected connector; nothing else in connect reads this
    hasActiveAnalyticsConnector: vi.fn(async () => true),
    ANALYTICS_CONNECTORS: actual.ANALYTICS_CONNECTORS.map((entry) => ({
      ...entry,
      readScope: vi.fn(async () => {
        const queue = scopeReads.values[entry.id];
        if (!queue || queue.length === 0) return { scope: 'user' as const, paths: [] };
        return queue.length > 1 ? queue.shift()! : queue[0];
      }),
    })),
  };
});
vi.mock('@/utils/interactive.js', () => ({
  isNonInteractiveEnvironment: vi.fn().mockReturnValue(false),
  canPromptForProject: vi.fn().mockReturnValue(true),
}));
// The Claude adapter's provider settings check has its own tests; here its gate finds no conflict and never reads real settings.
vi.mock('@/agents/plugins/claude/cloud-provider-conflict/gate.js', () => ({
  detectAndAsk: vi.fn(async () => ({ kind: 'proceed', token: { plan: null, deps: {} } })),
  applyConsented: vi.fn(async () => ({ backupDir: null, files: [], changed: [] })),
}));

// A test that connects Claude Desktop leaves the shared mock as it found it: not connected.
afterEach(async () => {
  const { readDesktopGateway } = await import('../connectors/desktop.js');
  vi.mocked(readDesktopGateway).mockResolvedValue(null);
});

/**
 * Every logger instance this file's module graphs wrote with: each vi.resetModules gives a graph its own, and code
 * of an earlier graph still writes with that graph's instance. Each is closed before a temporary CODEMIE_HOME is
 * removed — Windows does not remove a directory that holds an open log file.
 */
const loggers = new Set<(typeof import('../../../../utils/logger.js'))['logger']>();
/** Records the current graph's logger: a nested afterEach calls it before its vi.resetModules, which runs before closeLoggers. */
async function trackLogger(): Promise<void> {
  loggers.add((await import('../../../../utils/logger.js')).logger);
}
async function closeLoggers(): Promise<void> {
  await trackLogger();
  await Promise.all([...loggers].map((instance) => instance.close()));
}

// Every client config a connect reads lives under a home of the test's own.
let clientHome: string;
beforeEach(async () => {
  clientHome = await mkdtemp(join(tmpdir(), 'connect-client-home-'));
  for (const name of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME']) {
    vi.stubEnv(name, clientHome);
  }
  // The stored background destination a connect saves stays in the test's own home.
  vi.stubEnv('CODEMIE_HOME', clientHome);
  vi.stubEnv('CODEX_HOME', join(clientHome, '.codex'));
  vi.stubEnv('PI_CODING_AGENT_DIR', join(clientHome, '.omp', 'agent'));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await closeLoggers();
  await rm(clientHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

// ── shared test helpers ──────────────────────────────────────────────────────

async function setupHappyMocks(configOverrides: Record<string, unknown> = {}): Promise<void> {
  const { ConfigLoader } = await import('../../../../utils/config.js');
  const { ProviderRegistry } = await import('../../../../providers/index.js');
  vi.mocked(ConfigLoader.load).mockResolvedValue({
    name: 'p',
    provider: 'ai-run-sso',
    baseUrl: 'https://x.example.com/api',
    codeMieUrl: 'https://x.example.com',
    codeMieProject: 'proj',
    ...configOverrides,
  } as Awaited<ReturnType<typeof ConfigLoader.load>>);
  vi.mocked(ProviderRegistry.getProvider).mockReturnValue({
    name: 'ai-run-sso',
    authType: 'sso',
  } as ReturnType<typeof ProviderRegistry.getProvider>);
  // One SSO-backed profile: a connect without --profile and nothing stored uses it without asking.
  vi.mocked(ConfigLoader.listProfiles).mockResolvedValue(
    [{ name: 'p', profile: { provider: 'ai-run-sso' } }] as unknown as Awaited<ReturnType<typeof ConfigLoader.listProfiles>>
  );
  // A login with its environment and verified owner: the destination a connect saves is built from it.
  storedCookies.mockResolvedValue(HAPPY_LOGIN);
}

const HAPPY_LOGIN = { cookies: { session: 'c' }, apiUrl: 'https://x.example.com/code-assistant-api', email: 'u@example.com' };

/** A daemon state written by this CLI's version (`0.17.0`, see the cli-updater mock). */
function daemonState(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    pid: process.pid,
    port: 4001,
    url: 'http://127.0.0.1:4001',
    profile: 'p',
    gatewayKey: 'gk',
    version: '0.17.0',
    consentProtocol: 1,
    startedAt: new Date().toISOString(),
    ...extra,
  };
}

// A running daemon whose fields match the happy-path config of a connect.
function matchingDesktopState(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return daemonState({
    provider: 'ai-run-sso',
    targetUrl: 'https://x.example.com/api',
    project: 'proj',
    syncCodeMieUrl: 'https://x.example.com',
    ...extra,
  });
}

/** Another process holding the daemon lock: this process's pid with another start time, read as alive. */
const OTHER_LOCK_HOLDER = JSON.stringify({ pid: process.pid, startedAt: 1 });

/**
 * Runs `fn` with a CODEMIE_HOME of its own, so a test that holds the daemon lock itself never meets the lock of
 * another test file of the run.
 */
async function withOwnLockHome<T>(fn: (lockPath: string) => Promise<T>): Promise<T> {
  const home = await mkdtemp(join(tmpdir(), 'daemon-lock-'));
  const previous = process.env.CODEMIE_HOME;
  process.env.CODEMIE_HOME = home;
  try {
    return await fn(join(home, 'proxy-daemon.lock'));
  } finally {
    process.env.CODEMIE_HOME = previous;
    await closeLoggers();
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

/** A clock a second ahead at every read: a lock wait reaches its budget in a few polls instead of seconds. */
function advancingClock(): { mockRestore: () => void } {
  const realNow = Date.now.bind(Date);
  let reads = 0;
  return vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 1000 * reads++);
}

function spyConsole(): {
  restore: () => void;
  log: () => ReturnType<typeof vi.spyOn>;
} {
  const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation((code?: string | number | null | undefined) => {
    throw new Error(`process.exit:${code}`);
  });
  return {
    restore: () => {
      logSpy.mockRestore();
      errSpy.mockRestore();
      exitSpy.mockRestore();
    },
    log: () => logSpy,
  };
}

describe('daemonMatchesRequest — model comparison', () => {
  function baseRequest(extra: Partial<RequestedDaemonConfig> = {}): RequestedDaemonConfig {
    return {
      profile: 'p',
      port: 4001,
      project: 'proj',
      provider: 'ai-run-sso',
      targetUrl: 'https://x.example.com/api',
      ...extra,
    };
  }

  function codexState(extra: Record<string, unknown> = {}): Parameters<typeof daemonMatchesRequest>[0] {
    return daemonState({
      provider: 'ai-run-sso',
      targetUrl: 'https://x.example.com/api',
      project: 'proj',
      clientType: 'codex-desktop',
      ...extra,
    }) as Parameters<typeof daemonMatchesRequest>[0];
  }

  it('matches when the requested model equals the recorded model', () => {
    expect(
      daemonMatchesRequest(codexState({ model: 'gpt-5-codex' }), baseRequest({ model: 'gpt-5-codex' }))
    ).toBe(true);
  });

  it('fails to match when the profile model changed against the running daemon', () => {
    expect(
      daemonMatchesRequest(codexState({ model: 'gpt-5-codex' }), baseRequest({ model: 'gpt-5' }))
    ).toBe(false);
  });

  it('compares the trimmed form on both sides', () => {
    expect(
      daemonMatchesRequest(codexState({ model: 'gpt-5-codex' }), baseRequest({ model: '  gpt-5-codex  ' }))
    ).toBe(true);
  });

  it('reuses the daemon when no model is requested (backward compatible)', () => {
    expect(
      daemonMatchesRequest(codexState({ model: 'gpt-5-codex' }), baseRequest({ model: undefined }))
    ).toBe(true);
  });

  it('fails to match a state without a model against a requested model', () => {
    expect(daemonMatchesRequest(codexState(), baseRequest({ model: 'm1' }))).toBe(false);
  });

  it('compares no client type: a state of another client type matches', () => {
    expect(daemonMatchesRequest(codexState({ clientType: 'claude-desktop', telemetryMode: 'claude-desktop' }), baseRequest())).toBe(true);
  });
});

describe('connectTargets — no-write paths and daemon lifecycle', () => {
  let console_: ReturnType<typeof spyConsole>;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    process.exitCode = 0;
    console_ = spyConsole();
  });

  afterEach(() => {
    console_.restore();
    process.exitCode = 0;
  });

  it('bare connect: prints the target list, writes nothing, exits non-zero', async () => {
    const { ConfigLoader } = await import('../../../../utils/config.js');
    const { checkStatus } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    const { connectTargets } = await import('../connect-orchestrator.js');

    await connectTargets({ targets: {} });

    expect(ConfigLoader.load).not.toHaveBeenCalled();
    expect(checkStatus).not.toHaveBeenCalled();
    expect(spawnDaemon).not.toHaveBeenCalled();
    expect(console_.log()).toHaveBeenCalledWith(expect.stringContaining('--claude-desktop'));
    expect(console_.log()).toHaveBeenCalledWith(expect.stringContaining('--vscode-claude-code'));
    expect(console_.log()).toHaveBeenCalledWith(expect.stringContaining('--claude-otlp'));
    expect(console_.log()).toHaveBeenCalledWith(expect.stringContaining('--copilot-otlp'));
    expect(console_.log()).toHaveBeenCalledWith(
      expect.stringContaining('Analytics for every Claude client: Claude Code, VS Code, Desktop'),
    );
    const lines = String(console_.log().mock.calls[0][0]).split('\n');
    expect(lines).toContain('  --claude-otlp         Analytics for every Claude client: Claude Code, VS Code, Desktop');
    expect(lines).toContain('  --copilot-otlp        Analytics for every Copilot client: Copilot Chat, Copilot CLI');
    expect(lines).toContain('  codemie proxy connect --claude-otlp');
    expect(lines).toContain('  codemie proxy connect --copilot-otlp');
    expect(process.exitCode).toBe(1);
  });

  it('connect --scope project prints the session-analytics notice once; user scope prints none', async () => {
    await setupHappyMocks();
    const { promptAnalyticsConfirmation } = await import('../prompts/analytics-confirmation.js');
    vi.mocked(promptAnalyticsConfirmation).mockResolvedValueOnce('cancel').mockResolvedValueOnce('cancel');
    const { connectTargets } = await import('../connect-orchestrator.js');
    const copy = 'CodeMie-inference agent sessions are always reported to the project that pays; this setting applies to other sessions.';
    // One stderr line, never stdout (Behaviour 8, CR-019).
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const notices = (): unknown[] => stderr.mock.calls.filter((c: unknown[]) => String(c[0]).includes(copy));
    try {
      await connectTargets({ targets: { claudeCodeOtlp: true }, scope: 'project' });
      expect(notices()).toHaveLength(1);
      expect(console_.log().mock.calls.filter((c: unknown[]) => String(c[0]).includes(copy))).toHaveLength(0);

      stderr.mockClear();
      await connectTargets({ targets: { claudeCodeOtlp: true }, scope: 'user' });
      expect(notices()).toHaveLength(0);
    } finally {
      stderr.mockRestore();
    }
  });

  it('does not start the proxy when Claude Code analytics confirmation is declined', async () => {
    await setupHappyMocks();
    const { checkStatus } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    const { promptAnalyticsConfirmation } = await import('../prompts/analytics-confirmation.js');
    const { resolveRepositoryName } = await import('@/utils/processes.js');
    vi.mocked(promptAnalyticsConfirmation).mockResolvedValueOnce('cancel');
    const { connectTargets } = await import('../connect-orchestrator.js');

    await connectTargets({ targets: { claudeCodeOtlp: true }, scope: 'project' });

    expect(resolveRepositoryName).toHaveBeenCalledWith('/mock/project');
    expect(promptAnalyticsConfirmation).toHaveBeenCalledWith(
      expect.objectContaining({ repositoryName: 'owner/repo' })
    );
    const promptArgs = vi.mocked(promptAnalyticsConfirmation).mock.calls[0][0];
    expect(promptArgs).not.toHaveProperty('name');
    expect(promptArgs).not.toHaveProperty('url');
    expect(checkStatus).not.toHaveBeenCalled();
    expect(spawnDaemon).not.toHaveBeenCalled();
  });

  it('shows the prompt without a project name when scope is omitted and a declined default writes nothing', async () => {
    await setupHappyMocks();
    const { checkStatus, stopDaemon } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    const { writeClaudeCodeOtlpConfig } = await import('../connectors/claude-code-otlp.js');
    const { promptAnalyticsConfirmation } = await import('../prompts/analytics-confirmation.js');
    const { resolveRepositoryName } = await import('@/utils/processes.js');
    vi.mocked(promptAnalyticsConfirmation).mockResolvedValueOnce('cancel');
    const { connectTargets } = await import('../connect-orchestrator.js');

    await connectTargets({ targets: { claudeCodeOtlp: true } });

    expect(promptAnalyticsConfirmation).toHaveBeenCalledTimes(1);
    expect(vi.mocked(promptAnalyticsConfirmation).mock.calls[0][0].repositoryName).toBeUndefined();
    expect(resolveRepositoryName).not.toHaveBeenCalled();
    expect(checkStatus).not.toHaveBeenCalled();
    expect(spawnDaemon).not.toHaveBeenCalled();
    expect(stopDaemon).not.toHaveBeenCalled();
    expect(writeClaudeCodeOtlpConfig).not.toHaveBeenCalled();
    expect(console_.log()).toHaveBeenCalledWith(expect.stringContaining('Claude Code analytics was not enabled.'));
  });

  it('leaves an already running daemon running when the confirmation is declined', async () => {
    await setupHappyMocks();
    const { checkStatus, stopDaemon } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    const { writeClaudeCodeOtlpConfig } = await import('../connectors/claude-code-otlp.js');
    const { promptAnalyticsConfirmation } = await import('../prompts/analytics-confirmation.js');
    vi.mocked(checkStatus).mockResolvedValue({
      running: true,
      state: daemonState({ clientType: 'claude-code-otlp' }) as Awaited<ReturnType<typeof checkStatus>>['state'],
    });
    vi.mocked(promptAnalyticsConfirmation).mockResolvedValueOnce('cancel');
    const { connectTargets } = await import('../connect-orchestrator.js');

    await connectTargets({ targets: { claudeCodeOtlp: true }, scope: 'user' });

    expect(stopDaemon).not.toHaveBeenCalled();
    expect(spawnDaemon).not.toHaveBeenCalled();
    expect(writeClaudeCodeOtlpConfig).not.toHaveBeenCalled();
  });

  it('--yes without a scope skips the prompt and writes the Global scope', async () => {
    await setupHappyMocks();
    const { checkStatus } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    const { writeClaudeCodeOtlpConfig } = await import('../connectors/claude-code-otlp.js');
    const { promptAnalyticsConfirmation } = await import('../prompts/analytics-confirmation.js');
    vi.mocked(checkStatus).mockResolvedValue({ running: false, state: null });
    vi.mocked(spawnDaemon).mockResolvedValue(
      daemonState({ clientType: 'claude-code-otlp' }) as Awaited<ReturnType<typeof spawnDaemon>>
    );
    const { connectTargets } = await import('../connect-orchestrator.js');

    await connectTargets({ targets: { claudeCodeOtlp: true }, yes: true });

    expect(promptAnalyticsConfirmation).not.toHaveBeenCalled();
    expect(spawnDaemon).toHaveBeenCalled();
    expect(writeClaudeCodeOtlpConfig).toHaveBeenCalledWith(expect.objectContaining({ scope: 'user' }));
    const printed = console_.log().mock.calls.map(([message]) => stripAnsi(String(message)));
    expect(printed).toContain('CodeMie URL: https://x.example.com');
    expect(printed.some((message) => message.startsWith('Repository:'))).toBe(false);
  });

  it('--scope project --yes skips the prompt and writes the Project scope', async () => {
    await setupHappyMocks();
    const { checkStatus } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    const { writeClaudeCodeOtlpConfig } = await import('../connectors/claude-code-otlp.js');
    const { promptAnalyticsConfirmation } = await import('../prompts/analytics-confirmation.js');
    vi.mocked(checkStatus).mockResolvedValue({ running: false, state: null });
    vi.mocked(spawnDaemon).mockResolvedValue(
      daemonState({ clientType: 'claude-code-otlp' }) as Awaited<ReturnType<typeof spawnDaemon>>
    );
    const { connectTargets } = await import('../connect-orchestrator.js');

    await connectTargets({ targets: { claudeCodeOtlp: true }, scope: 'project', yes: true });

    expect(promptAnalyticsConfirmation).not.toHaveBeenCalled();
    expect(writeClaudeCodeOtlpConfig).toHaveBeenCalledWith(expect.objectContaining({ scope: 'project' }));
    const printed = console_.log().mock.calls.map(([message]) => stripAnsi(String(message)));
    expect(printed).toContain('CodeMie URL: https://x.example.com');
    expect(printed).toContain('Repository: owner/repo');
  });

  for (const scope of [undefined, 'project'] as const) {
    it(`errors before anything starts or is written when non-interactive without --yes (scope: ${scope ?? 'omitted'})`, async () => {
      await setupHappyMocks();
      const { ConfigLoader } = await import('../../../../utils/config.js');
      const { checkStatus } = await import('../daemon-manager.js');
      const { spawnDaemon } = await import('../daemon-manager.js');
      const { writeClaudeCodeOtlpConfig } = await import('../connectors/claude-code-otlp.js');
      const { promptAnalyticsConfirmation } = await import('../prompts/analytics-confirmation.js');
      const { isNonInteractiveEnvironment } = await import('@/utils/interactive.js');
      vi.mocked(isNonInteractiveEnvironment).mockReturnValueOnce(true);
      const { connectTargets } = await import('../connect-orchestrator.js');

      await expect(
        connectTargets({ targets: { claudeCodeOtlp: true }, scope })
      ).rejects.toThrow('process.exit:1');

      expect(console.error).toHaveBeenCalledWith(expect.stringContaining('--yes'));
      expect(ConfigLoader.load).not.toHaveBeenCalled();
      expect(storedCookies).not.toHaveBeenCalled();
      expect(promptAnalyticsConfirmation).not.toHaveBeenCalled();
      expect(checkStatus).not.toHaveBeenCalled();
      expect(spawnDaemon).not.toHaveBeenCalled();
      expect(writeClaudeCodeOtlpConfig).not.toHaveBeenCalled();
    });
  }

  it('--yes still stops on an invalid allowlist, naming --overwrite, unless --overwrite is passed', async () => {
    await setupHappyMocks();
    const { checkStatus } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    const { writeClaudeCodeOtlpConfig } = await import('../connectors/claude-code-otlp.js');
    const { readAllowlistState } = await import('@/agents/plugins/claude-code-otlp/claude-code-otlp.allowlist.js');
    // Two calls (one per connect attempt); Once-values never leak into later tests.
    vi.mocked(readAllowlistState)
      .mockResolvedValueOnce({ kind: 'invalid' })
      .mockResolvedValueOnce({ kind: 'invalid' });
    vi.mocked(checkStatus).mockResolvedValue({ running: false, state: null });
    vi.mocked(spawnDaemon).mockResolvedValue(
      daemonState({ clientType: 'claude-code-otlp' }) as Awaited<ReturnType<typeof spawnDaemon>>
    );
    const { connectTargets } = await import('../connect-orchestrator.js');

    await expect(
      connectTargets({ targets: { claudeCodeOtlp: true }, yes: true })
    ).rejects.toThrow('process.exit:1');
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('invalid CODEMIE_ANALYTICS_PROJECT_FILTER'));
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('--overwrite'));
    expect(spawnDaemon).not.toHaveBeenCalled();
    expect(writeClaudeCodeOtlpConfig).not.toHaveBeenCalled();

    await connectTargets({ targets: { claudeCodeOtlp: true }, yes: true, overwrite: true });
    expect(writeClaudeCodeOtlpConfig).toHaveBeenCalledWith(expect.objectContaining({ overwrite: true }));
  });

  it('--insiders with only --claude-desktop warns and continues', async () => {
    await setupHappyMocks();
    const { checkStatus } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    vi.mocked(checkStatus).mockResolvedValue({ running: false, state: null });
    vi.mocked(spawnDaemon).mockResolvedValue(
      daemonState({ telemetryMode: 'claude-desktop', syncCodeMieUrl: 'https://x.example.com' }) as Awaited<ReturnType<typeof spawnDaemon>>
    );
    const { connectTargets } = await import('../connect-orchestrator.js');

    await connectTargets({ targets: { claudeDesktop: true }, insiders: true });

    expect(console_.log()).toHaveBeenCalledWith(expect.stringContaining('--insiders has no effect'));
    expect(spawnDaemon).toHaveBeenCalled();
  });

  it.each([4001, 62380])('reuses a healthy matching daemon on port %i (no stop, no spawn)', async (port) => {
    await setupHappyMocks();
    const { checkStatus, stopDaemon } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    const { checkProxyHealth } = await import('../health-check.js');
    vi.mocked(checkStatus).mockResolvedValue({ running: true, state: matchingDesktopState({ port, url: `http://127.0.0.1:${port}` }) as Awaited<ReturnType<typeof checkStatus>>['state'] });
    vi.mocked(checkProxyHealth).mockResolvedValue({ healthy: true, level: 'deep', code: 'ok' });
    const { connectTargets } = await import('../connect-orchestrator.js');

    await connectTargets({ targets: { claudeDesktop: true } });

    expect(stopDaemon).not.toHaveBeenCalled();
    expect(spawnDaemon).not.toHaveBeenCalled();
  });

  it('restarts when the running daemon does not match the request', async () => {
    await setupHappyMocks();
    const { checkStatus, stopDaemon } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    vi.mocked(checkStatus).mockResolvedValue({
      running: true,
      state: daemonState({ profile: 'other', provider: 'ai-run-sso', targetUrl: 'https://x.example.com/api', project: 'proj', telemetryMode: 'claude-desktop' }) as Awaited<ReturnType<typeof checkStatus>>['state'],
    });
    vi.mocked(spawnDaemon).mockResolvedValue(
      daemonState({ telemetryMode: 'claude-desktop', syncCodeMieUrl: 'https://x.example.com' }) as Awaited<ReturnType<typeof spawnDaemon>>
    );
    const { logger } = await import('../../../../utils/logger.js');
    const status = vi.spyOn(logger, 'status').mockImplementation(() => {});
    const { connectTargets } = await import('../connect-orchestrator.js');

    await connectTargets({ targets: { claudeDesktop: true } });

    expect(stopDaemon).toHaveBeenCalled();
    expect(spawnDaemon).toHaveBeenCalled();
    expect(status).toHaveBeenCalledWith('Restarting proxy to match the requested profile, port, project, provider, target URL and model...');
    expect(status).toHaveBeenCalledWith('Starting proxy (profile: p)...');
    expect(console_.log()).not.toHaveBeenCalledWith(expect.stringContaining('proxy'));
    status.mockRestore();
  });

  it('keeps the fallback port when connecting to a hook-respawned OTLP daemon', async () => {
    await setupHappyMocks();
    const { checkStatus, stopDaemon } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    const { checkProxyHealth } = await import('../health-check.js');
    vi.mocked(checkStatus).mockResolvedValue({ running: true, state: daemonState({
      port: 62380,
      url: 'http://127.0.0.1:62380',
      clientType: 'claude-code-otlp',
      provider: 'ai-run-sso',
      targetUrl: 'https://x.example.com/api',
      project: 'proj',
      syncCodeMieUrl: 'https://x.example.com',
    }) as Awaited<ReturnType<typeof checkStatus>>['state'] });
    vi.mocked(checkProxyHealth).mockResolvedValue({ healthy: true, level: 'deep', code: 'ok' });
    const { connectTargets } = await import('../connect-orchestrator.js');
    await connectTargets({ targets: { claudeCodeOtlp: true }, yes: true });
    expect(stopDaemon).not.toHaveBeenCalled();
    expect(spawnDaemon).not.toHaveBeenCalled();
  });

  it('restarts when the profile model changed against an otherwise-matching daemon', async () => {
    await setupHappyMocks({ model: 'gpt-5' });
    const { checkStatus, stopDaemon } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    const { checkProxyHealth } = await import('../health-check.js');
    // A healthy daemon that matches on every field EXCEPT the (now-changed) model.
    vi.mocked(checkStatus).mockResolvedValue({
      running: true,
      state: matchingDesktopState({ model: 'gpt-4' }) as Awaited<ReturnType<typeof checkStatus>>['state'],
    });
    vi.mocked(checkProxyHealth).mockResolvedValue({ healthy: true, level: 'deep', code: 'ok' });
    vi.mocked(spawnDaemon).mockResolvedValue(
      daemonState({ telemetryMode: 'claude-desktop', syncCodeMieUrl: 'https://x.example.com', model: 'gpt-5' }) as Awaited<ReturnType<typeof spawnDaemon>>
    );
    const { connectTargets } = await import('../connect-orchestrator.js');

    await connectTargets({ targets: { claudeDesktop: true } });

    expect(stopDaemon).toHaveBeenCalled();
    expect(spawnDaemon).toHaveBeenCalled();
  });

  it('restartDaemon (the deprecated --force) restarts even a matching running daemon (skips health check)', async () => {
    await setupHappyMocks();
    const { checkStatus, stopDaemon } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    const { checkProxyHealth } = await import('../health-check.js');
    vi.mocked(checkStatus).mockResolvedValue({ running: true, state: matchingDesktopState() as Awaited<ReturnType<typeof checkStatus>>['state'] });
    vi.mocked(spawnDaemon).mockResolvedValue(
      daemonState({ telemetryMode: 'claude-desktop', syncCodeMieUrl: 'https://x.example.com' }) as Awaited<ReturnType<typeof spawnDaemon>>
    );
    const { logger } = await import('../../../../utils/logger.js');
    const status = vi.spyOn(logger, 'status').mockImplementation(() => {});
    const { connectTargets } = await import('../connect-orchestrator.js');

    await connectTargets({ targets: { claudeDesktop: true }, restartDaemon: true });

    expect(stopDaemon).toHaveBeenCalled();
    expect(spawnDaemon).toHaveBeenCalled();
    expect(checkProxyHealth).not.toHaveBeenCalled();
    expect(status).toHaveBeenCalledWith('Restarting the proxy...');
    expect(console_.log()).not.toHaveBeenCalledWith(expect.stringContaining('proxy'));
    status.mockRestore();
  });

  it('verbose cold start reports the spawned proxy url through the logger', async () => {
    await setupHappyMocks();
    const { checkStatus } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    vi.mocked(checkStatus).mockResolvedValue({ running: false, state: null });
    vi.mocked(spawnDaemon).mockResolvedValue(
      daemonState({ url: 'http://127.0.0.1:4777', telemetryMode: 'claude-desktop', syncCodeMieUrl: 'https://x.example.com' }) as Awaited<ReturnType<typeof spawnDaemon>>
    );
    const { logger } = await import('../../../../utils/logger.js');
    const success = vi.spyOn(logger, 'success').mockImplementation(() => {});
    const { connectTargets } = await import('../connect-orchestrator.js');

    await connectTargets({ targets: { claudeDesktop: true }, verbose: true });

    expect(success).toHaveBeenCalledWith('Proxy started at http://127.0.0.1:4777');
    expect(console_.log()).not.toHaveBeenCalledWith(expect.stringContaining('Proxy started'));
    success.mockRestore();
  });

  it('restarts when a matching daemon is unhealthy', async () => {
    await setupHappyMocks();
    const { checkStatus, stopDaemon } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    const { checkProxyHealth } = await import('../health-check.js');
    vi.mocked(checkStatus).mockResolvedValue({ running: true, state: matchingDesktopState() as Awaited<ReturnType<typeof checkStatus>>['state'] });
    vi.mocked(checkProxyHealth).mockResolvedValue({ healthy: false, level: 'deep', code: 'unauthorized', reason: 'expired' });
    vi.mocked(spawnDaemon).mockResolvedValue(
      daemonState({ telemetryMode: 'claude-desktop', syncCodeMieUrl: 'https://x.example.com' }) as Awaited<ReturnType<typeof spawnDaemon>>
    );
    const { logger } = await import('../../../../utils/logger.js');
    const status = vi.spyOn(logger, 'status').mockImplementation(() => {});
    const { connectTargets } = await import('../connect-orchestrator.js');

    await connectTargets({ targets: { claudeDesktop: true } });

    expect(stopDaemon).toHaveBeenCalled();
    expect(spawnDaemon).toHaveBeenCalled();
    expect(status).toHaveBeenCalledWith(
      expect.stringContaining('Existing proxy is unhealthy (expired). Restarting...')
    );
    expect(status).toHaveBeenCalledWith('Starting proxy (profile: p)...');
    expect(console_.log()).not.toHaveBeenCalledWith(expect.stringContaining('proxy'));
    status.mockRestore();
  });

  it('reuses a live daemon whose state holds another client type and the same version', async () => {
    await setupHappyMocks();
    const { checkStatus, stopDaemon } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    const { checkProxyHealth } = await import('../health-check.js');
    vi.mocked(checkStatus).mockResolvedValue({
      running: true,
      state: matchingDesktopState({ clientType: 'codex-desktop', telemetryMode: 'claude-desktop' }) as Awaited<ReturnType<typeof checkStatus>>['state'],
    });
    vi.mocked(checkProxyHealth).mockResolvedValue({ healthy: true, level: 'deep', code: 'ok' });
    const { connectTargets } = await import('../connect-orchestrator.js');

    await connectTargets({ targets: { claudeDesktop: true } });

    expect(stopDaemon).not.toHaveBeenCalled();
    expect(spawnDaemon).not.toHaveBeenCalled();
  });

  it('reuses a daemon that wrote the same model into its state', async () => {
    await setupHappyMocks({ model: 'gpt-5' });
    const { checkStatus, stopDaemon } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    const { checkProxyHealth } = await import('../health-check.js');
    vi.mocked(checkStatus).mockResolvedValue({
      running: true,
      state: matchingDesktopState({ model: 'gpt-5' }) as Awaited<ReturnType<typeof checkStatus>>['state'],
    });
    vi.mocked(checkProxyHealth).mockResolvedValue({ healthy: true, level: 'deep', code: 'ok' });
    const { connectTargets } = await import('../connect-orchestrator.js');

    await connectTargets({ targets: { claudeDesktop: true } });

    expect(stopDaemon).not.toHaveBeenCalled();
    expect(spawnDaemon).not.toHaveBeenCalled();
  });

  it.each([
    ['an older version', { version: '0.16.9' }, '0.17.0', true],
    ['no version', { version: undefined }, '0.17.0', true],
    ['version 0.0.0', { version: '0.0.0' }, '0.17.0', true],
    ['a newer version', { version: '0.18.0' }, '0.17.0', false],
    ['a pre-release of the own version', { version: '0.17.0-rc.1' }, '0.17.0', true],
    ['an older version, beside an own pre-release version', { version: '0.16.0' }, '0.17.0-rc.1', true],
    ['a version that is not a version', { version: 'abc' }, '0.17.0', false],
    ['a version, beside an own version that is not a version', { version: '0.16.0' }, 'abc', false],
    ['a version, beside an unreadable own version', { version: '0.16.0' }, null, false],
  ] as const)('a matching healthy daemon with %s is replaced only when older', async (_label, versionField, ownVersion, replaced) => {
    await setupHappyMocks();
    const { checkStatus, stopDaemon } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    const { checkProxyHealth } = await import('../health-check.js');
    const { getCurrentCliVersion } = await import('@/utils/cli-updater.js');
    vi.mocked(getCurrentCliVersion).mockResolvedValue(ownVersion);
    vi.mocked(checkStatus).mockResolvedValue({
      running: true,
      state: matchingDesktopState(versionField) as Awaited<ReturnType<typeof checkStatus>>['state'],
    });
    vi.mocked(checkProxyHealth).mockResolvedValue({ healthy: true, level: 'deep', code: 'ok' });
    vi.mocked(spawnDaemon).mockResolvedValue(matchingDesktopState() as Awaited<ReturnType<typeof spawnDaemon>>);
    const { logger } = await import('../../../../utils/logger.js');
    const status = vi.spyOn(logger, 'status').mockImplementation(() => {});
    const { connectTargets } = await import('../connect-orchestrator.js');

    try {
      await connectTargets({ targets: { claudeDesktop: true } });
    } finally {
      vi.mocked(getCurrentCliVersion).mockResolvedValue('0.17.0');
    }

    expect(vi.mocked(stopDaemon).mock.calls.length > 0).toBe(replaced);
    expect(vi.mocked(spawnDaemon).mock.calls.length > 0).toBe(replaced);
    if (replaced) {
      expect(status).toHaveBeenCalledWith('Restarting proxy: it was started by an older CodeMie CLI...');
    }
    status.mockRestore();
  });

  it('asks for the port recorded with the clients when no daemon runs', async () => {
    await setupHappyMocks();
    const { checkStatus, readConnectionRecord } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    vi.mocked(readConnectionRecord).mockResolvedValue({ version: 1, profile: 'p', updatedAt: '', port: 52311 });
    vi.mocked(checkStatus).mockResolvedValue({ running: false, state: null });
    vi.mocked(spawnDaemon).mockResolvedValue(matchingDesktopState({ port: 52311, url: 'http://127.0.0.1:52311' }) as Awaited<ReturnType<typeof spawnDaemon>>);
    const { connectTargets } = await import('../connect-orchestrator.js');

    try {
      await connectTargets({ targets: { claudeDesktop: true } });
    } finally {
      vi.mocked(readConnectionRecord).mockReset();
    }

    expect(spawnDaemon).toHaveBeenCalledWith(expect.objectContaining({ port: 52311 }));
  });

  it('writes the targets for the port of a matching daemon on a fallback port and records that port', async () => {
    await setupHappyMocks();
    const { checkStatus, readConnectionRecord, writeConnectionRecord } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    const { checkProxyHealth } = await import('../health-check.js');
    const { connectDesktop: writeDesktopConfig } = await import('../connectors/desktop-connect.js');
    const onFallback = matchingDesktopState({ port: 60122, url: 'http://127.0.0.1:60122' });
    vi.mocked(readConnectionRecord).mockResolvedValue({ version: 1, profile: 'p', updatedAt: '', port: 52311 });
    vi.mocked(checkStatus).mockResolvedValue({ running: true, state: onFallback as Awaited<ReturnType<typeof checkStatus>>['state'] });
    vi.mocked(checkProxyHealth).mockResolvedValue({ healthy: true, level: 'deep', code: 'ok' });
    vi.mocked(writeDesktopConfig).mockResolvedValue({ status: 'applied', profileId: 'p', configPath: '/desktop/config.json', listing: [], report: ['Restart Claude Desktop to apply changes.'], warnings: [] });
    const { connectTargets } = await import('../connect-orchestrator.js');

    try {
      await connectTargets({ targets: { claudeDesktop: true } });
    } finally {
      vi.mocked(readConnectionRecord).mockReset();
    }

    expect(spawnDaemon).not.toHaveBeenCalled();
    expect(vi.mocked(writeDesktopConfig).mock.calls[0][0].state.url).toBe('http://127.0.0.1:60122');
    expect(writeConnectionRecord).toHaveBeenCalledWith(onFallback, 'p', { port: 60122 });
  });

  it('spawns from its own config, never from the state of the older daemon it replaces', async () => {
    await setupHappyMocks({
      name: 'p', codeMieProject: 'A', model: 'm1', baseUrl: 'https://t', provider: 'ai-run-sso',
      ssoConfig: { apiUrl: 'https://s' }, codeMieUrl: 'https://c',
    });
    const { ConfigLoader } = await import('../../../../utils/config.js');
    const { checkStatus, readState, stopDaemon } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    vi.mocked(readState).mockResolvedValue(null);
    vi.mocked(ConfigLoader.resolveProfileIdentity).mockResolvedValue(
      { state: 'own', profileName: 'p', shared: {}, identity: {} } as unknown as Awaited<ReturnType<typeof ConfigLoader.resolveProfileIdentity>>
    );
    const expected = {
      targetUrl: 'https://t', provider: 'ai-run-sso', profile: 'p', model: 'm1', port: 4001, project: 'A',
      // The sync API URL is the destination's environment: the API base of the profile's login (background-destination-consent).
      projectBinding: 'own', syncApiUrl: HAPPY_LOGIN.apiUrl, syncCodeMieUrl: 'https://c', writeRecord: false, recordPort: false,
    };
    const { connectTargets } = await import('../connect-orchestrator.js');

    for (const running of [
      null,
      daemonState({
        version: undefined, project: 'B', projectBinding: 'local', gatewayKey: 'k', model: 'm2', targetUrl: 'https://t2',
        provider: 'x', syncApiUrl: 'https://s2', syncCodeMieUrl: 'https://c2',
      }),
    ]) {
      vi.mocked(spawnDaemon).mockClear();
      vi.mocked(checkStatus).mockResolvedValue(
        running ? { running: true, state: running as Awaited<ReturnType<typeof checkStatus>>['state'] } : { running: false, state: null }
      );
      vi.mocked(spawnDaemon).mockResolvedValue(daemonState() as Awaited<ReturnType<typeof spawnDaemon>>);

      try {
        await connectTargets({ targets: { vscodeClaudeCode: true } });
      } finally {
        if (running) vi.mocked(ConfigLoader.resolveProfileIdentity).mockReset();
      }

      expect(vi.mocked(spawnDaemon).mock.calls[0][0]).toEqual(expected);
    }
    expect(stopDaemon).toHaveBeenCalled();
  });

  describe('the daemon lock', () => {
    it('fails with the lock message and exit 1, stopping and spawning nothing, when the lock stays held past its budget', async () => {
      await setupHappyMocks();
      const { checkStatus, stopDaemon } = await import('../daemon-manager.js');
      const { spawnDaemon } = await import('../daemon-manager.js');
      vi.mocked(checkStatus).mockResolvedValue({ running: true, state: daemonState({ profile: 'other' }) as Awaited<ReturnType<typeof checkStatus>>['state'] });
      const { connectTargets } = await import('../connect-orchestrator.js');

      await withOwnLockHome(async (lockPath) => {
        await writeFile(lockPath, OTHER_LOCK_HOLDER);
        const clock = advancingClock();
        try {
          await expect(connectTargets({ targets: { claudeDesktop: true } })).rejects.toThrow('process.exit:1');
        } finally {
          clock.mockRestore();
        }
      });

      expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Another codemie process is starting or stopping the proxy; try again.'));
      expect(stopDaemon).not.toHaveBeenCalled();
      expect(spawnDaemon).not.toHaveBeenCalled();
    });

    it('a waiter that gets the lock reads the daemon the holder started and spawns none', async () => {
      await setupHappyMocks();
      const { checkStatus, stopDaemon } = await import('../daemon-manager.js');
      const { spawnDaemon } = await import('../daemon-manager.js');
      const { checkProxyHealth } = await import('../health-check.js');
      const { isOwnerAlive } = await import('@/utils/processes.js');
      vi.mocked(checkProxyHealth).mockResolvedValue({ healthy: true, level: 'deep', code: 'ok' });
      const { connectTargets } = await import('../connect-orchestrator.js');

      const lockAtRead: string[] = [];
      await withOwnLockHome(async (lockPath) => {
        await writeFile(lockPath, OTHER_LOCK_HOLDER);
        // The holder is judged alive once, then finishes: its daemon is up and its lock released.
        vi.mocked(isOwnerAlive).mockImplementation(async (holder) => {
          if (holder.startedAt === 1) await unlink(lockPath);
          return true;
        });
        vi.mocked(checkStatus).mockImplementation(async () => {
          lockAtRead.push(await readFile(lockPath, 'utf-8'));
          return { running: true, state: matchingDesktopState() as Awaited<ReturnType<typeof checkStatus>>['state'] };
        });
        try {
          await connectTargets({ targets: { claudeDesktop: true } });
        } finally {
          vi.mocked(isOwnerAlive).mockImplementation(async () => true);
        }
      });

      expect(lockAtRead.map((raw) => JSON.parse(raw).startedAt)).not.toContain(1);
      expect(lockAtRead.length > 0).toBe(true);
      expect(stopDaemon).not.toHaveBeenCalled();
      expect(spawnDaemon).not.toHaveBeenCalled();
    });

    it('takes at once a lock left by a dead process', async () => {
      const { withDaemonLock } = await import('../daemon-lock.js');
      const { isOwnerAlive } = await import('@/utils/processes.js');
      const actual = await vi.importActual<typeof import('@/utils/processes.js')>('@/utils/processes.js');
      vi.mocked(isOwnerAlive).mockImplementation(actual.isOwnerAlive);

      try {
        await withOwnLockHome(async (lockPath) => {
          await writeFile(lockPath, JSON.stringify({ pid: 9999999, startedAt: 1 }));
          await expect(withDaemonLock(1, async () => 'ran')).resolves.toBe('ran');
        });
      } finally {
        vi.mocked(isOwnerAlive).mockImplementation(async () => true);
      }
    });

    it('waits out an empty lock file younger than 5 s, then takes it', async () => {
      const { withDaemonLock } = await import('../daemon-lock.js');

      await withOwnLockHome(async (lockPath) => {
        await writeFile(lockPath, '');
        await expect(withDaemonLock(1, async () => 'ran')).rejects.toThrow('Another codemie process');
        const clock = advancingClock();
        try {
          await expect(withDaemonLock(25_000, async () => 'ran')).resolves.toBe('ran');
        } finally {
          clock.mockRestore();
        }
      });
    });

    it('takes at once an unparsable lock file older than 5 s', async () => {
      const { withDaemonLock } = await import('../daemon-lock.js');

      await withOwnLockHome(async (lockPath) => {
        await writeFile(lockPath, '{ not json');
        const old = new Date(Date.now() - 10_000);
        await utimes(lockPath, old, old);
        await expect(withDaemonLock(1, async () => 'ran')).resolves.toBe('ran');
      });
    });

    it('releases the lock when the locked function throws, and rethrows its error unchanged', async () => {
      const { withDaemonLock } = await import('../daemon-lock.js');
      const boom = new Error('boom');

      await withOwnLockHome(async (lockPath) => {
        await expect(withDaemonLock(1, async () => { throw boom; })).rejects.toBe(boom);
        expect(existsSync(lockPath)).toBe(false);
      });
    });
  });
});

describe('connectTargets — per-target dispatch, summary, partial-failure semantics', () => {
  let console_: ReturnType<typeof spyConsole>;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    process.exitCode = 0;
    console_ = spyConsole();
  });

  afterEach(() => {
    console_.restore();
    process.exitCode = 0;
  });

  /** No daemon runs; the one this run spawns is the one the state file names afterwards. */
  async function withFreshDaemon(): Promise<void> {
    await setupHappyMocks();
    const { checkStatus, readState } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    const spawned = daemonState({ syncCodeMieUrl: 'https://x.example.com' }) as Awaited<ReturnType<typeof spawnDaemon>>;
    vi.mocked(checkStatus).mockResolvedValue({ running: false, state: null });
    vi.mocked(spawnDaemon).mockResolvedValue(spawned);
    vi.mocked(readState).mockResolvedValue(spawned);
  }

  it('declined Claude Code analytics alongside another target: skips only that target, the daemon spawned with no identity', async () => {
    await withFreshDaemon();
    const { spawnDaemon } = await import('../daemon-manager.js');
    const { writeClaudeCodeOtlpConfig } = await import('../connectors/claude-code-otlp.js');
    const { writeVsCodeLanguageModelsConfig } = await import('../connectors/vscode.js');
    const { promptAnalyticsConfirmation } = await import('../prompts/analytics-confirmation.js');
    vi.mocked(promptAnalyticsConfirmation).mockResolvedValueOnce('cancel');
    vi.mocked(writeVsCodeLanguageModelsConfig).mockResolvedValue({ configPath: '/vscode/models.json', requiresSecretConfiguration: false, modelCount: 5 });
    const { connectTargets } = await import('../connect-orchestrator.js');

    await connectTargets({ targets: { claudeCodeOtlp: true, vscode: true } });

    expect(promptAnalyticsConfirmation).toHaveBeenCalledTimes(1);
    expect(writeClaudeCodeOtlpConfig).not.toHaveBeenCalled();
    expect(writeVsCodeLanguageModelsConfig).toHaveBeenCalledTimes(1);
    expect(vi.mocked(spawnDaemon).mock.calls[0][0]).not.toHaveProperty('clientType');
    expect(vi.mocked(spawnDaemon).mock.calls[0][0]).not.toHaveProperty('telemetryMode');
    expect(console_.log()).toHaveBeenCalledWith(expect.stringContaining('Claude Code analytics was not enabled.'));
    expect(process.exitCode).toBe(0);
  });

  it('prints the VS Code BYOK named key in setup step 4', async () => {
    await withFreshDaemon();
    const { writeVsCodeLanguageModelsConfig } = await import('../connectors/vscode.js');
    const { displaySetupInstructions } = await import('../../../../providers/integration/setup-ui.js');
    vi.mocked(writeVsCodeLanguageModelsConfig).mockResolvedValue({ configPath: '/vscode/models.json', requiresSecretConfiguration: true, modelCount: 5 });
    const { connectTargets } = await import('../connect-orchestrator.js');

    await connectTargets({ targets: { vscode: true } });

    const instructions = vi.mocked(displaySetupInstructions).mock.calls[0][0].setupInstructions;
    expect(instructions).toContain('4. Enter API key: gk.vscode-byok\n');
  });

  it('asks to update the key VS Code already holds to the BYOK named key, unconditionally', async () => {
    await withFreshDaemon();
    const { writeVsCodeLanguageModelsConfig } = await import('../connectors/vscode.js');
    vi.mocked(writeVsCodeLanguageModelsConfig).mockResolvedValue({ configPath: '/vscode/models.json', requiresSecretConfiguration: false, modelCount: 5 });
    const { connectTargets } = await import('../connect-orchestrator.js');

    await connectTargets({ targets: { vscode: true } });

    const printed = vi.mocked(console_.log()).mock.calls.map((call) => stripAnsi(String(call[0])));
    expect(printed).toContain(
      '  Update the key VS Code holds: open Chat: Manage Language Models, ' +
      'then right-click any CodeMie model → Update API Key and enter gk.vscode-byok.'
    );
  });

  describe('an older install first on PATH', () => {
    let installRoot: string;

    beforeEach(async () => {
      installRoot = await mkdtemp(join(tmpdir(), 'other-install-'));
    });

    afterEach(async () => {
      await rm(installRoot, { recursive: true, force: true });
    });

    /**
     * A CodeMie install of `version` laid out the way this platform's npm does it, and its shim: `bin/codemie`, a
     * symlink into its package; on win32 `codemie.cmd` in the prefix.
     */
    async function install(version: string): Promise<string> {
      const { symlink } = await import('node:fs/promises');
      const win32 = process.platform === 'win32';
      const pkg = win32
        ? join(installRoot, 'node_modules', '@codemieai', 'code')
        : join(installRoot, 'lib', 'node_modules', '@codemieai', 'code');
      await mkdir(join(pkg, 'bin'), { recursive: true });
      await writeFile(join(pkg, 'package.json'), JSON.stringify({ name: '@codemieai/code', version }));
      await writeFile(join(pkg, 'bin', 'codemie.js'), '');
      if (win32) {
        const cmd = join(installRoot, 'codemie.cmd');
        await writeFile(cmd, NPM_WIN32_SHIMS['codemie.cmd']);
        return cmd;
      }
      await mkdir(join(installRoot, 'bin'), { recursive: true });
      const shim = join(installRoot, 'bin', 'codemie');
      await symlink(join(pkg, 'bin', 'codemie.js'), shim);
      return shim;
    }

    async function connectVscode(): Promise<string[]> {
      await withFreshDaemon();
      const { writeVsCodeLanguageModelsConfig } = await import('../connectors/vscode.js');
      vi.mocked(writeVsCodeLanguageModelsConfig).mockResolvedValue({ configPath: '/vscode/models.json', requiresSecretConfiguration: false, modelCount: 5 });
      const { connectTargets } = await import('../connect-orchestrator.js');
      await connectTargets({ targets: { vscode: true } });
      return vi.mocked(console_.log()).mock.calls.map((call) => stripAnsi(String(call[0])));
    }

    it('warns with its path and version after the targets, and the connect succeeds', async () => {
      const shim = await install('0.16.6');
      const { getCommandPath } = await import('@/utils/processes.js');
      vi.mocked(getCommandPath).mockResolvedValue(shim);

      const printed = await connectVscode();

      expect(printed).toContain(
        `Warning: an older CodeMie CLI is first on PATH: ${shim} (0.16.6). ` +
        'Its hooks start an older proxy, which can refuse the keys of the connected clients.'
      );
      expect(printed.findIndex((line) => line.startsWith('Warning: an older'))).toBeGreaterThan(
        printed.findIndex((line) => line.startsWith('✓ VS Code'))
      );
      expect(process.exitCode).toBe(0);
    });

    it('says nothing when the first codemie on PATH is this version', async () => {
      const shim = await install('0.17.0');
      const { getCommandPath } = await import('@/utils/processes.js');
      vi.mocked(getCommandPath).mockResolvedValue(shim);

      const printed = await connectVscode();

      expect(printed.some((line) => line.includes('older CodeMie CLI'))).toBe(false);
    });

    it('says nothing and connects when the PATH lookup fails', async () => {
      const { getCommandPath } = await import('@/utils/processes.js');
      vi.mocked(getCommandPath).mockRejectedValue(new Error('which failed'));

      const printed = await connectVscode();

      expect(printed.some((line) => line.includes('older CodeMie CLI'))).toBe(false);
      expect(process.exitCode).toBe(0);
    });
  });

  it('all targets succeed: exit code 0, daemon kept', async () => {
    await withFreshDaemon();
    const { stopDaemon } = await import('../daemon-manager.js');
    const { connectDesktop: writeDesktopConfig } = await import('../connectors/desktop-connect.js');
    const { writeVsCodeLanguageModelsConfig } = await import('../connectors/vscode.js');
    vi.mocked(writeDesktopConfig).mockResolvedValue({ status: 'applied', profileId: 'p', configPath: '/desktop/config.json', listing: [], report: ['Restart Claude Desktop to apply changes.'], warnings: [] });
    vi.mocked(writeVsCodeLanguageModelsConfig).mockResolvedValue({ configPath: '/vscode/models.json', requiresSecretConfiguration: false, modelCount: 5 });
    const { connectTargets } = await import('../connect-orchestrator.js');

    await connectTargets({ targets: { claudeDesktop: true, vscode: true } });

    expect(process.exitCode).toBe(0);
    expect(stopDaemon).not.toHaveBeenCalled();
    expect(console_.log()).not.toHaveBeenCalledWith(expect.stringContaining('Targets configured'));
  });

  it('a cancelled Desktop import prints "cancelled, nothing changed" and is not a failure', async () => {
    await withFreshDaemon();
    const { connectDesktop } = await import('../connectors/desktop-connect.js');
    vi.mocked(connectDesktop).mockResolvedValue({ status: 'cancelled', listing: [], report: [], warnings: [] });
    const { connectTargets } = await import('../connect-orchestrator.js');

    await connectTargets({ targets: { claudeDesktop: true } });

    expect(console_.log()).toHaveBeenCalledWith(expect.stringContaining('cancelled, nothing changed'));
    expect(process.exitCode).toBe(0);
    expect(console_.log()).not.toHaveBeenCalledWith(expect.stringContaining('✓ Claude Desktop configured'));
  });

  it('passes --from and --import to the Desktop connect and prints its report', async () => {
    await withFreshDaemon();
    const { connectDesktop } = await import('../connectors/desktop-connect.js');
    vi.mocked(connectDesktop).mockResolvedValue({
      status: 'applied', profileId: 'p', listing: [], report: ['Applied Claude Desktop profile "CodeMie Proxy" (p).'], warnings: [],
    });
    const { connectTargets } = await import('../connect-orchestrator.js');

    await connectTargets({ targets: { claudeDesktop: true }, from: 'Work', import: ['mcp'] });

    expect(vi.mocked(connectDesktop).mock.calls.at(-1)?.[0]).toMatchObject({ from: 'Work', import: ['mcp'] });
    expect(console_.log()).toHaveBeenCalledWith(expect.stringContaining('Applied Claude Desktop profile "CodeMie Proxy"'));
  });

  it('a Desktop connect that throws (an unreadable profile) is a failed target naming the file', async () => {
    await withFreshDaemon();
    const { connectDesktop } = await import('../connectors/desktop-connect.js');
    vi.mocked(connectDesktop).mockRejectedValue(new Error('Claude Desktop profile at /x/y.json is not valid JSON. No file was changed.'));
    const { connectTargets } = await import('../connect-orchestrator.js');

    await connectTargets({ targets: { claudeDesktop: true } });

    expect(process.exitCode).toBe(1);
    expect(console_.log()).toHaveBeenCalledWith(expect.stringContaining('/x/y.json'));
  });

  it('hands the Claude Desktop config the provider-settings gate inspected to the Desktop connect', async () => {
    await withFreshDaemon();
    const { connectDesktop } = await import('../connectors/desktop-connect.js');
    const { getCodeMieDesktopConfigPath } = await import('../connectors/desktop.js');
    vi.mocked(getCodeMieDesktopConfigPath).mockClear();
    vi.mocked(connectDesktop).mockResolvedValue({ status: 'applied', profileId: 'p', configPath: '/desktop/config.json', listing: [], report: [], warnings: [] });
    const { connectTargets } = await import('../connect-orchestrator.js');

    await connectTargets({ targets: { claudeDesktop: true } });

    expect(getCodeMieDesktopConfigPath).toHaveBeenCalledTimes(1);
    expect(vi.mocked(connectDesktop).mock.calls.at(-1)?.[0]).toMatchObject({
      targetConfigPath: '/mock/desktop/base/configLibrary/codemie.json',
    });
  });

  it('says when it switched Claude Desktop to the CodeMie configuration, before the restart line', async () => {
    await withFreshDaemon();
    const { connectDesktop } = await import('../connectors/desktop-connect.js');
    vi.mocked(connectDesktop).mockResolvedValue({
      status: 'applied', profileId: 'p', configPath: '/desktop/config.json', listing: [],
      report: ['Restart Claude Desktop to apply changes.'], warnings: [], switchedFrom: 'QA Other Gateway',
    });
    const { connectTargets } = await import('../connect-orchestrator.js');

    await connectTargets({ targets: { claudeDesktop: true } });

    const lines = vi.mocked(console_.log()).mock.calls.map((call) => String(call[0]));
    const switched = lines.findIndex((line) => line.includes(
      '  Switched Claude Desktop\'s active configuration from "QA Other Gateway" to "CodeMie Proxy".'
    ));
    const restart = lines.findIndex((line) => line.includes('Restart Claude Desktop to apply changes.'));
    expect(switched).toBeGreaterThanOrEqual(0);
    expect(switched).toBeLessThan(restart);
  });

  it('prints no switch line when the CodeMie configuration was already active', async () => {
    await withFreshDaemon();
    const { connectDesktop } = await import('../connectors/desktop-connect.js');
    vi.mocked(connectDesktop).mockResolvedValue({ status: 'applied', profileId: 'p', configPath: '/desktop/config.json', listing: [], report: [], warnings: [] });
    const { connectTargets } = await import('../connect-orchestrator.js');

    await connectTargets({ targets: { claudeDesktop: true } });

    expect(console_.log()).not.toHaveBeenCalledWith(expect.stringContaining('Switched Claude Desktop'));
  });

  it('logs the named key it wrote into the Desktop config, not the shared one', async () => {
    await withFreshDaemon();
    const { readState } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    const spawned = daemonState({ syncCodeMieUrl: 'https://x.example.com', gatewayKey: 'codemie-proxy' }) as Awaited<ReturnType<typeof spawnDaemon>>;
    vi.mocked(spawnDaemon).mockResolvedValue(spawned);
    vi.mocked(readState).mockResolvedValue(spawned);
    const { connectDesktop: writeDesktopConfig } = await import('../connectors/desktop-connect.js');
    vi.mocked(writeDesktopConfig).mockResolvedValue({ status: 'applied', profileId: 'p', configPath: '/desktop/config.json', listing: [], report: ['Restart Claude Desktop to apply changes.'], warnings: [] });
    const { logger } = await import('../../../../utils/logger.js');
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
    const { connectTargets } = await import('../connect-orchestrator.js');

    await connectTargets({ targets: { claudeDesktop: true } });

    // The logger receives the key masked: 'codemie-proxy.claude-desktop' → 'code...ktop [REDACTED]'.
    expect(info).toHaveBeenCalledWith(
      '[proxy] Claude Desktop proxy configuration written',
      expect.objectContaining({ inferenceGatewayApiKey: 'code...ktop [REDACTED]' })
    );
    info.mockRestore();
  });

  it('partial failure: one target fails, another succeeds → exit 1, daemon kept', async () => {
    await withFreshDaemon();
    const { stopDaemon } = await import('../daemon-manager.js');
    const { connectDesktop: writeDesktopConfig } = await import('../connectors/desktop-connect.js');
    const { writeVsCodeLanguageModelsConfig } = await import('../connectors/vscode.js');
    vi.mocked(writeDesktopConfig).mockRejectedValue(new Error('disk full'));
    vi.mocked(writeVsCodeLanguageModelsConfig).mockResolvedValue({ configPath: '/vscode/models.json', requiresSecretConfiguration: false, modelCount: 5 });
    const { connectTargets } = await import('../connect-orchestrator.js');

    await connectTargets({ targets: { claudeDesktop: true, vscode: true } });

    expect(process.exitCode).toBe(1);
    expect(stopDaemon).not.toHaveBeenCalled();
    expect(writeVsCodeLanguageModelsConfig).toHaveBeenCalled();
    expect(console_.log()).toHaveBeenCalledWith(expect.stringContaining('✗ Claude Desktop'));
    expect(console_.log()).toHaveBeenCalledWith(expect.stringContaining('✓ VS Code'));
  });

  it('prints a Claude Desktop connect error once, as the failure line', async () => {
    await withFreshDaemon();
    const { connectDesktop: writeDesktopConfig } = await import('../connectors/desktop-connect.js');
    vi.mocked(writeDesktopConfig).mockRejectedValue(new Error('disk full'));
    const { connectTargets } = await import('../connect-orchestrator.js');

    await connectTargets({ targets: { claudeDesktop: true } });

    const lines = console_.log().mock.calls.map((call) => String(call[0]));
    expect(lines.filter((line) => line.includes('disk full'))).toHaveLength(1);
    expect(lines.some((line) => line.includes('Could not configure Claude Desktop'))).toBe(false);
    expect(lines.some((line) => line.includes('✗ Claude Desktop'))).toBe(true);
  });

  it('all targets fail and daemon was started this run → rollback (stopDaemon) and exit 1', async () => {
    await withFreshDaemon();
    const { stopDaemon } = await import('../daemon-manager.js');
    const { connectDesktop: writeDesktopConfig } = await import('../connectors/desktop-connect.js');
    const { writeVsCodeLanguageModelsConfig } = await import('../connectors/vscode.js');
    vi.mocked(writeDesktopConfig).mockRejectedValue(new Error('boom'));
    vi.mocked(writeVsCodeLanguageModelsConfig).mockRejectedValue(new Error('boom'));
    const { connectTargets } = await import('../connect-orchestrator.js');

    await connectTargets({ targets: { claudeDesktop: true, vscode: true } });

    expect(process.exitCode).toBe(1);
    expect(stopDaemon).toHaveBeenCalled();
  });

  it('all targets fail after another run replaced the daemon this run started → the rollback stops nothing, exit 1', async () => {
    await withFreshDaemon();
    const { readState, stopDaemon } = await import('../daemon-manager.js');
    const { connectDesktop: writeDesktopConfig } = await import('../connectors/desktop-connect.js');
    vi.mocked(writeDesktopConfig).mockRejectedValue(new Error('boom'));
    vi.mocked(readState).mockResolvedValue(daemonState({ pid: 4242 }) as Awaited<ReturnType<typeof readState>>);
    const { connectTargets } = await import('../connect-orchestrator.js');

    await connectTargets({ targets: { claudeDesktop: true } });

    expect(process.exitCode).toBe(1);
    expect(stopDaemon).not.toHaveBeenCalled();
  });

  it('all targets fail while another process holds the daemon lock → warns, leaves the daemon running, exit 1', async () => {
    await withFreshDaemon();
    const { stopDaemon } = await import('../daemon-manager.js');
    const { connectDesktop: writeDesktopConfig } = await import('../connectors/desktop-connect.js');
    const { connectTargets } = await import('../connect-orchestrator.js');
    let clock: { mockRestore: () => void } | undefined;

    await withOwnLockHome(async (lockPath) => {
      vi.mocked(writeDesktopConfig).mockImplementation(async () => {
        await writeFile(lockPath, OTHER_LOCK_HOLDER);
        clock = advancingClock();
        throw new Error('boom');
      });
      try {
        await connectTargets({ targets: { claudeDesktop: true } });
      } finally {
        clock?.mockRestore();
        vi.mocked(writeDesktopConfig).mockReset();
      }
    });

    expect(process.exitCode).toBe(1);
    expect(stopDaemon).not.toHaveBeenCalled();
    expect(console_.log()).toHaveBeenCalledWith(expect.stringContaining('The proxy started by this run was left running.'));
  });

  it('all targets fail but daemon was NOT started this run → no rollback, exit 1', async () => {
    await setupHappyMocks();
    const { checkStatus, stopDaemon } = await import('../daemon-manager.js');
    const { checkProxyHealth } = await import('../health-check.js');
    const { connectDesktop: writeDesktopConfig } = await import('../connectors/desktop-connect.js');
    vi.mocked(checkStatus).mockResolvedValue({ running: true, state: matchingDesktopState() as Awaited<ReturnType<typeof checkStatus>>['state'] });
    vi.mocked(checkProxyHealth).mockResolvedValue({ healthy: true, level: 'deep', code: 'ok' });
    vi.mocked(writeDesktopConfig).mockRejectedValue(new Error('boom'));
    const { connectTargets } = await import('../connect-orchestrator.js');

    await connectTargets({ targets: { claudeDesktop: true } });

    expect(process.exitCode).toBe(1);
    expect(stopDaemon).not.toHaveBeenCalled();
  });

  describe('proxy-connection record', () => {
    it('connect against a running matching daemon records the connection (profile + port)', async () => {
      await setupHappyMocks();
      const { checkStatus, writeConnectionRecord } = await import('../daemon-manager.js');
      const { spawnDaemon } = await import('../daemon-manager.js');
      const { checkProxyHealth } = await import('../health-check.js');
      const { connectDesktop: writeDesktopConfig } = await import('../connectors/desktop-connect.js');
      const matching = matchingDesktopState();
      vi.mocked(checkStatus).mockResolvedValue({ running: true, state: matching as Awaited<ReturnType<typeof checkStatus>>['state'] });
      vi.mocked(checkProxyHealth).mockResolvedValue({ healthy: true, level: 'deep', code: 'ok' });
      vi.mocked(writeDesktopConfig).mockResolvedValue({ status: 'applied', profileId: 'p', configPath: '/desktop/config.json', listing: [], report: ['Restart Claude Desktop to apply changes.'], warnings: [] });
      const { connectTargets } = await import('../connect-orchestrator.js');

      await connectTargets({ targets: { claudeDesktop: true } });

      expect(spawnDaemon).not.toHaveBeenCalled();
      expect(writeConnectionRecord).toHaveBeenCalledTimes(1);
      expect(writeConnectionRecord).toHaveBeenCalledWith(matching, 'p', { port: 4001, profileDir: null });
    });

    it.each([
      ['the working folder\'s config', 'local', process.cwd()],
      ['the global config', 'global', null],
    ] as const)('a connect with a profile of %s records the profileDir of a %s profile', async (_label, scope, profileDir) => {
      await setupHappyMocks();
      const { ConfigLoader } = await import('../../../../utils/config.js');
      const { checkStatus, writeConnectionRecord } = await import('../daemon-manager.js');
      const { checkProxyHealth } = await import('../health-check.js');
      const { writeDesktopConfig } = await import('../connectors/desktop.js');
      const found = { name: 'p' } as Awaited<ReturnType<typeof ConfigLoader.loadLocalConfigProfile>>;
      if (scope === 'local') vi.mocked(ConfigLoader.loadLocalConfigProfile).mockImplementation(async (dir) => (dir === process.cwd() ? found : {}));
      else vi.mocked(ConfigLoader.loadGlobalConfigProfile).mockResolvedValue(found);
      const matching = matchingDesktopState();
      vi.mocked(checkStatus).mockResolvedValue({ running: true, state: matching as Awaited<ReturnType<typeof checkStatus>>['state'] });
      vi.mocked(checkProxyHealth).mockResolvedValue({ healthy: true, level: 'deep', code: 'ok' });
      vi.mocked(writeDesktopConfig).mockResolvedValue({ configPath: '/desktop/config.json', activated: false });
      const { connectTargets } = await import('../connect-orchestrator.js');

      try {
        await connectTargets({ targets: { claudeDesktop: true } });
      } finally {
        // The mocks keep their implementations across this file's tests: back to no config holding a profile.
        vi.mocked(ConfigLoader.loadLocalConfigProfile).mockImplementation(async () => ({}));
        vi.mocked(ConfigLoader.loadGlobalConfigProfile).mockImplementation(async () => ({}));
      }

      expect(writeConnectionRecord).toHaveBeenCalledWith(matching, 'p', { port: 4001, profileDir });
    });

    it.each([
      ['no profileDir, the working folder\'s config holds it: the record gets the working folder', undefined, process.cwd(), { profileDir: process.cwd() }],
      ['the profileDir of another folder that holds it, the working folder does not: the record keeps its folder', join(tmpdir(), 'repo-p'), join(tmpdir(), 'repo-p'), {}],
    ] as const)('a plain connect on the record\'s profile with %s', async (_label, recordedDir, holder, option) => {
      await setupHappyMocks();
      const { ConfigLoader } = await import('../../../../utils/config.js');
      const { checkStatus, readConnectionRecord, writeConnectionRecord } = await import('../daemon-manager.js');
      const { checkProxyHealth } = await import('../health-check.js');
      const { writeDesktopConfig } = await import('../connectors/desktop.js');
      vi.mocked(readConnectionRecord).mockResolvedValue({ version: 1, profile: 'p', updatedAt: '', ...(recordedDir ? { profileDir: recordedDir } : {}) });
      vi.mocked(ConfigLoader.loadLocalConfigProfile).mockImplementation(async (dir) => (dir === holder ? { name: 'p' } : {}));
      const matching = matchingDesktopState();
      vi.mocked(checkStatus).mockResolvedValue({ running: true, state: matching as Awaited<ReturnType<typeof checkStatus>>['state'] });
      vi.mocked(checkProxyHealth).mockResolvedValue({ healthy: true, level: 'deep', code: 'ok' });
      vi.mocked(writeDesktopConfig).mockResolvedValue({ configPath: '/desktop/config.json', activated: false });
      const { connectTargets } = await import('../connect-orchestrator.js');

      try {
        await connectTargets({ targets: { claudeDesktop: true } });
      } finally {
        vi.mocked(readConnectionRecord).mockReset();
        vi.mocked(ConfigLoader.loadLocalConfigProfile).mockImplementation(async () => ({}));
      }

      expect(writeConnectionRecord).toHaveBeenCalledWith(matching, 'p', { port: 4001, ...option });
      if (!('profileDir' in option)) expect(vi.mocked(writeConnectionRecord).mock.calls[0][2]).not.toHaveProperty('profileDir');
    });

    it('a connect that wired something prints the destination it saved, whatever the profile says (AC1)', async () => {
      await setupHappyMocks();
      const { checkStatus } = await import('../daemon-manager.js');
      const { checkProxyHealth } = await import('../health-check.js');
      const { connectDesktop: writeDesktopConfig } = await import('../connectors/desktop-connect.js');
      const matching = matchingDesktopState();
      vi.mocked(checkStatus).mockResolvedValue({ running: true, state: matching as Awaited<ReturnType<typeof checkStatus>>['state'] });
      vi.mocked(checkProxyHealth).mockResolvedValue({ healthy: true, level: 'deep', code: 'ok' });
      vi.mocked(writeDesktopConfig).mockResolvedValue({ status: 'applied', profileId: 'p', configPath: '/desktop/config.json', listing: [], report: ['Restart Claude Desktop to apply changes.'], warnings: [] });
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const { connectTargets } = await import('../connect-orchestrator.js');
      // eslint-disable-next-line no-control-regex -- strips chalk colours
      const printed = (): string[] => log.mock.calls.map((call) => String(call[0]).replace(/\u001b\[[0-9;]*m/g, ''));

      await connectTargets({ targets: { claudeDesktop: true } });
      // The stored destination by value: the project connect saved for the profile
      expect(printed()).toContain('Analytics project: proj (environment https://x.example.com/code-assistant-api)');
      expect(printed().some((line) => line.includes('Analytics project: P'))).toBe(false);
      log.mockRestore();
    });

    it('a fresh spawn defers the write to after wiring (spawnDaemon told not to write)', async () => {
      await withFreshDaemon();
      const { writeConnectionRecord } = await import('../daemon-manager.js');
      const { spawnDaemon } = await import('../daemon-manager.js');
      const { connectDesktop: writeDesktopConfig } = await import('../connectors/desktop-connect.js');
      vi.mocked(writeDesktopConfig).mockResolvedValue({ status: 'applied', profileId: 'p', configPath: '/desktop/config.json', listing: [], report: ['Restart Claude Desktop to apply changes.'], warnings: [] });
      const { connectTargets } = await import('../connect-orchestrator.js');

      await connectTargets({ targets: { claudeDesktop: true } });

      expect(spawnDaemon).toHaveBeenCalledWith(expect.objectContaining({ writeRecord: false, recordPort: false }));
      expect(writeConnectionRecord).toHaveBeenCalledTimes(1);
      expect(writeConnectionRecord).toHaveBeenCalledWith(
        expect.objectContaining({ gatewayKey: 'gk' }),
        'p',
        { port: 4001, profileDir: null }
      );
    });

    it('partial failure (one target fails, one succeeds) still records the connection', async () => {
      await withFreshDaemon();
      const { writeConnectionRecord } = await import('../daemon-manager.js');
      const { connectDesktop: writeDesktopConfig } = await import('../connectors/desktop-connect.js');
      const { writeVsCodeLanguageModelsConfig } = await import('../connectors/vscode.js');
      vi.mocked(writeDesktopConfig).mockRejectedValue(new Error('disk full'));
      vi.mocked(writeVsCodeLanguageModelsConfig).mockResolvedValue({ configPath: '/vscode/models.json', requiresSecretConfiguration: false, modelCount: 5 });
      const { connectTargets } = await import('../connect-orchestrator.js');

      await connectTargets({ targets: { claudeDesktop: true, vscode: true } });

      expect(process.exitCode).toBe(1);
      expect(writeConnectionRecord).toHaveBeenCalledTimes(1);
      expect(writeConnectionRecord).toHaveBeenCalledWith(expect.anything(), 'p', { port: 4001, profileDir: null });
    });

    it('all targets fail (daemon started this run, rolled back) writes no record', async () => {
      await withFreshDaemon();
      const { stopDaemon, writeConnectionRecord } = await import('../daemon-manager.js');
      const { connectDesktop: writeDesktopConfig } = await import('../connectors/desktop-connect.js');
      const { writeVsCodeLanguageModelsConfig } = await import('../connectors/vscode.js');
      vi.mocked(writeDesktopConfig).mockRejectedValue(new Error('boom'));
      vi.mocked(writeVsCodeLanguageModelsConfig).mockRejectedValue(new Error('boom'));
      const { connectTargets } = await import('../connect-orchestrator.js');

      await connectTargets({ targets: { claudeDesktop: true, vscode: true } });

      expect(stopDaemon).toHaveBeenCalled();
      expect(writeConnectionRecord).not.toHaveBeenCalled();
    });

    it('all targets fail against a reused daemon leaves an existing record untouched', async () => {
      await setupHappyMocks();
      const { checkStatus, writeConnectionRecord } = await import('../daemon-manager.js');
      const { checkProxyHealth } = await import('../health-check.js');
      const { connectDesktop: writeDesktopConfig } = await import('../connectors/desktop-connect.js');
      vi.mocked(checkStatus).mockResolvedValue({ running: true, state: matchingDesktopState() as Awaited<ReturnType<typeof checkStatus>>['state'] });
      vi.mocked(checkProxyHealth).mockResolvedValue({ healthy: true, level: 'deep', code: 'ok' });
      vi.mocked(writeDesktopConfig).mockRejectedValue(new Error('boom'));
      const { connectTargets } = await import('../connect-orchestrator.js');

      await connectTargets({ targets: { claudeDesktop: true } });

      expect(process.exitCode).toBe(1);
      expect(writeConnectionRecord).not.toHaveBeenCalled();
    });

    it('a state the writer refuses (returns false) does not fail the connect', async () => {
      await withFreshDaemon();
      const { stopDaemon, writeConnectionRecord } = await import('../daemon-manager.js');
      const { connectDesktop: writeDesktopConfig } = await import('../connectors/desktop-connect.js');
      vi.mocked(writeDesktopConfig).mockResolvedValue({ status: 'applied', profileId: 'p', configPath: '/desktop/config.json', listing: [], report: ['Restart Claude Desktop to apply changes.'], warnings: [] });
      vi.mocked(writeConnectionRecord).mockResolvedValue(false);
      const { connectTargets } = await import('../connect-orchestrator.js');

      await connectTargets({ targets: { claudeDesktop: true } });

      expect(writeConnectionRecord).toHaveBeenCalledTimes(1);
      expect(process.exitCode).toBe(0);
      expect(stopDaemon).not.toHaveBeenCalled();
    });
  });

  it('standalone --vscode-claude-code writes only the extension (no desktop/vscode writers)', async () => {
    await withFreshDaemon();
    const { connectDesktop: writeDesktopConfig } = await import('../connectors/desktop-connect.js');
    const { writeVsCodeLanguageModelsConfig } = await import('../connectors/vscode.js');
    const { writeVsCodeClaudeCodeConfig } = await import('../connectors/vscode-claude-code.js');
    vi.mocked(writeVsCodeClaudeCodeConfig).mockResolvedValue({ written: true, path: '/vscode/settings.json' });
    const { connectTargets } = await import('../connect-orchestrator.js');

    await connectTargets({ targets: { vscodeClaudeCode: true } });

    expect(writeVsCodeClaudeCodeConfig).toHaveBeenCalledWith('http://127.0.0.1:4001', 'gk', false);
    expect(writeDesktopConfig).not.toHaveBeenCalled();
    expect(writeVsCodeLanguageModelsConfig).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(0);
  });

  it('single successful target prints no per-target summary', async () => {
    await withFreshDaemon();
    const { writeVsCodeLanguageModelsConfig } = await import('../connectors/vscode.js');
    vi.mocked(writeVsCodeLanguageModelsConfig).mockResolvedValue({ configPath: '/vscode/models.json', requiresSecretConfiguration: false, modelCount: 5 });
    const { connectTargets } = await import('../connect-orchestrator.js');

    await connectTargets({ targets: { vscode: true } });

    expect(process.exitCode).toBe(0);
    expect(console_.log()).not.toHaveBeenCalledWith(expect.stringContaining('Targets configured'));
    expect(writeVsCodeLanguageModelsConfig).toHaveBeenCalledWith('http://127.0.0.1:4001', 'gk', false, undefined);
  });

  it('prints only the success line after the proxy starts', async () => {
    await setupHappyMocks({ name: 'preview' });
    const { checkStatus } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    const { writeClaudeCodeOtlpConfig } = await import('../connectors/claude-code-otlp.js');
    vi.mocked(checkStatus).mockResolvedValue({ running: false, state: null });
    vi.mocked(spawnDaemon).mockResolvedValue(
      daemonState({ clientType: 'claude-code-otlp' }) as Awaited<ReturnType<typeof spawnDaemon>>
    );
    vi.mocked(writeClaudeCodeOtlpConfig).mockResolvedValue({
      written: true,
      path: '/mock/claude/settings.json',
      backupPath: '/mock/claude/settings.json.bak',
      hookEvents: 8,
      envVars: 9,
      allowlist: ['/repo/project-a', '/repo/project-b', '/repo/project-c'],
    });
    const { connectTargets } = await import('../connect-orchestrator.js');

    await connectTargets({ targets: { claudeCodeOtlp: true }, scope: 'project' });

    const output = console_.log().mock.calls
      .flatMap(([message]) => stripAnsi(String(message)).split('\n'))
      .join('\n');
    expect(output).toContain('Claude Code Analytics configured successfully');
    for (const hidden of [
      'First-time setup',
      'restart',
      'Analytics Configuration',
      'Targets configured',
      '│',
      'Tracked projects',
      '/repo/project-',
      'wired to codemie hook',
      'OTel env var',
      'Backup written',
      'OTel env is user-level',
      'OTel-only sessions',
      'OTel records may be sent',
    ]) {
      expect(output).not.toContain(hidden);
    }
  });

  describe('Claude Code analytics display wiring', () => {
    async function connectAndCapture(configOverrides: Record<string, unknown>): Promise<{
      promptArgs: Record<string, unknown>;
    }> {
      await setupHappyMocks(configOverrides);
      const { checkStatus } = await import('../daemon-manager.js');
      const { spawnDaemon } = await import('../daemon-manager.js');
      const { promptAnalyticsConfirmation } = await import('../prompts/analytics-confirmation.js');
      vi.mocked(checkStatus).mockResolvedValue({ running: false, state: null });
      vi.mocked(spawnDaemon).mockResolvedValue(
        daemonState({ clientType: 'claude-code-otlp' }) as Awaited<ReturnType<typeof spawnDaemon>>
      );
      const { connectTargets } = await import('../connect-orchestrator.js');

      await connectTargets({ targets: { claudeCodeOtlp: true } });

      const promptArgs = vi.mocked(promptAnalyticsConfirmation).mock.calls[0][0] as unknown as Record<string, unknown>;
      return { promptArgs };
    }

    it('passes the profile name and the matching-origin CodeMie URL to the prompt', async () => {
      const { promptArgs } = await connectAndCapture({
        name: 'work',
        baseUrl: 'https://x.example.com/api',
        codeMieUrl: 'https://x.example.com/ui',
      });

      expect(promptArgs).toEqual(expect.objectContaining({
        profile: 'work',
        codeMieUrl: 'https://x.example.com/ui',
      }));
    });

    it('passes the baseUrl origin to the prompt when the workspace CodeMie URL has a different origin', async () => {
      const { promptArgs } = await connectAndCapture({
        name: 'work',
        baseUrl: 'https://api.example.com/code-assistant-api',
        codeMieUrl: 'https://other.example.com',
      });

      expect(promptArgs).toEqual(expect.objectContaining({
        profile: 'work',
        codeMieUrl: 'https://api.example.com',
      }));
    });

    it('passes an undefined CodeMie URL to the prompt when none is configured, still naming the profile', async () => {
      const { promptArgs } = await connectAndCapture({
        name: 'work',
        codeMieUrl: undefined,
      });

      expect(promptArgs.profile).toBe('work');
      expect(promptArgs.codeMieUrl).toBeUndefined();
    });

    it('falls back to the default profile name when the profile is unnamed', async () => {
      const { promptArgs } = await connectAndCapture({ name: undefined });

      expect(promptArgs.profile).toBe('default');
    });
  });

  describe('--include-personal-subscriptions and the consent question (per project)', () => {
    const NOT_REPORTED = '  Analytics from personal Claude subscriptions are not reported for this project — run: codemie proxy analytics consent grant';
    /** The destination a connect on profile `p` saves, and the answer key it owns. */
    const destination = { project: 'proj', environmentUrl: HAPPY_LOGIN.apiUrl, owner: HAPPY_LOGIN.email };

    const printedLines = (): string[] => console_.log().mock.calls.map(([message]) => stripAnsi(String(message)));
    const notices = (): string => stderrSpy.mock.calls.map(([m]) => stripAnsi(String(m))).join('');
    async function run(opts: ConnectOptions): Promise<void> {
      await withFreshDaemon();
      const { connectTargets } = await import('../connect-orchestrator.js');
      await connectTargets(opts);
    }
    const answerKey = async () => (await import('@/agents/core/evidence/project-consent.js')).answerKeyOf(destination);
    const storeAnswer = async (answer: 'yes' | 'no'): Promise<void> => {
      const { writeAnswer } = await import('@/agents/core/evidence/project-consent.js');
      await writeAnswer(await answerKey(), answer);
    };
    const mocks = async () => ({
      record: vi.mocked((await import('../connect-consent.js')).recordConnectConsent),
      prompt: vi.mocked((await import('../prompts/analytics-confirmation.js')).promptAnalyticsConfirmation),
      write: vi.mocked((await import('../connectors/claude-code-otlp.js')).writeClaudeCodeOtlpConfig),
    });

    let stderrSpy: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    });
    afterEach(() => {
      stderrSpy.mockRestore();
    });

    it.each([undefined, 'user', 'project'] as const)('flag with --yes (scope %s) records a yes for the destination once, after the writer, with no prompt', async (scope) => {
      await run({ targets: { claudeCodeOtlp: true }, yes: true, includePersonalSubscriptions: true, scope });
      const { record, prompt, write } = await mocks();

      expect(prompt).not.toHaveBeenCalled();
      expect(record).toHaveBeenCalledTimes(1);
      expect(record).toHaveBeenCalledWith(await answerKey(), 'yes');
      expect(write.mock.invocationCallOrder[0]).toBeLessThan(record.mock.invocationCallOrder[0]);
      expect(printedLines()).not.toContain(NOT_REPORTED);
    });

    it('without the flag, --yes asks nothing and records nothing', async () => {
      await run({ targets: { claudeCodeOtlp: true }, yes: true });
      const { record, prompt } = await mocks();

      expect(prompt).not.toHaveBeenCalled();
      expect(record).not.toHaveBeenCalled();
    });

    it.each([
      ['user', undefined],
      ['project', 'project'],
    ] as const)('interactive, no answer stored (%s scope): the consent question is put', async (scope, given) => {
      await run({ targets: { claudeCodeOtlp: true }, scope: given });
      const { prompt } = await mocks();

      expect(prompt.mock.calls[0][0]).toEqual(expect.objectContaining({ workConsentQuestion: true }));
    });

    it('Confirm on the question records a yes', async () => {
      await withFreshDaemon();
      const { promptAnalyticsConfirmation } = await import('../prompts/analytics-confirmation.js');
      vi.mocked(promptAnalyticsConfirmation).mockResolvedValueOnce('enable-with-consent');
      const { connectTargets } = await import('../connect-orchestrator.js');

      await connectTargets({ targets: { claudeCodeOtlp: true } });

      const { record } = await mocks();
      expect(record).toHaveBeenCalledTimes(1);
      expect(record).toHaveBeenCalledWith(await answerKey(), 'yes');
    });

    it.each([undefined, 'project'] as const)('Decline on the question (scope %s) records a no after the configured line', async (scope) => {
      await run({ targets: { claudeCodeOtlp: true }, scope });
      const { record, write } = await mocks();

      expect(record).toHaveBeenCalledTimes(1);
      expect(record).toHaveBeenCalledWith(await answerKey(), 'no');
      expect(write.mock.invocationCallOrder[0]).toBeLessThan(record.mock.invocationCallOrder[0]);
    });

    /**
     * A daemon of an older CLI without the consent protocol marker runs (`extra`: more of its state): connect replaces
     * it before the targets are written.
     */
    async function withOlderDaemon(extra: Record<string, unknown> = {}): Promise<void> {
      await withFreshDaemon();
      const { checkStatus, stopDaemon } = await import('../daemon-manager.js');
      vi.mocked(stopDaemon).mockResolvedValue(true);
      vi.mocked(checkStatus).mockResolvedValue({
        running: true,
        state: daemonState({ syncCodeMieUrl: 'https://x.example.com', version: '0.0.0', consentProtocol: undefined, ...extra }) as Awaited<ReturnType<typeof checkStatus>>['state'],
      });
    }

    it('Decline with a daemon of an earlier version at the current consent protocol: it enforces the no, so it is stopped gracefully', async () => {
      await withOlderDaemon({ consentProtocol: 1 });
      const { connectTargets } = await import('../connect-orchestrator.js');
      await connectTargets({ targets: { claudeCodeOtlp: true } });
      const { stopDaemon } = await import('../daemon-manager.js');
      const { record } = await mocks();

      expect(record).toHaveBeenCalledWith(await answerKey(), 'no');
      expect(stopDaemon).toHaveBeenCalledWith();
      expect(stopDaemon).not.toHaveBeenCalledWith({ graceful: false });
    });

    it('Decline with a daemon that cannot enforce the no running: it is killed, not sent SIGTERM, before the no is recorded', async () => {
      await withOlderDaemon();
      const { connectTargets } = await import('../connect-orchestrator.js');
      await connectTargets({ targets: { claudeCodeOtlp: true } });
      const { stopDaemon } = await import('../daemon-manager.js');
      const { record } = await mocks();

      expect(record).toHaveBeenCalledWith(await answerKey(), 'no');
      expect(stopDaemon).toHaveBeenCalledWith({ graceful: false });
      expect(vi.mocked(stopDaemon).mock.invocationCallOrder[0]).toBeLessThan(record.mock.invocationCallOrder[0]);
    });

    it('Decline with a daemon that cannot enforce the no and survives the kill: nothing is started and no no is recorded', async () => {
      await withOlderDaemon();
      const { stopDaemon, spawnDaemon } = await import('../daemon-manager.js');
      vi.mocked(stopDaemon).mockResolvedValueOnce(false);
      const { connectTargets } = await import('../connect-orchestrator.js');
      await connectTargets({ targets: { claudeCodeOtlp: true } }).catch(() => undefined);
      const { record } = await mocks();

      expect(stopDaemon).toHaveBeenCalledWith({ graceful: false });
      expect(spawnDaemon).not.toHaveBeenCalled();
      expect(record).not.toHaveBeenCalled();
      expect(printedLines()).not.toContain(NOT_REPORTED);
    });

    it('a stored no with a daemon that cannot enforce it running: it is killed, not sent SIGTERM', async () => {
      await storeAnswer('no');
      await withOlderDaemon();
      const { connectTargets } = await import('../connect-orchestrator.js');
      await connectTargets({ targets: { claudeCodeOtlp: true } });
      const { stopDaemon } = await import('../daemon-manager.js');

      expect(stopDaemon).toHaveBeenCalledWith({ graceful: false });
    });

    it('Confirm with a daemon of an older CLI running: it is replaced with a graceful stop', async () => {
      await withOlderDaemon();
      const { promptAnalyticsConfirmation } = await import('../prompts/analytics-confirmation.js');
      vi.mocked(promptAnalyticsConfirmation).mockResolvedValueOnce('enable-with-consent');
      const { connectTargets } = await import('../connect-orchestrator.js');
      await connectTargets({ targets: { claudeCodeOtlp: true } });
      const { stopDaemon } = await import('../daemon-manager.js');
      const { record } = await mocks();

      expect(record).toHaveBeenCalledWith(await answerKey(), 'yes');
      expect(stopDaemon).toHaveBeenCalledWith();
    });

    it('a stored no: an interactive connect does not ask, wires the hooks and prints the not-reported line with grant (AC6)', async () => {
      await storeAnswer('no');
      await run({ targets: { claudeCodeOtlp: true } });
      const { record, prompt, write } = await mocks();

      expect(prompt.mock.calls[0][0]).not.toHaveProperty('workConsentQuestion');
      expect(write).toHaveBeenCalledTimes(1);
      expect(record).not.toHaveBeenCalled();
      const lines = printedLines();
      const configured = lines.findIndex((line) => line.includes('Claude Code Analytics configured successfully'));
      expect(configured).toBeGreaterThan(-1);
      expect(lines.indexOf(NOT_REPORTED)).toBeGreaterThan(configured);
    });

    it.each([false, true])('a stored no stands against the flag (--yes %s): nothing recorded, the notice names the no and grant (AC7)', async (yes) => {
      await storeAnswer('no');
      await run({ targets: { claudeCodeOtlp: true }, yes, includePersonalSubscriptions: true });
      const { record, write } = await mocks();

      expect(write).toHaveBeenCalledTimes(1);
      expect(record).not.toHaveBeenCalled();
      expect(notices()).toContain('"no"');
      expect(notices()).toContain('codemie proxy analytics consent grant');
    });

    it('a stored yes: no question, nothing recorded, no not-reported line', async () => {
      await storeAnswer('yes');
      await run({ targets: { claudeCodeOtlp: true } });
      const { record, prompt } = await mocks();

      expect(prompt.mock.calls[0][0]).not.toHaveProperty('workConsentQuestion');
      expect(record).not.toHaveBeenCalled();
      expect(printedLines()).not.toContain(NOT_REPORTED);
    });

    it.each([false, true])('an old all-folders agreement and no answer: a yes is written without asking (--yes %s)', async (yes) => {
      const { connectAllFolders } = await import('@/agents/core/evidence/__tests__/work-consent-seed.js');
      const { owner_hash, api_identity } = await answerKey();
      await connectAllFolders({ owner_hash, api_identity });
      await run({ targets: { claudeCodeOtlp: true }, yes });
      const { record, prompt } = await mocks();

      if (!yes) expect(prompt.mock.calls[0][0]).not.toHaveProperty('workConsentQuestion');
      expect(record).toHaveBeenCalledWith(await answerKey(), 'yes');
    });

    it('a declined main question records nothing', async () => {
      await withFreshDaemon();
      const { promptAnalyticsConfirmation } = await import('../prompts/analytics-confirmation.js');
      vi.mocked(promptAnalyticsConfirmation).mockResolvedValueOnce('cancel');
      const { connectTargets } = await import('../connect-orchestrator.js');

      await connectTargets({ targets: { claudeCodeOtlp: true } });

      const { record, write } = await mocks();
      expect(record).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
      expect(printedLines()).toContain('Claude Code analytics was not enabled.');
    });

    it('with the flag and no --yes the question is not asked and a yes is recorded', async () => {
      await run({ targets: { claudeCodeOtlp: true }, includePersonalSubscriptions: true });
      const { record, prompt } = await mocks();

      expect(prompt.mock.calls[0][0]).not.toHaveProperty('workConsentQuestion');
      expect(record).toHaveBeenCalledWith(await answerKey(), 'yes');
    });

    it('--scope project prints the plain notice that consent covers the whole project (AC11)', async () => {
      await run({ targets: { claudeCodeOtlp: true }, yes: true, profile: 'p', scope: 'project' });
      expect(notices()).toContain('whole project');
      expect(notices()).not.toContain('Deprecated');
    });

    it('a failed Claude Code writer records nothing', async () => {
      await withFreshDaemon();
      const { writeClaudeCodeOtlpConfig } = await import('../connectors/claude-code-otlp.js');
      vi.mocked(writeClaudeCodeOtlpConfig).mockRejectedValueOnce(new Error('settings are read-only'));
      const { connectTargets } = await import('../connect-orchestrator.js');

      await connectTargets({ targets: { claudeCodeOtlp: true }, yes: true, includePersonalSubscriptions: true });

      const { record } = await mocks();
      expect(record).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });

    it('a failed consent write makes the connect exit 1 and is listed as a failed target', async () => {
      await withFreshDaemon();
      const { recordConnectConsent } = await import('../connect-consent.js');
      vi.mocked(recordConnectConsent).mockResolvedValueOnce({ label: 'Personal subscription analytics', ok: false, error: 'store busy' });
      const { connectTargets } = await import('../connect-orchestrator.js');

      await connectTargets({ targets: { claudeCodeOtlp: true }, yes: true, includePersonalSubscriptions: true });

      expect(process.exitCode).toBe(1);
      expect(printedLines()).toContain('✗ Personal subscription analytics — store busy');
    });

    it('--copilot-otlp alone with the flag prints the note and records nothing', async () => {
      await run({ targets: { copilotChatOtlp: true, copilotCliOtlp: true }, yes: true, includePersonalSubscriptions: true });
      const { record } = await mocks();

      expect(printedLines()).toContain('Note: --include-personal-subscriptions has no effect without --claude-otlp.');
      expect(record).not.toHaveBeenCalled();
    });

    it('the flag with --claude-otlp prints no such note', async () => {
      await run({ targets: { claudeCodeOtlp: true }, yes: true, includePersonalSubscriptions: true });

      expect(printedLines().some((line) => line.includes('has no effect without --claude-otlp'))).toBe(false);
    });
  });

  describe('pre-prompt "Using profile:" line', () => {
    async function profileLinesFor(
      opts: ConnectOptions,
    ): Promise<string[]> {
      await withFreshDaemon();
      const { writeVsCodeLanguageModelsConfig } = await import('../connectors/vscode.js');
      vi.mocked(writeVsCodeLanguageModelsConfig).mockResolvedValue({ configPath: '/vscode/models.json', requiresSecretConfiguration: false, modelCount: 5 });
      const { connectTargets } = await import('../connect-orchestrator.js');

      await connectTargets(opts);

      return console_.log().mock.calls
        .map(([message]) => stripAnsi(String(message)))
        .filter((message) => message.startsWith('Using profile:'));
    }

    it.each([false, true])(
      'is not printed before the confirmation prompt (verbose=%s) while the prompt still receives the profile',
      async (verbose) => {
        const lines = await profileLinesFor({ targets: { claudeCodeOtlp: true }, verbose });
        const { promptAnalyticsConfirmation } = await import('../prompts/analytics-confirmation.js');

        expect(lines).toEqual([]);
        expect(promptAnalyticsConfirmation).toHaveBeenCalledTimes(1);
        expect(vi.mocked(promptAnalyticsConfirmation).mock.calls[0][0]).toEqual(
          expect.objectContaining({ profile: 'p' }),
        );
      },
    );

    it('is printed exactly once for Claude Code analytics with --yes', async () => {
      const lines = await profileLinesFor({ targets: { claudeCodeOtlp: true }, yes: true });
      const { promptAnalyticsConfirmation } = await import('../prompts/analytics-confirmation.js');

      expect(promptAnalyticsConfirmation).not.toHaveBeenCalled();
      expect(lines).toEqual(['Using profile: p']);
    });

    it('keeps the (source: ...) suffix with --yes in verbose mode', async () => {
      const lines = await profileLinesFor({ targets: { claudeCodeOtlp: true }, yes: true, verbose: true });

      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(/^Using profile: p \(source: (--profile|active profile)\)$/);
    });

    it.each([
      ['vscode', { vscode: true }],
      ['claudeDesktop', { claudeDesktop: true }],
    ] as const)('is printed exactly once for the %s target', async (_name, targets) => {
      const lines = await profileLinesFor({ targets });

      expect(lines).toEqual(['Using profile: p']);
    });

    describe('a recorded profile kept over another SSO-backed active profile', () => {
      async function withStaleRecord(): Promise<void> {
        const { ConfigLoader } = await import('../../../../utils/config.js');
        const { readConnectionRecord } = await import('../daemon-manager.js');
        vi.mocked(ConfigLoader.getActiveProfileName).mockResolvedValue('act');
        vi.mocked(readConnectionRecord).mockResolvedValue({ version: 1, profile: 'p', updatedAt: '' });
      }
      afterEach(async () => {
        const { ConfigLoader } = await import('../../../../utils/config.js');
        const { readConnectionRecord } = await import('../daemon-manager.js');
        vi.mocked(ConfigLoader.getActiveProfileName).mockReset();
        vi.mocked(readConnectionRecord).mockReset();
      });

      const HINT = '(from the existing proxy connection; the active profile is "act". To use it: codemie proxy connect --profile act)';

      it('names the source and the active profile without --verbose', async () => {
        await withStaleRecord();
        const lines = await profileLinesFor({ targets: { claudeCodeOtlp: true }, yes: true });

        expect(lines).toEqual([`Using profile: p ${HINT}`]);
      });

      it('keeps the (source: ...) suffix before the hint with --verbose', async () => {
        await withStaleRecord();
        const lines = await profileLinesFor({ targets: { claudeCodeOtlp: true }, yes: true, verbose: true });

        expect(lines).toEqual([`Using profile: p (source: proxy connection) ${HINT}`]);
      });

      it('keepRecordedProfile (the setup reconnect) asks nothing and hands the hint to the analytics confirmation header', async () => {
        await withStaleRecord();
        await profileLinesFor({ targets: { claudeCodeOtlp: true }, keepRecordedProfile: true });
        const { promptAnalyticsConfirmation } = await import('../prompts/analytics-confirmation.js');

        expect(vi.mocked(promptAnalyticsConfirmation).mock.calls[0][0]).toEqual(expect.objectContaining({ profile: 'p', profileHint: HINT }));
      });
    });

    it('is omitted for a combined run that shows the confirmation prompt', async () => {
      const lines = await profileLinesFor({ targets: { vscode: true, claudeCodeOtlp: true } });

      expect(lines).toEqual([]);
    });
  });

  it('does not run the analytics confirmation or print its CodeMie URL for a non-analytics target', async () => {
    await withFreshDaemon();
    const { promptAnalyticsConfirmation } = await import('../prompts/analytics-confirmation.js');
    const { writeVsCodeLanguageModelsConfig } = await import('../connectors/vscode.js');
    vi.mocked(writeVsCodeLanguageModelsConfig).mockResolvedValue({ configPath: '/vscode/models.json', requiresSecretConfiguration: false, modelCount: 5 });
    const { connectTargets } = await import('../connect-orchestrator.js');

    await connectTargets({ targets: { vscode: true } });

    const output = console_.log().mock.calls
      .map(([message]) => stripAnsi(String(message)))
      .join('\n');
    expect(promptAnalyticsConfirmation).not.toHaveBeenCalled();
    expect(output).toContain('Using profile: p');
    expect(output).not.toContain('CodeMie URL:');
  });

  describe('the analytics aggregates', () => {
    /** Each client of `found` is on this machine, under the test's own home and PATH lookup. */
    async function onMachine(...found: Array<'desktop' | 'vscode' | 'claude' | 'copilot'>): Promise<void> {
      vi.stubEnv('CODEMIE_COPILOT_BIN', '');
      if (found.includes('desktop')) await mkdir(join(clientHome, 'Applications', 'Claude.app'), { recursive: true });
      if (found.includes('vscode')) {
        const { getVsCodeProductDir } = await import('../connectors/vscode.js');
        await mkdir(getVsCodeProductDir(false), { recursive: true });
      }
      const { getCommandPath } = await import('@/utils/processes.js');
      vi.mocked(getCommandPath).mockImplementation(async (command) =>
        (command === 'claude' && found.includes('claude')) || (command === 'copilot' && found.includes('copilot'))
          ? `/usr/bin/${command}`
          : null);
    }

    async function writers() {
      const { connectDesktop: writeDesktopConfig } = await import('../connectors/desktop-connect.js');
      const { writeVsCodeClaudeCodeConfig } = await import('../connectors/vscode-claude-code.js');
      const { writeClaudeCodeOtlpConfig } = await import('../connectors/claude-code-otlp.js');
      const { writeCopilotChatOtlpConfig } = await import('../connectors/copilot-chat-otlp.js');
      const { writeCopilotCliOtlpConfig } = await import('../connectors/copilot-cli-otlp.js');
      vi.mocked(writeDesktopConfig).mockResolvedValue({ status: 'applied', profileId: 'p', configPath: '/desktop/config.json', listing: [], report: ['Restart Claude Desktop to apply changes.'], warnings: [] });
      vi.mocked(writeVsCodeClaudeCodeConfig).mockResolvedValue({ written: true, path: '/vscode/settings.json' });
      return { writeDesktopConfig, writeVsCodeClaudeCodeConfig, writeClaudeCodeOtlpConfig, writeCopilotChatOtlpConfig, writeCopilotCliOtlpConfig };
    }

    const printed = (): string[] => console_.log().mock.calls.map(([message]) => stripAnsi(String(message)));
    const CLAUDE = { claudeDesktop: true, vscodeClaudeCode: true, claudeCodeOtlp: true };
    const COPILOT = { copilotChatOtlp: true, copilotCliOtlp: true };

    afterEach(async () => {
      const { getCommandPath } = await import('@/utils/processes.js');
      vi.mocked(getCommandPath).mockImplementation(async () => null);
    });

    it('--claude-otlp, every member found: the three writers as by the three flags, the analytics list kept', async () => {
      await withFreshDaemon();
      await onMachine('desktop', 'vscode', 'claude');
      const w = await writers();
      const { connectTargets } = await import('../connect-orchestrator.js');

      await connectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'], yes: true });

      expect(vi.mocked(w.writeDesktopConfig).mock.calls[0][0].state).toMatchObject({ url: 'http://127.0.0.1:4001', gatewayKey: 'gk' });
      expect(w.writeVsCodeClaudeCodeConfig).toHaveBeenCalledWith('http://127.0.0.1:4001', 'gk', false);
      expect(w.writeClaudeCodeOtlpConfig).toHaveBeenCalledWith({
        overwrite: false,
        keepProjectList: true,
        promptStatus: 'Checking CodeMie sign-in. If a browser sign-in opened, finish it and your prompt will continue automatically',
      });
      expect(process.exitCode).toBe(0);
    });

    it('no VS Code: under --claude-otlp the extension is skipped with its line, the others configured, exit 0', async () => {
      await withFreshDaemon();
      await onMachine('desktop', 'claude');
      const w = await writers();
      const { ClientNotInstalledError } = await import('@/utils/errors.js');
      vi.mocked(w.writeVsCodeClaudeCodeConfig).mockRejectedValue(
        new ClientNotInstalledError('VS Code user data directory was not found at /x/Code.'));
      const { writeConnectionRecord } = await import('../daemon-manager.js');
      const { connectTargets } = await import('../connect-orchestrator.js');

      await connectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'], yes: true });

      expect(printed()).toContain(
        '  VS Code Claude Code extension: VS Code is not installed, so its sessions aren\'t included in CodeMie analytics. ' +
        'To use the CodeMie proxy instead, install VS Code and run `codemie proxy connect --claude-otlp`.');
      expect(printed().some((line) => line.startsWith('✗ VS Code Claude Code extension'))).toBe(false);
      expect(printed().some((line) => line.includes('Could not configure the VS Code Claude Code extension'))).toBe(false);
      expect(printed().some((line) => line.startsWith('✓ VS Code Claude Code extension'))).toBe(false);
      expect(w.writeDesktopConfig).toHaveBeenCalled();
      expect(w.writeClaudeCodeOtlpConfig).toHaveBeenCalled();
      expect(writeConnectionRecord).toHaveBeenCalled();
      expect(process.exitCode).toBe(0);
    });

    it('no VS Code Insiders under --claude-otlp --insiders: the skip line names VS Code Insiders', async () => {
      await withFreshDaemon();
      await onMachine('desktop', 'claude');
      const w = await writers();
      const { ClientNotInstalledError } = await import('@/utils/errors.js');
      vi.mocked(w.writeVsCodeClaudeCodeConfig).mockRejectedValue(new ClientNotInstalledError('not found'));
      const { connectTargets } = await import('../connect-orchestrator.js');

      await connectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'], insiders: true, yes: true });

      expect(printed()).toContain(
        '  VS Code Claude Code extension: VS Code Insiders is not installed, so its sessions aren\'t included in CodeMie analytics. ' +
        'To use the CodeMie proxy instead, install VS Code Insiders and run `codemie proxy connect --claude-otlp --insiders`.');
      expect(process.exitCode).toBe(0);
    });

    describe('--from and --import without an active Claude Desktop route', () => {
      const FROM_NOTE = 'Note: --from has no effect without an active Claude Desktop route.';
      const IMPORT_NOTE = 'Note: --import has no effect without an active Claude Desktop route.';

      it.each([
        ['--vscode alone', { targets: { vscode: true } }],
        ['a Desktop skip', { targets: CLAUDE, aggregates: ['claude-otlp' as const], yes: true, skipDesktop: true }],
        ['a declined analytics prompt', { targets: { claudeDesktop: true, claudeCodeOtlp: true, vscode: true }, aggregates: ['claude-otlp' as const], declineAnalytics: true }],
      ])('%s: both flags print a has-no-effect note', async (_case, { skipDesktop, declineAnalytics, ...rest }: Record<string, unknown>) => {
        await withFreshDaemon();
        await onMachine('desktop', 'vscode', 'claude');
        await writers();
        const { writeVsCodeLanguageModelsConfig } = await import('../connectors/vscode.js');
        vi.mocked(writeVsCodeLanguageModelsConfig).mockResolvedValue({ configPath: '/vscode/models.json', requiresSecretConfiguration: false, modelCount: 5 });
        if (skipDesktop) {
          const state = await import('../claude-client-config-state.js');
          vi.mocked(state.decideDesktopRoute).mockResolvedValue('skip-other-gateway');
        }
        if (declineAnalytics) {
          const { promptAnalyticsConfirmation } = await import('../prompts/analytics-confirmation.js');
          vi.mocked(promptAnalyticsConfirmation).mockResolvedValueOnce('cancel');
        }
        const { connectTargets } = await import('../connect-orchestrator.js');

        await connectTargets({ ...rest, from: 'Work', import: ['mcp'] } as Parameters<typeof connectTargets>[0]);

        expect(printed()).toContain(FROM_NOTE);
        expect(printed()).toContain(IMPORT_NOTE);
      });

      it('no note when the Desktop route is active', async () => {
        await withFreshDaemon();
        await onMachine('desktop');
        await writers();
        const { connectTargets } = await import('../connect-orchestrator.js');

        await connectTargets({ targets: { claudeDesktop: true }, from: 'Work', import: ['mcp'] });

        expect(printed().some((line) => line.includes('has no effect'))).toBe(false);
        });
      });

    describe('no VS Code, with the real route decision', () => {
      // The decision is the real one (the module is mocked for the rest of the file), so the user's login does not matter.
      async function useRealVsCodeDecision(): Promise<void> {
        const state = await import('../claude-client-config-state.js');
        const actual = await vi.importActual<typeof import('../claude-client-config-state.js')>('../claude-client-config-state.js');
        vi.mocked(state.decideVsCodeRoute).mockImplementation(actual.decideVsCodeRoute);
        vi.mocked(state.decideDesktopRoute).mockResolvedValue('route');
      }

      it.each([
        [false, 'VS Code', 'codemie proxy connect --claude-otlp'],
        [true, 'VS Code Insiders', 'codemie proxy connect --claude-otlp --insiders'],
      ] as const)('insiders %s: the extension is no route target, the confirmation does not name it, the warning follows', async (insiders, host, rerun) => {
        await withFreshDaemon();
        await onMachine('desktop', 'claude');
        const w = await writers();
        const { promptAnalyticsConfirmation } = await import('../prompts/analytics-confirmation.js');
        await useRealVsCodeDecision();
        const { connectTargets } = await import('../connect-orchestrator.js');

        await connectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'], insiders });

        expect(vi.mocked(promptAnalyticsConfirmation).mock.calls[0][0].routedClients).toEqual(['Claude Desktop']);
        expect(printed()).toContain(
          `  VS Code Claude Code extension: ${host} is not installed, so its sessions aren't included in CodeMie analytics. ` +
          `To use the CodeMie proxy instead, install ${host} and run \`${rerun}\`.`);
        expect(printed().some((line) => line.startsWith('✓ VS Code Claude Code extension'))).toBe(false);
        expect(w.writeVsCodeClaudeCodeConfig).not.toHaveBeenCalled();
        expect(w.writeDesktopConfig).toHaveBeenCalled();
        expect(process.exitCode).toBe(0);
      });

      it('declining the confirmation does not report the missing extension as "not routed"', async () => {
        await withFreshDaemon();
        await onMachine('desktop', 'claude');
        await writers();
        const { promptAnalyticsConfirmation } = await import('../prompts/analytics-confirmation.js');
        vi.mocked(promptAnalyticsConfirmation).mockResolvedValueOnce('cancel');
        await useRealVsCodeDecision();
        const { connectTargets } = await import('../connect-orchestrator.js');

        await connectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'] });

        expect(printed()).toContain('Claude Desktop: not routed through the proxy.');
        expect(printed().some((line) => line.includes('VS Code Claude Code extension: not routed'))).toBe(false);
        expect(printed().some((line) => line.includes('Claude Desktop and VS Code Claude Code extension'))).toBe(false);
      });

      it('--vscode-claude-code itself still fails with VS Code missing (no decision consulted)', async () => {
        await withFreshDaemon();
        await onMachine('desktop', 'claude');
        const w = await writers();
        const { ClientNotInstalledError } = await import('@/utils/errors.js');
        vi.mocked(w.writeVsCodeClaudeCodeConfig).mockRejectedValue(new ClientNotInstalledError('not found'));
        await useRealVsCodeDecision();
        const { connectTargets } = await import('../connect-orchestrator.js');

        await connectTargets({ targets: { vscodeClaudeCode: true } });

        expect(printed().some((line) => line.includes('Could not configure the VS Code Claude Code extension'))).toBe(true);
        expect(process.exitCode).toBe(1);
      });
    });

    describe('the route decision of --claude-otlp', () => {
      const EXTENSION_SKIP =
        '✓ VS Code Claude Code extension configured (uses your Claude login; model routing unchanged)';
      const BILLING = '  Its model requests now go through the gateway, not your Claude login.';
      const DESKTOP_PERSONAL_ROUTE_SKIP =
        '  Claude Desktop: still using your personal subscription, so its sessions aren\'t included in CodeMie analytics. ' +
        'To use the CodeMie proxy instead, run `codemie proxy connect --claude-desktop` and restart Claude Desktop.';
      const DESKTOP_OTHER_GATEWAY_ROUTE_SKIP =
        '  Claude Desktop: using another gateway, so its sessions aren\'t included in CodeMie analytics. ' +
        'To use the CodeMie proxy instead, run `codemie proxy connect --claude-desktop` and restart Claude Desktop.';

      async function decisions(vscode: 'route' | 'refresh' | 'skip' | 'skip-other-gateway', desktop: 'route' | 'refresh' | 'skip-other-gateway' | 'skip-unreadable' | 'skip-1p') {
        const state = await import('../claude-client-config-state.js');
        vi.mocked(state.decideVsCodeRoute).mockResolvedValue(vscode);
        vi.mocked(state.decideDesktopRoute).mockResolvedValue(desktop);
        return state;
      }

      it('extension skip: no write, the analytics-on line, and no billing line', async () => {
        await withFreshDaemon();
        await onMachine('desktop', 'vscode', 'claude');
        const w = await writers();
        await decisions('skip', 'route');
        const { connectTargets } = await import('../connect-orchestrator.js');

        await connectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'], yes: true });

        expect(w.writeVsCodeClaudeCodeConfig).not.toHaveBeenCalled();
        expect(printed()).toContain(EXTENSION_SKIP);
        expect(printed().filter((line) => line === BILLING)).toHaveLength(1); // Desktop's only
        expect(printed().some((line) => line.startsWith('Claude Desktop: configured (not installed'))).toBe(false);
        expect(w.writeClaudeCodeOtlpConfig).toHaveBeenCalled();
        expect(process.exitCode).toBe(0);
      });

      it('extension skip: the switch command follows the skip line, after the analytics header of --yes', async () => {
        await withFreshDaemon();
        await onMachine('desktop', 'vscode', 'claude');
        await writers();
        await decisions('skip', 'skip-1p');
        const { connectTargets } = await import('../connect-orchestrator.js');

        await connectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'], yes: true });

        const lines = printed();
        const skip = lines.indexOf(EXTENSION_SKIP);
        expect(lines[skip + 1]).toBe('  To route it through the proxy: codemie proxy connect --vscode-claude-code');
        const header = lines.findIndex((line) => line.startsWith('CodeMie URL:'));
        expect(header).toBeGreaterThanOrEqual(0);
        expect(header).toBeLessThan(skip);
      });

      it('extension on another gateway or key: not written, its own skip line with the switch command', async () => {
        await withFreshDaemon();
        await onMachine('desktop', 'vscode', 'claude');
        const w = await writers();
        await decisions('skip-other-gateway', 'skip-1p');
        const { connectTargets } = await import('../connect-orchestrator.js');

        await connectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'], yes: true });

        expect(w.writeVsCodeClaudeCodeConfig).not.toHaveBeenCalled();
        const lines = printed();
        const skip = lines.indexOf(
          '✓ VS Code Claude Code extension configured (uses another gateway or key; model routing unchanged)');
        expect(skip).toBeGreaterThanOrEqual(0);
        expect(lines[skip + 1]).toBe('  To route it through the proxy: codemie proxy connect --vscode-claude-code');
        expect(lines).not.toContain(EXTENSION_SKIP);
      });

      it('extension route: written, and the billing line follows the configured line', async () => {
        await withFreshDaemon();
        await onMachine('desktop', 'vscode', 'claude');
        const w = await writers();
        await decisions('route', 'skip-1p');
        const { connectTargets } = await import('../connect-orchestrator.js');

        await connectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'], yes: true });

        expect(w.writeVsCodeClaudeCodeConfig).toHaveBeenCalledWith('http://127.0.0.1:4001', 'gk', false);
        const lines = printed();
        const configured = lines.findIndex((line) => line.startsWith('✓ VS Code Claude Code extension configured'));
        expect(configured).toBeGreaterThanOrEqual(0);
        expect(lines[configured + 1]).toBe(BILLING);
        expect(lines).not.toContain(EXTENSION_SKIP);
      });

      it('extension refresh: written, with the way back to the Claude login', async () => {
        await withFreshDaemon();
        await onMachine('desktop', 'vscode', 'claude');
        const w = await writers();
        await decisions('refresh', 'skip-1p');
        const { connectTargets } = await import('../connect-orchestrator.js');

        await connectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'], yes: true });

        expect(w.writeVsCodeClaudeCodeConfig).toHaveBeenCalled();
        const lines = printed();
        const configured = lines.findIndex((line) => line.startsWith('✓ VS Code Claude Code extension configured'));
        expect(configured).toBeGreaterThanOrEqual(0);
        expect(lines[configured + 1]).toBe(BILLING);
        expect(lines[configured + 2]).toBe('  Reload VS Code to apply changes.');
        expect(lines[configured + 3]).toBe('  To use your Claude login instead: codemie proxy disconnect --vscode-claude-code');
      });

      it('extension refresh under --insiders: the way back names --insiders', async () => {
        await withFreshDaemon();
        await onMachine('desktop', 'vscode', 'claude');
        await writers();
        await decisions('refresh', 'skip-1p');
        const { connectTargets } = await import('../connect-orchestrator.js');

        await connectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'], insiders: true, yes: true });

        expect(printed()).toContain(
          '  To use your Claude login instead: codemie proxy disconnect --vscode-claude-code --insiders');
      });

      it('extension refresh whose write fails: no way-back hint is printed', async () => {
        await withFreshDaemon();
        await onMachine('desktop', 'vscode', 'claude');
        const w = await writers();
        vi.mocked(w.writeVsCodeClaudeCodeConfig).mockRejectedValue(new Error('disk full'));
        await decisions('refresh', 'skip-1p');
        const { connectTargets } = await import('../connect-orchestrator.js');

        await connectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'], yes: true });

        expect(printed().some((line) => line.includes('To use your Claude login instead'))).toBe(false);
        expect(process.exitCode).toBe(1);
      });

      it('extension skip under --insiders: the switch command names --insiders', async () => {
        await withFreshDaemon();
        await onMachine('desktop', 'vscode', 'claude');
        await writers();
        await decisions('skip', 'skip-1p');
        const { connectTargets } = await import('../connect-orchestrator.js');

        await connectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'], insiders: true, yes: true });

        expect(printed()).toContain('  To route it through the proxy: codemie proxy connect --vscode-claude-code --insiders');
      });

      it('Desktop route: written, with the billing line after its configured line', async () => {
        await withFreshDaemon();
        await onMachine('desktop', 'vscode', 'claude');
        const w = await writers();
        await decisions('skip', 'route');
        const { connectTargets } = await import('../connect-orchestrator.js');

        await connectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'], yes: true });

        expect(w.writeDesktopConfig).toHaveBeenCalled();
        const lines = printed();
        expect(lines[lines.indexOf('✓ Claude Desktop configured') + 1]).toBe(BILLING);
      });

      it('Desktop refresh: written, with the way back', async () => {
        await withFreshDaemon();
        await onMachine('desktop', 'vscode', 'claude');
        const w = await writers();
        await decisions('skip', 'refresh');
        const { connectTargets } = await import('../connect-orchestrator.js');

        await connectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'], yes: true });

        expect(w.writeDesktopConfig).toHaveBeenCalled();
        expect(printed()).toContain('  To use your Claude login instead: codemie proxy disconnect --claude-desktop');
      });

      it.each([
        ['skip-1p', DESKTOP_PERSONAL_ROUTE_SKIP],
        ['skip-other-gateway', DESKTOP_OTHER_GATEWAY_ROUTE_SKIP],
        ['skip-unreadable', '  Claude Desktop: skipped — its applied profile cannot be read; fix or remove it and run this again.'],
      ] as const)('Desktop %s: not written, skip line, no billing line', async (decision, warning) => {
        await withFreshDaemon();
        await onMachine('desktop', 'vscode', 'claude');
        const w = await writers();
        await decisions('skip', decision);
        const { connectTargets } = await import('../connect-orchestrator.js');

        await connectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'], yes: true });

        expect(w.writeDesktopConfig).not.toHaveBeenCalled();
        expect(printed()).toContain(warning);
        expect(printed().some((line) => line.includes('Its model requests now'))).toBe(false);
      });

      it('Desktop skip-unreadable: the skip line names the file that cannot be read', async () => {
        await withFreshDaemon();
        await onMachine('desktop', 'vscode', 'claude');
        await writers();
        const state = await decisions('skip', 'skip-unreadable');
        vi.mocked(state.unreadableDesktopConfigPath).mockResolvedValue('/mock/Claude-3p/configLibrary/cfg-1.json');
        const { connectTargets } = await import('../connect-orchestrator.js');

        await connectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'], yes: true });

        expect(printed()).toContain('  Claude Desktop: skipped — /mock/Claude-3p/configLibrary/cfg-1.json cannot be read; fix or remove it and run this again.');
      });

      it('a skipped Desktop under a profile with no CodeMie URL is not a failure', async () => {
        await withFreshDaemon();
        await setupHappyMocks({ codeMieUrl: undefined });
        await onMachine('desktop', 'vscode', 'claude');
        const w = await writers();
        await decisions('skip', 'skip-1p');
        const { connectTargets } = await import('../connect-orchestrator.js');

        await connectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'], yes: true });

        expect(w.writeDesktopConfig).not.toHaveBeenCalled();
        expect(printed().some((line) => line.includes('Selected profile is missing CodeMie URL'))).toBe(false);
        expect(process.exitCode).toBe(0);
      });

      it('explicit --vscode-claude-code and --claude-desktop: no decision consulted, both routed, two billing lines', async () => {
        await withFreshDaemon();
        await onMachine('desktop', 'vscode', 'claude');
        const w = await writers();
        const state = await decisions('skip', 'skip-1p');
        const { connectTargets } = await import('../connect-orchestrator.js');

        await connectTargets({
          targets: CLAUDE,
          aggregates: ['claude-otlp'],
          explicitRoutes: { claudeDesktop: true, vscodeClaudeCode: true },
          yes: true,
        });

        expect(state.decideVsCodeRoute).not.toHaveBeenCalled();
        expect(state.decideDesktopRoute).not.toHaveBeenCalled();
        expect(w.writeDesktopConfig).toHaveBeenCalled();
        expect(w.writeVsCodeClaudeCodeConfig).toHaveBeenCalled();
        expect(printed().filter((line) => line === BILLING)).toHaveLength(2);
      });

      it('the vendor flags alone route and print the billing line without any decision', async () => {
        await withFreshDaemon();
        const w = await writers();
        const state = await decisions('skip', 'skip-1p');
        const { connectTargets } = await import('../connect-orchestrator.js');

        await connectTargets({ targets: { vscodeClaudeCode: true } });

        expect(state.decideVsCodeRoute).not.toHaveBeenCalled();
        expect(w.writeVsCodeClaudeCodeConfig).toHaveBeenCalled();
        expect(printed()).toContain(BILLING);
      });

      it('a client that is not installed or whose write failed gets no billing line', async () => {
        await withFreshDaemon();
        await onMachine('desktop', 'vscode', 'claude');
        const w = await writers();
        await decisions('route', 'route');
        const { ClientNotInstalledError } = await import('@/utils/errors.js');
        vi.mocked(w.writeVsCodeClaudeCodeConfig).mockRejectedValue(new ClientNotInstalledError('not found'));
        vi.mocked(w.writeDesktopConfig).mockRejectedValue(new Error('disk full'));
        const { connectTargets } = await import('../connect-orchestrator.js');

        await connectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'], yes: true });

        expect(printed().some((line) => line.includes('Its model requests now'))).toBe(false);
      });

      it.each([
        ['route', 'skip-1p', ['VS Code Claude Code extension']],
        ['skip', 'route', ['Claude Desktop']],
        ['refresh', 'route', ['VS Code Claude Code extension', 'Claude Desktop']],
        ['skip', 'skip-other-gateway', []],
      ] as const)('the confirmation of vscode=%s desktop=%s names %j', async (vscode, desktop, expected) => {
        await withFreshDaemon();
        await onMachine('desktop', 'vscode', 'claude');
        await writers();
        await decisions(vscode, desktop);
        const { promptAnalyticsConfirmation } = await import('../prompts/analytics-confirmation.js');
        const { connectTargets } = await import('../connect-orchestrator.js');

        await connectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'] });

        expect(promptAnalyticsConfirmation).toHaveBeenCalledTimes(1);
        expect(vi.mocked(promptAnalyticsConfirmation).mock.calls[0][0].routedClients).toEqual(expected);
      });

      it('--claude-code-otlp alone prints nothing about billing and consults no decision', async () => {
        await withFreshDaemon();
        const w = await writers();
        const state = await decisions('route', 'route');
        const { connectTargets } = await import('../connect-orchestrator.js');

        await connectTargets({ targets: { claudeCodeOtlp: true }, yes: true });

        expect(w.writeClaudeCodeOtlpConfig).toHaveBeenCalled();
        expect(state.decideVsCodeRoute).not.toHaveBeenCalled();
        expect(state.decideDesktopRoute).not.toHaveBeenCalled();
        expect(printed().some((line) => line.includes('Its model requests now'))).toBe(false);
      });
    });

    it('--vscode-claude-code by its own flag with no VS Code: still a failure, exit 1', async () => {
      await withFreshDaemon();
      const w = await writers();
      const { ClientNotInstalledError } = await import('@/utils/errors.js');
      vi.mocked(w.writeVsCodeClaudeCodeConfig).mockRejectedValue(
        new ClientNotInstalledError('VS Code user data directory was not found at /x/Code.'));
      const { connectTargets } = await import('../connect-orchestrator.js');

      await connectTargets({ targets: { vscodeClaudeCode: true } });

      expect(printed()).toContain('✗ VS Code Claude Code extension — VS Code user data directory was not found at /x/Code.');
      expect(printed().some((line) => line.includes('skipped'))).toBe(false);
      expect(process.exitCode).toBe(1);
    });

    it('--copilot-otlp with Copilot CLI not found: its config is written and it reads configured, not installed yet', async () => {
      await withFreshDaemon();
      await onMachine('vscode');
      const w = await writers();
      const { connectTargets } = await import('../connect-orchestrator.js');

      await connectTargets({ targets: COPILOT, aggregates: ['copilot-otlp'] });

      expect(w.writeCopilotChatOtlpConfig).toHaveBeenCalled();
      expect(w.writeCopilotCliOtlpConfig).toHaveBeenCalled();
      expect(printed()).toContain('  Copilot CLI: configured (not installed yet — takes effect once installed)');
      expect(printed().some((line) => line.startsWith('Copilot Chat: configured (not installed'))).toBe(false);
      expect(process.exitCode).toBe(0);
    });

    it.each([
      [['claude-otlp'] as const, CLAUDE, '--claude-otlp'],
      [['claude-otlp', 'copilot-otlp'] as const, { ...CLAUDE, ...COPILOT }, '--claude-otlp --copilot-otlp'],
    ])('no member of %j found: every writer runs, each client reads configured, not installed yet', async (aggregates, targets, flags) => {
      await withFreshDaemon();
      await onMachine();
      const w = await writers();
      const { connectTargets } = await import('../connect-orchestrator.js');

      await connectTargets({ targets, aggregates, yes: true });

      expect(printed().some((line) => line.includes('Nothing was connected'))).toBe(false);
      for (const [name, writer] of Object.entries(w)) {
        if (name.startsWith('writeCopilot') && !flags.includes('copilot')) continue;
        expect(writer, name).toHaveBeenCalled();
      }
      for (const label of ['Claude Desktop', 'VS Code Claude Code extension', 'Claude Code']) {
        expect(printed()).toContain(`  ${label}: configured (not installed yet — takes effect once installed)`);
      }
      expect(process.exitCode).toBe(0);
    });

    it('a member found whose writer fails: its failure line and exit code 1, the others written and recorded', async () => {
      await withFreshDaemon();
      await onMachine('desktop', 'vscode', 'claude');
      const w = await writers();
      vi.mocked(w.writeVsCodeClaudeCodeConfig).mockRejectedValue(new Error('settings.json is read-only'));
      const { writeConnectionRecord } = await import('../daemon-manager.js');
      const { connectTargets } = await import('../connect-orchestrator.js');

      await connectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'], yes: true });

      expect(printed()).toContain('✗ VS Code Claude Code extension — settings.json is read-only');
      expect(process.exitCode).toBe(1);
      expect(w.writeDesktopConfig).toHaveBeenCalled();
      expect(w.writeClaudeCodeOtlpConfig).toHaveBeenCalled();
      expect(writeConnectionRecord).toHaveBeenCalledWith(expect.anything(), 'p', { port: 4001, profileDir: null });
    });

    it('no terminal and no --yes with Claude Code found: refused before the daemon, naming --claude-otlp', async () => {
      await withFreshDaemon();
      await onMachine('desktop', 'claude');
      await writers();
      const { spawnDaemon } = await import('../daemon-manager.js');
      const { isNonInteractiveEnvironment } = await import('@/utils/interactive.js');
      vi.mocked(isNonInteractiveEnvironment).mockReturnValueOnce(true);
      const { connectTargets } = await import('../connect-orchestrator.js');

      await expect(connectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'] })).rejects.toThrow('process.exit:1');

      expect(console.error).toHaveBeenCalledWith(expect.stringContaining('codemie proxy connect --claude-otlp --yes'));
      expect(spawnDaemon).not.toHaveBeenCalled();
    });

    it('no terminal and no --yes with Claude Code not found: still refused, since its settings are written', async () => {
      await withFreshDaemon();
      await onMachine('desktop');
      await writers();
      const { spawnDaemon } = await import('../daemon-manager.js');
      const { isNonInteractiveEnvironment } = await import('@/utils/interactive.js');
      vi.mocked(isNonInteractiveEnvironment).mockReturnValueOnce(true);
      const { connectTargets } = await import('../connect-orchestrator.js');

      await expect(connectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'] })).rejects.toThrow('process.exit:1');

      expect(console.error).toHaveBeenCalledWith(expect.stringContaining('codemie proxy connect --claude-otlp --yes'));
      expect(spawnDaemon).not.toHaveBeenCalled();
    });

    it('the confirmation declined: nothing the aggregate set is written, and the run ends', async () => {
      await withFreshDaemon();
      await onMachine('desktop', 'vscode', 'claude');
      const w = await writers();
      const { promptAnalyticsConfirmation } = await import('../prompts/analytics-confirmation.js');
      vi.mocked(promptAnalyticsConfirmation).mockResolvedValueOnce('cancel');
      const { spawnDaemon } = await import('../daemon-manager.js');
      const { connectTargets } = await import('../connect-orchestrator.js');

      await connectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'] });

      expect(w.writeClaudeCodeOtlpConfig).not.toHaveBeenCalled();
      expect(w.writeDesktopConfig).not.toHaveBeenCalled();
      expect(w.writeVsCodeClaudeCodeConfig).not.toHaveBeenCalled();
      expect(spawnDaemon).not.toHaveBeenCalled();
      expect(printed()).toContain('Claude Desktop and VS Code Claude Code extension: not routed through the proxy.');
    });

    it('the confirmation declined, a client typed by its own flag: only that client is routed', async () => {
      await withFreshDaemon();
      await onMachine('desktop', 'vscode', 'claude');
      const w = await writers();
      const { promptAnalyticsConfirmation } = await import('../prompts/analytics-confirmation.js');
      vi.mocked(promptAnalyticsConfirmation).mockResolvedValueOnce('cancel');
      const { connectTargets } = await import('../connect-orchestrator.js');

      await connectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'], explicitRoutes: { claudeDesktop: true } });

      expect(w.writeClaudeCodeOtlpConfig).not.toHaveBeenCalled();
      expect(w.writeVsCodeClaudeCodeConfig).not.toHaveBeenCalled();
      expect(w.writeDesktopConfig).toHaveBeenCalled();
      expect(printed()).toContain('VS Code Claude Code extension: not routed through the proxy.');
    });

    describe('the --claude-otlp app-routing deprecation notice', () => {
      const run = async (options: Partial<ConnectOptions>): Promise<string> => {
        await withFreshDaemon();
        await onMachine('desktop', 'vscode', 'claude');
        await writers();
        const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
        const { connectTargets } = await import('../connect-orchestrator.js');
        try {
          await connectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'], yes: true, ...options });
          return stderr.mock.calls.map(([m]) => stripAnsi(String(m))).join('');
        } finally {
          stderr.mockRestore();
        }
      };

      it('routing Desktop and the extension prints one Deprecated line naming both flags', async () => {
        const err = await run({});

        const lines = err.split('\n').filter((l) => l.startsWith('Deprecated:') && l.includes('--claude-otlp routing'));
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain('--claude-desktop');
        expect(lines[0]).toContain('--vscode-claude-code');
      });

      it('both apps typed by their own flags: no notice', async () => {
        const err = await run({ explicitRoutes: { claudeDesktop: true, vscodeClaudeCode: true } });

        expect(err).not.toContain('--claude-otlp routing');
      });

      it('the analytics confirmation declined: no app is routed, no notice', async () => {
        const { promptAnalyticsConfirmation } = await import('../prompts/analytics-confirmation.js');
        vi.mocked(promptAnalyticsConfirmation).mockResolvedValueOnce('cancel');

        const err = await run({ yes: false });

        expect(err).not.toContain('--claude-otlp routing');
      });
    });

    it('--copilot-otlp with no scope keeps the lists; with scope user it resets them', async () => {
      await withFreshDaemon();
      await onMachine('vscode', 'copilot');
      const w = await writers();
      const { connectTargets } = await import('../connect-orchestrator.js');

      await connectTargets({ targets: COPILOT, aggregates: ['copilot-otlp'] });

      expect(w.writeCopilotChatOtlpConfig).toHaveBeenCalledWith({ scope: undefined, keepProjectList: true });
      expect(w.writeCopilotCliOtlpConfig).toHaveBeenCalledWith({ scope: undefined, keepProjectList: true });

      vi.mocked(w.writeCopilotChatOtlpConfig).mockClear();
      vi.mocked(w.writeCopilotCliOtlpConfig).mockClear();
      await connectTargets({ targets: COPILOT, aggregates: ['copilot-otlp'], scope: 'user' });

      expect(vi.mocked(w.writeCopilotChatOtlpConfig).mock.calls[0][0]).toEqual({ scope: 'user', keepProjectList: undefined });
      expect(vi.mocked(w.writeCopilotCliOtlpConfig).mock.calls[0][0]).toEqual({ scope: 'user', keepProjectList: undefined });
    });

    it('a Copilot CLI target by its own flag beside --claude-otlp is connected as today', async () => {
      await withFreshDaemon();
      await onMachine('desktop', 'vscode', 'claude');
      const w = await writers();
      const { connectTargets } = await import('../connect-orchestrator.js');

      await connectTargets({ targets: { ...CLAUDE, copilotCliOtlp: true }, aggregates: ['claude-otlp'], yes: true });

      expect(vi.mocked(w.writeCopilotCliOtlpConfig).mock.calls[0][0]).toEqual({ scope: 'user', keepProjectList: undefined });
    });

    it('omp beside --claude-otlp with no Claude member found: omp runs, no nothing-connected line', async () => {
      await withFreshDaemon();
      await onMachine();
      const { writeOmpExtension } = await import('../connectors/omp.js');
      vi.mocked(writeOmpExtension).mockResolvedValue({ path: '/omp/codemie-models.js', changed: true });
      const { connectTargets } = await import('../connect-orchestrator.js');

      await connectTargets({ targets: { ...CLAUDE, omp: true }, aggregates: ['claude-otlp'], yes: true });

      expect(writeOmpExtension).toHaveBeenCalled();
      expect(printed().some((line) => line.includes('Nothing was connected'))).toBe(false);
    });

    it('--claude-otlp --insiders with the extension not found prints no --insiders note', async () => {
      await withFreshDaemon();
      await onMachine('desktop', 'claude');
      await writers();
      const { connectTargets } = await import('../connect-orchestrator.js');

      await connectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'], insiders: true, yes: true });

      expect(printed().some((line) => line.includes('--insiders has no effect'))).toBe(false);
    });

    it('the same aggregate connect twice: the same writers with the same arguments, no exit code', async () => {
      await withFreshDaemon();
      await onMachine('desktop', 'vscode', 'claude');
      const w = await writers();
      const { connectTargets } = await import('../connect-orchestrator.js');
      const calls = () => [w.writeDesktopConfig, w.writeVsCodeClaudeCodeConfig, w.writeClaudeCodeOtlpConfig]
        .map((writer) => vi.mocked(writer).mock.calls.at(-1));

      await connectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'], yes: true });
      const first = calls();
      await connectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'], yes: true });

      expect(calls()).toEqual(first);
      expect(first.every(Boolean)).toBe(true);
      expect(process.exitCode).toBe(0);
    });

    it('a member whose lookup rejected counts as found and is written', async () => {
      await withFreshDaemon();
      await onMachine('desktop', 'vscode');
      const w = await writers();
      const { getCommandPath } = await import('@/utils/processes.js');
      vi.mocked(getCommandPath).mockImplementation(async (command) => {
        if (command === 'copilot') throw new Error('which failed');
        return null;
      });
      const { connectTargets } = await import('../connect-orchestrator.js');

      await connectTargets({ targets: COPILOT, aggregates: ['copilot-otlp'] });

      expect(w.writeCopilotCliOtlpConfig).toHaveBeenCalled();
    });

    const MISSING_URL_LINE = '✗ Claude Desktop — Selected profile is missing CodeMie URL. Set it up again — run: codemie setup or codemie profile login';

    it('--claude-otlp, a profile with no CodeMie URL: Claude Desktop fails alone, Claude Code written, exit code 1', async () => {
      await withFreshDaemon();
      await setupHappyMocks({ codeMieUrl: undefined });
      await onMachine('desktop', 'claude');
      const w = await writers();
      const { connectTargets } = await import('../connect-orchestrator.js');

      await connectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'], yes: true });

      expect(w.writeClaudeCodeOtlpConfig).toHaveBeenCalled();
      expect(w.writeDesktopConfig).not.toHaveBeenCalled();
      expect(printed()).toContain(MISSING_URL_LINE);
      expect(process.exitCode).toBe(1);
    });

    it('--claude-otlp, a profile with no CodeMie URL, only Claude Desktop found: Desktop fails, the others configured', async () => {
      await withFreshDaemon();
      await setupHappyMocks({ codeMieUrl: undefined });
      await onMachine('desktop');
      const w = await writers();
      const { connectTargets } = await import('../connect-orchestrator.js');

      await connectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'], yes: true });

      expect(printed()).toContain(MISSING_URL_LINE);
      expect(w.writeDesktopConfig).not.toHaveBeenCalled();
      expect(w.writeVsCodeClaudeCodeConfig).toHaveBeenCalled();
      expect(w.writeClaudeCodeOtlpConfig).toHaveBeenCalled();
      expect(printed()).toContain('  Claude Code: configured (not installed yet — takes effect once installed)');
      expect(printed().some((line) => line.startsWith('Claude Desktop: configured'))).toBe(false);
      expect(process.exitCode).toBe(1);
    });

    it('--claude-desktop alone, a profile with no CodeMie URL: refused', async () => {
      await withFreshDaemon();
      await setupHappyMocks({ codeMieUrl: undefined });
      const w = await writers();
      const { connectTargets } = await import('../connect-orchestrator.js');

      await expect(connectTargets({ targets: { claudeDesktop: true } })).rejects.toThrow('process.exit:1');

      expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Selected profile is missing CodeMie URL'));
      expect(w.writeDesktopConfig).not.toHaveBeenCalled();
    });

    it('--claude-otlp --yes, an invalid stored project list, no --overwrite: Claude Code analytics fails alone', async () => {
      await withFreshDaemon();
      await onMachine('desktop', 'vscode', 'claude');
      const w = await writers();
      const { readAllowlistState } = await import('@/agents/plugins/claude-code-otlp/claude-code-otlp.allowlist.js');
      vi.mocked(readAllowlistState).mockResolvedValueOnce({ kind: 'invalid' });
      const { connectTargets } = await import('../connect-orchestrator.js');

      await connectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'], yes: true });

      expect(w.writeDesktopConfig).toHaveBeenCalled();
      expect(w.writeVsCodeClaudeCodeConfig).toHaveBeenCalled();
      expect(w.writeClaudeCodeOtlpConfig).not.toHaveBeenCalled();
      expect(printed()).toContain(
        '✗ Claude Code Analytics — Claude Code settings contain an invalid CODEMIE_ANALYTICS_PROJECT_FILTER value. ' +
        'Fix it manually or re-run with --overwrite to discard it.',
      );
      expect(process.exitCode).toBe(1);
    });

    it('--claude-otlp, an invalid stored project list, no --yes: the profile named, the prompt never opened', async () => {
      await withFreshDaemon();
      await onMachine('desktop', 'vscode', 'claude');
      const w = await writers();
      const { readAllowlistState } = await import('@/agents/plugins/claude-code-otlp/claude-code-otlp.allowlist.js');
      vi.mocked(readAllowlistState).mockResolvedValueOnce({ kind: 'invalid' });
      const { promptAnalyticsConfirmation } = await import('../prompts/analytics-confirmation.js');
      const { connectTargets } = await import('../connect-orchestrator.js');

      await connectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'] });

      expect(printed().filter((line) => line.startsWith('Using profile:'))).toEqual(['Using profile: p']);
      expect(printed()).toContain(
        '✗ Claude Code Analytics — Claude Code settings contain an invalid CODEMIE_ANALYTICS_PROJECT_FILTER value. ' +
        'Fix it manually or re-run with --overwrite to discard it.',
      );
      expect(w.writeDesktopConfig).toHaveBeenCalled();
      expect(w.writeVsCodeClaudeCodeConfig).toHaveBeenCalled();
      expect(w.writeClaudeCodeOtlpConfig).not.toHaveBeenCalled();
      expect(promptAnalyticsConfirmation).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });

    it('--claude-otlp --yes, an invalid stored project list, only Claude Code found: it fails, the others configured', async () => {
      await withFreshDaemon();
      await onMachine('claude');
      const w = await writers();
      const { readAllowlistState } = await import('@/agents/plugins/claude-code-otlp/claude-code-otlp.allowlist.js');
      vi.mocked(readAllowlistState).mockResolvedValueOnce({ kind: 'invalid' });
      const { connectTargets } = await import('../connect-orchestrator.js');

      await connectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'], yes: true });

      expect(printed()).toContain(
        '✗ Claude Code Analytics — Claude Code settings contain an invalid CODEMIE_ANALYTICS_PROJECT_FILTER value. ' +
        'Fix it manually or re-run with --overwrite to discard it.',
      );
      expect(process.exitCode).toBe(1);
      expect(w.writeClaudeCodeOtlpConfig).not.toHaveBeenCalled();
      expect(w.writeDesktopConfig).toHaveBeenCalled();
      expect(w.writeVsCodeClaudeCodeConfig).toHaveBeenCalled();
    });

    it('--claude-otlp --yes, no CodeMie URL, the SSO check fails: the Desktop line, then the SSO error', async () => {
      await withFreshDaemon();
      await setupHappyMocks({ codeMieUrl: undefined });
      storedCookies.mockResolvedValue(null);
      await onMachine('desktop', 'claude');
      await writers();
      const { connectTargets } = await import('../connect-orchestrator.js');

      await expect(connectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'], yes: true }))
        .rejects.toThrow('process.exit:1');

      const logs = console_.log().mock;
      const failure = logs.calls.findIndex(([message]) => stripAnsi(String(message)) === MISSING_URL_LINE);
      expect(failure).toBeGreaterThan(-1);
      const errors = vi.mocked(console.error).mock;
      const ssoError = errors.calls.findIndex(([message]) =>
        stripAnsi(String(message)).startsWith("✗ No active CodeMie session for profile 'p'."));
      expect(ssoError).toBeGreaterThan(-1);
      expect(logs.invocationCallOrder[failure]).toBeLessThan(errors.invocationCallOrder[ssoError]);
    });

    it('--claude-otlp --yes, an invalid stored project list, the daemon start throws: the analytics line, then the error', async () => {
      await withFreshDaemon();
      await onMachine('desktop', 'claude');
      await writers();
      const { readAllowlistState } = await import('@/agents/plugins/claude-code-otlp/claude-code-otlp.allowlist.js');
      vi.mocked(readAllowlistState).mockResolvedValueOnce({ kind: 'invalid' });
      const { spawnDaemon } = await import('../daemon-manager.js');
      vi.mocked(spawnDaemon).mockRejectedValue(new Error('Daemon failed to start within 5 seconds'));
      const { connectTargets } = await import('../connect-orchestrator.js');

      await expect(connectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'], yes: true }))
        .rejects.toThrow('process.exit:1');

      const logs = console_.log().mock;
      const failure = logs.calls.findIndex(([message]) => stripAnsi(String(message)).startsWith('✗ Claude Code Analytics — '));
      expect(failure).toBeGreaterThan(-1);
      const errors = vi.mocked(console.error).mock;
      const daemonError = errors.calls.findIndex(([message]) => String(message).includes('Daemon failed to start within 5 seconds'));
      expect(daemonError).toBeGreaterThan(-1);
      expect(logs.invocationCallOrder[failure]).toBeLessThan(errors.invocationCallOrder[daemonError]);
    });

    it('--claude-otlp with a profile that is not SSO-backed: the remedy repeats --claude-otlp, no member flag', async () => {
      await setupHappyMocks();
      await onMachine('desktop', 'vscode', 'claude');
      const { ConfigLoader } = await import('../../../../utils/config.js');
      const { ProviderRegistry } = await import('../../../../providers/index.js');
      vi.mocked(ConfigLoader.listProfiles).mockResolvedValue([]);
      vi.mocked(ProviderRegistry.getProvider).mockReturnValue({ name: 'openai', authType: 'api-key' } as ReturnType<typeof ProviderRegistry.getProvider>);
      const { connectTargets } = await import('../connect-orchestrator.js');

      await expect(connectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'], profile: 'plain', yes: true }))
        .rejects.toThrow('process.exit:1');

      const remedy = vi.mocked(console.error).mock.calls.map(([message]) => stripAnsi(String(message)))
        .find((message) => message.includes('not SSO-backed'));
      expect(remedy).toContain('codemie proxy connect --claude-otlp --profile <name>');
      for (const flag of ['--claude-desktop', '--vscode-claude-code', '--claude-code-otlp']) expect(remedy).not.toContain(flag);
    });

    it('--claude-otlp, no CodeMie URL, the confirmation declined: the Desktop line, exit code 1, nothing written', async () => {
      await withFreshDaemon();
      await setupHappyMocks({ codeMieUrl: undefined });
      await onMachine('desktop', 'claude');
      const w = await writers();
      const { promptAnalyticsConfirmation } = await import('../prompts/analytics-confirmation.js');
      vi.mocked(promptAnalyticsConfirmation).mockResolvedValueOnce('cancel');
      const { connectTargets } = await import('../connect-orchestrator.js');

      await connectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'] });

      expect(printed()).toContain(MISSING_URL_LINE);
      expect(process.exitCode).toBe(1);
      expect(w.writeDesktopConfig).not.toHaveBeenCalled();
      expect(w.writeClaudeCodeOtlpConfig).not.toHaveBeenCalled();
      expect(w.writeVsCodeClaudeCodeConfig).not.toHaveBeenCalled();
    });

    it('--claude-otlp, the CodeMie hooks in place and no application found: the writers run again', async () => {
      await withFreshDaemon();
      await onMachine();
      const w = await writers();
      const settingsPath = join(clientHome, '.claude', 'settings.json');
      await mkdir(dirname(settingsPath), { recursive: true });
      await writeFile(settingsPath, JSON.stringify({
        hooks: { SessionStart: [{ matcher: '', hooks: [{ type: 'command', command: 'codemie hook --agent claude-code-otlp' }] }] },
      }));
      const { getClaudeSettingsPath } = await import('@/agents/plugins/claude-code-otlp/claude-code-otlp.allowlist.js');
      vi.mocked(getClaudeSettingsPath).mockReturnValue(settingsPath);
      const { hasClaudeCodeOtlpHooks } = await import('../connectors/claude-code-otlp.js');
      const { connectTargets } = await import('../connect-orchestrator.js');

      try {
        expect(await hasClaudeCodeOtlpHooks()).toBe(true);
        await connectTargets({ targets: CLAUDE, aggregates: ['claude-otlp'], yes: true });
      } finally {
        vi.mocked(getClaudeSettingsPath).mockReset();
      }

      expect(printed().some((line) => line.includes('Nothing was connected'))).toBe(false);
      expect(w.writeClaudeCodeOtlpConfig).toHaveBeenCalled();
      expect(w.writeDesktopConfig).toHaveBeenCalled();
      expect(process.exitCode).toBe(0);
    });

    it('a connect with no aggregate runs no lookup: --vscode-claude-code alone with no VS Code directory is written', async () => {
      await withFreshDaemon();
      await onMachine();
      const w = await writers();
      const { getClaudeDesktopAppCandidates } = await import('@/telemetry/clients/claude-desktop/claude-desktop.paths.js');
      const { getCommandPath } = await import('@/utils/processes.js');
      const { connectTargets } = await import('../connect-orchestrator.js');

      await connectTargets({ targets: { vscodeClaudeCode: true } });

      expect(w.writeVsCodeClaudeCodeConfig).toHaveBeenCalledWith('http://127.0.0.1:4001', 'gk', false);
      expect(getClaudeDesktopAppCandidates).not.toHaveBeenCalled();
      expect(vi.mocked(getCommandPath).mock.calls.map((call) => call[0])).not.toContain('claude');
    });
  });
});

describe('connectTargets — the other clients moved off the shared key', () => {
  let console_: ReturnType<typeof spyConsole>;
  const recordPath = (): string => join(clientHome, 'proxy-connection.json');
  const vscodeSettingsPath = async (): Promise<string> => {
    const { getVsCodeProductDir } = await import('../connectors/vscode.js');
    return join(getVsCodeProductDir(false), 'User', 'settings.json');
  };
  const codexConfigPath = (): string => join(clientHome, '.codex', 'config.toml');

  async function writeAt(path: string, text: string): Promise<void> {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text);
  }

  const vscodeSettings = (token: string, port = 4001): string => JSON.stringify({ 'claudeCode.environmentVariables': [
    { name: 'ANTHROPIC_BASE_URL', value: `http://127.0.0.1:${port}` },
    { name: 'ANTHROPIC_AUTH_TOKEN', value: token },
  ] }, null, '\t');

  const codexConfig = (authorization: string, port = 4001): string => [
    '# >>> codemie proxy connect (codex-desktop) header - managed block, do not edit',
    'model_provider = "codemie"',
    'model = "gpt-5.4"',
    '# <<< codemie proxy connect (codex-desktop) header',
    '',
    '# >>> codemie proxy connect (codex-desktop) provider - managed block, do not edit',
    '[model_providers.codemie]',
    'name = "CodeMie"',
    `base_url = "http://127.0.0.1:${port}/v1"`,
    'wire_api = "responses"',
    '[model_providers.codemie.http_headers]',
    `Authorization = "${authorization}"`,
    '# <<< codemie proxy connect (codex-desktop) provider',
    '',
  ].join('\n');

  const desktopEntryPath = async (): Promise<string> => {
    const { getClaudeDesktopBaseDir } = await import('@/telemetry/clients/claude-desktop/claude-desktop.paths.js');
    return join(getClaudeDesktopBaseDir(), 'configLibrary', 'cfg.json');
  };

  const desktopEntry = (apiKey: string, port = 4001): string => JSON.stringify({
    inferenceProvider: 'gateway',
    inferenceGatewayBaseUrl: `http://127.0.0.1:${port}`,
    inferenceGatewayApiKey: apiKey,
  });

  async function writeDesktopGatewayConfig(apiKey: string, port = 4001): Promise<void> {
    const entryPath = await desktopEntryPath();
    await writeAt(join(dirname(entryPath), '_meta.json'), JSON.stringify({ appliedId: 'cfg' }));
    await writeAt(entryPath, desktopEntry(apiKey, port));
  }

  async function readDesktopKey(): Promise<unknown> {
    return (JSON.parse(await readFile(await desktopEntryPath(), 'utf-8')) as Record<string, unknown>).inferenceGatewayApiKey;
  }

  /** Desktop's config library the user cannot write, so its applied entry cannot be replaced; given back writable for the cleanup. */
  async function readOnlyDesktopLibrary(fn: () => Promise<void>): Promise<void> {
    await chmod(dirname(await desktopEntryPath()), 0o555);
    try {
      await fn();
    } finally {
      await chmod(dirname(await desktopEntryPath()), 0o755);
    }
  }

  const DESKTOP_MOVED = '✓ Claude Desktop moved to its own key — Restart Claude Desktop to apply changes.';

  async function writeByokConfig(): Promise<void> {
    const { getVsCodeProductDir } = await import('../connectors/vscode.js');
    await writeAt(join(getVsCodeProductDir(false), 'User', 'chatLanguageModels.json'), JSON.stringify([{
      name: 'CodeMie',
      vendor: 'customendpoint',
      models: [{ id: 'claude-sonnet-4-6', url: 'http://127.0.0.1:4001/v1/chat/completions' }],
    }]));
  }

  async function installOmpExtension(): Promise<void> {
    await writeAt(join(clientHome, '.omp', 'agent', 'extensions', 'codemie-models.js'), '// codemie-managed: 0.16.0\n');
  }

  const record = (identity: Record<string, string>): Record<string, unknown> => ({
    version: 1,
    profile: 'p',
    port: 4001,
    ...identity,
    updatedAt: '2026-11-17T00:00:00.000Z',
  });

  async function readRecord(): Promise<Record<string, unknown>> {
    return JSON.parse(await readFile(recordPath(), 'utf-8')) as Record<string, unknown>;
  }

  const printed = (): string[] => vi.mocked(console_.log()).mock.calls.map((call) => stripAnsi(String(call[0])));

  /** A Codex config directory the user cannot write into; given back writable for the cleanup. */
  async function readOnlyCodexDir(fn: () => Promise<void>): Promise<void> {
    await chmod(dirname(codexConfigPath()), 0o555);
    try {
      await fn();
    } finally {
      await chmod(dirname(codexConfigPath()), 0o755);
    }
  }

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.stubEnv('CODEMIE_HOME', clientHome);
    process.exitCode = 0;
    console_ = spyConsole();
    await setupHappyMocks();
    const daemon = await import('../daemon-manager.js');
    const spawner = await import('../daemon-manager.js');
    const actual = await vi.importActual<typeof import('../daemon-manager.js')>('../daemon-manager.js');
    const spawned = daemonState({ syncCodeMieUrl: 'https://x.example.com' }) as Awaited<ReturnType<typeof spawner.spawnDaemon>>;
    vi.mocked(daemon.checkStatus).mockResolvedValue({ running: false, state: null });
    vi.mocked(spawner.spawnDaemon).mockResolvedValue(spawned);
    vi.mocked(daemon.readState).mockResolvedValue(spawned);
    vi.mocked(daemon.writeConnectionRecord).mockResolvedValue(true);
    vi.mocked(daemon.readConnectionRecord).mockImplementation(() => actual.readConnectionRecord(recordPath()));
    vi.mocked(daemon.clearLegacyClientIdentity).mockImplementation(() => actual.clearLegacyClientIdentity(recordPath()));
    vi.mocked(daemon.hasLegacyClientIdentity).mockImplementation(() => actual.hasLegacyClientIdentity(recordPath()));
    const { connectDesktop: writeDesktopConfig } = await import('../connectors/desktop-connect.js');
    vi.mocked(writeDesktopConfig).mockResolvedValue({ status: 'applied', profileId: 'p', configPath: '/desktop/config.json', listing: [], report: ['Restart Claude Desktop to apply changes.'], warnings: [] });
    const { writeOmpExtension } = await import('../connectors/omp.js');
    vi.mocked(writeOmpExtension).mockResolvedValue({ path: '/omp/codemie-models.js', changed: true });
    // The Codex connect lists its models through the proxy.
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify([
      { deployment_name: 'gpt-5.4', base_name: 'gpt-5.4', label: 'GPT 5.4', enabled: true },
    ]))));
  });

  afterEach(async () => {
    console_.restore();
    process.exitCode = 0;
    vi.unstubAllGlobals();
    const daemon = await import('../daemon-manager.js');
    vi.mocked(daemon.readConnectionRecord).mockReset();
    vi.mocked(daemon.clearLegacyClientIdentity).mockReset();
    vi.mocked(daemon.hasLegacyClientIdentity).mockReset();
  });

  async function connect(targets: ConnectOptions['targets'], overwrite = false): Promise<void> {
    const { connectTargets } = await import('../connect-orchestrator.js');
    await connectTargets({ targets, overwrite });
  }

  it('--claude-desktop moves Codex and the VS Code Claude Code extension to their named keys, each named with its hint', async () => {
    await writeAt(codexConfigPath(), codexConfig('Bearer gk'));
    await writeAt(await vscodeSettingsPath(), vscodeSettings('gk'));

    await connect({ claudeDesktop: true });

    expect(await readFile(codexConfigPath(), 'utf-8')).toBe(codexConfig('Bearer gk.codex-desktop'));
    expect(await readFile(await vscodeSettingsPath(), 'utf-8')).toBe(vscodeSettings('gk.vscode-claude-code'));
    expect(printed()).toEqual(expect.arrayContaining([
      '✓ VS Code Claude Code extension moved to its own key — Reload VS Code to apply changes.',
      '✓ Codex desktop moved to its own key — Quit and reopen the ChatGPT desktop app to apply the change.',
    ]));
    expect(process.exitCode).toBe(0);
  });

  it('--claude-desktop leaves and does not name a Codex config and VS Code settings with the shared key on another loopback port', async () => {
    await writeAt(codexConfigPath(), codexConfig('Bearer gk', 4002));
    await writeAt(await vscodeSettingsPath(), vscodeSettings('gk', 4002));

    await connect({ claudeDesktop: true });

    expect(await readFile(codexConfigPath(), 'utf-8')).toBe(codexConfig('Bearer gk', 4002));
    expect(await readFile(await vscodeSettingsPath(), 'utf-8')).toBe(vscodeSettings('gk', 4002));
    expect(printed().some((line) => line.includes('moved to its own key'))).toBe(false);
  });

  it('--codex-desktop writes the Codex config by its own connect, and the pass does not name it', async () => {
    await writeAt(codexConfigPath(), codexConfig('Bearer gk'));

    await connect({ codexDesktop: true }, true);

    expect(await readFile(codexConfigPath(), 'utf-8')).toContain('Authorization = "Bearer gk.codex-desktop"');
    expect(printed()).toContain('✓ Codex Desktop configured (model: gpt-5.4)');
    expect(printed().some((line) => line.includes('Codex desktop moved'))).toBe(false);
  });

  it('writes no config of another client when every target failed', async () => {
    const { connectDesktop: writeDesktopConfig } = await import('../connectors/desktop-connect.js');
    vi.mocked(writeDesktopConfig).mockRejectedValue(new Error('boom'));
    await writeAt(codexConfigPath(), codexConfig('Bearer gk'));
    await writeAt(await vscodeSettingsPath(), vscodeSettings('gk'));

    await connect({ claudeDesktop: true });

    expect(await readFile(codexConfigPath(), 'utf-8')).toBe(codexConfig('Bearer gk'));
    expect(await readFile(await vscodeSettingsPath(), 'utf-8')).toBe(vscodeSettings('gk'));
    expect(process.exitCode).toBe(1);
  });

  it.skipIf(process.platform === 'win32')('warns once for a Codex config it cannot write, still moves the other client, the exit code unchanged', async () => {
    if (process.getuid?.() === 0) return; // root bypasses file-mode permission checks; nothing to assert here.
    await writeAt(codexConfigPath(), codexConfig('Bearer gk'));
    await writeAt(await vscodeSettingsPath(), vscodeSettings('gk'));

    await readOnlyCodexDir(() => connect({ claudeDesktop: true }));

    expect(await readFile(codexConfigPath(), 'utf-8')).toBe(codexConfig('Bearer gk'));
    expect(await readFile(await vscodeSettingsPath(), 'utf-8')).toBe(vscodeSettings('gk.vscode-claude-code'));
    expect(printed().filter((line) => line.includes('Codex desktop'))).toEqual([
      expect.stringMatching(/^Warning: could not move Codex desktop to its own key: .*EACCES/),
    ]);
    expect(process.exitCode).toBe(0);
  });

  it('leaves and does not name a config holding a key the proxy refuses', async () => {
    await writeAt(codexConfigPath(), codexConfig('Bearer other-key'));

    await connect({ claudeDesktop: true });

    expect(await readFile(codexConfigPath(), 'utf-8')).toBe(codexConfig('Bearer other-key'));
    expect(printed().some((line) => line.includes('Codex desktop'))).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('moves a Codex config that is a symbolic link through the link, and a second connect leaves it', async () => {
    const target = join(clientHome, 'dotfiles-config.toml');
    await writeAt(target, codexConfig('Bearer gk'));
    await mkdir(dirname(codexConfigPath()), { recursive: true });
    await symlink(target, codexConfigPath());

    await connect({ claudeDesktop: true });
    await connect({ claudeDesktop: true });

    expect((await lstat(codexConfigPath())).isSymbolicLink()).toBe(true);
    expect(await readFile(target, 'utf-8')).toBe(codexConfig('Bearer gk.codex-desktop'));
    expect(printed().filter((line) => line.includes('Codex desktop'))).toEqual([
      '✓ Codex desktop moved to its own key — Quit and reopen the ChatGPT desktop app to apply the change.',
    ]);
  });

  it.skipIf(process.platform === 'win32')('warns once for a linked Codex config whose target it cannot write, leaves the link, still moves the other client', async () => {
    if (process.getuid?.() === 0) return; // root bypasses file-mode permission checks; nothing to assert here.
    const targetDir = join(clientHome, 'read-only-dotfiles');
    const target = join(targetDir, 'config.toml');
    await writeAt(target, codexConfig('Bearer gk'));
    await mkdir(dirname(codexConfigPath()), { recursive: true });
    await symlink(target, codexConfigPath());
    await writeAt(await vscodeSettingsPath(), vscodeSettings('gk'));

    await chmod(targetDir, 0o555);
    try {
      await connect({ claudeDesktop: true });
    } finally {
      await chmod(targetDir, 0o755);
    }

    expect((await lstat(codexConfigPath())).isSymbolicLink()).toBe(true);
    expect(await readFile(target, 'utf-8')).toBe(codexConfig('Bearer gk'));
    expect(await readFile(await vscodeSettingsPath(), 'utf-8')).toBe(vscodeSettings('gk.vscode-claude-code'));
    expect(printed().filter((line) => line.includes('Codex desktop'))).toEqual([
      expect.stringMatching(/^Warning: could not move Codex desktop to its own key: .*EACCES/),
    ]);
    expect(process.exitCode).toBe(0);
  });

  it('--vscode-claude-code --insiders moves the stable VS Code settings to the named key', async () => {
    const { writeVsCodeClaudeCodeConfig } = await import('../connectors/vscode-claude-code.js');
    vi.mocked(writeVsCodeClaudeCodeConfig).mockResolvedValue({ written: true, path: '/vscode-insiders/settings.json' });
    await writeAt(await vscodeSettingsPath(), vscodeSettings('gk'));

    const { connectTargets } = await import('../connect-orchestrator.js');
    await connectTargets({ targets: { vscodeClaudeCode: true }, insiders: true });

    expect(await readFile(await vscodeSettingsPath(), 'utf-8')).toBe(vscodeSettings('gk.vscode-claude-code'));
    expect(printed()).toContain('✓ VS Code Claude Code extension moved to its own key — Reload VS Code to apply changes.');
    expect(printed().some((line) => line.includes('VS Code Insiders Claude Code extension moved'))).toBe(false);
  });

  it('--claude-desktop moves the VS Code Insiders settings to the named key', async () => {
    const { getVsCodeProductDir } = await import('../connectors/vscode.js');
    const insidersSettingsPath = join(getVsCodeProductDir(true), 'User', 'settings.json');
    await writeAt(insidersSettingsPath, vscodeSettings('gk'));

    await connect({ claudeDesktop: true });

    expect(await readFile(insidersSettingsPath, 'utf-8')).toBe(vscodeSettings('gk.vscode-claude-code'));
    expect(printed()).toContain(
      '✓ VS Code Insiders Claude Code extension moved to its own key — Reload VS Code to apply changes.'
    );
  });

  describe('Claude Desktop while the record holds the older CLI\'s identity', () => {
    const LEGACY = { clientType: 'claude-desktop' };

    it.each([
      ['a sealed key', '__sealed__:v1:QUJD'],
      ['the plain shared key', 'gk'],
    ])('--codex-desktop moves Desktop\'s entry on the daemon\'s port with %s to its named key', async (_case, key) => {
      await writeAt(recordPath(), JSON.stringify(record(LEGACY)));
      await writeDesktopGatewayConfig(key);

      await connect({ codexDesktop: true }, true);

      expect(await readDesktopKey()).toBe('gk.claude-desktop');
      expect(printed()).toContain(DESKTOP_MOVED);
      expect(process.exitCode).toBe(0);
    });

    it.each([
      ['a sealed key', '__sealed__:v1:QUJD'],
      ['the plain shared key', 'gk'],
    ])('leaves Desktop\'s entry with %s and a record that holds neither field', async (_case, key) => {
      await writeAt(recordPath(), JSON.stringify(record({})));
      await writeDesktopGatewayConfig(key);

      await connect({ codexDesktop: true }, true);

      expect(await readFile(await desktopEntryPath(), 'utf-8')).toBe(desktopEntry(key));
      expect(printed().some((line) => line.includes('Claude Desktop moved'))).toBe(false);
    });

    it('--claude-desktop leaves Desktop\'s entry to its own connect', async () => {
      await writeAt(recordPath(), JSON.stringify(record(LEGACY)));
      await writeDesktopGatewayConfig('__sealed__:v1:QUJD');

      await connect({ claudeDesktop: true });

      expect(await readFile(await desktopEntryPath(), 'utf-8')).toBe(desktopEntry('__sealed__:v1:QUJD'));
      expect(printed().some((line) => line.includes('Claude Desktop moved'))).toBe(false);
    });

    it('leaves Desktop\'s entry when every target failed', async () => {
      const { writeVsCodeClaudeCodeConfig } = await import('../connectors/vscode-claude-code.js');
      vi.mocked(writeVsCodeClaudeCodeConfig).mockRejectedValue(new Error('boom'));
      await writeAt(recordPath(), JSON.stringify(record(LEGACY)));
      await writeDesktopGatewayConfig('__sealed__:v1:QUJD');

      await connect({ vscodeClaudeCode: true });

      expect(await readFile(await desktopEntryPath(), 'utf-8')).toBe(desktopEntry('__sealed__:v1:QUJD'));
      expect(process.exitCode).toBe(1);
    });

    it.each([
      ['Desktop\'s own named key in plain', 'gk.claude-desktop', 4001],
      ['a sealed key on another loopback port', '__sealed__:v1:QUJD', 4002],
    ])('leaves and does not name an entry with %s', async (_case, key, port) => {
      await writeAt(recordPath(), JSON.stringify(record(LEGACY)));
      await writeDesktopGatewayConfig(key, port);

      await connect({ codexDesktop: true }, true);

      expect(await readFile(await desktopEntryPath(), 'utf-8')).toBe(desktopEntry(key, port));
      expect(printed().some((line) => line.includes('Claude Desktop'))).toBe(false);
    });

    it.skipIf(process.platform === 'win32')('warns once for a Desktop entry it cannot write, still moves the other client, the exit code unchanged', async () => {
      if (process.getuid?.() === 0) return; // root bypasses file-mode permission checks; nothing to assert here.
      await writeAt(recordPath(), JSON.stringify(record(LEGACY)));
      await writeDesktopGatewayConfig('__sealed__:v1:QUJD');
      await writeAt(await vscodeSettingsPath(), vscodeSettings('gk'));

      await readOnlyDesktopLibrary(() => connect({ codexDesktop: true }, true));

      expect(await readFile(await desktopEntryPath(), 'utf-8')).toBe(desktopEntry('__sealed__:v1:QUJD'));
      expect(await readFile(await vscodeSettingsPath(), 'utf-8')).toBe(vscodeSettings('gk.vscode-claude-code'));
      expect(printed().filter((line) => line.includes('Claude Desktop'))).toEqual([
        expect.stringMatching(/^Warning: could not move Claude Desktop to its own key: .*EACCES/),
      ]);
      expect(process.exitCode).toBe(0);
    });
  });

  describe('the older CLI\'s identity in the record', () => {
    const DESKTOP_IDENTITY = { clientType: 'claude-desktop', telemetryMode: 'claude-desktop' };

    it('is removed after --claude-desktop moved the Codex config off the shared key', async () => {
      await writeAt(recordPath(), JSON.stringify(record(DESKTOP_IDENTITY)));
      await writeAt(codexConfigPath(), codexConfig('Bearer gk'));

      await connect({ claudeDesktop: true });

      expect(await readFile(codexConfigPath(), 'utf-8')).toBe(codexConfig('Bearer gk.codex-desktop'));
      expect(await readRecord()).toEqual(record({}));
    });

    it('is removed for a record with the Desktop telemetryMode and no clientType after --claude-desktop', async () => {
      await writeAt(recordPath(), JSON.stringify(record({ telemetryMode: 'claude-desktop' })));

      await connect({ claudeDesktop: true });

      expect(await readRecord()).toEqual(record({}));
    });

    it('is removed after --claude-desktop with Desktop\'s config on a local gateway', async () => {
      await writeAt(recordPath(), JSON.stringify(record(DESKTOP_IDENTITY)));
      await writeDesktopGatewayConfig('gk');

      await connect({ claudeDesktop: true });

      expect(await readRecord()).toEqual(record({}));
    });

    it('is removed for a vscode-byok record after --vscode, the BYOK named key printed', async () => {
      const { writeVsCodeLanguageModelsConfig } = await import('../connectors/vscode.js');
      vi.mocked(writeVsCodeLanguageModelsConfig).mockResolvedValue({ configPath: '/vscode/models.json', requiresSecretConfiguration: false, modelCount: 5 });
      await writeAt(recordPath(), JSON.stringify(record({ clientType: 'vscode-byok' })));

      await connect({ vscode: true });

      expect(await readRecord()).toEqual(record({}));
      expect(printed()).toContain(
        '  Update the key VS Code holds: open Chat: Manage Language Models, ' +
        'then right-click any CodeMie model → Update API Key and enter gk.vscode-byok.'
      );
      expect(process.exitCode).toBe(0);
    });

    it('is removed for a codex-desktop record after --codex-desktop with no Desktop config', async () => {
      await writeAt(recordPath(), JSON.stringify(record({ clientType: 'codex-desktop' })));

      await connect({ codexDesktop: true }, true);

      expect(await readRecord()).toEqual(record({}));
    });

    it('is removed for a codex-desktop record after --codex-desktop --omp with an oh-my-pi extension installed', async () => {
      await writeAt(recordPath(), JSON.stringify(record({ clientType: 'codex-desktop' })));
      await installOmpExtension();

      await connect({ codexDesktop: true, omp: true }, true);

      expect(await readRecord()).toEqual(record({}));
    });

    it.each([
      ['a claude-desktop record, --codex-desktop, Desktop\'s entry sealed on the daemon\'s port: Desktop moved',
        DESKTOP_IDENTITY, { codexDesktop: true }, () => writeDesktopGatewayConfig('__sealed__:v1:QUJD')],
      ['a codex-desktop record, --codex-desktop, Desktop\'s entry with the plain shared key: Desktop moved',
        { clientType: 'codex-desktop' }, { codexDesktop: true }, () => writeDesktopGatewayConfig('gk')],
      ['a codex-desktop record, --codex-desktop, Desktop\'s entry on the daemon\'s port with its own named key in plain',
        { clientType: 'codex-desktop' }, { codexDesktop: true }, () => writeDesktopGatewayConfig('gk.claude-desktop')],
      ['a codex-desktop record, --codex-desktop, Desktop\'s entry holding a key the proxy refuses',
        { clientType: 'codex-desktop' }, { codexDesktop: true }, () => writeDesktopGatewayConfig('other-key')],
      ['a codex-desktop record, --codex-desktop, Desktop\'s entry holding another client\'s named key in plain',
        { clientType: 'codex-desktop' }, { codexDesktop: true }, () => writeDesktopGatewayConfig('gk.codex-desktop')],
      ['a claude-desktop record, --codex-desktop, no other client config',
        DESKTOP_IDENTITY, { codexDesktop: true }, async () => undefined],
      ['a record whose clientType names no client (claude-code-otlp), --omp',
        { clientType: 'claude-code-otlp' }, { omp: true }, async () => undefined],
      ['a record with telemetryMode none alone, --codex-desktop',
        { telemetryMode: 'none' }, { codexDesktop: true }, async () => undefined],
    ] as const)('is removed for %s', async (_case, identity, targets, arrange) => {
      await writeAt(recordPath(), JSON.stringify(record(identity)));
      await arrange();

      await connect({ ...targets }, true);

      expect(await readRecord()).toEqual(record({}));
    });

    it.skipIf(process.platform === 'win32')('is kept, with its warning line, when the pass failed to write Desktop\'s sealed entry', async () => {
      if (process.getuid?.() === 0) return; // root bypasses file-mode permission checks; nothing to assert here.
      await writeAt(recordPath(), JSON.stringify(record(DESKTOP_IDENTITY)));
      await writeDesktopGatewayConfig('__sealed__:v1:QUJD');

      await readOnlyDesktopLibrary(() => connect({ codexDesktop: true }, true));

      expect(await readRecord()).toEqual(record(DESKTOP_IDENTITY));
      expect(printed()).toEqual(expect.arrayContaining([
        expect.stringMatching(/^Warning: could not move Claude Desktop to its own key: .*EACCES/),
      ]));
    });

    it.skipIf(process.platform === 'win32')('is kept for a claude-desktop record, --claude-desktop, a Codex config the pass failed to write', async () => {
      if (process.getuid?.() === 0) return; // root bypasses file-mode permission checks; nothing to assert here.
      await writeAt(recordPath(), JSON.stringify(record(DESKTOP_IDENTITY)));
      await writeAt(codexConfigPath(), codexConfig('Bearer gk'));

      await readOnlyCodexDir(() => connect({ claudeDesktop: true }, true));

      expect(await readRecord()).toEqual(record(DESKTOP_IDENTITY));
    });

    it.each([
      ['a codex-desktop record, --codex-desktop, Desktop\'s entry sealed on another loopback port',
        { clientType: 'codex-desktop' }, { codexDesktop: true }, () => writeDesktopGatewayConfig('__sealed__:v1:QUJD', 4002)],
      ['a codex-desktop record, --codex-desktop, Desktop\'s entry with the plain shared key on another loopback port',
        { clientType: 'codex-desktop' }, { codexDesktop: true }, () => writeDesktopGatewayConfig('gk', 4002), 'gk'],
      ['a codex-desktop record, --codex-desktop, a VS Code BYOK config pointing at the proxy',
        { clientType: 'codex-desktop' }, { codexDesktop: true }, writeByokConfig],
      ['a codex-desktop record, --codex-desktop, an oh-my-pi extension installed',
        { clientType: 'codex-desktop' }, { codexDesktop: true }, installOmpExtension],
      ['a claude-desktop record, --claude-desktop, Desktop\'s own write failed',
        DESKTOP_IDENTITY, { claudeDesktop: true }, async () => {
          const { connectDesktop: writeDesktopConfig } = await import('../connectors/desktop-connect.js');
          vi.mocked(writeDesktopConfig).mockRejectedValue(new Error('disk full'));
        }],
    ] as const)('is kept for %s', async (_case, identity, targets, arrange, desktopKey?: string) => {
      await writeAt(recordPath(), JSON.stringify(record(identity)));
      await arrange();

      await connect({ ...targets }, true);

      expect(await readRecord()).toEqual(record(identity));
      if (desktopKey !== undefined) expect(await readDesktopKey()).toBe(desktopKey);
    });
  });
});

describe('ensureOtlpProxy', () => {
  const AGENT = 'claude-code-otlp';
  const lookup = vi.fn();
  let consoleSpies: Array<ReturnType<typeof vi.spyOn>>;
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let loggerSpies: Array<ReturnType<typeof vi.spyOn>>;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    loggerSpies = [];
    lookup.mockReset();
    lookup.mockResolvedValue(storedCookieAuth());
    vi.doMock('../../../../providers/plugins/sso/auth/index.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../../../../providers/plugins/sso/auth/index.js')>()),
      resolveSSOAuth: lookup,
    }));
    consoleSpies = (['log', 'info', 'warn', 'error'] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => {})
    );
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((code?: string | number | null | undefined) => {
      throw new Error(`process.exit:${code}`);
    });
  });

  afterEach(async () => {
    for (const spy of [...consoleSpies, ...loggerSpies]) spy.mockRestore();
    exitSpy.mockRestore();
    vi.doUnmock('../../../../providers/plugins/sso/auth/index.js');
    await trackLogger();
    vi.resetModules();
  });

  // Loads the module graph fresh and arranges a cold start: no live daemon, the given
  // connection record, the given local/global profile lookups, a spawnable daemon.
  async function arrange(
    record: Record<string, unknown> | null = { version: 1, profile: 'p', clientType: AGENT, updatedAt: '' },
    local: Record<string, unknown> = { name: 'p' },
    global: Record<string, unknown> = {},
    configOverrides: Record<string, unknown> = {}
  ) {
    const { ensureOtlpProxy } = await import('../otlp-cold-start.js');
    const daemon = await import('../daemon-manager.js');
    const spawner = await import('../daemon-manager.js');
    const { ConfigLoader } = await import('../../../../utils/config.js');
    const { logger } = await import('../../../../utils/logger.js');

    await setupHappyMocks(configOverrides);
    vi.mocked(daemon.readState).mockResolvedValue(null);
    vi.mocked(daemon.readConnectionRecord).mockResolvedValue(
      record as Awaited<ReturnType<typeof daemon.readConnectionRecord>>
    );
    vi.mocked(daemon.checkStatus).mockResolvedValue({ running: false, state: null });
    vi.mocked(spawner.spawnDaemon).mockResolvedValue(
      daemonState() as Awaited<ReturnType<typeof spawner.spawnDaemon>>
    );
    vi.mocked(ConfigLoader.loadLocalConfigProfile).mockResolvedValue(local);
    vi.mocked(ConfigLoader.loadGlobalConfigProfile).mockResolvedValue(global);

    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const status = vi.spyOn(logger, 'status').mockImplementation(() => {});
    const success = vi.spyOn(logger, 'success').mockImplementation(() => {});
    loggerSpies.push(warn, status, success);

    return { ensureOtlpProxy, daemon, spawner, ConfigLoader, warn, status, success };
  }

  const warnings = (warn: ReturnType<typeof vi.spyOn>): string[] =>
    warn.mock.calls.map(([message]) => String(message));

  function expectNoConsoleNoExit(): void {
    for (const spy of consoleSpies) expect(spy).not.toHaveBeenCalled();
    expect(exitSpy).not.toHaveBeenCalled();
  }

  it('a cold start leaves a Codex config and a Desktop entry holding the shared key and the record\'s older identity as they are', async () => {
    const legacy = { version: 1, profile: 'p', clientType: 'claude-desktop', telemetryMode: 'claude-desktop', updatedAt: '' };
    const recordPath = join(clientHome, 'proxy-connection.json');
    const codexPath = join(clientHome, '.codex', 'config.toml');
    const codex = [
      '# >>> codemie proxy connect (codex-desktop) provider - managed block, do not edit',
      '[model_providers.codemie]',
      'base_url = "http://127.0.0.1:4001/v1"',
      '[model_providers.codemie.http_headers]',
      'Authorization = "Bearer gk"',
      '# <<< codemie proxy connect (codex-desktop) provider',
      '',
    ].join('\n');
    await mkdir(dirname(codexPath), { recursive: true });
    await writeFile(codexPath, codex);
    await writeFile(recordPath, JSON.stringify(legacy));
    const { getClaudeDesktopBaseDir } = await import('@/telemetry/clients/claude-desktop/claude-desktop.paths.js');
    const desktopLib = join(getClaudeDesktopBaseDir(), 'configLibrary');
    const desktopEntry = JSON.stringify({
      inferenceProvider: 'gateway', inferenceGatewayBaseUrl: 'http://127.0.0.1:4001', inferenceGatewayApiKey: 'gk',
    });
    await mkdir(desktopLib, { recursive: true });
    await writeFile(join(desktopLib, '_meta.json'), JSON.stringify({ appliedId: 'cfg' }));
    await writeFile(join(desktopLib, 'cfg.json'), desktopEntry);
    const s = await arrange(legacy);
    const actual = await vi.importActual<typeof import('../daemon-manager.js')>('../daemon-manager.js');
    vi.mocked(s.daemon.clearLegacyClientIdentity).mockImplementation(() => actual.clearLegacyClientIdentity(recordPath));
    vi.mocked(s.daemon.hasLegacyClientIdentity).mockImplementation(() => actual.hasLegacyClientIdentity(recordPath));

    await s.ensureOtlpProxy(AGENT);

    expect(s.spawner.spawnDaemon).toHaveBeenCalledWith(expect.objectContaining({ profile: 'p' }));
    expect(await readFile(codexPath, 'utf-8')).toBe(codex);
    expect(await readFile(join(desktopLib, 'cfg.json'), 'utf-8')).toBe(desktopEntry);
    expect(await readFile(recordPath, 'utf-8')).toBe(JSON.stringify(legacy));
    vi.mocked(s.daemon.clearLegacyClientIdentity).mockReset();
    vi.mocked(s.daemon.hasLegacyClientIdentity).mockReset();
  });

  describe('with no recorded connection and no live daemon', () => {
    it('starts nothing and reads no config: the working directory profile is not a fallback', async () => {
      const s = await arrange(null, undefined, undefined, { name: 'work' });
      vi.mocked(s.ConfigLoader.getActiveProfileName).mockResolvedValue('work');

      await expect(s.ensureOtlpProxy(AGENT)).resolves.toBeUndefined();

      expect(s.ConfigLoader.load).not.toHaveBeenCalled();
      expect(s.spawner.spawnDaemon).not.toHaveBeenCalled();
      expect(s.warn).not.toHaveBeenCalled();
      expectNoConsoleNoExit();
    });

    it('treats a malformed record as a missing one: nothing starts', async () => {
      const { readConnectionRecord } = await vi.importActual<typeof import('../daemon-manager.js')>('../daemon-manager.js');
      const file = join(tmpdir(), `codemie-malformed-record-${process.pid}.json`);
      await writeFile(file, '{"version":1,"profile":""}', 'utf-8');
      const s = await arrange(null);
      const parsed = await readConnectionRecord(file);
      await unlink(file);
      expect(parsed).toBeNull();
      vi.mocked(s.daemon.readConnectionRecord).mockResolvedValue(parsed);
      s.warn.mockClear();

      await s.ensureOtlpProxy(AGENT);

      expect(s.spawner.spawnDaemon).not.toHaveBeenCalled();
    });
  });

  it('skips with a warning naming the profile when it exists in neither scope', async () => {
    const s = await arrange(undefined, {}, {});

    await expect(s.ensureOtlpProxy(AGENT)).resolves.toBeUndefined();

    expect(s.spawner.spawnDaemon).not.toHaveBeenCalled();
    expect(warnings(s.warn)).toEqual([expect.stringContaining('(profile: p): profile not found')]);
    expect(s.ConfigLoader.load).not.toHaveBeenCalled();
  });

  it('skips when a legacy global config answers "default" for a differently named profile', async () => {
    const s = await arrange(undefined, {}, { name: 'default' });

    await expect(s.ensureOtlpProxy(AGENT)).resolves.toBeUndefined();

    expect(s.spawner.spawnDaemon).not.toHaveBeenCalled();
    expect(warnings(s.warn)).toEqual([expect.stringContaining('(profile: p): profile not found')]);
  });

  it('skips when the loaded config resolves to another profile', async () => {
    const s = await arrange(undefined, { name: 'p' }, {}, { name: 'other' });

    await expect(s.ensureOtlpProxy(AGENT)).resolves.toBeUndefined();

    expect(s.spawner.spawnDaemon).not.toHaveBeenCalled();
    expect(warnings(s.warn)).toEqual([expect.stringContaining('profile: p, local')]);
    expect(warnings(s.warn)[0]).toContain('other');
  });

  for (const [label, baseUrl] of [['undefined', undefined], ['an empty string', ''], ['whitespace-only', '   ']] as const) {
    it(`skips with a warning naming the profile when baseUrl is ${label}`, async () => {
      const s = await arrange(undefined, undefined, undefined, { baseUrl });

      await expect(s.ensureOtlpProxy(AGENT)).resolves.toBeUndefined();

      expect(s.spawner.spawnDaemon).not.toHaveBeenCalled();
      expect(warnings(s.warn)).toEqual([expect.stringContaining('(profile: p, local): no baseUrl configured')]);
      expectNoConsoleNoExit();
    });
  }

  it('restarts the recorded profile with a warning, and without console output or exit, when SSO credentials are missing', async () => {
    const s = await arrange();
    lookup.mockResolvedValue(null);

    await expect(s.ensureOtlpProxy(AGENT)).resolves.toBeUndefined();

    expect(s.spawner.spawnDaemon).toHaveBeenCalledTimes(1);
    expect(s.spawner.spawnDaemon).toHaveBeenCalledWith(expect.objectContaining({ profile: 'p' }));
    expect(warnings(s.warn)).toEqual([expect.stringContaining("No active CodeMie session for profile 'p'")]);
    expect(warnings(s.warn)[0]).toContain('no SSO credentials (profile: p, local scope)');
    expect(warnings(s.warn)[0]).toContain('holds the port until you sign in');
    expectNoConsoleNoExit();
  });

  it('restarts the recorded profile with a warning when the credential lookup throws', async () => {
    const s = await arrange();
    lookup.mockRejectedValue(new Error('keychain locked'));

    await expect(s.ensureOtlpProxy(AGENT)).resolves.toBeUndefined();

    expect(s.spawner.spawnDaemon).toHaveBeenCalledTimes(1);
    expect(warnings(s.warn)).toEqual([expect.stringContaining('Failed to verify credentials: keychain locked')]);
    expectNoConsoleNoExit();
  });

  it('cold-starts the recorded profile from the hook cwd, never touching the active profile', async () => {
    const s = await arrange();

    await s.ensureOtlpProxy(AGENT);

    expect(s.ConfigLoader.load).toHaveBeenCalledWith(process.cwd(), { name: 'p' });
    expect(s.ConfigLoader.getActiveProfileName).not.toHaveBeenCalled();
    expect(s.spawner.spawnDaemon).toHaveBeenCalledTimes(1);
    expect(s.spawner.spawnDaemon).toHaveBeenCalledWith(expect.objectContaining({
      profile: 'p',
      targetUrl: 'https://x.example.com/api',
    }));
    expect(vi.mocked(s.spawner.spawnDaemon).mock.calls[0][0]).not.toHaveProperty('clientType');
    // A hook's stdout is the agent's protocol channel: status lines go through the logger.
    expect(s.status).toHaveBeenCalledWith('Starting proxy (profile: p)...');
    expect(s.success).toHaveBeenCalledWith('Proxy started');
    expect(s.warn).not.toHaveBeenCalled();
    expectNoConsoleNoExit();
  });

  it('spawns with the project of the loaded config, never one from the record', async () => {
    const s = await arrange({ version: 1, profile: 'p', project: 'recorded', clientType: AGENT, updatedAt: '' });

    await s.ensureOtlpProxy(AGENT);

    expect(s.spawner.spawnDaemon).toHaveBeenCalledWith(expect.objectContaining({ project: 'proj' }));
  });

  it('logs the scope the profile was loaded from on a successful cold start', async () => {
    const s = await arrange(undefined, {}, { name: 'p' });
    const info = vi.spyOn((await import('../../../../utils/logger.js')).logger, 'info').mockImplementation(() => {});
    loggerSpies.push(info);

    await s.ensureOtlpProxy(AGENT);

    expect(info).toHaveBeenCalledWith('[ensureOtlpProxy] cold start (profile: p, global scope)');
    expect(s.spawner.spawnDaemon).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a client type', { clientType: 'copilot-cli-otlp' }],
    ['a telemetry mode', { telemetryMode: 'claude-desktop' }],
    ['no identity', {}],
  ])('spawns the recorded profile with no identity when the record holds %s', async (_label, identity) => {
    const s = await arrange({ version: 1, profile: 'p', updatedAt: '', ...identity });

    await s.ensureOtlpProxy(AGENT);

    const [spawned] = vi.mocked(s.spawner.spawnDaemon).mock.calls[0];
    expect(spawned.profile).toBe('p');
    expect(spawned).not.toHaveProperty('clientType');
    expect(spawned).not.toHaveProperty('telemetryMode');
  });

  it('reports a local profile found at the cwd as scope local', async () => {
    const s = await arrange(undefined, { name: 'p' }, { name: 'p' }, { baseUrl: '' });

    await s.ensureOtlpProxy(AGENT);

    expect(warnings(s.warn)).toEqual([expect.stringContaining('(profile: p, local)')]);
    expect(s.ConfigLoader.loadLocalConfigProfile).toHaveBeenCalledWith(process.cwd(), 'p');
  });

  it('reports a legacy local config answering default as scope local', async () => {
    const s = await arrange(
      { version: 1, profile: 'default', clientType: AGENT, updatedAt: '' },
      { name: 'default' },
      {},
      { name: 'default', baseUrl: '' }
    );

    await s.ensureOtlpProxy(AGENT);

    expect(warnings(s.warn)).toEqual([expect.stringContaining('(profile: default, local)')]);
  });

  it('reports scope global when the cwd (a repo subfolder) has no local config', async () => {
    const s = await arrange(undefined, {}, { name: 'p' }, { baseUrl: '' });

    await s.ensureOtlpProxy(AGENT);

    expect(warnings(s.warn)).toEqual([expect.stringContaining('(profile: p, global)')]);
    expect(s.ConfigLoader.loadGlobalConfigProfile).toHaveBeenCalledWith('p');
  });

  it('warns with the profile and rethrows when loading the config fails', async () => {
    const s = await arrange();
    vi.mocked(s.ConfigLoader.load).mockRejectedValue(new Error('broken config'));

    await expect(s.ensureOtlpProxy(AGENT)).rejects.toThrow('broken config');

    expect(warnings(s.warn)).toEqual([expect.stringContaining('(profile: p)')]);
    expect(s.spawner.spawnDaemon).not.toHaveBeenCalled();
  });

  it('warns with the profile and rethrows when the spawn fails', async () => {
    const s = await arrange();
    vi.mocked(s.spawner.spawnDaemon).mockRejectedValue(new Error('daemon did not start'));

    await expect(s.ensureOtlpProxy(AGENT)).rejects.toThrow('daemon did not start');

    expect(warnings(s.warn)).toEqual([expect.stringContaining('(profile: p)')]);
  });

  it('only seeds the connection record when a daemon is already alive', async () => {
    const s = await arrange(null);
    const alive = daemonState() as Awaited<ReturnType<typeof s.daemon.readState>>;
    vi.mocked(s.daemon.readState).mockResolvedValue(alive);

    await s.ensureOtlpProxy(AGENT);

    expect(s.daemon.seedConnectionRecord).toHaveBeenCalledWith(alive);
    expect(s.daemon.readConnectionRecord).not.toHaveBeenCalled();
    expect(s.spawner.spawnDaemon).not.toHaveBeenCalled();
    expect(s.warn).not.toHaveBeenCalled();
  });

  it('waits for the lock and adopts the daemon the holder started meanwhile (a restart), stopping nothing', async () => {
    const s = await arrange();
    const cameUp = daemonState({ profile: 'other' }) as Awaited<ReturnType<typeof s.daemon.readState>>;
    const lockAtRead: unknown[] = [];

    await withOwnLockHome(async (lockPath) => {
      vi.mocked(s.daemon.readState).mockImplementation(async () => {
        lockAtRead.push(await readFile(lockPath, 'utf-8').then((raw) => JSON.parse(raw), () => null));
        return lockAtRead.length === 1 ? null : cameUp;
      });
      await s.ensureOtlpProxy(AGENT);
    });

    // The first read is lock-free; the second runs while this process holds the daemon lock.
    expect(lockAtRead).toEqual([null, expect.objectContaining({ pid: process.pid })]);
    expect(s.daemon.seedConnectionRecord).toHaveBeenCalledWith(cameUp);
    expect(s.spawner.spawnDaemon).not.toHaveBeenCalled();
    expect(s.daemon.stopDaemon).not.toHaveBeenCalled();
  });

  it('reuses the daemon a start that timed out left behind, once a later start finds it alive and matching', async () => {
    const s = await arrange();
    vi.mocked(s.spawner.spawnDaemon).mockRejectedValueOnce(new Error('Daemon failed to start within 5 seconds'));
    await expect(s.ensureOtlpProxy(AGENT)).rejects.toThrow('Daemon failed to start within 5 seconds');

    // The child wrote its state after the ready wait: the next start's status read under the lock finds it.
    const late = matchingDesktopState() as Awaited<ReturnType<typeof s.daemon.checkStatus>>['state'];
    vi.mocked(s.daemon.checkStatus).mockResolvedValue({ running: true, state: late });
    await s.ensureOtlpProxy(AGENT);

    expect(s.spawner.spawnDaemon).toHaveBeenCalledTimes(1);
    expect(s.daemon.stopDaemon).not.toHaveBeenCalled();
    expect(s.daemon.seedConnectionRecord).toHaveBeenCalledWith(late);
  });

  it('does not stop a running daemon that matches the record', async () => {
    const s = await arrange();
    const matching = daemonState({
      clientType: AGENT,
      provider: 'ai-run-sso',
      targetUrl: 'https://x.example.com/api',
      project: 'proj',
    }) as Awaited<ReturnType<typeof s.daemon.readState>>;
    vi.mocked(s.daemon.readState).mockResolvedValueOnce(null).mockResolvedValueOnce(matching);
    vi.mocked(s.daemon.checkStatus).mockResolvedValue({ running: true, state: matching });

    await s.ensureOtlpProxy(AGENT);

    expect(s.daemon.stopDaemon).not.toHaveBeenCalled();
    expect(s.spawner.spawnDaemon).not.toHaveBeenCalled();
  });

  it('adopts a daemon an older install\'s hook started after the lock was taken, through ensureDaemon', async () => {
    const s = await arrange();
    const cameUp = daemonState({ version: undefined, profile: 'other' }) as Awaited<ReturnType<typeof s.daemon.checkStatus>>['state'];
    vi.mocked(s.daemon.checkStatus).mockResolvedValue({ running: true, state: cameUp });

    await s.ensureOtlpProxy(AGENT);

    expect(s.daemon.seedConnectionRecord).toHaveBeenCalledWith(cameUp);
    expect(s.spawner.spawnDaemon).not.toHaveBeenCalled();
    expect(s.daemon.stopDaemon).not.toHaveBeenCalled();
  });

  it('adopts a live daemon of the same version and another project without taking the lock', async () => {
    const s = await arrange();
    const live = daemonState({ project: 'other' }) as Awaited<ReturnType<typeof s.daemon.readState>>;
    vi.mocked(s.daemon.readState).mockResolvedValue(live);

    await withOwnLockHome(async (lockPath) => {
      // A start that took the lock would wait for this holder and fail at its budget.
      await writeFile(lockPath, OTHER_LOCK_HOLDER);
      const clock = advancingClock();
      try {
        await expect(s.ensureOtlpProxy(AGENT)).resolves.toBeUndefined();
      } finally {
        clock.mockRestore();
      }
    });

    expect(s.daemon.seedConnectionRecord).toHaveBeenCalledWith(live);
    expect(s.daemon.stopDaemon).not.toHaveBeenCalled();
    expect(s.spawner.spawnDaemon).not.toHaveBeenCalled();
  });

  describe('a start from the daemon\'s own state', () => {
    /** The state a daemon of an older CLI left: every value a start must keep. */
    const OLDER = {
      version: '0.16.0',
      port: 52311,
      url: 'http://127.0.0.1:52311',
      project: 'B',
      projectBinding: 'local',
      gatewayKey: 'k',
      model: 'm2',
      targetUrl: 'https://t2',
      provider: 'x',
      syncApiUrl: 'https://s2',
      syncCodeMieUrl: 'https://c2',
    };
    const FROM_STATE = {
      targetUrl: 'https://t2',
      provider: 'x',
      profile: 'p',
      gatewayKey: 'k',
      model: 'm2',
      project: 'B',
      projectBinding: 'local',
      syncApiUrl: 'https://s2',
      syncCodeMieUrl: 'https://c2',
      writeRecord: false,
    };

    /** A hook run in a directory whose config names project C and model m-dir. */
    async function arrangeState(state: Record<string, unknown>, record: Record<string, unknown> | null = { version: 1, profile: 'p', updatedAt: '' }) {
      const s = await arrange(record, { name: 'p' }, {}, { codeMieProject: 'C', model: 'm-dir' });
      vi.mocked(s.daemon.readState).mockResolvedValue(daemonState(state) as Awaited<ReturnType<typeof s.daemon.readState>>);
      vi.mocked(s.spawner.spawnDaemon).mockResolvedValue(daemonState({ port: 52400, url: 'http://127.0.0.1:52400' }) as Awaited<ReturnType<typeof s.spawner.spawnDaemon>>);
      return s;
    }

    it.each([
      ['a live daemon of an older CLI', {}],
      ['a daemon that is no longer alive', { pid: 9999999, version: '0.17.0', consentProtocol: 1 }],
    ])('brings back %s with every value of its state on the recorded port, never the directory\'s project', async (_label, extra) => {
      const s = await arrangeState({ ...OLDER, ...extra }, { version: 1, profile: 'p', updatedAt: '', port: 52400 });
      const { refreshClaudeCodeOtlpEndpoint } = await import('../connectors/claude-code-otlp-endpoint.js');

      await s.ensureOtlpProxy(AGENT);

      expect(vi.mocked(s.spawner.spawnDaemon).mock.calls[0][0]).toEqual({ ...FROM_STATE, port: 52400 });
      expect(s.ConfigLoader.load).not.toHaveBeenCalled();
      expect(s.daemon.writeConnectionRecord).not.toHaveBeenCalled();
      expect(refreshClaudeCodeOtlpEndpoint).toHaveBeenCalledWith(expect.objectContaining({ port: 52400 }));
    });

    it('starts from the state of a daemon that died between the lock-free read and the lock', async () => {
      const s = await arrangeState(OLDER);
      // The lock-free read sees it alive; every read under the lock finds the same state with its process gone.
      vi.mocked(s.daemon.readState)
        .mockResolvedValueOnce(daemonState(OLDER) as Awaited<ReturnType<typeof s.daemon.readState>>)
        .mockResolvedValue(daemonState({ ...OLDER, pid: 9999999 }) as Awaited<ReturnType<typeof s.daemon.readState>>);

      await s.ensureOtlpProxy(AGENT);

      expect(vi.mocked(s.spawner.spawnDaemon).mock.calls[0][0]).toEqual({ ...FROM_STATE, port: 52311 });
      expect(s.ConfigLoader.load).not.toHaveBeenCalled();
    });

    it('stops the older daemon, writes its state back, then spawns', async () => {
      const s = await arrangeState(OLDER);

      await s.ensureOtlpProxy(AGENT);

      const order = (fn: unknown) => vi.mocked(fn as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0];
      expect(s.daemon.writeState).toHaveBeenCalledWith(expect.objectContaining(OLDER));
      expect(order(s.daemon.stopDaemon)).toBeLessThan(order(s.daemon.writeState));
      expect(order(s.daemon.writeState)).toBeLessThan(order(s.spawner.spawnDaemon));
    });

    it('a replacement whose spawn fails throws, its written-back state left for the next hook', async () => {
      const s = await arrangeState(OLDER);
      vi.mocked(s.spawner.spawnDaemon).mockRejectedValue(new Error('Daemon failed to start within 5 seconds'));

      await expect(s.ensureOtlpProxy(AGENT)).rejects.toThrow('Daemon failed to start within 5 seconds');

      expect(s.daemon.writeState).toHaveBeenCalledWith(expect.objectContaining(OLDER));
      expect(s.daemon.stopDaemon).toHaveBeenCalled();
    });

    it('asks for the older daemon\'s port when the record has none, leaving the port rule to the spawn', async () => {
      const s = await arrangeState(OLDER);

      await s.ensureOtlpProxy(AGENT);

      const [spawned] = vi.mocked(s.spawner.spawnDaemon).mock.calls[0];
      expect(spawned).toMatchObject({ port: 52311, writeRecord: false });
      expect(spawned).not.toHaveProperty('recordPort');
    });

    it('passes no project when the daemon ran without one', async () => {
      const s = await arrangeState({ ...OLDER, project: undefined, projectBinding: undefined });

      await s.ensureOtlpProxy(AGENT);

      expect(vi.mocked(s.spawner.spawnDaemon).mock.calls[0][0]).not.toHaveProperty('project');
    });

    it.each([
      ['a global profile of the state\'s name', { name: 'p', model: 'm1' }, 'm1'],
      ['a legacy global config answering default for another name', { name: 'default', model: 'm1' }, undefined],
    ])('a state with neither version nor model takes the model of %s', async (_label, globalProfile, model) => {
      const s = await arrangeState({ ...OLDER, version: undefined, model: undefined });
      vi.mocked(s.ConfigLoader.loadGlobalConfigProfile).mockResolvedValue(globalProfile);

      await s.ensureOtlpProxy(AGENT);

      expect(s.ConfigLoader.loadGlobalConfigProfile).toHaveBeenCalledWith('p');
      expect(vi.mocked(s.spawner.spawnDaemon).mock.calls[0][0].model).toBe(model);
    });

    it('a state with a version and no model takes the model of the global profile of the state\'s name', async () => {
      const s = await arrangeState({ ...OLDER, model: undefined });
      vi.mocked(s.ConfigLoader.loadGlobalConfigProfile).mockResolvedValue({ name: 'p', model: 'm1' });

      await s.ensureOtlpProxy(AGENT);

      expect(vi.mocked(s.spawner.spawnDaemon).mock.calls[0][0].model).toBe('m1');
    });

    /** The state of a live older daemon that names no upstream. */
    const NO_UPSTREAM = { ...OLDER, targetUrl: undefined };

    /** `arrangeState` over {@link NO_UPSTREAM}, whose daemon runs until `stopDaemon` is called. */
    async function arrangeLiveNoUpstream(record: Record<string, unknown> | null = { version: 1, profile: 'p', updatedAt: '' }) {
      const s = await arrangeState(NO_UPSTREAM, record);
      const live = daemonState(NO_UPSTREAM) as Awaited<ReturnType<typeof s.daemon.readState>>;
      let stopped = false;
      vi.mocked(s.daemon.stopDaemon).mockImplementation(async () => { stopped = true; });
      vi.mocked(s.daemon.readState).mockImplementation(async () => (stopped ? null : live));
      vi.mocked(s.daemon.checkStatus).mockImplementation(async () =>
        (stopped ? { running: false, state: null } : { running: true, state: live }));
      return s;
    }

    it.each([
      ['on the recorded profile', { version: 1, profile: 'p', updatedAt: '' }],
    ])('a live older daemon whose state names no upstream is stopped, then replaced by today\'s cold start %s', async (_label, record) => {
      const s = await arrangeLiveNoUpstream(record);

      await s.ensureOtlpProxy(AGENT);

      const order = (fn: unknown) => vi.mocked(fn as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0];
      expect(s.daemon.stopDaemon).toHaveBeenCalledTimes(1);
      expect(order(s.daemon.stopDaemon)).toBeLessThan(order(s.spawner.spawnDaemon));
      expect(s.ConfigLoader.load).toHaveBeenCalledWith(process.cwd(), record ? { name: 'p' } : undefined);
      expect(vi.mocked(s.spawner.spawnDaemon).mock.calls[0][0]).toMatchObject({
        profile: 'p', targetUrl: 'https://x.example.com/api', project: 'C', model: 'm-dir', port: 52311,
      });
      expect(s.daemon.seedConnectionRecord).not.toHaveBeenCalledWith(expect.objectContaining({ version: '0.16.0' }));
    });

    it('keeps: a live older daemon whose state names no upstream, the recorded profile not found — nothing stopped or spawned', async () => {
      const s = await arrangeLiveNoUpstream();
      vi.mocked(s.ConfigLoader.loadLocalConfigProfile).mockResolvedValue({});

      await s.ensureOtlpProxy(AGENT);

      expect(s.daemon.stopDaemon).not.toHaveBeenCalled();
      expect(s.spawner.spawnDaemon).not.toHaveBeenCalled();
    });

    it('keeps: a live older daemon whose state names no upstream and no record — nothing stopped or spawned', async () => {
      const s = await arrangeLiveNoUpstream(null);
      vi.mocked(s.ConfigLoader.load).mockResolvedValue({ name: 'p', baseUrl: '' } as Awaited<ReturnType<typeof s.ConfigLoader.load>>);

      await s.ensureOtlpProxy(AGENT);

      expect(s.daemon.stopDaemon).not.toHaveBeenCalled();
      expect(s.spawner.spawnDaemon).not.toHaveBeenCalled();
    });

    it.each(['UserPromptSubmit', 'PostCompact'])(
      'keeps: claude-code-otlp on %s adopts a live older daemon whose state names no upstream as it is',
      async (event) => {
        const s = await arrangeLiveNoUpstream();

        await s.ensureOtlpProxy('claude-code-otlp', event);

        expect(s.daemon.seedConnectionRecord).toHaveBeenCalledWith(expect.objectContaining(NO_UPSTREAM));
        expect(s.daemon.stopDaemon).not.toHaveBeenCalled();
        expect(s.spawner.spawnDaemon).not.toHaveBeenCalled();
      }
    );

    it('keeps: a state that names no upstream of a daemon no longer alive — nothing stopped, the recorded profile started', async () => {
      const s = await arrangeState({ ...NO_UPSTREAM, pid: 9999999 });

      await s.ensureOtlpProxy(AGENT);

      expect(s.daemon.stopDaemon).not.toHaveBeenCalled();
      expect(s.ConfigLoader.load).toHaveBeenCalledWith(process.cwd(), { name: 'p' });
      expect(vi.mocked(s.spawner.spawnDaemon).mock.calls[0][0]).toMatchObject({
        profile: 'p', targetUrl: 'https://x.example.com/api', project: 'C', model: 'm-dir',
      });
    });

    /** A live daemon of an older CLI that wrote no version. */
    const UNVERSIONED = { ...OLDER, version: undefined };

    it.each([
      ['claude-code-otlp', 'UserPromptSubmit'],
      ['claude-code-otlp', 'PostCompact'],
    ])('%s on %s adopts a live older daemon as it is, stopping nothing', async (agent, event) => {
      const s = await arrangeState(UNVERSIONED);

      await s.ensureOtlpProxy(agent, event);

      expect(s.daemon.stopDaemon).not.toHaveBeenCalled();
      expect(s.spawner.spawnDaemon).not.toHaveBeenCalled();
      expect(s.daemon.seedConnectionRecord).toHaveBeenCalledWith(expect.objectContaining(UNVERSIONED));
    });

    it.each([
      ['copilot-chat-otlp', 'UserPromptSubmit'],
      ['copilot-cli-otlp', 'UserPromptSubmit'],
      ['claude-code-otlp', 'PostToolUse'],
      ['claude', undefined],
    ])('%s on %s replaces a live older daemon from its state', async (agent, event) => {
      const s = await arrangeState(UNVERSIONED);

      await s.ensureOtlpProxy(agent, event);

      expect(s.daemon.stopDaemon).toHaveBeenCalledTimes(1);
      expect(vi.mocked(s.spawner.spawnDaemon).mock.calls[0][0]).toMatchObject({ project: 'B', gatewayKey: 'k' });
    });

    it('claude-code-otlp on UserPromptSubmit with no live daemon starts one', async () => {
      const s = await arrangeState({ ...UNVERSIONED, pid: 9999999 });

      await s.ensureOtlpProxy(AGENT, 'UserPromptSubmit');

      expect(vi.mocked(s.spawner.spawnDaemon).mock.calls[0][0]).toMatchObject({ project: 'B', gatewayKey: 'k' });
    });

    it('throws the lock error and stops or spawns nothing when the lock stays held past its budget', async () => {
      const s = await arrangeState(OLDER);

      await withOwnLockHome(async (lockPath) => {
        await writeFile(lockPath, OTHER_LOCK_HOLDER);
        const clock = advancingClock();
        try {
          await expect(s.ensureOtlpProxy(AGENT)).rejects.toThrow('Another codemie process is starting or stopping the proxy');
        } finally {
          clock.mockRestore();
        }
      });

      expect(s.daemon.stopDaemon).not.toHaveBeenCalled();
      expect(s.spawner.spawnDaemon).not.toHaveBeenCalled();
    });
  });

  it.each([
    ['with a record', { version: 1, profile: 'p', updatedAt: '' }],
  ])('a cold start %s spawns the loaded config\'s values', async (_label, record) => {
    const s = await arrange(record, { name: 'p' }, {}, {
      name: 'p', codeMieProject: 'A', model: 'm1', baseUrl: 'https://t', provider: 'ai-run-sso',
      ssoConfig: { apiUrl: 'https://s' }, codeMieUrl: 'https://c',
    });
    vi.mocked(s.ConfigLoader.getActiveProfileName).mockResolvedValue('p');
    vi.mocked(s.ConfigLoader.resolveProfileIdentity).mockResolvedValue(
      { state: 'own', profileName: 'p', shared: {}, identity: {} } as unknown as Awaited<ReturnType<typeof s.ConfigLoader.resolveProfileIdentity>>
    );

    try {
      await s.ensureOtlpProxy(AGENT);
    } finally {
      vi.mocked(s.ConfigLoader.resolveProfileIdentity).mockReset();
    }

    expect(vi.mocked(s.spawner.spawnDaemon).mock.calls[0][0]).toEqual({
      targetUrl: 'https://t', provider: 'ai-run-sso', profile: 'p', model: 'm1', port: 4001, project: 'A',
      projectBinding: 'own', syncApiUrl: 'https://s', syncCodeMieUrl: 'https://c', writeRecord: true, recordPort: true,
    });
  });

  it('respawns on the port the Claude settings point at and re-points them at the new daemon', async () => {
    const s = await arrange();
    const { readConfiguredOtlpPort, refreshClaudeCodeOtlpEndpoint } = await import('../connectors/claude-code-otlp-endpoint.js');
    // Stale state on P1, settings on P1, 4001 busy: the daemon falls back to P2.
    vi.mocked(s.daemon.readState).mockResolvedValue(daemonState({ pid: 999999, port: 62380 }) as Awaited<ReturnType<typeof s.daemon.readState>>);
    const actual = await vi.importActual<typeof import('../connectors/claude-code-otlp-endpoint.js')>('../connectors/claude-code-otlp-endpoint.js');
    const { getClaudeSettingsPath } = await import('@/agents/plugins/claude-code-otlp/claude-code-otlp.allowlist.js');
    const home = await mkdtemp(join(tmpdir(), 'otlp-respawn-'));
    const settingsPath = join(home, '.claude', 'settings.json');
    await mkdir(join(home, '.claude'));
    await writeFile(settingsPath, JSON.stringify({ theme: 'dark', env: {
      OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:62380/v1/analytics/otlp',
      OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Bearer old-key',
    } }));
    vi.mocked(getClaudeSettingsPath).mockReturnValue(settingsPath);
    vi.mocked(readConfiguredOtlpPort).mockImplementationOnce(actual.readConfiguredOtlpPort);
    vi.mocked(refreshClaudeCodeOtlpEndpoint).mockImplementationOnce(actual.refreshClaudeCodeOtlpEndpoint);
    const respawned = daemonState({ port: 60005, url: 'http://127.0.0.1:60005' });
    vi.mocked(s.spawner.spawnDaemon).mockResolvedValue(respawned as Awaited<ReturnType<typeof s.spawner.spawnDaemon>>);

    try {
      await s.ensureOtlpProxy(AGENT);
      expect(s.spawner.spawnDaemon).toHaveBeenCalledWith(expect.objectContaining({ port: 62380 }));
      const saved = JSON.parse(await readFile(settingsPath, 'utf-8'));
      expect(saved.env.OTEL_EXPORTER_OTLP_ENDPOINT).toBe(`${respawned.url}/v1/analytics/otlp`);
      expect(saved.env.OTEL_EXPORTER_OTLP_HEADERS).toBe(`Authorization=Bearer ${respawned.gatewayKey}`);
      expect(saved.theme).toBe('dark');
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it('falls back to the last daemon port, then the default, when the settings name none', async () => {
    const s = await arrange();

    vi.mocked(s.daemon.readState).mockResolvedValue(daemonState({ pid: 999999, port: 62380 }) as Awaited<ReturnType<typeof s.daemon.readState>>);
    await s.ensureOtlpProxy(AGENT);
    expect(s.spawner.spawnDaemon).toHaveBeenLastCalledWith(expect.objectContaining({ port: 62380 }));

    vi.mocked(s.daemon.readState).mockResolvedValue(null);
    await s.ensureOtlpProxy(AGENT);
    expect(s.spawner.spawnDaemon).toHaveBeenLastCalledWith(expect.objectContaining({ port: 4001 }));
  });

  it('re-points the settings at an already-running daemon without spawning', async () => {
    const s = await arrange();
    const { refreshClaudeCodeOtlpEndpoint } = await import('../connectors/claude-code-otlp-endpoint.js');
    const running = daemonState({ port: 60005, url: 'http://127.0.0.1:60005' });
    vi.mocked(s.daemon.readState).mockResolvedValue(running as Awaited<ReturnType<typeof s.daemon.readState>>);

    await s.ensureOtlpProxy(AGENT);

    expect(s.spawner.spawnDaemon).not.toHaveBeenCalled();
    expect(refreshClaudeCodeOtlpEndpoint).toHaveBeenCalledWith(running);
    expect(s.daemon.seedConnectionRecord).toHaveBeenCalledWith(running);
  });

  // The start-time check is POSIX (`ps etime`); on Windows the daemon is judged by its pid alone, covered in daemon-manager.test.ts
  it.skipIf(process.platform === 'win32')('starts the proxy when the state names a pid that now belongs to another process', async () => {
    const { ensureOtlpProxy } = await import('../otlp-cold-start.js');
    const { readState, checkStatus } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    const { isOwnerAlive } = await import('@/utils/processes.js');
    vi.mocked(readState).mockResolvedValue(daemonState() as Awaited<ReturnType<typeof readState>>);
    // Persistent, not Once: the cold start re-checks for a daemon after resolving the profile
    vi.mocked(isOwnerAlive).mockResolvedValue(false);
    // The mock outlives resetModules, so the next test would inherit the "foreign process" answer
    vi.mocked(checkStatus).mockResolvedValue({ running: false, state: null });
    vi.mocked(spawnDaemon).mockResolvedValue(
      daemonState({ telemetryMode: 'claude-code-otlp' }) as Awaited<ReturnType<typeof spawnDaemon>>
    );
    await setupHappyMocks();
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => {});

    try {
      await ensureOtlpProxy('claude-code-otlp');
    } finally {
      consoleLog.mockRestore();
      vi.mocked(isOwnerAlive).mockImplementation(async () => true);
    }

    expect(spawnDaemon).toHaveBeenCalled();
  });

  it('starts nothing while the state\'s daemon runs', async () => {
    const { ensureOtlpProxy } = await import('../otlp-cold-start.js');
    const { readState } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    const { processStartedAt } = await import('@/utils/processes.js');
    vi.mocked(readState).mockResolvedValue(
      daemonState({ startedAt: new Date(processStartedAt()).toISOString() }) as Awaited<ReturnType<typeof readState>>
    );
    await setupHappyMocks();

    await ensureOtlpProxy('claude-code-otlp');

    expect(spawnDaemon).not.toHaveBeenCalled();
  });

  // The start-time check is POSIX (`ps etime`); on Windows the daemon is judged by its pid alone, covered in daemon-manager.test.ts
  it.skipIf(process.platform === 'win32')('starts nothing for an old-format state written 10 minutes after its daemon started', async () => {
    const { ensureOtlpProxy } = await import('../otlp-cold-start.js');
    const { readState } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    const processes = await import('@/utils/processes.js');
    const exec = await import('@/utils/exec.js');
    const actual = await vi.importActual<typeof import('@/utils/processes.js')>('@/utils/processes.js');
    const now = Date.parse('2026-10-31T12:00:00Z');
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    vi.spyOn(Date, 'now').mockReturnValue(now);
    // `ps` reports the daemon running for 20 minutes; its state names a start 10 minutes in
    vi.spyOn(exec, 'exec').mockResolvedValue({ code: 0, stdout: '20:00\n', stderr: '' });
    vi.mocked(processes.isOwnerAlive).mockImplementation(actual.isOwnerAlive);
    vi.mocked(readState).mockResolvedValue(
      daemonState({ startedAt: new Date(now - 600_000).toISOString() }) as Awaited<ReturnType<typeof readState>>
    );
    await setupHappyMocks();

    try {
      await ensureOtlpProxy('claude-code-otlp');
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform });
      vi.mocked(processes.isOwnerAlive).mockImplementation(async () => true);
      vi.restoreAllMocks();
    }

    expect(spawnDaemon).not.toHaveBeenCalled();
  });

  describe('the stored background destination drives the daemon\'s sync URLs, never its request project (background-destination-consent)', () => {
    /** Destination X, saved by an earlier connect; the profile the daemon runs on (Y) names another project and environment. */
    const STORED = {
      project: 'X-proj',
      environmentUrl: 'https://x-env.example.com/code-assistant-api',
      owner: 'x@example.com',
      loginUrl: 'https://x-env.example.com',
    };
    const FROM_X = {
      syncApiUrl: 'https://x-env.example.com/code-assistant-api',
      syncCodeMieUrl: 'https://x-env.example.com',
    };

    beforeEach(() => {
      vi.stubEnv('CODEMIE_HOME', clientHome);
    });

    async function storeX(): Promise<void> {
      const { writeStoredDestination } = await import('@/cli/commands/shared/analytics-collection/stored-destination.js');
      await writeStoredDestination(STORED);
    }

    it('ensureDaemon for profile Y spawns with X\'s sync API URL and sync CodeMie URL and the profile\'s own project', async () => {
      await storeX();
      const s = await arrange();
      const { ensureDaemon, buildRequestedConfig } = await import('../connect-orchestrator.js');
      const config = await s.ConfigLoader.load(process.cwd(), { name: 'p' });

      await ensureDaemon(await buildRequestedConfig('p', config, undefined, 4001), config, false, false, false);

      expect(s.spawner.spawnDaemon).toHaveBeenCalledTimes(1);
      expect(vi.mocked(s.spawner.spawnDaemon).mock.calls[0][0]).toMatchObject({ profile: 'p', project: 'proj', ...FROM_X });
    });

    it('does not restart a daemon running with the profile\'s own project, whatever project is stored', async () => {
      await storeX();
      const s = await arrange();
      const { ensureDaemon, buildRequestedConfig } = await import('../connect-orchestrator.js');
      const { checkProxyHealth } = await import('../health-check.js');
      vi.mocked(checkProxyHealth).mockResolvedValue({ healthy: true } as Awaited<ReturnType<typeof checkProxyHealth>>);
      const running = matchingDesktopState({ project: 'proj', ...FROM_X });
      vi.mocked(s.daemon.checkStatus).mockResolvedValue({ running: true, state: running as never });
      const config = await s.ConfigLoader.load(process.cwd(), { name: 'p' });
      expect(config.codeMieProject).toBe('proj');

      await ensureDaemon(await buildRequestedConfig('p', config, undefined, 4001), config, false, false, false);

      expect(s.daemon.stopDaemon).not.toHaveBeenCalled();
      expect(s.spawner.spawnDaemon).not.toHaveBeenCalled();
    });

    it('a hook cold start on the recorded profile spawns with X\'s values', async () => {
      await storeX();
      const s = await arrange();

      await s.ensureOtlpProxy(AGENT);

      expect(vi.mocked(s.spawner.spawnDaemon).mock.calls[0][0]).toMatchObject({ profile: 'p', project: 'proj', ...FROM_X });
    });

    it('a start from a dead daemon\'s state takes X\'s sync URLs and keeps the state\'s project', async () => {
      await storeX();
      const s = await arrange();
      vi.mocked(s.daemon.readState).mockResolvedValue(daemonState({
        pid: 9999999, targetUrl: 'https://t2', provider: 'x', project: 'B', syncApiUrl: 'https://s2', syncCodeMieUrl: 'https://c2',
      }) as Awaited<ReturnType<typeof s.daemon.readState>>);

      await s.ensureOtlpProxy(AGENT);

      expect(vi.mocked(s.spawner.spawnDaemon).mock.calls[0][0]).toMatchObject({ targetUrl: 'https://t2', project: 'B', ...FROM_X });
    });

    it('an unreadable stored destination: the hook cold start starts nothing and does not throw', async () => {
      await writeFile(join(clientHome, 'background-destination.json'), '{broken');
      const s = await arrange();

      await expect(s.ensureOtlpProxy(AGENT)).resolves.toBeUndefined();

      expect(s.spawner.spawnDaemon).not.toHaveBeenCalled();
      expectNoConsoleNoExit();
    });
  });
});

describe('runCodexDesktop', () => {
  // resetModules BEFORE each case: connect-orchestrator.js is cached by earlier
  // describes, and vi.doMock only affects modules imported after the registry is
  // clear. Without this the first case silently runs the real connector.
  beforeEach(() => { vi.resetModules(); });
  afterEach(async () => {
    vi.doUnmock('../connectors/codex-desktop.js');
    await trackLogger();
    vi.resetModules();
  });

  const codexDesktopMock = (overrides: Record<string, unknown> = {}) => ({
    findCodexDesktopApp: vi.fn().mockReturnValue('/Applications/ChatGPT.app'),
    getCodexDesktopConfigPath: vi.fn().mockReturnValue('/tmp/config.toml'),
    getCodexDesktopStatePath: vi.fn().mockReturnValue('/tmp/state.json'),
    getCodexDesktopAppCandidates: vi.fn().mockReturnValue(['/Applications/ChatGPT.app']),
    discoverCodexModels: vi.fn().mockResolvedValue(['gpt-5-codex']),
    selectCodexModel: vi.fn().mockReturnValue('gpt-5-codex'),
    writeCodexDesktopConfig: vi.fn().mockResolvedValue({}),
    ...overrides,
  });

  it('surfaces a connector failure as a failed target rather than throwing', async () => {
    vi.doMock('../connectors/codex-desktop.js', () => codexDesktopMock({
      discoverCodexModels: vi.fn().mockRejectedValue(new Error('proxy down')),
    }));

    const { runCodexDesktopForTest } = await import('../connect-orchestrator.js');
    const result = await runCodexDesktopForTest(
      { url: 'http://127.0.0.1:4001', gatewayKey: 'k' } as never,
      {}
    );

    expect(result.ok).toBe(false);
    expect(result.error).toContain('proxy down');
  });

  it('fails with an app-not-found message when detection finds nothing', async () => {
    vi.doMock('../connectors/codex-desktop.js', () => codexDesktopMock({
      findCodexDesktopApp: vi.fn().mockReturnValue(null),
    }));

    const { runCodexDesktopForTest } = await import('../connect-orchestrator.js');
    const result = await runCodexDesktopForTest(
      { url: 'http://127.0.0.1:4001', gatewayKey: 'k' } as never,
      {}
    );

    expect(result.ok).toBe(false);
    expect(result.error).toContain('ChatGPT.app');
    expect(result.error).toContain('--overwrite');
    expect(result.error).not.toContain('--force');
    // The story guarantees nothing is written when the app is absent, so the
    // message alone is not enough — the writer must never have been reached.
    const { writeCodexDesktopConfig } = await import('../connectors/codex-desktop.js');
    expect(writeCodexDesktopConfig).not.toHaveBeenCalled();
  });

  it('writes the config and succeeds when the app is present', async () => {
    const write = vi.fn().mockResolvedValue({});
    vi.doMock('../connectors/codex-desktop.js', () => codexDesktopMock({
      writeCodexDesktopConfig: write,
    }));

    const { runCodexDesktopForTest } = await import('../connect-orchestrator.js');
    const result = await runCodexDesktopForTest(
      { url: 'http://127.0.0.1:4001', gatewayKey: 'k' } as never,
      {}
    );

    expect(result.ok).toBe(true);
    expect(write).toHaveBeenCalledWith(expect.objectContaining({
      baseUrl: 'http://127.0.0.1:4001/v1',
      gatewayKey: 'k',
      model: 'gpt-5-codex',
    }));
  });

  it('proceeds past a missing app when --overwrite is set', async () => {
    vi.doMock('../connectors/codex-desktop.js', () => codexDesktopMock({
      findCodexDesktopApp: vi.fn().mockReturnValue(null),
    }));

    const { runCodexDesktopForTest } = await import('../connect-orchestrator.js');
    const result = await runCodexDesktopForTest(
      { url: 'http://127.0.0.1:4001', gatewayKey: 'k' } as never,
      { overwrite: true }
    );

    expect(result.ok).toBe(true);
  });
});

describe('targets that once needed another identity, over one daemon', () => {
  let console_: ReturnType<typeof spyConsole>;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    process.exitCode = 0;
    console_ = spyConsole();
  });

  afterEach(() => {
    console_.restore();
    process.exitCode = 0;
  });

  async function arrangeFresh(): Promise<void> {
    await setupHappyMocks();
    const { checkStatus, readState } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    vi.mocked(checkStatus).mockResolvedValue({ running: false, state: null });
    vi.mocked(readState).mockResolvedValue(null);
    vi.mocked(spawnDaemon).mockResolvedValue(daemonState() as Awaited<ReturnType<typeof spawnDaemon>>);
  }

  it('--omp --vscode writes both targets over one daemon', async () => {
    await arrangeFresh();
    const { spawnDaemon } = await import('../daemon-manager.js');
    const { writeVsCodeLanguageModelsConfig } = await import('../connectors/vscode.js');
    const { writeOmpExtension } = await import('../connectors/omp.js');
    vi.mocked(writeVsCodeLanguageModelsConfig).mockResolvedValue({ configPath: '/vscode/models.json', requiresSecretConfiguration: false, modelCount: 5 });
    vi.mocked(writeOmpExtension).mockResolvedValue({ path: '/x', changed: true });
    const { connectTargets } = await import('../connect-orchestrator.js');

    await connectTargets({ targets: { omp: true, vscode: true } });

    expect(spawnDaemon).toHaveBeenCalledTimes(1);
    expect(writeVsCodeLanguageModelsConfig).toHaveBeenCalled();
    expect(writeOmpExtension).toHaveBeenCalled();
    expect(process.exitCode).toBe(0);
  });

  it('restartDaemon alone replaces the daemon only: a foreign omp extension is not overwritten', async () => {
    await arrangeFresh();
    const { writeOmpExtension } = await import('../connectors/omp.js');
    vi.mocked(writeOmpExtension).mockResolvedValue({ path: '/x', changed: true });
    const { connectTargets } = await import('../connect-orchestrator.js');

    await connectTargets({ targets: { omp: true }, restartDaemon: true });

    expect(writeOmpExtension).toHaveBeenCalledWith({ overwrite: false });
  });

  it('--overwrite reaches the omp writer', async () => {
    await arrangeFresh();
    const { writeOmpExtension } = await import('../connectors/omp.js');
    vi.mocked(writeOmpExtension).mockResolvedValue({ path: '/x', changed: true });
    const { connectTargets } = await import('../connect-orchestrator.js');

    await connectTargets({ targets: { omp: true }, overwrite: true });

    expect(writeOmpExtension).toHaveBeenCalledWith({ overwrite: true });
  });

  it.each([
    ['--scope', { scope: 'project' as const }],
    ['--yes', { yes: true }],
  ])('%s without an analytics connector target warns that it has no effect', async (flag, extra) => {
    await arrangeFresh();
    const { writeOmpExtension } = await import('../connectors/omp.js');
    vi.mocked(writeOmpExtension).mockResolvedValue({ path: '/x', changed: true });
    const { connectTargets } = await import('../connect-orchestrator.js');

    await connectTargets({ targets: { omp: true }, ...extra });

    expect(console_.log()).toHaveBeenCalledWith(expect.stringContaining(`${flag} has no effect`));
    expect(writeOmpExtension).toHaveBeenCalled();
  });

  it('--scope and --yes with an analytics connector target print no ignored-flag warning', async () => {
    await arrangeFresh();
    const { connectTargets } = await import('../connect-orchestrator.js');

    await connectTargets({ targets: { claudeCodeOtlp: true }, scope: 'project', yes: true });

    expect(console_.log()).not.toHaveBeenCalledWith(expect.stringContaining('has no effect'));
  });

  it('an omitted --scope reaches the Copilot CLI writer as the user scope', async () => {
    await arrangeFresh();
    const write = vi.fn().mockResolvedValue({ hookEvents: 1, hookFilePath: '/h', allowlist: [] });
    vi.doMock('../connectors/copilot-cli-otlp.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../connectors/copilot-cli-otlp.js')>()),
      writeCopilotCliOtlpConfig: write,
    }));
    try {
      const { connectTargets } = await import('../connect-orchestrator.js');

      await connectTargets({ targets: { copilotCliOtlp: true } });

      expect(write).toHaveBeenCalledWith({ scope: 'user' });
    } finally {
      vi.doUnmock('../connectors/copilot-cli-otlp.js');
    }
  });

  it('--codex-desktop --claude-desktop prints no warning', async () => {
    await arrangeFresh();
    vi.doMock('../connectors/codex-desktop.js', () => ({
      discoverCodexModels: vi.fn().mockResolvedValue([]),
      findCodexDesktopApp: vi.fn().mockResolvedValue('/Applications/ChatGPT.app'),
      getCodexDesktopAppCandidates: vi.fn().mockReturnValue(['/Applications/ChatGPT.app']),
      getCodexDesktopConfigPath: vi.fn().mockReturnValue('/mock/codex/config.toml'),
      getCodexDesktopStatePath: vi.fn().mockReturnValue('/mock/codex/state.json'),
      selectCodexModel: vi.fn().mockReturnValue('gpt-5'),
      writeCodexDesktopConfig: vi.fn().mockResolvedValue(undefined),
    }));
    const { connectDesktop: writeDesktopConfig } = await import('../connectors/desktop-connect.js');
    vi.mocked(writeDesktopConfig).mockResolvedValue({ status: 'applied', profileId: 'p', configPath: '/desktop/config.json', listing: [], report: ['Restart Claude Desktop to apply changes.'], warnings: [] });
    const { connectTargets } = await import('../connect-orchestrator.js');

    try {
      await connectTargets({ targets: { codexDesktop: true, claudeDesktop: true } });
    } finally {
      vi.doUnmock('../connectors/codex-desktop.js');
    }

    const printed = console_.log().mock.calls.map(([message]) => stripAnsi(String(message))).join('\n');
    expect(printed).toContain('Codex Desktop configured');
    expect(printed).not.toContain('Warning');
    expect(process.exitCode).toBe(0);
  });

  it('keeps omp when combined with the Claude Code VS Code extension', async () => {
    await arrangeFresh();
    const { writeVsCodeClaudeCodeConfig } = await import('../connectors/vscode-claude-code.js');
    const { writeOmpExtension } = await import('../connectors/omp.js');
    vi.mocked(writeVsCodeClaudeCodeConfig).mockResolvedValue({ path: '/x' } as Awaited<ReturnType<typeof writeVsCodeClaudeCodeConfig>>);
    vi.mocked(writeOmpExtension).mockResolvedValue({ path: '/x', changed: true });
    const { connectTargets } = await import('../connect-orchestrator.js');

    await connectTargets({ targets: { omp: true, vscodeClaudeCode: true } });

    expect(writeVsCodeClaudeCodeConfig).toHaveBeenCalled();
    expect(writeOmpExtension).toHaveBeenCalled();
    expect(process.exitCode).toBe(0);
  });

  it('spawns with no identity for omp when Claude Code analytics is declined', async () => {
    await arrangeFresh();
    const { spawnDaemon } = await import('../daemon-manager.js');
    const { writeClaudeCodeOtlpConfig } = await import('../connectors/claude-code-otlp.js');
    const { writeOmpExtension } = await import('../connectors/omp.js');
    const { promptAnalyticsConfirmation } = await import('../prompts/analytics-confirmation.js');
    vi.mocked(promptAnalyticsConfirmation).mockResolvedValueOnce('cancel');
    vi.mocked(writeOmpExtension).mockResolvedValue({ path: '/x', changed: true });
    const { connectTargets } = await import('../connect-orchestrator.js');

    await connectTargets({ targets: { omp: true, claudeCodeOtlp: true } });

    expect(writeClaudeCodeOtlpConfig).not.toHaveBeenCalled();
    expect(writeOmpExtension).toHaveBeenCalledTimes(1);
    expect(vi.mocked(spawnDaemon).mock.calls[0][0]).not.toHaveProperty('clientType');
    expect(process.exitCode).toBe(0);
  });
});

describe('assertSsoCredentials', () => {
  const BASE_URL = 'https://x.example.com/api';
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;
  let exitSpy: ReturnType<typeof vi.spyOn>;
  const lookup = vi.fn();

  beforeEach(() => {
    vi.resetModules();
    lookup.mockReset();
    vi.doMock('../../../../providers/plugins/sso/auth/index.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../../../../providers/plugins/sso/auth/index.js')>()),
      resolveSSOAuth: lookup,
    }));
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((code?: string | number | null | undefined) => {
      throw new Error(`process.exit:${code}`);
    });
  });

  afterEach(async () => {
    consoleErrorSpy.mockRestore();
    exitSpy.mockRestore();
    vi.doUnmock('../../../../providers/plugins/sso/auth/index.js');
    await trackLogger();
    vi.resetModules();
  });

  it('throws the missing-login message with the login URL line when no credentials are stored', async () => {
    lookup.mockResolvedValue(null);
    const { assertSsoCredentials } = await import('../connect-orchestrator.js');
    const { ConfigurationError } = await import('../../../../utils/errors.js');
    const { ConfigLoader } = await import('../../../../utils/config.js');
    vi.mocked(ConfigLoader.getActiveProfileName).mockResolvedValueOnce('other');

    const thrown = await assertSsoCredentials(BASE_URL, 'p', 'https://x.example.com').catch((e: unknown) => e);

    expect(thrown).toBeInstanceOf(ConfigurationError);
    expect((thrown as Error).message).toBe(
      "No active CodeMie session for profile 'p'.\n  Sign in first — run: codemie profile login --url https://x.example.com"
    );
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledWith({
      provider: 'ai-run-sso',
      baseUrl: BASE_URL,
      codeMieUrl: 'https://x.example.com',
    });
    expect(consoleErrorSpy).not.toHaveBeenCalled();
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('prints the bare login command when the profile is the active one', async () => {
    lookup.mockResolvedValue(null);
    const { assertSsoCredentials } = await import('../connect-orchestrator.js');
    const { ConfigLoader } = await import('../../../../utils/config.js');
    vi.mocked(ConfigLoader.getActiveProfileName).mockResolvedValueOnce('p');

    const thrown = await assertSsoCredentials(BASE_URL, 'p', 'https://x.example.com').catch((e: unknown) => e);

    expect((thrown as Error).message).toBe(
      "No active CodeMie session for profile 'p'.\n  Sign in first — run: codemie profile login"
    );
  });

  it('keeps --url for a profile that is not the active one', async () => {
    lookup.mockResolvedValue(null);
    const { assertSsoCredentials } = await import('../connect-orchestrator.js');
    const { ConfigLoader } = await import('../../../../utils/config.js');
    vi.mocked(ConfigLoader.getActiveProfileName).mockResolvedValueOnce('other');

    const thrown = await assertSsoCredentials(BASE_URL, 'p', 'https://x.example.com').catch((e: unknown) => e);

    expect((thrown as Error).message).toBe(
      "No active CodeMie session for profile 'p'.\n  Sign in first — run: codemie profile login --url https://x.example.com"
    );
  });

  it('falls back to --url when the active profile cannot be resolved', async () => {
    lookup.mockResolvedValue(null);
    const { assertSsoCredentials } = await import('../connect-orchestrator.js');
    const { ConfigLoader } = await import('../../../../utils/config.js');
    vi.mocked(ConfigLoader.getActiveProfileName).mockRejectedValueOnce(new Error('config unreadable'));

    const thrown = await assertSsoCredentials(BASE_URL, 'p').catch((e: unknown) => e);

    expect((thrown as Error).message).toBe(
      "No active CodeMie session for profile 'p'.\n  Sign in first — run: codemie profile login --url https://x.example.com"
    );
  });

  it('throws Failed to verify credentials when the lookup throws, without double-wrapping', async () => {
    lookup.mockRejectedValue(new Error('keychain locked'));
    const { assertSsoCredentials } = await import('../connect-orchestrator.js');
    const { ConfigurationError } = await import('../../../../utils/errors.js');

    const thrown = await assertSsoCredentials(BASE_URL, 'p').catch((e: unknown) => e);

    expect(thrown).toBeInstanceOf(ConfigurationError);
    expect((thrown as Error).message).toBe('Failed to verify credentials: keychain locked');
    expect(consoleErrorSpy).not.toHaveBeenCalled();
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('resolves silently when credentials are stored', async () => {
    lookup.mockResolvedValue(storedCookieAuth());
    const { assertSsoCredentials } = await import('../connect-orchestrator.js');

    await expect(assertSsoCredentials(BASE_URL, 'p')).resolves.toBeUndefined();

    expect(consoleErrorSpy).not.toHaveBeenCalled();
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('counts a stored JWT (a reverse proxy stripped the cookies) as logged in', async () => {
    lookup.mockResolvedValue(toSSOAuth({ type: 'jwt', record: { token: 'jwt', apiUrl: BASE_URL } }, BASE_URL));
    const { assertSsoCredentials } = await import('../connect-orchestrator.js');

    await expect(assertSsoCredentials(BASE_URL, 'p')).resolves.toBeUndefined();

    expect(consoleErrorSpy).not.toHaveBeenCalled();
    expect(exitSpy).not.toHaveBeenCalled();
  });
});

describe('connect while Claude Desktop is connected: no identity is passed', () => {
  let console_: ReturnType<typeof spyConsole>;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    process.exitCode = 0;
    console_ = spyConsole();
  });

  afterEach(() => {
    console_.restore();
    process.exitCode = 0;
  });

  type State = Awaited<ReturnType<typeof import('../daemon-manager.js').checkStatus>>['state'];

  /** Happy profile, Claude Desktop connected to `gatewayPort`, no record or earlier state, and the given running daemon. */
  async function arrange(gatewayPort: number, running: Record<string, unknown> | null) {
    await setupHappyMocks();
    const daemon = await import('../daemon-manager.js');
    const spawner = await import('../daemon-manager.js');
    const { checkProxyHealth } = await import('../health-check.js');
    const { readDesktopGateway } = await import('../connectors/desktop.js');
    vi.mocked(readDesktopGateway).mockResolvedValue({ port: gatewayPort });
    vi.mocked(daemon.readState).mockResolvedValue(running as State);
    vi.mocked(daemon.checkStatus).mockResolvedValue(
      running ? { running: true, state: running as State } : { running: false, state: null }
    );
    vi.mocked(checkProxyHealth).mockResolvedValue({ healthy: true, level: 'deep', code: 'ok' });
    vi.mocked(daemon.writeConnectionRecord).mockResolvedValue(true);
    vi.mocked(daemon.readConnectionRecord).mockResolvedValue(null);
    const { ConfigLoader } = await import('../../../../utils/config.js');
    vi.mocked(ConfigLoader.loadLocalConfigProfile).mockResolvedValue({});
    vi.mocked(ConfigLoader.loadGlobalConfigProfile).mockResolvedValue({});
    const { connectTargets } = await import('../connect-orchestrator.js');
    return { daemon, spawner, connectTargets };
  }

  it.each(['claude-desktop', 'claude-code-otlp', 'codex-desktop'])(
    'reuses a running daemon whose state names %s and records its port',
    async (clientType) => {
      const running = matchingDesktopState({ clientType });
      const s = await arrange(4001, running);

      await s.connectTargets({ targets: { claudeCodeOtlp: true }, yes: true });

      expect(s.spawner.spawnDaemon).not.toHaveBeenCalled();
      expect(s.daemon.stopDaemon).not.toHaveBeenCalled();
      expect(s.daemon.writeConnectionRecord).toHaveBeenCalledWith(running, 'p', { port: 4001, profileDir: null });
    }
  );

  it('a connect naming Claude Desktop spawns with no identity on the port Desktop is configured with', async () => {
    const s = await arrange(4005, null);
    const { connectDesktop: writeDesktopConfig } = await import('../connectors/desktop-connect.js');
    vi.mocked(writeDesktopConfig).mockResolvedValue({ status: 'applied', profileId: 'p', configPath: '/desktop/config.json', listing: [], report: ['Restart Claude Desktop to apply changes.'], warnings: [] });
    vi.mocked(s.spawner.spawnDaemon).mockResolvedValue(
      matchingDesktopState({ port: 4005, url: 'http://127.0.0.1:4005' }) as Awaited<ReturnType<typeof s.spawner.spawnDaemon>>
    );

    await s.connectTargets({ targets: { claudeDesktop: true } });

    const [spawned] = vi.mocked(s.spawner.spawnDaemon).mock.calls[0];
    expect(spawned.port).toBe(4005);
    expect(spawned).not.toHaveProperty('clientType');
    expect(spawned).not.toHaveProperty('telemetryMode');
  });

  it('keeps a spawn that came up off the asked port and records the port it runs on', async () => {
    const s = await arrange(4005, null);
    const spawnedState = matchingDesktopState({ port: 62000, url: 'http://127.0.0.1:62000' });
    vi.mocked(s.spawner.spawnDaemon).mockResolvedValue(spawnedState as Awaited<ReturnType<typeof s.spawner.spawnDaemon>>);

    await expect(s.connectTargets({ targets: { claudeCodeOtlp: true }, yes: true })).resolves.toEqual({ wired: true, targets: new Set(['claudeCodeOtlp']) });

    expect(s.spawner.spawnDaemon).toHaveBeenCalledWith(expect.objectContaining({ port: 4005 }));
    expect(s.daemon.stopDaemon).not.toHaveBeenCalled();
    expect(s.daemon.writeConnectionRecord).toHaveBeenCalledWith(spawnedState, 'p', { port: 62000, profileDir: null });
  });
});

describe('ensureOtlpProxy while Claude Desktop is connected: no identity is passed', () => {
  let outputSpies: Array<ReturnType<typeof vi.spyOn>>;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.doMock('../../../../providers/plugins/sso/auth/index.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../../../../providers/plugins/sso/auth/index.js')>()),
      resolveSSOAuth: vi.fn().mockResolvedValue(storedCookieAuth()),
    }));
    outputSpies = [
      vi.spyOn(process.stdout, 'write').mockImplementation(() => true),
      vi.spyOn(process.stderr, 'write').mockImplementation(() => true),
      ...(['log', 'info', 'warn', 'error'] as const).map((method) => vi.spyOn(console, method).mockImplementation(() => {})),
    ];
  });

  afterEach(async () => {
    for (const spy of outputSpies) spy.mockRestore();
    vi.doUnmock('../../../../providers/plugins/sso/auth/index.js');
    await trackLogger();
    vi.resetModules();
  });

  async function arrange(record: Record<string, unknown> | null, gatewayPort: number | null, spawnedPort: number) {
    const { ensureOtlpProxy } = await import('../otlp-cold-start.js');
    const daemon = await import('../daemon-manager.js');
    const spawner = await import('../daemon-manager.js');
    const { ConfigLoader } = await import('../../../../utils/config.js');
    const { readDesktopGateway } = await import('../connectors/desktop.js');
    const { logger } = await import('../../../../utils/logger.js');
    await setupHappyMocks();
    vi.mocked(readDesktopGateway).mockResolvedValue(gatewayPort === null ? null : { port: gatewayPort });
    vi.mocked(daemon.readState).mockResolvedValue(null);
    vi.mocked(daemon.readConnectionRecord).mockResolvedValue(record as Awaited<ReturnType<typeof daemon.readConnectionRecord>>);
    vi.mocked(daemon.checkStatus).mockResolvedValue({ running: false, state: null });
    vi.mocked(spawner.spawnDaemon).mockResolvedValue(
      daemonState({ port: spawnedPort, url: `http://127.0.0.1:${spawnedPort}` }) as Awaited<ReturnType<typeof spawner.spawnDaemon>>
    );
    vi.mocked(ConfigLoader.loadLocalConfigProfile).mockResolvedValue({ name: 'p' });
    vi.mocked(ConfigLoader.getActiveProfileName).mockResolvedValue('p');
    for (const method of ['warn', 'info', 'status', 'success'] as const) {
      outputSpies.push(vi.spyOn(logger, method).mockImplementation(() => {}));
    }
    return { ensureOtlpProxy, daemon, spawner };
  }

  function expectNoIdentity(spawned: Record<string, unknown>): void {
    expect(spawned).not.toHaveProperty('clientType');
    expect(spawned).not.toHaveProperty('telemetryMode');
  }

  it.each([
    ['a claude-code-otlp record', { version: 1, profile: 'p', clientType: 'claude-code-otlp', updatedAt: '' }],
  ])('spawns with %s on Desktop\'s gateway port, writing nothing to the console', async (_label, record) => {
    const s = await arrange(record, 4005, 4005);

    await s.ensureOtlpProxy('claude');

    const [spawned] = vi.mocked(s.spawner.spawnDaemon).mock.calls[0];
    expect(spawned.port).toBe(4005);
    expectNoIdentity(spawned as unknown as Record<string, unknown>);
    for (const spy of outputSpies.slice(0, 6)) expect(spy).not.toHaveBeenCalled();
  });

  it('keeps a spawn that came up off the asked port and points Claude Code at it, writing nothing to the console', async () => {
    const s = await arrange({ version: 1, profile: 'p', clientType: 'claude-code-otlp', updatedAt: '' }, 4005, 62000);
    const { refreshClaudeCodeOtlpEndpoint } = await import('../connectors/claude-code-otlp-endpoint.js');

    await expect(s.ensureOtlpProxy('claude-code-otlp')).resolves.toBeUndefined();

    expect(s.spawner.spawnDaemon).toHaveBeenCalledWith(expect.objectContaining({ port: 4005 }));
    expect(s.daemon.stopDaemon).not.toHaveBeenCalled();
    expect(refreshClaudeCodeOtlpEndpoint).toHaveBeenCalledWith(
      expect.objectContaining({ port: 62000, url: 'http://127.0.0.1:62000' })
    );
    for (const spy of outputSpies.slice(0, 6)) expect(spy).not.toHaveBeenCalled();
  });

  it('asks for 4001 with a legacy codex-desktop record and no port, state, OTLP endpoint or Desktop gateway', async () => {
    const s = await arrange({ version: 1, profile: 'p', clientType: 'codex-desktop', updatedAt: '' }, null, 4001);

    await s.ensureOtlpProxy('claude-code-otlp');

    const [spawned] = vi.mocked(s.spawner.spawnDaemon).mock.calls[0];
    expect(spawned.port).toBe(4001);
    expectNoIdentity(spawned as unknown as Record<string, unknown>);
  });
});

describe('connectTargets — scope confirmation pre-flight (D7, D18)', () => {
  let console_: ReturnType<typeof spyConsole>;

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    process.exitCode = 0;
    console_ = spyConsole();
    scopeReads.values = {};
    await setupHappyMocks();
    const { checkStatus, readState } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    vi.mocked(checkStatus).mockResolvedValue({ running: false, state: null });
    vi.mocked(readState).mockResolvedValue(null);
    vi.mocked(spawnDaemon).mockResolvedValue(daemonState() as Awaited<ReturnType<typeof spawnDaemon>>);
  });

  afterEach(() => {
    console_.restore();
    process.exitCode = 0;
    scopeReads.values = {};
  });

  function printedLines(): string[] {
    return console_.log().mock.calls.map(([message]) => stripAnsi(String(message)));
  }

  const connectors = [
    { id: 'claude-code-otlp', target: 'claudeCodeOtlp', label: 'Claude Code' },
    { id: 'copilot-cli-otlp', target: 'copilotCliOtlp', label: 'Copilot CLI' },
    { id: 'copilot-chat-otlp', target: 'copilotChatOtlp', label: 'Copilot Chat' },
  ] as const;

  async function writerFor(id: string): Promise<ReturnType<typeof vi.fn>> {
    const write = vi.fn().mockResolvedValue({
      hookEvents: 1, hookFilePath: '/h', settingsPath: '/s', allowlist: [],
      written: true, path: '/s', backupPath: null, envVars: 1,
    });
    if (id === 'claude-code-otlp') {
      const mod = await import('../connectors/claude-code-otlp.js');
      vi.mocked(mod.writeClaudeCodeOtlpConfig).mockImplementation(write);
    } else if (id === 'copilot-cli-otlp') {
      vi.doMock('../connectors/copilot-cli-otlp.js', async (importOriginal) => ({
        ...(await importOriginal<typeof import('../connectors/copilot-cli-otlp.js')>()),
        writeCopilotCliOtlpConfig: write,
      }));
    } else {
      vi.doMock('../connectors/copilot-chat-otlp.js', async (importOriginal) => ({
        ...(await importOriginal<typeof import('../connectors/copilot-chat-otlp.js')>()),
        writeCopilotChatOtlpConfig: write,
      }));
    }
    return write;
  }

  afterEach(() => {
    vi.doUnmock('../connectors/copilot-cli-otlp.js');
    vi.doUnmock('../connectors/copilot-chat-otlp.js');
  });

  it('a connector an aggregate set with no --scope keeps its list: no prompt and no baseline', async () => {
    scopeReads.values['copilot-cli-otlp'] = [{ scope: 'project', paths: ['/repo/a'] }];
    const { promptScopeDropConfirmation } = await import('../prompts/analytics-confirmation.js');
    const { confirmScopeDrops } = await import('../connect-scope-preflight.js');

    const baselines = await confirmScopeDrops({ copilotCliOtlp: true }, undefined, false, new Set(['copilotCliOtlp']));

    expect(promptScopeDropConfirmation).not.toHaveBeenCalled();
    expect(baselines?.size).toBe(0);
  });

  for (const c of connectors) {
    for (const scope of [undefined, 'user'] as const) {
      it(`${c.label}: lists the projects to drop and a decline changes nothing for it (scope: ${scope ?? 'omitted'})`, async () => {
        scopeReads.values[c.id] = [{ scope: 'project', paths: ['/repo/a', '/repo/b'] }];
        const write = await writerFor(c.id);
        const { promptScopeDropConfirmation } = await import('../prompts/analytics-confirmation.js');
        vi.mocked(promptScopeDropConfirmation).mockResolvedValueOnce('cancel');
        const { spawnDaemon } = await import('../daemon-manager.js');
        const { connectTargets } = await import('../connect-orchestrator.js');

        await connectTargets({ targets: { [c.target]: true }, scope });

        expect(promptScopeDropConfirmation).toHaveBeenCalledWith(
          expect.objectContaining({ paths: ['/repo/a', '/repo/b'] })
        );
        expect(write).not.toHaveBeenCalled();
        expect(spawnDaemon).not.toHaveBeenCalled();
        expect(process.exitCode).toBe(0);
      });
    }

    it(`${c.label}: a confirmed drop writes the user scope`, async () => {
      scopeReads.values[c.id] = [{ scope: 'project', paths: ['/repo/a'] }];
      const write = await writerFor(c.id);
      const { promptScopeDropConfirmation } = await import('../prompts/analytics-confirmation.js');
      const { connectTargets } = await import('../connect-orchestrator.js');

      await connectTargets({ targets: { [c.target]: true } });

      expect(promptScopeDropConfirmation).toHaveBeenCalledTimes(1);
      expect(write).toHaveBeenCalledWith(expect.objectContaining({ scope: 'user' }));
      expect(process.exitCode).toBe(0);
    });

    it(`${c.label}: non-interactive without --yes exits 1 naming --yes before SSO or the daemon`, async () => {
      scopeReads.values[c.id] = [{ scope: 'project', paths: ['/repo/a'] }];
      const write = await writerFor(c.id);
      const { isNonInteractiveEnvironment } = await import('@/utils/interactive.js');
      vi.mocked(isNonInteractiveEnvironment).mockReturnValue(true);
      const { checkStatus } = await import('../daemon-manager.js');
      const { spawnDaemon } = await import('../daemon-manager.js');
      const { promptScopeDropConfirmation } = await import('../prompts/analytics-confirmation.js');
      const { connectTargets } = await import('../connect-orchestrator.js');

      try {
        await connectTargets({ targets: { [c.target]: true }, scope: 'user' });
      } finally {
        vi.mocked(isNonInteractiveEnvironment).mockReturnValue(false);
      }

      expect(process.exitCode).toBe(1);
      expect(console.error).toHaveBeenCalledWith(expect.stringContaining('--yes'));
      expect(storedCookies).not.toHaveBeenCalled();
      expect(checkStatus).not.toHaveBeenCalled();
      expect(spawnDaemon).not.toHaveBeenCalled();
      expect(promptScopeDropConfirmation).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
    });

    it(`${c.label}: a list changed after confirmation skips the writer with a message`, async () => {
      scopeReads.values[c.id] = [
        { scope: 'project', paths: ['/repo/a'] },
        { scope: 'project', paths: ['/repo/a', '/repo/new'] },
      ];
      const write = await writerFor(c.id);
      const { connectTargets } = await import('../connect-orchestrator.js');

      await connectTargets({ targets: { [c.target]: true }, yes: true });

      expect(write).not.toHaveBeenCalled();
      expect(printedLines().some((line) => line.includes('changed after confirmation'))).toBe(true);
      expect(process.exitCode).toBe(1);
    });
  }

  it('--yes skips the scope prompt, works non-interactively and lists what is dropped', async () => {
    scopeReads.values['copilot-cli-otlp'] = [{ scope: 'project', paths: ['/repo/a'] }];
    const write = await writerFor('copilot-cli-otlp');
    const { isNonInteractiveEnvironment } = await import('@/utils/interactive.js');
    vi.mocked(isNonInteractiveEnvironment).mockReturnValue(true);
    const { promptScopeDropConfirmation } = await import('../prompts/analytics-confirmation.js');
    const { connectTargets } = await import('../connect-orchestrator.js');

    try {
      await connectTargets({ targets: { copilotCliOtlp: true }, yes: true });
    } finally {
      vi.mocked(isNonInteractiveEnvironment).mockReturnValue(false);
    }

    expect(promptScopeDropConfirmation).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledWith({ scope: 'user' });
    expect(printedLines().some((line) => line.includes('/repo/a'))).toBe(true);
    expect(process.exitCode).toBe(0);
  });

  it('--scope project asks nothing about dropping projects', async () => {
    scopeReads.values['copilot-cli-otlp'] = [{ scope: 'project', paths: ['/repo/a'] }];
    const write = await writerFor('copilot-cli-otlp');
    const { promptScopeDropConfirmation } = await import('../prompts/analytics-confirmation.js');
    const { connectTargets } = await import('../connect-orchestrator.js');

    await connectTargets({ targets: { copilotCliOtlp: true }, scope: 'project' });

    expect(promptScopeDropConfirmation).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledWith({ scope: 'project' });
  });

  it('an invalid project list needs no scope confirmation', async () => {
    scopeReads.values['copilot-cli-otlp'] = [{ invalid: 'corrupt' }];
    const write = await writerFor('copilot-cli-otlp');
    const { promptScopeDropConfirmation } = await import('../prompts/analytics-confirmation.js');
    const { connectTargets } = await import('../connect-orchestrator.js');

    await connectTargets({ targets: { copilotCliOtlp: true } });

    expect(promptScopeDropConfirmation).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledWith({ scope: 'user' });
  });

  it('a decline for one connector still connects the others', async () => {
    scopeReads.values['copilot-cli-otlp'] = [{ scope: 'project', paths: ['/repo/a'] }];
    const cli = await writerFor('copilot-cli-otlp');
    const chat = await writerFor('copilot-chat-otlp');
    const { promptScopeDropConfirmation } = await import('../prompts/analytics-confirmation.js');
    vi.mocked(promptScopeDropConfirmation).mockResolvedValueOnce('cancel');
    const { connectTargets } = await import('../connect-orchestrator.js');

    await connectTargets({ targets: { copilotCliOtlp: true, copilotChatOtlp: true } });

    expect(cli).not.toHaveBeenCalled();
    expect(chat).toHaveBeenCalledWith({ scope: 'user' });
    expect(process.exitCode).toBe(0);
  });
});

describe('connectTargets — the stored background destination (background-destination-consent)', () => {
  let console_: ReturnType<typeof spyConsole>;
  /** Destination X, saved by an earlier connect; profile `p` (project `proj`, login on x.example.com) is destination Y. */
  const X = {
    project: 'X-proj',
    environmentUrl: 'https://x-env.example.com/code-assistant-api',
    owner: 'x@example.com',
    loginUrl: 'https://x-env.example.com',
  };
  const Y = { project: 'proj', environmentUrl: HAPPY_LOGIN.apiUrl, owner: HAPPY_LOGIN.email, loginUrl: 'https://x.example.com' };
  const destinationFile = (): string => join(clientHome, 'background-destination.json');

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    process.exitCode = 0;
    console_ = spyConsole();
  });

  afterEach(() => {
    console_.restore();
    process.exitCode = 0;
    vi.doUnmock('inquirer');
  });

  async function vscodeWrites(): Promise<void> {
    const { writeVsCodeClaudeCodeConfig } = await import('../connectors/vscode-claude-code.js');
    vi.mocked(writeVsCodeClaudeCodeConfig).mockResolvedValue({ written: true, path: '/vscode/settings.json' });
  }

  async function storeX(): Promise<string> {
    const { writeStoredDestination } = await import('@/cli/commands/shared/analytics-collection/stored-destination.js');
    await writeStoredDestination(X);
    return readFile(destinationFile(), 'utf-8');
  }

  async function storedNow(): Promise<unknown> {
    const { readStoredDestination } = await import('@/cli/commands/shared/analytics-collection/stored-destination.js');
    const read = await readStoredDestination();
    return read.kind === 'stored' ? { ...read.value, savedAt: undefined } : read;
  }

  /** A healthy daemon of this CLI running with Y's profile and project: only a forced restart replaces it. */
  async function runningOnProfile(): Promise<void> {
    const { checkStatus, readState } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    const { checkProxyHealth } = await import('../health-check.js');
    const running = matchingDesktopState({ syncApiUrl: X.environmentUrl, syncCodeMieUrl: X.loginUrl });
    vi.mocked(checkStatus).mockResolvedValue({ running: true, state: running as never });
    vi.mocked(checkProxyHealth).mockResolvedValue({ healthy: true } as Awaited<ReturnType<typeof checkProxyHealth>>);
    vi.mocked(spawnDaemon).mockResolvedValue(daemonState({ syncCodeMieUrl: Y.loginUrl }) as Awaited<ReturnType<typeof spawnDaemon>>);
    vi.mocked(readState).mockResolvedValue(running as never);
  }

  it('X stored, a confirmed change to Y (--yes): the daemon restarts and spawns with Y\'s values, Y is saved', async () => {
    await storeX();
    await setupHappyMocks();
    await runningOnProfile();
    const { stopDaemon } = await import('../daemon-manager.js');
    await vscodeWrites();
    const { spawnDaemon } = await import('../daemon-manager.js');
    const { connectTargets } = await import('../connect-orchestrator.js');

    await connectTargets({ targets: { vscodeClaudeCode: true }, profile: 'p', yes: true });

    expect(stopDaemon).toHaveBeenCalled();
    expect(vi.mocked(spawnDaemon).mock.calls[0][0]).toMatchObject({
      project: 'proj', syncApiUrl: Y.environmentUrl, syncCodeMieUrl: Y.loginUrl,
    });
    expect(await storedNow()).toEqual({ ...Y, savedAt: undefined });
    expect(console_.log().mock.calls.map(([m]) => stripAnsi(String(m))))
      .toContainEqual(expect.stringMatching(/^Background destination replaced: project X-proj .* → project proj .*held up to 24 hours, then dropped\.$/));
  });

  it('a change declined at the confirmation leaves destination, daemon and settings untouched', async () => {
    const before = await storeX();
    await setupHappyMocks();
    vi.doMock('inquirer', () => ({ default: { prompt: vi.fn(async () => ({ confirm: false })) } }));
    const { checkStatus, stopDaemon, writeConnectionRecord } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    const { writeVsCodeClaudeCodeConfig } = await import('../connectors/vscode-claude-code.js');
    const { connectTargets } = await import('../connect-orchestrator.js');

    await connectTargets({ targets: { vscodeClaudeCode: true }, profile: 'p' });

    expect(checkStatus).not.toHaveBeenCalled();
    expect(stopDaemon).not.toHaveBeenCalled();
    expect(spawnDaemon).not.toHaveBeenCalled();
    expect(writeVsCodeClaudeCodeConfig).not.toHaveBeenCalled();
    expect(writeConnectionRecord).not.toHaveBeenCalled();
    expect(await readFile(destinationFile(), 'utf-8')).toBe(before);
  });

  describe('on a home whose record is the local folder, an application alone (--codex-desktop)', () => {
    const codexConfig = (): string => join(clientHome, '.codex', 'config.toml');
    /** The record's bytes when the Codex connect lists its models: after the replacement, before the saver. */
    let recordAtTarget: string | null;

    async function arrange(answer: boolean): Promise<{ question: ReturnType<typeof vi.fn> }> {
      const { writeLocalFolderDestination } = await import('@/cli/commands/shared/analytics-collection/stored-destination.js');
      await writeLocalFolderDestination();
      await setupHappyMocks();
      const question = vi.fn(async () => ({ answer }));
      vi.doMock('inquirer', () => ({ default: { prompt: question } }));
      const { checkStatus, readState } = await import('../daemon-manager.js');
      const { spawnDaemon } = await import('../daemon-manager.js');
      const spawned = daemonState({ syncCodeMieUrl: Y.loginUrl }) as Awaited<ReturnType<typeof spawnDaemon>>;
      vi.mocked(checkStatus).mockResolvedValue({ running: false, state: null });
      vi.mocked(spawnDaemon).mockResolvedValue(spawned);
      vi.mocked(readState).mockResolvedValue(spawned);
      recordAtTarget = null;
      vi.stubGlobal('fetch', vi.fn(async () => {
        recordAtTarget = await readFile(destinationFile(), 'utf-8');
        return new Response(JSON.stringify([{ deployment_name: 'gpt-5.4', base_name: 'gpt-5.4', label: 'GPT 5.4', enabled: true }]));
      }));
      return { question };
    }

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('the replacement question; yes → the project record written and the daemon started inside the replacement, the saver writes nothing more', async () => {
      const { question } = await arrange(true);
      const { spawnDaemon } = await import('../daemon-manager.js');
      const { connectTargets } = await import('../connect-orchestrator.js');

      // The ChatGPT app is not installed here: `--overwrite` writes the Codex config anyway.
      await connectTargets({ targets: { codexDesktop: true }, overwrite: true });

      expect(question).toHaveBeenCalledWith([expect.objectContaining({ message: 'Replace the local folder with this project?' })]);
      expect(spawnDaemon).toHaveBeenCalled();
      expect(await storedNow()).toEqual({ ...Y, savedAt: undefined });
      expect(recordAtTarget).not.toBeNull();
      expect(await readFile(destinationFile(), 'utf-8')).toBe(recordAtTarget);
      expect(existsSync(codexConfig())).toBe(true);
    });

    it('the replacement question; no → nothing changes', async () => {
      await arrange(false);
      const before = await readFile(destinationFile(), 'utf-8');
      const { spawnDaemon } = await import('../daemon-manager.js');
      const { connectTargets } = await import('../connect-orchestrator.js');

      // The ChatGPT app is not installed here: `--overwrite` writes the Codex config anyway.
      await connectTargets({ targets: { codexDesktop: true }, overwrite: true });

      expect(console_.log().mock.calls.map(([m]) => stripAnsi(String(m)))).toContain('The local folder was not replaced. Nothing was changed.');
      expect(spawnDaemon).not.toHaveBeenCalled();
      expect(await readFile(destinationFile(), 'utf-8')).toBe(before);
      expect(existsSync(codexConfig())).toBe(false);
    });
  });

  it('an unreadable stored record: refuses naming the file before the daemon or any setting is touched', async () => {
    await writeFile(destinationFile(), '{broken');
    await setupHappyMocks();
    const { ConfigLoader } = await import('../../../../utils/config.js');
    const { checkStatus, writeConnectionRecord } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    const { writeVsCodeClaudeCodeConfig } = await import('../connectors/vscode-claude-code.js');
    const { connectTargets } = await import('../connect-orchestrator.js');

    await expect(connectTargets({ targets: { vscodeClaudeCode: true }, profile: 'p', yes: true })).rejects.toThrow('process.exit:1');

    expect(vi.mocked(console.error).mock.calls.map(([m]) => String(m)).join('\n')).toContain(destinationFile());
    expect(ConfigLoader.load).not.toHaveBeenCalled();
    expect(checkStatus).not.toHaveBeenCalled();
    expect(spawnDaemon).not.toHaveBeenCalled();
    expect(writeVsCodeClaudeCodeConfig).not.toHaveBeenCalled();
    expect(writeConnectionRecord).not.toHaveBeenCalled();
    expect(await readFile(destinationFile(), 'utf-8')).toBe('{broken');
  });

  it('a connection record and no destination: saves the record\'s profile\'s destination without a prompt (AC18)', async () => {
    await setupHappyMocks();
    vi.doMock('inquirer', () => ({ default: { prompt: vi.fn(async () => { throw new Error('no prompt expected'); }) } }));
    const { ConfigLoader } = await import('../../../../utils/config.js');
    vi.mocked(ConfigLoader.listProfiles).mockResolvedValue(
      [{ name: 'p', profile: { provider: 'ai-run-sso' } }, { name: 'q', profile: { provider: 'ai-run-sso' } }] as unknown as Awaited<ReturnType<typeof ConfigLoader.listProfiles>>
    );
    const { checkStatus, readConnectionRecord } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    vi.mocked(readConnectionRecord).mockResolvedValue({ version: 1, profile: 'p', updatedAt: '' });
    await vscodeWrites();
    vi.mocked(checkStatus).mockResolvedValue({ running: false, state: null });
    vi.mocked(spawnDaemon).mockResolvedValue(daemonState({ syncCodeMieUrl: Y.loginUrl }) as Awaited<ReturnType<typeof spawnDaemon>>);
    const { connectTargets } = await import('../connect-orchestrator.js');

    await connectTargets({ targets: { vscodeClaudeCode: true } });

    expect(vi.mocked(ConfigLoader.load)).toHaveBeenCalledWith(expect.anything(), { name: 'p' });
    expect(await storedNow()).toEqual({ ...Y, savedAt: undefined });
  });

  it.each([false, true])('a connect with no background connector (--vscode, --yes %s) neither chooses nor saves a destination', async (yes) => {
    await setupHappyMocks();
    vi.doMock('inquirer', () => ({ default: { prompt: vi.fn(async () => { throw new Error('no prompt expected'); }) } }));
    const { ConfigLoader } = await import('../../../../utils/config.js');
    vi.mocked(ConfigLoader.listProfiles).mockResolvedValue(
      [{ name: 'p', profile: { provider: 'ai-run-sso' } }, { name: 'q', profile: { provider: 'ai-run-sso' } }] as unknown as Awaited<ReturnType<typeof ConfigLoader.listProfiles>>
    );
    const { checkStatus } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    vi.mocked(checkStatus).mockResolvedValue({ running: false, state: null });
    vi.mocked(spawnDaemon).mockResolvedValue(daemonState() as Awaited<ReturnType<typeof spawnDaemon>>);
    const { writeVsCodeLanguageModelsConfig } = await import('../connectors/vscode.js');
    vi.mocked(writeVsCodeLanguageModelsConfig).mockResolvedValue({ configPath: '/vscode/models.json', requiresSecretConfiguration: false, modelCount: 5 });
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const { connectTargets } = await import('../connect-orchestrator.js');

    try {
      await connectTargets({ targets: { vscode: true }, yes });
    } finally {
      stderr.mockRestore();
    }

    expect(writeVsCodeLanguageModelsConfig).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBe(0);
    expect(existsSync(destinationFile())).toBe(false);
    expect(stderr.mock.calls.map(([m]) => String(m)).join('')).not.toContain('Deprecated');
  });

  it('the destination is saved before the work consent is recorded', async () => {
    await setupHappyMocks();
    const { checkStatus } = await import('../daemon-manager.js');
    const { spawnDaemon } = await import('../daemon-manager.js');
    vi.mocked(checkStatus).mockResolvedValue({ running: false, state: null });
    vi.mocked(spawnDaemon).mockResolvedValue(daemonState({ syncCodeMieUrl: Y.loginUrl }) as Awaited<ReturnType<typeof spawnDaemon>>);
    const { recordConnectConsent } = await import('../connect-consent.js');
    let atConsent: unknown;
    vi.mocked(recordConnectConsent).mockImplementationOnce(async () => {
      atConsent = await storedNow();
      return { label: 'Personal subscription analytics', ok: true };
    });
    const { connectTargets } = await import('../connect-orchestrator.js');

    await connectTargets({ targets: { claudeCodeOtlp: true }, profile: 'p', yes: true, includePersonalSubscriptions: true });

    expect(recordConnectConsent).toHaveBeenCalledTimes(1);
    expect(atConsent).toEqual({ ...Y, savedAt: undefined });
  });
});
