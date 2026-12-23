/**
 * The local daemon's analytics intake: hook batches and OTLP exports into the local spool with no project rule and no
 * stamp loss, the end of a session marked at its hook, the recovered end of a Copilot CLI session whose end hook never
 * came, and the sweep into the analytics folder on its own timer.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'http';
import type { ProxyContext } from '../../proxy-types.js';
import type { ProxyHTTPClient } from '../../proxy-http-client.js';
import type { PluginContext, ProxyInterceptor } from '../types.js';

/** A sweep begins by listing the local spool: each listing is counted, and the next one held while this is set. */
let spoolListings = 0;
let heldListing: Promise<void> | undefined;
/** How many of the next listings of the analytics folder fail with `EACCES`. */
let failingFolderListings = 0;
/** Registered again for each test, before the modules that read the spool are imported anew. */
function watchSpoolListings(): void {
  vi.doMock('node:fs/promises', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:fs/promises')>();
    const readdir = (async (...args: Parameters<typeof actual.readdir>) => {
      if (args[0] === join(home, 'analytics', 'sessions') && failingFolderListings > 0) {
        failingFolderListings -= 1;
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      }
      if (args[0] === localSpool()) {
        spoolListings += 1;
        const hold = heldListing;
        heldListing = undefined;
        if (hold) await hold;
      }
      return actual.readdir(...args);
    }) as typeof actual.readdir;
    return { ...actual, readdir };
  });
}

/** Holds the next listing of the local spool, so the sweep that makes it runs until the answer is released. */
function holdNextListing(): () => void {
  let release!: () => void;
  heldListing = new Promise((resolve) => {
    release = resolve;
  });
  return release;
}

/** Copilot's transcript of one finished run of `sessionId`, its file aged past the recovery's settle time. */
function writeCopilotTranscript(sessionId: string, at: (ms: number) => string): void {
  const line = (type: string, ms: number, data: Record<string, unknown>): string => JSON.stringify({ type, timestamp: at(ms), data });
  const dir = join(home, '.copilot', 'session-state', sessionId);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'events.jsonl');
  writeFileSync(file, [
    line('session.start', 0, { startTime: at(0), copilotVersion: '1.0.92' }),
    line('session.shutdown', 5_000, {
      modelMetrics: { 'gpt-6-luna': { requests: { count: 1 }, usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 } } },
    }),
  ].join('\n') + '\n');
  const aged = new Date(Date.now() - 60_000);
  utimesSync(file, aged, aged);
}

/** The usage passes the hook batches began, settled. */
async function usagePassesSettled(): Promise<void> {
  await (await import('../otlp-spool/copilot-usage-enrichment.js')).settlePendingEnrichments();
}

const MINUTE = 60_000;
let home: string;
const fetchMock = vi.fn();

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

function context(url: string, body: unknown, headers: Record<string, string> = {}): ProxyContext {
  return {
    requestId: 'req-1',
    sessionId: 'proxy-session',
    agentName: 'claude-code-otlp',
    method: 'POST',
    url,
    headers,
    requestBody: Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)),
    requestStartTime: Date.now(),
    metadata: { gatewayKeyValidated: true },
  } as ProxyContext;
}

/** The sync settings the lead's rule reads at each batch: `includeExternal`, or bytes that do not parse. */
function writeSettings(includeExternal: string, bytes?: string): void {
  writeFileSync(
    join(home, 'analytics-sync.json'),
    bytes ?? JSON.stringify({ webhookUrl: 'https://hooks.example.invalid/x', format: 'json', at: '03:00', includeExternal })
  );
}

/** The interceptor as the local daemon builds it: the lead's rule over the sync settings, in the proxy config. */
async function makeInterceptor() {
  const { LocalAnalyticsPlugin } = await import('../local-analytics.plugin.js');
  const { leadAdmits } = await import('@/cli/commands/analytics/sync/policy.js');
  const { logger } = await import('@/utils/logger.js');
  return new LocalAnalyticsPlugin().createInterceptor({
    config: { targetApiUrl: '', localAnalyticsAdmits: () => leadAdmits() },
    logger,
  } as PluginContext);
}

async function started() {
  const interceptor = await makeInterceptor();
  await interceptor.onProxyStart?.();
  const post = async (url: string, body: unknown, headers?: Record<string, string>) => {
    const res = fakeResponse();
    const handled = await interceptor.handleRequest!(context(url, body, headers), {} as IncomingMessage, res, {} as ProxyHTTPClient);
    return { handled, res };
  };
  return { interceptor, post };
}

/**
 * Waits for the sweep under way, as the interceptor holds it, then stops: the stop finds no sweep under way, so what
 * follows reads what that sweep wrote, whatever the stop's bound.
 */
async function stopped(interceptor: ProxyInterceptor): Promise<void> {
  await (interceptor as unknown as { sweeping?: Promise<void> }).sweeping;
  await interceptor.onProxyStop?.();
}

const SID = '11111111-2222-4333-8444-555555555555';
const localSpool = () => join(home, 'analytics', 'spool');
/** The local spool's files of `sessionId`; none when the spool was never made. */
const spooledFiles = (sessionId: string): string[] =>
  existsSync(localSpool()) ? readdirSync(localSpool()).filter((name) => name.startsWith(sessionId)) : [];
const status = (sessionId = SID) => JSON.parse(readFileSync(join(localSpool(), `${sessionId}.status`), 'utf-8')) as Record<string, unknown>;

