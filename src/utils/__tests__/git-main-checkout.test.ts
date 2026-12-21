/**
 * EPMCDME-19139: `resolveMainCheckoutRoot` on real git layouts: normal repo, nested and sibling linked worktrees,
 * submodule and its worktree, bare clone, `--separate-git-dir`, an inherited `GIT_DIR`, and the cache.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { resolveMainCheckoutRoot } from '../git-main-checkout.js';
import { addWorktree, createRepo, git, makeTempBase, removeTempBase } from './git-fixture.js';

describe('resolveMainCheckoutRoot', () => {
  let base = '';

  beforeEach(async () => {
    base = await makeTempBase();
  });
  afterEach(async () => {
    vi.useRealTimers();
    await removeTempBase(base);
  });

  describe('layouts', () => {
    it('answers undefined for a normal repository', async () => {
      const main = await createRepo(base, 'main');
      expect(await resolveMainCheckoutRoot(main)).toBeUndefined();
    });

    it('answers undefined for a directory outside any repository', async () => {
      const plain = path.join(base, 'plain');
      await mkdir(plain);
      expect(await resolveMainCheckoutRoot(plain)).toBeUndefined();
    });

    it('answers undefined for a directory that does not exist', async () => {
      expect(await resolveMainCheckoutRoot(path.join(base, 'missing'))).toBeUndefined();
    });

    it('finds the main checkout from a worktree nested inside it', async () => {
      const main = await createRepo(base, 'main');
      const nested = addWorktree(main, '.claude/worktrees/feat', 'feat');
      expect(await resolveMainCheckoutRoot(nested)).toBe(main);
    });

    it('finds the main checkout from a sibling worktree', async () => {
      const main = await createRepo(base, 'main');
      const sibling = addWorktree(main, '../sibling', 'sib');
      expect(await resolveMainCheckoutRoot(sibling)).toBe(main);
    });

    it('does not start git for an ordinary linked worktree', async () => {
      const main = await createRepo(base, 'main');
      const sibling = addWorktree(main, '../sibling', 'sib');
      const savedPath = process.env.PATH;
      process.env.PATH = '';
      try {
        expect(await resolveMainCheckoutRoot(sibling)).toBe(main);
      } finally {
        process.env.PATH = savedPath;
      }
    });

    it('answers undefined for a submodule, which is its own checkout', async () => {
      const subSource = await createRepo(base, 'subsource');
      const superRepo = await createRepo(base, 'super');
      git(superRepo, 'submodule', 'add', subSource, 'sub');
      expect(await resolveMainCheckoutRoot(path.join(superRepo, 'sub'))).toBeUndefined();
    });

    it('finds the submodule checkout from a worktree of the submodule', async () => {
      const subSource = await createRepo(base, 'subsource');
      const superRepo = await createRepo(base, 'super');
      git(superRepo, 'submodule', 'add', subSource, 'sub');
      const submodule = path.join(superRepo, 'sub');
      const worktree = addWorktree(submodule, '../../sub-wt', 'swt');
      expect(await resolveMainCheckoutRoot(worktree)).toBe(submodule);
    });

    it('answers undefined for a worktree of a bare clone', async () => {
      const source = await createRepo(base, 'source');
      const project = path.join(base, 'project');
      await mkdir(project);
      git(project, 'clone', '--bare', source, '.git');
      const worktree = addWorktree(path.join(project, '.git'), '../wt', 'bare-wt');
      expect(await resolveMainCheckoutRoot(worktree)).toBeUndefined();
    });

    it('finds the submodule checkout when git moved core.worktree to config.worktree', async () => {
      const subSource = await createRepo(base, 'subsource');
      const superRepo = await createRepo(base, 'super');
      git(superRepo, 'submodule', 'add', subSource, 'sub');
      const submodule = path.join(superRepo, 'sub');
      git(submodule, 'sparse-checkout', 'init');
      const worktree = addWorktree(submodule, '../../sub-wt', 'swt');
      expect(await resolveMainCheckoutRoot(worktree)).toBe(submodule);
    });

    it('answers undefined for a worktree of a bare clone when git moved core.bare to config.worktree', async () => {
      const source = await createRepo(base, 'source');
      const project = path.join(base, 'project');
      await mkdir(project);
      git(project, 'clone', '--bare', source, '.git');
      const worktree = addWorktree(path.join(project, '.git'), '../wt', 'bare-wt');
      git(worktree, 'sparse-checkout', 'init');
      expect(await resolveMainCheckoutRoot(worktree)).toBeUndefined();
    });

    it('finds the main checkout when worktreeConfig is on but there is no config.worktree', async () => {
      const main = await createRepo(base, 'main');
      const sibling = addWorktree(main, '../sibling', 'sib');
      git(main, 'config', 'extensions.worktreeConfig', 'true');
      expect(await resolveMainCheckoutRoot(sibling)).toBe(main);
    });

    async function separateGitDirCheckout(): Promise<{ checkout: string; worktree: string; gitDir: string }> {
      const checkout = path.join(base, 'sepmain');
      const gitDir = path.join(base, 'sepgit');
      await mkdir(checkout);
      git(checkout, 'init', '-b', 'main', '--separate-git-dir', gitDir);
      await writeFile(path.join(checkout, 'README.md'), 'x\n');
      git(checkout, 'add', '.');
      git(checkout, 'commit', '-m', 'init');
      return { checkout, gitDir, worktree: addWorktree(checkout, '../sepwt', 'sw') };
    }

    it('answers undefined for a repository with a separate git dir', async () => {
      const { checkout } = await separateGitDirCheckout();
      expect(await resolveMainCheckoutRoot(checkout)).toBeUndefined();
    });

    it('cannot find the checkout of a separate git dir that records none, so its worktree stands alone', async () => {
      const { worktree } = await separateGitDirCheckout();
      expect(await resolveMainCheckoutRoot(worktree)).toBeUndefined();
    });

    it('finds the checkout of a separate git dir that records it in core.worktree', async () => {
      const { checkout, worktree, gitDir } = await separateGitDirCheckout();
      git(gitDir, 'config', '--file', path.join(gitDir, 'config'), 'core.worktree', checkout);
      expect(await resolveMainCheckoutRoot(worktree)).toBe(checkout);
    });
  });

  describe('inherited git environment', () => {
    const inherited = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE'];
    const saved: Record<string, string | undefined> = {};

    beforeEach(() => {
      for (const key of inherited) saved[key] = process.env[key];
    });
    afterEach(() => {
      for (const key of inherited) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    });

    it('ignores a GIT_DIR that points at another repository', async () => {
      const main = await createRepo(base, 'main');
      const other = await createRepo(base, 'other');
      const sibling = addWorktree(main, '../sibling', 'sib');
      process.env.GIT_DIR = path.join(other, '.git');
      expect(await resolveMainCheckoutRoot(sibling)).toBe(main);
    });

    it('ignores GIT_* variables when the answer needs git (submodule worktree)', async () => {
      const subSource = await createRepo(base, 'subsource');
      const superRepo = await createRepo(base, 'super');
      const other = await createRepo(base, 'other');
      git(superRepo, 'submodule', 'add', subSource, 'sub');
      const submodule = path.join(superRepo, 'sub');
      const worktree = addWorktree(submodule, '../../sub-wt', 'swt');
      process.env.GIT_DIR = path.join(other, '.git');
      process.env.GIT_WORK_TREE = other;
      process.env.GIT_INDEX_FILE = path.join(other, '.git', 'index');
      expect(await resolveMainCheckoutRoot(worktree)).toBe(submodule);
    });
  });

  describe('failures', () => {
    it('answers undefined, not an error, for a .git file that names no git dir', async () => {
      const broken = path.join(base, 'broken');
      await mkdir(broken);
      await writeFile(path.join(broken, '.git'), 'not a pointer\n');
      expect(await resolveMainCheckoutRoot(broken)).toBeUndefined();
    });

    it('answers undefined when the git dir of a worktree is gone', async () => {
      const main = await createRepo(base, 'main');
      const sibling = addWorktree(main, '../sibling', 'sib');
      await rm(path.join(main, '.git', 'worktrees'), { recursive: true, force: true });
      expect(await resolveMainCheckoutRoot(sibling)).toBeUndefined();
    });

    it('retries after a short wait once the cause of a failed lookup is fixed', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const main = await createRepo(base, 'main');
      const sibling = addWorktree(main, '../sibling', 'sib');
      const pointer = path.join(sibling, '.git');
      const original = await readFile(pointer, 'utf8');
      await writeFile(pointer, 'garbage\n');

      expect(await resolveMainCheckoutRoot(sibling)).toBeUndefined();
      await writeFile(pointer, original);
      expect(await resolveMainCheckoutRoot(sibling)).toBeUndefined();

      vi.setSystemTime(Date.now() + 31_000);
      expect(await resolveMainCheckoutRoot(sibling)).toBe(main);
    });

    it('does not cache a lookup that failed because git is missing', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const subSource = await createRepo(base, 'subsource');
      const superRepo = await createRepo(base, 'super');
      git(superRepo, 'submodule', 'add', subSource, 'sub');
      const submodule = path.join(superRepo, 'sub');
      const worktree = addWorktree(submodule, '../../sub-wt', 'swt');

      const savedPath = process.env.PATH;
      process.env.PATH = '';
      try {
        expect(await resolveMainCheckoutRoot(worktree)).toBeUndefined();
      } finally {
        process.env.PATH = savedPath;
      }
      vi.setSystemTime(Date.now() + 31_000);
      expect(await resolveMainCheckoutRoot(worktree)).toBe(submodule);
    });
  });

  describe('cache', () => {
    it('serves a definite answer from memory until it expires', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const main = await createRepo(base, 'main');
      const sibling = addWorktree(main, '../sibling', 'sib');
      expect(await resolveMainCheckoutRoot(sibling)).toBe(main);

      await rm(path.join(sibling, '.git'));
      expect(await resolveMainCheckoutRoot(sibling)).toBe(main);

      vi.setSystemTime(Date.now() + 6 * 60_000);
      expect(await resolveMainCheckoutRoot(sibling)).toBeUndefined();
    });

    it('keeps at most 256 roots, dropping the oldest first', async () => {
      const main = await createRepo(base, 'main');
      const sibling = addWorktree(main, '../sibling', 'sib');
      expect(await resolveMainCheckoutRoot(sibling)).toBe(main);

      const scratch = await mkdtemp(path.join(tmpdir(), 'codemie-cap-'));
      try {
        for (let i = 0; i < 300; i++) {
          await resolveMainCheckoutRoot(path.join(scratch, `dir-${i}`));
        }
        await rm(path.join(sibling, '.git'));
        expect(await resolveMainCheckoutRoot(sibling)).toBeUndefined();
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
    });

    it('answers concurrent lookups of one root consistently', async () => {
      const main = await createRepo(base, 'main');
      const sibling = addWorktree(main, '../sibling', 'sib');
      const answers = await Promise.all([
        resolveMainCheckoutRoot(sibling),
        resolveMainCheckoutRoot(sibling),
        resolveMainCheckoutRoot(sibling)
      ]);
      expect(answers).toEqual([main, main, main]);
    });
  });
});
