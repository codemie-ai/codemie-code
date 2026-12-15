/**
 * `planner plans|tasks|buckets|task|create|complete`: no OData option on any request, the once-per-plan name reads,
 * the due rule, the If-Match gate of `complete` and the assignee lookup. Graph is a mocked fetch.
 * @group unit
 */

import { Command } from 'commander';
import { beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_SCOPES } from '../auth/scopes.js';
import { resolveMsgraphEnv, type MsgraphEnv } from '../env.js';
import { registerPlannerGroup } from '../groups/planner.js';
import type { OutputSink } from '../output.js';
import { fmtZoned } from '../time.js';
import { makeJwt } from './test-utils.js';

function makeSink(): OutputSink & { out: string; err: string } {
  const sink = { out: '', err: '', writeOut: (t: string) => void (sink.out += t), writeErr: (t: string) => void (sink.err += t) };
  return sink;
}

interface Call {
  method: string;
  path: string;
  search: string;
  keys: string[];
  body?: string;
  ifMatch?: string | null;
}

interface Reply {
  status?: number;
  json?: unknown;
}

type Handler = (call: Call) => Reply;

const baseEnv = resolveMsgraphEnv({}, false);
const task = (id: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  id,
  title: `Task ${id}`,
  planId: 'P1',
  bucketId: 'B1',
  percentComplete: 0,
  dueDateTime: '2026-11-21T00:00:00Z',
  ...extra,
});

function standard(call: Call): Reply {
  if (call.path === '/v1.0/planner/plans/P1') return { json: { id: 'P1', title: 'Plan A' } };
  if (call.path === '/v1.0/planner/plans/P1/buckets') return { json: { value: [{ id: 'B1', name: 'Doing' }] } };
  return { json: { value: [task('T1'), task('T2'), task('T3')] } };
}

