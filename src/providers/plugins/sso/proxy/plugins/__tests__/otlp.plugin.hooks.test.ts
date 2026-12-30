/**
 * Tests for `OtlpPlugin`'s `/v1/analytics/hooks` route: one hook invocation's batch is appended
 * to the spool as a single write, so the client's commit decision can be a single boolean
 * (honest 500 on a spool-write failure, 202 only once the batch is actually durable).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'http';
import type { ProxyContext } from '../../proxy-types.js';
import type { ProxyHTTPClient } from '../../proxy-http-client.js';
import { toSSOAuth } from '@/providers/plugins/sso/auth/selection.js';

const recordStampLossMock = vi.fn().mockResolvedValue(undefined);
const appendSpoolMock = vi.fn(
  async (_sessionId: string, _stream: string, _data: string, _projectNames?: string[], _options?: { carriedSince?: number; skipIf?: () => Promise<boolean>; reduced?: boolean }) => {}
);
vi.mock('../otlp-spool/spool-io.js', () => ({ appendSpool: appendSpoolMock, recordStampLoss: recordStampLossMock }));

const scheduleMock = vi.fn();
const lateSkipMock = vi.fn((_agent: string, _sid: string, _events: unknown[]): (() => Promise<boolean>) | undefined => undefined);
const hookLifecycle = {
  beforeSessionTicks: vi.fn(),
  skipAppend: lateSkipMock,
  afterBatchAccepted: scheduleMock,
};

const getAnalyticsAgentMock = vi.fn((name: string) =>
  name === 'claude-code-otlp' || name === 'copilot-cli-otlp' ? { name } : undefined
);
vi.mock('@/agents/registry.js', () => ({
  AgentRegistry: { getAnalyticsAgent: getAnalyticsAgentMock },
}));

// The stop path's final tick: walk, owner and per-session processing are stubbed (the route tests never reach them).
const processSessionTickMock = vi.fn(async (_sessionId: string, _creds: unknown, _options?: { final?: boolean }) => {});
vi.mock('../otlp-spool/tick-processor.js', () => ({ processSessionTick: processSessionTickMock, applyConsentRefusals: async () => 0, applyStoredDestinationRefusals: async () => 0 }));
const walkSpoolMock = vi.fn(async (_segment: string | undefined, visit: (ids: string[]) => Promise<void>) => visit(['s1']));
vi.mock('../otlp-spool/spool-walk.js', () => ({
  walkSpool: walkSpoolMock,
  ownSpoolSegment: vi.fn(async () => undefined),
  forwardingLogin: vi.fn(async (_config: unknown, creds: unknown) => creds),
  noDestinationReplay: vi.fn(async () => undefined),
  segmentDestination: vi.fn(async () => undefined),
  recordMissingDestinations: vi.fn(async () => {}),
}));
vi.mock('../otlp-spool/owner-pending-replay.js', () => ({ processPendingOwner: vi.fn(async () => {}) }));
vi.mock('../../../../../core/credential-owner.js', () => ({ withVerifiedOwner: vi.fn(async (creds: unknown) => creds) }));
vi.mock('../otlp-spool/auth-state.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  areCredentialsStale: vi.fn(() => false),
  resolveFreshCredentials: vi.fn(async () => undefined),
}));

const { OtlpPlugin } = await import('../otlp.plugin.js');
const { GatewayKeyPlugin } = await import('../gateway-key.plugin.js');

function fakeResponse(): ServerResponse & { statusCode: number; body: string } {
  const res = {
    statusCode: 0,
    body: '',
    setHeader: () => {},
    end(chunk?: string) {
      res.body = chunk ?? '';
    },
  };
  return res as unknown as ServerResponse & { statusCode: number; body: string };
}

function hooksContext(body: unknown, overrides: Partial<ProxyContext> = {}): ProxyContext {
  return {
    requestId: 'req-1',
    sessionId: 'proxy-session',
    agentName: 'claude-code-otlp',
    method: 'POST',
    url: '/v1/analytics/hooks',
    headers: {},
    requestBody: typeof body === 'string' ? Buffer.from(body) : Buffer.from(JSON.stringify(body)),
    requestStartTime: Date.now(),
    metadata: { gatewayKeyValidated: true },
    ...overrides,
  } as ProxyContext;
}

async function postHooks(body: unknown, overrides: Partial<ProxyContext> = {}) {
  const plugin = new OtlpPlugin(hookLifecycle);
  const interceptor = plugin.createInterceptor({} as never);
  const res = fakeResponse();
  await interceptor.handleRequest(hooksContext(body, overrides), {} as IncomingMessage, res, {} as ProxyHTTPClient);
  return res;
}

function hookEvent(sessionId: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { type: 'agent.usage.request', session_id: sessionId, ...extra };
}

describe('OtlpPlugin — a session proxy config wires the launch key and the destination into the intake (CR-028)', () => {
  const DEST = { project: 'proj-launch', environmentUrl: 'https://env.example.com/code-assistant-api', owner: 'dev@example.com' };
  const KEY = 'test-launch-key';
  const SESSION = '0b7c2e7a-1f4e-4c55-9a8e-2f6a5d7c9e11';
  let home = '';

  beforeEach(async () => {
    const { mkdtemp } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    home = await mkdtemp(join(tmpdir(), 'otlp-plugin-session-'));
    vi.stubEnv('CODEMIE_HOME', home);
    appendSpoolMock.mockReset();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    // The logger's file under the temporary CODEMIE_HOME is still open: Windows cannot remove the folder until it closes.
    await (await import('@/utils/logger.js')).logger.close();
    const { rm } = await import('node:fs/promises');
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  async function post(headers: Record<string, string>): Promise<number> {
    const interceptor = new OtlpPlugin(hookLifecycle).createInterceptor({
      config: { analyticsKey: KEY, analyticsDestination: DEST },
    } as never);
    const res = fakeResponse();
    // The gateway key is validated: only the launch key may open a session proxy's analytics intake.
    await interceptor.handleRequest(
      hooksContext({ agentName: 'claude-code-otlp', hookEvents: [hookEvent(SESSION)] }, { headers }),
      {} as IncomingMessage,
      res,
      {} as ProxyHTTPClient
    );
    return res.statusCode;
  }

  it('401 without the bearer, 403 with a browser Origin, 202 with the key and the line spooled under the destination segment', async () => {
    const { spoolSegment } = await import('@/cli/commands/shared/analytics-collection/destination.js');
    const { currentSpoolSegment } = await import('../otlp-spool/spool-paths.js');
    const segments: Array<string | undefined> = [];
    appendSpoolMock.mockImplementation(async () => {
      segments.push(currentSpoolSegment());
    });

    expect(await post({})).toBe(401);
    expect(await post({ authorization: `Bearer ${KEY}`, origin: 'https://evil.example.com' })).toBe(403);
    expect(appendSpoolMock).not.toHaveBeenCalled();

    expect(await post({ authorization: `Bearer ${KEY}` })).toBe(202);
    expect(appendSpoolMock).toHaveBeenCalledTimes(1);
    expect(appendSpoolMock.mock.calls[0][0]).toBe(SESSION);
    expect(segments).toEqual([spoolSegment(DEST)]);
  });
});

describe('OtlpPlugin — an ingest daemon config (ingestIntake) spools into the segment its ingest sender walks', () => {
  const SESSION = '0b7c2e7a-1f4e-4c55-9a8e-2f6a5d7c9e22';
  const RECORD = { ingestUrl: 'https://ingest.example.com/cli-analytics', receiverAssignsOwner: true };
  let home = '';

  beforeEach(async () => {
    const { mkdtemp } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    home = await mkdtemp(join(tmpdir(), 'otlp-plugin-ingest-'));
    vi.stubEnv('CODEMIE_HOME', home);
    appendSpoolMock.mockReset();
    appendSpoolMock.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await (await import('@/utils/logger.js')).logger.close();
    const { rm } = await import('node:fs/promises');
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  async function post(config: Record<string, unknown>): Promise<number> {
    const interceptor = new OtlpPlugin(hookLifecycle).createInterceptor({ config } as never);
    const res = fakeResponse();
    await interceptor.handleRequest(
      hooksContext({ agentName: 'claude-code-otlp', hookEvents: [hookEvent(SESSION)] }),
      {} as IncomingMessage,
      res,
      {} as ProxyHTTPClient
    );
    return res.statusCode;
  }

  it('the hooks land in the ingest sender segment, and the session is recorded for the ingest collection', async () => {
    const { writeIngestDestination } = await import('@/cli/commands/shared/analytics-collection/stored-destination.js');
    const { ingestSender } = await import('../otlp-spool/sender.js');
    const { currentSpoolSegment } = await import('../otlp-spool/spool-paths.js');
    await writeIngestDestination(RECORD);
    const segments: Array<string | undefined> = [];
    appendSpoolMock.mockImplementation(async () => { segments.push(currentSpoolSegment()); });

    expect(await post({ ingestIntake: true })).toBe(202);

    const expected = (await ingestSender({ ...RECORD, savedAt: 1 })).segment;
    expect(expected).toBeDefined();
    expect(segments).toEqual([expected]);
    const { sessionCollection } = await import('../otlp-spool/session-destination.js');
    const { withSpoolSegment } = await import('../otlp-spool/spool-paths.js');
    expect(await withSpoolSegment(expected!, () => sessionCollection(SESSION))).toBe('ingest');
  });

  it('without ingestIntake the same record is not an intake: nothing is spooled under the ingest segment', async () => {
    const { writeIngestDestination } = await import('@/cli/commands/shared/analytics-collection/stored-destination.js');
    const { ingestSender } = await import('../otlp-spool/sender.js');
    const { currentSpoolSegment } = await import('../otlp-spool/spool-paths.js');
    await writeIngestDestination(RECORD);
    const segments: Array<string | undefined> = [];
    appendSpoolMock.mockImplementation(async () => { segments.push(currentSpoolSegment()); });

    await post({});

    expect(segments).not.toContain((await ingestSender({ ...RECORD, savedAt: 1 })).segment);
  });
});

describe('OtlpPlugin — POST /v1/analytics/hooks', () => {
  beforeEach(() => {
    appendSpoolMock.mockReset();
    appendSpoolMock.mockResolvedValue(undefined);
    getAnalyticsAgentMock.mockClear();
  });

  it('rejects with 401 when the gateway key was not validated', async () => {
    const res = await postHooks(
      { agentName: 'claude-code-otlp', hookEvents: [hookEvent('s1')] },
      { metadata: { gatewayKeyValidated: false } }
    );
    expect(res.statusCode).toBe(401);
    expect(appendSpoolMock).not.toHaveBeenCalled();
  });

  it.each([
    ['the shared key', 'Bearer codemie-proxy'],
    ['a named key', 'Bearer codemie-proxy.claude-desktop'],
  ])('accepts a batch whose request carried %s, checked by the gateway key first', async (_case, authorization) => {
    const gatewayKey = new GatewayKeyPlugin().createInterceptor({ config: { targetApiUrl: 'http://127.0.0.1:9', gatewayKey: 'codemie-proxy' } } as never);
    const ctx = hooksContext({ agentName: 'claude-code-otlp', hookEvents: [hookEvent('s1')] }, { headers: { authorization }, metadata: {} });
    const res = fakeResponse();

    expect(await gatewayKey.handleRequest!(ctx, {} as IncomingMessage, res, {} as ProxyHTTPClient)).toBe(false);
    await new OtlpPlugin().createInterceptor({} as never).handleRequest(ctx, {} as IncomingMessage, res, {} as ProxyHTTPClient);

    expect(res.statusCode).toBe(202);
  });

  it('inbound analytics-only headers (cloned settings, any case) never reach the spooled record', async () => {
    const res = await postHooks(
      { agentName: 'claude-code-otlp', hookEvents: [hookEvent('s1')] },
      { headers: { 'X-CodeMie-Work-Consent': 'explicit-folder', 'x-codemie-funding-route': 'forged-route', 'X-CODEMIE-PUBLICATION-CONTRACT': '9' } }
    );
    expect(res.statusCode).toBe(202);
    const spooled = appendSpoolMock.mock.calls.map((c) => c[2]).join('').toLowerCase();
    expect(spooled).not.toContain('explicit-folder');
    expect(spooled).not.toContain('forged-route');
    expect(spooled).not.toContain('x-codemie-');
  });

  it('passes the reduced flag to appendSpool only when a hook event is stamped analytics_reduction (CR-006)', async () => {
    await postHooks({ agentName: 'claude-code-otlp', hookEvents: [hookEvent('s1', { analytics_reduction: true })] });
    expect(appendSpoolMock.mock.calls[0][4]).toMatchObject({ reduced: true });

    appendSpoolMock.mockClear();
    await postHooks({ agentName: 'claude-code-otlp', hookEvents: [hookEvent('s2')] });
    expect(appendSpoolMock.mock.calls[0][4]).toMatchObject({ reduced: false });
  });

  it('rejects with 400 on an empty body', async () => {
    const res = await postHooks('');
    expect(res.statusCode).toBe(400);
  });

  it('rejects with 400 on invalid JSON', async () => {
    const res = await postHooks('not json');
    expect(res.statusCode).toBe(400);
  });

  it('rejects with 400 when hookEvents is missing or not an array', async () => {
    const res = await postHooks({ agentName: 'claude-code-otlp' });
    expect(res.statusCode).toBe(400);
    expect(appendSpoolMock).not.toHaveBeenCalled();
  });

  it('rejects with 400 for an unrecognized agentName', async () => {
    const res = await postHooks({ agentName: 'nope', hookEvents: [hookEvent('s1')] });
    expect(res.statusCode).toBe(400);
    expect(appendSpoolMock).not.toHaveBeenCalled();
  });

  it('rejects the whole batch with 400 when events carry more than one non-empty session_id', async () => {
    const res = await postHooks({
      agentName: 'claude-code-otlp',
      hookEvents: [hookEvent('s1'), hookEvent('s2')],
    });
    expect(res.statusCode).toBe(400);
    expect(appendSpoolMock).not.toHaveBeenCalled();
  });

  it('accepts with 202 and spools nothing when every event lacks a session_id', async () => {
    const res = await postHooks({
      agentName: 'claude-code-otlp',
      hookEvents: [{ type: 'agent.event' }, { type: 'agent.event' }],
    });
    expect(res.statusCode).toBe(202);
    expect(appendSpoolMock).not.toHaveBeenCalled();
  });

  it('discards events without a session_id but keeps the rest of a single-session batch', async () => {
    const res = await postHooks({
      agentName: 'claude-code-otlp',
      hookEvents: [{ type: 'agent.event' }, hookEvent('s1')],
    });
    expect(res.statusCode).toBe(202);
    expect(appendSpoolMock).toHaveBeenCalledTimes(1);
    const [sessionId, stream, data] = appendSpoolMock.mock.calls[0] as [string, string, string];
    expect(sessionId).toBe('s1');
    expect(stream).toBe('hooks');
    expect(data.trim().split('\n')).toHaveLength(1);
  });

  it('appends one spool line per event, in order, under the batch\'s session_id', async () => {
    const events = [hookEvent('s1', { n: 1 }), hookEvent('s1', { n: 2 }), hookEvent('s1', { n: 3 })];
    const res = await postHooks({ agentName: 'claude-code-otlp', hookEvents: events });

    expect(res.statusCode).toBe(202);
    expect(JSON.parse(res.body)).toEqual({ accepted: true });
    expect(appendSpoolMock).toHaveBeenCalledTimes(1);

    const [sessionId, stream, data] = appendSpoolMock.mock.calls[0] as [string, string, string];
    expect(sessionId).toBe('s1');
    expect(stream).toBe('hooks');

    const lines = data.trimEnd().split('\n');
    expect(lines).toHaveLength(3);
    const decoded = lines.map((line) => {
      const spoolRecord = JSON.parse(line) as { agentName: string; hookEvent: string };
      expect(spoolRecord.agentName).toBe('claude-code-otlp');
      return JSON.parse(spoolRecord.hookEvent) as Record<string, unknown>;
    });
    expect(decoded.map((e) => e['n'])).toEqual([1, 2, 3]);
  });

  it('CR001: an evidence_loss report with no events records a visible loss and spools nothing', async () => {
    const res = await postHooks({ agentName: 'claude-code-otlp', hookEvents: [], evidence_loss: { session_id: 's1', reason: 'no_credentials', events: 2 } });
    expect(res.statusCode).toBe(202);
    expect(recordStampLossMock).toHaveBeenCalledWith('s1', 'no_credentials', 2);
    expect(appendSpoolMock).not.toHaveBeenCalled();
    const bad = await postHooks({ agentName: 'claude-code-otlp', hookEvents: [], evidence_loss: { session_id: '../x', reason: 'r', events: 1 } });
    expect(bad.statusCode).toBe(400);
  });

  it('carries evidence_v in the spool envelope only when the batch is marked, never in the event body', async () => {
    await postHooks({ agentName: 'claude-code-otlp', evidence_v: 1, hookEvents: [hookEvent('s1')] });
    await postHooks({ agentName: 'claude-code-otlp', hookEvents: [hookEvent('s1')] });
    const parse = (i: number) =>
      JSON.parse((appendSpoolMock.mock.calls[i] as [string, string, string])[2].trim()) as Record<string, string>;
    expect(parse(0)['evidence_v']).toBe(1);
    expect(JSON.parse(parse(0)['hookEvent'])).not.toHaveProperty('evidence_v');
    expect(parse(1)).not.toHaveProperty('evidence_v');
  });

  it('passes the project names of the spooled events as the fourth argument', async () => {
    const res = await postHooks({
      agentName: 'claude-code-otlp',
      hookEvents: [
        hookEvent('s1', { codemie_project_name: 'A' }),
        hookEvent('s1', { raw: { codemie_project_name: 'B' } }),
        hookEvent('s1'),
        { type: 'agent.event', codemie_project_name: 'dropped (no session_id)' },
      ],
    });

    expect(res.statusCode).toBe(202);
    expect(appendSpoolMock.mock.calls[0][3]).toEqual(['A', 'B']);
  });

  it('passes an empty name list when no event carries a project name', async () => {
    await postHooks({ agentName: 'claude-code-otlp', hookEvents: [hookEvent('s1')] });
    expect(appendSpoolMock.mock.calls[0][3]).toEqual([]);
  });

  it('answers 500, not 202, when the spool write fails', async () => {
    appendSpoolMock.mockRejectedValueOnce(new Error('disk full'));
    const res = await postHooks({ agentName: 'claude-code-otlp', hookEvents: [hookEvent('s1')] });
    expect(res.statusCode).toBe(500);
  });
});

describe('OtlpPlugin — deferred Copilot usage scheduling', () => {
  beforeEach(() => {
    appendSpoolMock.mockReset();
    appendSpoolMock.mockResolvedValue(undefined);
    scheduleMock.mockClear();
  });

  it('hands an accepted batch to the Copilot usage enrichment after it is durable', async () => {
    const events = [hookEvent('s1', { type: 'agent.session.end' })];
    const res = await postHooks({ agentName: 'copilot-cli-otlp', hookEvents: events });
    expect(res.statusCode).toBe(202);
    expect(scheduleMock).toHaveBeenCalledWith('copilot-cli-otlp', events);
  });

  it('appends a Copilot end batch under the late-end skip guard of its session and events', async () => {
    const guard = async (): Promise<boolean> => false;
    lateSkipMock.mockReturnValueOnce(guard);
    const events = [hookEvent('s1', { type: 'agent.session.end' })];
    await postHooks({ agentName: 'copilot-cli-otlp', hookEvents: events });
    expect(lateSkipMock).toHaveBeenCalledWith('copilot-cli-otlp', 's1', events);
    expect(appendSpoolMock.mock.calls[0][4]?.skipIf).toBe(guard);
  });

  it('does not schedule anything when the batch could not be persisted', async () => {
    appendSpoolMock.mockRejectedValue(new Error('disk full'));
    const res = await postHooks({ agentName: 'copilot-cli-otlp', hookEvents: [hookEvent('s1', { type: 'agent.session.end' })] });
    expect(res.statusCode).toBe(500);
    expect(scheduleMock).not.toHaveBeenCalled();
  });

  it('keeps the Claude Code hooks flow unchanged: still 202 and spooled once', async () => {
    const res = await postHooks({ agentName: 'claude-code-otlp', hookEvents: [hookEvent('s1')] });
    expect(res.statusCode).toBe(202);
    expect(appendSpoolMock).toHaveBeenCalledTimes(1);
    expect(scheduleMock).toHaveBeenCalledWith('claude-code-otlp', expect.any(Array));
  });

  it('still answers 202 when scheduling throws after the batch is durable', async () => {
    scheduleMock.mockImplementationOnce(() => {
      throw new TypeError('boom');
    });
    const res = await postHooks({ agentName: 'copilot-cli-otlp', hookEvents: [hookEvent('s1', { type: 'agent.session.end' })] });
    expect(res.statusCode).toBe(202);
    expect(appendSpoolMock).toHaveBeenCalledTimes(1);
  });

  it('accepts a batch containing a null element alongside a valid event', async () => {
    const res = await postHooks({ agentName: 'copilot-cli-otlp', hookEvents: [null, hookEvent('s1', { type: 'agent.session.end' })] });
    expect(res.statusCode).toBe(202);
    expect(appendSpoolMock).toHaveBeenCalledTimes(1);
  });
});

describe('OtlpPlugin — session_id validation', () => {
  beforeEach(() => {
    appendSpoolMock.mockReset();
    appendSpoolMock.mockResolvedValue(undefined);
    scheduleMock.mockClear();
  });

  it.each(['../../x', '..', 'a/b', 'a\\b', 'a..b'])(
    'rejects the batch with 400 for session_id %j, spooling and scheduling nothing',
    async (sessionId) => {
      const res = await postHooks({
        agentName: 'copilot-cli-otlp',
        hookEvents: [hookEvent(sessionId, { type: 'agent.session.end' })],
      });
      expect(res.statusCode).toBe(400);
      expect(appendSpoolMock).not.toHaveBeenCalled();
      expect(scheduleMock).not.toHaveBeenCalled();
    }
  );

  it('accepts a UUID session_id', async () => {
    const res = await postHooks({
      agentName: 'copilot-cli-otlp',
      hookEvents: [hookEvent('c73ecba6-c21a-415d-b40f-cb0cdb416155')],
    });
    expect(res.statusCode).toBe(202);
  });
});

describe('OtlpPlugin — final delivery on stop', () => {
  const stopContext = {
    credentialRefresher: { get: () => toSSOAuth({ type: 'cookie', record: { cookies: {}, apiUrl: 'https://api' } }, 'https://api') },
    config: { targetApiUrl: 'https://api' },
  } as never;
  const interceptorWith = (pendingWork?: () => Promise<void>) =>
    new OtlpPlugin({ ...hookLifecycle, ...(pendingWork ? { pendingWork } : {}) }).createInterceptor(stopContext);

  beforeEach(() => {
    processSessionTickMock.mockReset();
    processSessionTickMock.mockResolvedValue(undefined);
    walkSpoolMock.mockClear();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('stop waits, bounded, for a pending Copilot usage enrichment before the final tick', async () => {
    vi.useFakeTimers();
    const order: string[] = [];
    let finishEnrichment!: () => void;
    const enrichment = new Promise<void>((resolve) => {
      finishEnrichment = resolve;
    }).then(() => {
      order.push('enriched');
    });
    processSessionTickMock.mockImplementation(async () => {
      order.push('tick');
    });

    const stopping = interceptorWith(() => enrichment).onProxyStop!();
    await vi.advanceTimersByTimeAsync(500);
    expect(processSessionTickMock).not.toHaveBeenCalled();
    finishEnrichment();
    await stopping;
    expect(order).toEqual(['enriched', 'tick']);
    expect(processSessionTickMock).toHaveBeenCalledWith('s1', expect.anything(), { final: true, sender: expect.anything() });

    // An enrichment that never settles: the final tick still runs, and the stop ends inside the 5 s budget.
    processSessionTickMock.mockClear();
    let stopped = false;
    void interceptorWith(() => new Promise<void>(() => {})).onProxyStop!().then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(processSessionTickMock).toHaveBeenCalledWith('s1', expect.anything(), { final: true, sender: expect.anything() });
    expect(stopped).toBe(true);
  });

  it('a stop interrupted mid-flush leaves the session sendable by the next proxy', async () => {
    vi.useFakeTimers();
    // First proxy: its send hangs past the budget (the process exits mid-flush).
    processSessionTickMock.mockImplementationOnce(() => new Promise<void>(() => {}));
    let firstStopped = false;
    void interceptorWith().onProxyStop!().then(() => {
      firstStopped = true;
    });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(firstStopped).toBe(true);

    // Second proxy: its send rejects. The stop still completes without throwing.
    processSessionTickMock.mockRejectedValueOnce(new Error('send failed'));
    await expect(interceptorWith().onProxyStop!()).resolves.toBeUndefined();

    // The next proxy on the machine still walks the session and sends it.
    await interceptorWith().onProxyStop!();
    expect(processSessionTickMock).toHaveBeenCalledTimes(3);
    expect(processSessionTickMock.mock.calls.every(([sessionId]) => sessionId === 's1')).toBe(true);
  });
});
