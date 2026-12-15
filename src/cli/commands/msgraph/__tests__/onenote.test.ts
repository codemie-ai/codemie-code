/**
 * `onenote notebooks|sections|pages|read|search|create`: plain-text reads (never HTML), the escaped create body, the
 * write gate and the page cap. Graph is a mocked fetch.
 * @group unit
 */

import { Command } from 'commander';
import { beforeEach, describe, expect, it } from 'vitest';
import { resolveMsgraphEnv, type MsgraphEnv } from '../env.js';
import { registerOnenoteGroup } from '../groups/onenote.js';
import type { OutputSink } from '../output.js';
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
  contentType?: string | null;
}

interface Reply {
  status?: number;
  json?: unknown;
  text?: string;
}

type Handler = (call: Call) => Reply;

const PAGE = { id: 'P1', title: 'Plan', lastModifiedDateTime: '2026-12-01T10:00:00Z', links: { oneNoteWebUrl: { href: 'https://onenote.example/p1' } } };

describe('onenote group', () => {
  const baseEnv = resolveMsgraphEnv({}, false);
  let calls: Call[];

  beforeEach(() => {
    calls = [];
    process.exitCode = undefined;
  });

  async function run(args: string[], handler: Handler, env: MsgraphEnv = baseEnv): Promise<ReturnType<typeof makeSink>> {
    const sink = makeSink();
    const fetchMock = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const headers = new Headers(init?.headers);
      const call: Call = { method: init?.method ?? 'GET', path: decodeURIComponent(url.pathname), search: url.search, body: typeof init?.body === 'string' ? init.body : undefined, contentType: headers.get('content-type') };
      calls.push(call);
      const reply = handler(call);
      const status = reply.status ?? 200;
      if (reply.text !== undefined) return new Response(reply.text, { status, headers: { 'content-type': 'text/html' } });
      return new Response(JSON.stringify(reply.json ?? { error: { message: 'nope' } }), { status });
    };
    const program = new Command().exitOverride();
    registerOnenoteGroup(program.command('msgraph'), {
      env,
      sink,
      fetch: fetchMock as unknown as typeof fetch,
      tokens: { getToken: async () => makeJwt({ scp: 'Notes.Read Notes.ReadWrite' }) },
    });
    await program.parseAsync(['msgraph', 'onenote', ...args], { from: 'user' });
    return sink;
  }

  it('read prints plain text, never HTML', async () => {
    const sink = await run(['read', 'P1'], (c) => (c.path.endsWith('/content') ? { text: '<html><head><title>Plan</title></head><body><p>Hi &amp; bye</p></body></html>' } : { json: PAGE }));
    expect(process.exitCode).toBeUndefined();
    expect(sink.out).toContain('Hi & bye');
    expect(sink.out).not.toContain('<');
    expect(calls.map((c) => c.path)).toEqual(['/v1.0/me/onenote/pages/P1', '/v1.0/me/onenote/pages/P1/content']);
    const json = await run(['read', 'P1', '--json'], (c) => (c.path.endsWith('/content') ? { text: '<p>Hi &amp; bye</p>' } : { json: PAGE }));
    expect(JSON.parse(json.out)).toEqual({ id: 'P1', title: 'Plan', at: '2026-12-01T10:00:00.000Z', url: 'https://onenote.example/p1', text: 'Hi & bye' });
  });

  it('create escapes the title and posts text/html; the dry run sends nothing', async () => {
    const dry = await run(['create', '--section', 'S1', '--title', '<b>x</b>', '--text', 'hello'], () => ({ status: 500 }));
    expect(process.exitCode).toBeUndefined();
    expect(calls).toEqual([]);
    expect(JSON.parse(dry.out)).toMatchObject({ sent: false, would: { section: 'S1', title: '<b>x</b>', text: 'hello' } });

    const sent = await run(['create', '--section', 'S1', '--title', '<b>x</b>', '--text', 'hello', '--yes'], () => ({ json: PAGE }));
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe('POST');
    expect(calls[0].path).toBe('/v1.0/me/onenote/sections/S1/pages');
    expect(calls[0].contentType).toBe('text/html');
    expect(calls[0].body).toContain('<title>&lt;b&gt;x&lt;/b&gt;</title>');
    expect(calls[0].body).toContain('<p>hello</p>');
    expect(calls[0].body?.startsWith('<!DOCTYPE html><html><head>')).toBe(true);
    expect(JSON.parse(sent.out)).toMatchObject({ sent: true, id: 'P1', title: 'Plan' });
  });

  it('a headless --yes exits 3 with no request', async () => {
    await run(['create', '--section', 'S1', '--title', 't', '--text', 'x', '--yes'], () => ({ json: PAGE }), resolveMsgraphEnv({ CODEMIE_MSGRAPH_HEADLESS: '1' }, false));
    expect(process.exitCode).toBe(3);
    expect(calls).toEqual([]);
  });

  it('pages shows 10 items and a footer', async () => {
    const value = Array.from({ length: 25 }, (_, i) => ({ ...PAGE, id: `P${i}`, title: `Page ${i}` }));
    const sink = await run(['pages', 'S1'], () => ({ json: { value } }));
    expect(calls[0].path).toBe('/v1.0/me/onenote/sections/S1/pages');
    expect(sink.out.split('\n').filter((l) => l.startsWith('Page '))).toHaveLength(10);
    expect(sink.out).toContain('(10 of more — use --limit / --page)');
  });

  it('notebooks, sections and search read their routes', async () => {
    const list = { value: [{ id: 'N1', displayName: 'Work', lastModifiedDateTime: '2026-12-01T10:00:00Z' }] };
    const nb = await run(['notebooks', '--json'], () => ({ json: list }));
    expect(calls[0].path).toBe('/v1.0/me/onenote/notebooks');
    expect(JSON.parse(nb.out).items[0]).toEqual({ id: 'N1', name: 'Work', at: '2026-12-01T10:00:00.000Z' });
    calls = [];
    await run(['sections', 'N1'], () => ({ json: list }));
    expect(calls[0].path).toBe('/v1.0/me/onenote/notebooks/N1/sections');
    calls = [];
    await run(['search', 'plan'], () => ({ json: { value: [PAGE] } }));
    expect(calls[0].path).toBe('/v1.0/me/onenote/pages');
    expect(calls[0].search).toContain('search=%22plan%22');
    calls = [];
    await run(['search', 'release "plan"'], () => ({ json: { value: [PAGE] } }));
    expect(new URLSearchParams(calls[0].search).get('$search')).toBe('"release \\"plan\\""');
  });
});
