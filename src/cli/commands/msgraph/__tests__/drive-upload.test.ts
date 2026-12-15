/**
 * `drive upload`: the single PUT and the upload session, the dry run, `If-Match` / `absent`, conflicts and the cleanup
 * of an upload that stops before its last part. Graph is a mocked fetch.
 * @group unit
 */

import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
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
  host: string;
  path: string;
  search: string;
  headers: Headers;
  json?: unknown;
  bytes?: number;
}

interface Reply {
  status?: number;
  json?: unknown;
  delayMs?: number;
}

type Handler = (call: Call) => Reply;

const UPLOAD = 'https://upload.example/s1';
const EXISTING = { id: 'I1', name: 'a.txt', size: 5, file: {}, eTag: '"etag-1"', parentReference: { driveId: 'D1' }, lastModifiedDateTime: '2026-12-01T10:00:00Z', lastModifiedBy: { user: { displayName: 'Ann' } } };
const CREATED = { id: 'N1', name: 'big.bin', size: 4000001, file: {}, webUrl: 'https://x.example/big.bin', parentReference: { driveId: 'D1' } };

describe('drive upload', () => {
  const baseEnv = resolveMsgraphEnv({}, false);
  let calls: Call[];
  let dir: string;

  beforeEach(async () => {
    calls = [];
    process.exitCode = undefined;
    dir = await mkdtemp(join(tmpdir(), 'msgraph-drive-up-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function run(args: string[], handler: Handler, env: MsgraphEnv = baseEnv): Promise<ReturnType<typeof makeSink>> {
    const sink = makeSink();
    const fetchMock = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const body = init?.body;
      const call: Call = {
        method: init?.method ?? 'GET',
        host: url.host,
        path: decodeURIComponent(url.pathname),
        search: url.search,
        headers: new Headers(init?.headers),
        json: typeof body === 'string' ? (JSON.parse(body) as unknown) : undefined,
        bytes: body instanceof Uint8Array ? body.length : undefined,
      };
      calls.push(call);
      const reply = handler(call);
      if (reply.delayMs) await new Promise((resolve) => setTimeout(resolve, reply.delayMs));
      return new Response(JSON.stringify(reply.json ?? {}), { status: reply.status ?? 200 });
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

  const file = async (name: string, size: number): Promise<void> => writeFile(join(dir, name), Buffer.alloc(size, 7));
  const session = (call: Call): boolean => call.path.endsWith('/createUploadSession');
  const chunk = (call: Call): boolean => call.host === 'upload.example' && call.method === 'PUT';
  const writes = (): Call[] => calls.filter((c) => c.method !== 'GET');

  /** A drive that accepts a session and answers every chunk, the last with the created item. */
  const sessionDrive = (failAt?: number, failStatus = 500): Handler => {
    let n = 0;
    return (call) => {
      if (session(call)) return { json: { uploadUrl: UPLOAD } };
      if (chunk(call)) {
        n += 1;
        if (n === failAt) return { status: failStatus };
        return n === 4 ? { status: 201, json: CREATED } : { status: 202, json: { nextExpectedRanges: [] } };
      }
      if (call.method === 'DELETE') return { status: 204 };
      return { status: 404 };
    };
  };

  it('a file over 4,000,000 bytes goes through an upload session', async () => {
    await file('big.bin', 4_000_001);
    const sink = await run(['upload', 'big.bin', '/Docs/big.bin', '--yes', '--if-match', 'absent', '--json'], sessionDrive());
    expect(process.exitCode).toBeUndefined();
    const post = calls.find(session)!;
    expect(post.path).toBe('/v1.0/me/drive/root:/Docs/big.bin:/createUploadSession');
    expect(post.json).toEqual({ item: { '@microsoft.graph.conflictBehavior': 'fail' } });
    expect(post.headers.get('If-Match')).toBeNull();
    const chunks = calls.filter(chunk);
    expect(chunks).toHaveLength(4);
    expect(chunks.map((c) => c.headers.get('Content-Range'))).toEqual(['bytes 0-1310719/4000001', 'bytes 1310720-2621439/4000001', 'bytes 2621440-3932159/4000001', 'bytes 3932160-4000000/4000001']);
    expect(chunks[3].bytes).toBe(67_841);
    expect(JSON.parse(sink.out)).toMatchObject({ sent: true, id: 'N1', name: 'big.bin', ref: 'drives/D1/items/N1' });
  });

  it('replacing through a session sends If-Match and the replace behaviour', async () => {
    await file('big.bin', 4_000_001);
    await run(['upload', 'big.bin', '/Docs/big.bin', '--yes', '--if-match', '"etag-1"'], sessionDrive());
    const post = calls.find(session)!;
    expect(post.json).toEqual({ item: { '@microsoft.graph.conflictBehavior': 'replace' } });
    expect(post.headers.get('If-Match')).toBe('"etag-1"');
    expect(calls.filter(chunk)).toHaveLength(4);
  });

  it('exactly 4,000,000 bytes is one PUT, and so is an empty file', async () => {
    await file('edge.bin', 4_000_000);
    await file('empty.bin', 0);
    const put = (call: Call): Reply => (call.method === 'PUT' && call.path.endsWith('/content') ? { status: 201, json: { ...CREATED, name: 'x' } } : { status: 404 });
    await run(['upload', 'edge.bin', '/edge.bin', '--yes', '--if-match', '"e1"'], put);
    await run(['upload', 'empty.bin', '/empty.bin', '--yes', '--if-match', 'absent'], put);
    expect(process.exitCode).toBeUndefined();
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(['PUT /v1.0/me/drive/root:/edge.bin:/content', 'PUT /v1.0/me/drive/root:/empty.bin:/content']);
    expect(calls[0].bytes).toBe(4_000_000);
    expect(calls[0].headers.get('If-Match')).toBe('"e1"');
    expect(calls[0].search).toBe('');
    expect(calls[1].bytes).toBe(0);
    expect(calls[1].headers.get('If-Match')).toBeNull();
    expect(new URLSearchParams(calls[1].search).get('@microsoft.graph.conflictBehavior')).toBe('fail');
  });

  it('an empty destination is refused before any request', async () => {
    await file('a.txt', 3);
    const sink = await run(['upload', 'a.txt', '', '--yes', '--if-match', 'absent'], () => ({ status: 200 }));
    expect(process.exitCode).toBe(1);
    expect(calls).toEqual([]);
    expect(sink.err).toContain('destination');
  });

  it('the dry run prints the byte count as --expect-bytes, and --yes refuses a file that no longer has that size', async () => {
    await file('a.txt', 3);
    const dry = await run(['upload', 'a.txt', '/a.txt'], () => ({ status: 404 }));
    expect(JSON.parse(dry.out).next).toContain('--expect-bytes 3');
    calls = [];
    await file('a.txt', 9);
    const sink = await run(['upload', 'a.txt', '/a.txt', '--yes', '--if-match', 'absent', '--expect-bytes', '3'], () => ({ status: 201, json: CREATED }));
    expect(process.exitCode).toBe(1);
    expect(writes()).toEqual([]);
    expect(sink.err).toContain('changed since the dry run');
  });

  it('the dry run of an existing file says replaces and carries the eTag, and sends no write', async () => {
    await file('a.txt', 3);
    const sink = await run(['upload', 'a.txt', '/Docs/a.txt'], (call) => (call.method === 'GET' ? { json: EXISTING } : { status: 500 }));
    const doc = JSON.parse(sink.out) as { sent: boolean; would: { effect: string; ifMatch: string }; next: string };
    expect(doc.sent).toBe(false);
    expect(doc.would.effect).toBe('replaces a.txt (5 bytes, last changed by Ann, 2026-12-01T10:00:00.000Z)');
    expect(doc.would.ifMatch).toBe('"etag-1"');
    expect(doc.next).toContain(`codemie msgraph drive upload a.txt /Docs/a.txt --yes --if-match '"etag-1"'`);
    expect(writes()).toEqual([]);
    expect(process.exitCode).toBeUndefined();
  });

  it('the dry run of a missing destination says creates with absent; any other failure is rethrown', async () => {
    await file('a.txt', 3);
    const sink = await run(['upload', 'a.txt', '/Docs/a.txt'], () => ({ status: 404 }));
    const doc = JSON.parse(sink.out) as { would: { effect: string; ifMatch: string } };
    expect(doc.would.effect).toBe('creates');
    expect(doc.would.ifMatch).toBe('absent');
    expect(process.exitCode).toBeUndefined();
    const failed = await run(['upload', 'a.txt', '/Docs/a.txt', '--json'], () => ({ status: 403 }));
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(failed.out)).toMatchObject({ status: 'error' });
    expect(writes()).toEqual([]);
  });

  it('a 412 on the single PUT is a conflict', async () => {
    await file('a.txt', 3);
    const sink = await run(['upload', 'a.txt', '/a.txt', '--yes', '--if-match', '"old"', '--json'], () => ({ status: 412 }));
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(sink.out).error).toMatchObject({ code: 'conflict', hint: 'Nothing was replaced. Run the dry run again and show the user the new state.' });
  });

  it('a 412 opening a session and a 409 on absent are conflicts', async () => {
    await file('big.bin', 4_000_001);
    const first = await run(['upload', 'big.bin', '/big.bin', '--yes', '--if-match', '"old"', '--json'], (call) => (session(call) ? { status: 412 } : { status: 404 }));
    expect(JSON.parse(first.out).error.code).toBe('conflict');
    await file('a.txt', 3);
    process.exitCode = undefined;
    const second = await run(['upload', 'a.txt', '/a.txt', '--yes', '--if-match', 'absent', '--json'], () => ({ status: 409 }));
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(second.out).error.code).toBe('conflict');
  });

  it('a destination ending in / gets the local file name', async () => {
    await file('a.txt', 3);
    await run(['upload', 'a.txt', '/Docs/', '--yes', '--if-match', 'absent'], () => ({ status: 201, json: CREATED }));
    expect(calls[0].path).toBe('/v1.0/me/drive/root:/Docs/a.txt:/content');
  });

  it('--yes without --if-match exits 1 with no request, and a headless run exits 3', async () => {
    await file('a.txt', 3);
    await run(['upload', 'a.txt', '/a.txt', '--yes'], () => ({ status: 200 }));
    expect(process.exitCode).toBe(1);
    expect(calls).toEqual([]);
    process.exitCode = undefined;
    await run(['upload', 'a.txt', '/a.txt', '--yes', '--if-match', 'absent'], () => ({ status: 200 }), resolveMsgraphEnv({ CODEMIE_MSGRAPH_HEADLESS: '1' }, false));
    expect(process.exitCode).toBe(3);
    expect(calls).toEqual([]);
  });

  it('a path that is not a regular file is refused before any request', async () => {
    await mkdir(join(dir, 'folder'));
    await run(['upload', 'folder', '/x'], () => ({ status: 200 }));
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;
    await run(['upload', 'missing.bin', '/x', '--yes', '--if-match', 'absent'], () => ({ status: 200 }));
    expect(process.exitCode).toBe(1);
    expect(calls).toEqual([]);
  });

  it('a file outside the working directory, or a link pointing outside, is refused before any request', async () => {
    const other = await mkdtemp(join(tmpdir(), 'msgraph-drive-out-'));
    try {
      await writeFile(join(other, 'secret.txt'), 'secret');
      await run(['upload', join(other, 'secret.txt'), '/x', '--yes', '--if-match', 'absent', '--json'], () => ({ status: 200 }));
      expect(process.exitCode).toBe(1);
      process.exitCode = undefined;
      await symlink(join(other, 'secret.txt'), join(dir, 'link.txt'));
      const sink = await run(['upload', 'link.txt', '/x', '--yes', '--if-match', 'absent', '--json'], () => ({ status: 200 }));
      expect(process.exitCode).toBe(1);
      expect(JSON.parse(sink.out).error.code).toBe('invalid_input');
      expect(calls).toEqual([]);
    } finally {
      await rm(other, { recursive: true, force: true });
    }
  });

  it('an upload session past the command limit but inside the transfer limit completes', async () => {
    await file('big.bin', 4_000_001);
    const env = resolveMsgraphEnv({ MSGRAPH_TOTAL_TIMEOUT_MS: '150', MSGRAPH_TRANSFER_TIMEOUT_MS: '5000' }, false);
    const inner = sessionDrive();
    const sink = await run(['upload', 'big.bin', '/big.bin', '--yes', '--if-match', 'absent', '--json'], (call) => ({ ...inner(call), delayMs: chunk(call) ? 80 : 0 }), env);
    expect(process.exitCode).toBeUndefined();
    expect(JSON.parse(sink.out)).toMatchObject({ sent: true, id: 'N1' });
  });

  it('a failure on chunk 2 of 4 deletes the session and says nothing was replaced', async () => {
    await file('big.bin', 4_000_001);
    const sink = await run(['upload', 'big.bin', '/big.bin', '--yes', '--if-match', 'absent', '--json'], sessionDrive(2));
    expect(process.exitCode).toBe(1);
    const error = JSON.parse(sink.out).error as { message: string; outcome_unknown?: boolean };
    expect(error.message).toBe('The upload stopped before its last part; nothing was replaced.');
    expect(error.outcome_unknown).toBeUndefined();
    expect(calls.filter(chunk)).toHaveLength(2);
    const del = calls.filter((c) => c.method === 'DELETE');
    expect(del).toHaveLength(1);
    expect(del[0].host).toBe('upload.example');
  });

  it('a failure on the last chunk stays outcome-unknown and does not delete the session', async () => {
    await file('big.bin', 4_000_001);
    const sink = await run(['upload', 'big.bin', '/Docs/big.bin', '--yes', '--if-match', 'absent', '--json'], sessionDrive(4));
    expect(process.exitCode).toBe(1);
    const error = JSON.parse(sink.out).error as { outcome_unknown?: boolean; hint: string };
    expect(error.outcome_unknown).toBe(true);
    expect(error.hint).toContain('the OneDrive folder /Docs');
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
  });
});
