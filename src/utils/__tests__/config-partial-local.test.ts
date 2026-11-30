/**
 * ConfigLoader with a partial version-2 project config (e.g. workspace only, no profiles).
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ConfigLoader } from '../config.js';
import * as paths from '../paths.js';
import { logger } from '../logger.js';

const ENV_KEYS = [
  'CODEMIE_PROVIDER', 'CODEMIE_MODEL', 'CODEMIE_BASE_URL', 'CODEMIE_API_KEY', 'CODEMIE_TIMEOUT',
  'CODEMIE_DEBUG', 'CODEMIE_PROFILE_CONFIG', 'CODEMIE_INTEGRATION_ID', 'CODEMIE_PROJECT', 'CODEMIE_URL'
];

const WORKSPACE = { codeMieProject: 'team-proj' };

const PARTIAL_FIXTURES: [string, Record<string, unknown>][] = [
  ['version only', { version: 2 }],
  ['workspace only', { version: 2, workspace: WORKSPACE }],
  ['activeProfile naming a global profile', { version: 2, activeProfile: 'other' }],
  ['empty profiles', { version: 2, profiles: {} }],
  ['left behind by profile delete', { version: 2, activeProfile: '', profiles: {}, workspace: WORKSPACE }],
  ['profiles without activeProfile', { version: 2, profiles: { x: { name: 'x', provider: 'litellm' } } }]
];

const UNRECOGNISED_FIXTURES: [string, Record<string, unknown>][] = [
  ['workspace without version', { workspace: WORKSPACE }],
  ['legacy single-provider', { provider: 'x', baseUrl: 'y' }]
];

let testDir: string;
let globalDir: string;
let projectDir: string;
let localConfigPath: string;

async function writeJson(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(value, null, 2));
}

describe('ConfigLoader with a partial local config', () => {
  beforeEach(async () => {
    testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'codemie-partial-local-'));
    globalDir = path.join(testDir, '.codemie');
    projectDir = path.join(testDir, 'project');
    localConfigPath = path.join(projectDir, '.codemie', 'codemie-cli.config.json');
    await fs.mkdir(projectDir, { recursive: true });
    vi.spyOn(paths, 'getCodemieHome').mockReturnValue(globalDir);
    vi.spyOn(paths, 'getCodemiePath').mockImplementation((subpath: string) => path.join(globalDir, subpath));
    for (const key of ENV_KEYS) vi.stubEnv(key, undefined);
    await writeJson(path.join(globalDir, 'codemie-cli.config.json'), {
      version: 2,
      activeProfile: 'work',
      profiles: {
        work: { name: 'work', provider: 'litellm', baseUrl: 'http://localhost:4000', apiKey: 'work-key', model: 'work-model' },
        other: { name: 'other', provider: 'litellm', baseUrl: 'http://localhost:4000', apiKey: 'other-key', model: 'other-model' }
      }
    });
  });

  afterEach(async () => {
    await logger.close();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await fs.rm(testDir, { recursive: true, force: true });
  });

  describe.each(PARTIAL_FIXTURES)('%s', (_label, fixture) => {
    beforeEach(async () => {
      await writeJson(localConfigPath, fixture);
    });

    it('loads the global active profile', async () => {
      const config = await ConfigLoader.load(projectDir);
      expect(config.model).toBe('work-model');
    });

    it('resolves the workspace and the profile identity', async () => {
      await expect(ConfigLoader.resolveWorkspace(projectDir)).resolves.toBeDefined();
      await expect(ConfigLoader.resolveProfileIdentity(projectDir)).resolves.toBeDefined();
    });
  });

  it('applies the local workspace of a workspace-only file to the global profile', async () => {
    await writeJson(localConfigPath, { version: 2, workspace: WORKSPACE });

    expect(await ConfigLoader.resolveWorkspace(projectDir)).toEqual(WORKSPACE);
    const identity = await ConfigLoader.resolveProfileIdentity(projectDir);
    expect(identity.isLocalProfile).toBe(false);
    expect(identity.profileName).toBe('work');
  });

  it('reads a version-only file as having no profiles and no active profile', async () => {
    await writeJson(localConfigPath, { version: 2 });

    const config = await ConfigLoader.loadLocalMultiProviderConfig(projectDir);
    expect(config.activeProfile).toBe('');
    expect(config.profiles).toEqual({});
  });

  it('reads a missing file as an empty default config', async () => {
    const config = await ConfigLoader.loadLocalMultiProviderConfig(projectDir);
    expect(config).toEqual({ version: 2, activeProfile: 'default', profiles: {} });
  });

  it('reads an empty object as an empty default config', async () => {
    await writeJson(localConfigPath, {});

    const config = await ConfigLoader.loadLocalMultiProviderConfig(projectDir);
    expect(config).toEqual({ version: 2, activeProfile: 'default', profiles: {} });
  });

  it.each(UNRECOGNISED_FIXTURES)('still rejects a %s file', async (_label, fixture) => {
    await writeJson(localConfigPath, fixture);

    await expect(ConfigLoader.loadLocalMultiProviderConfig(projectDir)).rejects.toThrow(
      `Unrecognized config format at ${localConfigPath}. Expected multi-provider (version 2) format.`
    );
  });
});
