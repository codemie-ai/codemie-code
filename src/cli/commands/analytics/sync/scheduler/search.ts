/** The search of the user's jobs of analytics sync by their command, and the command a named job runs. */

import { join } from 'path';

import { isSyncJobCommand, parseLaunchdPlist, parseSystemdService, parseTaskSchedulerXml, type JobCommand } from './generators.js';
import type { SchedulerDeps } from './index.js';
import { SEARCH_TIMEOUT_MS, windowsJobNames, windowsTaskXml } from './windows.js';

export function darwinPlistPath(deps: SchedulerDeps, name: string): string {
  return join(deps.homedir(), 'Library', 'LaunchAgents', `${name}.plist`);
}

export function linuxUnitDir(deps: SchedulerDeps): string {
  return join(deps.homedir(), '.config', 'systemd', 'user');
}

export function linuxServicePath(deps: SchedulerDeps, name: string): string {
  return join(linuxUnitDir(deps), `${name}.service`);
}

/** A job text read back: `null` when it holds U+FFFD (a path the console could not carry is
 * never reported as another, missing one) or does not parse. */
function parsedCommand(text: string, parse: (text: string) => JobCommand | null): JobCommand | null {
  return text.includes('\uFFFD') ? null : parse(text);
}

export async function commandOf(deps: SchedulerDeps, name: string, timeoutMs = SEARCH_TIMEOUT_MS): Promise<JobCommand | null> {
  try {
    switch (deps.platform) {
      case 'darwin':
        return parsedCommand(await deps.fs.readFile(darwinPlistPath(deps, name)), parseLaunchdPlist);
      case 'linux':
        return parsedCommand(await deps.fs.readFile(linuxServicePath(deps, name)), parseSystemdService);
      case 'win32': {
        const xml = await windowsTaskXml(deps, name, timeoutMs);
        return xml === null ? null : parsedCommand(xml, parseTaskSchedulerXml);
      }
      default:
        return null;
    }
  } catch {
    // A missing or unreadable job is no command.
    return null;
  }
}

/** The names of the user's jobs on the platform, each a candidate for {@link commandOf}. */
async function jobNames(deps: SchedulerDeps, timeoutMs: number): Promise<string[]> {
  switch (deps.platform) {
    case 'darwin':
      return (await deps.fs.readdir(join(deps.homedir(), 'Library', 'LaunchAgents')))
        .filter((file) => file.endsWith('.plist'))
        .map((file) => file.slice(0, -'.plist'.length));
    case 'linux':
      return (await deps.fs.readdir(linuxUnitDir(deps)))
        .filter((file) => file.endsWith('.service'))
        .map((file) => file.slice(0, -'.service'.length));
    case 'win32':
      return windowsJobNames(deps, timeoutMs);
    default:
      return [];
  }
}

/** A job of analytics sync the search found by its command. */
export interface FoundSyncJob {
  name: string;
  command: JobCommand;
}

/** `work`, or `timedOut` when `deadline` (epoch ms) comes first. */
async function beforeDeadline<T, U>(work: Promise<T>, deadline: number, timedOut: U): Promise<T | U> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<U>((resolve) => {
    timer = setTimeout(() => resolve(timedOut), Math.max(0, deadline - Date.now()));
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The user's jobs of analytics sync, found by their command ({@link isSyncJobCommand}): every
 * LaunchAgents plist, every systemd user service, every top-level task. A folder that does not
 * exist or a listing that fails answers `[]`; a job that cannot be read is skipped. The whole
 * search has one deadline of {@link SEARCH_TIMEOUT_MS}: what was not read by then is not found.
 * Never throws.
 */
export async function findSyncJobs(deps: SchedulerDeps): Promise<FoundSyncJob[]> {
  const deadline = Date.now() + SEARCH_TIMEOUT_MS;
  let names: string[];
  try {
    names = [...new Set(await beforeDeadline(jobNames(deps, SEARCH_TIMEOUT_MS), deadline, []))];
  } catch {
    // No folder or no listing: no job is found.
    return [];
  }
  const jobs: FoundSyncJob[] = [];
  for (const name of names) {
    const command = await beforeDeadline(commandOf(deps, name, deadline - Date.now()), deadline, undefined);
    if (command === undefined) break;
    if (command !== null && isSyncJobCommand(command)) jobs.push({ name, command });
  }
  return jobs;
}
