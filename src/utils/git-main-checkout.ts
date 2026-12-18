import path from 'node:path';
import { lstat, readFile } from 'node:fs/promises';
import { exec } from '@/utils/exec.js';
import { logger } from '@/utils/logger.js';

const GIT_TIMEOUT_MS = 2000;
const RESOLVED_TTL_MS = 5 * 60_000;
const UNKNOWN_TTL_MS = 30_000;
const MAX_CACHED_ROOTS = 256;
const GIT_ENV_TO_UNSET = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE'];

interface Lookup {
  main: string | undefined;
  /** False when a read or git failure left the answer unknown: it is cached only briefly. */
  definite: boolean;
}

const cache = new Map<string, { main: string | undefined; expiresAt: number }>();
const inFlight = new Map<string, Promise<string | undefined>>();

/**
 * The main checkout root when `worktreeRoot` is a linked git worktree, else `undefined`.
 *
 * The answer comes from the repository files, not from a git process: a linked worktree's `.git` file names its git
 * dir, whose `commondir` file names the repository's common dir. A normal repo (`.git` is a directory), a submodule
 * and a `--separate-git-dir` checkout have no `commondir` and are their own main checkout, so they answer
 * `undefined`. When the common dir is named `.git` the main checkout is its parent. Any other common dir (a
 * submodule's `.git/modules/<name>`, a separate git dir) names its checkout in `core.worktree`, read with one git
 * call; a bare repository (`bare = true`) has no checkout at all, and a separate git dir that records no
 * `core.worktree` (what `git init --separate-git-dir` writes) leaves the checkout unknowable from the repository,
 * so its worktrees answer `undefined`. Nothing here reads the process's `GIT_*` variables.
 *
 * Never throws: an unreadable file, git missing or timing out yields `undefined`, exactly as if the directory were not
 * a linked worktree. Definite answers are cached for minutes, unknown ones for seconds, at most 256 roots, with one
 * lookup in flight per root.
 */
export async function resolveMainCheckoutRoot(worktreeRoot: string): Promise<string | undefined> {
  const root = path.resolve(worktreeRoot);
  const cached = cache.get(root);
  if (cached && cached.expiresAt > Date.now()) return cached.main;

  const pending = inFlight.get(root);
  if (pending) return pending;

  const lookup = lookupMainCheckout(root)
    .catch((error: unknown): Lookup => {
      logger.debug(`[git-main-checkout] main checkout lookup failed: ${error instanceof Error ? error.message : String(error)}`);
      return { main: undefined, definite: false };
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
    if (!(await lstat(dotGit)).isFile()) return { main: undefined, definite: true };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { main: undefined, definite: code === 'ENOENT' || code === 'ENOTDIR' };
  }

  const gitDirMatch = /^gitdir:\s*(.+?)\s*$/m.exec(await readFile(dotGit, 'utf8'));
  if (!gitDirMatch) {
    logger.debug('[git-main-checkout] .git file names no git dir: main checkout unknown');
    return { main: undefined, definite: false };
  }
  const gitDir = path.resolve(root, gitDirMatch[1]);

  let commonDirText: string;
  try {
    commonDirText = await readFile(path.join(gitDir, 'commondir'), 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { main: undefined, definite: true };
    throw error;
  }
  const commonDir = path.resolve(gitDir, commonDirText.trim());

  const config = await readFile(path.join(commonDir, 'config'), 'utf8');
  const isBare = /^\s*bare\s*=\s*true\s*$/im.test(config);
  const namesWorktree = /^\s*worktree\s*=/im.test(config);
  if (isBare) {
    logger.debug(`[git-main-checkout] ${commonDir} is a bare repository: no main checkout`);
    return { main: undefined, definite: true };
  }
  if (!namesWorktree && path.basename(commonDir) === '.git') {
    return { main: path.dirname(commonDir), definite: true };
  }
  return mainCheckoutFromCoreWorktree(root, commonDir);
}

async function mainCheckoutFromCoreWorktree(root: string, commonDir: string): Promise<Lookup> {
  const result = await exec('git', ['config', '--file', path.join(commonDir, 'config'), '--get', 'core.worktree'], {
    cwd: root,
    timeout: GIT_TIMEOUT_MS,
    closeStdin: true,
    unsetEnv: GIT_ENV_TO_UNSET
  });
  const value = result.stdout.trim();
  if (result.code === 0 && value) {
    const main = path.resolve(commonDir, value);
    return { main: main === root ? undefined : main, definite: true };
  }
  if (result.code === 1) {
    logger.debug(`[git-main-checkout] ${commonDir} names no checkout (no core.worktree): no main checkout`);
    return { main: undefined, definite: true };
  }
  logger.debug(`[git-main-checkout] git config exited with code ${result.code}: main checkout unknown`);
  return { main: undefined, definite: false };
}
