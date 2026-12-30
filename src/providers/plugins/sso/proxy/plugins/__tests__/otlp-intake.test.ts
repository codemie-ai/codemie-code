import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ServerResponse } from 'http';
import type { ProxyContext } from '../../proxy-types.js';
import { createOtlpIntake } from '../otlp-intake.js';
import { logger } from '@/utils/logger.js';
import { spoolSegment } from '@/cli/commands/shared/analytics-collection/destination.js';

const SESSION = '0b7c2e7a-1f4e-4c55-9a8e-2f6a5d7c9e10';

function fakeResponse(): ServerResponse & { statusCode: number } {
  const res = { statusCode: 0, setHeader: () => undefined, end: () => undefined };
  return res as unknown as ServerResponse & { statusCode: number };
}

describe('createOtlpIntake — hooks batch', () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'otlp-intake-'));
    vi.stubEnv('CODEMIE_HOME', home);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await logger.close();
    await rm(home, { recursive: true, force: true });
  });

  it('names the written events to projectNamesOf and the whole batch to afterHooksWrite', async () => {
    const written = { session_id: SESSION, type: 'agent.tool.end', project: 'alpha' };
    const noSession = { type: 'agent.tool.end', project: 'beta' };
    const projectNamesOf = vi.fn((events: Record<string, unknown>[]) => events.map((e) => String(e['project'])));
    const afterHooksWrite = vi.fn();
    const intake = createOtlpIntake({ projectNamesOf, afterHooksWrite, recordStampLoss: vi.fn(async () => undefined) });
    const res = fakeResponse();

    await intake.handleHooks({
      method: 'POST',
      url: '/v1/analytics/hooks',
      headers: {},
      requestBody: Buffer.from(JSON.stringify({ agentName: 'claude-code-otlp', hookEvents: [written, noSession] })),
      metadata: { gatewayKeyValidated: true },
    } as unknown as ProxyContext, res);

    expect(res.statusCode).toBe(202);
    expect(projectNamesOf).toHaveBeenCalledWith([written]);
    expect(afterHooksWrite).toHaveBeenCalledWith(SESSION, 'claude-code-otlp', [written, noSession]);
    const spooled = await readFile(join(home, 'proxy', 'otlp-spool', `${SESSION}.hooks.ndjson`), 'utf-8');
    expect(spooled.trim().split('\n')).toHaveLength(1);
  });
});

