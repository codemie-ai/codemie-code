/**
 * The launcher sets CODEMIE_MSGRAPH_HEADLESS for runs nobody can answer (AC30): an explicit --task,
 * an explicit --silent, or CODEMIE_NO_PROMPTS=1; never for the auto-silent of a non-TTY or ACP launch,
 * and never over a value the user already set.
 * @group unit
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MSGRAPH_HEADLESS_ENV, isMsgraphHeadlessLaunch } from '@/utils/interactive.js';
import { AgentCLI } from '@/agents/core/AgentCLI.js';
import type { AgentAdapter } from '@/agents/core/types.js';
import { ConfigLoader } from '@/utils/config.js';
import { ProviderRegistry } from '@/providers/core/registry.js';
import { CodexPluginMetadata } from '@/agents/plugins/codex/codex.plugin.js';
import { CodexAcpPluginMetadata } from '@/agents/plugins/codex/codex-acp.plugin.js';
import { OpenCodePluginMetadata } from '@/agents/plugins/opencode/opencode.plugin.js';
import { OpenCodeAcpPluginMetadata } from '@/agents/plugins/opencode/opencode-acp.plugin.js';
import { CodeMieCodePluginMetadata } from '@/agents/plugins/codemie-code.plugin.js';

describe('isMsgraphHeadlessLaunch', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('names the variable the msgraph command reads', () => {
    expect(MSGRAPH_HEADLESS_ENV).toBe('CODEMIE_MSGRAPH_HEADLESS');
  });

  it('is true for --task', () => {
    expect(isMsgraphHeadlessLaunch({ task: 'do it' })).toBe(true);
  });

  it('is true for the explicit --silent flag', () => {
    expect(isMsgraphHeadlessLaunch({ silent: true })).toBe(true);
  });

  it('is true for CODEMIE_NO_PROMPTS=1', () => {
    vi.stubEnv('CODEMIE_NO_PROMPTS', '1');
    expect(isMsgraphHeadlessLaunch({})).toBe(true);
  });

  it("is true for the agent's print mode passed through (-p, --print), not for a prompt that mentions it", () => {
    expect(isMsgraphHeadlessLaunch({}, ['--model', 'x', '-p', 'review code'])).toBe(true);
    expect(isMsgraphHeadlessLaunch({}, ['--print'])).toBe(true);
    expect(isMsgraphHeadlessLaunch({}, ['--print=json'])).toBe(true);
    expect(isMsgraphHeadlessLaunch({}, ['review -p code'])).toBe(false);
  });

  it("is true for the agent's own batch subcommand, wherever it stands, and only for that agent's", () => {
    expect(isMsgraphHeadlessLaunch({}, ['exec', 'fix the build'], ['exec', 'e'])).toBe(true);
    expect(isMsgraphHeadlessLaunch({}, ['--model', 'm', 'run', 'summarise'], ['run'])).toBe(true);
    expect(isMsgraphHeadlessLaunch({}, ['exec', 'fix the build'])).toBe(false);
    expect(isMsgraphHeadlessLaunch({}, ['run the tests'], ['run'])).toBe(false);
  });

  it('is false for a plain launch, and for CODEMIE_NO_PROMPTS other than 1', () => {
    vi.stubEnv('CODEMIE_NO_PROMPTS', '0');
    expect(isMsgraphHeadlessLaunch({})).toBe(false);
    expect(isMsgraphHeadlessLaunch({ silent: false })).toBe(false);
  });
});

type HandleRun = (args: string[], options: Record<string, unknown>) => Promise<void>;

function adapter(run: AgentAdapter['run'], batchSubcommands?: readonly string[]): AgentAdapter {
  return {
    name: 'test-agent',
    displayName: 'test-agent',
    description: 'headless launch test adapter',
    metadata: {
      name: 'test-agent',
      displayName: 'test-agent',
      description: 'headless launch test adapter',
      npmPackage: null,
      cliCommand: 'test-agent',
      envMapping: {},
      supportedProviders: [],
      batchSubcommands,
    },
    install: async () => {},
    uninstall: async () => {},
    isInstalled: async () => true,
    run,
    getVersion: async () => null,
    getMetricsConfig: () => undefined,
    warnOnceIfUntested: async () => {},
  };
}

describe('AgentCLI.handleRun - msgraph headless variable', () => {
  let run: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    run = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(ConfigLoader, 'load').mockImplementation(
      async () =>
        ({
          name: 'default',
          provider: 'litellm',
          model: 'gpt-5',
          baseUrl: 'https://example.invalid',
          apiKey: 'test-key',
          timeout: 0,
          debug: false,
          allowedDirs: [],
          ignorePatterns: ['node_modules'],
        }) as Awaited<ReturnType<typeof ConfigLoader.load>>
    );
    vi.spyOn(ConfigLoader, 'exportProviderEnvVars').mockImplementation(() => ({ CODEMIE_API_KEY: 'test-key' }));
    vi.spyOn(ProviderRegistry, 'getProvider').mockReturnValue({ requiresAuth: true } as never);
    vi.spyOn(ProviderRegistry, 'getSetupSteps').mockReturnValue({
      validateAuth: vi.fn(async () => ({ valid: true })),
    } as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  async function launch(options: Record<string, unknown>, args: string[] = [], batchSubcommands?: readonly string[]): Promise<Record<string, string>> {
    const cli = new AgentCLI(adapter(run, batchSubcommands)) as unknown as {
      handleRun: HandleRun;
      validateCompatibility: (config: unknown) => boolean;
    };
    vi.spyOn(cli, 'validateCompatibility').mockReturnValue(true);
    await cli.handleRun(args, options);
    return run.mock.calls.at(-1)?.[1] as Record<string, string>;
  }

  it('sets the variable to 1 for --task', async () => {
    expect((await launch({ task: 'x' }))[MSGRAPH_HEADLESS_ENV]).toBe('1');
  });

  it('sets it for the explicit --silent flag', async () => {
    expect((await launch({ silent: true }))[MSGRAPH_HEADLESS_ENV]).toBe('1');
  });

  it('sets it for CODEMIE_NO_PROMPTS=1', async () => {
    vi.stubEnv('CODEMIE_NO_PROMPTS', '1');
    expect((await launch({}))[MSGRAPH_HEADLESS_ENV]).toBe('1');
  });

  it("sets it for the agent's batch subcommand, as codemie-codex exec", async () => {
    expect((await launch({}, ['exec', 'fix the build'], ['exec', 'e']))[MSGRAPH_HEADLESS_ENV]).toBe('1');
    expect(await launch({}, ['fix the build'], ['exec', 'e'])).not.toHaveProperty(MSGRAPH_HEADLESS_ENV);
  });

  it('declares the batch subcommands of Codex and OpenCode, and none for their editor (ACP) variants', () => {
    expect(CodexPluginMetadata.batchSubcommands).toEqual(['exec', 'e']);
    expect(OpenCodePluginMetadata.batchSubcommands).toEqual(['run']);
    expect(CodeMieCodePluginMetadata.batchSubcommands).toEqual(['run']);
    expect(CodexAcpPluginMetadata.batchSubcommands).toBeUndefined();
    expect(OpenCodeAcpPluginMetadata.batchSubcommands).toBeUndefined();
  });

  it('does not set it for a launch that is only auto-silent (no TTY, ACP)', async () => {
    const env = await launch({});
    expect(env).not.toHaveProperty(MSGRAPH_HEADLESS_ENV);
  });

  it('keeps a value the user already set, 0 included', async () => {
    vi.stubEnv(MSGRAPH_HEADLESS_ENV, '0');
    const env = await launch({ task: 'x' });
    expect(env).not.toHaveProperty(MSGRAPH_HEADLESS_ENV);
  });

  it('replaces an empty value', async () => {
    vi.stubEnv(MSGRAPH_HEADLESS_ENV, '');
    expect((await launch({ task: 'x' }))[MSGRAPH_HEADLESS_ENV]).toBe('1');
  });
});
