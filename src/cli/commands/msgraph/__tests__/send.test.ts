import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveMsgraphEnv, type MsgraphEnv } from '../env.js';
import { MsgraphError } from '../errors.js';
import { createGraphClient, retryAfterMs, type DownloadBody, type GraphClient } from '../graph/send.js';
import { buildTarget } from '../graph/target.js';

interface Seen {
  method: string;
  url: string;
  auth: string | undefined;
  headers: IncomingMessage['headers'];
  body: string;
}

let server: Server;
let origin: string;
let seen: Seen[];
let handler: (req: Seen, res: ServerResponse, n: number) => void;
let tokenCalls: Array<{ forceRefresh?: boolean }>;
let sleeps: number[];

function setup(extra: Record<string, string> = {}): { env: MsgraphEnv; client: GraphClient } {
  const env = resolveMsgraphEnv({ CODEMIE_MSGRAPH_TEST_GRAPH: origin, ...extra }, false);
  const client = createGraphClient(
    env,
    {
      async getToken(options) {
        tokenCalls.push({ forceRefresh: options?.forceRefresh });
        return options?.forceRefresh ? 'tok-2' : 'tok-1';
      },
    },
    { sleep: async (ms) => void sleeps.push(ms) }
  );
  return { env, client };
}

function reply(res: ServerResponse, status: number, body: unknown = {}, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

async function failure(promise: Promise<unknown>): Promise<MsgraphError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(MsgraphError);
    return error as MsgraphError;
  }
  throw new Error('expected rejection');
}

