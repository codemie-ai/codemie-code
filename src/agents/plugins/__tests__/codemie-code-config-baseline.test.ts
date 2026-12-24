/**
 * Characterization of codemie-code beforeRun output (EPMCDME-16953), taken from the code before
 * the shared builder. Full snapshots of the generated config and env, including the XDG ordering
 * on the early returns; a diff here means a refactor changed what the agent hands OpenCode.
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
} from '../../core/__tests__/helpers/opencode-baseline.js';

const { pluginState } = vi.hoisted(() => ({ pluginState: { plugins: [] as unknown[] } }));

vi.mock('../../core/BaseAgentAdapter.js', () => ({
  BaseAgentAdapter: class {
    metadata: unknown;
    constructor(metadata: unknown) {
      this.metadata = metadata;
    }
  },
}));
vi.mock('../opencode/opencode-dynamic-models.js', async () => {
  const { baselineCatalogue } = await import('../../core/__tests__/helpers/opencode-baseline.js');
  return { fetchDynamicModelConfigs: vi.fn(() => Promise.resolve(baselineCatalogue())) };
});
vi.mock('../opencode/opencode.session.js', () => ({
  OpenCodeSessionAdapter: vi.fn(function () {
    return {};
  }),
}));
vi.mock('../codemie-code-hooks/index.js', () => ({
  getHooksPluginFileUrl: vi.fn(() => 'file:///mock/hooks-plugin.js'),
  cleanupHooksPlugin: vi.fn(),
}));
vi.mock('../reasoning-sanitizer/index.js', () => ({
  getReasoningSanitizerPluginUrl: vi.fn(() => 'file:///mock/reasoning-sanitizer.ts'),
  cleanupReasoningSanitizerPlugin: vi.fn(),
}));
vi.mock('../codemie-code-binary.js', () => ({
  resolveCodemieOpenCodeBinary: vi.fn(() => '/mock/bin/codemie'),
  getPlatformPackage: vi.fn(() => undefined),
}));
vi.mock('../../../utils/hook-command.js', () => ({
  resolveCodemieBinary: vi.fn(() => Promise.resolve('/mock/bin/codemie')),
  resolveHookCommand: vi.fn((cmd: string, binary: string) => `${binary} ${cmd.replace(/^codemie /, '')}`),
}));
vi.mock('../../../plugins/core/index.js', () => ({
  resolvePlugins: vi.fn(() => Promise.resolve(pluginState.plugins)),
  readPluginSettings: vi.fn(() => Promise.resolve({})),
}));
vi.mock('../../core/session/ensure-session.js', () => ({
  ensureSessionFile: vi.fn(() => Promise.resolve()),
}));

const { ensureSessionFile } = await import('../../core/session/ensure-session.js');
const { CodeMieCodePluginMetadata, BUILTIN_AGENT_NAME } = await import('../codemie-code.plugin.js');

const BASE_URL = 'http://localhost:3000';
const LONG_MODEL = 'm'.repeat(40 * 1024);

describe('codemie-code beforeRun baseline', () => {
  let sb: Sandbox;
  const run = async (vars: Record<string, string>): Promise<Record<string, unknown>> => {
    const env = { ...vars } as NodeJS.ProcessEnv;
    await CodeMieCodePluginMetadata.lifecycle!.beforeRun!.call({ metadata: CodeMieCodePluginMetadata }, env, {} as never);
    return sb.snapshot(env);
  };

  beforeEach(() => {
    sb = createSandbox();
    pluginState.plugins = [];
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

  it('sets the config XDG home before the early returns and the data home only after', async () => {
    const noUrl = await run({});
    expect(noUrl.XDG_CONFIG_HOME).toBe('<ROOT>/codemie/opencode-config');
    expect(noUrl).not.toHaveProperty('XDG_DATA_HOME');
    const badUrl = await run({ CODEMIE_BASE_URL: 'ftp://nope' });
    expect(badUrl.XDG_CONFIG_HOME).toBe('<ROOT>/codemie/opencode-config');
    expect(badUrl).not.toHaveProperty('XDG_DATA_HOME');
    const full = await run({ CODEMIE_BASE_URL: BASE_URL, CODEMIE_MODEL: CHAT_MODEL });
    expect(full.XDG_DATA_HOME).toBe('<ROOT>/codemie/opencode-storage');
  });

  it('routes litellm through its own provider block with the API key', async () => {
    expect(
      await run({ CODEMIE_BASE_URL: 'http://litellm.local/', CODEMIE_PROVIDER: 'litellm', CODEMIE_API_KEY: 'k', CODEMIE_MODEL: RESPONSES_MODEL })
    ).toMatchSnapshot();
  });

  it('routes ollama through its own provider block', async () => {
    expect(
      await run({ CODEMIE_BASE_URL: 'http://localhost:11434', CODEMIE_PROVIDER: 'ollama', CODEMIE_MODEL: CHAT_MODEL })
    ).toMatchSnapshot();
  });

  it('routes bedrock through the built-in provider', async () => {
    expect(
      await run({ CODEMIE_BASE_URL: BASE_URL, CODEMIE_PROVIDER: 'bedrock', CODEMIE_MODEL: CHAT_MODEL, AWS_REGION: 'us-east-1' })
    ).toMatchSnapshot();
  });

  it('replaces a default hook event the profile defines (replace per event, not append)', async () => {
    const snap = await run({
      CODEMIE_BASE_URL: BASE_URL,
      CODEMIE_MODEL: CHAT_MODEL,
      CODEMIE_PROFILE_CONFIG: JSON.stringify({ hooks: { SessionEnd: [{ hooks: [{ type: 'command', command: 'user-end' }] }] } }),
    });
    expect(snap.OPENCODE_HOOKS).toMatchSnapshot();
  });

  it('merges plugin hooks under the profile hooks', async () => {
    pluginState.plugins = [
      {
        enabled: true,
        manifest: { name: 'baseline-plugin' },
        hooks: { SessionEnd: [{ hooks: [{ type: 'command', command: 'plugin-end' }] }], PostToolUse: [{ hooks: [{ type: 'command', command: 'plugin-post' }] }] },
      },
      { enabled: false, manifest: { name: 'off' }, hooks: { Never: [] } },
    ];
    const snap = await run({ CODEMIE_BASE_URL: BASE_URL, CODEMIE_MODEL: CHAT_MODEL, CODEMIE_PROFILE_CONFIG: USER_HOOKS_PROFILE });
    expect(snap.OPENCODE_HOOKS).toMatchSnapshot();
  });

  it('runs the ensureSessionFile safety net with the codemie-code agent name, also without a base URL', async () => {
    vi.mocked(ensureSessionFile).mockClear();
    await run({ CODEMIE_SESSION_ID: 'baseline-session' });
    expect(ensureSessionFile).toHaveBeenCalledWith('baseline-session', expect.any(Object), BUILTIN_AGENT_NAME);
  });

  it('skips ensureSessionFile without a session id', async () => {
    vi.mocked(ensureSessionFile).mockClear();
    await run({});
    expect(ensureSessionFile).not.toHaveBeenCalled();
  });
});
