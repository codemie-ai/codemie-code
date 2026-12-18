/**
 * `sharepoint sites|site|drives|list|download` and the recursive walk: breadth-first reads, the --max cut and its
 * footer, the refused flag combinations, the host:/path forms and the shared download writer. Graph is a mocked fetch.
 * @group unit
 */

import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveMsgraphEnv } from '../env.js';
import { walkDrive } from '../groups/drive-walk.js';
import { registerSharepointGroup } from '../groups/sharepoint.js';
import type { RawDriveItem } from '../groups/drive-item.js';
import type { OutputSink } from '../output.js';
import type { Runtime } from '../runtime.js';
import { makeJwt } from './test-utils.js';

function makeSink(): OutputSink & { out: string; err: string } {
  const sink = { out: '', err: '', writeOut: (t: string) => void (sink.out += t), writeErr: (t: string) => void (sink.err += t) };
  return sink;
}

interface Call {
  method: string;
  path: string;
  search: string;
}

interface Reply {
  status?: number;
  json?: unknown;
  body?: BodyInit;
}

type Handler = (call: Call) => Reply;

const file = (id: string, name: string, extra: object = {}): object => ({ id, name, size: 5, file: {}, webUrl: `https://x.example/${name}`, ...extra });
const folder = (id: string, name: string): object => ({ id, name, folder: { childCount: 2 }, webUrl: `https://x.example/${name}` });

