import path from 'node:path';
import { lstat, readFile } from 'node:fs/promises';
import { exec } from '@/utils/exec.js';
import { logger } from '@/utils/logger.js';

const GIT_TIMEOUT_MS = 2000;
const RESOLVED_TTL_MS = 5 * 60_000;
const UNKNOWN_TTL_MS = 30_000;
const MAX_CACHED_ROOTS = 256;
const GIT_ENV_TO_UNSET = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE'];

export type MainCheckout =
  /** Not a linked worktree: the directory is its own checkout, or is in no repository. */
  | { kind: 'none' }
  | { kind: 'checkout'; dir: string }
  /** The repository is bare; `dir` is the folder that holds it. */
  | { kind: 'bare'; dir: string }
  /** A linked worktree whose main checkout could not be found. */
  | { kind: 'unknown' };

interface Lookup {
  main: MainCheckout;
  /** False when a read or git failure left the answer unknown: it is cached only briefly. */
  definite: boolean;
}

const cache = new Map<string, { main: MainCheckout; expiresAt: number }>();
const inFlight = new Map<string, Promise<MainCheckout>>();

/**
 * Where the main checkout of `worktreeRoot` is.
 *
 * The answer comes from the repository files, not from a git process: a linked worktree's `.git` file names its git
 * dir, whose `commondir` file names the repository's common dir. A normal repo (`.git` is a directory), a submodule
 * and a `--separate-git-dir` checkout have no `commondir` and are their own main checkout, so they answer `none`.
 * The exception is a submodule checked out inside a linked worktree: it answers with the same submodule in the main
 * checkout of the repository around it.
 * When the common dir is named `.git` the main checkout is its parent. Any other common dir (a submodule's
 * `.git/modules/<name>`, a separate git dir) names its checkout in `core.worktree`, read with `git config`. A bare
 * repository (`bare = true`) has no checkout, but the folder whose `.git` it is (`project/.git`, or `project/.bare`
 * with a `project/.git` file pointing at it) can hold a project config, so that folder is the answer. With
 * `extensions.worktreeConfig` on, git keeps `core.bare` and `core.worktree` in the common dir's `config.worktree`
 * (`git sparse-checkout init` moves them there), so that file is read too and wins over `config`. Nothing here reads
 * the process's `GIT_*` variables.
 *
 * Never throws. `unknown` is a linked worktree whose main checkout cannot be told: an unreadable file, a missing git
 * dir, git missing or timing out, a separate git dir that records no `core.worktree` (what `git init
 * --separate-git-dir` writes), or a bare repository no folder points at. Callers must not treat it as `none`.
 * Definite answers are cached for minutes, failed lookups for seconds, at most 256 roots, with one lookup in flight
 * per root.
 */
export async function resolveMainCheckout(worktreeRoot: string): Promise<MainCheckout> {
  const root = path.resolve(worktreeRoot);
  const cached = cache.get(root);
  if (cached && cached.expiresAt > Date.now()) return cached.main;

  const pending = inFlight.get(root);
  if (pending) return pending;

  const lookup = lookupMainCheckout(root)
    .catch((error: unknown): Lookup => {
      logger.debug(`[git-main-checkout] main checkout lookup failed: ${error instanceof Error ? error.message : String(error)}`);
      return { main: { kind: 'unknown' }, definite: false };
    })
    .then((result) => {
      remember(root, result);
      return result.main;
    })
    .finally(() => {
      inFlight.delete(root);
    });
  inFlight.set(root, lookup);
  return lookup;
}

function remember(root: string, { main, definite }: Lookup): void {
  cache.delete(root);
  while (cache.size >= MAX_CACHED_ROOTS) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  cache.set(root, { main, expiresAt: Date.now() + (definite ? RESOLVED_TTL_MS : UNKNOWN_TTL_MS) });
}

