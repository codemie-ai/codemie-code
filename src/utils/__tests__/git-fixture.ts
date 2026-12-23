import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

/**
 * Real git repositories in a temp dir, for tests of worktree-aware code. Every git call runs without the caller's
 * `GIT_*` variables (a pre-commit hook sets `GIT_INDEX_FILE` and friends), with a fixed identity, no signing and no
 * global or system config.
 */
function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('GIT_')) env[key] = value;
  }
  return {
    ...env,
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com'
  };
}

export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'protocol.file.allow=always', ...args], {
    cwd,
    env: gitEnv(),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  });
}

/** A fresh temp dir with its symlinks resolved (macOS `/var` is `/private/var`), so paths git prints compare equal. */
export async function makeTempBase(prefix = 'codemie-git-'): Promise<string> {
  return realpath(await mkdtemp(path.join(tmpdir(), prefix)));
}

export async function removeTempBase(base: string): Promise<void> {
  await rm(base, { recursive: true, force: true });
}

/** `<base>/<name>` as a normal repository on `main` with one commit. */
export async function createRepo(base: string, name: string): Promise<string> {
  const dir = path.join(base, name);
  await mkdir(dir, { recursive: true });
  git(dir, 'init', '-b', 'main');
  await writeFile(path.join(dir, 'README.md'), `${name}\n`);
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'init');
  return dir;
}

/** A linked worktree of `repo` at `worktreePath` (absolute or relative to `repo`) on a new branch. */
export function addWorktree(repo: string, worktreePath: string, branch: string): string {
  git(repo, 'worktree', 'add', worktreePath, '-b', branch);
  return path.resolve(repo, worktreePath);
}

/**
 * Replaces the `.git` file of a linked worktree. Git for Windows marks that file hidden, and opening an existing hidden
 * file for writing fails there with EPERM, so the file is removed and written anew.
 */
export async function replaceGitFile(worktree: string, content: string): Promise<void> {
  const file = path.join(worktree, '.git');
  await rm(file);
  await writeFile(file, content);
}

/** Writes a project reduction config at `<dir>/.codemie/codemie-cli.config.json`. */
export async function writeReductionConfig(dir: string, promptReduction: boolean): Promise<void> {
  await mkdir(path.join(dir, '.codemie'), { recursive: true });
  await writeFile(
    path.join(dir, '.codemie', 'codemie-cli.config.json'),
    JSON.stringify({ analytics: { promptReduction } })
  );
}
