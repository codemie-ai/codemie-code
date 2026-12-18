import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../providers/core/registry.js', () => ({
  ProviderRegistry: {
    registerProvider: vi.fn((template: unknown) => template),
    registerSetupSteps: vi.fn(),
    registerHealthCheck: vi.fn(),
    registerModelProxy: vi.fn(),
    getProvider: vi.fn(),
    getProviderNames: vi.fn(() => []),
  },
}));

vi.mock('../../../../utils/processes.js', async () => {
  const actual = await vi.importActual<typeof import('../../../../utils/processes.js')>(
    '../../../../utils/processes.js'
  );

  return {
    ...actual,
    commandExists: vi.fn(),
    exec: vi.fn(),
    installGlobal: vi.fn(),
  };
});

vi.mock('../../../../utils/logger.js', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    success: vi.fn(),
  },
}));

const configValues = (args: string[]): string[] =>
  args.flatMap((arg, i) => (arg === '--config' ? [args[i + 1]] : []));

describe('CodexPlugin enrichArgs config flags', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('scopes retry limits to the codemie provider and passes no keys codex >= 0.175 rejects', async () => {
    const { CodexPluginMetadata } = await import('../codex.plugin.js');

    const args = CodexPluginMetadata.lifecycle!.enrichArgs!([], {
      model: 'gpt-5.4-2026-03-05',
      apiKey: 'sk-test',
      baseUrl: 'https://proxy.example.com',
      provider: 'ai-run-sso',
    } as never);

    const values = configValues(args);
    expect(values).toContain('model_providers.codemie.stream_max_retries=40');
    expect(values).toContain('model_providers.codemie.request_max_retries=40');
    expect(values).toContain('model_verbosity="medium"');

    const topLevelKeys = values.map(value => value.split('=')[0]);
    expect(topLevelKeys).not.toContain('stream_max_retries');
    expect(topLevelKeys).not.toContain('request_max_retries');
    expect(topLevelKeys).not.toContain('max_output_tokens');
  });
});
