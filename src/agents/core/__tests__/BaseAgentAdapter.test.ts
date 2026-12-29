import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { spawn } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { getCommandMatches, getCommandPath, exec as mockedExec } from '../../../utils/processes.js';
import { VERSION_PROBE_OPTIONS } from '../../../utils/exec.js';
import { BaseAgentAdapter } from '../BaseAgentAdapter.js';
import type { AgentMetadata } from '../types.js';
import { logger } from '../../../utils/logger.js';
import { reconcileOtherSessions } from '../session/stale-session-reconciliation.js';

// Provide a minimal ProviderRegistry stub so shouldUseProxy can look up authType
// without needing real provider templates to be registered.
// registerProvider / registerSetupSteps / registerHealthCheck must also be stubbed
// because provider templates call them as side-effects when their modules are imported
// transitively through BaseAgentAdapter.
vi.mock('../../../providers/core/registry.js', () => {
  const providers: Record<string, { authType: string }> = {
    'anthropic-subscription': { authType: 'none' },
    'ai-run-sso':             { authType: 'sso' },
    'bearer-auth':            { authType: 'jwt' },
  };
  return {
    ProviderRegistry: {
      registerProvider:    vi.fn((t: any) => t),
      registerSetupSteps:  vi.fn(),
      registerHealthCheck: vi.fn(),
      registerModelProxy:  vi.fn(),
      getProvider:         vi.fn((name: string) => providers[name]),
      getProviderNames:    vi.fn(() => Object.keys(providers)),
    },
  };
});

// --- Mocks required for the run() pipeline ---

const mockApplyReasoningEffort = vi.fn((args: string[]) => ({ args }));
vi.mock('../reasoning-effort.js', () => ({
  applyReasoningEffort: (...callArgs: any[]) => mockApplyReasoningEffort(callArgs[0]),
}));

vi.mock('../../../utils/logger.js', () => ({
  logger: {
    debug: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    error: vi.fn(),
    success: vi.fn(),
    setSessionId: vi.fn(),
    setAgentName: vi.fn(),
    setProfileName: vi.fn(),
  },
}));

vi.mock('../../../utils/processes.js', () => ({
  detectGitBranch:    vi.fn(() => Promise.resolve(null)),
  detectGitRemoteRepo: vi.fn(() => Promise.resolve(null)),
  exec:               vi.fn(),
  installGlobal:      vi.fn(),
  uninstallGlobal:    vi.fn(() => Promise.resolve({ removed: true })),
  getCommandPath:     vi.fn(() => Promise.resolve(null)),
  getCommandMatches:  vi.fn(() => Promise.resolve({ status: 'unanswered' })),
  getAllCommandMatches: vi.fn(() => Promise.resolve({ status: 'answered', matches: [], degraded: false })),
  processStartedAt:   vi.fn(() => 0),
  WRAPPER_PID_ENV: 'CODEMIE_WRAPPER_PID',
  WRAPPER_STARTED_AT_ENV: 'CODEMIE_WRAPPER_STARTED_AT',
}));

vi.mock('../../../utils/profile.js', () => ({
  renderProfileInfo: vi.fn(() => ''),
}));

vi.mock('../../../utils/goodbye-messages.js', () => ({
  getRandomWelcomeMessage: vi.fn(() => 'Welcome'),
  getRandomGoodbyeMessage: vi.fn(() => 'Goodbye'),
}));

vi.mock('../../../cli/commands/skills/setup/sync.js', () => ({
  syncRegisteredSkills: vi.fn(() => Promise.resolve()),
}));

vi.mock('../lifecycle-helpers.js', () => ({
  executeOnSessionStart: vi.fn(() => Promise.resolve()),
  executeBeforeRun:      vi.fn((_adapter: any, _lifecycle: any, _name: any, env: any) => Promise.resolve(env)),
  executeEnrichArgs:     vi.fn((_lifecycle: any, _name: any, args: any) => Promise.resolve(args)),
  executeOnSessionEnd:   vi.fn(() => Promise.resolve()),
  executeAfterRun:       vi.fn(() => Promise.resolve()),
}));

vi.mock('../session/stale-session-reconciliation.js', () => ({
  EXIT_DEADLINE_ENV: 'CODEMIE_EXIT_DEADLINE_MS',
  reconcileOtherSessions: vi.fn(() => ({ done: Promise.resolve(), abandon: async () => {} })),
  finalizeOwnRecord: vi.fn(() => Promise.resolve()),
}));

vi.mock('../session/exit-notice.js', () => ({
  noticeDeliveryAtExit: vi.fn(() => Promise.resolve()),
}));

// Whatever run() still reads or writes under CODEMIE_HOME stays in a temp dir, never the real ~/.codemie.
const previousCodemieHome = process.env.CODEMIE_HOME;
let codemieHome: string;
beforeAll(() => {
  codemieHome = mkdtempSync(join(tmpdir(), 'base-agent-adapter-'));
  process.env.CODEMIE_HOME = codemieHome;
});
afterAll(() => {
  if (previousCodemieHome === undefined) delete process.env.CODEMIE_HOME;
  else process.env.CODEMIE_HOME = previousCodemieHome;
  rmSync(codemieHome, { recursive: true, force: true });
});

vi.mock('../flag-transform.js', () => ({
  transformFlags: vi.fn((_args: any, _mappings: any) => _args),
}));

// Spy-able spawn that immediately resolves with exit code 0 via the 'exit' event
const mockSpawnedProcess = {
  kill: vi.fn(),
  on: vi.fn((event: string, cb: (code: number) => void) => {
    if (event === 'exit') setImmediate(() => cb(0));
  }),
};
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    spawn: vi.fn(() => mockSpawnedProcess),
  };
});

// The launch folder's prompt reduction decides the branch the proxy sends; pass it through unless a test says otherwise.
const { mockBranchToSend } = vi.hoisted(() => ({ mockBranchToSend: vi.fn(async (branch: string | undefined) => branch) }));
vi.mock('../reduction-decision.js', () => ({ branchToSend: mockBranchToSend }));

// Stub CodeMieProxy so setupProxy doesn't try to start a real proxy server
const { mockProxyStop } = vi.hoisted(() => ({ mockProxyStop: vi.fn(() => Promise.resolve()) }));
vi.mock('../../../providers/plugins/sso/index.js', () => ({
  CodeMieProxy: vi.fn().mockImplementation(function () {
    return {
      start: vi.fn(() => Promise.resolve({ port: 0, url: 'http://127.0.0.1:0' })),
      stop:  mockProxyStop,
    };
  }),
}));

// The launch's analytics owner comes from the stored login: never the real credential store in a unit test.
const { mockStoredCredentials } = vi.hoisted(() => ({ mockStoredCredentials: vi.fn(async (): Promise<unknown> => null) }));
vi.mock('@/providers/plugins/sso/auth/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/providers/plugins/sso/auth/index.js')>()),
  resolveSSOAuthForUrl: mockStoredCredentials,
}));
vi.mock('@/providers/core/credential-owner.js', () => ({
  withVerifiedOwner: vi.fn(async (credentials: unknown) => credentials),
}));

vi.mock('../../../utils/mcp-config.js', () => ({
  getMCPConfigSummary: vi.fn(() => Promise.resolve(null)),
}));

vi.mock('../../../utils/extensions-scan.js', () => ({
  getExtensionsScanSummary: vi.fn(() => Promise.resolve(null)),
}));

/**
 * Test adapter that extends BaseAgentAdapter
 * Used to test protected methods and metadata access
 */
