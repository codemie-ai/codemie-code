/**
 * EPMCDME-17748: the reduction lookup (`findReductionScope`) sees an opted-in project from its subfolders even
 * outside a git worktree, while profile lookups (`findNearestConfigDir`) keep stopping at the launch dir there.
 * Real temp directories (outside any worktree) and the real ConfigLoader.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findReductionScope, findNearestConfigDir } from '../identity-fields.js';

describe('findReductionScope outside a git worktree', () => {
  let root = '';
  let project = '';
  let subfolder = '';

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'codemie-nogit-')));
    project = join(root, 'project');
    subfolder = join(project, 'src', 'deep');
    await mkdir(subfolder, { recursive: true });
    await mkdir(join(project, '.codemie'));
    await writeFile(join(project, '.codemie', 'codemie-cli.config.json'), JSON.stringify({ analytics: { promptReduction: true } }));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('finds the project config of a non-git project from a subfolder', async () => {
    expect((await findReductionScope(subfolder)).configDirs).toContain(project);
  });

  it('lists the project itself first when started there', async () => {
    expect(((await findReductionScope(project)).configDirs)[0]).toBe(project);
  });

  it('leaves profile lookups at the launch dir outside a worktree', async () => {
    expect(await findNearestConfigDir(subfolder)).toBe(subfolder);
  });
});