beforeEach(async () => {
  seen = [];
  tokenCalls = [];
  sleeps = [];
  handler = (_req, res) => reply(res, 200, { ok: true });
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const entry: Seen = {
        method: req.method ?? '',
        url: req.url ?? '',
        auth: req.headers.authorization,
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      };
      seen.push(entry);
      handler(entry, res, seen.length);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('retry', () => {
  it('retries 429 twice honouring Retry-After, then succeeds (AC20)', async () => {
    handler = (_r, res, n) => (n < 3 ? reply(res, 429, {}, { 'retry-after': '1' }) : reply(res, 200, { ok: n }));
    const { env, client } = setup();
    const out = await client.getJson<{ ok: number }>(buildTarget(env, '/me'));
    expect(out.ok).toBe(3);
    expect(seen).toHaveLength(3);
    expect(sleeps).toEqual([1000, 1000]);
  });

  it('waits 2 s then 4 s without a usable Retry-After', async () => {
    handler = (_r, res, n) => (n < 3 ? reply(res, 429, {}, { 'retry-after': 'soon' }) : reply(res, 200));
    const { env, client } = setup();
    await client.getJson(buildTarget(env, '/me'));
    expect(sleeps).toEqual([2000, 4000]);
  });

  it('reads Retry-After as delay seconds or an HTTP date, capped at 60 s', () => {
    const now = Date.parse('2026-12-15T10:00:00Z');
    expect(retryAfterMs('7', 0, now)).toBe(7000);
    expect(retryAfterMs('Tue, 15 Dec 2026 10:00:12 GMT', 0, now)).toBe(12_000);
    expect(retryAfterMs('Wed, 21 Oct 2099 07:28:00 GMT', 0, now)).toBe(60_000);
    expect(retryAfterMs('Tue, 15 Dec 2026 09:59:00 GMT', 0, now)).toBe(0);
    expect(retryAfterMs('1.5', 1, now)).toBe(4000);
    expect(retryAfterMs(null, 0, now)).toBe(2000);
  });

  it('gives up after the first attempt and 3 retries with a clear error', async () => {
    handler = (_r, res) => reply(res, 429, {}, { 'retry-after': '0' });
    const { env, client } = setup();
    const error = await failure(client.getJson(buildTarget(env, '/me')));
    expect(error.code).toBe('graph_error');
    expect(error.message).toMatch(/429/);
    expect(seen).toHaveLength(4);
  });

  it('retries 503 on a read only (AC21)', async () => {
    handler = (_r, res, n) => (n < 2 ? reply(res, 503, {}, { 'retry-after': '1' }) : reply(res, 200, { ok: true }));
    const { env, client } = setup();
    await client.getJson(buildTarget(env, '/me'));
    expect(seen).toHaveLength(2);
  });

  it('does not re-send a write answered 503 and reports an unknown outcome (AC21, AC26)', async () => {
    handler = (_r, res) => reply(res, 503);
    const { env, client } = setup();
    const error = await failure(client.send({ method: 'POST', url: buildTarget(env, '/me/sendMail'), body: { kind: 'json', value: { a: 1 } } }));
    expect(seen).toHaveLength(1);
    expect(error.code).toBe('graph_error');
    expect(error.outcomeUnknown).toBe(true);
    expect(error.hint).toMatch(/Sent Items/);
  });

  it('retries a write on 429 and treats a 4xx as definite', async () => {
    handler = (_r, res, n) => (n < 2 ? reply(res, 429, {}, { 'retry-after': '1' }) : reply(res, 400, { error: { message: 'bad' } }));
    const { env, client } = setup();
    const error = await failure(client.send({ method: 'POST', url: buildTarget(env, '/me/sendMail'), body: { kind: 'json', value: {} } }));
    expect(seen).toHaveLength(2);
    expect(error.outcomeUnknown).toBe(false);
    expect(error.message).toContain('bad');
  });

  it('a POST read (search) may mark itself read and retries 503', async () => {
    handler = (_r, res, n) => (n < 2 ? reply(res, 503) : reply(res, 200, { ok: true }));
    const { env, client } = setup();
    await client.send({ method: 'POST', url: buildTarget(env, '/search/query'), body: { kind: 'json', value: {} }, isRead: true });
    expect(seen).toHaveLength(2);
  });

  it('a write cut by a connection reset is an unknown outcome', async () => {
    handler = (req, res) => {
      void req;
      res.socket?.destroy();
    };
    const { env, client } = setup();
    const error = await failure(client.send({ method: 'POST', url: buildTarget(env, '/me/sendMail'), body: { kind: 'json', value: {} } }));
    expect(error.outcomeUnknown).toBe(true);
    expect(seen).toHaveLength(1);
  });
});

describe('deadline (AC27)', () => {
  it('fails at once when Retry-After is longer than the time left', async () => {
    handler = (_r, res) => reply(res, 429, {}, { 'retry-after': '30' });
    const { env, client } = setup({ MSGRAPH_TOTAL_TIMEOUT_MS: '5000' });
    const error = await failure(client.getJson(buildTarget(env, '/me')));
    expect(error.code).toBe('graph_error');
    expect(error.message).toMatch(/30/);
    expect(sleeps).toEqual([]);
    expect(seen).toHaveLength(1);
  });

  it('a write the deadline stops before it is sent is a definite failure, not an unknown outcome', async () => {
    const env = resolveMsgraphEnv({ CODEMIE_MSGRAPH_TEST_GRAPH: origin, MSGRAPH_TOTAL_TIMEOUT_MS: '1000' }, false);
    let clock = 0;
    const client = createGraphClient(env, { getToken: async () => 'tok-1' }, { now: () => clock });
    clock = 5000; // the command time is used up before the write starts
    const error = await failure(client.send({ method: 'POST', url: buildTarget(env, '/me/sendMail'), body: { kind: 'json', value: {} } }));
    expect(error.outcomeUnknown).toBe(false);
    expect(error.message).toMatch(/nothing was sent/);
    expect(seen).toHaveLength(0);
  });

  it('cuts an in-flight write at the deadline as an unknown outcome', async () => {
    handler = () => undefined; // never answers
    const { env, client } = setup({ MSGRAPH_TOTAL_TIMEOUT_MS: '300', MSGRAPH_REQUEST_TIMEOUT_MS: '5000' });
    const error = await failure(client.send({ method: 'POST', url: buildTarget(env, '/me/sendMail'), body: { kind: 'json', value: {} } }));
    expect(error.outcomeUnknown).toBe(true);
  });
});

describe('401 (AC31)', () => {
  it('refreshes once and retries once', async () => {
    handler = (_r, res, n) => (n === 1 ? reply(res, 401) : reply(res, 200, { ok: true }));
    const { env, client } = setup();
    await client.getJson(buildTarget(env, '/me'));
    expect(seen.map((s) => s.auth)).toEqual(['Bearer tok-1', 'Bearer tok-2']);
    expect(tokenCalls.some((c) => c.forceRefresh)).toBe(true);
  });

  it('exits 2 not_signed_in on a second 401', async () => {
    handler = (_r, res) => reply(res, 401);
    const { env, client } = setup();
    const error = await failure(client.getJson(buildTarget(env, '/me')));
    expect(error.code).toBe('not_signed_in');
    expect(error.exitCode).toBe(2);
    expect(seen).toHaveLength(2);
  });
});

describe('pre-authorised upload URL (AC32)', () => {
  it('sends no bearer, never re-sends a chunk on 5xx and keeps the URL out of the error', async () => {
    handler = (_r, res) => reply(res, 502);
    const { client } = setup();
    const error = await failure(
      client.send({ method: 'PUT', uploadUrl: `${origin}/upload/abc?sig=SECRETSIG`, body: { kind: 'bytes', data: new Uint8Array([1, 2, 3]), headers: { 'Content-Range': 'bytes 0-2/3' } } })
    );
    expect(seen).toHaveLength(1);
    expect(seen[0].auth).toBeUndefined();
    expect(seen[0].headers['content-range']).toBe('bytes 0-2/3');
    expect(error.outcomeUnknown).toBe(true);
    expect(`${error.message} ${error.hint ?? ''}`).not.toContain('SECRETSIG');
    expect(`${error.message} ${error.hint ?? ''}`).not.toContain('/upload/abc');
  });

  it('retries 429 only', async () => {
    handler = (_r, res, n) => (n < 2 ? reply(res, 429, {}, { 'retry-after': '1' }) : reply(res, 200, { ok: true }));
    const { client } = setup();
    await client.send({ method: 'PUT', uploadUrl: `${origin}/upload/x`, body: { kind: 'bytes', data: new Uint8Array([1]) } });
    expect(seen).toHaveLength(2);
  });

  it('under the fake-Graph switch refuses an upload URL that is not the fake server, even over https', async () => {
    const { client } = setup();
    const error = await failure(client.send({ method: 'PUT', uploadUrl: 'https://upload.example.com/s?sig=x', body: { kind: 'bytes', data: new Uint8Array([1]) } }));
    expect(error.code).toBe('invalid_input');
    expect(seen).toHaveLength(0);
  });

  it('refuses a plain http URL that is not the fake origin, and an unrelated host', async () => {
    const { client } = setup();
    expect((await failure(client.send({ method: 'PUT', uploadUrl: 'http://example.com/u', body: { kind: 'bytes', data: new Uint8Array() } }))).code).toBe('invalid_input');
    expect(seen).toHaveLength(0);
  });
});

describe('answers', () => {
  it('carries the HTTP status of a Graph error, so callers never parse the message', async () => {
    handler = (_r, res) => reply(res, 404, { error: { message: 'gone' } });
    const { env, client } = setup();
    const error = await failure(client.getJson(buildTarget(env, '/me/messages/x')));
    expect(error.status).toBe(404);
    expect(error.message).toContain('gone');
  });

  it('getJson turns an empty or non-JSON 2xx body into a graph_error instead of undefined (CR-015)', async () => {
    handler = (_r, res) => {
      res.writeHead(200);
      res.end();
    };
    const { env, client } = setup();
    const error = await failure(client.getJson(buildTarget(env, '/me')));
    expect(error.code).toBe('graph_error');
    expect(error.message).toMatch(/without a JSON body/);
  });
});

describe('request shaping, paging and download', () => {
  it('sends the UTC Prefer header and ConsistencyLevel for $search', async () => {
    const { env, client } = setup();
    await client.getJson(buildTarget(env, '/me/messages', { $search: '"x"' }));
    expect(seen[0].headers.prefer).toContain('outlook.timezone="UTC"');
    expect(seen[0].headers.consistencylevel).toBe('eventual');
    await client.getJson(buildTarget(env, '/me'));
    expect(seen[1].headers.consistencylevel).toBeUndefined();
  });

  it('follows nextLink up to the limit and reports the continuation when the limit ends a page', async () => {
    handler = (req, res) => {
      const page = req.url.includes('skip=1') ? 2 : 1;
      reply(res, 200, { value: [{ n: page * 10 }, { n: page * 10 + 1 }], '@odata.nextLink': `https://graph.microsoft.com/v1.0/me/messages?skip=${page}` });
    };
    const { env, client } = setup();
    const result = await client.page<{ n: number }>(buildTarget(env, '/me/messages'), { limit: 4 });
    expect(result.items.map((i) => i.n)).toEqual([10, 11, 20, 21]);
    expect(result.nextLink?.origin).toBe(origin);
    expect(result.more).toBe(true);
    expect(seen).toHaveLength(2);
  });

  it('gives no continuation for a page cut part way, which would skip the rest of that page', async () => {
    handler = (req, res) => {
      const page = req.url.includes('skip=1') ? 2 : 1;
      reply(res, 200, { value: [{ n: page * 10 }, { n: page * 10 + 1 }], '@odata.nextLink': `https://graph.microsoft.com/v1.0/me/messages?skip=${page}` });
    };
    const { env, client } = setup();
    const result = await client.page<{ n: number }>(buildTarget(env, '/me/messages'), { limit: 3 });
    expect(result.items.map((i) => i.n)).toEqual([10, 11, 20]);
    expect(result.nextLink).toBeUndefined();
    expect(result.more).toBe(true);
  });

  it('refuses a nextLink to another host', async () => {
    handler = (_r, res) => reply(res, 200, { value: [{ n: 1 }], '@odata.nextLink': 'https://evil.example/v1.0/x' });
    const { env, client } = setup();
    expect((await failure(client.page(buildTarget(env, '/me/messages'), { limit: 50 }))).code).toBe('invalid_input');
    expect(seen).toHaveLength(1);
  });

  it('stops a nextLink loop', async () => {
    handler = (_r, res) => reply(res, 200, { value: [{ n: 1 }], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/messages?loop=1' });
    const { env, client } = setup();
    const error = await failure(client.page(buildTarget(env, '/me/messages'), { limit: 500 }));
    expect(error.code).toBe('graph_error');
    expect(error.message).toMatch(/loop/i);
  });

  it('downloads following a redirect without the bearer', async () => {
    handler = (req, res) => {
      if (req.url.startsWith('/v1.0/file')) {
        res.writeHead(302, { location: `${origin}/blob` });
        res.end();
      } else {
        res.writeHead(200);
        res.end('DATA');
      }
    };
    const { env, client } = setup();
    const parts: string[] = [];
    await client.download(buildTarget(env, '/file'), collectInto(parts));
    expect(parts.join('')).toBe('DATA');
    expect(seen[0].auth).toBe('Bearer tok-1');
    expect(seen[1].auth).toBeUndefined();
  });
});

function collectInto(parts: string[], onChunk?: (text: string) => void): (body: DownloadBody) => Promise<void> {
  return async ({ chunks }) => {
    for await (const chunk of chunks) {
      const text = Buffer.from(chunk).toString('utf8');
      parts.push(text);
      onChunk?.(text);
    }
  };
}

/** A body that yields one chunk per read and logs each pull, so the test sees when the stream is read. */
function pulledStream(chunks: string[], events: string[], headers: Record<string, string> = {}): Response {
  let next = 0;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller): void {
        events.push(`pull ${next}`);
        if (next < chunks.length) controller.enqueue(new TextEncoder().encode(chunks[next++]));
        else controller.close();
      },
    },
    { highWaterMark: 0 }
  );
  return new Response(body, { status: 200, headers });
}

function stubbedClient(responses: Array<() => Response>): { env: MsgraphEnv; client: GraphClient } {
  const env = resolveMsgraphEnv({ CODEMIE_MSGRAPH_TEST_GRAPH: origin }, false);
  let call = 0;
  const stubFetch = (async () => responses[Math.min(call++, responses.length - 1)]()) as typeof fetch;
  const client = createGraphClient(env, { getToken: async () => 'tok-1' }, { fetch: stubFetch, sleep: async (ms) => void sleeps.push(ms) });
  return { env, client };
}

describe('streaming download', () => {
  it('streams chunks to the consumer without buffering', async () => {
    const events: string[] = [];
    const { env, client } = stubbedClient([() => pulledStream(['A', 'B', 'C'], events, { 'content-length': '3' })]);
    let contentLength: number | undefined;
    const parts: string[] = [];
    await client.download(buildTarget(env, '/file'), async (body) => {
      contentLength = body.contentLength;
      await collectInto(parts, (text) => events.push(`got ${text}`))(body);
    });
    expect(parts).toEqual(['A', 'B', 'C']);
    expect(contentLength).toBe(3);
    // Each chunk reaches the consumer before the next one is read: nothing is collected first.
    expect(events).toEqual(['pull 0', 'got A', 'pull 1', 'got B', 'pull 2', 'got C', 'pull 3']);
  });

  it('leaves contentLength out when the header is missing, invalid or counts an encoded body', async () => {
    const lengths: Array<number | undefined> = [];
    const { env, client } = stubbedClient([
      () => pulledStream(['A'], [], {}),
      () => pulledStream(['A'], [], { 'content-length': '-1' }),
      () => pulledStream(['A'], [], { 'content-length': '12', 'content-encoding': 'gzip' }),
    ]);
    for (let i = 0; i < 3; i += 1) {
      await client.download(buildTarget(env, '/file'), async (body) => {
        lengths.push(body.contentLength);
        await collectInto([])(body);
      });
    }
    expect(lengths).toEqual([undefined, undefined, undefined]);
  });

  it('retries a 429 then a 503 on the first hop before any byte', async () => {
    handler = (_r, res, n) => {
      if (n === 1) reply(res, 429, {}, { 'retry-after': '2' });
      else if (n === 2) reply(res, 503, {}, { 'retry-after': '3' });
      else {
        res.writeHead(200);
        res.end('DATA');
      }
    };
    const { env, client } = setup();
    let consumerCalls = 0;
    const parts: string[] = [];
    await client.download(buildTarget(env, '/file'), async (body) => {
      consumerCalls += 1;
      await collectInto(parts)(body);
    });
    expect(consumerCalls).toBe(1);
    expect(parts.join('')).toBe('DATA');
    expect(sleeps).toEqual([2000, 3000]);
    expect(seen.map((s) => s.auth)).toEqual(['Bearer tok-1', 'Bearer tok-1', 'Bearer tok-1']);
  });

  it('a stall mid-body fails as a timeout', async () => {
    handler = (_r, res) => {
      res.writeHead(200, { 'content-length': '10' });
      res.write('ab'); // then never another byte
    };
    const { env, client } = setup({ MSGRAPH_REQUEST_TIMEOUT_MS: '200' });
    const parts: string[] = [];
    const error = await failure(client.download(buildTarget(env, '/file'), collectInto(parts)));
    expect(error.code).toBe('graph_error');
    expect(error.message).toMatch(/timed out/);
    expect(parts).toEqual(['ab']);
  });

  it('an error from the consumer surfaces unchanged', async () => {
    handler = (_r, res) => {
      res.writeHead(200);
      res.end('DATA');
    };
    const { env, client } = setup();
    const boom = new Error('disk full');
    await expect(
      client.download(buildTarget(env, '/file'), async () => {
        throw boom;
      })
    ).rejects.toBe(boom);
  });

  it('maps a connection failure before any response to the network error', async () => {
    const env = resolveMsgraphEnv({ CODEMIE_MSGRAPH_TEST_GRAPH: origin }, false);
    const failingFetch = (async () => {
      throw new TypeError('fetch failed');
    }) as typeof fetch;
    const client = createGraphClient(env, { getToken: async () => 'tok-1' }, { fetch: failingFetch });
    const error = await failure(client.download(buildTarget(env, '/file'), collectInto([])));
    expect(error.code).toBe('graph_error');
    expect(error.message).toMatch(/network error/);
  });

  it('maps a reset in the middle of the body to the network error', async () => {
    const { env, client } = stubbedClient([
      () => {
        let sent = false;
        const body = new ReadableStream<Uint8Array>({
          pull(controller): void {
            if (!sent) {
              sent = true;
              controller.enqueue(new TextEncoder().encode('ab'));
            } else controller.error(new TypeError('terminated'));
          },
        });
        return new Response(body, { status: 200 });
      },
    ]);
    const parts: string[] = [];
    const error = await failure(client.download(buildTarget(env, '/file'), collectInto(parts)));
    expect(error.message).toMatch(/network error/);
    expect(parts).toEqual(['ab']);
  });

  it('cancels the body when the consumer throws before reading', async () => {
    let cancelled = false;
    const { env, client } = stubbedClient([
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller): void {
              controller.enqueue(new Uint8Array([1]));
            },
            cancel(): void {
              cancelled = true;
            },
          }),
          { status: 200 }
        ),
    ]);
    const boom = new Error('refused early');
    await expect(
      client.download(buildTarget(env, '/file'), async () => {
        throw boom;
      })
    ).rejects.toBe(boom);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(cancelled).toBe(true);
  });

  it('keeps contentLength for an identity encoding and drops an unsafe integer', async () => {
    const lengths: Array<number | undefined> = [];
    const { env, client } = stubbedClient([
      () => pulledStream(['A'], [], { 'content-length': '1', 'content-encoding': 'identity' }),
      () => pulledStream(['A'], [], { 'content-length': '99999999999999999999' }),
    ]);
    for (let i = 0; i < 2; i += 1) {
      await client.download(buildTarget(env, '/file'), async (body) => {
        lengths.push(body.contentLength);
        await collectInto([])(body);
      });
    }
    expect(lengths).toEqual([1, undefined]);
  });
});