describe('planner group', () => {
  let calls: Call[];

  beforeEach(() => {
    calls = [];
    process.exitCode = undefined;
  });

  function build(handler: Handler, env: MsgraphEnv = baseEnv): { program: Command; sink: ReturnType<typeof makeSink> } {
    const sink = makeSink();
    const fetchMock = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const call: Call = {
        method: init?.method ?? 'GET',
        path: decodeURIComponent(url.pathname),
        search: url.search,
        keys: [...url.searchParams.keys()],
        body: typeof init?.body === 'string' ? init.body : undefined,
        ifMatch: new Headers(init?.headers).get('if-match'),
      };
      calls.push(call);
      const reply = handler(call);
      return new Response(JSON.stringify(reply.json ?? { error: { message: 'nope' } }), { status: reply.status ?? 200 });
    };
    const program = new Command().exitOverride();
    registerPlannerGroup(program.command('msgraph'), {
      env,
      sink,
      fetch: fetchMock as unknown as typeof fetch,
      tokens: { getToken: async () => makeJwt({ scp: DEFAULT_SCOPES.join(' ') }) },
    });
    return { program, sink };
  }

  async function run(args: string[], handler: Handler, env: MsgraphEnv = baseEnv): Promise<ReturnType<typeof makeSink>> {
    const { program, sink } = build(handler, env);
    await program.parseAsync(['msgraph', 'planner', ...args], { from: 'user' });
    return sink;
  }

  it('no Planner request carries an OData option', async () => {
    const handler: Handler = (c) => {
      if (c.path === '/v1.0/me/planner/plans') return { json: { value: [{ id: 'P1', title: 'Plan A' }] } };
      if (c.path === '/v1.0/planner/tasks/T1') return { json: task('T1', { '@odata.etag': 'E1' }) };
      if (c.path === '/v1.0/planner/tasks/T1/details') return { json: { description: 'Details' } };
      return standard(c);
    };
    await run(['plans'], handler);
    await run(['tasks', '--mine'], handler);
    await run(['tasks', '--plan', 'P1', '--all'], handler);
    await run(['buckets', 'P1'], handler);
    await run(['task', 'T1'], handler);
    await run(['complete', 'T1'], handler);
    expect(calls.length).toBeGreaterThan(8);
    expect(calls.flatMap((c) => c.keys).filter((k) => k.startsWith('$'))).toEqual([]);

    const { program } = build(handler);
    const planner = program.commands[0].commands.find((c) => c.name() === 'planner');
    const help = planner?.commands.find((c) => c.name() === 'tasks')?.helpInformation() ?? '';
    expect(help).toContain('--all');
    expect(help).not.toContain('--page');
  });

  it('prints a due at 00:00Z as a day and any other time zoned in text, ISO in JSON', async () => {
    const handler: Handler = (c) =>
      c.path.endsWith('/tasks')
        ? { json: { value: [task('T1'), task('T2', { dueDateTime: '2026-11-21T10:00:00Z' })] } }
        : standard(c);
    const text = await run(['tasks', '--plan', 'P1'], handler);
    expect(text.out).toContain('2026-11-21 | Task T1');
    expect(text.out).toContain(fmtZoned(new Date('2026-11-21T10:00:00.000Z')));
    const json = await run(['tasks', '--plan', 'P1', '--json'], handler);
    const items = JSON.parse(json.out).items as Array<{ due: string; bucket: string; list: string }>;
    expect(items.map((i) => i.due)).toEqual(['2026-11-21', '2026-11-21T10:00:00.000Z']);
    expect(items[0]).toMatchObject({ bucket: 'Doing', list: 'Plan A' });
  });

  it('reads the plan and its buckets once for three tasks', async () => {
    await run(['tasks', '--mine'], standard);
    expect(calls.filter((c) => c.path === '/v1.0/planner/plans/P1')).toHaveLength(1);
    expect(calls.filter((c) => c.path === '/v1.0/planner/plans/P1/buckets')).toHaveLength(1);
    expect(calls.some((c) => c.path === '/v1.0/me/planner/tasks')).toBe(true);
  });

  it('shows the id when the plan cannot be read, and needs exactly one of --mine and --plan', async () => {
    const sink = await run(['tasks', '--mine', '--json'], (c) => (c.path.startsWith('/v1.0/planner/plans') ? { status: 403 } : standard(c)));
    expect(JSON.parse(sink.out).items[0]).toMatchObject({ bucket: 'B1', list: 'P1' });
    calls = [];
    await run(['tasks'], standard);
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;
    await run(['tasks', '--mine', '--plan', 'P1'], standard);
    expect(process.exitCode).toBe(1);
    expect(calls).toEqual([]);
  });

  it('--all follows nextLinks as given and stops at 200', async () => {
    let n = 0;
    const handler: Handler = (c) => {
      if (c.path.startsWith('/v1.0/planner/plans')) return standard(c);
      n += 1;
      const value = Array.from({ length: 50 }, (_, i) => task(`T${n}-${i}`));
      return { json: { value, '@odata.nextLink': `${baseEnv.graphOrigin}/v1.0/me/planner/tasks?skiptoken=${n}` } };
    };
    const sink = await run(['tasks', '--mine', '--all', '--json'], handler);
    const doc = JSON.parse(sink.out) as { items: unknown[]; next?: string };
    expect(doc.items).toHaveLength(200);
    expect(doc.next).toBeUndefined();
    expect(calls.filter((c) => c.path === '/v1.0/me/planner/tasks')).toHaveLength(4);
    const text = await run(['tasks', '--mine'], handler);
    expect(text.out).toContain('use --limit / --all');
  });

  it('task merges the description from /details', async () => {
    const handler: Handler = (c) => {
      if (c.path === '/v1.0/planner/tasks/T1') return { json: task('T1') };
      if (c.path === '/v1.0/planner/tasks/T1/details') return { json: { description: 'Do it' } };
      return standard(c);
    };
    const sink = await run(['task', 'T1', '--json'], handler);
    expect(JSON.parse(sink.out)).toMatchObject({ id: 'T1', description: 'Do it', bucket: 'Doing', list: 'Plan A' });
  });

  it('complete: the dry run shows the etag, a stale --if-match is a conflict with one PATCH and no GET', async () => {
    let etag = 'E1';
    const handler: Handler = (c) => {
      if (c.path === '/v1.0/planner/tasks/T1' && c.method === 'GET') return { json: task('T1', { '@odata.etag': etag }) };
      if (c.method === 'PATCH') return c.ifMatch === etag ? { json: {} } : { status: 412, json: { error: { code: 'PreconditionFailed', message: 'stale' } } };
      return standard(c);
    };
    const dry = await run(['complete', 'T1'], handler);
    expect(process.exitCode).toBeUndefined();
    const doc = JSON.parse(dry.out);
    expect(doc).toMatchObject({ sent: false, would: { task: 'T1', title: 'Task T1', ifMatch: 'E1' } });
    expect(doc.next).toContain('--yes --if-match E1');

    etag = 'E2';
    calls = [];
    const sink = await run(['complete', 'T1', '--yes', '--if-match', 'E1', '--json'], handler);
    expect(process.exitCode).toBe(1);
    expect(calls.map((c) => c.method)).toEqual(['PATCH']);
    expect(calls[0].body).toBe(JSON.stringify({ percentComplete: 100 }));
    const error = JSON.parse(sink.out).error as { code: string; hint: string };
    expect(error.code).toBe('conflict');
    expect(error.hint).toContain('re-read it with `codemie msgraph planner task T1` and ask the user again');

    process.exitCode = undefined;
    calls = [];
    await run(['complete', 'T1', '--yes', '--if-match', 'E2'], handler);
    expect(process.exitCode).toBeUndefined();
    expect(calls.map((c) => c.method)).toEqual(['PATCH']);
  });

  it('complete --yes without --if-match exits 1 with no request', async () => {
    await run(['complete', 'T1', '--yes'], standard);
    expect(process.exitCode).toBe(1);
    expect(calls).toEqual([]);
  });

  it('create --assign resolves the user and keys the assignment by its id', async () => {
    const handler: Handler = (c) => {
      if (c.path === '/v1.0/users/a@b.com') return { json: { id: 'U-1', displayName: 'Ann' } };
      if (c.method === 'POST') return { json: task('NEW') };
      return standard(c);
    };
    const dry = await run(['create', '--plan', 'P1', '--title', 'Ship', '--due', '2026-12-01', '--assign', 'a@b.com'], handler);
    expect(JSON.parse(dry.out)).toMatchObject({ sent: false, would: { plan: 'P1', title: 'Ship', due: '2026-12-01', assignee: 'Ann' } });
    expect(calls.some((c) => c.method === 'POST')).toBe(false);

    calls = [];
    await run(['create', '--plan', 'P1', '--title', 'Ship', '--due', '2026-12-01', '--assign', 'a@b.com', '--yes'], handler);
    const post = calls.find((c) => c.method === 'POST');
    expect(post?.path).toBe('/v1.0/planner/tasks');
    expect(JSON.parse(post?.body ?? '{}')).toEqual({
      planId: 'P1',
      title: 'Ship',
      dueDateTime: '2026-12-01T00:00:00Z',
      assignments: { 'U-1': { '@odata.type': '#microsoft.graph.plannerAssignment', orderHint: ' !' } },
    });
  });

  it('create refuses an --assign that is neither an email nor an id, before any request', async () => {
    const handler: Handler = (c) => (c.method === 'POST' ? { json: task('NEW') } : standard(c));
    const sink = await run(['create', '--plan', 'P1', '--title', 'x', '--assign', 'Ann Smith'], handler);
    expect(process.exitCode).toBe(1);
    expect(calls).toEqual([]);
    expect(sink.err).toContain('email');
  });

  it('task shows the task with no description when the details read is refused', async () => {
    const handler: Handler = (c) => {
      if (c.path === '/v1.0/planner/tasks/T1') return { json: task('T1', { '@odata.etag': 'E1' }) };
      if (c.path === '/v1.0/planner/tasks/T1/details') return { status: 403 };
      return standard(c);
    };
    const sink = await run(['task', 'T1', '--json'], handler);
    expect(process.exitCode).toBeUndefined();
    expect(JSON.parse(sink.out)).toMatchObject({ id: 'T1', description: null });
  });

  it('create passes a plain id through as the assignee and refuses a bad due', async () => {
    const handler: Handler = (c) => (c.method === 'POST' ? { json: task('NEW') } : standard(c));
    await run(['create', '--plan', 'P1', '--title', 'x', '--assign', '6f1c2b7e-0a4d-4c55-9d1e-3b2a8c9d7e10', '--bucket', 'B1', '--yes'], handler);
    expect(calls.map((c) => c.method)).toEqual(['POST']);
    expect(Object.keys(JSON.parse(calls[0].body ?? '{}').assignments)).toEqual(['6f1c2b7e-0a4d-4c55-9d1e-3b2a8c9d7e10']);
    calls = [];
    await run(['create', '--plan', 'P1', '--title', 'x', '--due', 'tomorrow', '--yes'], handler);
    expect(process.exitCode).toBe(1);
    expect(calls).toEqual([]);
  });
});
