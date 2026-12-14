/**
 * Uninstall runner for `codemie analytics sync uninstall`.
 *
 * Removes the OS scheduler job, the settings file holding the webhook/git configuration, and
 * (AC12) the local working copy the git target keeps on disk. When the OS refuses to remove a
 * job, the settings go but the file keeps the names of the jobs left or not checked alone, so
 * running the uninstall again finds them; the summary names each such job with the OS's reason.
 * Both last-sent markers (`~/.codemie/analytics-last-sent` for the webhook target,
 * `~/.codemie/analytics-last-sent-git` for the git target) and the run log are never touched —
 * removing delivery is not the same as forgetting history, and a later re-install should not re-send
 * or duplicate what was already sent. Every side effect is injected via {@link UninstallDeps} so
 * tests run without touching the real scheduler or filesystem. The job and settings removal runs
 * inside the machine's `teardown` (the local folder's clients, leftovers and records around it),
 * which calls it once; a teardown that throws before that leaves both, and what it removed before a
 * later step threw stays removed. Settings that are missing leave the jobs of this home to the
 * search by command, with the names a refused uninstall kept in the file and the platform's default
 * name tried as well. A job tried by its name (the settings' name, or the platform's default one) is
 * removed only when it is the CLI's own, decided from what it runs (`./scheduler/ownership.ts`).
 *
 * `runUninstall` never throws and never calls `process.exit`.
 */

import { rm, stat } from 'fs/promises';

import { deleteSyncSettings, loadSyncSettings } from './config-store.js';
import { readSyncSettingsRaw, writeNameOnlySyncSettings } from './settings-raw.js';
import { errorMessage, firstReasonLine } from './redact.js';

import {
  createRealSchedulerDeps,
  createScheduler,
  defaultSchedulerName,
  findSyncJobs,
  isOfThisHome,
  manualRemoveCommand,
  ownedKeptNames,
  resolveSchedulerName,
  sameSchedulerName
} from './scheduler/index.js';
import type { FoundSyncJob, Scheduler } from './scheduler/index.js';
import { classifyCommand, classifyScheduler, keptJobNotice } from './scheduler/ownership.js';
import type { SyncSettings } from './types.js';
import { gitWorkingCopyPath } from './targets/git-target.js';

/** Every side effect `runUninstall` needs, injected so tests run without a real scheduler or
 * fs. `createRealUninstallDeps()` below wires the real ones. */
