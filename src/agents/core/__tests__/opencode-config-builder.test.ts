/**
 * The shared OpenCode config builder (EPMCDME-16953), driven with small profiles.
 *
 * @group unit
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { applySpy } = vi.hoisted(() => ({ applySpy: vi.fn() }));
vi.mock('../opencode-session-config.js', () => ({ applyOpenCodeSessionConfig: applySpy }));

const { runOpenCodeBeforeRun } = await import('../opencode-config-builder.js');
type Profile = import('../opencode-config-builder.js').OpenCodeConfigProfile;

function profile(overrides: Partial<Profile> = {}): Profile {
  return {
    agentTag: 'opencode',
    enabledProviders: ['chat', 'resp', 'ollama'],
    chatProviderId: 'chat',
    responsesProvider: { id: 'resp', npm: '@ai-sdk/openai', whitelist: false },
    litellmBlock: false,
    loadModels: vi.fn(async () => ({
      modelConfig: { id: 'm1', providerOptions: { headers: { 'X-T': '1' } } },
      chatModels: { m1: { id: 'm1' } },
      responsesApiModels: { r1: { id: 'r1' } },
    })),
    bedrockModelId: (id, region) => `bedrock:${region}:${id}`,
    activeProvider: () => 'chat',
    plugins: () => ['file:///plugin-a'],
    beforeBaseUrlCheck: vi.fn(async () => {}),
    divergences: [],
    ...overrides,
  };
}

const URL_ENV = (extra: Record<string, string> = {}): NodeJS.ProcessEnv =>
  ({ CODEMIE_BASE_URL: 'http://localhost:3000', ...extra }) as NodeJS.ProcessEnv;

describe('runOpenCodeBeforeRun', () => {
  beforeEach(() => applySpy.mockClear());

  it('builds the config from a minimal profile and applies it once', async () => {
    const env = URL_ENV();
    await runOpenCodeBeforeRun(env, undefined, profile(), { silent: false });

    expect(applySpy).toHaveBeenCalledTimes(1);
    const [passedEnv, config, opts] = applySpy.mock.calls[0];
    expect(passedEnv).toBe(env);
    expect(opts).toEqual({ agentTag: 'opencode', silent: false });
    expect(config).toMatchObject({
      enabled_providers: ['chat', 'resp', 'ollama'],
      share: 'disabled',
      model: 'chat/m1',
      plugin: ['file:///plugin-a'],
    });
    expect(config.provider.chat.options).toMatchObject({ baseURL: 'http://localhost:3000/', headers: { 'X-T': '1' }, timeout: 600000 });
    expect(config.provider.resp.npm).toBe('@ai-sdk/openai');
    expect(config.provider.resp.whitelist).toBeUndefined();
    expect(config.provider.ollama.options.baseURL).toBe('http://localhost:11434/v1/');
    expect(env.OPENCODE_DISABLE_SHARE).toBe('true');
  });

  it('applies undefined without a base URL, after the pre-check phase, and loads no models', async () => {
    const p = profile();
    const env = {} as NodeJS.ProcessEnv;
    await runOpenCodeBeforeRun(env, undefined, p, { silent: true });

    expect(p.beforeBaseUrlCheck).toHaveBeenCalledWith(env);
    expect(p.loadModels).not.toHaveBeenCalled();
    expect(applySpy).toHaveBeenCalledWith(env, undefined, { agentTag: 'opencode', silent: true });
    expect(env.OPENCODE_DISABLE_SHARE).toBeUndefined();
  });

  it('applies undefined for a non-http base URL', async () => {
    const env = { CODEMIE_BASE_URL: 'ftp://x' } as NodeJS.ProcessEnv;
    await runOpenCodeBeforeRun(env, undefined, profile(), { silent: false });
    expect(applySpy.mock.calls[0][1]).toBeUndefined();
  });

  it('keeps a litellm block and a whitelisted openai group when the profile asks', async () => {
    const p = profile({
      litellmBlock: true,
      responsesProvider: { id: 'openai', whitelist: true, baseUrl: (c) => c.proxyBaseUrl ?? (c.isLiteLLM ? c.baseUrl : undefined) },
    });
    await runOpenCodeBeforeRun(URL_ENV({ CODEMIE_PROVIDER: 'litellm', CODEMIE_API_KEY: 'k' }), undefined, p, { silent: false });
    const config = applySpy.mock.calls[0][1];
    expect(config.provider.chat).toBeUndefined();
    expect(config.provider.litellm.options.apiKey).toBe('k');
    expect(config.provider.openai.whitelist).toEqual(['r1']);
    expect(config.provider.openai.npm).toBeUndefined();
  });

  it('runs onResolved, refine and beforeApply in order around assembly', async () => {
    const calls: string[] = [];
    const p = profile({
      onResolved: () => calls.push('onResolved'),
      refine: (_c, config) => {
        calls.push('refine');
        config.small_model = 's';
      },
      beforeApply: async () => {
        calls.push('beforeApply');
      },
    });
    await runOpenCodeBeforeRun(URL_ENV(), undefined, p, { silent: false });
    expect(calls).toEqual(['onResolved', 'refine', 'beforeApply']);
    expect(applySpy.mock.calls[0][1].small_model).toBe('s');
  });

  it('converts a Bedrock model id through the profile', async () => {
    await runOpenCodeBeforeRun(URL_ENV({ CODEMIE_PROVIDER: 'bedrock', AWS_REGION: 'eu-west-1' }), undefined, profile({ activeProvider: () => 'amazon-bedrock' }), { silent: false });
    expect(applySpy.mock.calls[0][1].model).toBe('amazon-bedrock/bedrock:eu-west-1:m1');
  });

  it('keeps pre-check env work on the early returns and apply-time env work off them', async () => {
    const p = profile({
      beforeBaseUrlCheck: async (env) => {
        env.XDG_CONFIG_HOME = '/cfg';
      },
      beforeApply: async (env) => {
        env.XDG_DATA_HOME = '/data';
      },
    });
    const early = {} as NodeJS.ProcessEnv;
    await runOpenCodeBeforeRun(early, undefined, p, { silent: false });
    expect(early.XDG_CONFIG_HOME).toBe('/cfg');
    expect(early.XDG_DATA_HOME).toBeUndefined();

    const full = URL_ENV();
    await runOpenCodeBeforeRun(full, undefined, p, { silent: false });
    expect(full.XDG_CONFIG_HOME).toBe('/cfg');
    expect(full.XDG_DATA_HOME).toBe('/data');
  });
});
