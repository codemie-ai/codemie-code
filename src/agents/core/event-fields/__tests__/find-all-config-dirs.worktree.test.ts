/**
 * EPMCDME-19139: a linked git worktree follows its main checkout's project reduction setting, even when the main
 * checkout's `.codemie/` is git-ignored and so absent from the worktree. Real git repos and worktrees, the real
 * ConfigLoader and the real reduction reader.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { findAllConfigDirs } from '../identity-fields.js';
import { isReductionOn } from '@/utils/analytics-reduction-setting.js';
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

describe('findAllConfigDirs in a linked git worktree', () => {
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
      const dirs = await findAllConfigDirs(nested);
      expect(dirs).toContain(main);
      expect(await isReductionOn({ configDirs: dirs })).toBe(true);
    });

    it('reduces a sibling worktree', async () => {
      const sibling = addWorktree(main, '../sibling', 'sib');
      const dirs = await findAllConfigDirs(sibling);
      expect(dirs).toContain(main);
      expect(await isReductionOn({ configDirs: dirs })).toBe(true);
    });

    it('reduces from a subfolder of the worktree', async () => {
      const sibling = addWorktree(main, '../sibling', 'sib');
      const deep = path.join(sibling, 'src', 'deep');
      await mkdir(deep, { recursive: true });
      const dirs = await findAllConfigDirs(deep);
      expect(dirs).toContain(main);
      expect(await isReductionOn({ configDirs: dirs })).toBe(true);
    });

    it('lists the main checkout once, after the worktree\'s own config', async () => {
      const sibling = addWorktree(main, '../sibling', 'sib');
      await writeReductionConfig(sibling, false);
      expect(await findAllConfigDirs(sibling)).toEqual([sibling, main]);
    });

    it('is not changed for the main checkout itself', async () => {
      const sub = path.join(main, 'src');
      await mkdir(sub);
      expect(await findAllConfigDirs(sub)).toEqual([main]);
    });
  });

  it('adds nothing when the main checkout has no project config', async () => {
    const sibling = addWorktree(main, '../sibling', 'sib');
    const dirs = await findAllConfigDirs(sibling);
    expect(dirs).toEqual([sibling]);
    expect(await isReductionOn({ configDirs: dirs })).toBe(false);
  });

  it('does not reduce when the main checkout has reduction off', async () => {
    await writeReductionConfig(main, false);
    const sibling = addWorktree(main, '../sibling', 'sib');
    const dirs = await findAllConfigDirs(sibling);
    expect(dirs).toContain(main);
    expect(await isReductionOn({ configDirs: dirs })).toBe(false);
  });

  it('fails closed when the main checkout\'s .codemie cannot be read', async (ctx) => {
    if (process.platform === 'win32' || process.getuid?.() === 0) ctx.skip();
    await writeReductionConfig(main, false);
    await chmod(path.join(main, '.codemie'), 0o000);
    const sibling = addWorktree(main, '../sibling', 'sib');
    const dirs = await findAllConfigDirs(sibling);
    expect(dirs).toContain(main);
    expect(await isReductionOn({ configDirs: dirs })).toBe(true);
  });

  it('sees a nested main-checkout config from the same folder of the worktree', async () => {
    const pkg = path.join(main, 'pkg');
    await mkdir(pkg);
    await writeReductionConfig(pkg, true);
    const sibling = addWorktree(main, '../sibling', 'sib');
    const worktreePkg = path.join(sibling, 'pkg');
    await mkdir(worktreePkg, { recursive: true });

    const fromPkg = await findAllConfigDirs(worktreePkg);
    expect(fromPkg).toContain(pkg);
    expect(await isReductionOn({ configDirs: fromPkg })).toBe(true);

    const fromRoot = await findAllConfigDirs(sibling);
    expect(fromRoot).not.toContain(pkg);
    expect(await isReductionOn({ configDirs: fromRoot })).toBe(false);
  });

  it('leaves a repository without worktrees unchanged', async () => {
    await writeReductionConfig(main, true);
    expect(await findAllConfigDirs(main)).toEqual([main]);
  });
});