class TestAdapter extends BaseAgentAdapter {
  constructor(metadata: AgentMetadata) {
    super(metadata);
  }

  // Expose protected metadata for testing
  getMetadata(): AgentMetadata {
    return this.metadata;
  }

  // Implement required abstract methods (no-ops for testing)
  async run(): Promise<void> {
    // No-op for testing
  }
}

describe('BaseAgentAdapter', () => {
  describe('setSilentMode', () => {
    it('should set silentMode to true when enabled', () => {
      const metadata: AgentMetadata = {
        name: 'test',
        displayName: 'Test Agent',
        description: 'Test agent for unit testing',
        npmPackage: null,
        cliCommand: null,
        envMapping: {},
        supportedProviders: ['openai'],
        silentMode: false // Start as false
      };

      const adapter = new TestAdapter(metadata);

      // Initial state
      expect(adapter.getMetadata().silentMode).toBe(false);

      // Call setter
      adapter.setSilentMode(true);

      // Verify it changed
      expect(adapter.getMetadata().silentMode).toBe(true);
    });

    it('should set silentMode to false when disabled', () => {
      const metadata: AgentMetadata = {
        name: 'test',
        displayName: 'Test Agent',
        description: 'Test agent for unit testing',
        npmPackage: null,
        cliCommand: null,
        envMapping: {},
        supportedProviders: ['openai'],
        silentMode: true // Start as true
      };

      const adapter = new TestAdapter(metadata);

      // Initial state
      expect(adapter.getMetadata().silentMode).toBe(true);

      // Call setter
      adapter.setSilentMode(false);

      // Verify it changed
      expect(adapter.getMetadata().silentMode).toBe(false);
    });

    it('should not affect original metadata object (verify cloning)', () => {
      const originalMetadata: AgentMetadata = {
        name: 'test',
        displayName: 'Test Agent',
        description: 'Test agent for unit testing',
        npmPackage: null,
        cliCommand: null,
        envMapping: {},
        supportedProviders: ['openai'],
        silentMode: false
      };

      const adapter = new TestAdapter(originalMetadata);

      // Modify via setter
      adapter.setSilentMode(true);

      // Original should be unchanged (verify shallow copy worked)
      expect(originalMetadata.silentMode).toBe(false);
      expect(adapter.getMetadata().silentMode).toBe(true);
    });
  });

  describe('getVersion', () => {
    const versionMetadata: AgentMetadata = {
      name: 'ver',
      displayName: 'Ver Agent',
      description: 'Version probe tests',
      npmPackage: null,
      cliCommand: 'ver-bin',
      envMapping: {},
      supportedProviders: ['openai'],
    };

    it('bounds the probe with VERSION_PROBE_OPTIONS and returns the parsed version', async () => {
      vi.mocked(mockedExec).mockResolvedValueOnce({ code: 0, stdout: ' 1.2.3 ', stderr: '' });
      const version = await new TestAdapter(versionMetadata).getVersion();
      expect(mockedExec).toHaveBeenCalledWith('ver-bin', ['--version'], VERSION_PROBE_OPTIONS);
      expect(version).toBe('1.2.3');
    });

    it('returns null when the probe times out', async () => {
      vi.mocked(mockedExec).mockRejectedValueOnce(new Error('Command timed out after 5000ms'));
      expect(await new TestAdapter(versionMetadata).getVersion()).toBeNull();
    });
  });

  describe('constructor metadata cloning', () => {
    it('should create a shallow copy of metadata', () => {
      const envMapping = { apiKey: ['TEST_KEY'] };
      const lifecycle = {
        beforeRun: async (env: NodeJS.ProcessEnv) => env
      };

      const metadata: AgentMetadata = {
        name: 'test',
        displayName: 'Test Agent',
        description: 'Test agent for unit testing',
        npmPackage: null,
        cliCommand: null,
        envMapping,
        supportedProviders: ['openai'],
        lifecycle
      };

      const adapter = new TestAdapter(metadata);

      // Top-level object should be different (cloned)
      expect(adapter.getMetadata()).not.toBe(metadata);

      // Nested objects should be same reference (shallow copy)
      expect(adapter.getMetadata().envMapping).toBe(envMapping);
      expect(adapter.getMetadata().lifecycle).toBe(lifecycle);
    });
  });

  describe('proxy selection', () => {
    // Shared metadata with ssoConfig enabled (same as the real claude plugin)
    const proxyCapableMetadata: AgentMetadata = {
      name: 'test',
      displayName: 'Test Agent',
      description: 'Test agent for unit testing',
      npmPackage: null,
      cliCommand: null,
      envMapping: {},
      supportedProviders: ['anthropic-subscription', 'ai-run-sso', 'bearer-auth'],
      ssoConfig: { enabled: true, clientType: 'codemie-claude' },
    };

    it('does not enable the model proxy just because CodeMie analytics sync is configured', () => {
      const adapter = new TestAdapter(proxyCapableMetadata);

      expect((adapter as any).shouldUseProxy({
        CODEMIE_PROVIDER: 'anthropic-subscription',
        CODEMIE_URL: 'https://codemie.lab.epam.com',
        CODEMIE_SYNC_API_URL: 'https://codemie.lab.epam.com/code-assistant-api',
      })).toBe(false);
    });

    it('does not start proxy for authType:none even when CODEMIE_AUTH_METHOD=jwt is stale in env', () => {
      // Regression guard for the stale-env contamination bug:
      // A previous JWT session writes CODEMIE_AUTH_METHOD=jwt to process.env.
      // The next anthropic-subscription run must NOT start the proxy.
      const adapter = new TestAdapter(proxyCapableMetadata);

      expect((adapter as any).shouldUseProxy({
        CODEMIE_PROVIDER: 'anthropic-subscription',
        CODEMIE_AUTH_METHOD: 'jwt',   // stale value from a prior JWT session
        CODEMIE_URL: 'https://codemie.lab.epam.com',
        CODEMIE_SYNC_API_URL: 'https://codemie.lab.epam.com/code-assistant-api',
      })).toBe(false);
    });

    it('does not start proxy when CODEMIE_PROVIDER is absent', () => {
      const adapter = new TestAdapter(proxyCapableMetadata);
      expect((adapter as any).shouldUseProxy({})).toBe(false);
    });

    it('starts proxy for SSO provider when ssoConfig is enabled', () => {
      const adapter = new TestAdapter(proxyCapableMetadata);

      expect((adapter as any).shouldUseProxy({
        CODEMIE_PROVIDER: 'ai-run-sso',
      })).toBe(true);
    });

    it('starts proxy for JWT auth method on a non-native provider', () => {
      const adapter = new TestAdapter(proxyCapableMetadata);

      expect((adapter as any).shouldUseProxy({
        CODEMIE_PROVIDER: 'bearer-auth',
        CODEMIE_AUTH_METHOD: 'jwt',
      })).toBe(true);
    });

    it('does not start proxy when ssoConfig is disabled even for an SSO provider', () => {
      const noProxyMetadata: AgentMetadata = {
        ...proxyCapableMetadata,
        ssoConfig: { enabled: false, clientType: 'codemie-claude' },
      };
      const adapter = new TestAdapter(noProxyMetadata);

      expect((adapter as any).shouldUseProxy({
        CODEMIE_PROVIDER: 'ai-run-sso',
      })).toBe(false);
    });
  });

  describe('buildProxyConfig authMethod guard', () => {
    const proxyCapableMetadata: AgentMetadata = {
      name: 'test',
      displayName: 'Test Agent',
      description: 'Test agent for unit testing',
      npmPackage: null,
      cliCommand: null,
      envMapping: {},
      supportedProviders: ['ai-run-sso'],
      ssoConfig: { enabled: true, clientType: 'codemie-claude' },
    };

    const baseEnv = {
      CODEMIE_BASE_URL: 'https://api.example.com',
      CODEMIE_PROVIDER: 'ai-run-sso',
    };

    it('maps sso auth method correctly', () => {
      const adapter = new TestAdapter(proxyCapableMetadata);
      const config = (adapter as any).buildProxyConfig({
        ...baseEnv,
        CODEMIE_AUTH_METHOD: 'sso',
      });
      expect(config.authMethod).toBe('sso');
    });

    it('maps jwt auth method correctly', () => {
      const adapter = new TestAdapter(proxyCapableMetadata);
      const config = (adapter as any).buildProxyConfig({
        ...baseEnv,
        CODEMIE_AUTH_METHOD: 'jwt',
      });
      expect(config.authMethod).toBe('jwt');
    });

    it('sets authMethod to undefined for manual auth method', () => {
      const adapter = new TestAdapter(proxyCapableMetadata);
      const config = (adapter as any).buildProxyConfig({
        ...baseEnv,
        CODEMIE_AUTH_METHOD: 'manual',
      });
      expect(config.authMethod).toBeUndefined();
    });

    it('sets authMethod to undefined when CODEMIE_AUTH_METHOD is not set', () => {
      const adapter = new TestAdapter(proxyCapableMetadata);
      const config = (adapter as any).buildProxyConfig(baseEnv);
      expect(config.authMethod).toBeUndefined();
    });

    it('sets authMethod to undefined for unknown auth methods', () => {
      const adapter = new TestAdapter(proxyCapableMetadata);
      const config = (adapter as any).buildProxyConfig({
        ...baseEnv,
        CODEMIE_AUTH_METHOD: 'api-key',
      });
      expect(config.authMethod).toBeUndefined();
    });
  });

  describe('setupProxy', () => {
    const proxyCapableMetadata: AgentMetadata = {
      name: 'test',
      displayName: 'Test Agent',
      description: 'Test agent for unit testing',
      npmPackage: null,
      cliCommand: null,
      envMapping: {},
      supportedProviders: ['ai-run-sso'],
      ssoConfig: { enabled: true, clientType: 'codemie-claude' },
    };

    it('preserves the real upstream URL in CODEMIE_TARGET_API_URL before overwriting CODEMIE_BASE_URL with the local proxy URL (PR #661 review)', async () => {
      // BaseAgentAdapter.setupProxy() rewrites CODEMIE_BASE_URL to the proxy's own local URL
      // for the spawned agent (and the hook process it runs under). The analytics-auth-status
      // marker is keyed to the original upstream target URL, so the hook's auth gate needs that
      // original preserved somewhere the rewrite doesn't touch.
      const adapter = new TestAdapter(proxyCapableMetadata);
      const env: NodeJS.ProcessEnv = {
        CODEMIE_PROVIDER: 'ai-run-sso',
        CODEMIE_BASE_URL: 'https://llm-gateway.example.com',
      };

      await (adapter as any).setupProxy(env);

      expect(env.CODEMIE_TARGET_API_URL).toBe('https://llm-gateway.example.com');
      expect(env.CODEMIE_BASE_URL).toBe('http://127.0.0.1:0');
    });

    it('gives the proxy the branch as prompt reduction cuts it for the launch folder (EPMCDME-17748)', async () => {
      const { CodeMieProxy } = await import('../../../providers/plugins/sso/index.js');
      vi.mocked(CodeMieProxy).mockClear();
      mockBranchToSend.mockResolvedValueOnce('EPMCDME-3');
      const adapter = new TestAdapter(proxyCapableMetadata);
      const env: NodeJS.ProcessEnv = {
        CODEMIE_PROVIDER: 'ai-run-sso',
        CODEMIE_BASE_URL: 'https://llm-gateway.example.com',
        CODEMIE_GIT_BRANCH: 'feature/acme-bank-EPMCDME-3',
      };

      await (adapter as any).setupProxy(env);

      expect(mockBranchToSend).toHaveBeenCalledWith('feature/acme-bank-EPMCDME-3', process.cwd());
      expect(vi.mocked(CodeMieProxy).mock.calls[0][0].branch).toBe('EPMCDME-3');
    });

    it('SSO launch hands out the session proxy address, a 32-byte launch key and the login owner, key apart from gatewayKey', async () => {
      const { CodeMieProxy } = await import('../../../providers/plugins/sso/index.js');
      vi.mocked(CodeMieProxy).mockClear();
      mockStoredCredentials.mockResolvedValueOnce({ email: 'owner@example.com', cookies: {}, apiUrl: 'https://codemie.example.com/api' });
      const adapter = new TestAdapter(proxyCapableMetadata);
      const env: NodeJS.ProcessEnv = {
        CODEMIE_PROVIDER: 'ai-run-sso',
        CODEMIE_AUTH_METHOD: 'sso',
        CODEMIE_BASE_URL: 'https://llm-gateway.example.com',
        CODEMIE_URL: 'https://codemie.example.com',
        CODEMIE_SYNC_API_URL: 'https://codemie.example.com/api',
        CODEMIE_PROJECT: 'proj-a',
      };

      await (adapter as any).setupProxy(env);

      const config = vi.mocked(CodeMieProxy).mock.calls[0][0];
      expect(config.analyticsKey).toMatch(/^[0-9a-f]{64}$/);
      expect(config.gatewayKey).toBeUndefined();
      expect(config.analyticsDestination).toEqual({
        project: 'proj-a',
        environmentUrl: 'https://codemie.example.com/api',
        owner: 'owner@example.com',
      });
      expect(env.CODEMIE_SESSION_ANALYTICS_URL).toBe('http://127.0.0.1:0');
      expect(env.CODEMIE_SESSION_ANALYTICS_KEY).toBe(config.analyticsKey);
      expect(env.CODEMIE_SESSION_ANALYTICS_OWNER).toBe('owner@example.com');
      expect(env.CODEMIE_SESSION_ANALYTICS_ENV_URL).toBe('https://codemie.example.com/api');
    });

    it('SSO launch whose login carries the email only as an identity-token claim still gets a destination owned by it', async () => {
      const { CodeMieProxy } = await import('../../../providers/plugins/sso/index.js');
      vi.mocked(CodeMieProxy).mockClear();
      const claims = Buffer.from(JSON.stringify({ email: 'claim@example.com' })).toString('base64url');
      // A cookie login with codemie_access_token: no stored email, the claim is the owner (withVerifiedOwner returns it as is).
      mockStoredCredentials.mockResolvedValueOnce({
        cookies: {},
        identityToken: `e30.${claims}.sig`,
        apiUrl: 'https://codemie.example.com/api',
      });
      const adapter = new TestAdapter(proxyCapableMetadata);
      const env: NodeJS.ProcessEnv = {
        CODEMIE_PROVIDER: 'ai-run-sso',
        CODEMIE_AUTH_METHOD: 'sso',
        CODEMIE_BASE_URL: 'https://llm-gateway.example.com',
        CODEMIE_URL: 'https://codemie.example.com',
        CODEMIE_SYNC_API_URL: 'https://codemie.example.com/api',
        CODEMIE_PROJECT: 'proj-a',
      };

      await (adapter as any).setupProxy(env);

      const config = vi.mocked(CodeMieProxy).mock.calls[0][0];
      expect(config.analyticsDestination).toEqual({
        project: 'proj-a',
        environmentUrl: 'https://codemie.example.com/api',
        owner: 'claim@example.com',
      });
      expect(env.CODEMIE_SESSION_ANALYTICS_OWNER).toBe('claim@example.com');
    });

    it('SSO launch without CODEMIE_SYNC_API_URL takes the environment from the stored login apiUrl and exports it, sync env untouched', async () => {
      const { CodeMieProxy } = await import('../../../providers/plugins/sso/index.js');
      vi.mocked(CodeMieProxy).mockClear();
      mockStoredCredentials.mockClear();
      mockStoredCredentials.mockResolvedValueOnce({
        email: 'owner@example.com',
        cookies: { session: 'test-cookie' },
        apiUrl: 'https://codemie.example.com/code-assistant-api',
      });
      const adapter = new TestAdapter(proxyCapableMetadata);
      const env: NodeJS.ProcessEnv = {
        CODEMIE_PROVIDER: 'ai-run-sso',
        CODEMIE_AUTH_METHOD: 'sso',
        CODEMIE_BASE_URL: 'https://llm-gateway.example.com',
        CODEMIE_URL: 'https://codemie.example.com',
        CODEMIE_PROJECT: 'proj-a',
      };

      await (adapter as any).setupProxy(env);

      // One lookup resolves owner and environment from the same login.
      expect(mockStoredCredentials).toHaveBeenCalledTimes(1);
      expect(mockStoredCredentials).toHaveBeenCalledWith('https://codemie.example.com');
      const config = vi.mocked(CodeMieProxy).mock.calls[0][0];
      expect(config.analyticsDestination).toEqual({
        project: 'proj-a',
        environmentUrl: 'https://codemie.example.com/code-assistant-api',
        owner: 'owner@example.com',
      });
      expect(env.CODEMIE_SESSION_ANALYTICS_ENV_URL).toBe('https://codemie.example.com/code-assistant-api');
      expect(env.CODEMIE_SESSION_ANALYTICS_OWNER).toBe('owner@example.com');
      expect(env.CODEMIE_SYNC_API_URL).toBeUndefined();
      expect(config.syncApiUrl).toBeUndefined();
    });

    it('SSO launch with no stored login exports no session-proxy destination (CR-003)', async () => {
      const { CodeMieProxy } = await import('../../../providers/plugins/sso/index.js');
      vi.mocked(CodeMieProxy).mockClear();
      const adapter = new TestAdapter(proxyCapableMetadata);
      const env: NodeJS.ProcessEnv = {
        CODEMIE_PROVIDER: 'ai-run-sso',
        CODEMIE_AUTH_METHOD: 'sso',
        CODEMIE_BASE_URL: 'https://llm-gateway.example.com',
        CODEMIE_URL: 'https://codemie.example.com',
        CODEMIE_SYNC_API_URL: 'https://codemie.example.com/api',
      };

      await (adapter as any).setupProxy(env);

      // No owner: the connector / background path keeps the session, nothing is recorded with an empty owner.
      const config = vi.mocked(CodeMieProxy).mock.calls[0][0];
      expect(config.analyticsKey).toBeUndefined();
      expect(config.analyticsDestination).toBeUndefined();
      expect(env.CODEMIE_SESSION_ANALYTICS_URL).toBeUndefined();
      expect(env.CODEMIE_SESSION_ANALYTICS_KEY).toBeUndefined();
      expect(env.CODEMIE_SESSION_ANALYTICS_OWNER).toBeUndefined();
      expect(env.CODEMIE_SESSION_ANALYTICS_ENV_URL).toBeUndefined();
    });

    it('a proxy launch of an SSO provider whose auth method is not SSO gets no session analytics (CR-002)', async () => {
      const { CodeMieProxy } = await import('../../../providers/plugins/sso/index.js');
      vi.mocked(CodeMieProxy).mockClear();
      mockStoredCredentials.mockResolvedValueOnce({ email: 'owner@example.com', cookies: {}, apiUrl: 'https://codemie.example.com/api' });
      const adapter = new TestAdapter(proxyCapableMetadata);
      const env: NodeJS.ProcessEnv = {
        CODEMIE_PROVIDER: 'ai-run-sso',
        CODEMIE_AUTH_METHOD: 'manual',
        CODEMIE_BASE_URL: 'https://llm-gateway.example.com',
        CODEMIE_URL: 'https://codemie.example.com',
        CODEMIE_SYNC_API_URL: 'https://codemie.example.com/api',
      };

      await (adapter as any).setupProxy(env);

      const config = vi.mocked(CodeMieProxy).mock.calls[0][0];
      expect(config.analyticsKey).toBeUndefined();
      expect(config.analyticsDestination).toBeUndefined();
      expect(env.CODEMIE_SESSION_ANALYTICS_URL).toBeUndefined();
      mockStoredCredentials.mockReset();
    });

    // An unsigned token with the given claims: the launch only decodes it, nothing verifies the signature.
    const jwtWithClaims = (claims: Record<string, unknown>): string =>
      ['{"alg":"none","typ":"JWT"}', JSON.stringify(claims)]
        .map((part) => Buffer.from(part).toString('base64url'))
        .join('.') + '.sig';

    it('a JWT launch whose token names an email reports to its own session proxy as that email', async () => {
      const { CodeMieProxy } = await import('../../../providers/plugins/sso/index.js');
      vi.mocked(CodeMieProxy).mockClear();
      mockStoredCredentials.mockClear();
      const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      const adapter = new TestAdapter(proxyCapableMetadata);
      const token = jwtWithClaims({ email: 'service-account@example.com', exp: Math.floor(Date.now() / 1000) + 3600 });
      const env: NodeJS.ProcessEnv = {
        CODEMIE_PROVIDER: 'bearer-auth',
        CODEMIE_AUTH_METHOD: 'jwt',
        CODEMIE_JWT_TOKEN: token,
        CODEMIE_BASE_URL: 'https://codemie.example.com/code-assistant-api',
        CODEMIE_PROJECT: 'proj-a',
        CODEMIE_SESSION_ANALYTICS_OFF: 'jwt', // inherited from an earlier JWT launch with no email claim
      };

      await (adapter as any).setupProxy(env);

      // The owner comes from the launch's own token: the credential store is not read.
      expect(mockStoredCredentials).not.toHaveBeenCalled();
      const config = vi.mocked(CodeMieProxy).mock.calls[0][0];
      expect(config.analyticsKey).toMatch(/^[0-9a-f]{64}$/);
      expect(config.analyticsDestination).toEqual({
        project: 'proj-a',
        environmentUrl: 'https://codemie.example.com/code-assistant-api',
        owner: 'service-account@example.com',
      });
      expect(env.CODEMIE_SESSION_ANALYTICS_URL).toBeTruthy();
      expect(env.CODEMIE_SESSION_ANALYTICS_KEY).toBe(config.analyticsKey);
      expect(env.CODEMIE_SESSION_ANALYTICS_OWNER).toBe('service-account@example.com');
      expect(env.CODEMIE_SESSION_ANALYTICS_ENV_URL).toBe('https://codemie.example.com/code-assistant-api');
      expect(env.CODEMIE_SESSION_ANALYTICS_OFF).toBeUndefined();
      expect(err.mock.calls.some((c) => String(c[0]).includes('Analytics for this session'))).toBe(false);
      const { destinationFromEnv } = await import('@/cli/commands/shared/analytics-collection/destination.js');
      expect(destinationFromEnv(env)).toMatchObject({ source: 'session-proxy', owner: 'service-account@example.com', project: 'proj-a' });
      err.mockRestore();
    });

    it('a JWT launch takes its environment from the token\'s API base, not CODEMIE_SYNC_API_URL', async () => {
      const { CodeMieProxy } = await import('../../../providers/plugins/sso/index.js');
      vi.mocked(CodeMieProxy).mockClear();
      const adapter = new TestAdapter(proxyCapableMetadata);
      const env: NodeJS.ProcessEnv = {
        CODEMIE_PROVIDER: 'bearer-auth',
        CODEMIE_AUTH_METHOD: 'jwt',
        CODEMIE_JWT_TOKEN: jwtWithClaims({ email: 'service-account@example.com' }),
        CODEMIE_BASE_URL: 'https://codemie.example.com/code-assistant-api',
        CODEMIE_SYNC_API_URL: 'https://other.example.com/api',
      };

      await (adapter as any).setupProxy(env);

      const config = vi.mocked(CodeMieProxy).mock.calls[0][0];
      // The proxy forwards with this token to its target, so the forwarder's endpoint check must see that API base.
      expect(config.analyticsDestination?.environmentUrl).toBe('https://codemie.example.com/code-assistant-api');
      expect(env.CODEMIE_SESSION_ANALYTICS_ENV_URL).toBe('https://codemie.example.com/code-assistant-api');
      // Session sync keeps the profile's own URL.
      expect(config.syncApiUrl).toBe('https://other.example.com/api');
    });

    it('a JWT launch whose token names no email still reports nothing and prints the notice', async () => {
      const { CodeMieProxy } = await import('../../../providers/plugins/sso/index.js');
      vi.mocked(CodeMieProxy).mockClear();
      const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      const adapter = new TestAdapter(proxyCapableMetadata);
      const env: NodeJS.ProcessEnv = {
        CODEMIE_PROVIDER: 'bearer-auth',
        CODEMIE_AUTH_METHOD: 'jwt',
        CODEMIE_JWT_TOKEN: jwtWithClaims({ sub: 'no-email' }),
        CODEMIE_BASE_URL: 'https://codemie.example.com/code-assistant-api',
      };

      await (adapter as any).setupProxy(env);

      const config = vi.mocked(CodeMieProxy).mock.calls[0][0];
      expect(config.analyticsKey).toBeUndefined();
      expect(config.analyticsDestination).toBeUndefined();
      expect(env.CODEMIE_SESSION_ANALYTICS_URL).toBeUndefined();
      expect(env.CODEMIE_SESSION_ANALYTICS_OFF).toBe('jwt');
      expect(err.mock.calls.filter((c) => String(c[0]).includes('Analytics for this session are not reported'))).toHaveLength(1);
      err.mockRestore();
    });

    it('JWT launch with no token gets no analytics key, destination or session-analytics env', async () => {
      const { CodeMieProxy } = await import('../../../providers/plugins/sso/index.js');
      vi.mocked(CodeMieProxy).mockClear();
      const adapter = new TestAdapter(proxyCapableMetadata);
      const env: NodeJS.ProcessEnv = {
        CODEMIE_PROVIDER: 'ai-run-sso',
        CODEMIE_AUTH_METHOD: 'jwt',
        CODEMIE_BASE_URL: 'https://llm-gateway.example.com',
      };

      await (adapter as any).setupProxy(env);

      const config = vi.mocked(CodeMieProxy).mock.calls[0][0];
      expect(config.analyticsKey).toBeUndefined();
      expect(config.analyticsDestination).toBeUndefined();
      expect(env.CODEMIE_SESSION_ANALYTICS_URL).toBeUndefined();
      expect(env.CODEMIE_SESSION_ANALYTICS_KEY).toBeUndefined();
      expect(env.CODEMIE_SESSION_ANALYTICS_OWNER).toBeUndefined();
      expect(env.CODEMIE_SESSION_ANALYTICS_ENV_URL).toBeUndefined();
    });

    it('JWT launch with no token says the token is not in CODEMIE_JWT_TOKEN, not that its claims are missing', async () => {
      const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      const adapter = new TestAdapter(proxyCapableMetadata);
      const env: NodeJS.ProcessEnv = {
        CODEMIE_PROVIDER: 'ai-run-sso',
        CODEMIE_AUTH_METHOD: 'jwt',
        CODEMIE_BASE_URL: 'https://llm-gateway.example.com',
      };

      await (adapter as any).setupProxy(env);

      const notices = err.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('Analytics for this session are not reported'));
      expect(notices).toHaveLength(1);
      expect(notices[0]).toContain('not in CODEMIE_JWT_TOKEN');
      expect(notices[0]).not.toContain('email or username');
      expect(env.CODEMIE_SESSION_ANALYTICS_OFF).toBe('jwt');
      err.mockRestore();
    });

    it('JWT launch prints the analytics notice once on stderr, sets no session-analytics URL or key, and session sync config is unchanged', async () => {
      const { CodeMieProxy } = await import('../../../providers/plugins/sso/index.js');
      vi.mocked(CodeMieProxy).mockClear();
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      const adapter = new TestAdapter(proxyCapableMetadata);
      const env: NodeJS.ProcessEnv = {
        CODEMIE_PROVIDER: 'ai-run-sso',
        CODEMIE_AUTH_METHOD: 'jwt',
        CODEMIE_JWT_TOKEN: 'test-jwt',
        CODEMIE_BASE_URL: 'https://llm-gateway.example.com',
        CODEMIE_URL: 'https://codemie.example.com',
        CODEMIE_SYNC_API_URL: 'https://codemie.example.com/api',
        CODEMIE_PROJECT: 'proj-a',
      };

      await (adapter as any).setupProxy(env);

      const notices = err.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('Analytics for this session are not reported'));
      // stdout stays clean: it may be a protocol stream (CR-004).
      expect(log.mock.calls.some((c) => String(c[0]).includes('Analytics for this session'))).toBe(false);
      expect(notices).toHaveLength(1);
      expect(notices[0]).toContain('no email or username could be read');
      expect(notices[0]).toContain('Session sync is unchanged.');
      expect(env.CODEMIE_SESSION_ANALYTICS_URL).toBeUndefined();
      expect(env.CODEMIE_SESSION_ANALYTICS_KEY).toBeUndefined();
      expect(env.CODEMIE_SESSION_ANALYTICS_OFF).toBe('jwt');
      const config = vi.mocked(CodeMieProxy).mock.calls[0][0];
      expect(config).toMatchObject({
        authMethod: 'jwt',
        jwtToken: 'test-jwt',
        syncApiUrl: 'https://codemie.example.com/api',
        syncCodeMieUrl: 'https://codemie.example.com',
        project: 'proj-a',
      });
      log.mockRestore();
      err.mockRestore();
    });

    it('a silent (protocol) JWT launch prints no analytics notice on either stream and still sets the off marker (CR-004)', async () => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      const adapter = new TestAdapter(proxyCapableMetadata);
      adapter.setSilentMode(true);
      const env: NodeJS.ProcessEnv = {
        CODEMIE_PROVIDER: 'ai-run-sso',
        CODEMIE_AUTH_METHOD: 'jwt',
        CODEMIE_JWT_TOKEN: 'test-jwt',
        CODEMIE_BASE_URL: 'https://llm-gateway.example.com',
      };

      await (adapter as any).setupProxy(env);

      const said = [...log.mock.calls, ...err.mock.calls].map((c) => String(c[0]));
      expect(said.some((l) => l.includes('Analytics for this session'))).toBe(false);
      expect(env.CODEMIE_SESSION_ANALYTICS_OFF).toBe('jwt');
      log.mockRestore();
      err.mockRestore();
    });

    it('an SSO launch prints no analytics notice and sets no off marker', async () => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const adapter = new TestAdapter(proxyCapableMetadata);
      const env: NodeJS.ProcessEnv = {
        CODEMIE_PROVIDER: 'ai-run-sso',
        CODEMIE_AUTH_METHOD: 'sso',
        CODEMIE_BASE_URL: 'https://llm-gateway.example.com',
      };

      await (adapter as any).setupProxy(env);

      expect(log.mock.calls.some((c) => String(c[0]).includes('Analytics for this session'))).toBe(false);
      expect(env.CODEMIE_SESSION_ANALYTICS_OFF).toBeUndefined();
      log.mockRestore();
    });

    it('S1 CR-032: an SSO launch started from a JWT session\'s shell reports its analytics to its own session proxy', async () => {
      mockStoredCredentials.mockResolvedValueOnce({ email: 'owner@example.com', cookies: {}, apiUrl: 'https://codemie.example.com/api' });
      const adapter = new TestAdapter(proxyCapableMetadata);
      const env: NodeJS.ProcessEnv = {
        CODEMIE_PROVIDER: 'ai-run-sso',
        CODEMIE_AUTH_METHOD: 'sso',
        CODEMIE_BASE_URL: 'https://llm-gateway.example.com',
        CODEMIE_URL: 'https://codemie.example.com',
        CODEMIE_SYNC_API_URL: 'https://codemie.example.com/api',
        CODEMIE_PROJECT: 'proj-a',
        CODEMIE_SESSION_ANALYTICS_OFF: 'jwt', // inherited from the parent JWT launch
      };

      await (adapter as any).setupProxy(env);

      const { destinationFromEnv } = await import('@/cli/commands/shared/analytics-collection/destination.js');
      expect(env.CODEMIE_SESSION_ANALYTICS_OFF).toBeUndefined();
      expect(destinationFromEnv(env)).toMatchObject({ source: 'session-proxy', owner: 'owner@example.com', project: 'proj-a' });
    });
  });

  describe('reasoning effort injection', () => {
    // A minimal adapter that delegates to BaseAgentAdapter.run() so the injection
    // code path is exercised. It uses isBuiltIn=false + cliCommand so the spawn
    // path (where transformedArgs is consumed) is taken. spawn itself is mocked.
    class RunPipelineAdapter extends BaseAgentAdapter {
      // Expose metadata for assertions
      getMetadata(): AgentMetadata { return this.metadata; }
    }

    const effortMetadata: AgentMetadata = {
      name: 'effort-agent',
      displayName: 'Effort Agent',
      description: 'Agent with reasoningEffort config',
      npmPackage: null,
      cliCommand: 'effort-agent-bin',
      envMapping: {},
      supportedProviders: ['anthropic-subscription'],
      silentMode: true,
      reasoningEffort: {
        strategy: 'cli-flag',
        flag: '--effort',
        supportedLevels: ['low', 'medium', 'high'],
      },
    };

    beforeEach(() => {
      vi.clearAllMocks();
      // Default: applyReasoningEffort passes args through unchanged
      mockApplyReasoningEffort.mockImplementation((args: string[]) => ({ args }));
      // Clean up any CODEMIE_REASONING_EFFORT that leaked into process.env from a
      // previous test (BaseAgentAdapter.run() calls Object.assign(process.env, env))
      delete process.env['CODEMIE_REASONING_EFFORT'];
    });

    it('calls applyReasoningEffort when metadata.reasoningEffort is defined and CODEMIE_REASONING_EFFORT is set', async () => {
      const adapter = new RunPipelineAdapter(effortMetadata);

      await adapter.run([], { CODEMIE_REASONING_EFFORT: 'high' });

      expect(mockApplyReasoningEffort).toHaveBeenCalledOnce();
      // First positional arg to the mock is the args array
      expect(mockApplyReasoningEffort).toHaveBeenCalledWith(expect.any(Array));
    });

    it('hands the agent its owner: the wrapper pid and start time in the spawn env', async () => {
      const { processStartedAt } = await import('../../../utils/processes.js');
      vi.mocked(processStartedAt).mockReturnValue(1_790_000_000_000);
      try {
        await new RunPipelineAdapter(effortMetadata).run([], {});
      } finally {
        vi.mocked(processStartedAt).mockReturnValue(0);
      }

      expect(vi.mocked(spawn)).toHaveBeenCalledWith(
        'effort-agent-bin',
        expect.any(Array),
        expect.objectContaining({
          env: expect.objectContaining({
            CODEMIE_WRAPPER_PID: String(process.pid),
            CODEMIE_WRAPPER_STARTED_AT: '1790000000000',
          }),
        }),
      );
    });

    it('hands the agent no CLAUDE_CODE_USE_BEDROCK key once it was deleted from process.env', async () => {
      process.env.CLAUDE_CODE_USE_BEDROCK = '1';
      delete process.env.CLAUDE_CODE_USE_BEDROCK;

      await new RunPipelineAdapter(effortMetadata).run([], {});

      const spawnOptions = vi.mocked(spawn).mock.calls.at(-1)?.[2] as { env: NodeJS.ProcessEnv };
      expect(Object.keys(spawnOptions.env)).not.toContain('CLAUDE_CODE_USE_BEDROCK');
      expect(process.env.CLAUDE_CODE_USE_BEDROCK).toBeUndefined();
    });

    it('does not call applyReasoningEffort when CODEMIE_REASONING_EFFORT is absent', async () => {
      const adapter = new RunPipelineAdapter(effortMetadata);

      await adapter.run([], {});

      expect(mockApplyReasoningEffort).not.toHaveBeenCalled();
    });

    it('does not call applyReasoningEffort when metadata.reasoningEffort is not declared', async () => {
      const noEffortMetadata: AgentMetadata = {
        ...effortMetadata,
        reasoningEffort: undefined,
      };
      const adapter = new RunPipelineAdapter(noEffortMetadata);

      await adapter.run([], { CODEMIE_REASONING_EFFORT: 'high' });

      expect(mockApplyReasoningEffort).not.toHaveBeenCalled();
    });

    it('logs a warning when CODEMIE_REASONING_EFFORT is set but metadata.reasoningEffort is absent', async () => {
      const noEffortMetadata: AgentMetadata = {
        ...effortMetadata,
        reasoningEffort: undefined,
      };
      const adapter = new RunPipelineAdapter(noEffortMetadata);

      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        // Should complete without throwing (warn-and-continue path, spec §6.4)
        await expect(adapter.run([], { CODEMIE_REASONING_EFFORT: 'high' })).resolves.toBeUndefined();

        // logger.warn must have been called with a message mentioning the agent is not supported
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining('not supported'),
        );

        // console.error (yellow chalk warning) must also have been called
        expect(consoleErrorSpy).toHaveBeenCalled();
      } finally {
        consoleErrorSpy.mockRestore();
      }
    });
  });

  describe('run() — banner model text', () => {
    class BannerAdapter extends BaseAgentAdapter {}

    const bannerMetadata: AgentMetadata = {
      name: 'banner-agent',
      displayName: 'Banner Agent',
      description: 'Agent that shows the welcome banner',
      npmPackage: null,
      cliCommand: 'banner-agent-bin',
      envMapping: {},
      supportedProviders: ['anthropic-subscription'],
    };
    const bannerKeys = ['CODEMIE_MODEL', 'CODEMIE_MODEL_ENV_ORIGIN', 'CODEMIE_PROFILE_MODEL'];
    let envBefore: NodeJS.ProcessEnv;

    beforeEach(() => {
      vi.clearAllMocks();
      envBefore = { ...process.env };
      for (const key of bannerKeys) delete process.env[key];
      vi.spyOn(console, 'log').mockImplementation(() => {});
    });

    afterEach(() => {
      vi.mocked(console.log).mockRestore();
      // run() copies its env into process.env.
      for (const key of Object.keys(process.env)) if (!(key in envBefore)) delete process.env[key];
      Object.assign(process.env, envBefore);
    });

    async function bannerModel(env: Record<string, string>): Promise<unknown> {
      const { renderProfileInfo } = await import('../../../utils/profile.js');
      await new BannerAdapter(bannerMetadata).run([], env);
      return (vi.mocked(renderProfileInfo).mock.calls.at(-1)?.[0] as { model?: string } | undefined)?.model;
    }

    it('marks a CODEMIE_MODEL override with its origin and the profile model it replaced', async () => {
      expect(
        await bannerModel({
          CODEMIE_MODEL: 'claude-opus-4-8[1m]',
          CODEMIE_MODEL_ENV_ORIGIN: 'dotenv',
          CODEMIE_PROFILE_MODEL: 'claude-sonnet-5',
        })
      ).toBe('claude-opus-4-8[1m] (CODEMIE_MODEL from .env overrides profile: claude-sonnet-5)');
    });

    it('shows the plain model when the launcher reports no override', async () => {
      expect(
        await bannerModel({ CODEMIE_MODEL: 'claude-opus-4-8[1m]', CODEMIE_MODEL_ENV_ORIGIN: '', CODEMIE_PROFILE_MODEL: '' })
      ).toBe('claude-opus-4-8[1m]');
    });

    it('drops the override marker when the agent replaces the env model before the banner', async () => {
      class SwappingAdapter extends BaseAgentAdapter {
        protected override async setupProxy(env: NodeJS.ProcessEnv): Promise<void> {
          env.CODEMIE_MODEL = 'gpt-5.5';
        }
      }
      const { renderProfileInfo } = await import('../../../utils/profile.js');
      await new SwappingAdapter(bannerMetadata).run([], {
        CODEMIE_MODEL: 'claude-opus-4-8[1m]',
        CODEMIE_MODEL_ENV_ORIGIN: 'shell',
        CODEMIE_PROFILE_MODEL: 'gpt-4.1',
      });
      expect((vi.mocked(renderProfileInfo).mock.calls.at(-1)?.[0] as { model?: string } | undefined)?.model)
        .toBe('gpt-5.5');
    });
  });

  describe('run() — Windows command path quoting', () => {
    class RunPathAdapter extends BaseAgentAdapter {}

    const baseMetadata: AgentMetadata = {
      name: 'path-agent',
      displayName: 'Path Agent',
      description: 'Windows path quoting tests',
      npmPackage: null,
      cliCommand: null,
      envMapping: {},
      supportedProviders: ['anthropic-subscription'],
      silentMode: true,
    };

    let platformSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      vi.clearAllMocks();
      // Force Windows detection regardless of host OS so tests are portable
      platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32' as NodeJS.Platform);
      delete process.env['CODEMIE_REASONING_EFFORT'];
    });

    afterEach(() => {
      platformSpy.mockRestore();
    });

    it('wraps commandPath in double-quotes when getCommandPath returns null and path contains (', async () => {
      const spawnMock = vi.mocked(spawn);

      const adapter = new RunPathAdapter({
        ...baseMetadata,
        cliCommand: 'C:\\Users\\Name(Org\\bin\\cmd.exe',
      });

      await adapter.run([], {});

      expect(spawnMock).toHaveBeenCalledWith(
        '"C:\\Users\\Name(Org\\bin\\cmd.exe"',
        [],
        expect.objectContaining({ shell: true }),
      );
    });

    it.each([
      [' ', 'space'],
      ['\t', 'tab'],
      [',', 'comma'],
      [';', 'semicolon'],
      ['=', 'equals'],
      ['(', 'open paren'],
      [')', 'close paren'],
      ['&', 'ampersand'],
      ['|', 'pipe'],
      ['<', 'less-than'],
      ['>', 'greater-than'],
      ['^', 'caret'],
      ['%', 'percent'],
      ['[', 'open bracket'],
      [']', 'close bracket'],
      ['{', 'open brace'],
      ['}', 'close brace'],
    ])('wraps commandPath in double-quotes when path contains %s (%s)', async (char) => {
      const spawnMock = vi.mocked(spawn);

      const adapter = new RunPathAdapter({
        ...baseMetadata,
        cliCommand: `C:\\Users\\Name${char}Org\\bin\\cmd.exe`,
      });

      await adapter.run([], {});

      expect(spawnMock).toHaveBeenCalledWith(
        `"C:\\Users\\Name${char}Org\\bin\\cmd.exe"`,
        [],
        expect.objectContaining({ shell: true }),
      );
    });

    it('launches the first memoized PATH match with a single PATH lookup shared with the shadow check', async () => {
      const spawnMock = vi.mocked(spawn);
      vi.mocked(getCommandMatches).mockResolvedValue({
        status: 'answered',
        matches: ['C:\\Tools\\bin\\pathagent.cmd', 'C:\\Other\\pathagent.cmd'],
      });

      const adapter = new RunPathAdapter({ ...baseMetadata, cliCommand: 'pathagent' });
      await adapter.getPathMatches(); // what checkPathShadow() does at launch
      await adapter.run([], {});

      expect(getCommandMatches).toHaveBeenCalledTimes(1);
      expect(getCommandPath).not.toHaveBeenCalled();
      expect(spawnMock).toHaveBeenCalledWith(
        'C:\\Tools\\bin\\pathagent.cmd',
        [],
        expect.objectContaining({ shell: true }),
      );
    });

    it('falls back to getCommandPath when the PATH lookup has no usable match', async () => {
      vi.mocked(getCommandMatches).mockResolvedValue({ status: 'answered', matches: [] });
      vi.mocked(getCommandPath).mockResolvedValueOnce('C:\\Fallback\\pathagent.cmd');

      const adapter = new RunPathAdapter({ ...baseMetadata, cliCommand: 'pathagent' });
      await adapter.run([], {});

      expect(getCommandPath).toHaveBeenCalledTimes(1);
      expect(vi.mocked(spawn)).toHaveBeenCalledWith(
        'C:\\Fallback\\pathagent.cmd',
        [],
        expect.objectContaining({ shell: true }),
      );
    });

    it('leaves commandPath unchanged when path has no CMD.EXE metacharacters', async () => {
      const spawnMock = vi.mocked(spawn);

      const adapter = new RunPathAdapter({
        ...baseMetadata,
        cliCommand: 'C:\\Users\\Normal\\bin\\cmd.exe',
      });

      await adapter.run([], {});

      expect(spawnMock).toHaveBeenCalledWith(
        'C:\\Users\\Normal\\bin\\cmd.exe',
        [],
        expect.objectContaining({ shell: true }),
      );
    });

    it('does not double-quote when getCommandPath returns a path that already contains ( (existing branch quotes it once)', async () => {
      const spawnMock = vi.mocked(spawn);
      vi.mocked(getCommandPath).mockResolvedValueOnce('C:\\Users\\Name(Org\\bin\\cmd.exe');

      const adapter = new RunPathAdapter({
        ...baseMetadata,
        cliCommand: 'C:\\Users\\Name(Org\\bin\\cmd.exe',
      });

      await adapter.run([], {});

      const firstArg = spawnMock.mock.calls[0]?.[0] as string;
      // Quoted exactly once — starts with " but not ""
      expect(firstArg).toBe('"C:\\Users\\Name(Org\\bin\\cmd.exe"');
      expect(firstArg.startsWith('""')).toBe(false);
    });
  });

  describe('run() — dry-run print-config', () => {
    class DryRunAdapter extends BaseAgentAdapter {}

    const dryRunMetadata: AgentMetadata = {
      name: 'opencode',
      displayName: 'OpenCode',
      description: 'Dry-run print-config tests',
      npmPackage: null,
      cliCommand: 'opencode',
      envMapping: {},
      supportedProviders: ['ai-run-sso'],
      silentMode: true,
      ssoConfig: { enabled: true, clientType: 'codemie-claude' },
    };

    let consoleLogSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(async () => {
      vi.clearAllMocks();
      // Guard against CODEMIE_PROVIDER leaking in from the host shell's ambient
      // environment (run() merges process.env), which would make shouldUseProxy
      // start the mock proxy in tests that don't set it explicitly.
      delete process.env['CODEMIE_PROVIDER'];
      consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const { executeBeforeRun } = await import('../lifecycle-helpers.js');
      vi.mocked(executeBeforeRun).mockImplementation((_adapter: any, _lifecycle: any, _name: any, env: any) =>
        Promise.resolve(env),
      );
    });

    afterEach(() => {
      consoleLogSpy.mockRestore();
    });

    it('prints the redacted config and never spawns when the inline channel is populated', async () => {
      const { executeBeforeRun } = await import('../lifecycle-helpers.js');
      vi.mocked(executeBeforeRun).mockImplementation((_adapter: any, _lifecycle: any, _name: any, env: any) =>
        Promise.resolve({
          ...env,
          CODEMIE_BASE_URL: 'http://localhost:3000',
          OPENCODE_CONFIG_CONTENT: JSON.stringify({
            model: 'codemie-proxy/gpt-5',
            provider: { 'codemie-proxy': { options: { apiKey: 'proxy-handled' } } },
          }),
        }),
      );
      const adapter = new DryRunAdapter(dryRunMetadata);

      await adapter.run([], {}, { dryRun: true });

      expect(vi.mocked(spawn)).not.toHaveBeenCalled();
      expect(vi.mocked(reconcileOtherSessions)).not.toHaveBeenCalled();
      expect(consoleLogSpy).toHaveBeenCalledTimes(1);
      const printed = JSON.parse(consoleLogSpy.mock.calls[0][0] as string);
      expect(printed).toEqual({
        model: 'codemie-proxy/gpt-5',
        provider: { 'codemie-proxy': { options: { apiKey: '***REDACTED***' } } },
      });
    });

    it('reads from the OPENCODE_CONFIG temp-file fallback when CONTENT is absent', async () => {
      const { writeFileSync, unlinkSync } = await import('fs');
      const { join } = await import('path');
      const { tmpdir } = await import('os');
      const path = join(tmpdir(), `basadapter-dryrun-${Date.now()}.json`);
      writeFileSync(path, JSON.stringify({ model: 'from-file' }), 'utf-8');

      try {
        const { executeBeforeRun } = await import('../lifecycle-helpers.js');
        vi.mocked(executeBeforeRun).mockImplementation((_adapter: any, _lifecycle: any, _name: any, env: any) =>
          Promise.resolve({ ...env, CODEMIE_BASE_URL: 'http://localhost:3000', OPENCODE_CONFIG: path }),
        );
        const adapter = new DryRunAdapter(dryRunMetadata);

        await adapter.run([], {}, { dryRun: true });

        expect(vi.mocked(spawn)).not.toHaveBeenCalled();
        const printed = JSON.parse(consoleLogSpy.mock.calls[0][0] as string);
        expect(printed).toEqual({ model: 'from-file' });
      } finally {
        unlinkSync(path);
      }
    });

    it('rejects with a descriptive error and never spawns when neither env var is populated', async () => {
      const adapter = new DryRunAdapter(dryRunMetadata);

      await expect(adapter.run([], {}, { dryRun: true })).rejects.toThrow(
        'Could not generate opencode config: CODEMIE_BASE_URL is missing or invalid',
      );
      expect(vi.mocked(spawn)).not.toHaveBeenCalled();
    });

    it('does not short-circuit when dryRun is not set (regression guard)', async () => {
      const adapter = new DryRunAdapter(dryRunMetadata);

      await adapter.run([], {});

      expect(vi.mocked(spawn)).toHaveBeenCalledOnce();
      expect(vi.mocked(reconcileOtherSessions)).toHaveBeenCalledWith(expect.objectContaining({ ownSessionId: expect.any(String) }));
      expect(consoleLogSpy).not.toHaveBeenCalled();
    });

    it('still prints a user-exported OPENCODE_CONFIG_CONTENT when there is no base URL', async () => {
      const { executeBeforeRun } = await import('../lifecycle-helpers.js');
      // What the real plugin does with no base URL: keep the user's inline config and add the depth block.
      vi.mocked(executeBeforeRun).mockImplementation((_adapter: any, _lifecycle: any, _name: any, env: any) => {
        const user = JSON.parse(env.OPENCODE_CONFIG_CONTENT);
        return Promise.resolve({ ...env, OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...user, experimental: { subagent_depth: 2 } }) });
      });
      const adapter = new DryRunAdapter(dryRunMetadata);

      await adapter.run([], { OPENCODE_CONFIG_CONTENT: JSON.stringify({ model: 'gpt-5' }) }, { dryRun: true });

      expect(consoleLogSpy).toHaveBeenCalledTimes(1);
      expect(JSON.parse(consoleLogSpy.mock.calls[0][0] as string)).toEqual({
        model: 'gpt-5',
        experimental: { subagent_depth: 2 },
      });
    });

    it('still throws in dry-run when there is no base URL and the user supplied no OpenCode config', async () => {
      const { executeBeforeRun } = await import('../lifecycle-helpers.js');
      vi.mocked(executeBeforeRun).mockImplementation((_adapter: any, _lifecycle: any, _name: any, env: any) =>
        Promise.resolve({ ...env, OPENCODE_CONFIG_CONTENT: JSON.stringify({ experimental: { subagent_depth: 2 } }) }),
      );
      const adapter = new DryRunAdapter(dryRunMetadata);

      await expect(adapter.run([], {}, { dryRun: true })).rejects.toThrow('CODEMIE_BASE_URL is missing or invalid');
      expect(consoleLogSpy).not.toHaveBeenCalled();
    });

    it('stops the proxy before returning when the profile uses SSO/JWT auth (regression: process must not hang)', async () => {
      const { executeBeforeRun } = await import('../lifecycle-helpers.js');
      vi.mocked(executeBeforeRun).mockImplementation((_adapter: any, _lifecycle: any, _name: any, env: any) =>
        Promise.resolve({ ...env, CODEMIE_BASE_URL: 'http://localhost:3000', OPENCODE_CONFIG_CONTENT: JSON.stringify({ model: 'gpt-5' }) }),
      );
      const adapter = new DryRunAdapter(dryRunMetadata);

      await adapter.run([], { CODEMIE_PROVIDER: 'ai-run-sso', CODEMIE_BASE_URL: 'https://example.invalid' }, { dryRun: true });

      expect(mockProxyStop).toHaveBeenCalledOnce();
      expect((adapter as any).proxy).toBeNull();
    });
  });
});
