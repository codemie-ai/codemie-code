/**
 * The task shape shared by Planner and To Do (`id, title, status, due, assignees, bucket, list, url`) and the due
 * rule: a due at midnight UTC is a plain day, any other time is UTC ISO.
 */

import { registerShaper, toUtcIso, type Shaped } from '../output.js';
import { dayIfMidnight, fmtDayOrZoned } from '../time.js';

type GraphDue = string | { dateTime?: string; timeZone?: string } | null | undefined;

export interface RawPlannerTask {
  id?: string;
  title?: string;
  percentComplete?: number;
  dueDateTime?: string | null;
  assignments?: Record<string, unknown>;
  bucketId?: string;
  webUrl?: string;
  /** From the task's `/details`, merged by the caller. */
  description?: string | null;
}

export interface RawTodoTask {
  id?: string;
  title?: string;
  status?: string;
  dueDateTime?: { dateTime?: string; timeZone?: string } | null;
  webUrl?: string;
}

export const TASK_FIELDS: readonly string[] = ['id', 'title', 'status', 'due', 'assignees', 'bucket', 'list', 'url'];

export interface TaskRecord {
  id: string | null;
  title: string | null;
  status: string | null;
  due: string | null;
  assignees: string[];
  bucket: string | null;
  list: string | null;
  url: string | null;
  description?: string | null;
}

/** A due as a plain day (midnight UTC) or UTC ISO; null when absent. An unreadable value is kept as Graph wrote it. */
export function dueValue(raw: GraphDue): string | null {
  const text = typeof raw === 'string' ? raw : raw?.dateTime;
  if (!text) return null;
  const iso = toUtcIso(raw ?? undefined);
  if (iso === undefined) return text;
  return dayIfMidnight(iso);
}

/** A day as it is, any other due as the zoned local time. */
export function fmtDue(due: string | null): string {
  return fmtDayOrZoned(due);
}

function plannerStatus(percent: number | undefined): string {
  if ((percent ?? 0) >= 100) return 'completed';
  return (percent ?? 0) > 0 ? 'inProgress' : 'notStarted';
}

/** The shared task record of a Planner task; `names` resolves the plan and bucket names. */
export function fromPlanner(raw: RawPlannerTask, names: { plan: string; buckets: ReadonlyMap<string, string> }): TaskRecord {
  const record: TaskRecord = {
    id: raw.id ?? null,
    title: raw.title ?? null,
    status: plannerStatus(raw.percentComplete),
    due: dueValue(raw.dueDateTime),
    assignees: Object.keys(raw.assignments ?? {}),
    bucket: raw.bucketId ? (names.buckets.get(raw.bucketId) ?? raw.bucketId) : null,
    list: names.plan,
    url: raw.webUrl ?? null,
  };
  if (raw.description !== undefined) record.description = raw.description;
  return record;
}

/** The shared task record of a To Do task in the list called `listName`. */
export function fromTodo(raw: RawTodoTask, listName: string): TaskRecord {
  return {
    id: raw.id ?? null,
    title: raw.title ?? null,
    status: raw.status ?? null,
    due: dueValue(raw.dueDateTime),
    assignees: [],
    bucket: null,
    list: listName,
    url: raw.webUrl ?? null,
  };
}

function line(item: Shaped): string {
  return [item.status, item.due ? fmtDue(item.due as string) : '', item.title, item.url].filter(Boolean).join(' | ');
}

registerShaper('task', { fields: TASK_FIELDS, shape: (raw) => ({ ...(raw as TaskRecord) }), line });
registerShaper('planner task', { fields: [...TASK_FIELDS, 'description'], shape: (raw) => ({ ...(raw as TaskRecord) }), line });
