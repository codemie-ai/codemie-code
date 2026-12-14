/**
 * Characterization of the config skeleton opencode, opencode-acp and codemie-code share
 * (EPMCDME-16953). Captured from the code as it was before the shared builder; a failure
 * here means the refactor changed agent output. Unexplained divergences between the agents
 * belong to the follow-up ticket named in the plan (TBD), not to this test.
 *
 * @group unit
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CHAT_MODEL, RESPONSES_MODEL, createSandbox, type Sandbox } from './helpers/opencode-baseline.js';

vi.mock('../BaseAgentAdapter.js', () => ({
  BaseAgentAdapter: class {
    metadata: unknown;
    constructor(metadata: unknown) {
      this.metadata = metadata;
    }
  },
}));
vi.mock('../../plugins/opencode/opencode-dynamic-models.js', async () => {
  const { baselineCatalogue: catalogue } = await import('./helpers/opencode-baseline.js');
  return { fetchDynamicModelConfigs: vi.fn(() => Promise.resolve(catalogue())) };
});
vi.mock('../../plugins/opencode/opencode.session.js', () => ({
  OpenCodeSessionAdapter: vi.fn(function () {
    return {};
  }),
}));
vi.mock('../../plugins/codemie-code-hooks/index.js', () => ({
  getHooksPluginDirUrl: vi.fn(() => 'file:///mock/hooks-plugin-dir'),
  getHooksPluginFileUrl: vi.fn(() => 'file:///mock/hooks-plugin.js'),
  cleanupHooksPluginDir: vi.fn(),
  cleanupHooksPlugin: vi.fn(),
}));
vi.mock('../../plugins/reasoning-sanitizer/index.js', () => ({
  getReasoningSanitizerPluginUrl: vi.fn(() => 'file:///mock/reasoning-sanitizer.ts'),
  cleanupReasoningSanitizerPlugin: vi.fn(),
}));
vi.mock('../../plugins/codemie-code-binary.js', () => ({
  resolveCodemieOpenCodeBinary: vi.fn(() => '/mock/bin/codemie'),
  getPlatformPackage: vi.fn(() => undefined),
}));
vi.mock('../../../utils/hook-command.js', () => ({
  resolveCodemieBinary: vi.fn(() => Promise.resolve('/mock/bin/codemie')),
  resolveHookCommand: vi.fn((cmd: string, binary: string) => `${binary} ${cmd.replace(/^codemie /, '')}`),
}));
vi.mock('../../../plugins/core/index.js', () => ({
  resolvePlugins: vi.fn(() => Promise.resolve([])),
  readPluginSettings: vi.fn(() => Promise.resolve({})),
}));
vi.mock('../session/ensure-session.js', () => ({
  ensureSessionFile: vi.fn(() => Promise.resolve()),
}));

const { OpenCodePluginMetadata } = await import('../../plugins/opencode/opencode.plugin.js');
const { OpenCodeAcpPluginMetadata } = await import('../../plugins/opencode/opencode-acp.plugin.js');
const { CodeMieCodePluginMetadata } = await import('../../plugins/codemie-code.plugin.js');

const AGENTS = [
  ['opencode', OpenCodePluginMetadata],
  ['opencode-acp', OpenCodeAcpPluginMetadata],
  ['codemie-code', CodeMieCodePluginMetadata],
] as const;

/** The parts every agent shares: the experimental block, the share switch and the channel split. */
function shared(sb: Sandbox, env: NodeJS.ProcessEnv): Record<string, unknown> {
  const snap = sb.snapshot(env);
  const inline = snap.OPENCODE_CONFIG_CONTENT as Record<string, unknown>;
  const file = snap['OPENCODE_CONFIG file'] as Record<string, unknown> | undefined;
  return {
    OPENCODE_DISABLE_SHARE: snap.OPENCODE_DISABLE_SHARE,
    hasConfigFile: file !== undefined,
    inlineKeys: Object.keys(inline).sort(),
    inlineExperimental: inline.experimental,
    inlineShare: inline.share,
    fileKeys: file ? Object.keys(file).sort() : undefined,
    fileShare: file?.share,
    fileExperimental: file?.experimental,
  };
}

describe.each(AGENTS)('%s shared config skeleton', (_name, metadata) => {
  let sb: Sandbox;
  const run = async (vars: Record<string, string>): Promise<NodeJS.ProcessEnv> => {
    const env = { ...vars } as NodeJS.ProcessEnv;
    await metadata.lifecycle!.beforeRun!.call({ metadata }, env, {} as never);
    return env;
  };

  beforeEach(() => {
    sb = createSandbox();
  });
  afterEach(() => {
    sb.cleanup();
    vi.restoreAllMocks();
  });

  it('without a base URL emits the inline block only', async () => {
    expect(shared(sb, await run({}))).toMatchSnapshot();
  });

  it('with a non-http base URL emits the inline block only', async () => {
    expect(shared(sb, await run({ CODEMIE_BASE_URL: 'ftp://nope' }))).toMatchSnapshot();
  });

  it('with a base URL keeps the generated config inline', async () => {
    expect(shared(sb, await run({ CODEMIE_BASE_URL: 'http://localhost:3000', CODEMIE_MODEL: RESPONSES_MODEL }))).toMatchSnapshot();
  });

  it('with a chat model keeps the generated config inline', async () => {
    expect(shared(sb, await run({ CODEMIE_BASE_URL: 'http://localhost:3000', CODEMIE_MODEL: CHAT_MODEL }))).toMatchSnapshot();
  });

  it('over 32 KiB moves the generated config to OPENCODE_CONFIG and leaves experimental inline', async () => {
    const env = await run({ CODEMIE_BASE_URL: 'http://localhost:3000', CODEMIE_MODEL: 'm'.repeat(40 * 1024) });
    expect(env.OPENCODE_CONFIG).toBeTruthy();
    expect(shared(sb, env)).toMatchSnapshot();
  });

  it('keeps user inline config next to experimental when there is no base URL', async () => {
    expect(shared(sb, await run({ OPENCODE_CONFIG_CONTENT: '{"theme":"dark"}' }))).toMatchSnapshot();
  });
});
