/**
 * `--jwt-token` must win over a profile's custom JWT token variable for every consumer of the
 * launch configuration (CODEMIE_PROFILE_CONFIG), without changing the stored profile.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { AgentCLI } from '../AgentCLI.js';
import type { AgentAdapter } from '../types.js';
import type { CodeMieConfigOptions } from '../../../env/types.js';
import { ConfigLoader } from '../../../utils/config.js';
import { ProviderRegistry } from '../../../providers/core/registry.js';
import { resolveJwtToken } from '../../../providers/plugins/jwt/jwt.utils.js';

const PROFILE_JWT_CONFIG = { tokenEnvVar: 'MY_CUSTOM_TOKEN', expiresAt: '2030-01-01T00:00:00.000Z' };

async function launch(options: Record<string, unknown>): Promise<CodeMieConfigOptions> {
  const run = vi.fn().mockResolvedValue(undefined);
  const adapter: AgentAdapter = {
    name: 'claude',
    displayName: 'Claude Code',
    description: 'Test adapter for the launch configuration',
    metadata: {
      name: 'claude',
      displayName: 'Claude Code',
      description: 'Test adapter for the launch configuration',
      npmPackage: null,
      cliCommand: 'claude',
      envMapping: {},
      supportedProviders: [],
    },
    install: async () => {},
    uninstall: async () => {},
    isInstalled: async () => true,
    run,
    getVersion: async () => null,
    getMetricsConfig: () => undefined,
  };
  const cli = new AgentCLI(adapter) as unknown as {
    handleRun: (args: string[], options: Record<string, unknown>) => Promise<void>;
  };

  await cli.handleRun([], { task: 'do something', ...options });

  const [, env] = run.mock.calls[0] as [string[], Record<string, string>];
  return JSON.parse(env.CODEMIE_PROFILE_CONFIG) as CodeMieConfigOptions;
}

describe('AgentCLI.handleRun — --jwt-token and a custom token variable', () => {
  const envBefore = { ...process.env };

  beforeEach(() => {
    vi.stubEnv('MY_CUSTOM_TOKEN', 'custom-token');
    vi.spyOn(ConfigLoader, 'load').mockResolvedValue({
      name: 'work',
      provider: 'ai-run-sso',
      model: 'claude-sonnet-5',
      baseUrl: 'https://example.invalid',
      apiKey: 'key',
      codeMieProject: 'proj',
      jwtConfig: { ...PROFILE_JWT_CONFIG },
    } as Awaited<ReturnType<typeof ConfigLoader.load>>);
    vi.spyOn(ConfigLoader, 'hasGlobalConfig').mockResolvedValue(true);
    vi.spyOn(ConfigLoader, 'saveProfile').mockResolvedValue(undefined);
    vi.spyOn(ProviderRegistry, 'getProvider').mockReturnValue({ requiresAuth: false } as never);
    vi.spyOn(ProviderRegistry, 'getSetupSteps').mockReturnValue(null as never);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    for (const key of Object.keys(process.env)) {
      if (!(key in envBefore)) {
        delete process.env[key];
      }
    }
    Object.assign(process.env, envBefore);
  });

  it('resolves the flag token from the launch configuration, in memory only', async () => {
    const launchConfig = await launch({ jwtToken: 'flag-token' });

    expect(resolveJwtToken(launchConfig)).toBe('flag-token');
    expect(launchConfig.jwtConfig).toEqual({ ...PROFILE_JWT_CONFIG, tokenEnvVar: 'CODEMIE_JWT_TOKEN' });
    expect(ConfigLoader.saveProfile).not.toHaveBeenCalled();
  });

  it('keeps the profile jwtConfig without the flag', async () => {
    const launchConfig = await launch({});

    expect(launchConfig.jwtConfig).toEqual(PROFILE_JWT_CONFIG);
  });
});
