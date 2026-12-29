import { describe, it, expect, vi } from 'vitest';
import { composeHealth, HEALTH_DEADLINE_MS, type HealthDeps, type HealthInput } from '../compose.js';
import {
  DELIVERY_REASONS_CONTRACT, FIX_TABLE, HOOKS_FIX, LOCAL_SYNC_REASONS, PROXY_REASONS, TOP_REASONS, serializeHealth,
  type HealthResult,
} from '../contract.js';
import { sessionCollectionState, type SessionCollectionState, type SessionStateDeps } from '../session.js';
import type { DaemonState } from '../../../proxy/daemon-manager.js';
import type { DeliveryHealth } from '../../../proxy/delivery-health.js';
import type { StatusDeps } from '../../sync/status.js';
import type { SyncSettings } from '../../sync/types.js';
import type { JobState, Scheduler, TaskPresence } from '../../sync/scheduler/index.js';
import { WORK_CONSENT_FIX } from '../../../proxy/session-state.js';
import { CLAUDE_CODE_OTLP_AGENT_NAME } from '@/agents/plugins/claude-code-otlp/claude-code-otlp.constants.js';

const GATEWAY_KEY = 'test-gateway-key';
const INTAKE_KEY = 'test-intake-key';
const WEBHOOK_URL = 'https://hooks.example.com/webhook/test-webhook-token';
const GIT_REMOTE = 'https://user:test-git-password@git.example.com/team/reports.git';
const BACKEND_DETAIL = 'backend says: quota exceeded for tenant acme';
const HOLD_CODE = 'mystery_hold_code';
const LOGIN_URL = 'https://login.example.com/stored-login';

const STATE: DaemonState = {
  pid: 4242, port: 4000, url: 'http://127.0.0.1:4000', profile: 'default', gatewayKey: GATEWAY_KEY,
  startedAt: '2026-12-14T08:00:00.000Z', version: '1.0.0',
};

const COLLECTED: SessionCollectionState = { scope: 'session', state: 'collected', reason: 'ok' };

function scheduler(state: JobState = 'enabled', presence: TaskPresence = 'present'): Scheduler {
  return {
    preflight: vi.fn(), register: vi.fn(), unregister: vi.fn(),
    query: vi.fn(async () => state), exists: vi.fn(async () => presence), command: vi.fn(async () => null),
  } as unknown as Scheduler;
}

function status(extra: Partial<StatusDeps> = {}): StatusDeps {
  return {
    loadSettings: async () => null,
    schedulerFor: () => scheduler(),
    readSettingsRaw: async () => null,
    settingsMtime: async () => new Date('2026-12-01T09:00:00'),
    readLog: async () => null,
    readMarker: async () => null,
    reductionStatus: async () => '',
    readEmailMarker: async () => null,
    resolveIdentity: async () => 'dev@example.com',
    now: () => new Date('2026-12-14T12:00:00Z'),
    print: () => undefined,
    ...extra,
  };
}

function deps(extra: Partial<HealthDeps> = {}): HealthDeps {
  return {
    sessionState: vi.fn(async () => COLLECTED),
    readDaemon: vi.fn(async () => ({ running: true, state: STATE })),
    probeHealth: vi.fn(async () => ({ status: 200, body: { pid: STATE.pid, analytics: { credentials: 'ok' } } })),
    deliveryHealth: vi.fn(async (): Promise<DeliveryHealth> => ({ status: 'healthy' })),
    syncStatus: () => status(),
    ...extra,
  };
}

function input(extra: Partial<HealthInput> = {}): HealthInput {
  return { collection: { kind: 'backend', launch: null }, env: {}, cwd: '/work', sessionId: 'sess-1', ...extra };
}

const signal = (r: HealthResult, name: string, target?: string) =>
  r.signals.find((s) => s.signal === name && (target === undefined || s.target === target));

