/**
 * Who owns a scheduler job: decided from what the job runs, never from its name alone.
 * The one rule of `install` (which jobs it may replace), `uninstall` (which jobs it may remove)
 * and `status` (which jobs a refused uninstall left).
 */

import { resolve } from 'path';

import { getCodemieHome, isSamePath } from '@/utils/paths.js';

import { hasDeliveryTarget, hasStoredTaskName, isNameOnlySettings, storedTaskNames } from '../settings-raw.js';
import { defaultSchedulerName, isSyncJobCommand, sameSchedulerName, type JobCommand } from './generators.js';
import type { Scheduler, TaskPresence } from './index.js';
import type { FoundSyncJob } from './search.js';

/** What a job that may be there is: the CLI's own, the sync job of another CodeMie home, a job that runs something
 * else, or one whose command cannot be read. */
export type CommandClass = 'cli' | 'other-home' | 'foreign-readable' | 'foreign-unreadable';

/** {@link CommandClass}, or `absent` when there is no job. */
export type JobClass = 'absent' | CommandClass;

/**
 * Whether a found sync job is of this home: its `CODEMIE_HOME` names this run's CodeMie home; with none, when this run
 * has no `CODEMIE_HOME`, or under the platform's default name.
 */
export function isOfThisHome(job: FoundSyncJob): boolean {
  const jobHome = job.command.env.CODEMIE_HOME;
  if (jobHome !== undefined) return isSamePath(resolve(jobHome), resolve(getCodemieHome()));
  if (!process.env.CODEMIE_HOME) return true;
  return sameSchedulerName(job.name, defaultSchedulerName(process.platform), process.platform);
}

/** The names of the jobs the stored settings say the CLI installed: every name the file keeps, or the default name when
 * it has a delivery target and no `taskName`. None without such a record, or when the saved name is invalid. */
export function recordedCliNames(settingsRaw: string | null, platform: NodeJS.Platform): string[] {
  const names = storedTaskNames(settingsRaw);
  if (names.length > 0 || hasStoredTaskName(settingsRaw)) return names;
  return hasDeliveryTarget(settingsRaw) ? [defaultSchedulerName(platform)] : [];
}

/**
 * Classifies the job under `name` by its command; `recorded` says whether this home's settings name it. A readable job
 * that does not run the scheduled sync of this home is never the CLI's, whatever the settings say; an unreadable one is
 * the CLI's only when the settings name it. So is a sync job that carries no `CODEMIE_HOME` while this run has one.
 */
export function classifyCommand(name: string, command: JobCommand | null, recorded: boolean): CommandClass {
  if (command === null) return recorded ? 'cli' : 'foreign-unreadable';
  if (!isSyncJobCommand(command)) return 'foreign-readable';
  const namedByThisHome = recorded && command.env.CODEMIE_HOME === undefined;
  return namedByThisHome || isOfThisHome({ name, command }) ? 'cli' : 'other-home';
}

/** Probes `scheduler`, the job under `name`, and classifies it ({@link classifyCommand}). Never throws: a failed probe
 * counts as unknown and unreadable. */
export async function classifyScheduler(
  name: string,
  scheduler: Scheduler,
  recorded: boolean
): Promise<{ presence: TaskPresence; jobClass: JobClass }> {
  const presence = await scheduler.exists().catch(() => 'unknown' as const);
  if (presence === 'absent') return { presence, jobClass: 'absent' };
  const command = await scheduler.command().catch(() => null);
  return { presence, jobClass: classifyCommand(name, command, recorded) };
}

/**
 * The job names a name-only settings file keeps ({@link storedTaskNames}) that this home may remove
 * ({@link classifyCommand}); none for any other file. `commandOf` reads the command a named job runs.
 */
export async function ownedKeptNames(
  raw: string | null,
  commandOf: (name: string) => Promise<JobCommand | null>
): Promise<string[]> {
  if (!isNameOnlySettings(raw)) return [];
  const owned: string[] = [];
  for (const name of storedTaskNames(raw)) {
    if (classifyCommand(name, await commandOf(name), true) === 'cli') owned.push(name);
  }
  return owned;
}

/** The notice for a job left alone because it is not this home's, or `null` for the CLI's own. `removeByHand` is the
 * command that removes it. */
export function keptJobNotice(name: string, jobClass: JobClass, removeByHand: string): string | null {
  switch (jobClass) {
    case 'foreign-readable':
      return `Kept existing task "${name}": it is not a CodeMie CLI job.`;
    case 'other-home':
      return `Kept existing task "${name}": it is the sync job of another CodeMie home.`;
    case 'foreign-unreadable':
      return `Kept existing task "${name}": could not read what it runs. If it is CodeMie's, remove it by hand: ${removeByHand}`;
    default:
      return null;
  }
}
