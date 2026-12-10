/** The job command and the local folder of `codemie analytics sync install`, resolved before any job is touched. */

import { resolveRecordedNode } from '@/utils/recorded-node.js';

import { codemieHomeEnv } from '../../shared/analytics-collection/codemie-home-env.js';
import type { LocalFolderOutcome } from '../../shared/analytics-collection/local-install.js';
import type { InstallDeps } from './install.js';
import type { JobCommand } from './scheduler/index.js';

/**
 * The job command (with `CODEMIE_HOME` when set), then the local folder's outcome; `null` after printing why the
 * install stops: a command that cannot be resolved, a local folder that failed or rejected. With the local folder on,
 * the job records its Node by the rule of the local folder's hooks. `printFailure` prints a thrown error the way the
 * install does.
 */
export async function jobCommandAndLocalFolder(
  deps: InstallDeps,
  printFailure: (deps: InstallDeps, err: unknown) => void
): Promise<{ cmd: JobCommand; local: Exclude<LocalFolderOutcome, { kind: 'failed' }> } | null> {
  let cmd: JobCommand;
  try {
    cmd = { ...(await deps.resolveJobCommand()), env: codemieHomeEnv() };
  } catch (err) {
    printFailure(deps, err);
    deps.print('Nothing was changed.');
    return null;
  }
  let local: LocalFolderOutcome;
  try {
    local = await deps.localFolder();
  } catch (err) {
    printFailure(deps, err);
    deps.print('Nothing was changed.');
    return null;
  }
  if (local.kind === 'failed') {
    for (const line of local.lines) deps.print(line);
    return null;
  }
  if (local.kind === 'local') cmd = { ...cmd, node: await resolveRecordedNode() };
  return { cmd, local };
}