describe('composeHealth — OTEL (AC2)', () => {
  it('healthy delivery with the proxy up is ok', async () => {
    const r = await composeHealth(input(), deps());
    expect(r).toMatchObject({ schema: 1, scope: 'session', mode: 'otel', state: 'collected', level: 'ok', reason: 'ok' });
    expect(r.signals.map((s) => [s.signal, s.level, s.reason])).toEqual([
      ['proxy', 'ok', 'ok'], ['otel-delivery', 'ok', 'ok'],
    ]);
  });

  it('unhealthy delivery with a local fix is error, top-level reason the worst signal', async () => {
    const r = await composeHealth(input(), deps({ deliveryHealth: async () => ({ status: 'unhealthy', reason: 'credentials_expired' }) }));
    expect(signal(r, 'otel-delivery')).toMatchObject({ level: 'error', reason: 'credentials_expired', fix: FIX_TABLE.credentials_expired });
    expect(r).toMatchObject({ level: 'error', reason: 'credentials_expired' });
  });

  it('unhealthy delivery without a local fix is warn', async () => {
    const r = await composeHealth(input(), deps({ deliveryHealth: async () => ({ status: 'unhealthy', reason: 'send_failed' }) }));
    expect(signal(r, 'otel-delivery')).toMatchObject({ level: 'warn', reason: 'send_failed' });
    expect(r.level).toBe('warn');
  });

  it('unknown delivery stays unknown', async () => {
    const r = await composeHealth(input(), deps({ deliveryHealth: async () => ({ status: 'unknown' }) }));
    expect(signal(r, 'otel-delivery')).toMatchObject({ level: 'unknown', reason: 'unchecked' });
    expect(r).toMatchObject({ level: 'unknown', reason: 'unchecked' });
  });

  it('passes the pid-checked /health analytics reply to the delivery reader', async () => {
    const deliveryHealth = vi.fn(async (): Promise<DeliveryHealth> => ({ status: 'healthy' }));
    await composeHealth(input(), deps({ deliveryHealth }));
    expect(deliveryHealth).toHaveBeenCalledWith(STATE, { credentials: 'ok' });
  });

  it('a foreign pid on the proxy port is proxy error foreign_process; delivery is not read', async () => {
    const deliveryHealth = vi.fn(async (): Promise<DeliveryHealth> => ({ status: 'healthy' }));
    const r = await composeHealth(input(), deps({ deliveryHealth, probeHealth: async () => ({ status: 200, body: { pid: 999 } }) }));
    expect(signal(r, 'proxy')).toMatchObject({ level: 'error', reason: 'foreign_process', fix: FIX_TABLE.foreign_process });
    expect(signal(r, 'otel-delivery')).toMatchObject({ level: 'unknown', reason: 'unchecked' });
    expect(deliveryHealth).not.toHaveBeenCalled();
    expect(r).toMatchObject({ level: 'error', reason: 'foreign_process' });
  });

  it('a stopped daemon is proxy error down', async () => {
    const r = await composeHealth(input(), deps({ readDaemon: async () => ({ running: false, state: null }) }));
    expect(signal(r, 'proxy')).toMatchObject({ level: 'error', reason: 'down' });
    expect(signal(r, 'otel-delivery')).toMatchObject({ level: 'unknown', reason: 'unchecked' });
  });

  it('a daemon state that cannot be read is proxy error down', async () => {
    const r = await composeHealth(input(), deps({ readDaemon: async () => { throw new Error('EACCES /home/x/.codemie'); } }));
    expect(signal(r, 'proxy')).toMatchObject({ level: 'error', reason: 'down' });
  });

  it('nothing answering /health is proxy error down', async () => {
    const r = await composeHealth(input(), deps({ probeHealth: async () => { throw new Error('ECONNREFUSED 127.0.0.1:4000'); } }));
    expect(signal(r, 'proxy')).toMatchObject({ level: 'error', reason: 'down' });
  });

  it('a session-proxy launch probes its own /health, checks the launcher pid and leaves delivery unchecked', async () => {
    const probeHealth = vi.fn(async () => ({ status: 200, body: { pid: 7777 } }));
    const readDaemon = vi.fn(async () => ({ running: true, state: STATE }));
    const deliveryHealth = vi.fn(async (): Promise<DeliveryHealth> => ({ status: 'healthy' }));
    const env = { CODEMIE_SESSION_ANALYTICS_URL: 'http://127.0.0.1:4555', CODEMIE_SESSION_ANALYTICS_KEY: INTAKE_KEY, CODEMIE_WRAPPER_PID: '7777' };
    const r = await composeHealth(input({ collection: { kind: 'local', launch: 'session-proxy' }, env }), deps({ probeHealth, readDaemon, deliveryHealth }));
    expect(probeHealth).toHaveBeenCalledWith(4555, '127.0.0.1');
    expect(readDaemon).not.toHaveBeenCalled();
    expect(deliveryHealth).not.toHaveBeenCalled();
    expect(r.mode).toBe('otel');
    expect(signal(r, 'proxy')).toMatchObject({ level: 'ok', reason: 'ok' });
    expect(signal(r, 'otel-delivery')).toMatchObject({ level: 'unknown', reason: 'unchecked' });
  });

  it('a session proxy answered by another pid than the launcher is foreign_process', async () => {
    const env = { CODEMIE_SESSION_ANALYTICS_URL: 'http://127.0.0.1:4555', CODEMIE_SESSION_ANALYTICS_KEY: INTAKE_KEY, CODEMIE_WRAPPER_PID: '7777' };
    const r = await composeHealth(input({ collection: { kind: 'backend', launch: 'session-proxy' }, env }),
      deps({ probeHealth: async () => ({ status: 200, body: { pid: 1 } }) }));
    expect(signal(r, 'proxy')).toMatchObject({ level: 'error', reason: 'foreign_process' });
  });
});

