/**
 * ConfigLoader with a partial version-2 project config (e.g. workspace only, no profiles).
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
import { StorageScope, type CodemieSkill } from '../../env/types.js';
import { SkillsAssistantsTopLevelMigration } from '../../migrations/004-skills-assistants-top-level.migration.js';
import { DecoupleProviderWorkspaceConfigMigration } from '../../migrations/007-decouple-provider-workspace-config.migration.js';

const ENV_KEYS = [
  'CODEMIE_PROVIDER', 'CODEMIE_MODEL', 'CODEMIE_BASE_URL', 'CODEMIE_API_KEY', 'CODEMIE_TIMEOUT',
  'CODEMIE_DEBUG', 'CODEMIE_PROFILE_CONFIG', 'CODEMIE_INTEGRATION_ID', 'CODEMIE_PROJECT', 'CODEMIE_URL'
];

const WORKSPACE = { codeMieProject: 'team-proj' };

const PARTIAL_FIXTURES: [string, Record<string, unknown>][] = [
  ['version only', { version: 2 }],
  ['workspace only', { version: 2, workspace: WORKSPACE }],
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
  await fs.mkdir(dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(value, null, 2));
}

async function readJson(file: string): Promise<Record<string, unknown>> {
  return JSON.parse(await fs.readFile(file, 'utf-8')) as Record<string, unknown>;
}

const SKILL: CodemieSkill = {
  id: 'skill-1',
  name: 'Skill',
  slug: 'skill',
  description: 'A skill',
  registeredAt: '2026-01-01T00:00:00.000Z'
};

describe('ConfigLoader with a partial local config', () => {
  beforeEach(async () => {
    testDir = await fs.mkdtemp(join(tmpdir(), 'codemie-partial-local-'));
    globalDir = join(testDir, '.codemie');
    projectDir = join(testDir, 'project');
    localConfigPath = join(projectDir, '.codemie', 'codemie-cli.config.json');
    await fs.mkdir(projectDir, { recursive: true });
    vi.spyOn(paths, 'getCodemieHome').mockReturnValue(globalDir);
    vi.spyOn(paths, 'getCodemiePath').mockImplementation((subpath: string) => join(globalDir, subpath));
    for (const key of ENV_KEYS) vi.stubEnv(key, undefined);
    await writeJson(join(globalDir, 'codemie-cli.config.json'), {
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

  describe.each([
    ['without a profiles key', { version: 2, activeProfile: 'other', workspace: WORKSPACE }],
    ['with empty profiles', { version: 2, activeProfile: 'other', profiles: {}, workspace: WORKSPACE }]
  ])('an activeProfile naming a global profile %s', (_label, fixture) => {
    beforeEach(async () => {
      await writeJson(localConfigPath, fixture);
    });

    it('loads the named global profile', async () => {
      const config = await ConfigLoader.load(projectDir);
      expect(config.model).toBe('other-model');
    });

    it('reports the named profile as active', async () => {
      expect(await ConfigLoader.getActiveProfileName(projectDir)).toBe('other');
      const profiles = await ConfigLoader.listProfiles(projectDir);
      expect(profiles.find((profile) => profile.active)?.name).toBe('other');
    });

    it('reads it as an active profile with no local profiles', async () => {
      const config = await ConfigLoader.loadLocalMultiProviderConfig(projectDir);
      expect(config.activeProfile).toBe('other');
      expect(config.profiles).toEqual({});
    });

    it('saves it back unchanged', async () => {
      const loaded = await ConfigLoader.loadLocalMultiProviderConfig(projectDir);
      await ConfigLoader.saveLocalMultiProviderConfig(projectDir, loaded);

      expect(await readJson(localConfigPath)).toEqual(fixture);
    });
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

  describe('getLocalProfileInUse', () => {
    const localProfile = { name: 'team', provider: 'litellm', baseUrl: 'http://localhost:4000', apiKey: 'k', model: 'team-model' };

    it('returns the name of a local activeProfile that the local file defines', async () => {
      await writeJson(localConfigPath, { version: 2, activeProfile: 'team', profiles: { team: localProfile } });
      expect(await ConfigLoader.getLocalProfileInUse(projectDir)).toBe('team');
    });

    it('returns undefined when the local file has profiles but no activeProfile, because the loader applies no profile from it', async () => {
      await writeJson(localConfigPath, { version: 2, activeProfile: '', profiles: { team: localProfile } });
      expect(await ConfigLoader.getLocalProfileInUse(projectDir)).toBeUndefined();
    });

    it('returns undefined when activeProfile names a global-only profile and one other local profile exists', async () => {
      await writeJson(localConfigPath, { version: 2, activeProfile: 'work', profiles: { team: localProfile } });
      expect(await ConfigLoader.getLocalProfileInUse(projectDir)).toBeUndefined();
    });

    it('returns undefined when there is no local file', async () => {
      expect(await ConfigLoader.getLocalProfileInUse(projectDir)).toBeUndefined();
    });

    it('returns undefined for an explicit global-only profile name', async () => {
      await writeJson(localConfigPath, { version: 2, activeProfile: 'team', profiles: { team: localProfile } });
      expect(await ConfigLoader.getLocalProfileInUse(projectDir, 'other')).toBeUndefined();
    });

    it('agrees with isLocalProfile', async () => {
      await writeJson(localConfigPath, { version: 2, activeProfile: 'team', profiles: { team: localProfile } });
      expect(await ConfigLoader.isLocalProfile(projectDir)).toBe(true);
      expect(await ConfigLoader.isLocalProfile(projectDir, 'other')).toBe(false);
    });
  });

  describe('saving', () => {
    it('round-trips a partial file without adding profiles or activeProfile', async () => {
      const original = { version: 2, workspace: WORKSPACE, extra: 1 };
      await writeJson(localConfigPath, original);

      const loaded = await ConfigLoader.loadLocalMultiProviderConfig(projectDir);
      await ConfigLoader.saveLocalMultiProviderConfig(projectDir, loaded);

      expect(await readJson(localConfigPath)).toEqual(original);
    });

    it('keeps an empty profiles object on disk and adds no activeProfile', async () => {
      await writeJson(localConfigPath, { version: 2, profiles: {} });

      const loaded = await ConfigLoader.loadLocalMultiProviderConfig(projectDir);
      await ConfigLoader.saveLocalMultiProviderConfig(projectDir, loaded);

      expect(await readJson(localConfigPath)).toEqual({ version: 2, profiles: {} });
    });

    it('writes a profile that a save adds to a partial file', async () => {
      await writeJson(localConfigPath, { version: 2, workspace: WORKSPACE });

      const loaded = await ConfigLoader.loadLocalMultiProviderConfig(projectDir);
      loaded.profiles.p = { name: 'p', provider: 'litellm' };
      await ConfigLoader.saveLocalMultiProviderConfig(projectDir, loaded);

      const saved = await readJson(localConfigPath);
      expect(saved.profiles).toEqual({ p: { name: 'p', provider: 'litellm' } });
      expect(saved.workspace).toEqual(WORKSPACE);
      expect('activeProfile' in saved).toBe(false);
    });

    it('round-trips a complete file unchanged', async () => {
      const original = { version: 2, activeProfile: 'p', profiles: { p: { name: 'p', provider: 'litellm' } }, workspace: WORKSPACE };
      await writeJson(localConfigPath, original);

      const loaded = await ConfigLoader.loadLocalMultiProviderConfig(projectDir);
      await ConfigLoader.saveLocalMultiProviderConfig(projectDir, loaded);

      expect(await readJson(localConfigPath)).toEqual(original);
    });

    describe.each([
      ['workspace only', { version: 2, workspace: WORKSPACE }],
      ['version only', { version: 2 }]
    ])('startup migrations on a %s file', (_label, fixture) => {
      beforeEach(async () => {
        vi.spyOn(process, 'cwd').mockReturnValue(projectDir);
        await writeJson(localConfigPath, fixture);
      });

      it.each([
        ['004', () => new SkillsAssistantsTopLevelMigration()],
        ['007', () => new DecoupleProviderWorkspaceConfigMigration()]
      ])('migration %s adds neither profiles nor activeProfile', async (_id, create) => {
        await expect(create().up()).resolves.toMatchObject({ success: true });

        const saved = await readJson(localConfigPath);
        expect(saved).toMatchObject(fixture);
        expect('profiles' in saved).toBe(false);
        expect('activeProfile' in saved).toBe(false);
      });
    });

    it('adds only codemieSkills when a project-scope skill is saved into a workspace-only file', async () => {
      const original = { version: 2, workspace: WORKSPACE };
      await writeJson(localConfigPath, original);

      await ConfigLoader.saveSkillsToProjectConfig(projectDir, StorageScope.LOCAL, [SKILL]);

      expect(await readJson(localConfigPath)).toEqual({ ...original, codemieSkills: [SKILL] });
    });

    it('still writes the default profile scaffold when a skill is saved into a missing file', async () => {
      await ConfigLoader.saveSkillsToProjectConfig(projectDir, StorageScope.LOCAL, [SKILL]);

      expect(await readJson(localConfigPath)).toEqual({
        version: 2, activeProfile: 'default', profiles: {}, codemieSkills: [SKILL]
      });
    });

    it('still writes the default profile scaffold when a skill is saved into an empty object', async () => {
      await writeJson(localConfigPath, {});

      await ConfigLoader.saveSkillsToProjectConfig(projectDir, StorageScope.LOCAL, [SKILL]);

      expect(await readJson(localConfigPath)).toEqual({
        version: 2, activeProfile: 'default', profiles: {}, codemieSkills: [SKILL]
      });
    });
  });
});