export interface UninstallDeps {
  /** Throws on an unreadable/invalid settings file; `null` means no settings file exists
   * (the default scheduler name is then used). */
  loadSettings(): Promise<SyncSettings | null>;
  /** A scheduler bound to the given OS job name. Its `unregister()` removes the job whether
   * enabled or disabled (tolerant of it being absent) and answers whether it was removed, with
   * the OS's reason and command when it was not. */
  schedulerFor(name: string): Scheduler;
  /** Deletes the settings file and reports whether it existed. */
  deleteSettings(): Promise<boolean>;
  /** The settings file as stored, or `null` when there is none; read for the job names a refused uninstall kept. */
  readSettingsRaw(): Promise<string | null>;
  /** Replaces the settings file with the job names alone (`taskName`, `taskNames`): written in place of the deletion
   * when a job could not be removed or checked, so running the uninstall again finds it. */
  writeNameOnlySettings(taskName: string, taskNames: string[]): Promise<void>;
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
 * The jobs of this home when the settings are missing: those the search found by their command; the names a refused
 * uninstall kept in the file (`kept`, those of this home not found by the search); and the platform's default name
 * unless the search found it, it is kept, or its command was read and is not a sync run of this home. A search that
 * fails or times out answers none, and the platform's default name is tried as well.
 */
async function lostSettingsJobs(
  deps: UninstallDeps,
  findSyncJobs: () => Promise<FoundSyncJob[]>
): Promise<{ found: string[]; kept: string[]; fallback?: string }> {
  const found = (await findSyncJobs()).filter(isOfThisHome).map((job) => job.name);
  const same = (a: string, b: string): boolean => sameSchedulerName(a, b, process.platform);
  const kept = (await ownedKeptNames(await deps.readSettingsRaw(), (name) => deps.schedulerFor(name).command()))
    .filter((name) => !found.some((job) => same(job, name)));
  const name = defaultSchedulerName(process.platform);
  if ([...found, ...kept].some((job) => same(job, name))) return { found, kept };
  const jobClass = classifyCommand(name, await deps.schedulerFor(name).command(), false);
  if (jobClass === 'foreign-readable' || jobClass === 'other-home') return { found, kept };
  return { found, kept, fallback: name };
}

/**
 * What to do with the job tried by its name, decided from what it runs (`./scheduler/ownership.ts`): `remove` the CLI's
 * own; `foreign` (after printing why it is kept) any other; `untold` when neither its presence nor what it runs can be
 * told and no settings file names it: it is not removed, and nobody may have installed it, so it gets no line.
 */
async function namedJob(deps: UninstallDeps, name: string, recorded: boolean): Promise<'remove' | 'foreign' | 'untold'> {
  const { presence, jobClass } = await classifyScheduler(name, deps.schedulerFor(name), recorded);
  if (jobClass === 'foreign-unreadable' && presence === 'unknown') return 'untold';
  const notice = keptJobNotice(name, jobClass, manualRemoveCommand(name, process.platform));
  if (notice === null) return 'remove';
  deps.print(notice);
  return 'foreign';
}

/** A job the uninstall could not remove or check, with what the OS answered. */
interface JobLine {
  name: string;
  reason?: string;
  command?: string;
}

/** What `runUninstall` removed and left, for its summary; filled as the uninstall goes. */
interface UninstallResult {
  /** The jobs unregistered, in the order they were. */
  removed: string[];
  jobsLeft: JobLine[];
  /** The tasks tried by their name and left alone: they are not the CLI's own. */
  foreign: string[];
  deleted: boolean;
  workingCopyRemoved: boolean;
  /** The jobs not unregistered whose presence the scheduler could not tell: a found job, the settings' job name, or a
   * kept one. */
  unchecked: JobLine[];
  /** The line for no job unregistered, none left, none foreign and none unchecked; `undefined` when the platform's default name,
   * tried with the settings lost, answered `unknown`. */
  noJobLine?: string;
  /** How many job names the name-only settings file keeps; 0 when it was not written. */
  keptNames: number;
  /** Whether settings loaded before the uninstall. */
  hadSettings: boolean;
  /** The line naming how the settings file could not be kept or removed, in place of the settings line. */
  settingsFailure?: string;
  /** The deletion's own error when the settings could be neither kept as the job names nor removed. */
  deletionError?: unknown;
}

/** The jobs an uninstall tries, in this order: found by their command, kept by a refused uninstall, and the name of
 * the settings or the platform's default name. */
interface UninstallJobs {
  found: string[];
  kept: string[];
  fallback?: string;
}

/** The line of the OS's reason for a job, `  <command>: <first non-empty line>` redacted, or none without a reason. */
function reasonLine(job: JobLine): string[] {
  const text = firstReasonLine(job.reason);
  if (text === undefined) return [];
  return [job.command === undefined ? `  ${text}` : `  ${job.command}: ${text}`];
}

/** The settings line: removed, kept as the job names, or why neither. */
function settingsLine(result: UninstallResult): string | undefined {
  if (result.settingsFailure !== undefined) return result.settingsFailure;
  if (result.keptNames > 0) {
    const names = result.keptNames > 1 ? "the jobs' names, so running the uninstall again finds them" : "the job's name, so running the uninstall again finds it";
    return result.hadSettings ? `  The sync settings were removed; the file keeps ${names}.` : `  The sync settings file keeps ${names}.`;
  }
  return result.deleted ? '  The sync settings were removed.' : undefined;
}

/** Prints the summary of an uninstall that removed or left something and answers its exit code. */
function printSummary(deps: UninstallDeps, result: UninstallResult): number {
  const { removed, jobsLeft, foreign, workingCopyRemoved, unchecked, noJobLine } = result;
  const leftNames = jobsLeft.map((job) => job.name).join(', ');
  if (result.deletionError !== undefined) {
    deps.print(jobsLeft.length > 0 ? `Uninstall failed, and the OS job ${leftNames} could not be removed.` : 'Uninstall failed.');
  } else {
    deps.print(
      jobsLeft.length > 0 ? `Analytics sync uninstalled, but the OS job ${leftNames} could not be removed.` : 'Analytics sync uninstalled.'
    );
  }
  for (const job of jobsLeft) reasonLine(job).forEach((line) => deps.print(line));
  for (const name of removed) deps.print(`  The OS job ${name} was removed.`);
  for (const name of foreign) deps.print(`  The OS task ${name} was kept.`);
  for (const job of unchecked) {
    deps.print(`  The OS job ${job.name} could not be checked: it may still be registered.`);
    reasonLine(job).forEach((line) => deps.print(line));
  }
  const noJob = [removed, jobsLeft, foreign, unchecked].every((jobs) => jobs.length === 0);
  if (noJob && noJobLine !== undefined) deps.print(noJobLine);
  const settings = settingsLine(result);
  if (settings !== undefined) deps.print(settings);
  if (workingCopyRemoved) deps.print('  The local git working copy was removed.');
  deps.print('  The last-sent markers (webhook and git) and the run log were kept.');
  return jobsLeft.length > 0 || result.settingsFailure !== undefined ? 1 : 0;
}

/** The names the name-only file keeps: every left job's, then every unchecked one's, each once; `taskName` is the first
 * that is not the platform's default name, else the default. */
function namesToKeep(jobsLeft: JobLine[], unchecked: JobLine[]): { taskName: string; taskNames: string[] } {
  const same = (a: string, b: string): boolean => sameSchedulerName(a, b, process.platform);
  const taskNames: string[] = [];
  for (const { name } of [...jobsLeft, ...unchecked]) {
    if (!taskNames.some((kept) => same(kept, name))) taskNames.push(name);
  }
  const name = defaultSchedulerName(process.platform);
  const taskName = taskNames.find((job) => !same(job, name)) ?? name;
  return { taskName, taskNames };
}

/** Unregisters every job of `jobs` that is the CLI's own and records it removed, left or unchecked; a job tried by its
 * name that is not the CLI's is recorded foreign. */
async function removeJobs(deps: UninstallDeps, result: UninstallResult, jobs: UninstallJobs): Promise<void> {
  const { found, kept, fallback } = jobs;
  // A job not removed is left when it is still there and unchecked when that cannot be told: a found job, the
  // settings' job name or a kept one. The platform's default name tried with the settings lost, which nobody may have
  // installed, gets no line when it cannot be told. A found job gone after `unregister()` answered not removed counts as
  // removed, since the search saw its file; a kept or fallback name gone then gets no line.
  const named = [
    ...found.map((name) => ({ name, own: true, searched: true })),
    ...kept.map((name) => ({ name, own: true, searched: false }))
  ];
  if (fallback !== undefined) {
    const decision = await namedJob(deps, fallback, result.hadSettings);
    if (decision === 'remove') named.push({ name: fallback, own: result.hadSettings, searched: false });
    else if (decision === 'foreign') result.foreign.push(fallback);
    else result.noJobLine = undefined;
  }
  for (const { name, own, searched } of named) {
    const scheduler = deps.schedulerFor(name);
    const answer = await scheduler.unregister();
    if (answer.removed) {
      result.removed.push(name);
      continue;
    }
    const line: JobLine = { name, reason: answer.reason, command: answer.command };
    const presence = await scheduler.exists();
    if (presence === 'present') result.jobsLeft.push(line);
    else if (presence === 'absent' && searched) result.removed.push(name);
    else if (presence === 'unknown' && own) result.unchecked.push(line);
    else if (presence === 'unknown') result.noJobLine = undefined;
  }
}

/**
 * Deletes the settings, or with a job left or unchecked replaces them with the job names alone. A write that throws
 * deletes them instead; a deletion that throws then is recorded and rethrown, so the teardown stops.
 */
async function settleSettings(deps: UninstallDeps, result: UninstallResult): Promise<void> {
  if (result.jobsLeft.length === 0 && result.unchecked.length === 0) {
    result.deleted = await deps.deleteSettings();
    return;
  }
  const { taskName, taskNames } = namesToKeep(result.jobsLeft, result.unchecked);
  let writeError: unknown;
  try {
    await deps.writeNameOnlySettings(taskName, taskNames);
    result.keptNames = taskNames.length;
    return;
  } catch (err) {
    writeError = err;
  }
  try {
    result.deleted = await deps.deleteSettings();
  } catch (deleteErr) {
    result.settingsFailure = `  The sync settings could not be removed (${errorMessage(deleteErr)}); the job keeps running with them until it is removed.`;
    result.deletionError = deleteErr;
    throw deleteErr;
  }
  const names = taskNames.length > 1 ? "The jobs' names" : "The job's name";
  const notKept = `  ${names} could not be kept for a retry (${errorMessage(writeError)})`;
  result.settingsFailure = result.deleted ? `${notKept}; the sync settings were removed.` : `${notKept}.`;
}

/**
 * Removes the analytics sync install — the OS jobs, the settings, the git working copy — inside the machine's teardown,
 * prints what was removed, left or not checked, and answers the exit code: 1 when a job the OS refused to remove is
 * still there or the job names could not be kept, else 0. Never rejects: a failure is printed and answers 1.
 */
export async function runUninstall(deps: UninstallDeps): Promise<number> {
  const result: UninstallResult = {
    removed: [], jobsLeft: [], foreign: [], deleted: false, workingCopyRemoved: false, unchecked: [], keptNames: 0, hadSettings: false
  };
  let tornDown = false;
  try {
    const settings = await deps.loadSettings();
    result.hadSettings = settings !== null;
    const jobs: UninstallJobs = settings === null && deps.findSyncJobs
      ? await lostSettingsJobs(deps, deps.findSyncJobs)
      : { found: [], kept: [], fallback: resolveSchedulerName(settings ?? {}, process.platform) };
    result.noJobLine = settings === null ? '  No OS job of analytics sync was found.' : `  No OS job named ${jobs.fallback} was found.`;
    const removeInstall = async (): Promise<void> => {
      await removeJobs(deps, result, jobs);
      await settleSettings(deps, result);
    };
    tornDown = deps.teardown ? await deps.teardown(removeInstall) : (await removeInstall(), false);
    result.workingCopyRemoved = await deps.removeWorkingCopy();
  } catch (err) {
    // The settings could be neither kept as the job names nor removed: the summary names the left job and why.
    if (result.deletionError !== undefined && err === result.deletionError) return printSummary(deps, result);
    // Nothing after a failure is removed: what was not removed yet stays (a settings file among it
    // keeps the job name known) and uninstall can be retried; what was removed before stays removed.
    deps.print(`Uninstall failed: ${errorMessage(err)}`);
    return 1;
  }

  const { removed, deleted, workingCopyRemoved, jobsLeft, foreign, unchecked } = result;
  const jobsTouched = [removed, jobsLeft, foreign, unchecked].some((jobs) => jobs.length > 0);
  if (!jobsTouched && !deleted && !workingCopyRemoved && !tornDown) {
    deps.print('Nothing to remove: analytics sync is not installed.');
    return 0;
  }
  return printSummary(deps, result);
}

/** Real dependencies for `runUninstall`: the real scheduler and settings store, the git
 * target's working-copy removal, and `console.log`. */
export function createRealUninstallDeps(): UninstallDeps {
  return {
    loadSettings: () => loadSyncSettings(),
    schedulerFor: (name: string) => createScheduler(createRealSchedulerDeps(), name),
    deleteSettings: () => deleteSyncSettings(),
    readSettingsRaw: () => readSyncSettingsRaw(),
    writeNameOnlySettings: (taskName: string, taskNames: string[]) => writeNameOnlySyncSettings(taskName, taskNames),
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
