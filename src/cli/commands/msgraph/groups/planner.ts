/**
 * Group `planner`: Planner plans, buckets and tasks. No request carries an OData option (Planner does not honour
 * them), so lists follow `@odata.nextLink` as given up to the cap and there is no `--page`. A plan's title and buckets
 * are read once per plan per command; a read that fails leaves the id in their place. `create` and `complete` go
 * through the write gate; `complete` needs the task's etag as `--if-match`. Groups do not import each other.
 */

import type { Command } from 'commander';
import type { ScopeNeed } from '../auth/scopes.js';
import { MsgraphError, graphStatus, invalidInput } from '../errors.js';
import { buildTarget, encodeSegment } from '../graph/target.js';
import {
  addListFlags,
  addOutputFlags,
  declareCommand,
  emitList,
  getShaper,
  parseFields,
  pickFields,
  processSink,
  registerShaper,
  resolveListFlags,
  runAction,
  writeJson,
  type OutputSink,
  type RawListFlags,
  type Shaped,
} from '../output.js';
import { authorise, createRuntime, type GroupDeps, type Runtime } from '../runtime.js';
import { lookupUser } from '../users.js';
import { asConflict, runWrite } from '../write.js';
import { fromPlanner, type RawPlannerTask, type TaskRecord } from './task-item.js';

export type PlannerGroupDeps = GroupDeps;

export const PLANNER_READ: readonly ScopeNeed[] = [['Tasks.Read', 'Tasks.ReadWrite']];
export const PLANNER_WRITE: readonly ScopeNeed[] = ['Tasks.ReadWrite'];
const PAGE_MAX = 200;
const LIST_HINT = 'use --limit / --all';
const ASSIGNMENT = { '@odata.type': '#microsoft.graph.plannerAssignment', orderHint: ' !' };
const DAY = /^\d{4}-\d{2}-\d{2}$/;

interface RawPlan {
  id?: string;
  title?: string;
}

interface RawBucket {
  id?: string;
  name?: string;
}

interface PlanNames {
  plan: string;
  buckets: ReadonlyMap<string, string>;
}

type PlannerTask = RawPlannerTask & { planId?: string; '@odata.etag'?: string };

registerShaper('planner plan', { fields: ['id', 'title'], shape: (raw) => ({ id: (raw as RawPlan).id ?? null, title: (raw as RawPlan).title ?? null }), line: (i) => [i.title, i.id].filter(Boolean).join(' | ') });
registerShaper('planner bucket', { fields: ['id', 'name'], shape: (raw) => ({ id: (raw as RawBucket).id ?? null, name: (raw as RawBucket).name ?? null }), line: (i) => [i.name, i.id].filter(Boolean).join(' | ') });

declareCommand({ command: 'planner plans', shaper: 'planner plan', defaultLimit: 20, hardCap: PAGE_MAX, scopes: PLANNER_READ });
declareCommand({ command: 'planner tasks', shaper: 'task', defaultLimit: 10, hardCap: PAGE_MAX, scopes: PLANNER_READ });
declareCommand({ command: 'planner buckets', shaper: 'planner bucket', defaultLimit: 20, hardCap: PAGE_MAX, scopes: PLANNER_READ });

/** The plan's title and bucket names, each read once per plan; a failed read leaves the id. */
function nameReader(rt: Runtime): (planId: string) => Promise<PlanNames> {
  const cache = new Map<string, Promise<PlanNames>>();
  const read = async (planId: string): Promise<PlanNames> => {
    const base = `/planner/plans/${encodeSegment(planId)}`;
    const [plan, buckets] = await Promise.all([
      rt.client.getJson<RawPlan>(buildTarget(rt.env, base)).then((p) => p.title ?? planId, () => planId),
      rt.client.page<RawBucket>(buildTarget(rt.env, `${base}/buckets`), { limit: PAGE_MAX }).then(
        (r) => new Map(r.items.filter((b) => b.id && b.name).map((b) => [b.id as string, b.name as string])),
        () => new Map<string, string>()
      ),
    ]);
    return { plan, buckets };
  };
  return (planId) => {
    let names = cache.get(planId);
    if (!names) {
      names = read(planId);
      cache.set(planId, names);
    }
    return names;
  };
}

