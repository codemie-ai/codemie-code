/**
 * `codemie msgraph mail` writes, end to end against the fake Graph: the headless refusal (AC17), a 503 on send that
 * is not re-sent (AC21, AC26), a draft kept on an unknown outcome, and an upload URL that never reaches output (AC32).
 * Run `npm run build` first.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startFakeGraph, spawnMsgraph, type FakeGraph } from '../helpers/fake-graph.js';

describe('msgraph mail writes (fake Graph)', () => {
  let graph: FakeGraph;
  let dir: string;

  beforeAll(async () => {
    graph = await startFakeGraph();
    dir = mkdtempSync(join(tmpdir(), 'msgraph-mail-'));
  });
  afterAll(async () => {
    await graph.close();
    rmSync(dir, { recursive: true, force: true });
  });
  beforeEach(() => {
    graph.requests.length = 0;
  });

  const SEND = ['mail', 'send', '--json', '--to', 'bob@example.com', '--subject', 'Hi', '--text', 'Hello there'];
  const sends = (): number => graph.requests.filter((r) => /\/sendMail$|\/send$/.test(r.path)).length;

  it('prints a dry run without --yes and sends nothing (AC16)', async () => {
    const result = await spawnMsgraph({ graph, args: SEND });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ sent: false, would: { subject: 'Hi' } });
    expect(graph.requests).toHaveLength(0);
  });

  it('refuses `send --yes` under CODEMIE_NO_PROMPTS=1 with exit 3 and no request, while `draft` works (AC17)', async () => {
    const refused = await spawnMsgraph({ graph, args: [...SEND, '--yes'], env: { CODEMIE_NO_PROMPTS: '1' } });
    expect(refused.code).toBe(3);
    expect(sends()).toBe(0);
    expect(graph.requests).toHaveLength(0);

    graph.on('POST', '/v1.0/me/messages', { status: 201, json: { id: 'draft-1', webLink: 'https://outlook.example/d1' } });
    const draft = await spawnMsgraph({ graph, args: ['mail', 'draft', '--json', '--to', 'bob@example.com', '--subject', 'Hi', '--text', 'Hello'], env: { CODEMIE_NO_PROMPTS: '1' } });
    expect(draft.code).toBe(0);
    expect(JSON.parse(draft.stdout)).toMatchObject({ sent: false, draft: { id: 'draft-1' } });
    expect(sends()).toBe(0);
  });

  it('does not re-send a send answered 503 and reports an unknown outcome (AC21)', async () => {
    graph.on('POST', '/v1.0/me/sendMail', { status: 503, json: { error: { message: 'busy' } } });
    const result = await spawnMsgraph({ graph, args: [...SEND, '--yes'] });
    expect(result.code).toBe(1);
    expect(sends()).toBe(1);
    expect(result.stdout).toContain('outcome_unknown');
    expect(result.stdout).toMatch(/Sent Items/);
  });

  it('keeps the draft on an unknown send outcome and deletes it after a 4xx (AC26)', async () => {
    graph.on('POST', '/v1.0/me/messages', { status: 201, json: { id: 'draft-2', webLink: 'w' } });
    graph.on('DELETE', '/v1.0/me/messages/draft-2', { status: 204 });
    const file = join(dir, 'small.txt');
    writeFileSync(file, 'tiny');
    graph.on('POST', '/v1.0/me/messages/draft-2/attachments', { status: 201, json: { id: 'att-1' } });

    graph.on('POST', '/v1.0/me/messages/draft-2/send', { status: 503, json: {} });
    const unknown = await spawnMsgraph({ graph, args: [...SEND, '--attach', file, '--yes'] });
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain('draft-2');
    expect(graph.requests.filter((r) => r.path.endsWith('/send'))).toHaveLength(1);
    expect(graph.requests.some((r) => r.method === 'DELETE')).toBe(false);

    graph.requests.length = 0;
    graph.on('POST', '/v1.0/me/messages/draft-2/send', { status: 400, json: { error: { message: 'bad' } } });
    const definite = await spawnMsgraph({ graph, args: [...SEND, '--attach', file, '--yes'] });
    expect(definite.code).toBe(1);
    expect(graph.requests.some((r) => r.method === 'DELETE' && r.path === '/v1.0/me/messages/draft-2')).toBe(true);

    // Sent: the draft's id is not reported, because Outlook re-identifies the message in Sent Items.
    graph.on('POST', '/v1.0/me/messages/draft-2/send', { status: 202 });
    const sent = await spawnMsgraph({ graph, args: [...SEND, '--attach', file, '--yes'] });
    expect(sent.code).toBe(0);
    const doc = JSON.parse(sent.stdout) as Record<string, unknown>;
    expect(doc).toMatchObject({ sent: true });
    expect(doc).not.toHaveProperty('id');
  });

  it('uploads a large attachment in chunks, never prints the upload URL, and does not re-send a 5xx chunk (AC32)', async () => {
    const big = join(dir, 'big.bin');
    writeFileSync(big, Buffer.alloc(3_200_000, 7)); // above 3 MiB: an upload session
    const secretUrl = () => `${graph.origin}/upload/abc?sig=SECRETSIG`;
    graph.on('POST', '/v1.0/me/messages', { status: 201, json: { id: 'draft-3', webLink: 'w' } });
    graph.on('POST', '/v1.0/me/messages/draft-3/attachments/createUploadSession', () => ({ status: 200, json: { uploadUrl: secretUrl() } }));
    graph.on('PUT', '/upload/abc', { status: 503, text: 'down' });
    graph.on('POST', '/v1.0/me/messages/draft-3/send', { status: 202 });
    graph.on('DELETE', '/v1.0/me/messages/draft-3', { status: 204 });
    const result = await spawnMsgraph({ graph, args: [...SEND, '--attach', big, '--yes'] });
    expect(result.code).toBe(1);
    expect(graph.requests.filter((r) => r.method === 'PUT')).toHaveLength(1);
    expect(graph.requests.some((r) => r.path.endsWith('/send'))).toBe(false);
    expect(result.stdout + result.stderr).not.toContain('SECRETSIG');
    expect(result.stderr).toContain('draft-3');
  });

  it('deletes the draft when an attachment fails, and says nothing was sent instead of an unknown outcome (CR-018)', async () => {
    const file = join(dir, 'att.txt');
    writeFileSync(file, 'tiny');
    graph.on('POST', '/v1.0/me/messages', { status: 201, json: { id: 'draft-4', webLink: 'w' } });
    graph.on('POST', '/v1.0/me/messages/draft-4/attachments', { status: 413, json: { error: { message: 'too large' } } });
    graph.on('DELETE', '/v1.0/me/messages/draft-4', { status: 204 });
    const result = await spawnMsgraph({ graph, args: [...SEND, '--attach', file, '--yes'] });
    expect(result.code).toBe(1);
    const doc = JSON.parse(result.stdout) as { status: string; error: { message: string; outcome_unknown?: boolean } };
    expect(doc.error.message).toMatch(/Nothing was sent/);
    expect(doc.error.outcome_unknown).toBeUndefined();
    expect(graph.requests.some((r) => r.method === 'DELETE' && r.path === '/v1.0/me/messages/draft-4')).toBe(true);
    expect(graph.requests.some((r) => r.path.endsWith('/send'))).toBe(false);
    expect(result.stderr).toContain('Draft draft-4 was deleted.');
  });
});
