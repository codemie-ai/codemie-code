import { describe, expect, it } from 'vitest';

import { fixFor } from '../../health/contract.js';
import { GRACE_MS, firstDueAfter, gradeJob, gradeTarget } from '../grade.js';
import { parseLastRun } from '../status.js';
import { formatLogLine } from '../run-sync.js';
import type { SyncSettings } from '../types.js';

const NOW = new Date('2026-12-14T12:00:00.000Z');
const DAY = 24 * 3_600_000;
const run = (at: string, outcome: string) => ({ at, outcome });
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const SETTINGS: SyncSettings = { format: 'json', includeExternal: 'windows', at: '03:00', lookbackDays: 7 };

describe('firstDueAfter', () => {
  it('is the same day when the time is still ahead', () => {
    expect(firstDueAfter('18:00', new Date(2026, 11, 14, 9, 0))).toEqual(new Date(2026, 11, 14, 18, 0));
  });
  it('is the next day when the time has passed', () => {
    expect(firstDueAfter('08:00', new Date(2026, 11, 14, 9, 0))).toEqual(new Date(2026, 11, 15, 8, 0));
  });
  it('is strictly after: installing at the exact time waits a day', () => {
    expect(firstDueAfter('09:00', new Date(2026, 11, 14, 9, 0))).toEqual(new Date(2026, 11, 15, 9, 0));
  });
});

describe('gradeTarget', () => {
  const grade = (lastRun: ReturnType<typeof run> | null, firstDue?: Date) =>
    gradeTarget({ lastRun, now: NOW, period: DAY, firstDue });

  it('sent within period + grace is ok', () => {
    expect(grade(run(ago(DAY + GRACE_MS), 'ok sent a.json 10'))).toEqual({ level: 'ok', reason: 'ok' });
  });
  it('sent older than period + grace is warn stale with the table fix', () => {
    expect(grade(run(ago(DAY + GRACE_MS + 1), 'ok sent a.json 10'))).toEqual({
      level: 'warn', reason: 'stale', fix: fixFor('stale'),
    });
  });
  it('a recent "no sessions in window" skip is ok', () => {
    expect(grade(run(ago(DAY + GRACE_MS), 'skip no sessions in window 2026-12-07..2026-12-14'))).toEqual({ level: 'ok', reason: 'ok' });
  });
  it('a "no sessions in window" skip older than period + grace is warn stale', () => {
    expect(grade(run(ago(DAY + GRACE_MS + 1), 'skip no sessions in window 2026-12-07..2026-12-14'))).toEqual({
      level: 'warn', reason: 'stale', fix: fixFor('stale'),
    });
  });
  it('any other recent skip is warn skipped', () => {
    expect(grade(run(ago(1000), 'skip nothing new'))).toMatchObject({ level: 'warn', reason: 'skipped' });
  });
  it('any other skip older than period + grace is warn stale', () => {
    expect(grade(run(ago(DAY + GRACE_MS + 1), 'skip nothing new'))).toMatchObject({ level: 'warn', reason: 'stale' });
  });
  it('a skip written by run-sync for an empty window parses and grades ok', () => {
    const line = formatLogLine(new Date(ago(1000)), 'skip', 'no sessions in window 2026-12-07..2026-12-14', 'webhook');
    expect(grade(parseLastRun(line, 'webhook'))).toEqual({ level: 'ok', reason: 'ok' });
  });
  it('a fail is error failed', () => {
    expect(grade(run(ago(1000), 'fail send HTTP 500'))).toEqual({ level: 'error', reason: 'failed', fix: fixFor('failed') });
  });
  it('a partial send (fail export ... (sent ...)) is error failed', () => {
    const line = formatLogLine(new Date(ago(1000)), 'fail', 'export report: boom (sent a.json 10)', 'webhook');
    const last = parseLastRun(line, 'webhook');
    expect(last).not.toBeNull();
    expect(last!.outcome.startsWith('fail export')).toBe(true);
    expect(grade(last)).toMatchObject({ level: 'error', reason: 'failed' });
  });
  it('no run before firstDue is unknown not_run_yet', () => {
    expect(grade(null, new Date(NOW.getTime() + 1))).toMatchObject({ level: 'unknown', reason: 'not_run_yet' });
  });
  it('no run with an unreadable install time is unknown not_run_yet', () => {
    expect(grade(null, undefined)).toMatchObject({ level: 'unknown', reason: 'not_run_yet' });
  });
  it('no run after firstDue is warn stale', () => {
    expect(grade(null, new Date(NOW.getTime() - 1))).toMatchObject({ level: 'warn', reason: 'stale' });
  });
});

describe('gradeJob', () => {
  it('no settings and no job is error not_installed', () => {
    expect(gradeJob({ settings: null, jobState: 'disabled', keptPresence: 'absent' })).toEqual({
      level: 'error', reason: 'not_installed', fix: fixFor('not_installed'),
    });
  });
  it('no settings and a kept job is error refused', () => {
    expect(gradeJob({ settings: null, jobState: 'disabled', keptPresence: 'present' })).toMatchObject({ level: 'error', reason: 'refused' });
  });
  it('no settings and a kept job that cannot be checked is unknown unchecked', () => {
    expect(gradeJob({ settings: null, jobState: 'disabled', keptPresence: 'unknown' })).toMatchObject({ level: 'unknown', reason: 'unchecked' });
  });
  it('settings, disabled job still registered is error disabled', () => {
    expect(gradeJob({ settings: SETTINGS, jobState: 'disabled', keptPresence: 'present' })).toMatchObject({ level: 'error', reason: 'disabled' });
  });
  it('settings, disabled job confirmed absent is error not_installed', () => {
    expect(gradeJob({ settings: SETTINGS, jobState: 'disabled', keptPresence: 'absent' })).toMatchObject({ level: 'error', reason: 'not_installed' });
  });
  it('settings, disabled job whose presence cannot be told is unknown unchecked', () => {
    expect(gradeJob({ settings: SETTINGS, jobState: 'disabled', keptPresence: 'unknown' })).toMatchObject({ level: 'unknown', reason: 'unchecked' });
  });
  it('a query that could not ask (systemctl without a bus) is unknown unchecked, not error', () => {
    expect(gradeJob({ settings: SETTINGS, jobState: 'unchecked', keptPresence: 'unknown' })).toEqual({ level: 'unknown', reason: 'unchecked' });
  });
  it('an enabled job is null', () => {
    expect(gradeJob({ settings: SETTINGS, jobState: 'enabled', keptPresence: 'present' })).toBeNull();
  });
});
