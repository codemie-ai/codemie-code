/**
 * subagent_depth >= 2 injection for opencode and opencode-acp (EPMCDME-16949).
 *
 * @group unit
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

vi.mock('../opencode-dynamic-models.js', () => ({
  fetchDynamicModelConfigs: vi.fn(() => Promise.resolve({})),
}));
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

const { OpenCodePluginMetadata } = await import('../opencode.plugin.js');
const { OpenCodeAcpPluginMetadata } = await import('../opencode-acp.plugin.js');

function inline(env: NodeJS.ProcessEnv): Record<string, any> {
  return JSON.parse(env.OPENCODE_CONFIG_CONTENT as string);
}

describe.each([
  ['opencode', OpenCodePluginMetadata],
  ['opencode-acp', OpenCodeAcpPluginMetadata],
])('%s beforeRun subagent_depth', (_name, metadata) => {
  const beforeRun = metadata.lifecycle!.beforeRun!;
  let cwd: string;
  let prevCwd: string;

  beforeEach(() => {
    prevCwd = process.cwd();
    cwd = mkdtempSync(join(tmpdir(), 'oc-depth-'));
    process.chdir(cwd);
  });
  afterEach(() => {
    process.chdir(prevCwd);
    rmSync(cwd, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('sets depth 2 inline with a base URL', async () => {
    const env = { CODEMIE_BASE_URL: 'http://localhost:3000', CODEMIE_MODEL: 'gpt-5-2-2025-12-11' } as NodeJS.ProcessEnv;
    await beforeRun(env, {} as any);
    expect(inline(env).experimental.subagent_depth).toBe(2);
  });

  it('sets depth 2 and keeps user inline config without a base URL', async () => {
    const env = { OPENCODE_CONFIG_CONTENT: '{"theme":"dark"}' } as NodeJS.ProcessEnv;
    await beforeRun(env, {} as any);
    expect(inline(env)).toMatchObject({ theme: 'dark', experimental: { subagent_depth: 2 } });
  });

  it('keeps experimental inline when the generated config goes to a temp file', async () => {
    const env = {
      CODEMIE_BASE_URL: 'http://localhost:3000',
      CODEMIE_MODEL: 'm'.repeat(40 * 1024),
    } as NodeJS.ProcessEnv;
    await beforeRun(env, {} as any);
    expect(env.OPENCODE_CONFIG).toBeTruthy();
    expect(inline(env).experimental.subagent_depth).toBe(2);
    if (env.OPENCODE_CONFIG) rmSync(env.OPENCODE_CONFIG, { force: true });
  });

  it('writes nothing to stdout when a depth notice fires', async () => {
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const env = { OPENCODE_CONFIG_CONTENT: '{"experimental":{"subagent_depth":1}}' } as NodeJS.ProcessEnv;
    await beforeRun(env, {} as any);
    expect(inline(env).experimental.subagent_depth).toBe(2);
    expect(out).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it('lists the hooks plugin once on a second beforeRun', async () => {
    const env = { CODEMIE_BASE_URL: 'http://localhost:3000', CODEMIE_MODEL: 'gpt-5-2-2025-12-11' } as NodeJS.ProcessEnv;
    await beforeRun(env, {} as any);
    await beforeRun(env, {} as any);
    const plugins = inline(env).plugin as string[];
    expect(plugins.filter((p) => p === 'file:///mock/hooks-plugin-dir')).toHaveLength(1);
  });
});

describe('opencode-acp notices stay off stderr', () => {
  it('uses the adapter metadata silentMode for notices', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'oc-acp-'));
    const prev = process.cwd();
    process.chdir(cwd);
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { logger } = await import('../../../../utils/logger.js');
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      const env = { OPENCODE_CONFIG_CONTENT: '{"experimental":{"subagent_depth":1}}' } as NodeJS.ProcessEnv;
      await OpenCodeAcpPluginMetadata.lifecycle!.beforeRun!.call({ metadata: OpenCodeAcpPluginMetadata }, env, {} as any);
      expect(err).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalled();
    } finally {
      process.chdir(prev);
      rmSync(cwd, { recursive: true, force: true });
      vi.restoreAllMocks();
    }
  });
});
