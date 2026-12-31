/**
 * Characterization of opencode and opencode-acp beforeRun output (EPMCDME-16953), taken from the
 * code before the shared builder. Full snapshots of the generated config and env; a diff here
 * means a refactor changed what the agent hands OpenCode.
 *
 * @group unit
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  CHAT_MODEL,
  RESPONSES_MODEL,
  USER_HOOKS_PROFILE,
  createSandbox,
  type Sandbox,
} from '../../../core/__tests__/helpers/opencode-baseline.js';

vi.mock('../opencode-dynamic-models.js', async () => {
  const { baselineCatalogue } = await import('../../../core/__tests__/helpers/opencode-baseline.js');
  return { fetchDynamicModelConfigs: vi.fn(() => Promise.resolve(baselineCatalogue())) };
});
vi.mock('../opencode.session.js', () => ({
  OpenCodeSessionAdapter: vi.fn(function () {
    return {};
  }),
}));
vi.mock('../../codemie-code-hooks/index.js', () => ({
  getHooksPluginDirUrl: vi.fn(() => 'file:///mock/hooks-plugin-dir'),
  cleanupHooksPluginDir: vi.fn(),
}));
vi.mock('../../../core/session/ensure-session.js', () => ({
  ensureSessionFile: vi.fn(() => Promise.resolve()),
}));

const { ensureSessionFile } = await import('../../../core/session/ensure-session.js');
const { OpenCodePluginMetadata } = await import('../opencode.plugin.js');
const { OpenCodeAcpPluginMetadata } = await import('../opencode-acp.plugin.js');

const BASE_URL = 'http://localhost:3000';
const LONG_MODEL = 'm'.repeat(40 * 1024);

describe.each([
  ['opencode', OpenCodePluginMetadata],
  ['opencode-acp', OpenCodeAcpPluginMetadata],
])('%s beforeRun baseline', (_name, metadata) => {
  let sb: Sandbox;
  const run = async (vars: Record<string, string>): Promise<Record<string, unknown>> => {
    const env = { ...vars } as NodeJS.ProcessEnv;
    await metadata.lifecycle!.beforeRun!.call({ metadata }, env, {} as never);
    return sb.snapshot(env);
  };

  beforeEach(() => {
    sb = createSandbox();
  });
  afterEach(() => {
    sb.cleanup();
    vi.restoreAllMocks();
  });

  for (const hooks of [false, true]) {
    const profile = hooks ? { CODEMIE_PROFILE_CONFIG: USER_HOOKS_PROFILE } : {};
    const label = hooks ? 'user hooks' : 'default hooks';

    it(`no base URL, ${label}`, async () => {
      expect(await run({ ...profile })).toMatchSnapshot();
    });

    it(`non-http base URL, ${label}`, async () => {
      expect(await run({ ...profile, CODEMIE_BASE_URL: 'ftp://nope' })).toMatchSnapshot();
    });

    it(`base URL, Responses API model inline, ${label}`, async () => {
      expect(await run({ ...profile, CODEMIE_BASE_URL: BASE_URL, CODEMIE_MODEL: RESPONSES_MODEL })).toMatchSnapshot();
    });

    it(`base URL, chat model inline, ${label}`, async () => {
      expect(await run({ ...profile, CODEMIE_BASE_URL: BASE_URL, CODEMIE_MODEL: CHAT_MODEL })).toMatchSnapshot();
    });

    it(`base URL, config over 32 KiB goes to a file, ${label}`, async () => {
      expect(await run({ ...profile, CODEMIE_BASE_URL: BASE_URL, CODEMIE_MODEL: LONG_MODEL })).toMatchSnapshot();
    });
  }

  it('adds small_model from the haiku tier', async () => {
    expect(
      await run({ CODEMIE_BASE_URL: BASE_URL, CODEMIE_MODEL: RESPONSES_MODEL, CODEMIE_HAIKU_MODEL: CHAT_MODEL })
    ).toMatchSnapshot();
  });

  it('appends a reasoning variant to the model and hands the run model to enrichArgs', async () => {
    const snap = await run({ CODEMIE_BASE_URL: BASE_URL, CODEMIE_MODEL: RESPONSES_MODEL, CODEMIE_REASONING_EFFORT: 'high' });
    expect(snap).toMatchSnapshot();
    expect(snap.CODEMIE_OPENCODE_RUN_MODEL).toContain('#high');
  });

  it('routes ollama through its own provider block', async () => {
    expect(
      await run({ CODEMIE_BASE_URL: 'http://localhost:11434', CODEMIE_PROVIDER: 'ollama', CODEMIE_MODEL: CHAT_MODEL })
    ).toMatchSnapshot();
  });

  it('routes litellm through the codemie-proxy provider, with no litellm block', async () => {
    const snap = await run({ CODEMIE_BASE_URL: BASE_URL, CODEMIE_PROVIDER: 'litellm', CODEMIE_MODEL: CHAT_MODEL });
    const config = snap.OPENCODE_CONFIG_CONTENT as {
      model: string;
      provider: Record<string, { options?: { baseURL?: string } }>;
    };
    expect(config.provider['codemie-proxy'].options?.baseURL).toBe(`${BASE_URL}/`);
    expect(config.provider).not.toHaveProperty('litellm');
    expect(config.model.startsWith('codemie-proxy/')).toBe(true);
  });

  it('routes bedrock through the built-in provider', async () => {
    expect(
      await run({ CODEMIE_BASE_URL: BASE_URL, CODEMIE_PROVIDER: 'bedrock', CODEMIE_MODEL: CHAT_MODEL, AWS_REGION: 'us-east-1' })
    ).toMatchSnapshot();
  });

  it('does not redirect the XDG homes', async () => {
    const snap = await run({ CODEMIE_BASE_URL: BASE_URL, CODEMIE_MODEL: CHAT_MODEL });
    expect(snap).not.toHaveProperty('XDG_DATA_HOME');
    expect(snap).not.toHaveProperty('XDG_CONFIG_HOME');
  });

  it('runs the ensureSessionFile safety net with the opencode agent name when a session id is set', async () => {
    vi.mocked(ensureSessionFile).mockClear();
    await run({ CODEMIE_SESSION_ID: 'baseline-session' });
    expect(ensureSessionFile).toHaveBeenCalledWith('baseline-session', expect.any(Object), 'opencode');
  });

  it('skips ensureSessionFile without a session id', async () => {
    vi.mocked(ensureSessionFile).mockClear();
    await run({});
    expect(ensureSessionFile).not.toHaveBeenCalled();
  });

  it('keeps going and still registers the hooks when ensureSessionFile throws', async () => {
    vi.mocked(ensureSessionFile).mockRejectedValueOnce(new Error('session file failed'));
    const snap = await run({ CODEMIE_SESSION_ID: 'baseline-session' });
    expect(snap.OPENCODE_HOOKS).toBeDefined();
  });
});
