import { existsSync, statSync } from 'fs';
import { homedir } from 'os';
import { isAbsolute, join, parse, relative, sep } from 'path';
import { findRepoRoot } from './project-root.js';
import { detectGitBranch } from './processes.js';
import { logger } from './logger.js';

const HEAD_LITERAL = 'HEAD';
const DEFAULT_CONCURRENCY = 4;

/** True only for the exact literal "HEAD" (a detached-HEAD artifact, not a branch). */
export function isHeadLiteral(branch: string | undefined): boolean {
  return branch === HEAD_LITERAL;
}

/** Treat the "HEAD" literal as no branch; keep any real branch as recorded. */
export function sanitizeBranch(branch: string | undefined): string | undefined {
  return isHeadLiteral(branch) ? undefined : branch;
}

/** Returns `p` when it is an absolute path to an existing directory, else undefined. */
export function validDirectory(p: string | undefined): string | undefined {
  if (!p || !isAbsolute(p)) return undefined;
  try {
    return existsSync(p) && statSync(p).isDirectory() ? p : undefined;
  } catch {
    return undefined;
  }
}

export interface ResolvedDir {
  project: string;
  branch?: string;
}

function isUnder(dir: string, root: string): boolean {
  const rel = relative(root, dir);
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

/**
 * Resolves an agent-reported directory to its git repo root and branch.
 * `prepare` does the async work once per distinct (dir, bound); `get` is synchronous.
 * Never throws: git failures yield an entry without a branch.
 */
export class SessionGitResolver {
  private readonly cache = new Map<string, ResolvedDir>();
  private readonly concurrency: number;
  private readonly home: string;

  constructor(opts: { concurrency?: number; home?: string } = {}) {
    this.concurrency = Math.max(1, opts.concurrency ?? DEFAULT_CONCURRENCY);
    this.home = opts.home ?? homedir();
  }

  private key(dir: string, bound?: string): string {
    return `${dir}\u0000${bound ?? ''}`;
  }

  async prepare(entries: { dir?: string; bound?: string }[]): Promise<void> {
    const pending = new Map<string, { dir: string; bound?: string }>();
    for (const e of entries) {
      const dir = validDirectory(e.dir);
      if (!dir) continue;
      const k = this.key(dir, e.bound);
      if (!this.cache.has(k) && !pending.has(k)) pending.set(k, { dir, bound: e.bound });
    }
    const queue = [...pending.entries()];
    const worker = async (): Promise<void> => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        const [k, { dir, bound }] = next;
        this.cache.set(k, await this.resolve(dir, bound));
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.concurrency, queue.length) }, worker));
  }

  get(dir: string | undefined, bound?: string): ResolvedDir | undefined {
    const valid = validDirectory(dir);
    if (!valid) return undefined;
    return this.cache.get(this.key(valid, bound));
  }

  /** Default bound for a dir outside home: at most two path segments from the filesystem root, so a stray
   * .git in /tmp or /srv is never taken as the project. */
  private outsideHomeBound(dir: string): string {
    const root = parse(dir).root;
    const segments = relative(root, dir).split(sep).filter(Boolean);
    return join(root, ...segments.slice(0, 2));
  }

  private async resolve(dir: string, recorded?: string): Promise<ResolvedDir> {
    let root: string | undefined;
    try {
      // Bound: the recorded dir when the effective dir is under it, else home (or a bounded default).
      const defaultBound = isUnder(dir, this.home) ? this.home : this.outsideHomeBound(dir);
      const bound = recorded && isUnder(dir, recorded) ? recorded : defaultBound;
      root = findRepoRoot(dir, bound);
      if (root && root === this.home) root = undefined; // a repo rooted at home is ignored
      if (!root) return { project: dir };
      const branch = await detectGitBranch(dir);
      return { project: root, branch: sanitizeBranch(branch) };
    } catch (error) {
      logger.debug(`[SessionGitResolver] Failed to resolve ${dir}:`, error);
      return { project: root ?? dir };
    }
  }
}
