/**
 * Uninstall runner for `codemie analytics sync uninstall`.
 *
 * Removes the OS scheduler job, the settings file holding the webhook/git configuration, and
 * (AC12) the local working copy the git target keeps on disk. Both last-sent markers
 * (`~/.codemie/analytics-last-sent` for the webhook target, `~/.codemie/analytics-last-sent-git`
 * for the git target) and the run log are never touched — removing delivery is not the same
 * as forgetting history, and a later re-install should not re-send or duplicate what was
 * already sent. Every side effect is injected via {@link UninstallDeps} so tests run without
 * touching the real scheduler or filesystem. The mode's uninstall plan names the jobs to remove,
 * before anything is removed, and the summary lines of what was; the job and settings removal runs
 * inside the mode's `teardown`, which calls it once; a teardown that throws before that leaves both.
 *
 * `runUninstall` never throws and never calls `process.exit`.
 */

import { rm, stat } from 'fs/promises';

import { deleteSyncSettings, loadSyncSettings } from './config-store.js';
import { errorMessage } from './redact.js';
import { createRealSchedulerDeps, createScheduler, findSyncJobs } from './scheduler/index.js';
import type { Scheduler } from './scheduler/index.js';
import type { AskedJob, FoundSyncJob, UninstallPlan } from '../../shared/analytics-collection/types.js';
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
  /** The mode's own removal around the uninstall's: it calls the given removal once, and answers whether its own
   * removal took anything away. */
  teardown(removeInstall: () => Promise<void>): Promise<boolean>;
  /** The mode's names of the jobs to remove and its summary lines. */
  plan: UninstallPlan;
  /** The user's jobs of analytics sync, found by their command; the plan calls it when it needs it. */
  findSyncJobs(): Promise<FoundSyncJob[]>;
}

export async function runUninstall(deps: UninstallDeps): Promise<number> {
  const jobs: string[] = [];
  let deleted = false;
  let workingCopyRemoved: boolean;
  let tornDown: boolean;
  let asked: AskedJob[];
  try {
    const settings = await deps.loadSettings();
    asked = await deps.plan.jobNames(settings, () => deps.findSyncJobs());
    tornDown = await deps.teardown(async () => {
      for (const { name } of asked) {
        if (await deps.schedulerFor(name).unregister()) jobs.push(name);
      }
      deleted = await deps.deleteSettings();
    });
    workingCopyRemoved = await deps.removeWorkingCopy();
  } catch (err) {
    // Nothing after a failure is removed: settings and working copy are kept so the job name
    // stays known and uninstall can be retried.
    deps.print(`Uninstall failed: ${errorMessage(err)}`);
    return 1;
  }

  // A job the search found and could not remove is no "nothing to remove": the summary names it.
  if (jobs.length === 0 && !asked.some((job) => job.seen) && !deleted && !workingCopyRemoved && !tornDown) {
    deps.print('Nothing to remove: analytics sync is not installed.');
    return 0;
  }

  // A job the search found and could not remove fails the uninstall: the job still runs.
  const jobLeft = asked.some((job) => job.seen && !jobs.includes(job.name));
  deps.print(jobLeft ? 'Analytics sync uninstalled, but an OS job could not be removed.' : 'Analytics sync uninstalled.');
  for (const line of deps.plan.summary({ asked, jobs, settings: deleted })) {
    deps.print(line);
  }
  if (workingCopyRemoved) {
    deps.print('  The local git working copy was removed.');
  }
  deps.print('  The last-sent markers (webhook and git) and the run log were kept.');
  return jobLeft ? 1 : 0;
}

/** Real dependencies for `runUninstall`: the real scheduler, its search of the sync jobs and the
 * settings store, the git target's working-copy removal, `console.log`, and the mode's `teardown`
 * and uninstall `plan`. */
export function createRealUninstallDeps(teardown: UninstallDeps['teardown'], plan: UninstallPlan): UninstallDeps {
  return {
    teardown,
    plan,
    findSyncJobs: () => findSyncJobs(createRealSchedulerDeps()),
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
