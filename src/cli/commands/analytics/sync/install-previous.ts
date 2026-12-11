/** What `codemie analytics sync install` replaces: the previous settings file and jobs, kept to be put back when the
 * install fails. */

import { DEFAULT_AT, validateAt } from './config-store.js';
import type { InstallDeps } from './install.js';
import { errorMessage } from './redact.js';
import { defaultSchedulerName, isOwnedJob, ownedKeptNames, ownedNames, sameSchedulerName } from './scheduler/index.js';
import type { JobCommand } from './scheduler/index.js';
import { isNameOnlySettings, storedTaskName, storedTaskNames } from './settings-raw.js';

/** An owned job that was enabled before install: its name and the run time it had. */
interface PreviousJob {
  name: string;
  at: string;
}

/** What `install` is about to replace: the settings file as stored and the owned jobs that ran. */
export interface PreviousInstall {
  settingsRaw: string | null;
  jobs: PreviousJob[];
  /** Every owned name — the only names install may unregister: the saved one and the default; over a name-only file
   * the kept names of this home and the default. */
  names: string[];
  /** The job names a refused uninstall kept, when the file holds only those; none otherwise. */
  kept: string[];
}

/** The names of this home a name-only file keeps ({@link ownedKeptNames}): a job whose command cannot be read counts as
 * this home's. */
export function keptNamesOf(deps: InstallDeps, settingsRaw: string | null): Promise<string[]> {
  return ownedKeptNames(settingsRaw, (name) => deps.schedulerFor(name).command());
}

/** Never throws. A name-only file left by a refused uninstall is no install to restore: its names are only removed. */
export async function snapshotPreviousInstall(deps: InstallDeps): Promise<PreviousInstall> {
  const settingsRaw = await deps.readSettingsRaw().catch(() => null);
  if (isNameOnlySettings(settingsRaw)) {
    const kept = await keptNamesOf(deps, settingsRaw);
    const defaultName = defaultSchedulerName(process.platform);
    const keptDefault = kept.some((name) => sameSchedulerName(name, defaultName, process.platform));
    const ownDefault = !keptDefault && isOwnedJob(defaultName, await deps.schedulerFor(defaultName).command());
    const names = ownDefault ? [...kept, defaultName] : kept;
    return { settingsRaw, jobs: [], names, kept };
  }
  const at = previousRunTime(settingsRaw);
  const names = ownedNames({ taskName: storedTaskName(settingsRaw) }, process.platform);
  const jobs: PreviousJob[] = [];
  for (const name of names) {
    const state = await deps.schedulerFor(name).query().catch(() => 'disabled');
    if (state === 'enabled') {
      jobs.push({ name, at });
    }
  }
  return { settingsRaw, jobs, names, kept: [] };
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

/**
 * After a failed replace, unregisters the new name, puts back the settings file as stored,
 * and re-registers every job that was enabled before — each under its own name, with its own
 * schedule — then tells the developer which state the machine is in. The jobs are registered
 * as the CLI's own, from the restored settings: a standalone collector's settings are
 * collector-compatible, so its daily delivery carries on. A name-only file left by a refused
 * uninstall is put back with nothing registered, and, when one of its names is this home's,
 * the developer is told to run the uninstall again; when this install removed every job it kept (`keptRemoved`), the file is
 * deleted instead, as with no previous settings.
 */
export async function restorePreviousInstall(
  deps: InstallDeps,
  previous: PreviousInstall,
  cmd: JobCommand,
  newName: string,
  keptRemoved: boolean
): Promise<void> {
  await deps.schedulerFor(newName).unregister().catch(() => undefined);

  const settingsRaw = keptRemoved && isNameOnlySettings(previous.settingsRaw) ? null : previous.settingsRaw;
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
    deps.print(
      settingsRaw === null
        ? 'Nothing was installed.'
        : 'Your previous settings were restored. No daily job was enabled before this install, so none is now.'
    );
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
