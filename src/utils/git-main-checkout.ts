import path from 'node:path';
import { lstat } from 'node:fs/promises';
import { exec } from '@/utils/exec.js';
import { logger } from '@/utils/logger.js';

const GIT_TIMEOUT_MS = 2000;

/** Definite answers only (linked worktree or not), so a transient git failure is retried on the next call. */
const resolved = new Map<string, string | undefined>();

/**
 * The main checkout root when `worktreeRoot` is a linked git worktree, else `undefined`.
 *
 * A normal repo (`.git` is a directory) and a directory without `.git` answer from one `lstat`, with no git process.
 * A `.git` file marks a linked worktree or a submodule; `git rev-parse --git-dir --git-common-dir` tells them apart
 * (a submodule's two dirs are equal). A bare repository's common dir is not named `.git`, so it has no main checkout
 * root. Never throws: git missing, timing out or failing yields `undefined`, exactly as if the directory were not a
 * linked worktree.
 */
export async function resolveMainCheckoutRoot(worktreeRoot: string): Promise<string | undefined> {
  const root = path.resolve(worktreeRoot);
  if (resolved.has(root)) return resolved.get(root);

  try {
    if (!(await lstat(path.join(root, '.git'))).isFile()) {
      return remember(root, undefined);
    }
  } catch {
    return undefined;
  }

  try {
    const result = await exec('git', ['rev-parse', '--git-dir', '--git-common-dir'], {
      cwd: root,
      timeout: GIT_TIMEOUT_MS,
      closeStdin: true
    });
    if (result.code !== 0) {
      logger.debug(`[git-main-checkout] git rev-parse exited with code ${result.code}: main checkout unknown`);
      return undefined;
    }
    const [gitDirOut, commonDirOut] = result.stdout.split(/\r?\n/).map((line) => line.trim());
    if (!gitDirOut || !commonDirOut) {
      logger.debug('[git-main-checkout] git rev-parse output incomplete: main checkout unknown');
      return undefined;
    }
    const gitDir = path.resolve(root, gitDirOut);
    const commonDir = path.resolve(root, commonDirOut);
    if (gitDir === commonDir || path.basename(commonDir) !== '.git') {
      return remember(root, undefined);
    }
    return remember(root, path.dirname(commonDir));
  } catch (error) {
    logger.debug(`[git-main-checkout] main checkout lookup failed: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

function remember(root: string, main: string | undefined): string | undefined {
  resolved.set(root, main);
  return main;
}
