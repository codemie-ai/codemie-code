/**
 * EPMCDME-17748 review: "Update an existing profile" in setup saves to the project config when it holds profiles, and
 * the update keeps everything else in that file. A project file that holds only the analytics setting (which setup
 * itself writes and asks to commit) is not a profile store, so a global profile is never written into it.
 * Real config files in a temp home and project; setup's own location rule and the save it then runs.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigLoader } from '@/utils/config.js';
import { updateStorageLocation } from '../setup.js';

describe('setup: update location of an existing profile', () => {
  let home = '';
  let project = '';
  let globalFile = '';
  let projectFile = '';
  const priorHome = process.env.CODEMIE_HOME;

  beforeEach(async () => {
    home = await realpath(await mkdtemp(join(tmpdir(), 'codemie-setup-home-')));
    project = await realpath(await mkdtemp(join(tmpdir(), 'codemie-setup-project-')));
    process.env.CODEMIE_HOME = home;
    await mkdir(join(project, '.codemie'));
    globalFile = join(home, 'codemie-cli.config.json');
    projectFile = join(project, '.codemie', 'codemie-cli.config.json');
    await writeFile(globalFile, JSON.stringify({ version: 2, activeProfile: 'g', profiles: { g: { name: 'g', provider: 'openai', model: 'm1' } } }));
  });
  afterEach(async () => {
    if (priorHome === undefined) delete process.env.CODEMIE_HOME;
    else process.env.CODEMIE_HOME = priorHome;
    await rm(home, { recursive: true, force: true });
    await rm(project, { recursive: true, force: true });
  });

  it('updates a global profile in the global config and leaves a settings-only project file unchanged', async () => {
    const settingOnly = JSON.stringify({ analytics: { promptReduction: true } });
    await writeFile(projectFile, settingOnly);

    expect(await updateStorageLocation(project, 'g')).toBe('global');
    await ConfigLoader.saveProfile('g', { name: 'g', provider: 'openai', model: 'm2' });

    expect(await readFile(projectFile, 'utf-8')).toBe(settingOnly);
    expect(JSON.parse(await readFile(globalFile, 'utf-8')).profiles.g.model).toBe('m2');
  });

  it('updates the global config when the project has no config file', async () => {
    expect(await updateStorageLocation(project, 'g')).toBe('global');
  });

  const richProject = (): string => JSON.stringify({
    version: 2,
    activeProfile: 'p',
    profiles: { p: { name: 'p', provider: 'openai' }, q: { name: 'q', provider: 'openai' } },
    codemieAssistants: [{ id: 'a1', name: 'Jira', slug: 'jira', project: 'p1', registeredAt: '2026-01-01T00:00:00.000Z' }],
    codemieSkills: [],
    workspace: { codeMieUrl: 'https://codemie.example.com', codeMieProject: 'p1' },
    analytics: { promptReduction: true }
  });

  it('saves a global profile to the global config when the project holds only other local profiles', async () => {
    await writeFile(projectFile, richProject());
    const projectBefore = await readFile(projectFile, 'utf-8');

    expect(await updateStorageLocation(project, 'g')).toBe('global');
    await ConfigLoader.saveProfile('g', { name: 'g', provider: 'openai', model: 'm2' });

    expect(await readFile(projectFile, 'utf-8')).toBe(projectBefore);
    expect(JSON.parse(await readFile(globalFile, 'utf-8')).profiles.g.model).toBe('m2');
  });

  it('saves a local profile update to the project config, keeping the rest of the file', async () => {
    await writeFile(projectFile, richProject());
    const globalBefore = await readFile(globalFile, 'utf-8');

    expect(await updateStorageLocation(project, 'p')).toBe('local');
    await ConfigLoader.initProjectConfig(project, { profileName: 'p', name: 'p', provider: 'openai', model: 'm2', codeMieUrl: 'https://codemie.example.com', codeMieProject: 'p2' });

    const saved = JSON.parse(await readFile(projectFile, 'utf-8'));
    const original = JSON.parse(richProject());
    expect(saved.activeProfile).toBe('p');
    expect(Object.keys(saved.profiles).sort()).toEqual(['p', 'q']);
    expect(saved.profiles.p.model).toBe('m2');
    expect(saved.codemieAssistants).toEqual(original.codemieAssistants);
    expect(saved.codemieSkills).toEqual([]);
    expect(saved.workspace).toEqual({ codeMieUrl: 'https://codemie.example.com', codeMieProject: 'p2' });
    expect(saved.analytics).toEqual({ promptReduction: true });
    expect(await readFile(globalFile, 'utf-8')).toBe(globalBefore);
  });

  it('chooses global for a local file with an active profile but no profiles and leaves it unchanged', async () => {
    const content = JSON.stringify({ version: 2, activeProfile: 'x', profiles: {} });
    await writeFile(projectFile, content);

    expect(await updateStorageLocation(project, 'g')).toBe('global');
    await ConfigLoader.saveProfile('g', { name: 'g', provider: 'openai', model: 'm2' });

    expect(await readFile(projectFile, 'utf-8')).toBe(content);
  });

  it('chooses global for a legacy single-provider local file and leaves it unchanged', async () => {
    const content = JSON.stringify({ provider: 'openai', model: 'x' });
    await writeFile(projectFile, content);

    expect(await updateStorageLocation(project, 'g')).toBe('global');
    await ConfigLoader.saveProfile('g', { name: 'g', provider: 'openai', model: 'm2' });

    expect(await readFile(projectFile, 'utf-8')).toBe(content);
  });

  it('chooses global for a partial local file with profiles but no activeProfile', async () => {
    await writeFile(projectFile, JSON.stringify({ version: 2, profiles: { p: { name: 'p', provider: 'openai' } } }));
    expect(await updateStorageLocation(project, 'g')).toBe('global');
  });

  it('chooses global for a partial local file with an activeProfile but no profiles', async () => {
    await writeFile(projectFile, JSON.stringify({ version: 2, activeProfile: 'p' }));
    expect(await updateStorageLocation(project, 'g')).toBe('global');
  });

  it('chooses local when the profile name exists in both scopes (local wins)', async () => {
    await writeFile(projectFile, JSON.stringify({
      version: 2,
      activeProfile: 'g',
      profiles: { g: { name: 'g', provider: 'openai', model: 'local' } }
    }));
    expect(await updateStorageLocation(project, 'g')).toBe('local');
  });

  it('updates the global config when the project file holds registered assistants but no profiles', async () => {
    const assistantsOnly = JSON.stringify({ version: 2, activeProfile: 'default', profiles: {}, codemieAssistants: [{ id: 'a1', slug: 'jira' }] });
    await writeFile(projectFile, assistantsOnly);

    expect(await updateStorageLocation(project, 'g')).toBe('global');
    await ConfigLoader.saveProfile('g', { name: 'g', provider: 'openai', model: 'm2' });

    expect(await readFile(projectFile, 'utf-8')).toBe(assistantsOnly);
    expect(JSON.parse(await readFile(globalFile, 'utf-8')).profiles.g.model).toBe('m2');
  });

  it('drops the integration of the old project when a project save moves to another project', async () => {
    await writeFile(projectFile, JSON.stringify({
      version: 2,
      activeProfile: 'p',
      profiles: { p: { name: 'p', provider: 'ai-run-sso' } },
      workspace: { codeMieUrl: 'https://codemie.example.com', codeMieProject: 'P', codeMieIntegration: { id: 'I', alias: 'i' }, hooks: { a: 1 } }
    }));

    await ConfigLoader.initProjectConfig(project, { profileName: 'p', provider: 'ai-run-sso', codeMieUrl: 'https://codemie.example.com', codeMieProject: 'Q' });

    const saved = JSON.parse(await readFile(projectFile, 'utf-8'));
    expect(saved.workspace).toEqual({ codeMieUrl: 'https://codemie.example.com', codeMieProject: 'Q', hooks: { a: 1 } });
  });

  it('keeps the integration when a project save stays on the same project', async () => {
    await writeFile(projectFile, JSON.stringify({
      version: 2,
      activeProfile: 'p',
      profiles: { p: { name: 'p', provider: 'ai-run-sso' } },
      workspace: { codeMieUrl: 'https://codemie.example.com', codeMieProject: 'P', codeMieIntegration: { id: 'I', alias: 'i' } }
    }));

    await ConfigLoader.initProjectConfig(project, { profileName: 'p', provider: 'ai-run-sso', codeMieUrl: 'https://codemie.example.com', codeMieProject: 'P' });

    const saved = JSON.parse(await readFile(projectFile, 'utf-8'));
    expect(saved.workspace.codeMieIntegration).toEqual({ id: 'I', alias: 'i' });
  });
});