async function lookupMainCheckout(root: string): Promise<Lookup> {
  const dotGit = path.join(root, '.git');
  try {
    if (!(await lstat(dotGit)).isFile()) return { main: { kind: 'none' }, definite: true };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { main: { kind: 'none' }, definite: true };
    throw error;
  }

  const gitDir = await readGitDirPointer(root);
  if (!gitDir) {
    logger.debug('[git-main-checkout] .git file names no git dir: main checkout unknown');
    return { main: { kind: 'unknown' }, definite: false };
  }

  let commonDirText: string;
  try {
    commonDirText = await readFile(path.join(gitDir, 'commondir'), 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') throw error;
    await lstat(gitDir); // a git dir that is gone (repository moved or deleted) throws: unknown, not `none`
    return isSubmoduleOfLinkedWorktree(gitDir) ? lookupSubmoduleInMainCheckout(root) : { main: { kind: 'none' }, definite: true };
  }
  const commonDir =path.resolve(gitDir, commonDirText.trim());

  const config = await readFile(path.join(commonDir, 'config'), 'utf8');
  const usesWorktreeConfig = /^\s*worktreeConfig\s*=\s*true\s*$/im.test(config);
  const worktreeConfig = usesWorktreeConfig ? await readIfExists(path.join(commonDir, 'config.worktree')) : '';
  const isBare = (bareSetting(worktreeConfig) ?? bareSetting(config)) === 'true';
  const namesWorktree = [worktreeConfig, config].some((text) => /^\s*worktree\s*=/im.test(text));
  if (isBare) {
    const dir = await folderOfBareRepository(commonDir);
    if (!dir) logger.debug(`[git-main-checkout] ${commonDir} is a bare repository no folder points at: main checkout unknown`);
    return { main: dir ? { kind: 'bare', dir } : { kind: 'unknown' }, definite: true };
  }
  if (!namesWorktree && path.basename(commonDir) === '.git') {
    return { main: { kind: 'checkout', dir: path.dirname(commonDir) }, definite: true };
  }
  return mainCheckoutFromCoreWorktree(root, commonDir, usesWorktreeConfig ? ['config.worktree', 'config'] : ['config']);
}

/** Git keeps the git dir of a submodule checked out in a linked worktree in `<common dir>/worktrees/<id>/modules/<name>`. */
function isSubmoduleOfLinkedWorktree(gitDir: string): boolean {
  const segments = gitDir.split(path.sep);
  return segments.some((segment, i) => segment === 'worktrees' && segments[i + 2] === 'modules');
}

/**
 * The same submodule in the main checkout of the repository around it (`wt/sub` gives `main/sub`). A nested submodule
 * recurses through its parent submodule. A bare repository has no submodule checkouts, so there is none to follow.
 */
async function lookupSubmoduleInMainCheckout(root: string): Promise<Lookup> {
  const superRoot = await enclosingRepositoryRoot(root);
  if (!superRoot) return { main: { kind: 'unknown' }, definite: false };
  const { main, definite } = await lookupMainCheckout(superRoot);
  if (main.kind === 'checkout') {
    return { main: { kind: 'checkout', dir: path.join(main.dir, path.relative(superRoot, root)) }, definite };
  }
  return { main: main.kind === 'unknown' ? main : { kind: 'none' }, definite };
}

/** The nearest directory above `dir` that has a `.git` entry. */
async function enclosingRepositoryRoot(dir: string): Promise<string | undefined> {
  let current = dir;
  while (path.dirname(current) !== current) {
    current = path.dirname(current);
    try {
      await lstat(path.join(current, '.git'));
      return current;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return undefined;
}

/** The git dir named by the `.git` file of `dir`, or `undefined` when the file names none. */
async function readGitDirPointer(dir: string): Promise<string | undefined> {
  const match = /^gitdir:\s*(.+?)\s*$/m.exec(await readFile(path.join(dir, '.git'), 'utf8'));
  return match ? path.resolve(dir, match[1]) : undefined;
}

/** The folder a bare repository serves: its parent, when the repository is that folder's `.git` or its `.git` file points at it. */
async function folderOfBareRepository(commonDir: string): Promise<string | undefined> {
  const parent = path.dirname(commonDir);
  if (path.basename(commonDir) === '.git') return parent;
  try {
    return (await readGitDirPointer(parent)) === commonDir ? parent : undefined;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'EISDIR') return undefined;
    throw error;
  }
}

/** The last `bare` value in a git config text, lower-cased, or `undefined` when it sets none. */
function bareSetting(config: string): string | undefined {
  return [...config.matchAll(/^\s*bare\s*=\s*(\w+)\s*$/gim)].at(-1)?.[1].toLowerCase();
}

async function readIfExists(file: string): Promise<string> {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}

/** Asks each config file in turn, highest precedence first; `git config` exits 1 when a file is missing or has no such key. */
async function mainCheckoutFromCoreWorktree(root: string, commonDir: string, configFiles: string[]): Promise<Lookup> {
  for (const file of configFiles) {
    const result = await exec('git', ['config', '--file', path.join(commonDir, file), '--get', 'core.worktree'], {
      cwd: root,
      timeout: GIT_TIMEOUT_MS,
      closeStdin: true,
      unsetEnv: GIT_ENV_TO_UNSET
    });
    const value = result.stdout.trim();
    if (result.code === 0 && value) {
      const main = path.resolve(commonDir, value);
      return { main: main === root ? { kind: 'none' } : { kind: 'checkout', dir: main }, definite: true };
    }
    if (result.code !== 1) {
      logger.debug(`[git-main-checkout] git config exited with code ${result.code}: main checkout unknown`);
      return { main: { kind: 'unknown' }, definite: false };
    }
  }
  logger.debug(`[git-main-checkout] ${commonDir} names no checkout (no core.worktree): main checkout unknown`);
  return { main: { kind: 'unknown' }, definite: true };
}
