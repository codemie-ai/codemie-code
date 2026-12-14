/** What `codemie analytics sync install` replaces: the previous settings file and jobs, kept to be put back when the
 * install fails. */

import { DEFAULT_AT, validateAt } from './config-store.js';
import type { InstallDeps } from './install.js';
import { errorMessage } from './redact.js';
import { candidateNames, ownedKeptNames, sameSchedulerName } from './scheduler/index.js';
import type { JobCommand, SavedJobDefinition } from './scheduler/index.js';
import { classifyScheduler, recordedCliNames, type JobClass } from './scheduler/ownership.js';
import { isNameOnlySettings, storedTaskNames } from './settings-raw.js';

/** A CLI job that was enabled before install: its name and the run time it had. */
interface PreviousJob {
  name: string;
  at: string;
}

/** A job under the saved or default name that is not this home's, left alone. */
interface ForeignJob {
  name: string;
  jobClass: JobClass;
}

/** What `install` is about to replace: the settings file as stored and the candidate jobs found. */
export interface PreviousInstall {
  settingsRaw: string | null;
  /** The classification of the chosen name. */
  chosen: JobClass;
  /** The CLI's own jobs, the chosen name included, and the `kept` names: the only names install may unregister. */
  remove: string[];
  /** The `remove` jobs that were enabled: the only ones a rollback registers again. None over a name-only file. */
  jobs: PreviousJob[];
  /** The candidates other than the chosen name that are not this home's. */
  foreign: ForeignJob[];
  /** The job names a refused uninstall kept, when the file holds only those; none otherwise. */
  kept: string[];
}

/**
 * Classifies every candidate once (the chosen name, the saved ones, the platform default) and works out what install
 * removes, what a rollback registers again and what is left alone. A name-only file left by a refused uninstall is no
 * install to restore: its names are only removed. Never throws: a failed probe counts as unknown and unreadable.
 */
export async function snapshotPreviousInstall(deps: InstallDeps, chosenName: string): Promise<PreviousInstall> {
  const platform = process.platform;
  const settingsRaw = await deps.readSettingsRaw().catch(() => null);
  const nameOnly = isNameOnlySettings(settingsRaw);
  const at = previousRunTime(settingsRaw);
  const recorded = recordedCliNames(settingsRaw, platform);
  const kept = await ownedKeptNames(settingsRaw, (name) => deps.schedulerFor(name).command());

  let chosen: JobClass = 'absent';
  const remove = [...kept];
  const jobs: PreviousJob[] = [];
  const foreign: ForeignJob[] = [];
  for (const name of candidateNames(chosenName, storedTaskNames(settingsRaw), platform)) {
    const same = (other: string): boolean => sameSchedulerName(other, name, platform);
    const scheduler = deps.schedulerFor(name);
    const { jobClass } = await classifyScheduler(name, scheduler, recorded.some(same));
    if (same(chosenName)) chosen = jobClass;
    if (jobClass === 'cli') {
      if (!remove.some(same)) remove.push(name);
      if (!nameOnly && (await scheduler.query().catch(() => 'disabled' as const)) === 'enabled') jobs.push({ name, at });
    } else if (jobClass !== 'absent' && !same(chosenName)) {
      foreign.push({ name, jobClass });
    }
  }
  return { settingsRaw, chosen, remove, jobs, foreign, kept };
}

/** Whether two snapshots agree on what install acts on: the chosen job's class and the jobs it removes. */
export function sameClassification(a: PreviousInstall, b: PreviousInstall): boolean {
  return a.chosen === b.chosen && a.remove.join('\n') === b.remove.join('\n');
}

function previousRunTime(settingsRaw: string | null): string {
  try {
    const at = (JSON.parse(settingsRaw ?? '{}') as { at?: unknown }).at;
    return validateAt(typeof at === 'string' ? at : undefined);
  } catch {
    return DEFAULT_AT;
  }
}

/** Puts back the settings file as stored, or deletes it when there was none; `false` after printing why it could not
 * be put back. */
async function putBackSettings(deps: InstallDeps, settingsRaw: string | null): Promise<boolean> {
  if (settingsRaw === null) {
    await deps.deleteSettings().catch(() => undefined);
    return true;
  }
  try {
    await deps.restoreSettingsRaw(settingsRaw);
    return true;
  } catch (err) {
    if (isNameOnlySettings(settingsRaw)) {
      deps.print(`The job names kept for the uninstall retry could not be put back: ${errorMessage(err)}`);
      return false;
    }
    deps.print(`Your previous settings could not be restored: ${errorMessage(err)}`);
    deps.print('Daily delivery is stopped on this machine until install succeeds.');
    return false;
  }
}

