/**
 * EPMCDME-17748 review: "Update an existing profile" in setup keeps the profile where it lives. A project file that
 * holds only the analytics setting (which setup itself writes and asks to commit) must never receive a global profile.
 * Real config files in a temp home and project; setup's own location rule and the global save path.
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
  const priorHome = process.env.CODEMIE_HOME;

  beforeEach(async () => {
    home = await realpath(await mkdtemp(join(tmpdir(), 'codemie-setup-home-')));
    project = await realpath(await mkdtemp(join(tmpdir(), 'codemie-setup-project-')));
    process.env.CODEMIE_HOME = home;
    await mkdir(join(project, '.codemie'));
  });
  afterEach(async () => {
    if (priorHome === undefined) delete process.env.CODEMIE_HOME;
    else process.env.CODEMIE_HOME = priorHome;
    await rm(home, { recursive: true, force: true });
    await rm(project, { recursive: true, force: true });
  });

  it('updates a global profile in the global config and leaves a settings-only project file unchanged', async () => {
    const globalFile = join(home, 'codemie-cli.config.json');
    const projectFile = join(project, '.codemie', 'codemie-cli.config.json');
    await writeFile(globalFile, JSON.stringify({ version: 2, activeProfile: 'g', profiles: { g: { name: 'g', provider: 'openai', model: 'm1' } } }));
    const settingOnly = JSON.stringify({ analytics: { promptReduction: true } });
    await writeFile(projectFile, settingOnly);

    expect(updateStorageLocation(await ConfigLoader.listProfiles(project), 'g')).toBe('global');
    await ConfigLoader.saveProfile('g', { name: 'g', provider: 'openai', model: 'm2' });

    expect(await readFile(projectFile, 'utf-8')).toBe(settingOnly);
    expect(JSON.parse(await readFile(globalFile, 'utf-8')).profiles.g.model).toBe('m2');
  });

  it('updates a project profile in the project file', async () => {
    await writeFile(join(project, '.codemie', 'codemie-cli.config.json'), JSON.stringify({ version: 2, activeProfile: 'p', profiles: { p: { name: 'p', provider: 'openai' } } }));
    expect(updateStorageLocation(await ConfigLoader.listProfiles(project), 'p')).toBe('local');
  });
});
