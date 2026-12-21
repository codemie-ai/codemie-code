/**
 * EPMCDME-19139: `resolveMainCheckout` on real git layouts: normal repo, nested and sibling linked worktrees,
 * submodule and its worktree, bare clone, `--separate-git-dir`, an inherited `GIT_DIR`, and the cache.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { resolveMainCheckout } from '../git-main-checkout.js';
import { addWorktree, createRepo, git, makeTempBase, removeTempBase } from './git-fixture.js';

describe('resolveMainCheckout', () => {
  let base = '';

  beforeEach(async () => {
    base = await makeTempBase();
  });
  afterEach(async () => {
    vi.useRealTimers();
    await removeTempBase(base);
  });

  describe('layouts', () => {
    it('answers none for a normal repository', async () => {
      const main = await createRepo(base, 'main');
      expect(await resolveMainCheckout(main)).toEqual({ kind: 'none' });
    });

    it('answers none for a directory outside any repository', async () => {
      const plain = path.join(base, 'plain');
      await mkdir(plain);
      expect(await resolveMainCheckout(plain)).toEqual({ kind: 'none' });
    });

    it('answers none for a directory that does not exist', async () => {
      expect(await resolveMainCheckout(path.join(base, 'missing'))).toEqual({ kind: 'none' });
    });

    it('finds the main checkout from a worktree nested inside it', async () => {
      const main = await createRepo(base, 'main');
      const nested = addWorktree(main, '.claude/worktrees/feat', 'feat');
      expect(await resolveMainCheckout(nested)).toEqual({ kind: 'checkout', dir: main });
    });

    it('finds the main checkout from a sibling worktree', async () => {
      const main = await createRepo(base, 'main');
      const sibling = addWorktree(main, '../sibling', 'sib');
      expect(await resolveMainCheckout(sibling)).toEqual({ kind: 'checkout', dir: main });
    });

    it('does not start git for an ordinary linked worktree', async () => {
      const main = await createRepo(base, 'main');
      const sibling = addWorktree(main, '../sibling', 'sib');
      const savedPath = process.env.PATH;
      process.env.PATH = '';
      try {
        expect(await resolveMainCheckout(sibling)).toEqual({ kind: 'checkout', dir: main });
      } finally {
        process.env.PATH = savedPath;
      }
    });

    it('answers none for a submodule, which is its own checkout', async () => {
      const subSource = await createRepo(base, 'subsource');
      const superRepo = await createRepo(base, 'super');
      git(superRepo, 'submodule', 'add', subSource, 'sub');
      expect(await resolveMainCheckout(path.join(superRepo, 'sub'))).toEqual({ kind: 'none' });
    });

    it('finds the submodule checkout from a worktree of the submodule', async () => {
      const subSource = await createRepo(base, 'subsource');
      const superRepo = await createRepo(base, 'super');
      git(superRepo, 'submodule', 'add', subSource, 'sub');
      const submodule = path.join(superRepo, 'sub');
      const worktree = addWorktree(submodule, '../../sub-wt', 'swt');
      expect(await resolveMainCheckout(worktree)).toEqual({ kind: 'checkout', dir: submodule });
    });

    describe('of a submodule checked out inside a linked worktree', () => {
      const sub = path.join('libs', 'sub');

      async function superWithSubmodule(): Promise<string> {
        const inner = await createRepo(base, 'innersource');
        const subSource = await createRepo(base, 'subsource');
        git(subSource, 'submodule', 'add', inner, 'inner');
        git(subSource, 'commit', '-m', 'add inner');
        const superRepo = await createRepo(base, 'super');
        git(superRepo, 'submodule', 'add', subSource, 'libs/sub');
        git(superRepo, 'commit', '-m', 'add sub');
        return superRepo;
      }

      it('finds the same submodule in the main checkout, also for a nested submodule', async () => {
        const superRepo = await superWithSubmodule();
        const worktree = addWorktree(superRepo, '../wt', 'wt');
        git(worktree, 'submodule', 'update', '--init', '--recursive');
        expect(await resolveMainCheckout(path.join(worktree, sub)))
          .toEqual({ kind: 'checkout', dir: path.join(superRepo, sub) });
        expect(await resolveMainCheckout(path.join(worktree, sub, 'inner')))
          .toEqual({ kind: 'checkout', dir: path.join(superRepo, sub, 'inner') });
      });

      it('answers none when the repository around it is bare, which has no submodule checkouts', async () => {
        const superRepo = await superWithSubmodule();
        const project = path.join(base, 'project');
        await mkdir(project);
        git(project, 'clone', '--bare', superRepo, '.git');
        const worktree = addWorktree(path.join(project, '.git'), '../wt', 'wt');
        git(worktree, 'submodule', 'update', '--init');
        expect(await resolveMainCheckout(path.join(worktree, sub))).toEqual({ kind: 'none' });
      });

      it('answers unknown when the main checkout of the worktree around it cannot be found', async () => {
        const superRepo = await superWithSubmodule();
        const worktree = addWorktree(superRepo, '../wt', 'wt');
        git(worktree, 'submodule', 'update', '--init');
        await writeFile(path.join(worktree, '.git'), `gitdir: ${path.join(base, 'missing')}\n`);
        expect(await resolveMainCheckout(path.join(worktree, sub))).toEqual({ kind: 'unknown' });
      });
    });

    it('finds the folder holding a bare clone from its worktree', async () => {
      const source = await createRepo(base, 'source');
      const project = path.join(base, 'project');
      await mkdir(project);
      git(project, 'clone', '--bare', source, '.git');
      const worktree = addWorktree(path.join(project, '.git'), '../wt', 'bare-wt');
      expect(await resolveMainCheckout(worktree)).toEqual({ kind: 'bare', dir: project });
    });

    it('finds the submodule checkout when git moved core.worktree to config.worktree', async () => {
      const subSource = await createRepo(base, 'subsource');
      const superRepo = await createRepo(base, 'super');
      git(superRepo, 'submodule', 'add', subSource, 'sub');
      const submodule = path.join(superRepo, 'sub');
      git(submodule, 'sparse-checkout', 'init');
      const worktree = addWorktree(submodule, '../../sub-wt', 'swt');
      expect(await resolveMainCheckout(worktree)).toEqual({ kind: 'checkout', dir: submodule });
    });

    it('finds the folder holding a bare clone from its worktree when git moved core.bare to config.worktree', async () => {
      const source = await createRepo(base, 'source');
      const project = path.join(base, 'project');
      await mkdir(project);
      git(project, 'clone', '--bare', source, '.git');
      const worktree = addWorktree(path.join(project, '.git'), '../wt', 'bare-wt');
      git(worktree, 'sparse-checkout', 'init');
      expect(await resolveMainCheckout(worktree)).toEqual({ kind: 'bare', dir: project });
    });

    it('finds the main checkout when worktreeConfig is on but there is no config.worktree', async () => {
      const main = await createRepo(base, 'main');
      const sibling = addWorktree(main, '../sibling', 'sib');
      git(main, 'config', 'extensions.worktreeConfig', 'true');
      expect(await resolveMainCheckout(sibling)).toEqual({ kind: 'checkout', dir: main });
    });

    it('finds the folder whose .git file points at a bare clone beside it (project/.bare)', async () => {
      const source = await createRepo(base, 'source');
      const project = path.join(base, 'project');
      await mkdir(project);
      git(project, 'clone', '--bare', source, '.bare');
      await writeFile(path.join(project, '.git'), 'gitdir: ./.bare\n');
      const worktree = addWorktree(project, 'wt', 'bare-wt');
      expect(await resolveMainCheckout(worktree)).toEqual({ kind: 'bare', dir: project });
    });

    it('answers unknown for a worktree of a bare repository that no folder points at', async () => {
      const source = await createRepo(base, 'source');
      git(base, 'clone', '--bare', source, 'repo.git');
      const worktree = addWorktree(path.join(base, 'repo.git'), '../wt', 'bare-wt');
      expect(await resolveMainCheckout(worktree)).toEqual({ kind: 'unknown' });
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

    it('answers none for a repository with a separate git dir', async () => {
      const { checkout } = await separateGitDirCheckout();
      expect(await resolveMainCheckout(checkout)).toEqual({ kind: 'none' });
    });

    it('answers unknown for a worktree of a separate git dir that records no checkout', async () => {
      const { worktree } = await separateGitDirCheckout();
      expect(await resolveMainCheckout(worktree)).toEqual({ kind: 'unknown' });
    });

    it('finds the checkout of a separate git dir that records it in core.worktree', async () => {
      const { checkout, worktree, gitDir } = await separateGitDirCheckout();
      git(gitDir, 'config', '--file', path.join(gitDir, 'config'), 'core.worktree', checkout);
      expect(await resolveMainCheckout(worktree)).toEqual({ kind: 'checkout', dir: checkout });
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
      expect(await resolveMainCheckout(sibling)).toEqual({ kind: 'checkout', dir: main });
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
      expect(await resolveMainCheckout(worktree)).toEqual({ kind: 'checkout', dir: submodule });
    });
  });

  describe('failures', () => {
    it('answers unknown, not an error, for a .git file that names no git dir', async () => {
      const broken = path.join(base, 'broken');
      await mkdir(broken);
      await writeFile(path.join(broken, '.git'), 'not a pointer\n');
      expect(await resolveMainCheckout(broken)).toEqual({ kind: 'unknown' });
    });

    it('answers unknown when the git dir of a worktree is gone', async () => {
      const main = await createRepo(base, 'main');
      const sibling = addWorktree(main, '../sibling', 'sib');
      await rm(path.join(main, '.git', 'worktrees'), { recursive: true, force: true });
      expect(await resolveMainCheckout(sibling)).toEqual({ kind: 'unknown' });
    });

    it('answers unknown when the repository config cannot be read', async () => {
      const main = await createRepo(base, 'main');
      const sibling = addWorktree(main, '../sibling', 'sib');
      await rm(path.join(main, '.git', 'config'));
      await mkdir(path.join(main, '.git', 'config'));
      expect(await resolveMainCheckout(sibling)).toEqual({ kind: 'unknown' });
    });

    it('retries after a short wait once the cause of a failed lookup is fixed', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const main = await createRepo(base, 'main');
      const sibling = addWorktree(main, '../sibling', 'sib');
      const pointer = path.join(sibling, '.git');
      const original = await readFile(pointer, 'utf8');
      await writeFile(pointer, 'garbage\n');

      expect(await resolveMainCheckout(sibling)).toEqual({ kind: 'unknown' });
      await writeFile(pointer, original);
      expect(await resolveMainCheckout(sibling)).toEqual({ kind: 'unknown' });

      vi.setSystemTime(Date.now() + 31_000);
      expect(await resolveMainCheckout(sibling)).toEqual({ kind: 'checkout', dir: main });
    });

    it('finds the main checkout soon after a missing git dir is back', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const main = await createRepo(base, 'main');
      const sibling = addWorktree(main, '../sibling', 'sib');
      const away = path.join(base, 'away');
      await rename(main, away);
      expect(await resolveMainCheckout(sibling)).toEqual({ kind: 'unknown' });

      await rename(away, main);
      vi.setSystemTime(Date.now() + 31_000);
      expect(await resolveMainCheckout(sibling)).toEqual({ kind: 'checkout', dir: main });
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
        expect(await resolveMainCheckout(worktree)).toEqual({ kind: 'unknown' });
      } finally {
        process.env.PATH = savedPath;
      }
      vi.setSystemTime(Date.now() + 31_000);
      expect(await resolveMainCheckout(worktree)).toEqual({ kind: 'checkout', dir: submodule });
    });
  });

  describe('cache', () => {
    it('serves a definite answer from memory until it expires', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const main = await createRepo(base, 'main');
      const sibling = addWorktree(main, '../sibling', 'sib');
      expect(await resolveMainCheckout(sibling)).toEqual({ kind: 'checkout', dir: main });

      await rm(path.join(sibling, '.git'));
      expect(await resolveMainCheckout(sibling)).toEqual({ kind: 'checkout', dir: main });

      vi.setSystemTime(Date.now() + 6 * 60_000);
      expect(await resolveMainCheckout(sibling)).toEqual({ kind: 'none' });
    });

    it('keeps at most 256 roots, dropping the oldest first', async () => {
      const main = await createRepo(base, 'main');
      const sibling = addWorktree(main, '../sibling', 'sib');
      expect(await resolveMainCheckout(sibling)).toEqual({ kind: 'checkout', dir: main });

      const scratch = await mkdtemp(path.join(tmpdir(), 'codemie-cap-'));
      try {
        for (let i = 0; i < 300; i++) {
          await resolveMainCheckout(path.join(scratch, `dir-${i}`));
        }
        await rm(path.join(sibling, '.git'));
        expect(await resolveMainCheckout(sibling)).toEqual({ kind: 'none' });
      } finally {
        await rm(scratch, { recursive: true, force: true });
      }
    });

    it('answers concurrent lookups of one root consistently', async () => {
      const main = await createRepo(base, 'main');
      const sibling = addWorktree(main, '../sibling', 'sib');
      const answers = await Promise.all([
        resolveMainCheckout(sibling),
        resolveMainCheckout(sibling),
        resolveMainCheckout(sibling)
      ]);
      const found = { kind: 'checkout', dir: main };
      expect(answers).toEqual([found, found, found]);
    });
  });
});
