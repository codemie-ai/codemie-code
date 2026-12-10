/**
 * Who owns a scheduler job: decided from what the job runs, never from its name alone.
 * Shared by `install` (which jobs it may replace) and `uninstall` (which job it may remove).
 */

import { isSyncJobCommand, validateSchedulerName, type JobCommand } from './generators.js';
import { defaultSchedulerName } from './index.js';
import type { Scheduler } from './index.js';

/** What a candidate job is, decided from what it runs (never from its name alone). */
export type JobClass = 'absent' | 'cli' | 'foreign-readable' | 'foreign-unreadable';

/** The name of the job the stored settings record says the CLI installed: the saved
 * `taskName`, or the default name when the record has a delivery target and no `taskName`.
 * `undefined` when there is no such record (or the saved name is invalid). */
export function recordedCliName(settingsRaw: string | null, platform: NodeJS.Platform): string | undefined {
  try {
    const parsed: unknown = JSON.parse(settingsRaw ?? '{}');
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return undefined;
    }
    const record = parsed as { taskName?: unknown; webhookUrl?: unknown; git?: { repoUrl?: unknown } | null };
    if (typeof record.taskName === 'string') {
      return validateSchedulerName(record.taskName);
    }
    const hasTarget = typeof record.webhookUrl === 'string' || typeof record.git?.repoUrl === 'string';
    return hasTarget ? defaultSchedulerName(platform) : undefined;
  } catch {
    return undefined;
  }
}

/** Classifies one job. A readable job that does not run the scheduled sync is never the CLI,
 * whatever the settings record says; an unreadable one is the CLI only when the record names it. */
export function classifyJob(
  presence: 'present' | 'absent' | 'unknown',
  command: JobCommand | null,
  hasRecord: boolean
): JobClass {
  if (presence === 'absent') return 'absent';
  if (command !== null) return isSyncJobCommand(command) ? 'cli' : 'foreign-readable';
  return hasRecord ? 'cli' : 'foreign-unreadable';
}

/** Probes `scheduler` and classifies its job. Never throws: a failed probe counts as
 * unknown/unreadable. */
export async function classifyScheduler(scheduler: Scheduler, hasRecord: boolean): Promise<JobClass> {
  const presence = await scheduler.exists().catch(() => 'unknown' as const);
  const command = presence === 'absent' ? null : await scheduler.command().catch(() => null);
  return classifyJob(presence, command, hasRecord);
}
