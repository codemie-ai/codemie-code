/**
 * The prompt reduction decision for a working directory (EPMCDME-17748), shared by the routes that know a folder but
 * not a session's hook decision: the local report, skill events, model requests through the proxy and Claude Desktop
 * attribution. Read per call, never cached.
 */
import { existsSync } from 'node:fs';
import { reduceBranch } from './analytics-reduction.js';
import type { ReductionScope } from './event-fields/identity-fields.js';
import { isReductionOn, readOptedInProjects } from '@/utils/analytics-reduction-setting.js';

/**
 * Whether reduction is on for `workingDirectory`: the global setting or any project config from it up to the repository
 * root. A directory that is gone (moved or deleted) has no config to read, so it is reduced when any project opted in
 * (fail closed).
 */
export async function isReductionOnForDirectory(workingDirectory: string): Promise<boolean> {
  if (!existsSync(workingDirectory)) {
    if (await isReductionOn({ configDirs: [] })) return true;
    const optedIn = await readOptedInProjects();
    return optedIn === 'unreadable' || optedIn.length > 0;
  }
  let scope: ReductionScope = { configDirs: [workingDirectory], projectUnknown: false };
  try {
    // Lazy: identity-fields pulls in ConfigLoader and the proxy graph
    const { findReductionScope } = await import('./event-fields/identity-fields.js');
    scope = await findReductionScope(workingDirectory);
  } catch {
    // an unreadable directory falls back to the start directory; the global flag still applies
  }
  return isReductionOn(scope);
}

/** The branch as it is sent: cut to its ticket keys when reduction is on for `workingDirectory`. */
export async function branchToSend(branch: string | undefined, workingDirectory: string): Promise<string | undefined> {
  if (!branch) return branch;
  return (await isReductionOnForDirectory(workingDirectory)) ? reduceBranch(branch) : branch;
}
