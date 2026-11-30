/**
 * `codemie profile status` and `codemie doctor` beside a partial version-2 project config.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { loadStatusConfig } from '../index.js';
import { AIConfigCheck } from '../../doctor/checks/AIConfigCheck.js';
import { ConfigLoader } from '@/utils/config.js';
// Namespace import so vi.spyOn can replace the module's exports.
import * as paths from '@/utils/paths.js';
import { logger } from '@/utils/logger.js';

const ENV_KEYS = [
  'CODEMIE_PROVIDER', 'CODEMIE_MODEL', 'CODEMIE_BASE_URL', 'CODEMIE_API_KEY', 'CODEMIE_TIMEOUT',
  'CODEMIE_DEBUG', 'CODEMIE_PROFILE_CONFIG', 'CODEMIE_INTEGRATION_ID', 'CODEMIE_PROJECT', 'CODEMIE_URL'
];

let testDir: string;
let globalDir: string;
let projectDir: string;

async function writeJson(file: string, value: unknown): Promise<void> {
  await fs.mkdir(dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(value, null, 2));
}

describe.each([
  ['workspace only', { version: 2, workspace: { codeMieProject: 'team-proj' } }],
  ['version only', { version: 2 }]
])('commands beside a %s local config', (_label, localConfig) => {
  beforeEach(async () => {
    testDir = await fs.mkdtemp(join(tmpdir(), 'codemie-partial-cmd-'));
    globalDir = join(testDir, '.codemie');
    projectDir = join(testDir, 'project');
    vi.spyOn(paths, 'getCodemieHome').mockReturnValue(globalDir);
    vi.spyOn(paths, 'getCodemiePath').mockImplementation((subpath?: string) => join(globalDir, subpath ?? ''));
    for (const key of ENV_KEYS) vi.stubEnv(key, undefined);
    await writeJson(join(globalDir, 'codemie-cli.config.json'), {
      version: 2,
      activeProfile: 'work',
      profiles: {
        work: { name: 'work', provider: 'litellm', baseUrl: 'http://localhost:4000', apiKey: 'work-key', model: 'work-model' },
        other: { name: 'other', provider: 'litellm', baseUrl: 'http://localhost:4000', apiKey: 'other-key', model: 'other-model' }
      }
    });
    await writeJson(join(projectDir, '.codemie', 'codemie-cli.config.json'), localConfig);
  });

  afterEach(async () => {
    await logger.close();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await fs.rm(testDir, { recursive: true, force: true });
  });

  it('profile status loads the config and finds the global active profile', async () => {
    const { configDir } = await loadStatusConfig(projectDir);

    const activeName = await ConfigLoader.getActiveProfileName(configDir);
    const profiles = await ConfigLoader.listProfiles(configDir);
    expect(activeName).toBe('work');
    expect(profiles.map((profile) => profile.name)).toContain(activeName);
  });

  it('doctor reports the global active profile', async () => {
    vi.spyOn(process, 'cwd').mockReturnValue(projectDir);

    const result = await new AIConfigCheck().run();

    expect(result.details).toContainEqual({ status: 'info', message: 'Active Profile: work' });
  });
});
