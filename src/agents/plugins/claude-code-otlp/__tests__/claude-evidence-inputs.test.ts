import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const readSettingsMock = vi.fn();
const readOrgMock = vi.fn();
const loadHookConfigMock = vi.fn();
const getProviderMock = vi.fn();
const readStateMock = vi.fn();
const isDaemonAliveMock = vi.fn();

vi.mock('../event-fields/claude-settings-env.js', () => ({ readClaudeSettingsEnv: readSettingsMock }));
vi.mock('../event-fields/claude-org.js', () => ({ readClaudeOrganization: readOrgMock }));
vi.mock('@/agents/core/event-fields/identity-fields.js', () => ({ loadHookConfig: loadHookConfigMock }));
vi.mock('@/providers/index.js', () => ({ ProviderRegistry: { getProvider: getProviderMock } }));
vi.mock('@/cli/commands/proxy/daemon-manager.js', () => ({ readState: readStateMock, isDaemonAlive: isDaemonAliveMock }));
vi.mock('@/utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const { ClaudeCodeOtlpPlugin } = await import('../claude-code-otlp.plugin.js');
const { BackendPolicy } = await import('@/agents/core/collection-policy.js');
const { logger } = await import('@/utils/logger.js');

const GATEWAY = 'https://llm-gateway.example.com';
const PROVEN_ROUTED = { routed: true, routing_proof: 'proven' };
const PROVEN_DIRECT = { routed: false, routing_proof: 'proven' };
const UNPROVEN = { routed: false, routing_proof: 'unproven' };

describe('ClaudeCodeOtlpPlugin.extractHookContext', () => {
  const plugin = new ClaudeCodeOtlpPlugin();
  // The context is built inside `processOtlpEvent`, under the policy of its call.
  Object.assign(plugin, { activePolicy: new BackendPolicy() });
  const call = async () => {
    const context = await (plugin as unknown as {
      extractHookContext: (input: { cwd: string; session_id: string }) => Promise<{ evidenceInputs: { organization?: string; routing: unknown } }>;
    }).extractHookContext({ cwd: '/x', session_id: 's1' });
    return context.evidenceInputs;
  };
  const settings = (env: Record<string, unknown>, complete = true) => readSettingsMock.mockResolvedValue({ env, complete });
  const profile = (provider: string, authType: string, extra: Record<string, unknown> = {}) => {
    getProviderMock.mockReturnValue({ authType });
    loadHookConfigMock.mockResolvedValue({ config: { provider, baseUrl: GATEWAY, ...extra }, configDir: '/x' });
  };

  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env['CODEMIE_SESSION_ID'];
    for (const k of ['ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY']) delete process.env[k];
    readOrgMock.mockResolvedValue('Acme');
    settings({});
    profile('ai-run-sso', 'sso');
    readStateMock.mockResolvedValue(null);
    isDaemonAliveMock.mockResolvedValue(false);
  });

  it('reads settings for the hook cwd; native with the settings.json endpoint on the gateway is routed and proven; a gateway session is not paid by the saved login', async () => {
    settings({ ANTHROPIC_BASE_URL: GATEWAY });
    expect(await call()).toEqual({ organization: undefined, routing: PROVEN_ROUTED, funding_route: 'api_based', collection_generation: 0 });
    expect(readSettingsMock).toHaveBeenCalledWith('/x');
  });

  it('EPMCDME-17854: only a fresh session start may recover its login without daemon state; sibling hooks and resumes may not', async () => {
    const inputsFor = async (input: Record<string, unknown>) =>
      (await (plugin as unknown as { extractHookContext: (i: unknown) => Promise<{ evidenceInputs: Record<string, unknown> }> }).extractHookContext({ cwd: '/x', session_id: 's1', ...input })).evidenceInputs;
    expect(await inputsFor({ hook_event_name: 'SessionStart', source: 'startup' })).toMatchObject({ recoverWithoutDaemon: true });
    expect(await inputsFor({ hook_event_name: 'SessionStart', source: 'clear' })).toMatchObject({ recoverWithoutDaemon: true });
    for (const input of [{ hook_event_name: 'SessionStart', source: 'resume' }, { hook_event_name: 'PostToolUse' }, { hook_event_name: 'UserPromptSubmit' }, { hook_event_name: 'SessionEnd' }]) {
      expect(await inputsFor(input)).not.toHaveProperty('recoverWithoutDaemon');
    }
  });

  describe('organization only when the saved OAuth login is what pays (review finding 2)', () => {
    afterEach(() => {
      for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY']) delete process.env[k];
    });

    it('a direct first-party session passes the organization through', async () => {
      expect((await call()).organization).toBe('Acme');
      settings({ ANTHROPIC_BASE_URL: 'https://api.anthropic.com' });
      expect((await call()).organization).toBe('Acme');
    });

    it.each([
      ['process ANTHROPIC_API_KEY', () => { process.env.ANTHROPIC_API_KEY = 'k'; }],
      ['process ANTHROPIC_AUTH_TOKEN', () => { process.env.ANTHROPIC_AUTH_TOKEN = 'k'; }],
      ['process Bedrock flag', () => { process.env.CLAUDE_CODE_USE_BEDROCK = '1'; }],
      ['process Vertex flag', () => { process.env.CLAUDE_CODE_USE_VERTEX = 'true'; }],
      ['settings env API key', () => settings({ ANTHROPIC_API_KEY: 'k' })],
      ['settings env auth token', () => settings({ ANTHROPIC_AUTH_TOKEN: 'k' })],
      ['settings env Bedrock', () => settings({ CLAUDE_CODE_USE_BEDROCK: 'true' })],
      ['settings env Vertex', () => settings({ CLAUDE_CODE_USE_VERTEX: '1' })],
      ['settings env Foundry', () => settings({ CLAUDE_CODE_USE_FOUNDRY: '1' })],
      ['process Bedrock flag spelled yes', () => { process.env.CLAUDE_CODE_USE_BEDROCK = 'yes'; }],
      ['process Foundry flag', () => { process.env.CLAUDE_CODE_USE_FOUNDRY = 'on'; }],
      ['an apiKeyHelper (or forceLoginMethod console)', () => readSettingsMock.mockResolvedValue({ env: {}, complete: true, apiKeyHelper: true })],
      ['a non-CodeMie gateway', () => settings({ ANTHROPIC_BASE_URL: 'https://litellm.corp.example.net' })],
      ['an unreadable settings layer (ambiguous)', () => settings({}, false)],
      ['an empty settings value over a process key (ambiguous)', () => { process.env.ANTHROPIC_API_KEY = 'k'; settings({ ANTHROPIC_API_KEY: '' }); }],
    ])('%s: organization withheld', async (_name, arrange) => {
      arrange();
      expect((await call()).organization).toBeUndefined();
    });

    it('a Foundry session is never proven direct', async () => {
      process.env.CLAUDE_CODE_USE_FOUNDRY = '1';
      expect((await call()).routing).toEqual(UNPROVEN);
    });

    it('an API key does not change the routing verdict itself', async () => {
      process.env.ANTHROPIC_API_KEY = 'k';
      expect((await call()).routing).toEqual(PROVEN_DIRECT);
    });
  });

  it('an unmatched endpoint is unproven, never routed', async () => {
    settings({ ANTHROPIC_BASE_URL: 'https://other.example.net' });
    expect((await call()).routing).toEqual(UNPROVEN);
  });

  it('no endpoint in complete settings is the direct default (proven)', async () => {
    expect((await call()).routing).toEqual(PROVEN_DIRECT);
  });

  it('an unreadable/malformed settings layer is unproven, not "no override" (CR-006)', async () => {
    settings({}, false);
    expect((await call()).routing).toEqual(UNPROVEN);
  });

  describe('codemieProvider derivation (CR-007)', () => {
    it('authType api-key with authMethod jwt on the gateway is routed and proven', async () => {
      profile('bearer-auth', 'api-key', { authMethod: 'jwt' });
      settings({ ANTHROPIC_BASE_URL: GATEWAY });
      expect((await call()).routing).toEqual(PROVEN_ROUTED);
    });

    it('authType api-key without jwt is not CodeMie-routed even on the gateway URL', async () => {
      profile('litellm', 'api-key');
      settings({ ANTHROPIC_BASE_URL: GATEWAY });
      expect((await call()).routing).toEqual(UNPROVEN);
    });

    it("authType 'none' with authMethod jwt is not routed (guard)", async () => {
      profile('ollama', 'none', { authMethod: 'jwt' });
      settings({ ANTHROPIC_BASE_URL: GATEWAY });
      expect((await call()).routing).toEqual(UNPROVEN);
    });

    describe('EPMCDME-19005: a managed --jwt-token launch whose config file names no auth method', () => {
      const PROXY = 'http://127.0.0.1:52620';
      const saved: Record<string, string | undefined> = {};
      const keys = ['CODEMIE_AUTH_METHOD', 'CODEMIE_BASE_URL', 'CODEMIE_TARGET_API_URL'];
      beforeEach(() => {
        for (const k of keys) saved[k] = process.env[k];
        // bearer-auth profile written by a CI runner: no authMethod, no baseUrl in the file.
        getProviderMock.mockReturnValue({ authType: 'jwt' });
        loadHookConfigMock.mockResolvedValue({ config: { provider: 'bearer-auth', baseUrl: GATEWAY }, configDir: '/x' });
        process.env['CODEMIE_AUTH_METHOD'] = 'jwt';
        process.env['CODEMIE_BASE_URL'] = PROXY;
        process.env['CODEMIE_TARGET_API_URL'] = GATEWAY;
        settings({ ANTHROPIC_BASE_URL: PROXY });
      });
      afterEach(() => {
        for (const k of keys) {
          if (saved[k] === undefined) delete process.env[k];
          else process.env[k] = saved[k];
        }
        delete process.env['CODEMIE_SESSION_ID'];
      });

      it('is routed and proven, and api_based, through the launch proxy', async () => {
        process.env['CODEMIE_SESSION_ID'] = 'launch-1';
        const inputs = await call();
        expect(inputs.routing).toEqual(PROVEN_ROUTED);
        expect((inputs as { funding_route?: string }).funding_route).toBe('api_based');
      });

      it('a native session with a stale CODEMIE_AUTH_METHOD=jwt is not counted as CodeMie-routed by it', async () => {
        expect((await call()).routing).toEqual(UNPROVEN);
      });
    });

    it('an unloadable profile is not CodeMie-routed', async () => {
      loadHookConfigMock.mockResolvedValue(undefined);
      settings({ ANTHROPIC_BASE_URL: GATEWAY });
      expect((await call()).routing).toEqual(UNPROVEN);
    });
  });

  describe('native session through the live local proxy daemon', () => {
    const PROXY = 'http://127.0.0.1:4001';
    const daemon = { pid: 4242, port: 4001, url: PROXY, targetUrl: GATEWAY, profile: 'p', gatewayKey: 'secret', startedAt: '2026-11-09T00:00:00.000Z' };

    beforeEach(() => {
      process.env.ANTHROPIC_BASE_URL = PROXY;
      process.env.ANTHROPIC_AUTH_TOKEN = 'gw';
      profile('ai-run-sso', 'sso', { name: 'p' });
    });
    afterEach(() => {
      delete process.env.ANTHROPIC_BASE_URL;
      delete process.env.ANTHROPIC_AUTH_TOKEN;
    });

    it('a live daemon whose target is the profile route proves the session routed and api_based', async () => {
      readStateMock.mockResolvedValue(daemon);
      isDaemonAliveMock.mockResolvedValue(true);
      const r = await call() as { routing: unknown; funding_route?: string };
      expect(r.routing).toEqual(PROVEN_ROUTED);
      expect(r.funding_route).toBe('api_based');
    });

    it('a dead daemon leaves the session unproven', async () => {
      readStateMock.mockResolvedValue(daemon);
      isDaemonAliveMock.mockResolvedValue(false);
      const r = await call() as { routing: unknown; funding_route?: string };
      expect(r.routing).toEqual(UNPROVEN);
      expect(r.funding_route).toBe('unknown');
    });

    it('a live daemon started for another profile leaves the session unproven and says why', async () => {
      readStateMock.mockResolvedValue({ ...daemon, profile: 'other' });
      isDaemonAliveMock.mockResolvedValue(true);
      const r = await call() as { routing: unknown; funding_route?: string };
      expect(r.routing).toEqual(UNPROVEN);
      expect(r.funding_route).toBe('unknown');
      expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining('another profile'));
    });

    it('a daemon state without a url fails closed without a liveness check', async () => {
      readStateMock.mockResolvedValue({ ...daemon, url: undefined });
      expect((await call()).routing).toEqual(UNPROVEN);
      expect(isDaemonAliveMock).not.toHaveBeenCalled();
    });

    it('a rejecting liveness check fails closed', async () => {
      readStateMock.mockResolvedValue(daemon);
      isDaemonAliveMock.mockRejectedValue(new Error('ps failed'));
      expect((await call()).routing).toEqual(UNPROVEN);
    });

    it('an unreadable daemon state fails closed', async () => {
      readStateMock.mockRejectedValue(new Error('boom'));
      expect((await call()).routing).toEqual(UNPROVEN);
    });

    it('a non-loopback endpoint never reads daemon state', async () => {
      settings({ ANTHROPIC_BASE_URL: GATEWAY });
      expect((await call()).routing).toEqual(PROVEN_ROUTED);
      expect(readStateMock).not.toHaveBeenCalled();
    });
  });
});
