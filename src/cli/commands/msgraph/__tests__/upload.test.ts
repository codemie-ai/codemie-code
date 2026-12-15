/**
 * `uploadFileInChunks`: ranges and sizes of each chunk, and a file that shrinks while it is read (CR-019).
 * @group unit
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MsgraphError } from '../errors.js';
import type { GraphClient, SendRequest } from '../graph/send.js';
import { uploadFileInChunks } from '../graph/upload.js';

describe('uploadFileInChunks', () => {
  let dir: string;
  let sent: SendRequest[];
  const client = { send: async (request: SendRequest) => (sent.push(request), { status: 200, headers: new Headers(), data: { id: 'item' } }) } as unknown as GraphClient;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'msgraph-upload-'));
    sent = [];
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('sends the file in order, one Content-Range per chunk, and returns the last answer', async () => {
    const path = join(dir, 'f.bin');
    await writeFile(path, Buffer.from('0123456789'));
    const last = await uploadFileInChunks({ client, uploadUrl: 'https://upload.example/s', path, size: 10, chunkBytes: 4 });
    expect(sent.map((r) => (r.body as { headers: Record<string, string> }).headers['Content-Range'])).toEqual(['bytes 0-3/10', 'bytes 4-7/10', 'bytes 8-9/10']);
    expect(sent.map((r) => Buffer.from((r.body as { data: Uint8Array }).data).toString())).toEqual(['0123', '4567', '89']);
    expect(sent.every((r) => r.method === 'PUT' && r.uploadUrl === 'https://upload.example/s' && r.url === undefined)).toBe(true);
    expect(last.data).toEqual({ id: 'item' });
  });

  it('stops with invalid_input, never a zero-padded chunk, when the file is shorter than the session size', async () => {
    const path = join(dir, 'short.bin');
    await writeFile(path, Buffer.from('0123456789'));
    const error = (await uploadFileInChunks({ client, uploadUrl: 'https://upload.example/s', path, size: 16, chunkBytes: 8 }).catch((e: unknown) => e)) as MsgraphError;
    expect(error).toBeInstanceOf(MsgraphError);
    expect(error.code).toBe('invalid_input');
    expect(sent).toHaveLength(1);
  });

  it('reports the cumulative bytes sent after each chunk', async () => {
    const path = join(dir, 'g.bin');
    await writeFile(path, Buffer.from('0123456789'));
    const seen: number[] = [];
    await uploadFileInChunks({ client, uploadUrl: 'https://upload.example/s', path, size: 10, chunkBytes: 4, onChunkSent: (sent) => seen.push(sent) });
    expect(seen).toEqual([4, 8, 10]);
  });
});
