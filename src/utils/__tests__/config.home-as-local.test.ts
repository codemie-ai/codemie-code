/**
 * ConfigLoader run from the folder whose .codemie directory is the CodeMie home
 * (the user home folder): the global config must not be treated as a project-local config.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { ConfigLoader } from '../config.js';
// Namespace import so vi.spyOn can replace the module's exports.
import * as paths from '../paths.js';
import { logger } from '../logger.js';

const ENV_KEYS = [
  'CODEMIE_PROVIDER', 'CODEMIE_MODEL', 'CODEMIE_BASE_URL', 'CODEMIE_API_KEY', 'CODEMIE_TIMEOUT',
  'CODEMIE_DEBUG', 'CODEMIE_PROFILE_CONFIG', 'CODEMIE_INTEGRATION_ID', 'CODEMIE_PROJECT', 'CODEMIE_URL'
];

let testDir: string;
let homeDir: string;
let codemieHome: string;
let globalConfigPath: string;

async function writeJson(file: string, value: unknown): Promise<void> {
  await fs.mkdir(dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(value, null, 2));
}

describe('ConfigLoader run from the home folder', () => {
  beforeEach(async () => {
    testDir = await fs.mkdtemp(join(tmpdir(), 'codemie-home-as-local-'));
    homeDir = join(testDir, 'home');
    codemieHome = join(homeDir, '.codemie');
    globalConfigPath = join(codemieHome, 'codemie-cli.config.json');
    for (const key of ENV_KEYS) vi.stubEnv(key, undefined);
    vi.stubEnv('CODEMIE_HOME', codemieHome);
    vi.spyOn(paths, 'getCodemieHome').mockReturnValue(codemieHome);
    vi.spyOn(paths, 'getCodemiePath').mockImplementation((...subpaths: string[]) => join(codemieHome, ...subpaths));
    await writeJson(globalConfigPath, {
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

  // @case profile_home_as_local_TC_001
  it.fails('lists every profile of the global config with source global (known bug: profile-status-local-from-home)', async () => {
    await expect(fs.access(globalConfigPath)).resolves.toBeUndefined(); // repro:precondition

    const profiles = await ConfigLoader.listProfiles(homeDir);

    expect(profiles.map(p => ({ name: p.name, source: p.source }))).toEqual([ // repro:symptom
      { name: 'work', source: 'global' },
      { name: 'other', source: 'global' }
    ]);
  });

  // @case profile_home_as_local_TC_002
  it.fails('reports no local config for the home folder (known bug: profile-status-local-from-home)', async () => {
    expect(paths.getCodemieHome()).toBe(join(homeDir, '.codemie'));
    await expect(fs.access(globalConfigPath)).resolves.toBeUndefined(); // repro:precondition

    const hasLocal = await ConfigLoader.hasLocalConfig(homeDir);

    expect(hasLocal).toBe(false); // repro:symptom
  });
});
