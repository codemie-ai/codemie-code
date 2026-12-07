/**
 * subagent_depth >= 2 injection for the built-in codemie-code agent (EPMCDME-16949).
 *
 * @group unit
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { logger } from '../../../utils/logger.js';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// Mock BaseAgentAdapter to avoid dependency tree
vi.mock('../../core/BaseAgentAdapter.js', () => ({
  BaseAgentAdapter: class {
    metadata: any;
    constructor(metadata: any) {
      this.metadata = metadata;
    }
  },
}));

// Mock binary resolution
vi.mock('../codemie-code-binary.js', () => ({
  resolveCodemieOpenCodeBinary: vi.fn(() => '/mock/bin/codemie'),
  getPlatformPackage: vi.fn(() => '@codemieai/codemie-opencode-darwin-arm64'),
}));

// Mock logger
vi.mock('../../../utils/logger.js', () => ({
  logger: {
    debug: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    error: vi.fn(),
    success: vi.fn(),
    setAgentName: vi.fn(),
    setSessionId: vi.fn(),
    setProfileName: vi.fn(),
  },
}));

// Mock installGlobal / uninstallGlobal
vi.mock('../../../utils/processes.js', () => ({
  installGlobal: vi.fn(),
  uninstallGlobal: vi.fn(),
  wrapperOwnerFromEnv: vi.fn(() => ({})),
}));

// Mock processEvent from hook.js
const { mockProcessEvent } = vi.hoisted(() => ({
  mockProcessEvent: vi.fn(),
}));
vi.mock('../../../cli/commands/hook.js', () => ({
  processEvent: mockProcessEvent,
}));

// Mock getCodemieHome from paths.js
vi.mock('../../../utils/paths.js', () => ({
  getCodemieHome: vi.fn(() => '/mock/.codemie'),
  getCodemiePath: vi.fn((...args: string[]) => `/mock/.codemie/${args.join('/')}`),
}));

// Mock codemie-code-hooks
const { mockGetHooksPluginFileUrl, mockCleanupHooksPlugin } = vi.hoisted(() => ({
  mockGetHooksPluginFileUrl: vi.fn(() => 'file:///mock/hooks-plugin.js'),
  mockCleanupHooksPlugin: vi.fn(),
}));
vi.mock('../codemie-code-hooks/index.js', () => ({
  getHooksPluginFileUrl: mockGetHooksPluginFileUrl,
  cleanupHooksPlugin: mockCleanupHooksPlugin,
}));

// Mock reasoning-sanitizer
const { mockGetReasoningSanitizerPluginUrl, mockCleanupReasoningSanitizer } = vi.hoisted(() => ({
  mockGetReasoningSanitizerPluginUrl: vi.fn(() => 'file:///mock/reasoning-sanitizer.ts'),
  mockCleanupReasoningSanitizer: vi.fn(),
}));
vi.mock('../reasoning-sanitizer/index.js', () => ({
  getReasoningSanitizerPluginUrl: mockGetReasoningSanitizerPluginUrl,
  cleanupReasoningSanitizerPlugin: mockCleanupReasoningSanitizer,
}));

// Mock OpenCodeSessionAdapter
const { mockLocateSessionTranscript } = vi.hoisted(() => ({
  mockLocateSessionTranscript: vi.fn(),
}));
vi.mock('../opencode/opencode.session.js', () => ({
  OpenCodeSessionAdapter: vi.fn(function () {
    return { locateSessionTranscript: mockLocateSessionTranscript };
  }),
}));

// Mock getModelConfig and model config helpers
vi.mock('../opencode/opencode-model-configs.js', () => ({
  getModelConfig: vi.fn(() => ({
    id: 'gpt-5-2-2025-12-11',
    name: 'gpt-5-2-2025-12-11',
    family: 'gpt-5',
    tool_call: true,
    reasoning: true,
  })),
  getChatCompletionsModelConfigs: vi.fn(() => ({})),
  getResponsesApiModelConfigs: vi.fn(() => ({})),
}));

// Mock dynamic model fetcher so tests don't make real API calls
vi.mock('../opencode/opencode-dynamic-models.js', () => ({
  fetchDynamicModelConfigs: vi.fn(() => Promise.resolve({})),
}));

const { CodeMieCodePluginMetadata } = await import('../codemie-code.plugin.js');

function inline(env: NodeJS.ProcessEnv): Record<string, any> {
  return JSON.parse(env.OPENCODE_CONFIG_CONTENT!);
}

describe('CodeMie Code Plugin: subagent_depth', () => {
  const beforeRun = CodeMieCodePluginMetadata.lifecycle!.beforeRun!;
  let cwd: string;
  let prevCwd: string;

  beforeEach(() => {
    vi.clearAllMocks();
    prevCwd = process.cwd();
    cwd = mkdtempSync(join(tmpdir(), 'cc-depth-'));
    process.chdir(cwd);
  });
  afterEach(() => {
    process.chdir(prevCwd);
    rmSync(cwd, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  const baseEnv = (extra: Record<string, string> = {}): NodeJS.ProcessEnv =>
    ({ CODEMIE_BASE_URL: 'http://localhost:3000', CODEMIE_MODEL: 'gpt-5-2-2025-12-11', ...extra }) as unknown as NodeJS.ProcessEnv;

  it('sets depth 2 inline with a base URL', async () => {
    const env = baseEnv();
    await beforeRun(env, {} as any);
    expect(inline(env).experimental.subagent_depth).toBe(2);
  });

  it('sets depth 2 and keeps user inline config without a base URL', async () => {
    const env = { OPENCODE_CONFIG_CONTENT: '{"theme":"dark"}' } as NodeJS.ProcessEnv;
    await beforeRun(env, {} as any);
    expect(inline(env)).toMatchObject({ theme: 'dark', experimental: { subagent_depth: 2 } });
  });

  it('keeps experimental inline when the config goes to a temp file', async () => {
    const env = baseEnv({ CODEMIE_BASE_URL: 'http://localhost:3000/' + 'p'.repeat(40 * 1024) });
    await beforeRun(env, {} as any);
    expect(env.OPENCODE_CONFIG).toBeTruthy();
    expect(inline(env).experimental.subagent_depth).toBe(2);
    if (env.OPENCODE_CONFIG) rmSync(env.OPENCODE_CONFIG, { force: true });
  });

  it('retains a user depth of 4', async () => {
    const env = baseEnv({ OPENCODE_CONFIG_CONTENT: '{"experimental":{"subagent_depth":4,"x":true}}' });
    await beforeRun(env, {} as any);
    expect(inline(env).experimental).toEqual({ subagent_depth: 4, x: true });
  });

  it('survives a malformed project opencode.json with a stderr notice', async () => {
    writeFileSync(join(cwd, 'opencode.json'), '{ bad');
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const env = baseEnv();
    await expect(beforeRun(env, {} as any)).resolves.toBeDefined();
    expect(inline(env).experimental.subagent_depth).toBe(2);
    expect(err).toHaveBeenCalled();
  });
  describe('config notices honour silent mode', () => {
    beforeEach(() => {
      writeFileSync(join(cwd, 'opencode.json'), '{ bad');
    });

    it('routes notices to the logger when the bound runtime metadata is silent', async () => {
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      await beforeRun.call({ metadata: { silentMode: true } } as any, baseEnv(), {} as any);
      expect(err).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('OpenCode config'));
    });

    it('writes notices to stderr when the bound runtime metadata is not silent', async () => {
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      await beforeRun.call({ metadata: { silentMode: false } } as any, baseEnv(), {} as any);
      expect(err).toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('OpenCode config'));
    });
  });
});