/** What a rollback needs to know about the install that failed. */
export interface ReplaceState {
  newName: string;
  /** Whether a foreign task under `newName` was confirmed for overwrite. */
  foreignConfirmed: boolean;
  /** The copy of that foreign task, or `null` when there is none. */
  overwritten: SavedJobDefinition | null;
  /** Whether `register` was reached. Until then a foreign task under `newName` is untouched:
   * only `previous.remove` (CLI jobs) is unregistered before it. */
  registerStarted: boolean;
  /** Whether every job a name-only file kept was removed, so the file has no name left to keep. */
  keptRemoved: boolean;
}

/** Undoes a `register` that was reached: removes what it left under the new name and puts back
 * the foreign task it replaced, when there is a copy. `register` can fail before it removes the
 * old job (writing the task XML or making directories), so a confirmed foreign task that still
 * reads as foreign was never replaced and is left as it is. */
async function undoRegister(deps: InstallDeps, state: ReplaceState): Promise<void> {
  const { newName, overwritten } = state;
  const scheduler = deps.schedulerFor(newName);
  if (state.foreignConfirmed) {
    const { jobClass } = await classifyScheduler(newName, scheduler, false);
    if (jobClass === 'foreign-readable' || jobClass === 'other-home') {
      deps.print(`The task "${newName}" was not changed.`);
      return;
    }
  }
  await scheduler.unregister().catch(() => undefined);

  if (overwritten !== null) {
    try {
      await scheduler.restoreDefinition(overwritten);
      deps.print(`The task "${newName}" you chose to overwrite was restored.`);
    } catch (err) {
      deps.print(`The task "${newName}" you chose to overwrite could not be restored: ${errorMessage(err)}`);
    }
  } else if (state.foreignConfirmed) {
    deps.print(`The task "${newName}" you chose to overwrite was removed and could not be restored.`);
  }
}

/**
 * After a failed replace, undoes the registration when it was reached, puts back the settings
 * file as stored, and re-registers every CLI job that was enabled before — each under its own
 * name, with its own schedule — then tells the developer which state the machine is in. A
 * failure before `register` leaves the new name alone, so a foreign task the user confirmed
 * overwriting is still there. Foreign jobs are never registered. The jobs are registered
 * as the CLI's own, from the restored settings: a standalone collector's settings are
 * collector-compatible, so its daily delivery carries on. A name-only file left by a refused
 * uninstall is put back with nothing registered, and, when one of its names is this home's,
 * the developer is told to run the uninstall again; when this install removed every job it kept (`state.keptRemoved`), the file is
 * deleted instead, as with no previous settings.
 */
export async function restorePreviousInstall(
  deps: InstallDeps,
  previous: PreviousInstall,
  cmd: JobCommand,
  state: ReplaceState
): Promise<void> {
  if (state.registerStarted) {
    await undoRegister(deps, state);
  } else if (state.foreignConfirmed) {
    deps.print(`The task "${state.newName}" was not changed.`);
  }

  const settingsRaw = state.keptRemoved && isNameOnlySettings(previous.settingsRaw) ? null : previous.settingsRaw;
  if (!(await putBackSettings(deps, settingsRaw))) return;

  if (isNameOnlySettings(settingsRaw)) {
    // A file whose names are all another home's jobs asks nothing of this home's uninstall.
    if (previous.kept.length === 0) return;
    deps.print(
      storedTaskNames(settingsRaw).length > 1
        ? "The sync settings file keeps the jobs' names again; run `codemie analytics sync uninstall` to remove the jobs."
        : "The sync settings file keeps the job's name again; run `codemie analytics sync uninstall` to remove the job."
    );
    return;
  }

  if (previous.jobs.length === 0) {
    if (settingsRaw !== null) {
      deps.print('Your previous settings were restored. No daily job was enabled before this install, so none is now.');
    } else if (!state.foreignConfirmed || !state.registerStarted) {
      // After an overwrite that was reached the task line above already says what happened.
      deps.print('Nothing was installed.');
    }
    return;
  }

  let failed = false;
  for (const job of previous.jobs) {
    try {
      await deps.schedulerFor(job.name).register(cmd, job.at);
    } catch (err) {
      failed = true;
      deps.print(`Your previous daily job "${job.name}" could not be registered again: ${errorMessage(err)}`);
    }
  }

  if (failed) {
    deps.print('Your previous settings were restored. Daily delivery may be stopped on this machine until install succeeds.');
  } else {
    deps.print(
      `Your previous settings and daily job${previous.jobs.length > 1 ? 's' : ''} ` +
        `(${previous.jobs.map((job) => `${job.name} at ${job.at} local`).join(', ')}) were restored; delivery continues as before.`
    );
  }
}