beforeEach(async () => {
  vi.resetModules();
  watchSpoolListings();
  spoolListings = 0;
  heldListing = undefined;
  failingFolderListings = 0;
  home = mkdtempSync(join(tmpdir(), 'local-analytics-'));
  vi.stubEnv('CODEMIE_HOME', home);
  writeSettings('always');
  // The recovery reads Copilot's own folder under the user's home: the temp directory stands for it.
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('COPILOT_HOME', undefined);
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
  (await import('../otlp-spool/copilot-usage-enrichment.js')).resetScheduledForTests();
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await (await import('@/utils/logger.js')).logger.close();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe('LocalAnalyticsPlugin', () => {
  it('a batch of two project names leaves no project mark, conflict or seal, and warns of nothing', async () => {
    const { logger } = await import('@/utils/logger.js');
    const warn = vi.spyOn(logger, 'warn');
    const { interceptor, post } = await started();

    const { res } = await post('/v1/analytics/hooks', {
      agentName: 'claude-code-otlp',
      hookEvents: [
        { type: 'agent.prompt.submit', session_id: SID, codemie_project_name: 'alpha' },
        { type: 'agent.tool.start', session_id: SID, codemie_project_name: 'beta' },
      ],
    });
    await stopped(interceptor);

    expect(res.statusCode).toBe(202);
    const written = status();
    expect(written).not.toHaveProperty('project');
    expect(written).not.toHaveProperty('projectConflict');
    expect(written).not.toHaveProperty('projectSeal');
    expect(warn).not.toHaveBeenCalled();
  });

  it('a session its hook stamped reduced lands in the folder with its native logs reduced, and binds no project (EPMCDME-19108)', async () => {
    const first = await started();
    await first.post('/v1/analytics/hooks', {
      agentName: 'claude-code-otlp',
      hookEvents: [{ type: 'agent.session.start', session_id: SID, analytics_reduction: true }],
    });
    await first.post('/v1/analytics/otlp/v1/logs', { resourceLogs: [{
      resource: { attributes: [{ key: 'session.id', value: { stringValue: SID } }] },
      scopeLogs: [{ logRecords: [{ attributes: [
        { key: 'event.name', value: { stringValue: 'tool_result' } },
        { key: 'tool_name', value: { stringValue: 'Bash' } },
        { key: 'tool_parameters', value: { stringValue: '{"full_command":"cat /nope/SECRET-CMD","description":"SECRET-DESC"}' } },
      ] }] }],
    }] }, { 'content-type': 'application/json' });
    await stopped(first.interceptor);
    expect(status()).toMatchObject({ reduction: true });
    expect(status()).not.toHaveProperty('project');

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 120 * MINUTE);
    // The sweep this start begins: the move.
    await stopped((await started()).interceptor);

    const folder = join(home, 'analytics', 'sessions');
    const logs = readFileSync(join(folder, `${SID}.otel_logs.jsonl`), 'utf-8');
    expect(logs).toContain('"Bash"');
    expect(logs).not.toContain('SECRET-CMD');
    expect(logs).not.toContain('SECRET-DESC');
    expect(spooledFiles(SID)).toEqual([]);
  });

  it('a batch with agent.session.end marks the session ended; one without does not', async () => {
    const other = '11111111-2222-4333-8444-666666666666';
    const { interceptor, post } = await started();

    await post('/v1/analytics/hooks', { agentName: 'claude-code-otlp', hookEvents: [{ type: 'agent.session.end', session_id: SID }] });
    await post('/v1/analytics/hooks', { agentName: 'claude-code-otlp', hookEvents: [{ type: 'agent.session.stop', session_id: other }] });
    await stopped(interceptor);

    expect(status(SID).endedAt).toEqual(expect.any(Number));
    expect(status(other)).not.toHaveProperty('endedAt');
  });

  it('a Copilot CLI session end: the usage its transcript holds is appended to the session\'s hooks file', async () => {
    writeCopilotTranscript(SID, (ms) => new Date(Date.parse('2026-10-20T06:25:00.000Z') + ms).toISOString());
    const { interceptor, post } = await started();

    await post('/v1/analytics/hooks', { agentName: 'copilot-cli-otlp', hookEvents: [{ type: 'agent.session.end', session_id: SID }] });
    await stopped(interceptor);
    await usagePassesSettled();

    const types = readFileSync(join(localSpool(), `${SID}.hooks.ndjson`), 'utf-8').trimEnd().split('\n')
      .map((l) => (JSON.parse(JSON.parse(l).hookEvent) as Record<string, unknown>)['type']);
    expect(types).toContain('agent.session.summary');
  });

  it('every file lands under the local spool, none under the proxy spool', async () => {
    const { interceptor, post } = await started();

    await post('/v1/analytics/hooks', { agentName: 'claude-code-otlp', hookEvents: [{ type: 't', session_id: SID }] });
    await post('/v1/analytics/otlp/v1/logs', { resourceLogs: [{ resource: { attributes: [{ key: 'session.id', value: { stringValue: SID } }] } }] }, { 'content-type': 'application/json' });
    await stopped(interceptor);

    expect(readdirSync(localSpool()).sort()).toEqual([`${SID}.hooks.ndjson`, `${SID}.otel_logs.ndjson`, `${SID}.status`, 'epoch.json']);
    expect(existsSync(join(home, 'proxy', 'otlp-spool'))).toBe(false);
  });

  it.each([
    ['never', () => writeSettings('never')],
    ...(process.platform === 'win32' ? [] : [['windows off Windows', () => writeSettings('windows')] as const]),
    ['sync settings that do not parse', () => writeSettings('always', '{not json')],
    ['no sync settings', () => rmSync(join(home, 'analytics-sync.json'))],
  ] as const)('the lead\'s rule refuses (%s): a hooks batch 202 and an OTLP export 200, nothing in the spool', async (_case, arrange) => {
    arrange();
    const { interceptor, post } = await started();

    const hooks = await post('/v1/analytics/hooks', { agentName: 'claude-code-otlp', hookEvents: [{ type: 'agent.session.end', session_id: SID }] });
    const otlp = await post('/v1/analytics/otlp/v1/logs', { resourceLogs: [{ resource: { attributes: [{ key: 'session.id', value: { stringValue: SID } }] } }] }, { 'content-type': 'application/json' });
    await stopped(interceptor);

    expect(hooks.res.statusCode).toBe(202);
    expect(otlp.res.statusCode).toBe(200);
    expect(spooledFiles(SID)).toEqual([]);
  });

  it('a Copilot CLI sessionEnd under never: nothing in the spool, no usage event appended, not marked ended', async () => {
    writeSettings('never');
    writeCopilotTranscript(SID, (ms) => new Date(Date.parse('2026-10-20T06:25:00.000Z') + ms).toISOString());
    const { interceptor, post } = await started();

    await post('/v1/analytics/hooks', { agentName: 'copilot-cli-otlp', hookEvents: [{ type: 'agent.session.end', session_id: SID }] });
    await stopped(interceptor);
    await usagePassesSettled();

    expect(spooledFiles(SID)).toEqual([]);
  });

  it('a batch the rule admits again after a refusal is written', async () => {
    writeSettings('never');
    const { interceptor, post } = await started();
    await post('/v1/analytics/hooks', { agentName: 'claude-code-otlp', hookEvents: [{ type: 't', session_id: SID }] });
    writeSettings('always');
    await post('/v1/analytics/hooks', { agentName: 'claude-code-otlp', hookEvents: [{ type: 't', session_id: SID }] });
    await stopped(interceptor);

    expect(readFileSync(join(localSpool(), `${SID}.hooks.ndjson`), 'utf-8').trimEnd().split('\n')).toHaveLength(1);
    expect(existsSync(join(home, 'proxy', 'otlp-spool'))).toBe(false);
  });

  it('edge: a batch with an evidence_loss alone is answered and writes no file', async () => {
    const { interceptor, post } = await started();

    const { res } = await post('/v1/analytics/hooks', {
      agentName: 'claude-code-otlp',
      hookEvents: [],
      evidence_loss: { session_id: SID, reason: 'no_login', events: 2 },
    });
    await stopped(interceptor);

    expect(res.statusCode).toBe(202);
    expect(existsSync(localSpool())).toBe(false);
  });

  it('runs no tick over three send intervals, and its sweep timer moves a session past its grace', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    const { interceptor, post } = await started();
    await post('/v1/analytics/hooks', { agentName: 'claude-code-otlp', hookEvents: [{ type: 'agent.session.end', session_id: SID }] });

    await vi.advanceTimersByTimeAsync(3 * 2 * MINUTE);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(status()).toMatchObject({ cursors: { hooks: 0 } });

    await vi.advanceTimersByTimeAsync(2 * 15 * MINUTE);
    // The limit guards a hung move; the move itself is real file work.
    await vi.waitFor(() => expect(existsSync(join(home, 'analytics', 'sessions', `${SID}.hooks.jsonl`))).toBe(true), { timeout: 10_000 });
    await stopped(interceptor);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a start sweeps at once, with no timer advanced, and its interval sweeps go on', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    const other = '11111111-2222-4333-8444-666666666666';
    const folderFile = (sessionId: string) => join(home, 'analytics', 'sessions', `${sessionId}.hooks.jsonl`);
    const first = await started();
    await first.post('/v1/analytics/hooks', { agentName: 'claude-code-otlp', hookEvents: [{ type: 'agent.session.end', session_id: SID }] });
    await stopped(first.interceptor);
    vi.setSystemTime(Date.now() + 30 * MINUTE);

    const second = await started();
    // The limit guards a hung move; the move itself is real file work.
    await vi.waitFor(() => expect(existsSync(folderFile(SID))).toBe(true), { timeout: 10_000 });

    await second.post('/v1/analytics/hooks', { agentName: 'claude-code-otlp', hookEvents: [{ type: 'agent.session.end', session_id: other }] });
    expect(existsSync(folderFile(other))).toBe(false);
    await vi.advanceTimersByTimeAsync(2 * 15 * MINUTE);
    await vi.waitFor(() => expect(existsSync(folderFile(other))).toBe(true), { timeout: 10_000 });
    await stopped(second.interceptor);
  });

  it('a sweep that fails is warned of, and the next sweep moves the session', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    const folderFile = join(home, 'analytics', 'sessions', `${SID}.hooks.jsonl`);
    const first = await started();
    await first.post('/v1/analytics/hooks', { agentName: 'claude-code-otlp', hookEvents: [{ type: 'agent.session.end', session_id: SID }] });
    await stopped(first.interceptor);
    vi.setSystemTime(Date.now() + 30 * MINUTE);
    const { logger } = await import('@/utils/logger.js');
    const warn = vi.spyOn(logger, 'warn');
    const debug = vi.spyOn(logger, 'debug');
    failingFolderListings = 1;

    const second = await started();
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith('[local-analytics] sweep error', { err: 'permission denied' }));
    expect(debug).not.toHaveBeenCalledWith('[local-analytics] sweep error', expect.anything());
    expect(existsSync(folderFile)).toBe(false);

    await vi.advanceTimersByTimeAsync(2 * 15 * MINUTE);
    // The limit guards a hung move; the move itself is real file work.
    await vi.waitFor(() => expect(existsSync(folderFile)).toBe(true), { timeout: 10_000 });
    await stopped(second.interceptor);
  });

  it('a stop right after a start waits for the sweep the start began, and the session is moved', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    const first = await started();
    await first.post('/v1/analytics/hooks', { agentName: 'claude-code-otlp', hookEvents: [{ type: 'agent.session.end', session_id: SID }] });
    await stopped(first.interceptor);
    vi.setSystemTime(Date.now() + 30 * MINUTE);

    const second = await started();
    await second.interceptor.onProxyStop!();

    const folder = join(home, 'analytics', 'sessions');
    expect(existsSync(join(folder, `${SID}.hooks.jsonl`))).toBe(true);
    expect(existsSync(join(folder, `${SID}.moving`))).toBe(false);
    expect(readdirSync(localSpool()).filter((name) => name.startsWith(SID))).toEqual([]);
  });

  it('a stop over a sweep that does not end returns once 3 000 ms have passed, and leaves no timer behind', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    const release = holdNextListing();
    const { interceptor } = await started();
    let returned = false;

    const stop = interceptor.onProxyStop!().then(() => {
      returned = true;
    });
    await vi.advanceTimersByTimeAsync(2_999);
    expect(returned).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await stop;
    expect(returned).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    release();
    await interceptor.onProxyStop?.();
  });

  it('a tick that comes while a sweep runs starts no second sweep', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const release = holdNextListing();
    const { interceptor } = await started();
    expect(spoolListings).toBe(1);

    await vi.advanceTimersByTimeAsync(2 * 15 * MINUTE);
    expect(spoolListings).toBe(1);

    release();
    await stopped(interceptor);
  });

  describe('a JSON export goes to the file of the session each record names', () => {
    const B = '11111111-2222-4333-8444-777777777777';
    const JSON_TYPE = { 'content-type': 'application/json' };
    const sid = (key: string, id: string) => ({ key, value: { stringValue: id } });
    const lines = (sessionId: string, signal: string) =>
      readFileSync(join(localSpool(), `${sessionId}.otel_${signal}.ndjson.held`), 'utf-8').trimEnd().split('\n').map((l) => JSON.parse(l) as unknown);
    const resource = { attributes: [{ key: 'service.name', value: { stringValue: 'claude-code' } }] };
    const scope = { name: 'com.anthropic.claude_code' };

    it('a metrics export of two sessions: each file holds its own points alone, the resource and scope kept', async () => {
      const { interceptor, post } = await started();
      const point = (id: string, n: string) => ({ asInt: n, attributes: [sid('session.id', id)] });
      await post('/v1/analytics/otlp/v1/metrics', {
        resourceMetrics: [{ resource, scopeMetrics: [{ scope, metrics: [
          { name: 'claude_code.token.usage', sum: { aggregationTemporality: 1, dataPoints: [point(SID, '1'), point(B, '2'), point(SID, '3')] } },
          { name: 'claude_code.session.count', sum: { dataPoints: [point(B, '4')] } },
        ] }] }],
      }, JSON_TYPE);
      await stopped(interceptor);

      expect(lines(SID, 'metrics')).toEqual([{ resourceMetrics: [{ resource, scopeMetrics: [{ scope, metrics: [
        { name: 'claude_code.token.usage', sum: { aggregationTemporality: 1, dataPoints: [point(SID, '1'), point(SID, '3')] } },
      ] }] }] }]);
      expect(lines(B, 'metrics')).toEqual([{ resourceMetrics: [{ resource, scopeMetrics: [{ scope, metrics: [
        { name: 'claude_code.token.usage', sum: { aggregationTemporality: 1, dataPoints: [point(B, '2')] } },
        { name: 'claude_code.session.count', sum: { dataPoints: [point(B, '4')] } },
      ] }] }] }]);
    });

    it('a logs export: a record by session.id and one by session_id each go to their own session', async () => {
      const { interceptor, post } = await started();
      const a = { body: { stringValue: 'a' }, attributes: [sid('session.id', SID)] };
      const b = { body: { stringValue: 'b' }, attributes: [sid('session_id', B)] };
      await post('/v1/analytics/otlp/v1/logs', { resourceLogs: [{ resource, scopeLogs: [{ scope, logRecords: [a, b] }] }] }, JSON_TYPE);
      await stopped(interceptor);

      expect(lines(SID, 'logs')).toEqual([{ resourceLogs: [{ resource, scopeLogs: [{ scope, logRecords: [a] }] }] }]);
      expect(lines(B, 'logs')).toEqual([{ resourceLogs: [{ resource, scopeLogs: [{ scope, logRecords: [b] }] }] }]);
    });

    it('a traces export of two sessions is divided by each span\'s session.id', async () => {
      const { interceptor, post } = await started();
      const a = { name: 'claude_code.interaction', attributes: [sid('session.id', SID)] };
      const b = { name: 'claude_code.llm_request', attributes: [sid('session.id', B)] };
      await post('/v1/analytics/otlp/v1/traces', { resourceSpans: [{ resource, scopeSpans: [{ scope, spans: [b, a] }] }] }, JSON_TYPE);
      await stopped(interceptor);

      expect(lines(SID, 'traces')).toEqual([{ resourceSpans: [{ resource, scopeSpans: [{ scope, spans: [a] }] }] }]);
      expect(lines(B, 'traces')).toEqual([{ resourceSpans: [{ resource, scopeSpans: [{ scope, spans: [b] }] }] }]);
    });

    it('an export of one session is written as the one line it is, to that session\'s file', async () => {
      const { interceptor, post } = await started();
      const body = { resourceLogs: [{ resource, scopeLogs: [{ scope, logRecords: [{ attributes: [sid('session.id', SID)] }, { attributes: [sid('session.id', SID)] }] }] }] };
      await post('/v1/analytics/otlp/v1/logs', body, JSON_TYPE);
      await stopped(interceptor);

      expect(readFileSync(join(localSpool(), `${SID}.otel_logs.ndjson.held`), 'utf-8')).toBe(JSON.stringify(body) + '\n');
      expect(readdirSync(localSpool()).filter((f) => f.endsWith('.held'))).toEqual([`${SID}.otel_logs.ndjson.held`]);
      expect(readdirSync(localSpool()).filter((f) => f.endsWith('.ndjson'))).toEqual([]);
    });

    it('edge: a record whose id is no UUID v4 and one with no id stay with the session the export goes to', async () => {
      const { interceptor, post } = await started();
      const a = { attributes: [sid('session.id', SID)] };
      const b = { attributes: [sid('session.id', B)] };
      const notUuid = { attributes: [sid('session.id', '../not-a-session')] };
      const none = { attributes: [{ key: 'event.name', value: { stringValue: 'api_request' } }] };
      await post('/v1/analytics/otlp/v1/logs', { resourceLogs: [{ resource, scopeLogs: [{ scope, logRecords: [a, notUuid, b, none] }] }] }, JSON_TYPE);
      await stopped(interceptor);

      expect(lines(SID, 'logs')).toEqual([{ resourceLogs: [{ resource, scopeLogs: [{ scope, logRecords: [a, notUuid, none] }] }] }]);
      expect(lines(B, 'logs')).toEqual([{ resourceLogs: [{ resource, scopeLogs: [{ scope, logRecords: [b] }] }] }]);
    });

    it('a request whose first UUID is a third session keeps the record that names no session in that session\'s file', async () => {
      const { interceptor, post } = await started();
      const C = '11111111-2222-4333-8444-888888888888';
      const own = { attributes: [{ key: 'host.id', value: { stringValue: C } }] };
      const a = { attributes: [sid('session.id', SID)] };
      const b = { attributes: [sid('session.id', B)] };
      const none = { attributes: [{ key: 'event.name', value: { stringValue: 'api_request' } }] };
      await post('/v1/analytics/otlp/v1/logs', { resourceLogs: [{ resource: own, scopeLogs: [{ scope, logRecords: [a, b, none] }] }] }, JSON_TYPE);
      await stopped(interceptor);

      expect(readdirSync(localSpool()).filter((f) => f.endsWith('.held')).sort()).toEqual(
        [`${SID}.otel_logs.ndjson.held`, `${B}.otel_logs.ndjson.held`, `${C}.otel_logs.ndjson.held`].sort()
      );
      expect(readdirSync(localSpool()).filter((f) => f.endsWith('.ndjson'))).toEqual([]);
      expect(lines(SID, 'logs')).toEqual([{ resourceLogs: [{ resource: own, scopeLogs: [{ scope, logRecords: [a] }] }] }]);
      expect(lines(B, 'logs')).toEqual([{ resourceLogs: [{ resource: own, scopeLogs: [{ scope, logRecords: [b] }] }] }]);
      expect(lines(C, 'logs')).toEqual([{ resourceLogs: [{ resource: own, scopeLogs: [{ scope, logRecords: [none] }] }] }]);
    });

    it('a request whose first UUID is a third session and whose only unnamed parts are a scope with no records and a metric of no known kind keeps them in that session\'s file', async () => {
      const { interceptor, post } = await started();
      const C = '11111111-2222-4333-8444-888888888888';
      const own = { attributes: [{ key: 'host.id', value: { stringValue: C } }] };
      const point = (id: string) => ({ asInt: '1', attributes: [sid('session.id', id)] });
      const a = { name: 'claude_code.token.usage', sum: { dataPoints: [point(SID)] } };
      const b = { name: 'claude_code.token.usage', sum: { dataPoints: [point(B)] } };
      const unknownKind = { name: 'claude_code.other', other: { dataPoints: [] } };
      const emptyScope = { scope: { name: 'empty' }, metrics: [] };
      await post('/v1/analytics/otlp/v1/metrics', { resourceMetrics: [{ resource: own, scopeMetrics: [{ scope, metrics: [a, b, unknownKind] }, emptyScope] }] }, JSON_TYPE);
      await stopped(interceptor);

      expect(readdirSync(localSpool()).filter((f) => f.endsWith('.held')).sort()).toEqual(
        [`${SID}.otel_metrics.ndjson.held`, `${B}.otel_metrics.ndjson.held`, `${C}.otel_metrics.ndjson.held`].sort()
      );
      expect(readdirSync(localSpool()).filter((f) => f.endsWith('.ndjson'))).toEqual([]);
      expect(lines(SID, 'metrics')).toEqual([{ resourceMetrics: [{ resource: own, scopeMetrics: [{ scope, metrics: [a] }] }] }]);
      expect(lines(B, 'metrics')).toEqual([{ resourceMetrics: [{ resource: own, scopeMetrics: [{ scope, metrics: [b] }] }] }]);
      expect(lines(C, 'metrics')).toEqual([{ resourceMetrics: [{ resource: own, scopeMetrics: [{ scope, metrics: [unknownKind] }, emptyScope] }] }]);
    });

    it('a request whose records all name one session goes to that session, not to the first UUID of its text', async () => {
      const { interceptor, post } = await started();
      const own = { attributes: [{ key: 'host.id', value: { stringValue: SID } }] };
      const body = { resourceLogs: [{ resource: own, scopeLogs: [{ scope, logRecords: [{ attributes: [sid('session.id', B)] }] }] }] };
      await post('/v1/analytics/otlp/v1/logs', body, JSON_TYPE);
      await stopped(interceptor);

      expect(readdirSync(localSpool()).filter((f) => f.endsWith('.held'))).toEqual([`${B}.otel_logs.ndjson.held`]);
      expect(readFileSync(join(localSpool(), `${B}.otel_logs.ndjson.held`), 'utf-8')).toBe(JSON.stringify(body) + '\n');
    });
  });

  describe('a Copilot CLI session whose end hook never came', () => {
    let session: string;
    const T0 = Date.parse('2026-10-20T06:25:00.000Z');
    const at = (ms: number): string => new Date(T0 + ms).toISOString();
    const identity = { developer_name: 'dev@example.com', platform: 'copilot-cli', entrypoint: 'native' };
    const hook = (type: string, ms: number) => ({ type, session_id: session, timestamp: at(ms), event_id: `${type}:${ms}`, ...identity });
    const hooksFile = () => join(localSpool(), `${session}.hooks.ndjson`);
    const spooled = (): Record<string, unknown>[] =>
      readFileSync(hooksFile(), 'utf-8').split('\n').filter(Boolean).map((l) => JSON.parse(JSON.parse(l).hookEvent) as Record<string, unknown>);
    const ends = () => spooled().filter((event) => event['type'] === 'agent.session.end');

    const writeTranscript = (): void => writeCopilotTranscript(session, at);

    /** A start of the proxy, its sweep and the usage pass its recovery begins, waited for. */
    async function sweep() {
      const run = await started();
      await stopped(run.interceptor);
      await usagePassesSettled();
      expect(spooled().some((event) => event['type'] === 'agent.session.summary')).toBe(true);
      return run;
    }

    beforeEach(() => {
      session = randomUUID();
    });

    it('a sweep writes the end its transcript holds; a later end hook is answered 202 and not written again', async () => {
      const first = await started();
      await stopped(first.interceptor);
      await first.post('/v1/analytics/hooks', { agentName: 'copilot-cli-otlp', hookEvents: [hook('agent.session.start', 0)] });
      await stopped(first.interceptor);
      writeTranscript();

      const second = await sweep();
      expect(ends()).toHaveLength(1);

      const { res } = await second.post('/v1/analytics/hooks', { agentName: 'copilot-cli-otlp', hookEvents: [hook('agent.session.end', 4_900)] });
      await stopped(second.interceptor);
      expect(res.statusCode).toBe(202);
      expect(ends()).toHaveLength(1);
    });

    it('edge: a second sweep over the same session still holds one end', async () => {
      const first = await started();
      await stopped(first.interceptor);
      await first.post('/v1/analytics/hooks', { agentName: 'copilot-cli-otlp', hookEvents: [hook('agent.session.start', 0)] });
      await stopped(first.interceptor);
      writeTranscript();
      await stopped((await sweep()).interceptor);

      const third = await sweep();
      await stopped(third.interceptor);
      expect(ends()).toHaveLength(1);
    });

    describe('after the session moved into the analytics folder', () => {
      const folderHooks = () => join(home, 'analytics', 'sessions', `${session}.hooks.jsonl`);
      const folderEnds = (): number =>
        readFileSync(folderHooks(), 'utf-8').split('\n').filter(Boolean)
          .filter((l) => (JSON.parse(l) as { resourceLogs: { scopeLogs: { logRecords: { eventName: string }[] }[] }[] })
            .resourceLogs[0].scopeLogs[0].logRecords[0].eventName === 'agent.session.end').length;
      const spoolFiles = (): string[] => (existsSync(localSpool()) ? readdirSync(localSpool()).filter((name) => name.startsWith(session)) : []);
      /**
       * Posts each batch to one interceptor of the same daemon, its spool root already the local one; not started, so
       * no sweep moves what the batches write. The last response.
       */
      const post = async (...batches: Record<string, unknown>[][]) => {
        const interceptor = await makeInterceptor();
        let last = fakeResponse();
        for (const events of batches) {
          last = fakeResponse();
          await interceptor.handleRequest!(
            context('/v1/analytics/hooks', { agentName: 'copilot-cli-otlp', hookEvents: events }), {} as IncomingMessage, last, {} as ProxyHTTPClient
          );
        }
        return last;
      };

      /** A start hook, the sweep's recovered end and summary, then a start past the grace that moves the session. */
      async function moved(): Promise<void> {
        const first = await started();
        await stopped(first.interceptor);
        await first.post('/v1/analytics/hooks', { agentName: 'copilot-cli-otlp', hookEvents: [hook('agent.session.start', 0)] });
        await stopped(first.interceptor);
        writeTranscript();
        await stopped((await sweep()).interceptor);
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(Date.now() + 120 * MINUTE);
        // The sweep this start begins: the move.
        await stopped((await started()).interceptor);
        expect(spoolFiles()).toEqual([]);
        expect(folderEnds()).toBe(1);
      }

      it('the real end posted → 202, the folder holds one end, no spool or status file, no usage appended', async () => {
        await moved();

        const res = await post([hook('agent.session.end', 4_900)]);
        await usagePassesSettled();

        expect(res.statusCode).toBe(202);
        expect(folderEnds()).toBe(1);
        expect(spoolFiles()).toEqual([]);
      });

      it('a resumed run\'s own end is written and the session marked ended', async () => {
        await moved();

        await post([{ ...hook('agent.session.start', 60_000), source: 'resume' }], [hook('agent.session.end', 70_000)]);
        // The transcript holds no shutdown after this end: the usage pass ends at its 10 s bound, on the frozen clock.
        vi.setSystemTime(Date.now() + 10_000);
        await usagePassesSettled();

        expect(ends().map((event) => event['timestamp'])).toEqual([at(70_000)]);
        expect(status(session).endedAt).toEqual(expect.any(Number));
      });

      it('a usage pass that runs again for the moved end finds the final summary in the folder and writes nothing', async () => {
        await moved();
        const { enrichSessionUsage } = await import('../otlp-spool/copilot-usage-enrichment.js');
        const { readFolderHookRecords } = await import('../otlp-spool/analytics-folder.js');

        const outcome = await enrichSessionUsage(hook('agent.session.end', 5_000), undefined, undefined, () => readFolderHookRecords(session));

        expect(outcome).toBe('duplicate');
        expect(spoolFiles()).toEqual([]);
      });

      it('a late end of the old run while the resumed run\'s start is in the spool → not written, not marked ended', async () => {
        await moved();

        const res = await post([{ ...hook('agent.session.start', 60_000), source: 'resume' }], [hook('agent.session.end', 4_900)]);

        expect(res.statusCode).toBe(202);
        expect(ends()).toEqual([]);
        expect(status(session)).not.toHaveProperty('endedAt');
      });

      it('a folder hooks file that is not JSON → the late end is written, 202', async () => {
        await moved();
        writeFileSync(folderHooks(), 'not json\n');

        const res = await post([hook('agent.session.end', 4_900)]);
        await usagePassesSettled();

        expect(res.statusCode).toBe(202);
        expect(ends().map((event) => event['timestamp'])).toEqual([at(4_900)]);
      });

      it('edge: a record of the old run in the spool, then the late end → not written', async () => {
        await moved();

        await post([hook('agent.tool.start', 4_000)], [hook('agent.session.end', 4_900)]);

        expect(ends()).toEqual([]);
        expect(status(session)).not.toHaveProperty('endedAt');
      });

      it('a record of the old run puts the spool back, then a restarted proxy sweeps → no second end or final summary', async () => {
        await moved();
        await post([hook('agent.tool.start', 4_000)]);
        // The restart comes on the real clock, inside the recreated spool's grace: its sweep recovers and moves nothing.
        vi.useRealTimers();
        const enrichment = await import('../otlp-spool/copilot-usage-enrichment.js');
        enrichment.resetScheduledForTests();

        await stopped((await started()).interceptor);
        await usagePassesSettled();

        const finalSummaries = (records: Record<string, unknown>[]) =>
          records.filter((r) => r['type'] === 'agent.session.summary' && r['is_final'] === true);
        expect(ends()).toEqual([]);
        expect(finalSummaries(spooled())).toEqual([]);
        expect(folderEnds()).toBe(1);
        const { readFolderHookRecords } = await import('../otlp-spool/analytics-folder.js');
        expect(finalSummaries(await readFolderHookRecords(session))).toHaveLength(1);
      });

      /** A restart of the proxy on the real clock, inside the recreated spool's grace, and the usage passes it began. */
      async function restartedSweep(): Promise<void> {
        vi.useRealTimers();
        (await import('../otlp-spool/copilot-usage-enrichment.js')).resetScheduledForTests();
        await stopped((await started()).interceptor);
        await usagePassesSettled();
      }

      it('a session moved with no end, its hook start 5 ms after the transcript\'s, then a record puts the spool back → one recovered end', async () => {
        const first = await started();
        await stopped(first.interceptor);
        await first.post('/v1/analytics/hooks', { agentName: 'copilot-cli-otlp', hookEvents: [hook('agent.session.start', 5)] });
        await stopped(first.interceptor);
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(Date.now() + 120 * MINUTE);
        await stopped((await started()).interceptor);
        expect(spoolFiles()).toEqual([]);
        expect(folderEnds()).toBe(0);
        // Aged on the real clock, so the restart reads it as settled.
        vi.useRealTimers();
        writeTranscript();

        await post([hook('agent.tool.start', 4_000)]);
        await restartedSweep();

        expect(ends().map((event) => event['timestamp'])).toEqual([at(5_000)]);
      });

      it('the folder holding the end and no final summary, then a record puts the spool back → no second end', async () => {
        const first = await started();
        await stopped(first.interceptor);
        await first.post('/v1/analytics/hooks', { agentName: 'copilot-cli-otlp', hookEvents: [hook('agent.session.start', 5)] });
        await stopped(first.interceptor);
        writeTranscript();
        await stopped((await sweep()).interceptor);
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(Date.now() + 120 * MINUTE);
        await stopped((await started()).interceptor);
        const kept = readFileSync(folderHooks(), 'utf-8').split('\n').filter(Boolean)
          .filter((l) => (JSON.parse(l) as { resourceLogs: { scopeLogs: { logRecords: { eventName: string }[] }[] }[] })
            .resourceLogs[0].scopeLogs[0].logRecords[0].eventName !== 'agent.session.summary');
        writeFileSync(folderHooks(), kept.join('\n') + '\n');
        expect(folderEnds()).toBe(1);

        await post([hook('agent.tool.start', 4_000)]);
        await restartedSweep();

        expect(ends()).toEqual([]);
      });

      it('a transcript whose shutdown nothing follows, the folder a hook start later than it → the recovered end enriched, the state files kept', async () => {
        const first = await started();
        await stopped(first.interceptor);
        await first.post('/v1/analytics/hooks', { agentName: 'copilot-cli-otlp', hookEvents: [{ ...hook('agent.session.start', 60_000), source: 'resume' }] });
        await stopped(first.interceptor);
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(Date.now() + 120 * MINUTE);
        await stopped((await started()).interceptor);
        expect(spoolFiles()).toEqual([]);
        vi.useRealTimers();
        writeTranscript();
        const stateDir = join(home, 'otlp', 'copilot-cli');
        mkdirSync(stateDir, { recursive: true });
        writeFileSync(join(stateDir, `${session}.session.json`), '{}');

        await post([hook('agent.session.start', 0)]);
        await restartedSweep();

        expect(ends().map((event) => event['timestamp'])).toEqual([at(5_000)]);
        expect(spooled().some((r) => r['type'] === 'agent.session.summary' && r['is_final'] === true)).toBe(true);
        expect(existsSync(join(stateDir, `${session}.session.json`))).toBe(true);
      });

      describe('a repeated end hook of a run', () => {
        const transcriptFile = () => join(home, '.copilot', 'session-state', session, 'events.jsonl');
        const transcriptLine = (type: string, ms: number, data: Record<string, unknown>): string =>
          JSON.stringify({ type, timestamp: at(ms), data });
        const START = () => transcriptLine('session.start', 0, { startTime: at(0), copilotVersion: '1.0.92' });
        const MESSAGE = () => transcriptLine('assistant.message', 3_000, { messageId: 'm1', model: 'gpt-6-luna', outputTokens: 10 });
        const SHUTDOWN = () => transcriptLine('session.shutdown', 5_000, {
          modelMetrics: { 'gpt-6-luna': { requests: { count: 1 }, usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 } } },
        });
        /** Copilot's transcript of the session as it stands, aged past the recovery's settle time. */
        const writeRun = (...lines: string[]): void => {
          mkdirSync(join(home, '.copilot', 'session-state', session), { recursive: true });
          writeFileSync(transcriptFile(), lines.join('\n') + '\n');
          const aged = new Date(Date.now() - 60_000);
          utimesSync(transcriptFile(), aged, aged);
        };
        const folderRecords = async () => (await import('../otlp-spool/analytics-folder.js')).readFolderHookRecords(session);
        const finalSummaries = (records: Record<string, unknown>[]) =>
          records.filter((r) => r['type'] === 'agent.session.summary' && r['is_final'] === true);
        /** A start of the proxy past every grace: its sweep moves the session into the analytics folder. */
        const move = async (): Promise<void> => {
          vi.useFakeTimers({ toFake: ['Date'] });
          vi.setSystemTime(Date.now() + 120 * MINUTE);
          await stopped((await started()).interceptor);
          await usagePassesSettled();
          expect(spoolFiles()).toEqual([]);
        };
        // A first start of the daemon: the spool root of the batches posted below is the local one.
        beforeEach(async () => {
          await stopped((await started()).interceptor);
        });
        /** The usage passes under way, settled; one still waiting for a shutdown ends at its 10 s bound. */
        const passesSettled = async (): Promise<void> => {
          if (vi.isFakeTimers()) vi.setSystemTime(Date.now() + 10_000);
          await usagePassesSettled();
        };

        it('a hook end, then a second end 20 s later before the move → one end after the move', async () => {
          writeRun(START(), MESSAGE(), SHUTDOWN());
          await post([hook('agent.session.start', 0)], [hook('agent.session.end', 4_000)]);
          await passesSettled();

          const res = await post([hook('agent.session.end', 24_000)]);
          await passesSettled();
          await move();

          expect(res.statusCode).toBe(202);
          expect(folderEnds()).toBe(1);
        });

        it('a hook end, the move, then a second end → 202, not written, one end in the folder', async () => {
          writeRun(START(), MESSAGE(), SHUTDOWN());
          await post([hook('agent.session.start', 0)], [hook('agent.session.end', 4_000)]);
          await passesSettled();
          await move();

          const res = await post([hook('agent.session.end', 24_000)]);
          await passesSettled();

          expect(res.statusCode).toBe(202);
          expect(spoolFiles()).toEqual([]);
          expect(folderEnds()).toBe(1);
        });

        it('a session moved with no end, then its end and a repeated one → the end written once, one final summary', async () => {
          writeRun(START());
          await post([hook('agent.session.start', 0)]);
          await move();
          writeRun(START(), MESSAGE(), SHUTDOWN());

          await post([hook('agent.session.end', 4_900)]);
          await passesSettled();
          await post([hook('agent.session.end', 24_000)]);
          await passesSettled();
          await move();

          expect(folderEnds()).toBe(1);
          expect(finalSummaries(await folderRecords())).toHaveLength(1);
        });

        it('a late end skipped with no final summary in the folder → its usage pass writes one, under the session id and the identity', async () => {
          writeRun(START(), MESSAGE());
          // On the fake clock before the end: its usage pass, which never sees a shutdown, ends at the bound at once.
          vi.useFakeTimers({ toFake: ['Date'] });
          await post([hook('agent.session.start', 0)], [hook('agent.session.end', 4_000)]);
          await passesSettled();
          await move();
          expect(finalSummaries(await folderRecords())).toEqual([]);
          vi.useRealTimers();
          writeRun(START(), MESSAGE(), SHUTDOWN());

          const res = await post([hook('agent.session.end', 24_000)]);
          await passesSettled();

          expect(res.statusCode).toBe(202);
          expect(ends()).toEqual([]);
          expect(finalSummaries(spooled())).toEqual([expect.objectContaining({ session_id: session, ...identity })]);
          expect(folderEnds()).toBe(1);
        });

        it('a duplicate end while the first usage pass waits for the shutdown → one final summary and one row per request after the move', async () => {
          writeRun(START(), MESSAGE());
          await post([hook('agent.session.start', 0)], [hook('agent.session.end', 4_000)]);
          await post([hook('agent.session.end', 24_000)]);
          writeRun(START(), MESSAGE(), SHUTDOWN());
          await passesSettled();
          await move();

          const records = await folderRecords();
          expect(folderEnds()).toBe(1);
          expect(finalSummaries(records)).toHaveLength(1);
          expect(records.filter((r) => r['type'] === 'agent.usage.request')).toHaveLength(1);
        });

        it('a session resumed whose resume hook was never taken, then its end → written, one end per run, the second run\'s final summary', async () => {
          writeRun(START(), MESSAGE(), SHUTDOWN());
          await post([hook('agent.session.start', 0)], [hook('agent.session.end', 4_000)]);
          await passesSettled();
          writeRun(
            START(), MESSAGE(), SHUTDOWN(),
            transcriptLine('session.resume', 60_000, {}),
            transcriptLine('assistant.message', 63_000, { messageId: 'm2', model: 'gpt-6-luna', outputTokens: 10 }),
            transcriptLine('session.shutdown', 65_000, {
              modelMetrics: { 'gpt-6-luna': { requests: { count: 1 }, usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 } } },
            }),
          );

          const res = await post([hook('agent.session.end', 64_000)]);
          await passesSettled();
          await move();

          expect(res.statusCode).toBe(202);
          expect(folderEnds()).toBe(2);
          expect(finalSummaries(await folderRecords()).map((r) => r['ended_at']).sort()).toEqual([at(5_000), at(65_000)]);
        });

        it('transcript starts only, no start hook held: a repeated end of one run → skipped', async () => {
          writeRun(START(), MESSAGE(), SHUTDOWN());
          await post([hook('agent.session.end', 4_000)]);
          await passesSettled();

          const res = await post([hook('agent.session.end', 24_000)]);
          await passesSettled();
          await move();

          expect(res.statusCode).toBe(202);
          expect(folderEnds()).toBe(1);
        });

        it('a recovery whose end comes from the folder → its rows and final summary carry the session id and the identity', async () => {
          writeRun(START(), MESSAGE());
          // On the fake clock before the end: its usage pass, which never sees a shutdown, ends at the bound at once.
          vi.useFakeTimers({ toFake: ['Date'] });
          await post([hook('agent.session.start', 0)], [hook('agent.session.end', 4_000)]);
          await passesSettled();
          await move();
          vi.useRealTimers();
          writeRun(START(), MESSAGE(), SHUTDOWN());

          await post([hook('agent.tool.start', 4_500)]);
          await restartedSweep();

          const written = spooled().filter((r) => r['type'] === 'agent.usage.request' || r['type'] === 'agent.session.summary');
          expect(finalSummaries(written)).toHaveLength(1);
          expect(written.length).toBeGreaterThan(1);
          for (const record of written) expect(record).toMatchObject({ session_id: session, ...identity });
        });

        it('edge: a recovery whose end comes from the folder, its spool records holding an empty session id → nothing written', async () => {
          writeRun(START(), MESSAGE());
          // On the fake clock before the end: its usage pass, which never sees a shutdown, ends at the bound at once.
          vi.useFakeTimers({ toFake: ['Date'] });
          await post([hook('agent.session.start', 0)], [hook('agent.session.end', 4_000)]);
          await passesSettled();
          await move();
          vi.useRealTimers();
          writeRun(START(), MESSAGE(), SHUTDOWN());
          const line = JSON.stringify({ agentName: 'copilot-cli-otlp', hookEvent: JSON.stringify({ ...hook('agent.tool.start', 4_500), session_id: '' }) });
          mkdirSync(localSpool(), { recursive: true });
          writeFileSync(hooksFile(), line + '\n');

          await restartedSweep();

          expect(readFileSync(hooksFile(), 'utf-8')).toBe(line + '\n');
        });
      });
    });

    it('a session with no Copilot transcript: its spool untouched by the recovery', async () => {
      const first = await started();
      await stopped(first.interceptor);
      await first.post('/v1/analytics/hooks', { agentName: 'copilot-cli-otlp', hookEvents: [hook('agent.session.start', 0)] });
      await stopped(first.interceptor);
      const before = readFileSync(hooksFile(), 'utf-8');

      const second = await started();
      await stopped(second.interceptor);

      expect(readFileSync(hooksFile(), 'utf-8')).toBe(before);
    });
  });

  it('leaves every other request to the next plugin', async () => {
    const { interceptor, post } = await started();

    const { handled } = await post('/v1/messages', {});
    await stopped(interceptor);

    expect(handled).toBe(false);
  });
});
