/**
 * `todo lists|tasks|create|complete`: the task shape with a null bucket, the due rule, the note through resolveBody and
 * the write gate. Graph is a mocked fetch.
 * @group unit
 */

import { Command } from 'commander';
import { beforeEach, describe, expect, it } from 'vitest';
import { resolveMsgraphEnv, type MsgraphEnv } from '../env.js';
import { registerTodoGroup } from '../groups/todo.js';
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
  body?: string;
}

interface Reply {
  status?: number;
  json?: unknown;
}

type Handler = (call: Call) => Reply;

const baseEnv = resolveMsgraphEnv({}, false);
const todo = (id: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  id,
  title: `Task ${id}`,
  status: 'notStarted',
  dueDateTime: { dateTime: '2026-11-21T00:00:00.0000000', timeZone: 'UTC' },
  ...extra,
});

describe('todo group', () => {
  let calls: Call[];

  beforeEach(() => {
    calls = [];
    process.exitCode = undefined;
  });

  async function run(args: string[], handler: Handler, env: MsgraphEnv = baseEnv): Promise<ReturnType<typeof makeSink>> {
    const sink = makeSink();
    const fetchMock = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const call: Call = { method: init?.method ?? 'GET', path: decodeURIComponent(url.pathname), search: url.search, body: typeof init?.body === 'string' ? init.body : undefined };
      calls.push(call);
      const reply = handler(call);
      return new Response(JSON.stringify(reply.json ?? { error: { message: 'nope' } }), { status: reply.status ?? 200 });
    };
    const program = new Command().exitOverride();
    registerTodoGroup(program.command('msgraph'), {
      env,
      sink,
      fetch: fetchMock as unknown as typeof fetch,
      tokens: { getToken: async () => makeJwt({ scp: 'Tasks.ReadWrite' }) },
    });
    await program.parseAsync(['msgraph', 'todo', ...args], { from: 'user' });
    return sink;
  }

  it('lists the To Do lists', async () => {
    const sink = await run(['lists', '--json'], () => ({ json: { value: [{ id: 'L1', displayName: 'Groceries', wellknownListName: 'none' }] } }));
    expect(calls[0].path).toBe('/v1.0/me/todo/lists');
    expect(JSON.parse(sink.out).items).toEqual([{ id: 'L1', name: 'Groceries' }]);
  });

  it('tasks have a null bucket, the list name and follow the due rule; the list name is read once', async () => {
    const handler: Handler = (c) =>
      c.path === '/v1.0/me/todo/lists/L1'
        ? { json: { id: 'L1', displayName: 'Groceries' } }
        : { json: { value: [todo('A'), todo('B', { dueDateTime: { dateTime: '2026-11-21T10:00:00.0000000', timeZone: 'UTC' } })] } };
    const json = await run(['tasks', 'L1', '--json'], handler);
    const items = JSON.parse(json.out).items as Array<Record<string, unknown>>;
    expect(items[0]).toMatchObject({ id: 'A', bucket: null, list: 'Groceries', due: '2026-11-21', assignees: [], status: 'notStarted' });
    expect(items[1].due).toBe('2026-11-21T10:00:00.000Z');
    expect(calls.filter((c) => c.path === '/v1.0/me/todo/lists/L1')).toHaveLength(1);
    const text = await run(['tasks', 'L1'], handler);
    expect(text.out).toContain('2026-11-21 | Task A');
    expect(text.out).toContain(fmtZoned(new Date('2026-11-21T10:00:00.000Z')));
  });

  it('shows the list id when its name cannot be read', async () => {
    const sink = await run(['tasks', 'L1', '--json'], (c) => (c.path === '/v1.0/me/todo/lists/L1' ? { status: 404 } : { json: { value: [todo('A')] } }));
    expect(JSON.parse(sink.out).items[0].list).toBe('L1');
  });

  it('create sends the note and refuses an empty one', async () => {
    const handler: Handler = (c) => (c.method === 'POST' ? { json: todo('NEW') } : { json: {} });
    const dry = await run(['create', '--list', 'L1', '--title', 'Buy milk', '--due', '2026-12-01', '--text', 'two litres'], handler);
    expect(process.exitCode).toBeUndefined();
    expect(calls).toEqual([]);
    expect(JSON.parse(dry.out)).toMatchObject({ sent: false, would: { list: 'L1', title: 'Buy milk', due: '2026-12-01', note: 'two litres' } });

    await run(['create', '--list', 'L1', '--title', 'Buy milk', '--due', '2026-12-01', '--text', 'two litres', '--yes'], handler);
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe('POST');
    expect(calls[0].path).toBe('/v1.0/me/todo/lists/L1/tasks');
    expect(JSON.parse(calls[0].body ?? '{}')).toEqual({
      title: 'Buy milk',
      dueDateTime: { dateTime: '2026-12-01T00:00:00.0000000', timeZone: 'UTC' },
      body: { content: 'two litres', contentType: 'text' },
    });

    calls = [];
    await run(['create', '--list', 'L1', '--title', 'x', '--text', '', '--yes'], handler);
    expect(process.exitCode).toBe(1);
    expect(calls).toEqual([]);
  });

  it('create without a note or due sends only the title; a bad due is refused', async () => {
    await run(['create', '--list', 'L1', '--title', 'x', '--yes'], () => ({ json: todo('NEW') }));
    expect(JSON.parse(calls[0].body ?? '{}')).toEqual({ title: 'x' });
    calls = [];
    await run(['create', '--list', 'L1', '--title', 'x', '--due', 'soon', '--yes'], () => ({ json: todo('NEW') }));
    expect(process.exitCode).toBe(1);
    expect(calls).toEqual([]);
  });

  it('an impossible due month or day is an input error, not a raw RangeError', async () => {
    for (const due of ['2026-13-01', '2026-01-32']) {
      calls = [];
      process.exitCode = undefined;
      const sink = await run(['create', '--list', 'L1', '--title', 'x', '--due', due, '--yes'], () => ({ json: todo('NEW') }));
      expect(process.exitCode).toBe(1);
      expect(calls).toEqual([]);
      expect(sink.err).toContain('YYYY-MM-DD');
      expect(sink.err).not.toContain('Invalid time value');
    }
  });

  it('the dry run exits 0 and a headless run exits 3', async () => {
    await run(['create', '--list', 'L1', '--title', 'x'], () => ({ status: 500 }));
    expect(process.exitCode).toBeUndefined();
    expect(calls).toEqual([]);
    await run(['create', '--list', 'L1', '--title', 'x', '--yes'], () => ({ status: 500 }), resolveMsgraphEnv({ CODEMIE_MSGRAPH_HEADLESS: '1' }, false));
    expect(process.exitCode).toBe(3);
    expect(calls).toEqual([]);
  });

  it('complete reads the title in the dry run and sends the PATCH with --yes', async () => {
    const handler: Handler = (c) => (c.method === 'GET' ? { json: todo('T1') } : { json: todo('T1', { status: 'completed' }) });
    const dry = await run(['complete', 'L1', 'T1'], handler);
    expect(JSON.parse(dry.out)).toMatchObject({ sent: false, would: { list: 'L1', task: 'T1', title: 'Task T1' } });
    expect(calls.map((c) => c.method)).toEqual(['GET']);
    calls = [];
    const sent = await run(['complete', 'L1', 'T1', '--yes'], handler);
    expect(calls.map((c) => c.method)).toEqual(['PATCH']);
    expect(calls[0].path).toBe('/v1.0/me/todo/lists/L1/tasks/T1');
    expect(calls[0].body).toBe(JSON.stringify({ status: 'completed' }));
    expect(JSON.parse(sent.out)).toMatchObject({ sent: true, task: 'T1', status: 'completed' });
  });
});