/** Registers one paged list whose route comes from the command's arguments. */
function addList(
  group: Command,
  deps: PlannerGroupDeps,
  sink: OutputSink,
  spec: { usage: string; description: string; command: string; configure?: (c: Command) => Command; build: (args: string[], raw: RawListFlags & Record<string, unknown>) => { path: string; fallbackPlan?: string } }
): void {
  const one = spec.configure ? spec.configure(group.command(spec.usage)) : group.command(spec.usage);
  addListFlags(one.description(spec.description), { page: false }).action(async (...received: unknown[]) =>
    runAction((received[received.length - 2] as RawListFlags).json === true, async () => {
      const raw = received[received.length - 2] as RawListFlags & Record<string, unknown>;
      const args = received.slice(0, -2) as string[];
      const { path, fallbackPlan } = spec.build(args, raw);
      const flags = resolveListFlags(spec.command, raw);
      const rt = createRuntime(deps);
      await authorise(rt, PLANNER_READ);
      const result = await rt.client.page<PlannerTask>(buildTarget(rt.env, path), { limit: flags.limit });
      const items: unknown[] = spec.command === 'planner tasks' ? await toRecords(rt, result.items, fallbackPlan) : result.items;
      emitList({ command: spec.command, items, flags, more: result.more, hint: LIST_HINT }, sink);
    }, sink)
  );
}

async function toRecords(rt: Runtime, items: readonly PlannerTask[], fallbackPlan: string | undefined): Promise<TaskRecord[]> {
  const names = nameReader(rt);
  const out: TaskRecord[] = [];
  for (const raw of items) {
    const planId = raw.planId ?? fallbackPlan;
    out.push(planId ? fromPlanner(raw, await names(planId)) : fromPlanner(raw, { plan: '', buckets: new Map() }));
  }
  return out;
}