describe('createOtlpIntake — session proxy with a launch key', () => {
  const KEY = 'test-analytics-key';
  const CONFIG_DEST = { project: 'proj-config', environmentUrl: 'https://env-a.example.com/api', owner: 'a@example.com' };
  const RECORDED_DEST = { project: 'proj-recorded', environmentUrl: 'https://env-b.example.com/api', owner: 'b@example.com' };
  let home: string;
  let spool: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'otlp-intake-session-'));
    spool = join(home, 'proxy', 'otlp-spool');
    vi.stubEnv('CODEMIE_HOME', home);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await logger.close();
    await rm(home, { recursive: true, force: true });
  });

  function sessionIntake() {
    return createOtlpIntake({
      projectNamesOf: () => undefined,
      afterHooksWrite: vi.fn(),
      recordStampLoss: vi.fn(async () => undefined),
      sessionAnalytics: { key: KEY, destination: CONFIG_DEST },
    });
  }

  function hooksRequest(headers: Record<string, string>, body: Record<string, unknown>): ProxyContext {
    return {
      method: 'POST',
      url: '/v1/analytics/hooks',
      headers,
      requestBody: Buffer.from(JSON.stringify(body)),
      metadata: {},
    } as unknown as ProxyContext;
  }

  const hooksBody = { agentName: 'claude-code-otlp', hookEvents: [{ session_id: SESSION, type: 'agent.tool.end' }] };

  it('session proxy rejects an analytics post without the launch key and spools nothing', async () => {
    const intake = sessionIntake();
    const statuses: number[] = [];
    for (const headers of [
      {},
      { authorization: 'Bearer wrong-key' },
      { authorization: `Bearer ${KEY}`, origin: 'https://evil.example.com' },
    ]) {
      const res = fakeResponse();
      await intake.handleHooks(hooksRequest(headers, hooksBody), res);
      statuses.push(res.statusCode);
    }
    const otlpRes = fakeResponse();
    await intake.handleOtlp({
      method: 'POST',
      url: '/v1/analytics/otlp/v1/logs',
      headers: { 'content-type': 'application/json' },
      requestBody: Buffer.from(JSON.stringify({ session: SESSION })),
      metadata: { gatewayKeyValidated: true },
    } as unknown as ProxyContext, otlpRes, 'logs');

    expect(statuses).toEqual([401, 401, 403]);
    expect(otlpRes.statusCode).toBe(401);
    expect(await readdir(spool).catch(() => [])).toEqual([]);
  });

  it('accepts and spools with the key, destination taken from proxy config not the body', async () => {
    const res = fakeResponse();
    await sessionIntake().handleHooks(
      hooksRequest({ authorization: `Bearer ${KEY}` }, { ...hooksBody, destination: RECORDED_DEST, project: 'proj-body' }),
      res
    );

    expect(res.statusCode).toBe(202);
    const spooled = await readFile(join(spool, spoolSegment(CONFIG_DEST), `${SESSION}.hooks.ndjson`), 'utf-8');
    expect(spooled.trim().split('\n')).toHaveLength(1);
    expect(JSON.parse(await readFile(join(spool, `${SESSION}.destination.json`), 'utf-8'))).toEqual(CONFIG_DEST);
    expect(await readdir(spool)).not.toContain(`${SESSION}.hooks.ndjson`);
  });

  it('the after-write step runs inside the segment the batch was spooled in (CR-024)', async () => {
    const { currentSpoolSegment } = await import('../otlp-spool/spool-paths.js');
    let seen: string | undefined = 'not called';
    const intake = createOtlpIntake({
      projectNamesOf: () => undefined,
      afterHooksWrite: async () => {
        await Promise.resolve();
        seen = currentSpoolSegment();
      },
      recordStampLoss: vi.fn(async () => undefined),
      sessionAnalytics: { key: KEY, destination: CONFIG_DEST },
    });

    await intake.handleHooks(hooksRequest({ authorization: `Bearer ${KEY}` }, hooksBody), fakeResponse());

    expect(seen).toBe(spoolSegment(CONFIG_DEST));
  });

  it('a session id that is not a safe file name never reaches the record path (CR-025)', async () => {
    const { claimSessionDestination } = await import('../otlp-spool/session-destination.js');

    expect(await claimSessionDestination('../escaped', CONFIG_DEST)).toEqual(CONFIG_DEST);
    expect(await claimSessionDestination('a/b', CONFIG_DEST)).toEqual(CONFIG_DEST);

    expect(await readdir(join(home, 'proxy')).catch(() => [])).not.toContain('escaped.destination.json');
    expect(await readdir(spool).catch(() => [])).toEqual([]);
  });

  it('a recorded destination with an empty owner or environment is not a destination (CR-003)', async () => {
    await mkdir(spool, { recursive: true });
    await writeFile(join(spool, `${SESSION}.destination.json`), JSON.stringify({ project: 'p', environmentUrl: '', owner: '' }));
    const res = fakeResponse();

    await sessionIntake().handleHooks(hooksRequest({ authorization: `Bearer ${KEY}` }, hooksBody), res);

    expect(res.statusCode).toBe(202);
    const spooled = await readFile(join(spool, spoolSegment(CONFIG_DEST), `${SESSION}.hooks.ndjson`), 'utf-8');
    expect(spooled.trim().split('\n')).toHaveLength(1);
  });

  it('a batch the hook could not stamp is held for the session destination owner, not spooled and not lost (CR-007)', async () => {
    const pendingRoot = join(home, 'analytics', 'state', 'owner-pending');
    const event = { session_id: SESSION, type: 'agent.session.start' };
    const res = fakeResponse();

    await sessionIntake().handleHooks(
      hooksRequest({ authorization: `Bearer ${KEY}` }, {
        agentName: 'claude-code-otlp',
        hookEvents: [event],
        // The body's own binding is ignored: the proxy binds the hold to the destination it recorded.
        owner_pending: { fp: 'from-body', fields: { session_id: SESSION, project: 'proj-config' }, cwd: '/w', project_at_cwd: 'proj-config' },
      }),
      res
    );

    expect(res.statusCode).toBe(202);
    const segment = spoolSegment(CONFIG_DEST);
    const [dir] = await readdir(pendingRoot);
    expect(segment.startsWith(dir)).toBe(true);
    const [file] = await readdir(join(pendingRoot, dir));
    const entry = JSON.parse(await readFile(join(pendingRoot, dir, file), 'utf-8')) as Record<string, unknown>;
    expect(entry).toMatchObject({ fp: segment, session_id: SESSION, agentName: 'claude-code-otlp', events: [event] });
    expect(JSON.parse(await readFile(join(spool, `${SESSION}.destination.json`), 'utf-8'))).toEqual(CONFIG_DEST);
    // Nothing is spooled unstamped.
    expect(await readdir(join(spool, segment)).catch(() => [])).toEqual([]);
  });

  it('the background daemon refuses an owner_pending batch: only a session proxy holds one (CR-007)', async () => {
    const intake = createOtlpIntake({ projectNamesOf: () => undefined, afterHooksWrite: vi.fn(), recordStampLoss: vi.fn(async () => undefined) });
    const res = fakeResponse();

    await intake.handleHooks({
      ...hooksRequest({}, { ...hooksBody, owner_pending: { fields: { session_id: SESSION }, cwd: '/w', project_at_cwd: '' } }),
      metadata: { gatewayKeyValidated: true },
    } as unknown as ProxyContext, res);

    expect(res.statusCode).toBe(400);
    expect(await readdir(spool).catch(() => [])).toEqual([]);
  });

  it("a session id with a recorded destination keeps it and is spooled into that destination's segment", async () => {
    await mkdir(spool, { recursive: true });
    await writeFile(join(spool, `${SESSION}.destination.json`), JSON.stringify(RECORDED_DEST));
    const res = fakeResponse();
    await sessionIntake().handleOtlp({
      method: 'POST',
      url: '/v1/analytics/otlp/v1/logs',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` },
      requestBody: Buffer.from(JSON.stringify({ resourceLogs: [], session: SESSION })),
      metadata: {},
    } as unknown as ProxyContext, res, 'logs');

    expect(res.statusCode).toBe(200);
    const spooled = await readFile(join(spool, spoolSegment(RECORDED_DEST), `${SESSION}.otel_logs.ndjson.held`), 'utf-8'); // no hook has decided reduction yet: native data is held
    expect(spooled.trim().split('\n')).toHaveLength(1);
    expect(JSON.parse(await readFile(join(spool, `${SESSION}.destination.json`), 'utf-8'))).toEqual(RECORDED_DEST);
    expect(await readdir(spool)).not.toContain(spoolSegment(CONFIG_DEST));
  });
});

describe('createOtlpIntake — ingest daemon intake', () => {
  const DEST = { project: '', environmentUrl: 'https://ingest.example.com/api', owner: 'receiver', collection: 'ingest' as const };
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'otlp-intake-ingest-'));
    vi.stubEnv('CODEMIE_HOME', home);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await logger.close();
    await rm(home, { recursive: true, force: true });
  });

  const request = (): ProxyContext => ({
    method: 'POST',
    url: '/v1/analytics/hooks',
    headers: {},
    requestBody: Buffer.from(JSON.stringify({ agentName: 'claude-code-otlp', hookEvents: [{ session_id: SESSION, type: 'agent.tool.end' }] })),
    metadata: { gatewayKeyValidated: true },
  } as unknown as ProxyContext);

  it('claims the session for the ingest destination (collection ingest) and spools it into that segment', async () => {
    const intake = createOtlpIntake({
      projectNamesOf: () => undefined,
      afterHooksWrite: vi.fn(),
      recordStampLoss: vi.fn(async () => undefined),
      ingestDestination: async () => DEST,
    });
    const res = fakeResponse();

    await intake.handleHooks(request(), res);

    const segment = spoolSegment(DEST);
    expect(res.statusCode).toBe(202);
    expect(await readdir(join(home, 'proxy', 'otlp-spool', segment))).toContain(`${SESSION}.hooks.ndjson`);
    expect(JSON.parse(await readFile(join(home, 'proxy', 'otlp-spool', segment, `${SESSION}.destination.json`), 'utf-8'))).toEqual(DEST);
  });

  it('still needs the gateway key', async () => {
    const intake = createOtlpIntake({
      projectNamesOf: () => undefined,
      afterHooksWrite: vi.fn(),
      recordStampLoss: vi.fn(async () => undefined),
      ingestDestination: async () => DEST,
    });
    const res = fakeResponse();

    await intake.handleHooks({ ...request(), metadata: {} } as ProxyContext, res);

    expect(res.statusCode).toBe(401);
  });

  it('a record that no longer names an ingest URL spools nothing and is not accepted', async () => {
    const intake = createOtlpIntake({
      projectNamesOf: () => undefined,
      afterHooksWrite: vi.fn(),
      recordStampLoss: vi.fn(async () => undefined),
      ingestDestination: async () => undefined,
    });
    const res = fakeResponse();

    await intake.handleHooks(request(), res);

    expect(res.statusCode).toBe(500);
    expect(await readdir(join(home, 'proxy', 'otlp-spool')).catch(() => [])).toEqual([]);
  });
});
