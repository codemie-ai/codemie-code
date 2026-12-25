/**
 * First send cycle of a hooks-only session, driven through the plugin the way the proxy drives it:
 * a hook batch posted to the analytics route (real intake, real spool files in a temporary home), then the
 * plugin's own send interval (a fake clock, no real waits) running the real tick walk, provenance step and
 * completeness gate. Only the network send (`forwardSession`) and the login owner lookup are stubbed.
 *
 * A connector that never emits OTEL is forwarded on the first send cycle; a connector that expects OTEL is
 * still held for the wait limit and then forwarded.
 * @group unit
 */
// @case hooks_only_first_send_cycle_TC_001
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'http';
import { randomUUID } from 'node:crypto';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProxyContext } from '../../proxy-types.js';
import type { ProxyHTTPClient } from '../../proxy-http-client.js';
import type { PluginContext } from '../types.js';
import type { CredentialRefresher } from '../credential-refresh.js';

const forwardSessionMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock('../otlp-spool/forwarder.js', () => ({ forwardSession: forwardSessionMock }));
// The owner check returns the login as it is: no `/v1/user` call.
vi.mock('@/providers/core/credential-owner.js', () => ({ withVerifiedOwner: async (auth: unknown) => auth }));
vi.mock('@/cli/commands/proxy/daemon-manager.js', () => ({ readState: vi.fn().mockResolvedValue(null) }));
vi.mock('@/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), close: vi.fn() },
}));

const { OtlpPlugin } = await import('../otlp.plugin.js');
const { toSSOAuth } = await import('@/providers/plugins/sso/auth/selection.js');
const { spoolRoot, streamFile } = await import('../otlp-spool/spool-paths.js');
const { readStatus } = await import('../otlp-spool/session-status.js');
const { hooksOnlyWaitTicks, sendIntervalMs } = await import('../otlp-spool/spool-config.js');

const credentials = toSSOAuth({ type: 'cookie', record: { cookies: {}, apiUrl: 'https://api.invalid' } }, 'https://api.invalid');
const refresher = { get: () => credentials } as unknown as CredentialRefresher;

function fakeResponse(): ServerResponse & { statusCode: number } {
  const res = { statusCode: 0, setHeader: () => {}, end: () => {} };
  return res as unknown as ServerResponse & { statusCode: number };
}

function hooksRequest(agentName: string, sessionId: string): ProxyContext {
  const hookEvent = { type: 'agent.usage.request', session_id: sessionId, codemie_project_name: 'proj-a' };
  return {
    requestId: 'req-1',
    sessionId: 'proxy-session',
    agentName,
    method: 'POST',
    url: '/v1/analytics/hooks',
    headers: {},
    requestBody: Buffer.from(JSON.stringify({ agentName, hookEvents: [hookEvent] })),
    requestStartTime: Date.now(),
    metadata: { gatewayKeyValidated: true },
  } as ProxyContext;
}

const exists = (path: string): Promise<boolean> => access(path).then(() => true, () => false);

/** Poll a real signal (not the clock) until a tick has been gated or has forwarded. */
async function until(condition: () => Promise<boolean> | boolean): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('the tick did not settle');
}

describe('OtlpPlugin first send cycle for a hooks-only session', () => {
  let home = '';
  let stopInterceptor: (() => Promise<void>) | undefined;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'otlp-first-cycle-'));
    vi.stubEnv('CODEMIE_HOME', home);
    vi.stubEnv('OTLP_ALLOW_HOOKS_ONLY_FORWARD', 'true');
    delete process.env.OTLP_SEND_MAX_ATTEMPTS;
    forwardSessionMock.mockClear();
    // Only the send interval is faked: file I/O and the polling above keep the real timers.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    // Sessions that predate the upgrade take the legacy path (no evidence record needed); this test is about the gate.
    await (await import('node:fs/promises')).mkdir(spoolRoot(), { recursive: true });
    await writeFile(join(spoolRoot(), 'epoch.json'), JSON.stringify({ v: 1, created: Date.now() + 3_600_000 }));
  });

  afterEach(async () => {
    await stopInterceptor?.();
    stopInterceptor = undefined;
    vi.useRealTimers();
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  /** Start the plugin as the proxy does, post one hook batch for a fresh session, and return its id. */
  async function startAndPost(agentName: string): Promise<{ sessionId: string; tick: (cycles: number) => Promise<void> }> {
    const interceptor = new OtlpPlugin().createInterceptor({
      credentialRefresher: refresher,
      config: { targetApiUrl: 'https://api.invalid' },
    } as unknown as PluginContext);
    await interceptor.onProxyStart?.();
    stopInterceptor = async () => {
      // The final flush is not part of what is checked here.
      await interceptor.onProxyStop?.().catch(() => undefined);
    };

    const sessionId = randomUUID();
    const res = fakeResponse();
    await interceptor.handleRequest(hooksRequest(agentName, sessionId), {} as IncomingMessage, res, {} as ProxyHTTPClient);
    expect(res.statusCode).toBe(202);
    return { sessionId, tick: async (cycles) => void (await vi.advanceTimersByTimeAsync(cycles * sendIntervalMs())) };
  }

  describe.each([
    ['default interval', undefined],
    ['shortened interval', '0.25'],
  ])('%s', (_label, interval) => {
    beforeEach(() => {
      if (interval) vi.stubEnv('OTLP_SEND_INTERVAL_MINUTES', interval);
    });

    it.each(['copilot-cli-otlp', 'copilot-chat-otlp'])(
      'forwards a %s session, which never emits OTEL, on the first send cycle',
      async (agentName) => {
        const { sessionId, tick } = await startAndPost(agentName);

        expect(await exists(streamFile(sessionId, 'hooks'))).toBe(true); // repro:precondition
        expect(await exists(streamFile(sessionId, 'logs')) || await exists(streamFile(sessionId, 'logsJson'))).toBe(false);
        expect(forwardSessionMock).not.toHaveBeenCalled();

        await tick(1);
        // The cycle is over once the session was forwarded or gated (a held tick spends a wait tick).
        await until(async () => forwardSessionMock.mock.calls.length > 0 || ((await readStatus(sessionId))?.waitTicks ?? 0) > 0);

        expect(forwardSessionMock).toHaveBeenCalledTimes(1); // repro:symptom
        expect(forwardSessionMock.mock.calls[0]?.[0]).toBe(sessionId);
        expect(forwardSessionMock.mock.calls[0]?.[1]).toBe(true); // hooks only
        expect((await readStatus(sessionId))?.waitTicks).toBe(0);
      }
    );

    it('keeps a claude-code-otlp hooks-only session waiting for OTEL, then forwards it past the wait limit', async () => {
      const { sessionId, tick } = await startAndPost('claude-code-otlp');
      const limit = hooksOnlyWaitTicks();

      expect(await exists(streamFile(sessionId, 'hooks'))).toBe(true); // repro:precondition
      expect(limit).toBeGreaterThan(0);

      for (let cycle = 1; cycle <= limit; cycle++) {
        await tick(1);
        await until(async () => (await readStatus(sessionId))?.waitTicks === cycle);
        expect(forwardSessionMock).not.toHaveBeenCalled(); // repro:symptom
      }

      await tick(1);
      await until(() => forwardSessionMock.mock.calls.length > 0);
      expect(forwardSessionMock).toHaveBeenCalledTimes(1);
      expect(forwardSessionMock.mock.calls[0]?.[1]).toBe(true);
    });
  });
});