describe('composeHealth — deadline (AC8)', () => {
  it('a stalled delivery reader resolves within the deadline as unknown/timeout', async () => {
    const started = Date.now();
    const r = await composeHealth(input(), deps({ deliveryHealth: () => new Promise<DeliveryHealth>(() => undefined) }), 100);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(signal(r, 'proxy')).toMatchObject({ level: 'ok', reason: 'ok' });
    expect(signal(r, 'otel-delivery')).toMatchObject({ level: 'unknown', reason: 'timeout' });
    expect(r).toMatchObject({ level: 'unknown', reason: 'timeout' });
  });

  it('a hanging /health probe times out both OTEL signals', async () => {
    const r = await composeHealth(input(), deps({ probeHealth: () => new Promise(() => undefined) }), 50);
    expect(signal(r, 'proxy')).toMatchObject({ level: 'unknown', reason: 'timeout' });
    expect(signal(r, 'otel-delivery')).toMatchObject({ level: 'unknown', reason: 'timeout' });
  });

  it('a hanging scheduler query times out the local-sync job', async () => {
    const settings: SyncSettings = { webhookUrl: WEBHOOK_URL, format: 'json', includeExternal: 'exclude' as SyncSettings['includeExternal'], at: '18:00' };
    const hung = { ...scheduler(), query: () => new Promise<JobState>(() => undefined) } as Scheduler;
    const r = await composeHealth(input({ collection: { kind: 'local', launch: null } }),
      deps({ syncStatus: () => status({ loadSettings: async () => settings, schedulerFor: () => hung }) }), 50);
    expect(r.signals.some((s) => s.signal === 'local-sync' && s.reason === 'timeout')).toBe(true);
  });

  it('a hanging session-state read still answers', async () => {
    const r = await composeHealth(input(), deps({ sessionState: () => new Promise(() => undefined) }), 50);
    expect(r.schema).toBe(1);
    expect(r.scope).toBe('session');
  });

  it('defaults to a 7 s deadline', () => {
    expect(HEALTH_DEADLINE_MS).toBe(7000);
  });
});

