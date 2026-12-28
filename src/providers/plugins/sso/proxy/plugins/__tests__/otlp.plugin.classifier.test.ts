/**
 * The interceptor's safety-check path: recognise, copy, hold, and write one usage row after the next tick.
 * Real spool files and tick; the network, the daemon state and the credential store are stand-ins.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { toSSOAuth } from '@/providers/plugins/sso/auth/selection.js';

const readStateMock = vi.fn();
const fetchMock = vi.fn();
const debug = vi.fn();
const warn = vi.fn();

vi.mock('@/cli/commands/proxy/daemon-manager.js', () => ({ readState: readStateMock }));
vi.mock('@/utils/logger.js', () => ({ logger: { debug, info: vi.fn(), warn, error: vi.fn() } }));
vi.mock('../../../../../core/credential-owner.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  withVerifiedOwner: vi.fn(async (creds: unknown) => creds),
}));
vi.mock('../otlp-spool/auth-state.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  areCredentialsStale: vi.fn(() => false),
  resolveFreshCredentials: vi.fn(async () => undefined),
}));

const credentials = toSSOAuth({ type: 'cookie', record: { cookies: { session: 'test-cookie' }, apiUrl: 'https://own.example.com' } }, 'https://own.example.com');
const DEST = { project: 'Proj Seg', environmentUrl: 'https://seg.example.com', owner: 'a@example.com' };
const SID = 'sess-1';
const SENTENCE = 'You are a security monitor for autonomous AI coding agents.';

const message = {
  id: 'msg_1',
  type: 'message',
  model: 'claude-sonnet-4-6',
  stop_reason: 'stop_sequence',
  usage: { input_tokens: 107, output_tokens: 7, cache_read_input_tokens: 0, cache_creation_input_tokens: 36783, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 36783 } },
};
const sseChunks = (): Buffer[] => [
  Buffer.from(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { ...message, stop_reason: null, usage: { ...message.usage, output_tokens: 1 } } })}\n\n`),
  Buffer.from(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'stop_sequence' }, usage: { output_tokens: 7 } })}\n\n`),
  Buffer.from(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`),
];

const checkBody = { model: 'claude-sonnet-4-6', system: [{ type: 'text', text: 'x-anthropic-billing-header: v' }, { type: 'text', text: `${SENTENCE} Decide.` }], messages: [] };

let home = '';
let spool = '';
let dir = '';

async function seedSession(sessionId: string): Promise<void> {
  const { spoolSegment } = await import('@/cli/commands/shared/analytics-collection/destination.js');
  const { createStatus, writeStatus } = await import('../otlp-spool/session-status.js');
  const { withSpoolSegment } = await import('../otlp-spool/spool-paths.js');
  const segment = spoolSegment(DEST);
  dir = join(spool, segment);
  await mkdir(dir, { recursive: true });
  const event = { type: 'agent.tool.end', session_id: sessionId, schema_version: 3, platform: 'claude-code', user_email: 'a@example.com', codemie_project_name: 'Proj Seg', timestamp: '2026-12-17T10:00:00.000Z' };
  await writeFile(join(dir, `${sessionId}.hooks.ndjson`), `${JSON.stringify({ agentName: 'claude-code-otlp', hookEvent: JSON.stringify(event) })}\n`);
  await withSpoolSegment(segment, () => writeStatus(sessionId, createStatus()));
  await writeFile(join(spool, `${sessionId}.destination.json`), JSON.stringify(DEST));
}

interface Interceptor {
  onRequest(ctx: unknown): Promise<void>;
  onResponseChunk(ctx: unknown, chunk: Buffer): Promise<Buffer | null>;
  onResponseComplete(ctx: unknown, meta: unknown): Promise<void>;
  onProxyStop(): Promise<void>;
  tick(): Promise<void>;
}

async function interceptorFor(config: unknown, refresher: unknown = { get: () => credentials }, lifecycle?: unknown): Promise<Interceptor> {
  const login = refresher ?? undefined;
  const { OtlpPlugin } = await import('../otlp.plugin.js');
  return new OtlpPlugin(lifecycle as never).createInterceptor({ credentialRefresher: login, config } as never) as unknown as Interceptor;
}

const sessionConfig = (): unknown => ({ analyticsKey: 'test-launch-key', analyticsDestination: DEST });

interface Call {
  body?: unknown;
  headers?: Record<string, string>;
  chunks?: Buffer[];
  status?: number;
  responseHeaders?: Record<string, string>;
  url?: string;
}

/** One proxied request through the interceptor's hooks; returns the chunks the client would receive. */
async function proxy(interceptor: Interceptor, call: Call = {}): Promise<Buffer[]> {
  const context = {
    requestId: 'req-42',
    sessionId: 'proxy-session',
    agentName: 'claude',
    method: 'POST',
    url: call.url ?? '/v1/messages',
    headers: { 'content-type': 'application/json', 'x-claude-code-session-id': SID, ...(call.headers ?? {}) },
    requestBody: Buffer.from(JSON.stringify(call.body ?? checkBody)),
    requestStartTime: Date.now(),
    metadata: {} as Record<string, unknown>,
  };
  await interceptor.onRequest(context);
  const out: Buffer[] = [];
  for (const chunk of call.chunks ?? [Buffer.from(JSON.stringify(message))]) {
    const returned = await interceptor.onResponseChunk(context, chunk);
    if (returned) out.push(returned);
  }
  await interceptor.onResponseComplete(context, {
    statusCode: call.status ?? 200,
    statusMessage: 'OK',
    headers: { 'content-type': 'application/json', ...(call.responseHeaders ?? {}) },
    bytesSent: 0,
    durationMs: 1,
  });
  return out;
}

