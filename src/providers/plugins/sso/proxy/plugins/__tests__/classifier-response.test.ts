/**
 * Safety-check recognition, response parsing and body decoding.
 * @group unit
 */
import { describe, expect, it, vi, afterEach } from 'vitest';
import { gzipSync, brotliCompressSync, deflateSync } from 'node:zlib';
import { decodeBody } from '../decode-body.js';
import { isSafetyCheckBody, parseSafetyCheckResponse } from '../otlp-spool/classifier-response.js';
import { BackgroundRequestNormalizerPlugin } from '../background-request-normalizer.plugin.js';

const SENTENCE = 'You are a security monitor for autonomous AI coding agents.';
const billing = { type: 'text', text: 'x-anthropic-billing-header: cc_version=2.1.281' };

const message = {
  id: 'msg_abc',
  type: 'message',
  model: 'claude-sonnet-4-6',
  stop_reason: 'stop_sequence',
  usage: {
    input_tokens: 107,
    output_tokens: 7,
    cache_read_input_tokens: 5,
    cache_creation_input_tokens: 36783,
    cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 36783 },
  },
};

const sse = (events: Array<[string, unknown]>): Buffer =>
  Buffer.from(events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join(''));

const streamed = (): Array<[string, unknown]> => [
  ['message_start', { type: 'message_start', message: { ...message, stop_reason: null, usage: { ...message.usage, output_tokens: 1 } } }],
  ['message_delta', { type: 'message_delta', delta: { stop_reason: 'stop_sequence' }, usage: { output_tokens: 7 } }],
  ['message_stop', { type: 'message_stop' }],
];

describe('isSafetyCheckBody', () => {
  it('recognises a system block that starts with the sentence, after a billing block', () => {
    expect(isSafetyCheckBody({ system: [billing, { type: 'text', text: `${SENTENCE} More.` }], messages: [] })).toBe(true);
    expect(isSafetyCheckBody({ system: `${SENTENCE} More.`, tools: [] })).toBe(true);
  });

  it('does not recognise the sentence mid-block, only in messages, or with tools', () => {
    expect(isSafetyCheckBody({ system: [{ type: 'text', text: `Intro. ${SENTENCE}` }] })).toBe(false);
    expect(isSafetyCheckBody({ system: [billing], messages: [{ role: 'user', content: SENTENCE }] })).toBe(false);
    expect(isSafetyCheckBody({ system: [{ type: 'text', text: SENTENCE }], tools: [{ name: 'Bash' }] })).toBe(false);
  });

  it('does not recognise title generation or ordinary bodies', () => {
    expect(isSafetyCheckBody({ system: [{ type: 'text', text: 'Generate a concise, sentence-case title' }] })).toBe(false);
    expect(isSafetyCheckBody({ model: 'm', messages: [] })).toBe(false);
  });
});

describe('parseSafetyCheckResponse', () => {
  it('reads a JSON message and an SSE stream to the same usage, with the cache tier split', () => {
    const json = parseSafetyCheckResponse(Buffer.from(JSON.stringify(message)), 'application/json');
    const stream = parseSafetyCheckResponse(sse(streamed()), 'text/event-stream; charset=utf-8');
    expect(json).toMatchObject({ messageId: 'msg_abc', model: 'claude-sonnet-4-6', stopReason: 'stop_sequence' });
    expect(stream).toEqual(json);
    expect((json as { usage: Record<string, unknown> }).usage['cache_creation']).toEqual({
      ephemeral_5m_input_tokens: 0,
      ephemeral_1h_input_tokens: 36783,
    });
    expect((json as { usage: Record<string, unknown> }).usage['output_tokens']).toBe(7);
  });

  it('rejects errors, truncated bodies and streams without message_stop as failed', () => {
    expect(parseSafetyCheckResponse(Buffer.from('{"type":"error","error":{}}'), 'application/json')).toEqual({ rejected: 'failed' });
    expect(parseSafetyCheckResponse(Buffer.from('{"id":"msg_1","type":"mes'), 'application/json')).toEqual({ rejected: 'failed' });
    expect(parseSafetyCheckResponse(sse([...streamed().slice(0, 1), ['error', { type: 'error' }]]), 'text/event-stream')).toEqual({ rejected: 'failed' });
    expect(parseSafetyCheckResponse(sse(streamed().slice(0, 2)), 'text/event-stream')).toEqual({ rejected: 'failed' });
  });

  it('rejects a message without an id as no_message_id', () => {
    const { id: _id, ...noId } = message;
    expect(parseSafetyCheckResponse(Buffer.from(JSON.stringify(noId)), 'application/json')).toEqual({ rejected: 'no_message_id' });
  });
});