describe('sharepoint group', () => {
  const env = resolveMsgraphEnv({}, false);
  let calls: Call[];
  let dir: string;

  beforeEach(async () => {
    calls = [];
    process.exitCode = undefined;
    dir = await mkdtemp(join(tmpdir(), 'msgraph-sp-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function run(args: string[], handler: Handler, runEnv = env): Promise<ReturnType<typeof makeSink>> {
    const sink = makeSink();
    const fetchMock = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const call: Call = { method: init?.method ?? 'GET', path: decodeURIComponent(url.pathname), search: url.search };
      calls.push(call);
      const reply = handler(call);
      const status = reply.status ?? 200;
      if (reply.body !== undefined) return new Response(reply.body, { status });
      return new Response(JSON.stringify(reply.json ?? { error: { message: 'nope' } }), { status });
    };
    const program = new Command().exitOverride();
    registerSharepointGroup(program.command('msgraph'), {
      env: runEnv,
      sink,
      cwd: dir,
      fetch: fetchMock as unknown as typeof fetch,
      tokens: { getToken: async () => makeJwt({ scp: 'Sites.Read.All' }) },
    });
    await program.parseAsync(['msgraph', 'sharepoint', ...args], { from: 'user' });
    return sink;
  }

  const tree: Handler = (call) => {
    if (call.path.endsWith('/root/children')) return { json: { value: [file('f1', 'a.txt'), folder('d1', 'Docs'), file('f2', 'b.txt')] } };
    if (call.path.endsWith('/Docs:/children')) return { json: { value: [file('f3', 'c.txt'), file('f4', 'd.txt')] } };
    return { status: 404 };
  };

  it('a recursive list stops at --max and names --max and --path', async () => {
    const sink = await run(['list', 'D1', '--recursive', '--max', '3'], tree);
    expect(process.exitCode).toBeUndefined();
    const lines = sink.out.split('\n').filter((l) => /\.txt|Docs/.test(l) && !l.startsWith('('));
    expect(lines).toHaveLength(3);
    expect(sink.out).toMatch(/\(3 of more — .*--max.*--path/);
    expect(calls.every((c) => c.search.includes('%24top=200') || c.search.includes('$top=200'))).toBe(true);
  });

  it('a recursive walk reads folders breadth-first and ends clean when nothing is left', async () => {
    const sink = await run(['list', 'D1', '--recursive', '--json'], tree);
    const doc = JSON.parse(sink.out) as { items: Array<{ name: string }> };
    expect(doc.items.map((i) => i.name)).toEqual(['a.txt', 'Docs', 'b.txt', 'c.txt', 'd.txt']);
    expect(sink.out).not.toContain('"next"');
  });

  it('refs are non-null when Graph omits driveId', async () => {
    const sink = await run(['list', 'D1', '--json'], () => ({ json: { value: [file('f1', 'a.txt')] } }));
    const doc = JSON.parse(sink.out) as { items: Array<{ ref: string | null }> };
    expect(doc.items[0].ref).toBe('drives/D1/items/f1');
    const rec = await run(['list', 'D1', '--recursive', '--json'], tree);
    const recDoc = JSON.parse(rec.out) as { items: Array<{ ref: string | null }> };
    expect(recDoc.items.every((i) => i.ref !== null)).toBe(true);
  });

  it('--recursive with --limit, --all or --page is invalid_input with no request, and --max is 1..1000', async () => {
    for (const bad of [['--limit', '5'], ['--all'], ['--page', 'x'], ['--max', '0'], ['--max', '1001'], ['--max', 'abc']]) {
      process.exitCode = undefined;
      calls = [];
      const sink = await run(['list', 'D1', '--recursive', ...bad, '--json'], tree);
      expect(process.exitCode).toBe(1);
      expect(JSON.parse(sink.out).error.code).toBe('invalid_input');
      expect(calls).toEqual([]);
    }
  });

  it('walkDrive stops before the next folder when time is nearly out', async () => {
    let page = 0;
    const rt = {
      env,
      tokens: { getToken: async () => 't' },
      client: {
        getJson: async (): Promise<unknown> => (page++ === 0 ? { value: [folder('d1', 'Docs'), file('f1', 'a.txt')] } : { value: [file('f3', 'c.txt')] }),
        remainingMs: (): number => (page === 0 ? 600_000 : 5_000),
      },
    } as unknown as Runtime;
    const walked = await walkDrive(rt, { kind: 'drive', id: 'D1' }, '/', 50, 10_000);
    expect(walked.cut).toBe('time');
    expect(walked.items.map((i: RawDriveItem) => i.name)).toEqual(['Docs', 'a.txt']);
  });

  it('site and drives take host:/path, closing the path with a colon before drives', async () => {
    await run(['site', 'contoso.sharepoint.com:/sites/Team', '--json'], () => ({ json: { id: 'S1', displayName: 'Team', webUrl: 'https://c/sites/Team' } }));
    expect(calls[0].path).toBe('/v1.0/sites/contoso.sharepoint.com:/sites/Team');
    calls = [];
    await run(['drives', 'contoso.sharepoint.com:/sites/Team', '--json'], () => ({ json: { value: [{ id: 'D1', name: 'Documents', webUrl: 'https://c/d' }] } }));
    expect(calls[0].path).toBe('/v1.0/sites/contoso.sharepoint.com:/sites/Team:/drives');
    calls = [];
    await run(['drives', 'contoso.sharepoint.com,g1,g2', '--json'], () => ({ json: { value: [] } }));
    expect(calls[0].path).toBe('/v1.0/sites/contoso.sharepoint.com,g1,g2/drives');
  });

  it('sites searches with --search, and without one falls back from followed sites to search=*', async () => {
    await run(['sites', '--search', 'team', '--json'], () => ({ json: { value: [{ id: 'S1', displayName: 'Team', webUrl: 'u' }] } }));
    expect(calls).toHaveLength(1);
    expect(calls[0].path).toBe('/v1.0/sites');
    expect(calls[0].search).toContain('search=team');
    calls = [];
    const sink = await run(['sites', '--json'], (c) => (c.path.endsWith('/me/followedSites') ? { json: { value: [] } } : { json: { value: [{ id: 'S2', displayName: 'All', webUrl: 'u2' }] } }));
    expect(calls.map((c) => c.path)).toEqual(['/v1.0/me/followedSites', '/v1.0/sites']);
    expect(calls[1].search).toContain('search=*');
    expect((JSON.parse(sink.out) as { items: Array<{ id: string; name: string; url: string }> }).items[0]).toEqual({ id: 'S2', name: 'All', url: 'u2' });
  });

  it('a recursive walk over a folder with a next page says it was cut and names --path', async () => {
    const paged: Handler = (call) => (call.path.endsWith('/root/children') ? { json: { value: [file('f1', 'a.txt')], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/next' } } : { status: 404 });
    const sink = await run(['list', 'D1', '--recursive'], paged);
    expect(sink.out).toMatch(/--max.*--path/);
  });

  it('download keeps going past the command limit under the transfer limit', async () => {
    const limited = resolveMsgraphEnv({ MSGRAPH_TOTAL_TIMEOUT_MS: '100', MSGRAPH_TRANSFER_TIMEOUT_MS: '2000', MSGRAPH_REQUEST_TIMEOUT_MS: '60' }, false);
    const sink = await run(
      ['download', 'drives/D1/items/f1'],
      (c) => {
        if (!c.path.endsWith('/content')) return { json: file('f1', 'a.txt', { parentReference: { driveId: 'D1' } }) };
        let timer: ReturnType<typeof setInterval> | undefined;
        const started = Date.now();
        const body = new ReadableStream<Uint8Array>({
          start(controller): void {
            timer = setInterval(() => {
              if (Date.now() - started >= 250) {
                clearInterval(timer);
                controller.close();
              } else controller.enqueue(new TextEncoder().encode('x'));
            }, 20);
          },
          cancel(): void {
            clearInterval(timer);
          },
        });
        return { body };
      },
      limited
    );
    expect(process.exitCode).toBeUndefined();
    expect(sink.out).toContain('Saved');
  });

  it('download saves through the shared writer', async () => {
    const sink = await run(['download', 'drives/D1/items/f1'], (c) => (c.path.endsWith('/content') ? { body: 'hello' } : { json: file('f1', 'a.txt', { parentReference: { driveId: 'D1' } }) }));
    expect(process.exitCode).toBeUndefined();
    expect(sink.out).toContain('Saved');
    expect(await readFile(join(dir, 'a.txt'), 'utf8')).toBe('hello');
  });
});
