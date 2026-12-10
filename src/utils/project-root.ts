import { existsSync } from 'fs';
import { dirname, join, relative, isAbsolute } from 'path';

/**
 * Resolve the project root by walking up from `startDir` looking for a
 * `.git` entry (directory for a normal checkout, file for a git worktree or
 * submodule). Falls back to `startDir` itself if no `.git` is found before
 * reaching the filesystem root.
 *
 * @param startDir - Directory to start the walk from. Defaults to `process.cwd()`.
 * @param stopBound - Optional upper bound; when given, the walk never examines levels above it.
 */
export function resolveProjectRoot(startDir: string = process.cwd(), stopBound?: string): string {
  if (stopBound !== undefined) {
    return findRepoRoot(startDir, stopBound) ?? startDir;
  }
  let current = startDir;

  while (true) {
    if (existsSync(join(current, '.git'))) {
      return current;
    }

    const parent = dirname(current);
    if (parent === current) {
      // Reached the filesystem root without finding `.git`.
      return startDir;
    }
    current = parent;
  }
}

/**
 * Walk from `startDir` up to and including `stopBound`, returning the first
 * directory containing a `.git` entry. Returns undefined when none is found or
 * when `startDir` is not at or below `stopBound`. Levels above the bound are
 * never examined.
 */
export function findRepoRoot(startDir: string, stopBound: string): string | undefined {
  const rel = relative(stopBound, startDir);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    return undefined;
  }
  let current = startDir;
  while (true) {
    if (existsSync(join(current, '.git'))) {
      return current;
    }
    if (current === stopBound) {
      return undefined;
    }
    const parent = dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
}