describe('SSE usage merge', () => {
  it('parses a streamed call that ends with a data: [DONE] line', () => {
    const body = Buffer.concat([sse(streamed()), Buffer.from('data: [DONE]\n\n')]);
    expect(parseSafetyCheckResponse(body, 'text/event-stream')).toMatchObject({ messageId: 'msg_abc' });
  });

  it('still rejects a streamed call with another line that is not JSON', () => {
    const body = Buffer.concat([sse(streamed()), Buffer.from('data: {broken\n\n')]);
    expect(parseSafetyCheckResponse(body, 'text/event-stream')).toEqual({ rejected: 'failed' });
  });

  it('keeps message_start counts when message_delta sends null or 0', () => {
    const sse = [
      { type: 'message_start', message: { id: 'msg_1', model: 'm', usage: { input_tokens: 107, output_tokens: 1, cache_read_input_tokens: 5 } } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 0, output_tokens: 7, cache_read_input_tokens: null } },
      { type: 'message_stop' },
    ].map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
    const parsed = parseSafetyCheckResponse(Buffer.from(sse), 'text/event-stream') as { usage: Record<string, number> };
    expect(parsed.usage).toMatchObject({ input_tokens: 107, output_tokens: 7, cache_read_input_tokens: 5 });
  });
});

describe('SSE usage merge of a nested object', () => {
  it('keeps the cache-write tiers of message_start when message_delta sends them partial or zeroed', () => {
    const events = streamed();
    events[1] = ['message_delta', { type: 'message_delta', delta: { stop_reason: 'stop_sequence' }, usage: { output_tokens: 7, cache_creation: { ephemeral_1h_input_tokens: 0 } } }];
    const parsed = parseSafetyCheckResponse(sse(events), 'text/event-stream') as { usage: Record<string, unknown> };
    expect(parsed.usage['cache_creation']).toEqual({ ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 36783 });
  });
});

describe('SSE recognised by its body', () => {
  it.each(['', 'application/octet-stream', 'application/json'])('parses a stream sent with content type "%s"', (contentType) => {
    expect(parseSafetyCheckResponse(sse(streamed()), contentType)).toMatchObject({ messageId: 'msg_abc' });
    const dataOnly = Buffer.from(streamed().map(([, data]) => `data: ${JSON.stringify(data)}\n\n`).join(''));
    expect(parseSafetyCheckResponse(dataOnly, contentType)).toMatchObject({ messageId: 'msg_abc' });
  });
});

describe('decodeBody', () => {
  const plain = Buffer.from('hello classifier');
  const cases: Array<[string, Buffer]> = [
    ['gzip', gzipSync(plain)],
    ['x-gzip', gzipSync(plain)],
    ['br', brotliCompressSync(plain)],
    ['deflate', deflateSync(plain)],
    ['', plain],
    ['identity', plain],
  ];
  it.each(cases)('round-trips %s', async (encoding, body) => {
    expect((await decodeBody(encoding, body, 1024)).equals(plain)).toBe(true);
  });

  it('undoes a list of encodings and ignores identity', async () => {
    expect((await decodeBody('gzip, identity', gzipSync(plain), 1024)).equals(plain)).toBe(true);
    expect((await decodeBody('deflate, gzip', gzipSync(deflateSync(plain)), 1024)).equals(plain)).toBe(true);
  });

  it('rejects output over the limit and unknown encodings', async () => {
    await expect(decodeBody('gzip', gzipSync(Buffer.alloc(4096)), 1024)).rejects.toThrow();
    await expect(decodeBody('zstd', plain, 1024)).rejects.toThrow();
  });
});

describe('background request normalizer (AC7)', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('leaves the model of a safety-check body that also mentions the title sentence', async () => {
    vi.stubEnv('CODEMIE_HAIKU_MODEL', 'haiku-forced');
    const interceptor = await new BackgroundRequestNormalizerPlugin().createInterceptor({} as never);
    const body = { model: 'claude-sonnet-5', system: [{ type: 'text', text: `${SENTENCE} Do not write a sentence-case title.` }] };
    const ctx = { headers: { 'content-type': 'application/json' }, requestBody: Buffer.from(JSON.stringify(body)) };
    await interceptor.onRequest?.(ctx as never);
    expect(JSON.parse(ctx.requestBody.toString()).model).toBe('claude-sonnet-5');

    const title = { model: 'claude-sonnet-5', system: 'Generate a concise, sentence-case title' };
    const ctx2 = { headers: { 'content-type': 'application/json' }, requestBody: Buffer.from(JSON.stringify(title)) };
    await interceptor.onRequest?.(ctx2 as never);
    expect(JSON.parse(ctx2.requestBody.toString()).model).toBe('haiku-forced');
  });
});
