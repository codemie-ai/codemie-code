/**
 * Resolves the project (working directory) and git branch of an analytics session from the
 * session's own git repo, never exporting the literal "HEAD".
 */

import { UNKNOWN_LABEL } from './unknown-label.js';
import { exec } from './exec.js';
import { detectGitBranch } from './processes.js';
import { logger } from './logger.js';

const DEFAULT_CONCURRENCY = 6;

export interface ResolvedLocation {
  cwd: string | undefined;
  branch: string;
}

export interface SessionLocationResolver {
  resolve(cwds: string[], recordedBranches: string[]): Promise<ResolvedLocation>;
}

/** Small counting semaphore capping concurrent git probes. */
function createLimiter(limit: number): <T>(task: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiters: Array<() => void> = [];
  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (active >= limit) {
      // The finishing task hands its slot over directly, so `active` never dips below the cap.
      await new Promise<void>((resolve) => waiters.push(resolve));
    } else {
      active++;
    }
    try {
      return await task();
    } finally {
      const next = waiters.shift();
      if (next) next();
      else active--;
    }
  };
}

function mostFrequent(values: string[]): string | undefined {
  const counts = new Map<string, number>();
  let best: string | undefined;
  let bestCount = 0;
  for (const value of values) {
    const n = (counts.get(value) ?? 0) + 1;
    counts.set(value, n);
    if (n > bestCount) {
      best = value;
      bestCount = n;
    }
  }
  return best;
}

async function isInsideWorkTree(cwd: string): Promise<boolean> {
  try {
    const result = await exec('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd,
      timeout: 5000,
    });
    return result.code === 0 && result.stdout.trim() === 'true';
  } catch (error) {
    logger.debug(`[SessionLocation] ${cwd} is not inside a git work tree:`, error);
    return false;
  }
}

/**
 * Create a resolver. Probes are memoised per cwd for the resolver's lifetime (including
 * negative results and in-flight promises) and capped at `opts.concurrency` at a time.
 */
export function createSessionLocationResolver(opts?: { concurrency?: number }): SessionLocationResolver {
  const limit = createLimiter(Math.max(1, opts?.concurrency ?? DEFAULT_CONCURRENCY));
  const treeProbes = new Map<string, Promise<boolean>>();
  const branchProbes = new Map<string, Promise<string | undefined>>();

  const inWorkTree = (cwd: string): Promise<boolean> => {
    let probe = treeProbes.get(cwd);
    if (!probe) {
      probe = limit(() => isInsideWorkTree(cwd));
      treeProbes.set(cwd, probe);
    }
    return probe;
  };

  const branchOf = (cwd: string): Promise<string | undefined> => {
    let probe = branchProbes.get(cwd);
    if (!probe) {
      probe = limit(async () => {
        try {
          return await detectGitBranch(cwd);
        } catch (error) {
          logger.debug(`[SessionLocation] Branch probe failed in ${cwd}:`, error);
          return undefined;
        }
      });
      branchProbes.set(cwd, probe);
    }
    return probe;
  };

  return {
    async resolve(cwds: string[], recordedBranches: string[]): Promise<ResolvedLocation> {
      const candidates = cwds.filter((c) => !!c);

      // cwd rule: the latest candidate inside a git work tree, else the first.
      let cwd: string | undefined = candidates[0];
      const inside = await Promise.all(candidates.map((c) => inWorkTree(c)));
      for (let i = candidates.length - 1; i >= 0; i--) {
        if (inside[i]) {
          cwd = candidates[i];
          break;
        }
      }

      // Branch rule: a recorded real branch wins; otherwise ask git in the chosen cwd.
      const real = mostFrequent(recordedBranches.filter((b) => !!b && b !== 'HEAD'));
      if (real) return { cwd, branch: real };
      if (!cwd) return { cwd, branch: UNKNOWN_LABEL };
      const detected = await branchOf(cwd);
      return { cwd, branch: detected ?? UNKNOWN_LABEL };
    },
  };
}
