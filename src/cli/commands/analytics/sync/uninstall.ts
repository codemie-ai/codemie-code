/**
 * Uninstall runner for `codemie analytics sync uninstall`.
 *
 * Removes the OS scheduler job, the settings file holding the webhook/git configuration, and
 * (AC12) the local working copy the git target keeps on disk. Both last-sent markers
 * (`~/.codemie/analytics-last-sent` for the webhook target, `~/.codemie/analytics-last-sent-git`
 * for the git target) and the run log are never touched — removing delivery is not the same
 * as forgetting history, and a later re-install should not re-send or duplicate what was
 * already sent. Every side effect is injected via {@link UninstallDeps} so tests run without
 * touching the real scheduler or filesystem.
 *
 * `runUninstall` never throws and never calls `process.exit`.
 */

import { rm, stat } from 'fs/promises';

import { deleteSyncSettings, loadSyncSettings } from './config-store.js';
import { errorMessage } from './redact.js';
import { createRealSchedulerDeps, createScheduler, manualRemoveCommand, resolveSchedulerName } from './scheduler/index.js';
import { classifyScheduler } from './scheduler/ownership.js';
import type { Scheduler } from './scheduler/index.js';
import type { SyncSettings } from './types.js';
import { gitWorkingCopyPath } from './targets/git-target.js';

/** Every side effect `runUninstall` needs, injected so tests run without a real scheduler or
 * fs. `createRealUninstallDeps()` below wires the real ones. */
export interface UninstallDeps {
  /** Throws on an unreadable/invalid settings file; `null` means no settings file exists
   * (the default scheduler name is then used). */
  loadSettings(): Promise<SyncSettings | null>;
  /** A scheduler bound to the given OS job name. Its `unregister()` removes the job whether
   * enabled or disabled (tolerant of it being absent) and reports whether it was present. */
  schedulerFor(name: string): Scheduler;
  /** Deletes the settings file and reports whether it existed. */
  deleteSettings(): Promise<boolean>;
  /** Removes the git target's local working copy ({@link gitWorkingCopyPath}) and reports
   * whether it existed beforehand. Real deps: check existence first (so the boolean is
   * meaningful), then `rm(gitWorkingCopyPath(), { recursive: true, force: true })`. */
  removeWorkingCopy(): Promise<boolean>;
  print(line: string): void;
}

/**
 * Removes the job only when it is the CLI's own, decided from what it runs (same rule as
 * install, `./scheduler/ownership.ts`): a job that runs something else is kept, and so is an
 * unreadable one unless the settings file names it. Returns whether a job was removed and
 * whether one was kept (after printing why).
 */
async function unregisterOwnJob(
  deps: UninstallDeps,
  name: string,
  hasRecord: boolean
): Promise<{ unregistered: boolean; kept: boolean }> {
  const scheduler = deps.schedulerFor(name);
  const jobClass = await classifyScheduler(scheduler, hasRecord);
  if (jobClass === 'foreign-readable') {
    deps.print(`Kept existing task "${name}": it is not a CodeMie CLI job.`);
    return { unregistered: false, kept: true };
  }
  if (jobClass === 'foreign-unreadable') {
    deps.print(
      `Kept existing task "${name}": could not read what it runs. If it is CodeMie's, remove it by hand: ` +
        manualRemoveCommand(name, process.platform)
    );
    return { unregistered: false, kept: true };
  }
  return { unregistered: await scheduler.unregister(), kept: false };
}

export async function runUninstall(deps: UninstallDeps): Promise<number> {
  let unregistered: boolean;
  let kept: boolean;
  let deleted: boolean;
  let workingCopyRemoved: boolean;
  try {
    const settings = await deps.loadSettings();
    const name = resolveSchedulerName(settings ?? {}, process.platform);
    ({ unregistered, kept } = await unregisterOwnJob(deps, name, settings !== null));
    deleted = await deps.deleteSettings();
    workingCopyRemoved = await deps.removeWorkingCopy();
  } catch (err) {
    // Nothing after a failure is removed: settings and working copy are kept so the job name
    // stays known and uninstall can be retried.
    deps.print(`Uninstall failed: ${errorMessage(err)}`);
    return 1;
  }

  if (!unregistered && !kept && !deleted && !workingCopyRemoved) {
    deps.print('Nothing to remove: analytics sync is not installed.');
    return 0;
  }

  deps.print('Analytics sync uninstalled.');
  let removedText: string | null = null;
  if (unregistered && deleted) {
    removedText = 'The OS job and the sync settings were removed';
  } else if (unregistered) {
    removedText = 'The OS job was removed';
  } else if (deleted) {
    removedText = 'The sync settings were removed';
  }
  if (removedText !== null) {
    deps.print(`  ${removedText}${kept ? '; the OS task was kept' : ''}.`);
  } else if (kept) {
    deps.print('  The OS task was kept.');
  }
  if (workingCopyRemoved) {
    deps.print('  The local git working copy was removed.');
  }
  deps.print('  The last-sent markers (webhook and git) and the run log were kept.');
  return 0;
}

/** Real dependencies for `runUninstall`: the real scheduler and settings store, the git
 * target's working-copy removal, and `console.log`. */
export function createRealUninstallDeps(): UninstallDeps {
  return {
    loadSettings: () => loadSyncSettings(),
    schedulerFor: (name: string) => createScheduler(createRealSchedulerDeps(), name),
    deleteSettings: () => deleteSyncSettings(),
    removeWorkingCopy: async (): Promise<boolean> => {
      const path = gitWorkingCopyPath();
      let existed: boolean;
      try {
        await stat(path);
        existed = true;
      } catch {
        existed = false;
      }
      await rm(path, { recursive: true, force: true });
      return existed;
    },
    print: (line: string): void => {
      console.log(line);
    }
  };
}
