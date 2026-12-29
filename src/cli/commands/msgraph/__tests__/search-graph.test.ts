/**
 * `search` (one request per kind, per-kind errors, scope handling) and `graph get` (raw GET, refusals send nothing)
 * (AC12, AC13, AC24, AC28). Graph is a mocked fetch.
 * @group unit
 */

import { Command } from 'commander';
import { beforeEach, describe, expect, it } from 'vitest';
import { resolveMsgraphEnv } from '../env.js';
import type { OutputSink } from '../output.js';
import { registerGraphGroup } from '../groups/graph.js';
import { registerSearchGroup } from '../groups/search.js';
import { makeJwt } from './test-utils.js';

function makeSink(): OutputSink & { out: string; err: string } {
  const sink = { out: '', err: '', writeOut: (t: string) => void (sink.out += t), writeErr: (t: string) => void (sink.err += t) };
  return sink;
}

interface Call {
  method: string;
  path: string;
  search: string;
  body?: { requests?: Array<{ entityTypes: string[]; query: { queryString: string }; size?: number }> };
}

type Handler = (call: Call) => { status?: number; json?: unknown };

const ALL = 'Mail.Read Chat.Read Files.Read';

function hits(resource: Record<string, unknown>, hitId = 'h1'): unknown {
  return { value: [{ hitsContainers: [{ total: 1, hits: [{ hitId, resource }] }] }] };
}

