/**
 * Uninstall runner for `codemie analytics sync uninstall`.
 *
 * Removes the OS scheduler job, the settings file holding the webhook/git configuration, and
 * (AC12) the local working copy the git target keeps on disk. Both last-sent markers
 * (`~/.codemie/analytics-last-sent` for the webhook target, `~/.codemie/analytics-last-sent-git`
 * for the git target) and the run log are never touched — removing delivery is not the same
 * as forgetting history, and a later re-install should not re-send or duplicate what was
 * already sent. Every side effect is injected via {@link UninstallDeps} so tests run without
 * touching the real scheduler or filesystem. The job and settings removal runs inside the
 * machine's `teardown` (the local folder's clients, leftovers and records around it), which
 * calls it once; a teardown that throws before that leaves both, and what it removed before a
 * later step threw stays removed. Settings that are missing
 * leave the jobs of this home to the search by command, with the platform's default name tried
 * as well.
 *
 * `runUninstall` never throws and never calls `process.exit`.
 */

import { rm, stat } from 'fs/promises';

import { deleteSyncSettings, loadSyncSettings } from './config-store.js';
import { errorMessage } from './redact.js';
import { resolve } from 'path';

import { getCodemieHome, isSamePath } from '@/utils/paths.js';

import {
  createRealSchedulerDeps,
  createScheduler,
  defaultSchedulerName,
  findSyncJobs,
  resolveSchedulerName,
  sameSchedulerName
} from './scheduler/index.js';
import { isSyncJobCommand } from './scheduler/generators.js';
import type { FoundSyncJob, Scheduler } from './scheduler/index.js';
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
  /** The sync jobs found by their command; asked only when no settings file exists. */
  findSyncJobs?(): Promise<FoundSyncJob[]>;
  /** The machine's removal around the uninstall's own; answers whether it took anything away. */
  teardown?(removeInstall: () => Promise<void>): Promise<boolean>;
}

/**
 * Whether a found sync job is of this home: its `CODEMIE_HOME` names this run's CodeMie home; with none, when this run
 * has no `CODEMIE_HOME`, or under the platform's default name.
 */
function isOfThisHome(job: FoundSyncJob): boolean {
  const jobHome = job.command.env.CODEMIE_HOME;
  if (jobHome !== undefined) return isSamePath(resolve(jobHome), resolve(getCodemieHome()));
  if (!process.env.CODEMIE_HOME) return true;
  return sameSchedulerName(job.name, defaultSchedulerName(process.platform), process.platform);
}

/**
 * The jobs of this home when the settings are missing: those the search found by their command, and the platform's
 * default name unless the search found it or its command was read and is not a sync run of this home. A search that
 * fails or times out answers none, and the platform's default name is tried as well.
 */
async function lostSettingsJobs(deps: UninstallDeps, findSyncJobs: () => Promise<FoundSyncJob[]>): Promise<{ found: string[]; fallback?: string }> {
  const found = (await findSyncJobs()).filter(isOfThisHome).map((job) => job.name);
  const name = defaultSchedulerName(process.platform);
  if (found.some((job) => sameSchedulerName(job, name, process.platform))) return { found };
  const command = await deps.schedulerFor(name).command();
  if (command !== null && !(isSyncJobCommand(command) && isOfThisHome({ name, command }))) return { found };
  return { found, fallback: name };
}

export async function runUninstall(deps: UninstallDeps): Promise<number> {
  let unregistered = false;
  let deleted = false;
  let workingCopyRemoved: boolean;
  let tornDown = false;
  const jobsLeft: string[] = [];
  try {
    const settings = await deps.loadSettings();
    const { found, fallback } = settings === null && deps.findSyncJobs
      ? await lostSettingsJobs(deps, deps.findSyncJobs)
      : { found: [], fallback: resolveSchedulerName(settings ?? {}, process.platform) };
    // A found job that stays is a job left; the settings' job name, or the platform's default name tried as well, is
    // not one when it was not registered.
    const removeInstall = async (): Promise<void> => {
      for (const name of found) {
        if (await deps.schedulerFor(name).unregister()) unregistered = true;
        else jobsLeft.push(name);
      }
      if (fallback !== undefined && (await deps.schedulerFor(fallback).unregister())) unregistered = true;
      deleted = await deps.deleteSettings();
    };
    tornDown = deps.teardown ? await deps.teardown(removeInstall) : (await removeInstall(), false);
    workingCopyRemoved = await deps.removeWorkingCopy();
  } catch (err) {
    // Nothing after a failure is removed: what was not removed yet stays (the settings among it
    // keep the job name known) and uninstall can be retried; what was removed before stays removed.
    deps.print(`Uninstall failed: ${errorMessage(err)}`);
    return 1;
  }

  if (!unregistered && !deleted && !workingCopyRemoved && !tornDown && jobsLeft.length === 0) {
    deps.print('Nothing to remove: analytics sync is not installed.');
    return 0;
  }

  if (jobsLeft.length > 0) {
    deps.print(`Analytics sync uninstalled, but the OS job ${jobsLeft.join(', ')} could not be removed.`);
    if (deleted) deps.print('  The sync settings were removed.');
  } else {
    deps.print('Analytics sync uninstalled.');
    deps.print('  The OS job and the sync settings were removed.');
  }
  if (workingCopyRemoved) {
    deps.print('  The local git working copy was removed.');
  }
  deps.print('  The last-sent markers (webhook and git) and the run log were kept.');
  return jobsLeft.length > 0 ? 1 : 0;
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
    },
    findSyncJobs: () => findSyncJobs(createRealSchedulerDeps()),
    teardown: async (removeInstall) => {
      const { uninstallTeardown } = await import('../../shared/analytics-collection/local.js');
      return (await uninstallTeardown())(removeInstall);
    }
  };
}
