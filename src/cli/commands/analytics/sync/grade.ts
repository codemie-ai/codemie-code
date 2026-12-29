/**
 * Grades of the local analytics sync, pure over data: what the run log, the settings and the OS job state say.
 * No I/O here; the callers read the files, query the scheduler and `stat` the settings file for `installedAt`.
 */
import { fixFor } from '../health/contract.js';
import type { Grade } from '../health/contract.js';
import type { JobState, TaskPresence } from './scheduler/index.js';
import type { LastRun } from './status.js';
import type { SyncSettings } from './types.js';

/** How long after its due time a run may be late before the target is graded. */
export const GRACE_MS = 3_600_000;

const OK: Grade = { level: 'ok', reason: 'ok' };

/** The outcome of a run that found no sessions in its window (`run-sync.ts#filesLine`). */
const NO_SESSIONS_SKIP = 'skip no sessions in window';

function grade(level: Grade['level'], reason: string): Grade {
  const fix = fixFor(reason);
  return { level, reason, ...(fix ? { fix } : {}) };
}

/** The first local time `at` (`HH:MM`) strictly after `installedAt`. */
export function firstDueAfter(at: string, installedAt: Date): Date {
  const [hours, minutes] = at.split(':').map(Number);
  const due = new Date(installedAt);
  due.setHours(hours, minutes, 0, 0);
  if (due.getTime() <= installedAt.getTime()) due.setDate(due.getDate() + 1);
  return due;
}

/**
 * One target's grade from its last run line. `period` is the sync interval in ms. `firstDue` is the first scheduled
 * run plus `GRACE_MS`; undefined when the install time could not be read.
 */
export function gradeTarget(input: { lastRun: LastRun | null; now: Date; period: number; firstDue?: Date }): Grade {
  const { lastRun, now, period, firstDue } = input;
  if (lastRun === null) {
    return firstDue === undefined || now.getTime() <= firstDue.getTime() ? grade('unknown', 'not_run_yet') : grade('warn', 'stale');
  }
  if (lastRun.outcome.startsWith('fail')) return grade('error', 'failed');
  const skip = lastRun.outcome.startsWith('skip');
  if (!skip && !lastRun.outcome.startsWith('ok sent')) return grade('unknown', 'other');
  const at = Date.parse(lastRun.at);
  if (Number.isNaN(at)) return grade('unknown', 'other');
  if (now.getTime() - at > period + GRACE_MS) return grade('warn', 'stale');
  // A recent run that found no sessions in its window did its job: there was nothing to send.
  return skip && !lastRun.outcome.startsWith(NO_SESSIONS_SKIP) ? grade('warn', 'skipped') : { ...OK };
}

/**
 * The grade of the OS job, or null when it is enabled. Without settings, `keptPresence` is that of the jobs a refused
 * uninstall kept; with settings it is the presence of the job itself, asked only when its state is `disabled`.
 */
export function gradeJob(input: { settings: SyncSettings | null; jobState: JobState; keptPresence: TaskPresence }): Grade | null {
  const { settings, jobState, keptPresence } = input;
  if (settings === null) {
    if (keptPresence === 'present') return grade('error', 'refused');
    return keptPresence === 'unknown' ? grade('unknown', 'unchecked') : grade('error', 'not_installed');
  }
  if (jobState === 'enabled') return null;
  if (jobState === 'unchecked') return grade('unknown', 'unchecked');
  if (keptPresence === 'unknown') return grade('unknown', 'unchecked');
  return keptPresence === 'present' ? grade('error', 'disabled') : grade('error', 'not_installed');
}
