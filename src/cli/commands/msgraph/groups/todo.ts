/**
 * Group `todo`: Microsoft To Do lists and tasks. Tasks use the shared task shape (no bucket, the list name in `list`);
 * `create` and `complete` go through the write gate. Groups do not import each other.
 */

import type { Command } from 'commander';
import type { ScopeNeed } from '../auth/scopes.js';
import { invalidInput } from '../errors.js';
import { buildTarget, encodeSegment } from '../graph/target.js';
import {
  addListFlags,
  declareCommand,
  emitList,
  pageTokenFor,
  pageTop,
  processSink,
  registerShaper,
  resolveListFlags,
  resolveListTarget,
  runAction,
  type OutputSink,
  type RawListFlags,
} from '../output.js';
import { authorise, createRuntime, type GroupDeps, type Runtime } from '../runtime.js';
import { resolveBody, runWrite } from '../write.js';
import { fromTodo, type RawTodoTask } from './task-item.js';

export type TodoGroupDeps = GroupDeps;

export const TODO_SCOPES: readonly ScopeNeed[] = ['Tasks.ReadWrite'];
const PAGE_MAX = 200;
/** To Do serves a limited page; `--limit` up to 200 is made of pages. */
const GRAPH_TOP_MAX = 100;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

interface RawList {
  id?: string;
  displayName?: string;
}

registerShaper('todo list', {
  fields: ['id', 'name'],
  shape: (raw) => ({ id: (raw as RawList).id ?? null, name: (raw as RawList).displayName ?? null }),
  line: (i) => [i.name, i.id].filter(Boolean).join(' | '),
});

declareCommand({ command: 'todo lists', shaper: 'todo list', defaultLimit: 20, hardCap: PAGE_MAX, scopes: TODO_SCOPES });
declareCommand({ command: 'todo tasks', shaper: 'task', defaultLimit: 10, hardCap: PAGE_MAX, scopes: TODO_SCOPES });

const listPath = (list: string): string => `/me/todo/lists/${encodeSegment(list)}`;

/** The list's display name, or its id when it cannot be read. */
async function listName(rt: Runtime, list: string): Promise<string> {
  try {
    const raw = await rt.client.getJson<RawList>(buildTarget(rt.env, listPath(list)));
    return raw.displayName ?? list;
  } catch {
    return list;
  }
}

/** Registers `todo lists`. */
function addLists(group: Command, deps: TodoGroupDeps, sink: OutputSink): void {
  addListFlags(group.command('lists').description('List your To Do lists')).action(async (raw: RawListFlags) =>
    runAction(raw.json === true, async () => {
      const flags = resolveListFlags('todo lists', raw);
      const rt = createRuntime(deps);
      await authorise(rt, TODO_SCOPES);
      const first = (): URL => buildTarget(rt.env, '/me/todo/lists', { $top: pageTop(flags.limit, GRAPH_TOP_MAX) });
      const result = await rt.client.page<RawList>(resolveListTarget(rt.env, 'todo lists', flags.page, first), { limit: flags.limit });
      emitList({ command: 'todo lists', items: result.items, flags, nextToken: result.nextLink ? pageTokenFor('todo lists', result.nextLink) : undefined, more: result.more }, sink);
    }, sink)
  );
}

/** Registers `todo tasks <list>`. */
function addTasks(group: Command, deps: TodoGroupDeps, sink: OutputSink): void {
  addListFlags(group.command('tasks <list>').description('List the tasks of a To Do list (10 by default)')).action(async (list: string, raw: RawListFlags) =>
    runAction(raw.json === true, async () => {
      const flags = resolveListFlags('todo tasks', raw);
      const rt = createRuntime(deps);
      await authorise(rt, TODO_SCOPES);
      const first = (): URL => buildTarget(rt.env, `${listPath(list)}/tasks`, { $top: pageTop(flags.limit, GRAPH_TOP_MAX) });
      const result = await rt.client.page<RawTodoTask>(resolveListTarget(rt.env, 'todo tasks', flags.page, first), { limit: flags.limit });
      const name = await listName(rt, list);
      const items = result.items.map((raw) => fromTodo(raw, name));
      emitList({ command: 'todo tasks', items, flags, nextToken: result.nextLink ? pageTokenFor('todo tasks', result.nextLink) : undefined, more: result.more }, sink);
    }, sink)
  );
}