describe('search and graph groups', () => {
  const env = resolveMsgraphEnv({}, false);
  let calls: Call[];

  beforeEach(() => {
    calls = [];
    process.exitCode = undefined;
  });

  async function run(args: string[], handler: Handler, scp: string | undefined = ALL): Promise<ReturnType<typeof makeSink>> {
    const sink = makeSink();
    const fetchMock = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Call['body']) : undefined;
      const call: Call = { method: init?.method ?? 'GET', path: decodeURIComponent(url.pathname), search: url.search, body };
      calls.push(call);
      const reply = handler(call);
      return new Response(JSON.stringify(reply.json ?? { error: { message: 'nope' } }), { status: reply.status ?? 200 });
    };
    const program = new Command().exitOverride();
    const msgraph = program.command('msgraph');
    const deps = { env, sink, fetch: fetchMock as unknown as typeof fetch, tokens: { getToken: async () => makeJwt(scp === undefined ? {} : { scp }) } };
    registerSearchGroup(msgraph, deps);
    registerGraphGroup(msgraph, deps);
    await program.parseAsync(['msgraph', ...args], { from: 'user' });
    return sink;
  }

  const byEntity = (map: Record<string, { status?: number; json?: unknown }>): Handler => (c) => map[c.body?.requests?.[0]?.entityTypes[0] ?? ''] ?? { status: 404 };

  it('sends one request per kind and merges the hits with ids cleaned of highlight markup', async () => {
    const sink = await run(
      ['search', 'budget', '--json'],
      byEntity({
        message: { json: hits({ subject: 'Q4 <c0>budget</c0>', from: { emailAddress: { address: 'a@x.com' } }, receivedDateTime: '2026-12-01T10:00:00Z', webLink: 'https://o/m' }, 'AAMk<ddd/>1') },
        chatMessage: { json: hits({ summary: 'the <c0>budget</c0> chat', createdDateTime: '2026-12-02T10:00:00Z' }, 'c1') },
        driveItem: { json: hits({ id: 'd1', name: 'budget.xlsx', size: 10, lastModifiedDateTime: '2026-12-03T10:00:00Z', webUrl: 'https://o/f', lastModifiedBy: { user: { displayName: 'Bo' } }, parentReference: { driveId: 'dr', id: 'p' } }, 'f1') },
      })
    );
    expect(calls).toHaveLength(3);
    expect(calls.every((c) => c.method === 'POST' && c.path === '/v1.0/search/query')).toBe(true);
    const doc = JSON.parse(sink.out) as { query: string; results: Array<Record<string, unknown>>; errors: unknown[] };
    expect(doc.errors).toEqual([]);
    expect(doc.query).toBe('budget');
    expect(doc.results.map((i) => i.kind)).toEqual(['mail', 'chats', 'files']);
    expect(doc.results[0].id).toBe('AAMk1');
    // A file hit's ref is the contract's drives/<d>/items/<i> form that drive info|download take.
    expect(doc.results[2]).toMatchObject({ kind: 'files', id: 'd1', title: 'budget.xlsx', ref: 'drives/dr/items/d1', at: '2026-12-03T10:00:00.000Z' });
    expect(JSON.stringify(doc)).not.toMatch(/<c0>|<ddd\/>|<\/c0>/);
    expect(JSON.stringify(doc)).not.toContain('@odata');
  });

  it('says when a kind has more hits than --limit returned, in text and in JSON', async () => {
    const more = { value: [{ hitsContainers: [{ moreResultsAvailable: true, hits: [{ hitId: 'm1', resource: { subject: 'Plan' } }] }] }] };
    const text = await run(['search', 'plan', '--in', 'mail', '--limit', '1'], () => ({ json: more }));
    expect(text.out).toMatch(/more mail results/);
    const json = await run(['search', 'plan', '--in', 'mail', '--limit', '1', '--json'], () => ({ json: more }));
    expect(JSON.parse(json.out)).toMatchObject({ more: ['mail'] });
    const all = await run(['search', 'plan', '--in', 'mail', '--json'], () => ({ json: hits({ subject: 'Plan' }) }));
    expect(JSON.parse(all.out)).not.toHaveProperty('more');
  });

  it('puts --from and --days into the KQL of the query', async () => {
    await run(['search', 'plan', '--in', 'mail', '--from', 'bo@x.com', '--days', '7'], () => ({ json: { value: [] } }));
    const q = calls[0].body?.requests?.[0].query.queryString ?? '';
    expect(q).toContain('plan');
    expect(q).toContain('from:"bo@x.com"');
    expect(q).toMatch(/received>=\d{4}-\d{2}-\d{2}/);
  });

  it('AC12: one kind failing leaves the other hits, the failure in errors, exit 0', async () => {
    const sink = await run(['search', 'x', '--json'], byEntity({ message: { status: 500 }, chatMessage: { json: hits({ summary: 's' }, 'c1') }, driveItem: { json: { value: [] } } }));
    const doc = JSON.parse(sink.out) as { results: Array<{ kind: string }>; errors: Array<{ kind: string; message: string }> };
    expect(doc.results.map((i) => i.kind)).toEqual(['chats']);
    expect(doc.errors).toHaveLength(1);
    expect(doc.errors[0]).toMatchObject({ kind: 'mail' });
    expect(doc.errors[0]).not.toHaveProperty('code');
    expect(process.exitCode).toBeUndefined();
  });

  it('AC28: a kind without scope is skipped as scope_not_granted and the others still run', async () => {
    const sink = await run(['search', 'x', '--json'], byEntity({ message: { json: hits({ subject: 's' }) }, chatMessage: { json: hits({}) }, driveItem: { json: hits({}) } }), 'Mail.Read Files.Read');
    const doc = JSON.parse(sink.out) as { results: Array<{ kind: string }>; errors: Array<{ kind: string; message: string }> };
    expect(doc.errors).toMatchObject([{ kind: 'chats' }]);
    expect(doc.results.map((i) => i.kind)).toEqual(['mail', 'files']);
    expect(calls).toHaveLength(2);
    expect(process.exitCode).toBeUndefined();
  });

  it('AC28: every kind lacking its scope exits 2 and sends nothing', async () => {
    const sink = await run(['search', 'x'], () => ({ json: { value: [] } }), 'User.Read');
    expect(calls).toHaveLength(0);
    expect(process.exitCode).toBe(2);
    expect(sink.err).toContain('scope');
  });

  it('AC28: an unreadable scp skips the check', async () => {
    await run(['search', 'x', '--json'], () => ({ json: { value: [] } }), undefined);
    expect(calls).toHaveLength(3);
  });

  it('rejects an unknown kind before any request', async () => {
    await run(['search', 'x', '--kinds', 'mail,bogus'], () => ({ json: { value: [] } }));
    expect(calls).toHaveLength(0);
    expect(process.exitCode).toBe(1);
  });

  it('graph get sends a GET with select and top and prints the raw answer', async () => {
    const sink = await run(['graph', 'get', '/me/messages?$filter=isRead eq false', '--select', 'id,subject', '--top', '3'], () => ({ json: { '@odata.context': 'c', value: [{ id: '1' }] } }));
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe('GET');
    expect(calls[0].path).toBe('/v1.0/me/messages');
    expect(calls[0].search).toContain('%24select=id%2Csubject');
    expect(calls[0].search).toContain('%24top=3');
    expect(JSON.parse(sink.out)['@odata.context']).toBe('c');
  });

  it.each([['me/messages'], ['/me/../users'], ['//evil.com/x'], ['/me\\x'], ['/me/%2e%2e/x'], ['/me/%2F'], ['/me/%5C'], ['https://evil.com/v1.0/me']])('AC13/AC24: graph get refuses %s and sends nothing', async (path) => {
    const sink = await run(['graph', 'get', path], () => ({ json: {} }));
    expect(calls).toHaveLength(0);
    expect(process.exitCode).toBe(1);
    expect(sink.err.length).toBeGreaterThan(0);
  });

  it('graph get refuses a non-numeric --top', async () => {
    await run(['graph', 'get', '/me', '--top', 'x'], () => ({ json: {} }));
    expect(calls).toHaveLength(0);
    expect(process.exitCode).toBe(1);
  });
});