describe('composeHealth — local (AC3, AC4)', () => {
  const settings: SyncSettings = {
    webhookUrl: WEBHOOK_URL, git: { repoUrl: GIT_REMOTE } as SyncSettings['git'], format: 'json',
    includeExternal: 'exclude' as SyncSettings['includeExternal'], at: '18:00',
  };
  const local = input({ collection: { kind: 'local', launch: null } });

  it('grades each configured target; a recent send is ok, a partial send is error failed', async () => {
    const log = [
      `2026-12-13T18:00:05.000Z ok sent report.json 1234 target=webhook`,
      `2026-12-13T18:00:06.000Z fail export ${GIT_REMOTE} (sent 3 of 5) target=git`,
    ].join('\n');
    const r = await composeHealth(local, deps({ syncStatus: () => status({ loadSettings: async () => settings, readLog: async () => log }) }));
    expect(r.mode).toBe('local');
    expect(signal(r, 'local-sync', 'webhook')).toMatchObject({ level: 'ok', reason: 'ok' });
    expect(signal(r, 'local-sync', 'git')).toMatchObject({ level: 'error', reason: 'failed', fix: FIX_TABLE.failed });
    expect(r.signals.filter((s) => s.signal === 'local-sync')).toHaveLength(2);
    expect(r).toMatchObject({ level: 'error', reason: 'failed' });
  });

  it('a skipped run is warn', async () => {
    const log = '2026-12-13T18:00:05.000Z skip no-sessions target=webhook';
    const r = await composeHealth(local, deps({
      syncStatus: () => status({ loadSettings: async () => ({ ...settings, git: undefined }), readLog: async () => log }),
    }));
    expect(signal(r, 'local-sync', 'webhook')).toMatchObject({ level: 'warn', reason: 'skipped' });
  });

  it('a local-folder machine with no sync settings is error not_installed', async () => {
    const r = await composeHealth(local, deps({ syncStatus: () => status({ schedulerFor: () => scheduler('disabled', 'absent') }) }));
    expect(r.signals).toEqual([expect.objectContaining({ signal: 'local-sync', level: 'error', reason: 'not_installed' })]);
    expect(r.signals[0].target).toBeUndefined();
  });

  it('a job disabled outside the CLI, confirmed by exists(), is error disabled', async () => {
    const r = await composeHealth(local, deps({
      syncStatus: () => status({ loadSettings: async () => settings, schedulerFor: () => scheduler('disabled', 'present') }),
    }));
    expect(r.signals.find((s) => s.signal === 'local-sync' && !s.target)).toMatchObject({ level: 'error', reason: 'disabled' });
  });

  it('a job the OS could not be asked about is unknown unchecked', async () => {
    const r = await composeHealth(local, deps({
      syncStatus: () => status({ loadSettings: async () => settings, schedulerFor: () => scheduler('unchecked') }),
    }));
    expect(r.signals.find((s) => s.signal === 'local-sync' && !s.target)).toMatchObject({ level: 'unknown', reason: 'unchecked' });
  });

  it('bounds the exists() probe of a disabled job below the deadline', async () => {
    const job = scheduler('disabled', 'present');
    await composeHealth(local, deps({ syncStatus: () => status({ loadSettings: async () => settings, schedulerFor: () => job }) }));
    expect(job.exists).toHaveBeenCalledWith(3000);
  });

  it('bounds the probes of the jobs a refused uninstall kept', async () => {
    const job = scheduler('disabled', 'present');
    const raw = JSON.stringify({ taskName: 'a-sync', taskNames: ['a-sync'] });
    await composeHealth(local, deps({ syncStatus: () => status({ readSettingsRaw: async () => raw, schedulerFor: () => job }) }));
    expect(job.command).toHaveBeenCalledWith(3000);
  });

  it('an enabled job adds no job signal and the proxy is not probed', async () => {
    const readDaemon = vi.fn();
    const r = await composeHealth(local, deps({ readDaemon, syncStatus: () => status({ loadSettings: async () => settings }) }));
    expect(r.signals.every((s) => s.target !== undefined)).toBe(true);
    expect(readDaemon).not.toHaveBeenCalled();
  });
});