/** The `dateTime` of a due day at midnight UTC; anything but a real `YYYY-MM-DD` is an input error. */
function dueDateTime(due: string | undefined): { dateTime: string; timeZone: string } | undefined {
  if (due === undefined) return undefined;
  if (!DAY.test(due) || Number.isNaN(Date.parse(`${due}T00:00:00Z`)) || new Date(`${due}T00:00:00Z`).toISOString().slice(0, 10) !== due) {
    throw invalidInput(`--due "${due.replace(/[\r\n]/g, ' ').slice(0, 40)}" is not a date.`, 'Use YYYY-MM-DD.');
  }
  return { dateTime: `${due}T00:00:00.0000000`, timeZone: 'UTC' };
}

interface CreateFlags {
  list: string;
  title: string;
  due?: string;
  file?: string;
  text?: string;
  yes?: boolean;
  json?: boolean;
}

/** Registers `todo create`. */
function addCreate(group: Command, deps: TodoGroupDeps, sink: OutputSink): void {
  group
    .command('create')
    .description('Create a task in a list. Dry run unless --yes')
    .requiredOption('--list <id>', 'The To Do list')
    .requiredOption('--title <title>', 'The task title')
    .option('--due <date>', 'The due day, YYYY-MM-DD')
    .option('--file <markdown>', 'A note from a Markdown file')
    .option('--text <text>', 'A note as short plain text')
    .option('--yes', 'Create the task for real')
    .option('--json', 'Print the stable JSON shape')
    .action(async (raw: CreateFlags) =>
      runAction(raw.json === true, async () => {
        const due = dueDateTime(raw.due);
        const note = raw.file !== undefined || raw.text !== undefined ? await resolveBody({ file: raw.file, text: raw.text }) : undefined;
        const rt = createRuntime(deps);
        await runWrite({
          env: rt.env,
          yes: raw.yes === true,
          sink,
          checkAt: 'Check the To Do list before trying again; the request was not repeated.',
          would: () => Object.fromEntries(Object.entries({ list: raw.list, title: raw.title, due: raw.due, note: note?.text }).filter(([, v]) => v !== undefined)),
          validate: async () => void (await authorise(rt, TODO_SCOPES)),
          perform: async () => {
            const body: Record<string, unknown> = { title: raw.title };
            if (due) body.dueDateTime = due;
            if (note) body.body = { content: note.text, contentType: 'text' };
            const response = await rt.client.send({ method: 'POST', url: buildTarget(rt.env, `${listPath(raw.list)}/tasks`), body: { kind: 'json', value: body } });
            return { ...fromTodo((response.data ?? {}) as RawTodoTask, raw.list) };
          },
        });
      }, sink)
    );
}

/** Registers `todo complete <list> <task>`. */
function addComplete(group: Command, deps: TodoGroupDeps, sink: OutputSink): void {
  group
    .command('complete <list> <task>')
    .description('Mark a task completed. Dry run unless --yes')
    .option('--yes', 'Complete the task for real')
    .option('--json', 'Print the stable JSON shape')
    .action(async (list: string, task: string, raw: { yes?: boolean; json?: boolean }) =>
      runAction(raw.json === true, async () => {
        const rt = createRuntime(deps);
        const url = buildTarget(rt.env, `${listPath(list)}/tasks/${encodeSegment(task)}`);
        await runWrite({
          env: rt.env,
          yes: raw.yes === true,
          sink,
          checkAt: `Check the To Do list (\`codemie msgraph todo tasks ${list}\`) before trying again; the request was not repeated.`,
          would: async () => {
            await authorise(rt, TODO_SCOPES);
            const found = await rt.client.getJson<RawTodoTask>(url);
            return { list, task, title: found.title ?? null };
          },
          validate: async () => void (await authorise(rt, TODO_SCOPES)),
          perform: async () => {
            await rt.client.send({ method: 'PATCH', url, body: { kind: 'json', value: { status: 'completed' } } });
            return { task, status: 'completed' };
          },
        });
      }, sink)
    );
}

/** Registers the `todo` group on the `msgraph` command. */
export function registerTodoGroup(parent: Command, deps: TodoGroupDeps = {}): void {
  const sink = deps.sink ?? processSink;
  const group = parent.command('todo').description('Microsoft To Do: lists and tasks');
  addLists(group, deps, sink);
  addTasks(group, deps, sink);
  addCreate(group, deps, sink);
  addComplete(group, deps, sink);
}
