/**
 * Azure OpenAI configuration loading (model, azureApiVersion, azureApiMode).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promises as fs } from 'fs';
import * as path from 'path';
import { ConfigLoader } from '../config.js';
import * as paths from '../paths.js';
import { resetModelOriginRecords } from '../model-origin.js';

const TEST_DIR = path.join(process.cwd(), 'tmp-test-config-azure');
const GLOBAL_CONFIG_DIR = path.join(TEST_DIR, '.codemie');
const WORKING_DIR = path.join(TEST_DIR, 'project');
const LOCAL_CONFIG_PATH = path.join(WORKING_DIR, '.codemie', 'codemie-cli.config.json');

const ENV_KEYS = [
  'CODEMIE_PROVIDER', 'CODEMIE_MODEL', 'CODEMIE_BASE_URL', 'CODEMIE_API_KEY', 'CODEMIE_TIMEOUT',
  'CODEMIE_DEBUG', 'CODEMIE_PROFILE_CONFIG', 'CODEMIE_INTEGRATION_ID', 'CODEMIE_INTEGRATION_ALIAS',
  'CODEMIE_PROJECT', 'CODEMIE_URL', 'CODEMIE_AUTH_METHOD',
  'CODEMIE_AZURE_OPENAI_API_MODE', 'CODEMIE_AZURE_OPENAI_API_VERSION'
];

async function writeProfile(profile: Record<string, unknown>): Promise<void> {
  const body = {
    version: 2,
    activeProfile: 'az',
    profiles: {
      az: { name: 'az', provider: 'azure-openai', baseUrl: 'https://gateway.example.test', apiKey: 'test-key', ...profile }
    }
  };
  await fs.writeFile(LOCAL_CONFIG_PATH, JSON.stringify(body));
}

describe('ConfigLoader - Azure OpenAI settings', () => {
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(async () => {
    await fs.mkdir(GLOBAL_CONFIG_DIR, { recursive: true });
    await fs.mkdir(path.join(WORKING_DIR, '.codemie'), { recursive: true });
    vi.spyOn(paths, 'getCodemieHome').mockReturnValue(GLOBAL_CONFIG_DIR);
    vi.spyOn(paths, 'getCodemiePath').mockImplementation((subpath: string) => path.join(GLOBAL_CONFIG_DIR, subpath));
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    resetModelOriginRecords();
  });

  afterEach(async () => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    await fs.rm(TEST_DIR, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('uses standard model precedence (CLI > env > profile) for Azure deployment', async () => {
    await writeProfile({ model: 'profile-model' });
    expect((await ConfigLoader.loadWithSources(WORKING_DIR)).config.model).toBe('profile-model');

    process.env.CODEMIE_MODEL = 'env-model';
    expect((await ConfigLoader.loadWithSources(WORKING_DIR)).config.model).toBe('env-model');

    expect((await ConfigLoader.loadWithSources(WORKING_DIR, { model: 'cli-model' })).config.model).toBe('cli-model');
  });

  it('loads azureApiVersion from env', async () => {
    await writeProfile({ model: 'm' });
    process.env.CODEMIE_AZURE_OPENAI_API_VERSION = '2025-04-01-preview';

    const { config } = await ConfigLoader.loadWithSources(WORKING_DIR);

    expect(config.azureApiVersion).toBe('2025-04-01-preview');
  });

  describe('azureApiMode from env', () => {
    it.each(['auto', 'classic', 'v1'] as const)('accepts %s', async (mode) => {
      await writeProfile({ model: 'm' });
      process.env.CODEMIE_AZURE_OPENAI_API_MODE = mode;

      const { config } = await ConfigLoader.loadWithSources(WORKING_DIR);

      expect(config.azureApiMode).toBe(mode);
    });

    it('ignores an invalid value', async () => {
      await writeProfile({ model: 'm' });
      process.env.CODEMIE_AZURE_OPENAI_API_MODE = 'turbo';

      const { config } = await ConfigLoader.loadWithSources(WORKING_DIR);

      expect(config.azureApiMode).toBeUndefined();
    });
  });

  it('protects profile azureApiVersion and azureApiMode from env vars when --profile is explicit', async () => {
    await writeProfile({ model: 'm', azureApiVersion: '2025-04-01-preview', azureApiMode: 'classic' });
    process.env.CODEMIE_AZURE_OPENAI_API_VERSION = '2024-02-01';
    process.env.CODEMIE_AZURE_OPENAI_API_MODE = 'v1';

    const { config } = await ConfigLoader.loadWithSources(WORKING_DIR, { name: 'az' });

    expect(config.azureApiVersion).toBe('2025-04-01-preview');
    expect(config.azureApiMode).toBe('classic');
  });
});
