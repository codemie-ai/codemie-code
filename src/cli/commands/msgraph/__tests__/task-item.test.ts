import { describe, expect, it } from 'vitest';
import { parseFields } from '../output.js';
import { fmtZoned } from '../time.js';
import { TASK_FIELDS, dueValue, fmtDue, fromPlanner, fromTodo } from '../groups/task-item.js';

describe('task due rule', () => {
  it('a due at 00:00 UTC is a plain date', () => {
    expect(dueValue('2026-11-21T00:00:00Z')).toBe('2026-11-21');
    expect(dueValue({ dateTime: '2026-11-21T00:00:00.0000000', timeZone: 'UTC' })).toBe('2026-11-21');
  });

  it('keeps a real time as UTC ISO and formats it zoned', () => {
    expect(dueValue('2026-11-21T10:00:00Z')).toBe('2026-11-21T10:00:00.000Z');
    expect(fmtDue('2026-11-21T10:00:00.000Z')).toBe(fmtZoned(new Date('2026-11-21T10:00:00.000Z')));
    expect(fmtDue('2026-11-21')).toBe('2026-11-21');
    expect(dueValue(null)).toBeNull();
    expect(fmtDue(null)).toBe('N/A');
  });
});

describe('task shapes', () => {
  const names = { plan: 'Plan A', buckets: new Map([['b1', 'Doing']]) };

  it('maps a Planner task', () => {
    const base = { id: 't1', title: 'T', dueDateTime: '2026-11-21T00:00:00Z', assignments: { u1: {}, u2: {} }, webUrl: 'https://x' };
    const rec = (percentComplete: number, bucketId = 'b1') => fromPlanner({ ...base, percentComplete, bucketId }, names);
    expect(rec(0).status).toBe('notStarted');
    expect(rec(25).status).toBe('inProgress');
    expect(rec(100).status).toBe('completed');
    expect(rec(0).bucket).toBe('Doing');
    expect(rec(0, 'zz').bucket).toBe('zz');
    expect(rec(0).assignees).toEqual(['u1', 'u2']);
    expect(rec(0).list).toBe('Plan A');
    expect(rec(0).url).toBe('https://x');
    expect(fromPlanner({ id: 't2' }, names).url).toBeNull();
  });

  it('maps a To Do task with a null bucket and the list name', () => {
    const rec = fromTodo({ id: 'x', title: 'Buy', status: 'inProgress', dueDateTime: { dateTime: '2026-11-21T00:00:00.0000000', timeZone: 'UTC' } }, 'Groceries');
    expect(rec).toMatchObject({ bucket: null, list: 'Groceries', status: 'inProgress', due: '2026-11-21', assignees: [], url: null });
  });

  it('accepts --fields description only for planner task', () => {
    expect(TASK_FIELDS).toEqual(['id', 'title', 'status', 'due', 'assignees', 'bucket', 'list', 'url']);
    expect(parseFields('planner task', 'id,description')).toEqual(['id', 'description']);
    expect(() => parseFields('task', 'description')).toThrow(/Unknown field/);
  });
});
