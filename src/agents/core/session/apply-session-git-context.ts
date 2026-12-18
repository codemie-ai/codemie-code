import { logger } from '../../../utils/logger.js';
import { resolveSessionGitContext, type SessionGitContext } from '../../../utils/processes.js';
import type { Session } from './types.js';
import { SessionStore } from './SessionStore.js';

/**
 * Write a resolved git context into a record as one unit: project root, repository and branch.
 * The branch is cleared when the context has none, so a stale branch of another repo never stays.
 */
export function applyGitContext(record: Session, ctx: SessionGitContext): void {
  record.workingDirectory = ctx.root;
  record.repository = ctx.repository;
  if (ctx.branch) {
    record.gitBranch = ctx.branch;
  } else {
    delete record.gitBranch;
  }
}

/** True when the record's own working directory already resolves to a repository. */
export async function recordResolvesToRepo(record: Pick<Session, 'workingDirectory'>): Promise<boolean> {
  if (!record.workingDirectory) return false;
  return (await resolveSessionGitContext(record.workingDirectory)) !== undefined;
}

/**
 * The "first resolving cwd only" rule. A session may start in a non-git parent folder and only
 * later report the clone it works in. The first reported cwd that resolves to a repository is
 * applied to the record; once the record resolves to a repository, nothing changes it again.
 *
 * @returns true when the record was updated
 */
export async function applyFirstResolvingCwd(
  sessionStore: SessionStore,
  sessionId: string,
  candidateCwds: string[]
): Promise<boolean> {
  if (candidateCwds.length === 0) return false;
  try {
    const record = await sessionStore.loadSession(sessionId);
    if (!record || (await recordResolvesToRepo(record))) return false;

    for (const cwd of candidateCwds) {
      const ctx = await resolveSessionGitContext(cwd);
      if (!ctx) continue;
      applyGitContext(record, ctx);
      await sessionStore.saveSession(record);
      logger.debug(`[SessionGit] Session ${sessionId} attributed to ${ctx.repository} (${ctx.root})`);
      return true;
    }
  } catch (error) {
    logger.debug('[SessionGit] Could not apply the first resolving cwd:', error);
  }
  return false;
}
