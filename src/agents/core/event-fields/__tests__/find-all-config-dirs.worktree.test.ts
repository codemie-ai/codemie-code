/**
 * EPMCDME-19139: a linked git worktree follows its main checkout's project reduction setting, even when the main
 * checkout's `.codemie/` is git-ignored and so absent from the worktree. Real git repos and worktrees, the real
 * ConfigLoader and the real reduction reader.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { findReductionScope } from '../identity-fields.js';
import { addOptedInProject, isReductionOn } from '@/utils/analytics-reduction-setting.js';
import {
  addWorktree,
  createRepo,
  git,
  makeTempBase,
  removeTempBase,
  writeReductionConfig
} from '@/utils/__tests__/git-fixture.js';

async function ignoredCodemieDir(repo: string): Promise<void> {
  await writeFile(path.join(repo, '.gitignore'), '.codemie/\n');
  git(repo, 'add', '.gitignore');
  git(repo, 'commit', '-m', 'ignore .codemie');
}

describe('findReductionScope in a linked git worktree', () => {
  let base = '';
  let main = '';

  beforeEach(async () => {
    base = await makeTempBase();
    main = await createRepo(base, 'main');
    await ignoredCodemieDir(main);
  });
  afterEach(async () => {
    await chmod(path.join(main, '.codemie'), 0o755).catch(() => undefined);
    await removeTempBase(base);
  });

  describe('with reduction on in the main checkout', () => {
    beforeEach(async () => {
      await writeReductionConfig(main, true);
    });

    it('reduces a worktree nested in the main checkout', async () => {
      const nested = addWorktree(main, '.claude/worktrees/feat', 'feat');
      const dirs = (await findReductionScope(nested)).configDirs;
      expect(dirs).toContain(main);
      expect(await isReductionOn({ configDirs: dirs })).toBe(true);
    });

    it('reduces a sibling worktree', async () => {
      const sibling = addWorktree(main, '../sibling', 'sib');
      const dirs = (await findReductionScope(sibling)).configDirs;
      expect(dirs).toContain(main);
      expect(await isReductionOn({ configDirs: dirs })).toBe(true);
    });

    it('reduces from a subfolder of the worktree', async () => {
      const sibling = addWorktree(main, '../sibling', 'sib');
      const deep = path.join(sibling, 'src', 'deep');
      await mkdir(deep, { recursive: true });
      const dirs = (await findReductionScope(deep)).configDirs;
      expect(dirs).toContain(main);
      expect(await isReductionOn({ configDirs: dirs })).toBe(true);
    });

    it('lists the main checkout once, after the worktree\'s own config', async () => {
      const sibling = addWorktree(main, '../sibling', 'sib');
      await writeReductionConfig(sibling, false);
      expect((await findReductionScope(sibling)).configDirs).toEqual([sibling, main]);
    });

    it('is not changed for the main checkout itself', async () => {
      const sub = path.join(main, 'src');
      await mkdir(sub);
      expect((await findReductionScope(sub)).configDirs).toEqual([main]);
    });
  });

  it('adds nothing when the main checkout has no project config', async () => {
    const sibling = addWorktree(main, '../sibling', 'sib');
    const dirs = (await findReductionScope(sibling)).configDirs;
    expect(dirs).toEqual([sibling]);
    expect(await isReductionOn({ configDirs: dirs })).toBe(false);
  });

  it('does not reduce when the main checkout has reduction off', async () => {
    await writeReductionConfig(main, false);
    const sibling = addWorktree(main, '../sibling', 'sib');
    const dirs = (await findReductionScope(sibling)).configDirs;
    expect(dirs).toContain(main);
    expect(await isReductionOn({ configDirs: dirs })).toBe(false);
  });

  it('fails closed when the main checkout\'s .codemie cannot be read', async (ctx) => {
    if (process.platform === 'win32' || process.getuid?.() === 0) ctx.skip();
    await writeReductionConfig(main, false);
    await chmod(path.join(main, '.codemie'), 0o000);
    const sibling = addWorktree(main, '../sibling', 'sib');
    const dirs = (await findReductionScope(sibling)).configDirs;
    expect(dirs).toContain(main);
    expect(await isReductionOn({ configDirs: dirs })).toBe(true);
  });

  it('fails closed when the main checkout\'s .codemie is a file, not a folder', async (ctx) => {
    if (process.platform === 'win32') ctx.skip(); // Windows reports ENOENT here, so the reader sees a missing config too
    await writeFile(path.join(main, '.codemie'), 'x');
    const sibling = addWorktree(main, '../sibling', 'sib');
    const scope = await findReductionScope(sibling);
    expect(scope.configDirs).toContain(main);
    expect(await isReductionOn(scope)).toBe(true);
  });

  it('adds nothing when the main checkout has a file where the worktree has a folder', async () => {
    await writeFile(path.join(main, 'pkg'), 'x');
    const sibling = addWorktree(main, '../sibling', 'sib');
    const worktreePkg = path.join(sibling, 'pkg');
    await mkdir(worktreePkg);
    const scope = await findReductionScope(worktreePkg);
    expect(scope.configDirs).toEqual([worktreePkg]);
    expect(await isReductionOn(scope)).toBe(false);
  });

  it('sees a nested main-checkout config from the same folder of the worktree', async () => {
    const pkg = path.join(main, 'pkg');
    await mkdir(pkg);
    await writeReductionConfig(pkg, true);
    const sibling = addWorktree(main, '../sibling', 'sib');
    const worktreePkg = path.join(sibling, 'pkg');
    await mkdir(worktreePkg, { recursive: true });

    const fromPkg = (await findReductionScope(worktreePkg)).configDirs;
    expect(fromPkg).toContain(pkg);
    expect(await isReductionOn({ configDirs: fromPkg })).toBe(true);

    const fromRoot = (await findReductionScope(sibling)).configDirs;
    expect(fromRoot).not.toContain(pkg);
    expect(await isReductionOn({ configDirs: fromRoot })).toBe(false);
  });

  it('leaves a repository without worktrees unchanged', async () => {
    await writeReductionConfig(main, true);
    expect((await findReductionScope(main)).configDirs).toEqual([main]);
  });

  it('reduces a submodule inside the worktree when the same submodule in the main checkout has the setting', async () => {
    const source = await createRepo(base, 'source');
    git(main, 'submodule', 'add', source, 'sub');
    git(main, 'commit', '-m', 'add sub');
    const sibling = addWorktree(main, '../sibling', 'sib');
    git(sibling, 'submodule', 'update', '--init');
    await writeReductionConfig(path.join(main, 'sub'), true);
    const scope = await findReductionScope(path.join(sibling, 'sub'));
    expect(scope.configDirs).toContain(path.join(main, 'sub'));
    expect(await isReductionOn(scope)).toBe(true);
  });

  describe('of a bare clone in project/.git', () => {
    let project = '';
    let worktree = '';

    beforeEach(async () => {
      project = path.join(base, 'project');
      await mkdir(project);
      git(project, 'clone', '--bare', main, '.git');
      worktree = addWorktree(path.join(project, '.git'), '../wt', 'bare-wt');
    });

    it('follows the setting saved in project/', async () => {
      await writeReductionConfig(project, true);
      const scope = await findReductionScope(worktree);
      expect(scope).toEqual({ configDirs: [worktree, project], projectUnknown: false });
      expect(await isReductionOn(scope)).toBe(true);
    });

    it('is not reduced without a setting in project/', async () => {
      expect(await isReductionOn(await findReductionScope(worktree))).toBe(false);
    });
  });

  describe('when the main checkout cannot be found', () => {
    let worktree = '';

    beforeEach(async () => {
      vi.stubEnv('CODEMIE_HOME', path.join(base, 'home'));
      await mkdir(path.join(base, 'home'));
      worktree = addWorktree(main, '../sibling', 'sib');
      await rm(path.join(main, '.git', 'config'));
      await mkdir(path.join(main, '.git', 'config'));
    });
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it('is reduced when a project on this machine opted in', async () => {
      await addOptedInProject(main);
      const scope = await findReductionScope(worktree);
      expect(scope.projectUnknown).toBe(true);
      expect(await isReductionOn(scope)).toBe(true);
    });

    it('is reduced when the opted-in list cannot be read', async () => {
      await writeFile(path.join(base, 'home', 'analytics-reduction-projects.json'), 'not json');
      expect(await isReductionOn(await findReductionScope(worktree))).toBe(true);
    });

    it('is not reduced when no project opted in', async () => {
      expect(await isReductionOn(await findReductionScope(worktree))).toBe(false);
    });
  });
});