describe('composeHealth — not collected and held (AC5, AC6)', () => {
  it('not collected carries no signals and no error level, and probes nothing', async () => {
    const readDaemon = vi.fn();
    const r = await composeHealth(input(), deps({
      readDaemon, sessionState: async () => ({ scope: 'session', state: 'not-collected', reason: 'project_excluded' }),
    }));
    expect(r).toMatchObject({ state: 'not-collected', reason: 'project_excluded', signals: [] });
    expect(r.level).not.toBe('error');
    expect(readDaemon).not.toHaveBeenCalled();
  });

  it('a gate fault (reason other) is not collected at level warn, kept as other by the serializer', async () => {
    const r = await composeHealth(input(), deps({
      sessionState: async () => ({ scope: 'session', state: 'not-collected', reason: 'other' }),
    }));
    expect(r).toMatchObject({ state: 'not-collected', level: 'warn', reason: 'other', signals: [] });
    expect(r.fix).toBeUndefined();
    expect(serializeHealth(r)).toMatchObject({ state: 'not-collected', level: 'warn', reason: 'other' });
  });

  it('a jwt launch (mode none) is not collected', async () => {
    const r = await composeHealth(input({ collection: { kind: 'backend', launch: 'none' } }), deps({
      sessionState: async () => ({ scope: 'session', state: 'not-collected', reason: 'collection_disabled' }),
    }));
    expect(r).toMatchObject({ mode: 'none', state: 'not-collected', reason: 'collection_disabled', signals: [] });
  });

  it('hooks not installed carries the connector fix', async () => {
    const r = await composeHealth(input({ connector: CLAUDE_CODE_OTLP_AGENT_NAME }), deps({
      sessionState: async () => ({ scope: 'session', state: 'not-collected', reason: 'hooks_not_installed', fix: HOOKS_FIX[CLAUDE_CODE_OTLP_AGENT_NAME] }),
    }));
    expect(r.fix).toEqual(HOOKS_FIX[CLAUDE_CODE_OTLP_AGENT_NAME]);
  });

  it('held is at least warn, lists its signals and carries the consent fix', async () => {
    const held: SessionCollectionState = { scope: 'session', state: 'held', reason: 'work_consent_required', fix: WORK_CONSENT_FIX };
    const r = await composeHealth(input(), deps({ sessionState: async () => held }));
    expect(r).toMatchObject({ state: 'held', level: 'warn', reason: 'work_consent_required', fix: WORK_CONSENT_FIX });
    expect(r.signals.map((s) => s.signal)).toEqual(['proxy', 'otel-delivery']);
  });

  it('held with an error signal is error', async () => {
    const held: SessionCollectionState = { scope: 'session', state: 'held', reason: 'work_consent_required', fix: WORK_CONSENT_FIX };
    const r = await composeHealth(input(), deps({ sessionState: async () => held, readDaemon: async () => ({ running: false, state: null }) }));
    expect(r).toMatchObject({ state: 'held', level: 'error', reason: 'work_consent_required' });
  });

  it('machine scope without a session id', async () => {
    const r = await composeHealth(input({ sessionId: undefined }), deps({ sessionState: async () => ({ scope: 'machine', state: 'collected', reason: 'ok' }) }));
    expect(r.scope).toBe('machine');
  });

  it('a session-state read that throws answers at the scope of the session id', async () => {
    const r = await composeHealth(input({ sessionId: undefined }), deps({ sessionState: async () => { throw new Error('boom'); } }));
    expect(r.scope).toBe('machine');
    expect(r.schema).toBe(1);
  });

  it('a session-state read that throws is never ok: at least unknown, reason other', async () => {
    const r = await composeHealth(input(), deps({ sessionState: async () => { throw new Error('boom'); } }));
    expect(r.signals.map((s) => s.level)).toEqual(['ok', 'ok']);
    expect(r).toMatchObject({ level: 'unknown', reason: 'other' });
  });

  it('a session-state read that throws keeps a worse signal as the top level', async () => {
    const r = await composeHealth(input(), deps({
      sessionState: async () => { throw new Error('boom'); }, readDaemon: async () => ({ running: false, state: null }),
    }));
    expect(r).toMatchObject({ level: 'error', reason: 'down' });
  });

  it('a session-state read that runs out the deadline is unknown, reason timeout', async () => {
    const r = await composeHealth(input(), deps({ sessionState: () => new Promise(() => undefined) }), 50);
    expect(r).toMatchObject({ level: 'unknown', reason: 'timeout' });
  });

  it('machine scope: hooks_not_installed keeps its connect fix through the serializer (AC1)', async () => {
    const r = await composeHealth(input({ sessionId: undefined }), deps({
      sessionState: async () => ({
        scope: 'machine', state: 'not-collected', reason: 'hooks_not_installed',
        fix: HOOKS_FIX[CLAUDE_CODE_OTLP_AGENT_NAME], connector: CLAUDE_CODE_OTLP_AGENT_NAME,
      }),
    }));
    const out = serializeHealth(r);
    expect(out).toMatchObject({ scope: 'machine', reason: 'hooks_not_installed', fix: HOOKS_FIX[CLAUDE_CODE_OTLP_AGENT_NAME] });
    expect(out).not.toHaveProperty('connector');
  });
});

