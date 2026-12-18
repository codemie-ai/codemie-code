/**
 * `drive list|info|download`: the three ref forms, a streamed download that leaves nothing behind when it fails, the
 * name and folder refusals before `/content`, the transfer limits and the list refs. Graph is a mocked fetch.
 * @group unit
 */

import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveMsgraphEnv, type MsgraphEnv } from '../env.js';
import { registerDriveGroup } from '../groups/drive.js';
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
  signal?: AbortSignal | null;
}

interface Reply {
  status?: number;
  json?: unknown;
  body?: BodyInit | ReadableStream<Uint8Array>;
  headers?: Record<string, string>;
}

type Handler = (call: Call) => Reply;

const ITEM = { id: 'I1', name: 'a.txt', size: 5, file: {}, webUrl: 'https://x.example/a.txt', parentReference: { driveId: 'D1' }, lastModifiedDateTime: '2026-12-01T10:00:00Z', lastModifiedBy: { user: { displayName: 'Ann' } } };
const enc = (text: string): Uint8Array => new TextEncoder().encode(text);

describe('drive group', () => {
  const baseEnv = resolveMsgraphEnv({}, false);
  let calls: Call[];
  let dir: string;

  beforeEach(async () => {
    calls = [];
    process.exitCode = undefined;
    dir = await mkdtemp(join(tmpdir(), 'msgraph-drive-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function run(args: string[], handler: Handler, env: MsgraphEnv = baseEnv): Promise<ReturnType<typeof makeSink>> {
    const sink = makeSink();
    const fetchMock = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const call: Call = { method: init?.method ?? 'GET', path: decodeURIComponent(url.pathname), search: url.search, signal: init?.signal };
      calls.push(call);
      const reply = handler(call);
      const status = reply.status ?? 200;
      if (reply.body !== undefined) return new Response(reply.body, { status, headers: reply.headers });
      return new Response(JSON.stringify(reply.json ?? { error: { message: 'nope' } }), { status, headers: reply.headers });
    };
    const program = new Command().exitOverride();
    registerDriveGroup(program.command('msgraph'), {
      env,
      sink,
      cwd: dir,
      fetch: fetchMock as unknown as typeof fetch,
      tokens: { getToken: async () => makeJwt({ scp: 'Files.Read Files.ReadWrite' }) },
    });
    await program.parseAsync(['msgraph', 'drive', ...args], { from: 'user' });
    return sink;
  }

  const content = (call: Call): boolean => call.path.endsWith('/content');
  const itemHandler = (item: object = ITEM, body: BodyInit = 'hello'): Handler => (call) => {
    if (content(call)) return { body };
    if (call.path.includes('/me/drive/root:/Docs/a.txt:') || call.path.startsWith('/v1.0/drives/D1/items/I1') || call.path.startsWith('/v1.0/me/drive/items/I1')) return { json: item };
    return { status: 404 };
  };

  it('the three ref forms resolve the same item for info', async () => {
    for (const ref of ['/Docs/a.txt', 'Docs/a.txt', 'drives/D1/items/I1', 'I1']) {
      const sink = await run(['info', ref, '--json'], itemHandler());
      expect(JSON.parse(sink.out)).toMatchObject({ id: 'I1', name: 'a.txt', folder: false, size: 5, by: 'Ann', ref: 'drives/D1/items/I1' });
    }
    expect(process.exitCode).toBeUndefined();
  });

  it('the three ref forms download the same item', async () => {
    let n = 0;
    for (const ref of ['/Docs/a.txt', 'drives/D1/items/I1', 'I1']) {
      n += 1;
      const sink = await run(['download', ref, '--out', `f${n}.txt`, '--json'], itemHandler());
      const doc = JSON.parse(sink.out) as Record<string, unknown>;
      expect(doc).toEqual({ saved_to: join(await realDir(), `f${n}.txt`), bytes: 5, ref: 'drives/D1/items/I1', name: 'a.txt' });
      expect(await readFile(join(dir, `f${n}.txt`), 'utf8')).toBe('hello');
    }
    expect(process.exitCode).toBeUndefined();
  });

  async function realDir(): Promise<string> {
    const { realpath } = await import('node:fs/promises');
    return realpath(dir);
  }

  it('download uses the item name in the working directory and prints a text line', async () => {
    const sink = await run(['download', 'I1'], itemHandler());
    expect(sink.out).toMatch(/^Saved .*a\.txt \(5 bytes\)\n$/);
    expect(await readdir(dir)).toEqual(['a.txt']);
  });

  it('download fails midway and leaves the folder empty', async () => {
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller): void {
        sent += 1;
        if (sent <= 2) controller.enqueue(enc('chunk'));
        else controller.error(new Error('connection reset'));
      },
    });
    const sink = await run(['download', 'I1', '--json'], (call) => (content(call) ? { body } : { json: ITEM }));
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(sink.out)).toMatchObject({ status: 'error' });
    expect(await readdir(dir)).toEqual([]);
  });

  it('an existing target is left untouched and the command exits 1', async () => {
    await writeFile(join(dir, 'a.txt'), 'mine');
    const sink = await run(['download', 'I1'], itemHandler());
    expect(process.exitCode).toBe(1);
    expect(sink.err).toMatch(/already exists/);
    expect(sink.err).not.toMatch(/--force/);
    expect(await readFile(join(dir, 'a.txt'), 'utf8')).toBe('mine');
  });

  it('unsafe names and folders never reach /content', async () => {
    for (const item of [{ ...ITEM, name: '../evil' }, { ...ITEM, name: 'CLAUDE.md' }, { ...ITEM, name: '.hidden' }, { ...ITEM, name: 'docs', folder: { childCount: 2 } }]) {
      process.exitCode = undefined;
      await run(['download', 'I1'], itemHandler(item));
      expect(process.exitCode).toBe(1);
    }
    expect(calls.filter(content)).toEqual([]);
    expect(await readdir(dir)).toEqual([]);
  });

  it('an --out outside the working directory is refused before any request', async () => {
    await run(['download', 'I1', '--out', '../outside.txt'], itemHandler());
    expect(process.exitCode).toBe(1);
    expect(calls).toEqual([]);
  });

  it('a stall past the request limit fails and leaves no file', async () => {
    const env = resolveMsgraphEnv({ MSGRAPH_REQUEST_TIMEOUT_MS: '60', MSGRAPH_TRANSFER_TIMEOUT_MS: '5000' }, false);
    const sink = await run(
      ['download', 'I1', '--json'],
      (call) => {
        if (!content(call)) return { json: ITEM };
        const body = new ReadableStream<Uint8Array>({
          start(controller): void {
            controller.enqueue(enc('he'));
            call.signal?.addEventListener('abort', () => controller.error(new DOMException('aborted', 'AbortError')));
          },
        });
        return { body };
      },
      env
    );
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(sink.out).error.message).toMatch(/timed out/);
    expect(sink.out).not.toMatch(/interrupted/);
    expect(await readdir(dir)).toEqual([]);
  });

  it('data still arriving past the command limit succeeds under the transfer runtime', async () => {
    const env = resolveMsgraphEnv({ MSGRAPH_TOTAL_TIMEOUT_MS: '100', MSGRAPH_TRANSFER_TIMEOUT_MS: '2000', MSGRAPH_REQUEST_TIMEOUT_MS: '60' }, false);
    await run(
      ['download', 'I1', '--json'],
      (call) => {
        if (!content(call)) return { json: ITEM };
        let timer: ReturnType<typeof setInterval> | undefined;
        const started = Date.now();
        const body = new ReadableStream<Uint8Array>({
          start(controller): void {
            timer = setInterval(() => {
              if (Date.now() - started >= 250) {
                clearInterval(timer);
                controller.close();
              } else controller.enqueue(enc('x'));
            }, 20);
          },
          cancel(): void {
            clearInterval(timer);
          },
        });
        return { body };
      },
      env
    );
    expect(process.exitCode).toBeUndefined();
    expect((await readFile(join(dir, 'a.txt'), 'utf8')).length).toBeGreaterThan(3);
  });

  it('a download past the transfer limit fails with the time limit, not an interrupt, and leaves no file', async () => {
    const env = resolveMsgraphEnv({ MSGRAPH_TOTAL_TIMEOUT_MS: '100', MSGRAPH_TRANSFER_TIMEOUT_MS: '300', MSGRAPH_REQUEST_TIMEOUT_MS: '60' }, false);
    const sink = await run(
      ['download', 'I1', '--json'],
      (call) => {
        if (!content(call)) return { json: ITEM };
        let timer: ReturnType<typeof setInterval> | undefined;
        const body = new ReadableStream<Uint8Array>({
          start(controller): void {
            timer = setInterval(() => controller.enqueue(enc('x')), 20);
            call.signal?.addEventListener('abort', () => {
              clearInterval(timer);
              controller.error(new DOMException('aborted', 'AbortError'));
            });
          },
          cancel(): void {
            clearInterval(timer);
          },
        });
        return { body };
      },
      env
    );
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(sink.out).error.message).toMatch(/time limit/);
    expect(await readdir(dir)).toEqual([]);
  });

  it('a 429 on the first hop is retried', async () => {
    let tries = 0;
    await run(['download', 'I1'], (call) => {
      if (!content(call)) return { json: ITEM };
      tries += 1;
      return tries === 1 ? { status: 429, json: {}, headers: { 'Retry-After': '0' } } : { body: 'hello' };
    });
    expect(process.exitCode).toBeUndefined();
    expect(tries).toBe(2);
    expect(await readFile(join(dir, 'a.txt'), 'utf8')).toBe('hello');
  });

  it('list gives every item a ref with one /me/drive read when Graph left the drive id out', async () => {
    const sink = await run(['list', '/Docs', '--json'], (call) => {
      if (call.path === '/v1.0/me/drive') return { json: { id: 'D9' } };
      if (call.path.endsWith('/me/drive/root:/Docs:/children')) return { json: { value: [{ id: 'x1', name: 'one' }, { id: 'x2', name: 'two', folder: { childCount: 1 } }] } };
      return { status: 404 };
    });
    const doc = JSON.parse(sink.out) as { items: Array<Record<string, unknown>> };
    expect(doc.items.map((i) => i.ref)).toEqual(['drives/D9/items/x1', 'drives/D9/items/x2']);
    expect(doc.items[1].folder).toBe(true);
    expect(calls.filter((c) => c.path === '/v1.0/me/drive')).toHaveLength(1);
    const listCall = calls.find((c) => c.path.endsWith('/children'));
    expect(new URLSearchParams(listCall?.search).get('$top')).toBe('50');
  });

  it('list without items that lack a drive id reads no /me/drive and lists the root', async () => {
    await run(['list', '--json'], (call) => (call.path.endsWith('/me/drive/root/children') ? { json: { value: [{ id: 'x1', parentReference: { driveId: 'D1' } }] } } : { status: 404 }));
    expect(process.exitCode).toBeUndefined();
    expect(calls.map((c) => c.path)).toEqual(['/v1.0/me/drive/root/children']);
  });

  it('download of a bare name answers the 404 with the path hint', async () => {
    const sink = await run(['download', 'report.docx'], () => ({ status: 404 }));
    expect(process.exitCode).toBe(1);
    expect(sink.err).toContain('give a OneDrive path such as /report.docx');
    expect(calls.filter(content)).toEqual([]);
  });

  it('the byte check uses only Content-Length, never the metadata size', async () => {
    const sink = await run(['download', 'I1', '--out', 'big.bin', '--json'], (call) => (content(call) ? { body: 'abcdefghijkl', headers: { 'Content-Length': '12' } } : { json: { ...ITEM, size: 10 } }));
    expect(JSON.parse(sink.out)).toMatchObject({ bytes: 12 });
    const sink2 = await run(['download', 'I1', '--out', 'small.bin', '--json'], (call) => (content(call) ? { body: new ReadableStream<Uint8Array>({ start: (c): void => (c.enqueue(enc('abc')), c.close()) }) } : { json: { ...ITEM, size: 10 } }));
    expect(JSON.parse(sink2.out)).toMatchObject({ bytes: 3 });
    expect(process.exitCode).toBeUndefined();
  });
});
