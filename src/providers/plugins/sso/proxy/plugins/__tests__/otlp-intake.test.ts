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
    const spooled = await readFile(join(spool, spoolSegment(RECORDED_DEST), `${SESSION}.otel_logs.ndjson`), 'utf-8');
    expect(spooled.trim().split('\n')).toHaveLength(1);
    expect(JSON.parse(await readFile(join(spool, `${SESSION}.destination.json`), 'utf-8'))).toEqual(RECORDED_DEST);
    expect(await readdir(spool)).not.toContain(spoolSegment(CONFIG_DEST));
  });
});