describe('composeHealth — no secrets (AC7)', () => {
  const SECRETS = [GATEWAY_KEY, INTAKE_KEY, WEBHOOK_URL, 'test-git-password', GIT_REMOTE, BACKEND_DETAIL, HOLD_CODE, LOGIN_URL, 'hooks.example.com', 'git.example.com'];
  const VOCAB = new Set<string>([...TOP_REASONS, ...PROXY_REASONS, ...DELIVERY_REASONS_CONTRACT, ...LOCAL_SYNC_REASONS]);
  const FIXES = [...Object.values(FIX_TABLE), ...Object.values(HOOKS_FIX)].map((f) => JSON.stringify(f));

  function assertClean(r: HealthResult): void {
    const out = serializeHealth(r, CLAUDE_CODE_OTLP_AGENT_NAME);
    const json = JSON.stringify(out);
    for (const secret of SECRETS) expect(json).not.toContain(secret);
    for (const item of [out, ...out.signals]) {
      expect(VOCAB.has(item.reason)).toBe(true);
      if (item.fix) expect(FIXES).toContain(JSON.stringify(item.fix));
    }
  }

  it('OTEL: the gateway key, intake key, backend detail, hold code and a stored login URL never reach the output', async () => {
    const env = { CODEMIE_SESSION_ANALYTICS_KEY: INTAKE_KEY, CODEMIE_GATEWAY_KEY: GATEWAY_KEY };
    const r = await composeHealth(input({ env }), deps({
      sessionState: async () => ({ scope: 'session', state: 'held', reason: HOLD_CODE as never, fix: { text: LOGIN_URL, command: `open ${LOGIN_URL}` } }),
      probeHealth: async () => ({ status: 200, body: { pid: STATE.pid, detail: BACKEND_DETAIL, analytics: { credentials: 'ok' } } }),
      deliveryHealth: async () => ({
        status: 'unhealthy', reason: 'send_failed', heldByReason: { [HOLD_CODE]: 10 },
        sendFailure: { detail: BACKEND_DETAIL } as unknown as DeliveryHealth['sendFailure'],
      }),
    }));
    assertClean(r);
  });

  it('OTEL: a failure message naming the key never reaches the output', async () => {
    const r = await composeHealth(input(), deps({
      probeHealth: async () => { throw new Error(`refused with key ${GATEWAY_KEY} at ${LOGIN_URL}`); },
    }));
    assertClean(r);
  });

  it('local: the webhook URL and a git remote with credentials never reach the output', async () => {
    const settings: SyncSettings = {
      webhookUrl: WEBHOOK_URL, git: { repoUrl: GIT_REMOTE } as SyncSettings['git'], format: 'json',
      includeExternal: 'exclude' as SyncSettings['includeExternal'], at: '18:00',
    };
    const log = `2026-12-13T18:00:06.000Z fail push ${GIT_REMOTE} ${BACKEND_DETAIL} target=git\n2026-12-13T18:00:06.000Z fail send ${WEBHOOK_URL} target=webhook`;
    const r = await composeHealth(input({ collection: { kind: 'local', launch: null } }), deps({
      syncStatus: () => status({ loadSettings: async () => settings, readLog: async () => log, schedulerFor: () => scheduler('disabled', 'present') }),
    }));
    assertClean(r);
  });
});

describe('composeHealth — a personal-subscription session the background daemon holds', () => {
  const stateDeps = (state: 'waiting_consent' | 'not_sent'): SessionStateDeps => ({
    gate: async () => ({ tracked: true }),
    isConnected: async () => true,
    connectedConnectors: async () => [CLAUDE_CODE_OTLP_AGENT_NAME],
    stopReason: async () => undefined,
    sessionRecord: async () => undefined,
    consentFor: async () => ({ kind: 'none' as const }),
    agentSessionId: async () => 'agent-sess-1',
    daemonSessionLine: async () => (state === 'waiting_consent' ? { state, reason: 'work_consent_required' } : { state }),
  });
  const launch = (state: 'waiting_consent' | 'not_sent') =>
    composeHealth(
      input({ env: { CODEMIE_PROVIDER: 'anthropic-subscription' }, connector: CLAUDE_CODE_OTLP_AGENT_NAME }),
      deps({ sessionState: (i) => sessionCollectionState(i, stateDeps(state)) })
    );

  it('is held, warn, work_consent_required with the consent fix', async () => {
    expect(await launch('waiting_consent')).toMatchObject({
      scope: 'session', state: 'held', level: 'warn', reason: 'work_consent_required', fix: WORK_CONSENT_FIX,
    });
  });
  it('is collected when the daemon does not hold it', async () => {
    expect(await launch('not_sent')).toMatchObject({ scope: 'session', state: 'collected', level: 'ok', reason: 'ok' });
  });
});
