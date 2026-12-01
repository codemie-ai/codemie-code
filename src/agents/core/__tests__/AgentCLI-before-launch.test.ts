/**
 * The step `AgentCLI` runs before a launch: awaited first, before the installed check and the config; a step that
 * ends the process stops the launch; no step — the launch as before; `--version` and `health` never run it.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentCLI } from '../AgentCLI.js';
import type { AgentAdapter } from '../types.js';
import { ConfigLoader } from '../../../utils/config.js';
import { ProviderRegistry } from '../../../providers/core/registry.js';
import { logger } from '../../../utils/logger.js';

class Exit extends Error {}

let events: string[];
let run: ReturnType<typeof vi.fn>;

function adapter(): AgentAdapter {
  return {
    name: 'claude',
    displayName: 'Claude Code',
    description: 'Test adapter for the step before a launch',
    metadata: {
      name: 'claude',
      displayName: 'Claude Code',
      description: 'Test adapter for the step before a launch',
      npmPackage: null,
      cliCommand: 'claude',
      envMapping: {},
      supportedProviders: [],
    },
    install: async () => {},
    uninstall: async () => {},
    isInstalled: async () => {
      events.push('isInstalled');
      return true;
    },
    run,
    getVersion: async () => '1.0.0',
    getMetricsConfig: () => undefined,
  } as unknown as AgentAdapter;
}

beforeEach(() => {
  events = [];
  run = vi.fn(async () => {
    events.push('run');
  });
  vi.spyOn(logger, 'debug').mockImplementation(() => undefined);
  vi.spyOn(logger, 'info').mockImplementation(() => undefined);
  vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
  vi.spyOn(logger, 'error').mockImplementation(() => undefined);
  vi.spyOn(logger, 'success').mockImplementation(() => undefined);
  vi.spyOn(logger, 'setAgentName').mockImplementation(() => undefined);
  vi.spyOn(logger, 'setProfileName').mockImplementation(() => undefined);
  vi.spyOn(ConfigLoader, 'load').mockImplementation(async () => {
    events.push('ConfigLoader.load');
    return {
      name: 'default',
      provider: 'litellm',
      model: 'test-model',
      baseUrl: 'https://example.invalid',
      apiKey: 'test-key',
      timeout: 0,
      debug: false,
      allowedDirs: [],
      ignorePatterns: ['node_modules'],
    } as Awaited<ReturnType<typeof ConfigLoader.load>>;
  });
  vi.spyOn(ConfigLoader, 'exportProviderEnvVars').mockReturnValue({ CODEMIE_API_KEY: 'test-key' });
  vi.spyOn(ConfigLoader, 'hasGlobalConfig').mockResolvedValue(true);
  vi.spyOn(ConfigLoader, 'hasLocalConfig').mockResolvedValue(true);
  vi.spyOn(ProviderRegistry, 'getProvider').mockReturnValue({ requiresAuth: true } as never);
  vi.spyOn(ProviderRegistry, 'getSetupSteps').mockReturnValue(null as never);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    throw new Exit(`exit ${code}`);
  }) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('AgentCLI before a launch', () => {
  it('awaits the step before the installed check and the config', async () => {
    const beforeLaunch = async () => {
      await Promise.resolve();
      events.push('beforeLaunch');
    };

    await new AgentCLI(adapter(), beforeLaunch).run(['node', 'codemie-claude', 'hello']);

    expect(events[0]).toBe('beforeLaunch');
    expect(events.indexOf('beforeLaunch')).toBeLessThan(events.indexOf('isInstalled'));
    expect(events.indexOf('beforeLaunch')).toBeLessThan(events.indexOf('ConfigLoader.load'));
    expect(events).toContain('run');
  });

  it('a step that ends the process → the agent does not run', async () => {
    const beforeLaunch = async () => {
      events.push('beforeLaunch');
      process.exit(1);
    };

    await expect(new AgentCLI(adapter(), beforeLaunch).run(['node', 'codemie-claude', 'hello'])).rejects.toThrow(Exit);

    expect(events).toEqual(['beforeLaunch']);
    expect(run).not.toHaveBeenCalled();
  });

  it('no step → the launch runs as before', async () => {
    await new AgentCLI(adapter()).run(['node', 'codemie-claude', 'hello']);

    expect(events).toContain('isInstalled');
    expect(events).toContain('run');
  });

  it.each([
    ['a sole --version', ['node', 'codemie-claude', '--version']],
    ['health', ['node', 'codemie-claude', 'health']],
  ])('%s does not run the step', async (_name, argv) => {
    const beforeLaunch = vi.fn(async () => undefined);

    await new AgentCLI(adapter(), beforeLaunch).run(argv);

    expect(beforeLaunch).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });
});
