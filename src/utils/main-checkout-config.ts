import path from 'node:path';
import { access, lstat } from 'node:fs/promises';
import type { MainCheckout } from '@/utils/git-main-checkout.js';
import { getCodemiePath } from '@/utils/paths.js';

const PROJECT_DIR = '.codemie';
const CONFIG_FILE = 'codemie-cli.config.json';

/** Whether the project config of `dir` would be the global config file (`dir` is the home directory). */
export function isGlobalConfigFile(dir: string): boolean {
  const norm = (p: string): string => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  return norm(path.join(dir, PROJECT_DIR, CONFIG_FILE)) === norm(getCodemiePath(CONFIG_FILE));
}

/**
 * The directories outside a linked worktree whose project config also applies to `startDir` inside it, nearest first.
 * Each directory from `startDir` up to the worktree `root` is paired with its counterpart in the main checkout
 * (`worktree/pkg` with `main/pkg`), kept when it holds a project config or may hold one that cannot be read, so the
 * reader fails closed there. A bare repository has no checkout to pair with, so only the folder that holds it counts.
 * The global config file is never a project config. Shared by the hook and `codemie setup`, so both see one answer.
 */
export async function findMainCheckoutConfigDirs(main: MainCheckout, root: string, startDir: string): Promise<string[]> {
  if (main.kind !== 'checkout' && main.kind !== 'bare') return [];
  const candidates: string[] = [];
  if (main.kind === 'checkout') {
    for (let relative = path.relative(root, startDir); relative !== ''; relative = parentOf(relative)) {
      candidates.push(path.join(main.dir, relative));
    }
  }
  candidates.push(main.dir);

  const dirs: string[] = [];
  for (const dir of candidates) {
    if (!isGlobalConfigFile(dir) && await mayHaveProjectConfig(dir)) dirs.push(dir);
  }
  return dirs;
}

/** The parent of a relative path, `''` for a single segment. */
function parentOf(relative: string): string {
  const parent = path.dirname(relative);
  return parent === '.' ? '' : parent;
}

/**
 * A project config that exists, or whose presence cannot be told: the reader decides. A `.codemie` that is a file is
 * the latter (the reader calls it unreadable); a `dir` that is itself missing or a file holds no config.
 */
async function mayHaveProjectConfig(dir: string): Promise<boolean> {
  try {
    await access(path.join(dir, PROJECT_DIR, CONFIG_FILE));
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return false;
    if (code !== 'ENOTDIR') return true;
  }
  try {
    await lstat(path.join(dir, PROJECT_DIR));
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code !== 'ENOENT' && code !== 'ENOTDIR';
  }
}