/** Registers `planner task <id>`: the task and its description. */
function addTask(group: Command, deps: PlannerGroupDeps, sink: OutputSink): void {
  addOutputFlags(group.command('task <id>').description('Show one task with its description')).action(async (id: string, raw: { json?: boolean; fields?: string }) =>
    runAction(raw.json === true, async () => {
      const fields = parseFields('planner task', raw.fields);
      const rt = createRuntime(deps);
      await authorise(rt, PLANNER_READ);
      const base = `/planner/tasks/${encodeSegment(id)}`;
      const task = await rt.client.getJson<PlannerTask>(buildTarget(rt.env, base));
      const details = await rt.client
        .getJson<{ description?: string | null }>(buildTarget(rt.env, `${base}/details`))
        .catch((error: unknown): { description: null } => {
          if (graphStatus(error) === 403 || graphStatus(error) === 404) return { description: null };
          throw error;
        });
      const names = task.planId ? await nameReader(rt)(task.planId) : { plan: '', buckets: new Map<string, string>() };
      const shaped: Shaped = getShaper('planner task').shape(fromPlanner({ ...task, description: details.description ?? null }, names));
      if (raw.json) writeJson(sink, pickFields(shaped, fields));
      else sink.writeOut(`${getShaper('planner task').line(shaped)}${details.description ? `\n\n${details.description}` : ''}\n`);
    }, sink)
  );
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The id a `--assign` value names: an email goes through the user lookup, anything else is taken as the id. */
export async function resolveAssignee(rt: Runtime, value: string): Promise<{ id: string; name: string }> {
  if (!value.includes('@')) {
    if (!GUID.test(value)) throw invalidInput(`--assign "${value.replace(/[\r\n]/g, ' ').slice(0, 40)}" is not an email address or a user id.`, 'Pass the person\'s email address.');
    return { id: value, name: value };
  }
  const user = await lookupUser(rt, value);
  return { id: user.id, name: user.displayName };
}

function dueText(due: string | undefined): string | undefined {
  if (due === undefined) return undefined;
  if (!DAY.test(due) || Number.isNaN(Date.parse(`${due}T00:00:00Z`)) || new Date(`${due}T00:00:00Z`).toISOString().slice(0, 10) !== due) {
    throw invalidInput(`--due "${due.replace(/[\r\n]/g, ' ').slice(0, 40)}" is not a date.`, 'Use YYYY-MM-DD.');
  }
  return `${due}T00:00:00Z`;
}

interface CreateFlags {
  plan: string;
  title: string;
  bucket?: string;
  due?: string;
  assign?: string;
  yes?: boolean;
  json?: boolean;
}

/** Registers `planner create`. */
function addCreate(group: Command, deps: PlannerGroupDeps, sink: OutputSink): void {
  group
    .command('create')
    .description('Create a task in a plan. Dry run unless --yes')
    .requiredOption('--plan <id>', 'The plan to add the task to')
    .requiredOption('--title <title>', 'The task title')
    .option('--bucket <id>', 'The bucket id')
    .option('--due <date>', 'The due day, YYYY-MM-DD')
    .option('--assign <who>', 'An email address or a user id')
    .option('--yes', 'Create the task for real')
    .option('--json', 'Print the stable JSON shape')
    .action(async (raw: CreateFlags) =>
      runAction(raw.json === true, async () => {
        const due = dueText(raw.due);
        const rt = createRuntime(deps);
        await runWrite({
          env: rt.env,
          yes: raw.yes === true,
          sink,
          checkAt: `Check the plan's tasks (\`codemie msgraph planner tasks --plan ${raw.plan}\`) before trying again; the request was not repeated.`,
          would: async () => {
            const assignee = raw.assign === undefined ? undefined : (await authorise(rt, PLANNER_READ), (await resolveAssignee(rt, raw.assign)).name);
            return Object.fromEntries(Object.entries({ plan: raw.plan, title: raw.title, bucket: raw.bucket, due: raw.due, assignee }).filter(([, v]) => v !== undefined));
          },
          validate: async () => void (await authorise(rt, PLANNER_WRITE)),
          perform: async () => {
            const body: Record<string, unknown> = { planId: raw.plan, title: raw.title };
            if (raw.bucket !== undefined) body.bucketId = raw.bucket;
            if (due !== undefined) body.dueDateTime = due;
            if (raw.assign !== undefined) body.assignments = { [(await resolveAssignee(rt, raw.assign)).id]: ASSIGNMENT };
            const response = await rt.client.send({ method: 'POST', url: buildTarget(rt.env, '/planner/tasks'), body: { kind: 'json', value: body } });
            return { ...fromPlanner((response.data ?? {}) as PlannerTask, { plan: raw.plan, buckets: new Map() }) };
          },
        });
      }, sink)
    );
}

/** Registers `planner complete <id>`. */
function addComplete(group: Command, deps: PlannerGroupDeps, sink: OutputSink): void {
  group
    .command('complete <id>')
    .description('Mark a task complete. Dry run unless --yes (needs --if-match)')
    .option('--yes', 'Complete the task for real')
    .option('--if-match <etag>', 'The etag the dry run printed')
    .option('--json', 'Print the stable JSON shape')
    .action(async (id: string, raw: { yes?: boolean; ifMatch?: string; json?: boolean }) =>
      runAction(raw.json === true, async () => {
        const rt = createRuntime(deps);
        const url = buildTarget(rt.env, `/planner/tasks/${encodeSegment(id)}`);
        await runWrite({
          env: rt.env,
          yes: raw.yes === true,
          sink,
          precondition: { given: raw.ifMatch, command: ['planner', 'complete', id] },
          checkAt: `Check the task (\`codemie msgraph planner task ${id}\`) before trying again; the request was not repeated.`,
          would: async () => {
            await authorise(rt, PLANNER_READ);
            const task = await rt.client.getJson<PlannerTask>(url);
            if (!task['@odata.etag']) throw new MsgraphError('graph_error', 'Graph sent the task without an etag.');
            return { task: id, title: task.title ?? null, ifMatch: task['@odata.etag'] };
          },
          validate: async () => void (await authorise(rt, PLANNER_WRITE)),
          perform: async () => {
            try {
              await rt.client.send({ method: 'PATCH', url, body: { kind: 'json', value: { percentComplete: 100 } }, headers: { 'If-Match': raw.ifMatch as string } });
            } catch (error) {
              throw asConflict(error, [412], `The task changed since it was shown; re-read it with \`codemie msgraph planner task ${id}\` and ask the user again.`);
            }
            return { task: id, status: 'completed' };
          },
        });
      }, sink)
    );
}

/** Registers the `planner` group on the `msgraph` command. */
export function registerPlannerGroup(parent: Command, deps: PlannerGroupDeps = {}): void {
  const sink = deps.sink ?? processSink;
  const group = parent.command('planner').description('Planner: plans, buckets and tasks');
  addList(group, deps, sink, {
    usage: 'plans',
    description: 'List your Planner plans',
    command: 'planner plans',
    build: () => ({ path: '/me/planner/plans' }),
  });
  addList(group, deps, sink, {
    usage: 'tasks',
    description: 'List tasks: --mine for the ones assigned to you, or --plan <id> (10 by default)',
    command: 'planner tasks',
    configure: (c) => c.option('--mine', 'Tasks assigned to you').option('--plan <id>', 'Tasks of one plan'),
    build: (_args, raw) => {
      if ((raw.mine === true) === (typeof raw.plan === 'string')) throw invalidInput('Give exactly one of --mine and --plan <id>.');
      return raw.mine === true ? { path: '/me/planner/tasks' } : { path: `/planner/plans/${encodeSegment(raw.plan as string)}/tasks`, fallbackPlan: raw.plan as string };
    },
  });
  addList(group, deps, sink, {
    usage: 'buckets <plan>',
    description: 'List the buckets of a plan',
    command: 'planner buckets',
    build: (args) => ({ path: `/planner/plans/${encodeSegment(args[0])}/buckets` }),
  });
  addTask(group, deps, sink);
  addCreate(group, deps, sink);
  addComplete(group, deps, sink);
}