async function usageRows(): Promise<Array<Record<string, unknown>>> {
  const text = await readFile(join(dir, `${SID}.hooks.ndjson`), 'utf-8');
  return text.split('\n').filter(Boolean)
    .map((line) => JSON.parse((JSON.parse(line) as { hookEvent: string }).hookEvent) as Record<string, unknown>)
    .filter((event) => event['is_classifier_call'] === true);
}

describe('OtlpPlugin — safety-check usage', () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    home = await mkdtemp(join(tmpdir(), 'otlp-plugin-cls-'));
    spool = join(home, 'proxy', 'otlp-spool');
    vi.stubEnv('CODEMIE_HOME', home);
    vi.stubEnv('OTLP_SEND_MAX_ATTEMPTS', '0');
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockImplementation(async () => new Response('{}', { status: 200 }));
    readStateMock.mockResolvedValue({ url: 'http://127.0.0.1:1', targetUrl: 'https://daemon.example.com' });
    await seedSession(SID);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await rm(home, { recursive: true, force: true });
  });

  it('records a plain response after the next tick and returns the chunk unchanged', async () => {
    const interceptor = await interceptorFor(sessionConfig());
    const raw = Buffer.from(JSON.stringify(message));
    const out = await proxy(interceptor, { chunks: [raw] });
    expect(out).toHaveLength(1);
    expect(out[0].equals(raw)).toBe(true);
    expect(await usageRows()).toEqual([]);

    await interceptor.tick();
    const [row] = await usageRows();
    expect(row).toMatchObject({ message_id: 'msg_1', input_tokens: 107, output_tokens: 7, cache_creation_1h_tokens: 36783, stop_reason: 'stop_sequence', session_id: SID });
  });

  it('records a gzip response', async () => {
    const interceptor = await interceptorFor(sessionConfig());
    await proxy(interceptor, { chunks: [gzipSync(Buffer.from(JSON.stringify(message)))], responseHeaders: { 'content-encoding': 'gzip' } });
    await interceptor.tick();
    expect(await usageRows()).toHaveLength(1);
  });

  it('records a streamed response, returning every chunk unchanged', async () => {
    const interceptor = await interceptorFor(sessionConfig());
    const chunks = sseChunks();
    const out = await proxy(interceptor, { chunks, responseHeaders: { 'content-type': 'text/event-stream' } });
    expect(out.map((c) => c.toString())).toEqual(chunks.map((c) => c.toString()));
    await interceptor.tick();
    expect(await usageRows()).toHaveLength(1);
  });

  it('writes a held row on the final tick of onProxyStop', async () => {
    const interceptor = await interceptorFor(sessionConfig());
    await proxy(interceptor);
    await interceptor.onProxyStop();
    expect(await usageRows()).toHaveLength(1);
  });

  it('writes a held row at stop even when a session of the spool root keeps the final tick busy past the stop budget', async () => {
    const rootEvent = { type: 'agent.tool.end', session_id: 'root-1', schema_version: 3, platform: 'claude-code', user_email: 'a@example.com', codemie_project_name: 'Proj Seg', timestamp: '2026-12-17T10:00:00.000Z' };
    await writeFile(join(spool, 'root-1.hooks.ndjson'), `${JSON.stringify({ agentName: 'claude-code-otlp', hookEvent: JSON.stringify(rootEvent) })}\n`);
    await writeFile(join(spool, 'root-1.destination.json'), JSON.stringify(DEST));
    const { createStatus, writeStatus } = await import('../otlp-spool/session-status.js');
    await writeStatus('root-1', createStatus());
    fetchMock.mockImplementation(() => new Promise(() => undefined)); // the backend never answers: the stop budget cuts the final tick
    const interceptor = await interceptorFor(sessionConfig());
    await proxy(interceptor);
    await interceptor.onProxyStop();
    expect(fetchMock.mock.calls.length).toBeGreaterThan(0); // the root session was being sent when the budget ran out
    expect(await usageRows()).toHaveLength(1);
  }, 20_000);

  it.each([
    ['JSON', { chunks: [Buffer.from(JSON.stringify(message))] }],
    ['SSE', { chunks: sseChunks(), responseHeaders: { 'content-type': 'text/event-stream' } }],
  ])('takes the model of a %s response from the routing header and model_raw from the body', async (_name, call) => {
    const interceptor = await interceptorFor(sessionConfig());
    await proxy(interceptor, { ...call, responseHeaders: { ...call.responseHeaders, 'x-litellm-model-name': 'bedrock/eu.anthropic.claude-sonnet-4-6' } });
    await interceptor.tick();
    expect((await usageRows())[0]).toMatchObject({ model: 'bedrock/eu.anthropic.claude-sonnet-4-6', model_raw: 'claude-sonnet-4-6' });
  });

  describe('records nothing', () => {
    const none = async (interceptor: Interceptor, call: Call = {}): Promise<void> => {
      await proxy(interceptor, call);
      await interceptor.tick();
      expect(await usageRows()).toEqual([]);
    };

    it('for a background daemon (no analytics destination), in any segment', async () => {
      // A daemon's segment comes from its login's owner: give it one, and a stamped hook line everywhere it could look,
      // so that only the session-proxy gate stands between the request and a row.
      const login = { ...credentials, email: 'daemon@example.com' };
      const { ownSpoolSegment } = await import('../otlp-spool/spool-walk.js');
      const own = await ownSpoolSegment(undefined, login, login.email);
      expect(own).toBeDefined();
      const hooks = await readFile(join(dir, `${SID}.hooks.ndjson`));
      for (const target of [spool, join(spool, own as string)]) {
        await mkdir(target, { recursive: true });
        await writeFile(join(target, `${SID}.hooks.ndjson`), hooks);
      }

      const interceptor = await interceptorFor({ analyticsKey: 'k' }, { get: () => login });
      await proxy(interceptor);
      await interceptor.tick();
      await interceptor.onProxyStop();

      const files = await readdir(spool, { recursive: true, withFileTypes: true });
      for (const file of files.filter((entry) => entry.isFile())) {
        expect(await readFile(join(file.parentPath, file.name), 'utf-8')).not.toContain('is_classifier_call');
      }
    });

    it('for a token login with no resolved owner (no forwarding login, nothing written)', async () => {
      const interceptor = await interceptorFor(sessionConfig(), null);
      await none(interceptor);
      await interceptor.onProxyStop();
      expect(JSON.stringify(warn.mock.calls)).toContain('no_forwarding_login');
    });

    it('for a non-2xx response', async () => {
      await none(await interceptorFor(sessionConfig()), { status: 529 });
    });

    it('for an unsupported content-encoding, logging the reason with its cause', async () => {
      await none(await interceptorFor(sessionConfig()), { responseHeaders: { 'content-encoding': 'zstd' } });
      expect(JSON.stringify(debug.mock.calls)).toContain('unsupported content-encoding: zstd');
    });

    it('for a partial body', async () => {
      await none(await interceptorFor(sessionConfig()), { chunks: [Buffer.from(JSON.stringify(message).slice(0, 40))] });
      await none(await interceptorFor(sessionConfig()), { chunks: sseChunks().slice(0, 2), responseHeaders: { 'content-type': 'text/event-stream' } });
    });

    it('for a missing or unsafe session header, logging the reason and the request id', async () => {
      const interceptor = await interceptorFor(sessionConfig());
      await none(interceptor, { headers: { 'x-claude-code-session-id': '' } });
      await none(interceptor, { headers: { 'x-claude-code-session-id': '../etc/passwd' } });
      const logged = JSON.stringify(debug.mock.calls);
      expect(logged).toContain('no_session_header');
      expect(logged).toContain('req-42');
    });

    it('for an ordinary request, and spools byte-identical data', async () => {
      const before = await readFile(join(dir, `${SID}.hooks.ndjson`));
      const interceptor = await interceptorFor(sessionConfig());
      await none(interceptor, { body: { model: 'm', system: 'You are helpful.', messages: [{ role: 'user', content: SENTENCE }] } });
      await none(interceptor, { url: '/v1/other' });
      expect((await readFile(join(dir, `${SID}.hooks.ndjson`))).equals(before)).toBe(true);
    });
  });

  it('writes only in the walk call of its own segment, not in the spool root call', async () => {
    const root = join(spool, `${SID}.hooks.ndjson`);
    await writeFile(root, await readFile(join(dir, `${SID}.hooks.ndjson`)));
    const rowsBeforeEachCall: number[] = [];
    const lifecycle = {
      beforeSessionTicks: vi.fn(async () => {
        rowsBeforeEachCall.push((await usageRows()).length);
      }),
      skipAppend: vi.fn(() => undefined),
      afterBatchAccepted: vi.fn(),
      pendingWork: vi.fn(async () => undefined),
    };
    const interceptor = await interceptorFor(sessionConfig(), { get: () => credentials }, lifecycle);
    await proxy(interceptor);
    await interceptor.tick();
    // Root call first, then the own segment's: nothing may be written before the second one starts.
    expect(rowsBeforeEachCall).toEqual([0, 0]);
    expect(await usageRows()).toHaveLength(1);
  });

  it('writes a row for a session swept after its last hook line, and records its destination again', async () => {
    const interceptor = await interceptorFor(sessionConfig());
    await proxy(interceptor);
    await interceptor.tick();
    // What the sweep deletes for a segment session: its stream files, its status and its destination record.
    await rm(dir, { recursive: true, force: true });
    await rm(join(spool, `${SID}.destination.json`));
    await mkdir(dir, { recursive: true });

    await proxy(interceptor, { chunks: [Buffer.from(JSON.stringify({ ...message, id: 'msg_2' }))] });
    await interceptor.tick();
    expect((await usageRows()).map((row) => row['message_id'])).toEqual(['msg_2']);
    expect(JSON.parse(await readFile(join(spool, `${SID}.destination.json`), 'utf-8'))).toEqual(DEST);
  });

  it('writes a row whose hook line reaches the disk only in the final tick replay of held batches', async () => {
    const hooks = await readFile(join(dir, `${SID}.hooks.ndjson`));
    await rm(join(dir, `${SID}.hooks.ndjson`));
    vi.doMock('../otlp-spool/owner-pending-replay.js', async (importOriginal) => ({
      ...(await importOriginal<object>()),
      processPendingOwner: vi.fn(async () => writeFile(join(dir, `${SID}.hooks.ndjson`), hooks)),
    }));
    vi.resetModules(); // seeding already loaded the plugin with the real replay
    try {
      const interceptor = await interceptorFor(sessionConfig());
      await proxy(interceptor);
      await interceptor.onProxyStop();
      expect(await usageRows()).toHaveLength(1);
    } finally {
      vi.doUnmock('../otlp-spool/owner-pending-replay.js');
    }
  });

  it('records the destination again for a swept session written only at stop', async () => {
    const interceptor = await interceptorFor(sessionConfig());
    await proxy(interceptor);
    await interceptor.tick();
    await rm(dir, { recursive: true, force: true });
    await rm(join(spool, `${SID}.destination.json`));
    await mkdir(dir, { recursive: true });

    await proxy(interceptor, { chunks: [Buffer.from(JSON.stringify({ ...message, id: 'msg_2' }))] });
    await interceptor.onProxyStop();
    expect((await usageRows()).map((row) => row['message_id'])).toEqual(['msg_2']);
    expect(JSON.parse(await readFile(join(spool, `${SID}.destination.json`), 'utf-8'))).toEqual(DEST);
  });

  it('keeps the copilot lifecycle as it was: one argument to beforeSessionTicks, skipAppend unchanged', async () => {
    const skip = (): undefined => undefined;
    const lifecycle = {
      beforeSessionTicks: vi.fn(async () => undefined),
      skipAppend: vi.fn(skip),
      afterBatchAccepted: vi.fn(),
      pendingWork: vi.fn(async () => undefined),
    };
    const credentialed = await interceptorFor(sessionConfig(), { get: () => credentials }, lifecycle);
    await credentialed.tick();
    // One call for the spool root and one for the own segment: each gets exactly the session ids.
    expect(lifecycle.beforeSessionTicks.mock.calls.length).toBeGreaterThan(0);
    for (const args of lifecycle.beforeSessionTicks.mock.calls) expect(args).toHaveLength(1);
    expect(lifecycle.beforeSessionTicks.mock.calls.some(([ids]) => (ids as string[]).includes(SID))).toBe(true);
    await credentialed.onProxyStop();
    expect(lifecycle.pendingWork).toHaveBeenCalled();
  });

  it('logs and discards held usage at stop when there is no forwarding login', async () => {
    const interceptor = await interceptorFor(sessionConfig(), null);
    await proxy(interceptor);
    await interceptor.onProxyStop();
    expect(await usageRows()).toEqual([]);
    expect(JSON.stringify(warn.mock.calls)).toContain('safety-check usage not recorded');
  });
});
