/**
 * The start pass over other sessions' records, the own-record step and nextRecordStart.
 *
 * Seams: `reconcileOtherSessions` / `finalizeOwnRecord` / `nextRecordStart` over a temp
 * sessions dir (CODEMIE_HOME per test); the hook pipeline (processEvent, deliverSession) is the
 * boundary and is stubbed, the file renames are real.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, readdirSync, utimesSync, symlinkSync } from 'fs';
import * as fsPromises from 'fs/promises';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import type { Session } from '../types.js';
import type { BaseHookEvent } from '../../types.js';
import type { HookProcessingConfig } from '@/cli/commands/hook.js';
import { boundedRequest, noteAwaitingDestination, noteSendAttempt } from '@/providers/plugins/sso/session/bounded-request.js';
import { processStartedAt } from '@/utils/processes.js';
import { logger } from '@/utils/logger.js';
import { onFakeClock } from '../../../../../tests/helpers/fake-clock.js';

vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return { ...actual, appendFile: vi.fn(actual.appendFile), readFile: vi.fn(actual.readFile), stat: vi.fn(actual.stat), writeFile: vi.fn(actual.writeFile) };
});

vi.mock('@/utils/logger.js', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    success: vi.fn(),
    setAgentName: vi.fn(),
    setSessionId: vi.fn(),
    setProfileName: vi.fn(),
    runWithContext: (_ctx: unknown, fn: () => unknown) => fn(),
  },
}));

vi.mock('@/providers/plugins/sso/auth/index.js', async (importOriginal) => {
  const { toSSOAuth } = await import('@/providers/plugins/sso/auth/selection.js');
  return {
    ...(await importOriginal<typeof import('@/providers/plugins/sso/auth/index.js')>()),
    resolveAnalyticsSSOAuth: vi.fn(async () =>
      toSSOAuth({ type: 'cookie', record: { cookies: { session: 'abc' }, apiUrl: 'https://codemie.example.com/code-assistant-api' } }, 'https://codemie.example.com')),
  };
});

/** The legacy gate as the start pass sees it: the real one unless a test names the native ids that wait on the backend. */
const gate = vi.hoisted(() => ({ waiting: new Set<string>() }));
vi.mock('../legacy-metrics-gate.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../legacy-metrics-gate.js')>();
  return {
    ...actual,
    legacyMetricsVerdict: vi.fn(async (session: Parameters<typeof actual.legacyMetricsVerdict>[0]) =>
      gate.waiting.has(session.correlation?.agentSessionId ?? '')
        ? { publish: false, reason: 'destination-unconfirmed', transient: true } as const
        : actual.legacyMetricsVerdict(session)),
  };
});

const {
  reconcileOtherSessions,
  finalizeOwnRecord,
  LEGACY_IDLE_MS,
  ABANDON_WAIT_MS,
} = await import('../stale-session-reconciliation.js');
const { leaveQueue } = await import('../delivery-budget.js');
const { nextRecordStart, nextRecordStarts } = await import('../next-record-start.js');
const { noticeDeliveryAtExit } = await import('../exit-notice.js');
const { processEvent } = await import('@/cli/commands/hook.js');

const HOUR = 60 * 60 * 1000;
const DEAD_PID = 999_999;
const HOST = 'https://codemie.example.com';

/** A record that has failed for 25 h over 3 real attempts: its next counted failure spends the budget. */
function spentBudget(): Partial<Session> {
  return { deliveryFailingSince: Date.now() - 25 * HOUR, deliveryRealAttempts: 3 };
}

/** A record past the evidence retention (90 days): the one budget that may close a record before its attempt sends anything. */
function pastRetention(): Partial<Session> {
  return { startTime: Date.now() - 100 * 24 * HOUR };
}

/** A pipeline whose attempt meets a server's JSON 404 (a counted failure) and fails. */
async function countedFailure(_event: BaseHookEvent, config: HookProcessingConfig): Promise<void> {
  const request = boundedRequest(1000, { abortSignal: config.abortSignal });
  request.noteAnswer(404, true, false);
  request.dispose();
  throw new Error('server refused');
}

let home: string;
let sessionsDir: string;
const previousHome = process.env.CODEMIE_HOME;

/** This launch: same host, a send path through the proxy. */
const launchEnv: NodeJS.ProcessEnv = {
  CODEMIE_URL: HOST,
  CODEMIE_BASE_URL: 'http://127.0.0.1:4000',
  CODEMIE_TARGET_API_URL: 'https://codemie.example.com/code-assistant-api',
  CODEMIE_PROFILE_NAME: 'work',
  CODEMIE_CLI_VERSION: '9.9.9',
};

let uuidCounter = 0;
function uuid(): string {
  uuidCounter += 1;
  return `00000000-0000-4000-8000-${String(uuidCounter).padStart(12, '0')}`;
}

function record(overrides: Partial<Session> = {}): Session {
  return {
    sessionId: uuid(),
    agentName: 'claude',
    provider: 'ai-run-sso',
    startTime: Date.now() - HOUR,
    workingDirectory: '/repo',
    status: 'active',
    activeDurationMs: 0,
    codemieUrl: HOST,
    ownerPid: DEAD_PID,
    ownerStartedAt: Date.now() - 2 * HOUR,
    correlation: { status: 'matched', retryCount: 0, agentSessionId: 'native-1' },
    ...overrides,
  };
}

function save(session: Session, name = `${session.sessionId}.json`): string {
  const path = join(sessionsDir, name);
  writeFileSync(path, JSON.stringify(session));
  return path;
}

function load(sessionId: string, prefix = ''): Session {
  return JSON.parse(readFileSync(join(sessionsDir, `${prefix}${sessionId}.json`), 'utf-8')) as Session;
}

function pipeline(overrides: {
  processEvent?: (event: BaseHookEvent, config: HookProcessingConfig) => Promise<void>;
  deliverSession?: (sessionId: string, config: HookProcessingConfig) => Promise<void>;
} = {}) {
  return {
    processEvent: vi.fn(overrides.processEvent ?? (async () => {})),
    deliverSession: vi.fn(overrides.deliverSession ?? (async () => {})),
  };
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'codemie-reconcile-'));
  process.env.CODEMIE_HOME = home;
  sessionsDir = join(home, 'sessions');
  mkdirSync(sessionsDir, { recursive: true });
  vi.mocked(fsPromises.readFile).mockClear();
  vi.mocked(fsPromises.stat).mockClear();
  gate.waiting.clear();
  vi.stubEnv('CODEMIE_EVIDENCE_RECORD_IDLE_DAYS', '90');
});

afterEach(() => {
  vi.unstubAllEnvs();
  if (previousHome === undefined) delete process.env.CODEMIE_HOME;
  else process.env.CODEMIE_HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
});

describe('reconcileOtherSessions', () => {
  it('finalizes a stranded claude record once, as its own agent with its native id and this launch URL', async () => {
    const stranded = save(record({ correlation: { status: 'matched', retryCount: 0, agentSessionId: 'claude-native-7' } }));
    const id = JSON.parse(readFileSync(stranded, 'utf-8')).sessionId as string;
    const hook = pipeline();

    await reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: hook }).done;

    expect(hook.processEvent).toHaveBeenCalledTimes(1);
    const [event, config] = hook.processEvent.mock.calls[0];
    expect(event).toMatchObject({
      hook_event_name: 'SessionEnd',
      session_id: 'claude-native-7',
      reason: 'interrupted',
      endTimeFromActivity: true,
      cwd: '/repo',
    });
    expect(config).toMatchObject({ agentName: 'claude', sessionId: id, ssoUrl: HOST, apiBaseUrl: 'http://127.0.0.1:4000' });
    // The synthetic end went through: the attempt is given back and no clock started
    expect(load(id).deliveryRealAttempts).toBe(0);
    expect(load(id).deliveryFailingSince).toBeUndefined();
    expect(existsSync(join(home, 'sessions', `${id}.reconcile.lock`))).toBe(false);
  });

  it('leaves a record whose owner is alive byte-identical', async () => {
    const live = record({ ownerPid: process.pid, ownerStartedAt: processStartedAt() });
    const path = save(live);
    const before = readFileSync(path, 'utf-8');
    const hook = pipeline();

    await reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: hook }).done;

    expect(hook.processEvent).not.toHaveBeenCalled();
    expect(readFileSync(path, 'utf-8')).toBe(before);
  });

  // The start time comes from the real `ps`; Windows has none and isOwnerAlive is pid-only there by design
  it.skipIf(process.platform === 'win32')('finalizes a record whose pid is alive but belongs to a process with another start time', async () => {
    const reused = record({ ownerPid: process.pid, ownerStartedAt: Date.now() - 10 * 24 * HOUR });
    save(reused);
    const hook = pipeline();

    await reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: hook }).done;

    expect(hook.processEvent).toHaveBeenCalledTimes(1);
  });

  it('closes a Claude Desktop record of a dead daemon locally, keeps it as {id}.json, sends nothing', async () => {
    const start = Date.now() - 5 * HOUR;
    const desktop = record({
      agentName: 'claude-desktop',
      startTime: start,
      runtimeCheckpoint: { externalSessionId: 'x', transcriptPath: '/t', lastDiscoveredAt: start + 1000, lastSeenActivityAt: start + 60_000 },
    });
    save(desktop);
    const hook = pipeline();

    await reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: hook }).done;

    expect(hook.processEvent).not.toHaveBeenCalled();
    expect(hook.deliverSession).not.toHaveBeenCalled();
    const closed = load(desktop.sessionId);
    expect(closed).toMatchObject({ status: 'completed', reason: 'desktop-daemon-gone', endTime: start + 60_000, ownerPid: DEAD_PID });
  });

  it('closes a Claude Desktop record of a dead daemon at its last activity, not its later last discovery', async () => {
    const start = Date.now() - 5 * HOUR;
    const desktop = record({
      agentName: 'claude-desktop',
      startTime: start,
      runtimeCheckpoint: { externalSessionId: 'x', transcriptPath: '/t', lastDiscoveredAt: start + 70_000, lastSeenActivityAt: start + 60_000 },
    });
    save(desktop);
    const hook = pipeline();

    await reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: hook }).done;

    expect(hook.processEvent).not.toHaveBeenCalled();
    expect(hook.deliverSession).not.toHaveBeenCalled();
    expect(load(desktop.sessionId)).toMatchObject({ status: 'completed', reason: 'desktop-daemon-gone', endTime: start + 60_000 });
  });

  it('closes a Claude Desktop record without startTime of a dead daemon with a finite endTime', async () => {
    const start = Date.now() - 5 * HOUR;
    const desktop = record({
      agentName: 'claude-desktop',
      runtimeCheckpoint: { externalSessionId: 'x', transcriptPath: '/t', lastDiscoveredAt: start + 1000, lastSeenActivityAt: start + 60_000 },
    });
    delete (desktop as Partial<Session>).startTime;
    save(desktop);

    await reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: pipeline() }).done;

    expect(load(desktop.sessionId)).toMatchObject({ status: 'completed', reason: 'desktop-daemon-gone', endTime: start + 60_000 });
  });

  it('delivers an undelivered record of this host once, with deliveryRealAttempts 1 saved before the call', async () => {
    const undelivered = record({ status: 'completed', endTime: Date.now() - HOUR / 2 });
    save(undelivered);
    let attemptsSeenByDelivery: number | undefined;
    const hook = pipeline({
      deliverSession: async (sessionId) => {
        attemptsSeenByDelivery = load(sessionId).deliveryRealAttempts;
      },
    });

    await reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: hook }).done;

    expect(hook.deliverSession).toHaveBeenCalledTimes(1);
    expect(attemptsSeenByDelivery).toBe(1);
  });

  it('gives back the attempt whose end metric was refused at the connection or timed out, and starts the failing clock', async () => {
    const refused = record({
      status: 'completed', endTime: Date.now() - HOUR / 2, deliveryRealAttempts: 1, startTime: Date.now() - HOUR,
      correlation: { status: 'matched', retryCount: 0, agentSessionId: 'native-refused' },
    });
    const timedOut = record({
      status: 'completed', endTime: Date.now() - HOUR / 2, deliveryRealAttempts: 1, startTime: Date.now() - 2 * HOUR,
      correlation: { status: 'matched', retryCount: 0, agentSessionId: 'native-timeout' },
    });
    save(refused);
    save(timedOut);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      throw String(init?.body).includes('native-refused')
        ? new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) })
        : new DOMException('This operation was aborted', 'AbortError');
    });
    try {
      await onFakeClock(() => reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: { processEvent } }).done);
    } finally {
      fetchSpy.mockRestore();
    }

    for (const id of [refused.sessionId, timedOut.sessionId]) {
      expect(load(id).deliveryRealAttempts).toBe(1);
      expect(load(id).deliveryFailingSince).toBeTypeOf('number');
    }
  });

  it('gives back the attempt whose legacy metrics wait for the destination confirmation, within the evidence retention', async () => {
    const DAY = 24 * HOUR;
    const recent = record({ status: 'completed', endTime: Date.now() - HOUR, startTime: Date.now() - 2 * HOUR, deliveryRealAttempts: 2 });
    const expired = record({ status: 'completed', endTime: Date.now() - 91 * DAY, startTime: Date.now() - 92 * DAY, deliveryRealAttempts: 2 });
    save(recent);
    save(expired);
    // What the end-metric / metrics-sync senders do on a destination-unconfirmed verdict: nothing sent, the signal flagged
    const hook = pipeline({ deliverSession: async (_id, config) => noteAwaitingDestination(config.abortSignal) });

    await reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: hook }).done;

    expect(hook.deliverSession).toHaveBeenCalledTimes(2);
    expect(load(recent.sessionId).deliveryRealAttempts).toBe(2);
    expect(load(recent.sessionId).deliveryFailingSince).toBeUndefined();
    // Past the retention the marker can no longer appear: the record is dropped in the end
    expect(load(expired.sessionId, 'completed_')).toMatchObject({ droppedReason: 'retention expired' });
  });

  it('gives back the attempt whose request met a failing server, within the evidence retention', async () => {
    const DAY = 24 * HOUR;
    const recent = record({ status: 'completed', endTime: Date.now() - HOUR, startTime: Date.now() - 2 * HOUR, deliveryRealAttempts: 2 });
    const expired = record({ status: 'completed', endTime: Date.now() - 91 * DAY, startTime: Date.now() - 92 * DAY, deliveryRealAttempts: 2 });
    save(recent);
    save(expired);
    // What the API clients do on an answer of a failing server: a JSON 503 noted on the attempt's signal
    const hook = pipeline({
      deliverSession: async (_id, config) => {
        const request = boundedRequest(30_000, { abortSignal: config.abortSignal });
        request.noteAnswer(503, true, false);
        request.dispose();
      },
    });

    await reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: hook }).done;

    expect(hook.deliverSession).toHaveBeenCalledTimes(2);
    expect(load(recent.sessionId).deliveryRealAttempts).toBe(2);
    expect(load(recent.sessionId).deliveryFailingSince).toBeTypeOf('number');
    // Past the retention a server that answers so for good no longer holds the record: it is dropped in the end
    expect(load(expired.sessionId, 'completed_')).toMatchObject({ droppedReason: 'retention expired' });
  });

  it('records whose legacy metrics wait for the destination never hold the cap from an older ready record', async () => {
    const waiting = Array.from({ length: 5 }, (_, i) => record({
      status: 'completed', provider: 'anthropic-subscription', startTime: Date.now() - (i + 1) * HOUR,
      correlation: { status: 'matched', retryCount: 0, agentSessionId: `native-waiting-${i}` },
    }));
    waiting.forEach((r) => { save(r); gate.waiting.add(r.correlation!.agentSessionId!); });
    const ready = record({ status: 'completed', provider: 'anthropic-subscription', startTime: Date.now() - 10 * HOUR });
    save(ready);
    const hook = pipeline();

    await reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: hook }).done;

    const handled = hook.deliverSession.mock.calls.map(([sessionId]) => sessionId);
    // The ready one first; the waiting ones keep the slots left over, newest first
    expect(handled).toEqual([ready.sessionId, ...waiting.slice(0, 4).map((r) => r.sessionId)]);
  });

  it('leaves a completed record of a live owner untouched; one of a dead owner is delivered once', async () => {
    const ownedPath = save(record({ status: 'completed', ownerPid: process.pid, ownerStartedAt: processStartedAt() }));
    const before = readFileSync(ownedPath, 'utf-8');
    const orphan = record({ status: 'completed' });
    save(orphan);
    const hook = pipeline();

    await reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: hook }).done;

    expect(hook.deliverSession.mock.calls.map(([sessionId]) => sessionId)).toEqual([orphan.sessionId]);
    expect(readFileSync(ownedPath, 'utf-8')).toBe(before);
  });

  it('leaves an undelivered record of another host untouched', async () => {
    const path = save(record({ status: 'completed', codemieUrl: 'https://other.example.com' }));
    const before = readFileSync(path, 'utf-8');
    const hook = pipeline();

    await reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: hook }).done;

    expect(hook.deliverSession).not.toHaveBeenCalled();
    expect(readFileSync(path, 'utf-8')).toBe(before);
  });

  it('finalizes a stranded record of another host locally: no URL in its config', async () => {
    save(record({ codemieUrl: 'https://other.example.com' }));
    const hook = pipeline();

    await reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: hook }).done;

    expect(hook.processEvent).toHaveBeenCalledTimes(1);
    const config = hook.processEvent.mock.calls[0][1];
    expect(config.localOnly).toBe(true);
    expect(config.ssoUrl).toBeUndefined();
  });

  it('renames a completed record without codemieUrl, sending nothing', async () => {
    const plain = record({ status: 'completed', codemieUrl: undefined });
    save(plain);
    const hook = pipeline();

    await reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: hook }).done;

    expect(hook.processEvent).not.toHaveBeenCalled();
    expect(hook.deliverSession).not.toHaveBeenCalled();
    expect(existsSync(join(sessionsDir, `${plain.sessionId}.json`))).toBe(false);
    expect(existsSync(join(sessionsDir, `completed_${plain.sessionId}.json`))).toBe(true);
  });

  it('finalizes a legacy record idle 73 h locally and renames it; one idle 71 h stays untouched', async () => {
    const old = record({ ownerPid: undefined, ownerStartedAt: undefined, startTime: Date.now() - 73 * HOUR });
    const young = record({ ownerPid: undefined, ownerStartedAt: undefined, startTime: Date.now() - 71 * HOUR });
    save(old);
    const youngPath = save(young);
    const youngBefore = readFileSync(youngPath, 'utf-8');
    const hook = pipeline();

    await reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: hook }).done;

    expect(LEGACY_IDLE_MS).toBe(72 * HOUR);
    expect(hook.processEvent).toHaveBeenCalledTimes(1);
    const [event, config] = hook.processEvent.mock.calls[0];
    expect(event.session_id).toBe('native-1');
    expect(config).toMatchObject({ sessionId: old.sessionId, localOnly: true });
    expect(config.ssoUrl).toBeUndefined();
    expect(hook.deliverSession).not.toHaveBeenCalled();
    expect(existsSync(join(sessionsDir, `completed_${old.sessionId}.json`))).toBe(true);
    expect(readFileSync(youngPath, 'utf-8')).toBe(youngBefore);
  });

  it('handles at most 5 of 7 candidates, newest first', async () => {
    const records = Array.from({ length: 7 }, (_, i) => record({ startTime: Date.now() - (i + 1) * HOUR }));
    records.forEach((r) => save(r));
    const hook = pipeline();

    await reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: hook }).done;

    const handled = hook.processEvent.mock.calls.map(([, config]) => config.sessionId);
    expect(handled).toEqual(records.slice(0, 5).map((r) => r.sessionId));
    expect(load(records[5].sessionId).deliveryRealAttempts).toBeUndefined();
    expect(load(records[6].sessionId).deliveryRealAttempts).toBeUndefined();
  });

  it('a launch with no send path (CODEMIE_BASE_URL an upstream LLM host, no proxy) spends no slot on undelivered records: an older stranded one is finalized locally', async () => {
    const undelivered = Array.from({ length: 5 }, (_, i) => record({ status: 'completed', startTime: Date.now() - (i + 1) * HOUR }));
    undelivered.forEach((r) => save(r));
    const stranded = record({ startTime: Date.now() - 10 * HOUR });
    save(stranded);
    const hook = pipeline();
    const noProxy = { CODEMIE_URL: HOST, CODEMIE_BASE_URL: 'https://litellm.example.com' };

    await reconcileOtherSessions({ env: noProxy, ownSessionId: 'own', pipeline: hook }).done;

    expect(hook.deliverSession).not.toHaveBeenCalled();
    expect(hook.processEvent.mock.calls.map(([, config]) => [config.sessionId, config.localOnly])).toEqual([[stranded.sessionId, true]]);
    expect(undelivered.map((r) => load(r.sessionId).deliveryRealAttempts)).toEqual([undefined, undefined, undefined, undefined, undefined]);
  });

  it('a stranded record whose transcript was deleted ends at its latest delta, is delivered and renamed', async () => {
    const start = Date.parse('2026-10-01T10:00:00Z');
    const stranded = record({
      startTime: start,
      correlation: { status: 'matched', retryCount: 0, agentSessionId: 'native-9', agentSessionFile: join(home, 'deleted.jsonl') },
    });
    save(stranded);
    const deltas = [start + 60_000, start + 300_000].map((timestamp, i) => JSON.stringify({
      recordId: `rec-${i}`, sessionId: stranded.sessionId, timestamp, syncStatus: 'synced', syncAttempts: 1,
    }));
    writeFileSync(join(sessionsDir, `${stranded.sessionId}_metrics.jsonl`), `${deltas.join('\n')}\n`);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify({ success: true, message: 'ok' }), { status: 200, headers: { 'content-type': 'application/json' } }));
    try {
      await reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: { processEvent } }).done;
    } finally {
      fetchSpy.mockRestore();
    }

    expect(existsSync(join(sessionsDir, `${stranded.sessionId}.json`))).toBe(false);
    expect(load(stranded.sessionId, 'completed_')).toMatchObject({ status: 'completed', reason: 'interrupted', endTime: start + 300_000 });
  });

  it('a killed copilot-cli run with no transcript ends uncorrelated: completed, failed correlation under its CodeMie id', async () => {
    const resumed = 'abababab-abab-4bab-8bab-abababababab';
    const killed = record({ agentName: 'copilot-cli', correlation: { status: 'matched', retryCount: 0, agentSessionId: resumed } });
    save(killed);
    const previousCopilotHome = process.env.COPILOT_HOME;
    process.env.COPILOT_HOME = join(home, 'copilot');
    const hook = { processEvent: vi.fn(processEvent) };
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify({ success: true, message: 'ok' }), { status: 200, headers: { 'content-type': 'application/json' } }));
    try {
      await reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: hook }).done;
    } finally {
      fetchSpy.mockRestore();
      if (previousCopilotHome === undefined) delete process.env.COPILOT_HOME;
      else process.env.COPILOT_HOME = previousCopilotHome;
    }

    const ended = load(killed.sessionId, 'completed_');
    expect(ended).toMatchObject({ status: 'completed', correlation: { status: 'failed', agentSessionId: killed.sessionId } });
    expect(ended.correlation.agentSessionFile).toBeUndefined();
    expect(hook.processEvent.mock.calls[0][0]).toMatchObject({ session_id: killed.sessionId, transcript_path: '' });
  });

  it('a copilot-cli record with its retry budget spent whose attempt fails with a counted answer: its named transcript exists, it keeps its correlation, ends under the native id and is marked dropped', async () => {
    const native = 'cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd';
    const transcript = join(home, 'events.jsonl');
    writeFileSync(transcript, '{}\n');
    const exhausted = record({
      agentName: 'copilot-cli', ...spentBudget(),
      correlation: { status: 'matched', retryCount: 0, agentSessionId: native, agentSessionFile: transcript },
    });
    save(exhausted);
    const hook = pipeline({ processEvent: countedFailure });

    await reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: hook }).done;

    expect(load(exhausted.sessionId, 'completed_').correlation).toEqual({ status: 'matched', retryCount: 0, agentSessionId: native, agentSessionFile: transcript });
    expect(load(exhausted.sessionId, 'completed_')).toMatchObject({ droppedReason: 'retry budget exhausted' });
    expect(load(exhausted.sessionId, 'completed_').droppedAt).toBeTypeOf('number');
    // No drop is decided before the send: the transcript is flushed
    expect(hook.processEvent.mock.calls[0][0]).toMatchObject({ session_id: native, transcript_path: transcript });
  });

  it.each([
    ['another host, past its budget', { ...spentBudget(), codemieUrl: 'https://other.example.com' }],
    ['a regular attempt', { deliveryRealAttempts: 2 }],
  ])('a copilot-cli record whose transcript exists is not marked dropped on %s', async (_case, overrides) => {
    const transcript = join(home, 'events.jsonl');
    writeFileSync(transcript, '{}\n');
    const unmarked = record({
      agentName: 'copilot-cli',
      correlation: { status: 'matched', retryCount: 0, agentSessionId: 'cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd', agentSessionFile: transcript },
      ...overrides,
    });
    save(unmarked);
    const hook = pipeline();

    await reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: hook }).done;

    expect(hook.processEvent).toHaveBeenCalledTimes(1);
    expect(load(unmarked.sessionId).droppedAt).toBeUndefined();
  });

  it.each([
    ['its end metric unsent', {}],
    ['its end metric sent', { endMetricSentAt: 1 }],
  ])('an exhausted copilot-cli record whose close throws, %s, is counted once as dropped', async (_case, overrides) => {
    const transcript = join(home, 'events.jsonl');
    writeFileSync(transcript, '{}\n');
    const failing = record({
      agentName: 'copilot-cli', ...spentBudget(),
      correlation: { status: 'matched', retryCount: 0, agentSessionId: 'cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd', agentSessionFile: transcript },
      ...overrides,
    });
    save(failing);
    const hook = pipeline({ processEvent: countedFailure });
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    const startedAt = Date.now();

    await reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: hook }).done;
    await noticeDeliveryAtExit('own', startedAt, true);

    expect(load(failing.sessionId, 'completed_').droppedAt).toBeGreaterThanOrEqual(startedAt);
    expect(stderr.mock.calls.flat().join()).toContain('analytics of these sessions were dropped: copilot-cli');
    stderr.mockRestore();
  });

  it('a stranded record of another agent ends interrupted whatever reason it holds', async () => {
    save(record({ reason: 'exit' }));
    const hook = pipeline();

    await reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: hook }).done;

    expect(hook.processEvent.mock.calls[0][0]).toMatchObject({ reason: 'interrupted' });
  });

  it('an exhausted copilot-cli record whose named transcript is gone ends uncorrelated under its CodeMie id', async () => {
    const exhausted = record({
      agentName: 'copilot-cli', ...spentBudget(),
      correlation: { status: 'matched', retryCount: 0, agentSessionId: 'cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd', agentSessionFile: join(home, 'gone.jsonl') },
    });
    save(exhausted);
    const hook = pipeline();

    await reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: hook }).done;

    expect(load(exhausted.sessionId).correlation).toMatchObject({ status: 'failed', agentSessionId: exhausted.sessionId });
    expect(load(exhausted.sessionId).droppedAt).toBeUndefined();
    expect(hook.processEvent.mock.calls[0][0]).toMatchObject({ session_id: exhausted.sessionId, transcript_path: '' });
  });

  it('a record past the evidence retention of another agent whose adapter can locate its transcript stores nothing: correlation unchanged', async () => {
    const exhausted = record({
      agentName: 'pi', ...pastRetention(),
      correlation: { status: 'matched', retryCount: 0, agentSessionId: 'native-pi' },
    });
    save(exhausted);
    const transcript = join(home, 'pi-session.jsonl');
    writeFileSync(transcript, '{}\n');
    writeFileSync(join(sessionsDir, `${exhausted.sessionId}_pi-run.jsonl`), `${JSON.stringify({ t: 'session', file: transcript })}\n`);
    const hook = pipeline();

    await reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: hook }).done;

    expect(load(exhausted.sessionId).correlation).toEqual({ status: 'matched', retryCount: 0, agentSessionId: 'native-pi' });
    expect(load(exhausted.sessionId).droppedAt).toBeUndefined();
    expect(hook.processEvent.mock.calls[0][0]).toMatchObject({ session_id: 'native-pi', transcript_path: '' });
  });

  describe('a resumed copilot-cli record past the evidence retention naming no transcript', () => {
    const resumed = 'efefefef-efef-4fef-8fef-efefefefefef';
    const exhaustedRecord = () => record({
      agentName: 'copilot-cli', ...pastRetention(),
      correlation: { status: 'matched', retryCount: 0, agentSessionId: resumed },
    });
    const finalize = async () => {
      const previousCopilotHome = process.env.COPILOT_HOME;
      process.env.COPILOT_HOME = join(home, 'copilot');
      const hook = { processEvent: vi.fn(processEvent) };
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
        new Response(JSON.stringify({ success: true, message: 'ok' }), { status: 200, headers: { 'content-type': 'application/json' } }));
      try {
        await reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: hook }).done;
        const sent = fetchSpy.mock.calls.map(([url, init]) => ({ url: String(url), body: String(init?.body ?? '') }));
        return { event: hook.processEvent.mock.calls[0][0], sent };
      } finally {
        fetchSpy.mockRestore();
        if (previousCopilotHome === undefined) delete process.env.COPILOT_HOME;
        else process.env.COPILOT_HOME = previousCopilotHome;
      }
    };

    it('stores the transcript it locates, ends under the resumed id, sends nothing of the transcript', async () => {
      const killed = exhaustedRecord();
      save(killed);
      const transcript = join(home, 'copilot', 'session-state', resumed, 'events.jsonl');
      mkdirSync(join(home, 'copilot', 'session-state', resumed), { recursive: true });
      const at = new Date(killed.startTime + 1000).toISOString();
      writeFileSync(transcript, `${JSON.stringify({ type: 'user.message', timestamp: at, data: { text: 'TRANSCRIPT_BODY' } })}\n${JSON.stringify({ type: 'assistant.message', timestamp: at, data: { model: 'gpt-5.5', outputTokens: 5 } })}\n`);

      const { event, sent } = await finalize();

      // The record may send its end metric; nothing of the transcript: no conversation, no metric delta
      expect(sent.map(({ url, body }) => [url, JSON.parse(body).name])).toEqual([['http://127.0.0.1:4000/v1/metrics', 'codemie_cli_session_total']]);
      expect(sent[0].body).not.toContain('TRANSCRIPT_BODY');
      expect(load(killed.sessionId, 'completed_').correlation).toEqual({ status: 'matched', retryCount: 0, agentSessionId: resumed, agentSessionFile: transcript });
      expect(event).toMatchObject({ session_id: resumed, transcript_path: '' });
      expect(event).not.toHaveProperty('transcript_paths');
      expect(readdirSync(sessionsDir).filter((name) => name.endsWith('_metrics.jsonl') || name.endsWith('_conversation.jsonl'))).toEqual([]);
    });

    it('with no events.jsonl ends uncorrelated under its CodeMie id', async () => {
      const killed = exhaustedRecord();
      save(killed);

      const { event } = await finalize();

      const ended = load(killed.sessionId, 'completed_');
      expect(ended.correlation).toMatchObject({ status: 'failed', agentSessionId: killed.sessionId });
      expect(ended.correlation.agentSessionFile).toBeUndefined();
      expect(event).toMatchObject({ session_id: killed.sessionId, transcript_path: '' });
    });
  });

  it('skips a record whose reconcile lock another live process holds', async () => {
    const locked = record();
    const path = save(locked);
    const before = readFileSync(path, 'utf-8');
    writeFileSync(join(sessionsDir, `${locked.sessionId}.reconcile.lock`), JSON.stringify({ pid: process.pid, startedAt: processStartedAt() }));
    const hook = pipeline();

    await reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: hook }).done;

    expect(hook.processEvent).not.toHaveBeenCalled();
    expect(readFileSync(path, 'utf-8')).toBe(before);
  });

  it('ends an attempt whose server never answers 10 s after it started, releases its lock, handles the next record', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const hanging = record({ status: 'completed', startTime: Date.now() - HOUR });
      const next = record({ status: 'completed', startTime: Date.now() - 2 * HOUR });
      save(hanging);
      save(next);
      const lockPath = join(sessionsDir, `${hanging.sessionId}.reconcile.lock`);
      let entered!: () => void;
      const requestSent = new Promise<void>((resolve) => { entered = resolve; });
      let elapsedAtStop: number | undefined;
      let hangingLockAtNext: boolean | undefined;
      const passStartedAt = Date.now();
      const hook = pipeline({
        deliverSession: async (sessionId, config) => {
          if (sessionId !== hanging.sessionId) {
            hangingLockAtNext = existsSync(lockPath);
            return;
          }
          // The server never answers: the request ends only when its bounds abort it
          const request = boundedRequest(60_000, { deadlineMs: config.deadlineMs, abortSignal: config.abortSignal });
          entered();
          await new Promise((resolve) => request.signal.addEventListener('abort', resolve, { once: true }));
          request.dispose();
          elapsedAtStop = Date.now() - passStartedAt;
        },
      });

      const pass = reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: hook });
      await requestSent;
      await vi.advanceTimersByTimeAsync(60_000);
      await pass.done;

      expect(elapsedAtStop).toBe(10_000);
      expect(hangingLockAtNext).toBe(false);
      expect(hook.deliverSession.mock.calls.map(([sessionId]) => sessionId)).toEqual([hanging.sessionId, next.sessionId]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('finalizes a record past the evidence retention without the flush', async () => {
    const transcript = join(home, 'transcript.jsonl');
    writeFileSync(transcript, '{}\n');
    save(record({ ...pastRetention(), correlation: { status: 'matched', retryCount: 0, agentSessionId: 'n', agentSessionFile: transcript } }));
    const hook = pipeline();

    await reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: hook }).done;

    expect(hook.processEvent).toHaveBeenCalledTimes(1);
    expect(hook.processEvent.mock.calls[0][0].transcript_path).toBe('');
  });

  it('a retry budget spent at an earlier start decides no drop before this start sends: the record is flushed and, finalized without a counted failure, not marked dropped', async () => {
    const transcript = join(home, 'transcript.jsonl');
    writeFileSync(transcript, '{}\n');
    const copilot = record({ agentName: 'copilot-cli', ...spentBudget(), correlation: { status: 'matched', retryCount: 0, agentSessionId: 'cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd', agentSessionFile: transcript } });
    const stranded = record({ ...spentBudget(), correlation: { status: 'matched', retryCount: 0, agentSessionId: 'n', agentSessionFile: transcript } });
    save(copilot);
    save(stranded);
    const hook = pipeline();

    await reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: hook }).done;

    expect(hook.processEvent.mock.calls.map(([event]) => event.transcript_path)).toEqual([transcript, transcript]);
    expect(load(copilot.sessionId).droppedAt).toBeUndefined();
    expect(load(stranded.sessionId).droppedAt).toBeUndefined();
  });

  it('a local finalize failure that repeats closes the record locally at the cap and is reported dropped (its data was never sent); fewer leave it for a later start', async () => {
    const { LOCAL_FINALIZE_FAILURE_CAP } = await import('../stale-session-reconciliation.js');
    const stuck = record();
    save(stuck);
    const hook = pipeline({ processEvent: async () => { throw new Error('metrics file unwritable'); } });

    for (let i = 1; i < LOCAL_FINALIZE_FAILURE_CAP; i++) {
      await reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: hook }).done;
      expect(load(stuck.sessionId)).toMatchObject({ status: 'active', localFinalizeFailures: i });
    }
    await reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: hook }).done;

    expect(existsSync(join(sessionsDir, `${stuck.sessionId}.json`))).toBe(false);
    const closed = load(stuck.sessionId, 'completed_');
    expect(closed).toMatchObject({ status: 'completed', reason: 'interrupted' });
    expect(closed.droppedAt).toBeTypeOf('number');
    expect(closed.droppedReason).toBe('local errors');
  });

  it('an abort that cuts a failing finalize is no local failure: the cap does not count it', async () => {
    const stuck = record();
    save(stuck);
    let pass: ReturnType<typeof reconcileOtherSessions> | undefined;
    const hook = pipeline({
      processEvent: async () => {
        void pass!.abandon();
        throw new Error('cut');
      },
    });

    pass = reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: hook });
    await pass.done;

    expect(load(stuck.sessionId).localFinalizeFailures).toBeUndefined();
  });

  it('closes locally a record whose finalize fails with a counted answer with its budget spent; the next pass reaches an older record', async () => {
    const start = Date.parse('2026-10-01T10:00:00Z');
    const failing = Array.from({ length: 5 }, (_, i) =>
      record({ startTime: start + i * HOUR, activityStartedAt: start + i * HOUR + 60_000, ...spentBudget() }));
    failing.forEach((r) => save(r));
    const older = record({ startTime: start - HOUR });
    save(older);
    const failingIds = failing.map((r) => r.sessionId);
    const hook = pipeline({
      processEvent: async (event, config) => {
        if (failingIds.includes(config.sessionId)) await countedFailure(event, config);
      },
    });

    await reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: hook }).done;
    await reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: hook }).done;

    expect(hook.processEvent.mock.calls.map(([, config]) => config.sessionId).at(-1)).toBe(older.sessionId);
    expect(failing.map((r) => existsSync(join(sessionsDir, `${r.sessionId}.json`)))).toEqual([false, false, false, false, false]);
    expect(hook.deliverSession).not.toHaveBeenCalled();
    expect(load(failing[0].sessionId, 'completed_')).toMatchObject({
      status: 'completed', reason: 'interrupted', endTime: Date.parse('2026-10-01T10:01:00Z'), deliveryRealAttempts: 4,
      droppedReason: 'retry budget exhausted',
    });
  });

  it('a close with the budget spent whose pass was abandoned after a send renames nothing: a warn names the record still live, no "closed locally" line', async () => {
    const stranded = record({ ...spentBudget() });
    save(stranded);
    let pass: ReturnType<typeof reconcileOtherSessions> | undefined;
    const hook = pipeline({
      processEvent: async (event, config) => {
        void pass!.abandon();
        await countedFailure(event, config);
      },
    });
    vi.mocked(logger.warn).mockClear();

    pass = reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: hook });
    await pass.done;

    expect(existsSync(join(sessionsDir, `${stranded.sessionId}.json`))).toBe(true);
    expect(existsSync(join(sessionsDir, `completed_${stranded.sessionId}.json`))).toBe(false);
    const warns = vi.mocked(logger.warn).mock.calls.map(([line]) => String(line));
    expect(warns.filter((line) => line.includes('closed locally'))).toEqual([]);
    expect(warns).toContainEqual(expect.stringMatching(new RegExp(`${stranded.sessionId}.*still live`)));
  });

  it('a finalize failing with a counted answer with the budget spent marks a record of this host dropped; one of another host closed locally by design is not', async () => {
    const own = record({ ...spentBudget() });
    const foreign = record({ ...spentBudget(), codemieUrl: 'https://other.example.com' });
    save(own);
    save(foreign);
    const hook = pipeline({ processEvent: countedFailure });
    const before = Date.now();

    await reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: hook }).done;

    expect(load(own.sessionId, 'completed_').droppedAt).toBeGreaterThanOrEqual(before);
    expect(load(own.sessionId, 'completed_').droppedReason).toBe('retry budget exhausted');
    expect(load(foreign.sessionId, 'completed_')).toMatchObject({ status: 'completed', reason: 'interrupted' });
    expect(load(foreign.sessionId, 'completed_').droppedAt).toBeUndefined();
    expect(load(foreign.sessionId, 'completed_').droppedReason).toBeUndefined();
  });

  it('a pass abandoned during an attempt that sent nothing gives the attempt back; the lock goes once the attempt stops', async () => {
    const stranded = record({ deliveryRealAttempts: 1 });
    save(stranded);
    const lockPath = join(sessionsDir, `${stranded.sessionId}.reconcile.lock`);
    let pass: ReturnType<typeof reconcileOtherSessions> | undefined;
    let holderAfterAbandon: number | undefined;
    const hook = pipeline({
      processEvent: async () => {
        await pass!.abandon();
        // The attempt is still running: its lock is still this process's
        holderAfterAbandon = (JSON.parse(readFileSync(lockPath, 'utf-8')) as { pid: number }).pid;
      },
    });

    pass = reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: hook });
    await pass.done;

    expect(holderAfterAbandon).toBe(process.pid);
    expect(load(stranded.sessionId).deliveryRealAttempts).toBe(1);
    expect(existsSync(lockPath)).toBe(false);
  });

  it('abandon during an attempt still saving leaves the record to the attempt: its write lands, its rollback is the one', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const stranded = record({ deliveryRealAttempts: 1 });
      save(stranded);
      let pass: ReturnType<typeof reconcileOtherSessions> | undefined;
      let entered!: () => void;
      const abandonCalled = new Promise<void>((resolve) => { entered = resolve; });
      let counterWhileSaving: number | undefined;
      const hook = pipeline({
        processEvent: async (_event, config) => {
          const abandoning = pass!.abandon();
          entered();
          await abandoning;
          // The attempt's own status save, after the exit step gave up waiting for it
          const current = load(config.sessionId);
          counterWhileSaving = current.deliveryRealAttempts;
          save({ ...current, status: 'completed', endTime: current.startTime + 1000 });
        },
      });

      pass = reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: hook });
      await abandonCalled;
      await vi.advanceTimersByTimeAsync(ABANDON_WAIT_MS);
      await pass.done;

      expect(counterWhileSaving).toBe(2);
      expect(load(stranded.sessionId)).toMatchObject({ status: 'completed', endTime: stranded.startTime + 1000, deliveryRealAttempts: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('an abandoned pass gives back the attempt of the record whose send ran (a cut is no server verdict), and never reaches the others', async () => {
    const records = [0, 1, 2].map((i) => record({ startTime: Date.now() - (i + 1) * HOUR }));
    records.forEach((r) => save(r));
    let pass: ReturnType<typeof reconcileOtherSessions> | undefined;
    const hook = pipeline({
      processEvent: async (_event, config) => {
        noteSendAttempt(config.abortSignal);
        await pass!.abandon();
      },
    });

    pass = reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: hook });
    await pass.done;

    expect(hook.processEvent).toHaveBeenCalledTimes(1);
    expect(load(records[0].sessionId).deliveryRealAttempts).toBe(0);
    expect(load(records[1].sessionId).deliveryRealAttempts).toBeUndefined();
    expect(load(records[2].sessionId).deliveryRealAttempts).toBeUndefined();
    expect(readdirSync(sessionsDir).filter((name) => name.endsWith('.reconcile.lock'))).toEqual([]);
  });

  it('two passes started together on one stranded record finalize it once', async () => {
    const stranded = record();
    save(stranded);
    const finalizeAndRename = async (_event: BaseHookEvent, config: HookProcessingConfig) => {
      await new Promise((resolve) => setImmediate(resolve));
      const done = { ...load(config.sessionId), status: 'completed' as const };
      writeFileSync(join(sessionsDir, `completed_${config.sessionId}.json`), JSON.stringify(done));
      rmSync(join(sessionsDir, `${config.sessionId}.json`));
    };
    const first = pipeline({ processEvent: finalizeAndRename });
    const second = pipeline({ processEvent: finalizeAndRename });

    await Promise.all([
      reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: first }).done,
      reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: second }).done,
    ]);

    expect(first.processEvent.mock.calls.length + second.processEvent.mock.calls.length).toBe(1);
    expect(first.deliverSession.mock.calls.length + second.deliverSession.mock.calls.length).toBe(0);
  });

  it('never parses markers, completed_ records, generation names or temp files', async () => {
    const id = uuid();
    for (const name of [
      'abc-codemie-marker.json',
      `completed_${id}.json`,
      `${id}-gen.json`,
      `${id}.json.123.ab12.tmp`,
    ]) {
      writeFileSync(join(sessionsDir, name), JSON.stringify(record({ sessionId: id })));
    }

    await reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: pipeline() }).done;

    const read = vi.mocked(fsPromises.readFile).mock.calls.map(([path]) => String(path));
    expect(read.filter((path) => path.startsWith(sessionsDir))).toEqual([]);
  });
});

describe('a close whose rename meets a held metrics lock stops at the attempt deadline, the set still live', () => {

  /** The record's set with a metrics file whose lock a live writer (this test's parent) holds throughout. */
  function saveWithHeldMetricsLock(session: Session): void {
    save(session);
    writeFileSync(join(sessionsDir, `${session.sessionId}_metrics.jsonl`), '');
    writeFileSync(join(sessionsDir, `${session.sessionId}.metrics.lock`), JSON.stringify({ pid: process.ppid }));
  }

  function expectStillLive(sessionId: string): void {
    expect(existsSync(join(sessionsDir, `${sessionId}.json`))).toBe(true);
    expect(existsSync(join(sessionsDir, `${sessionId}_metrics.jsonl`))).toBe(true);
    expect(readdirSync(sessionsDir).filter((name) => name.startsWith(`completed_${sessionId}`))).toEqual([]);
  }

  /** The fake time the pass took from the attempt's flush to its end; the flush spends 9.7 s of the attempt's 10 s. */
  async function passTimeAfterSlowFlush(flush: () => Promise<void>): Promise<number> {
    let flushedAt = 0;
    let doneAt = 0;
    const hook = pipeline({
      processEvent: async () => {
        flushedAt = Date.now();
        vi.setSystemTime(Date.now() + 9_700);
        await flush();
      },
    });
    const work = async () => {
      await reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: hook }).done;
      doneAt = Date.now();
    };
    // Once the clock has reached the attempt's deadline it stands still: the timers are spent, and the real I/O still
    // finishing the pass must not add fake time to what is measured. A pass that waited past the deadline stays frozen
    // for the hold's bound, then runs on and fails the upper bound.
    await onFakeClock(work, { while: () => flushedAt !== 0 && Date.now() >= flushedAt + 10_000, maxRealMs: 2_000 });
    return doneAt - flushedAt;
  }

  it('with its budget spent (closed locally): returns at the deadline', async () => {
    const exhausted = record({ ...spentBudget() });
    saveWithHeldMetricsLock(exhausted);

    const spent = await passTimeAfterSlowFlush(async () => { throw new Error('metrics file unwritable'); });

    expect(spent).toBeGreaterThanOrEqual(9_700);
    expect(spent).toBeLessThan(10_500);
    expectStillLive(exhausted.sessionId);
  });

  it('a legacy record: returns at the deadline', async () => {
    const legacy = record({ ownerPid: undefined, ownerStartedAt: undefined, startTime: Date.now() - 73 * HOUR });
    saveWithHeldMetricsLock(legacy);

    const spent = await passTimeAfterSlowFlush(async () => {});

    expect(spent).toBeGreaterThanOrEqual(9_700);
    expect(spent).toBeLessThan(10_500);
    expectStillLive(legacy.sessionId);
  });

  it('an unqueued record (no CodeMie host): returns at the deadline', async () => {
    // Discovery and the reconcile-lock read precede the attempt. Observe the actual deadline handed to the real
    // rename consumer rather than counting this setup I/O against a budget that does not exist yet.
    const unqueued = record({ status: 'completed', codemieUrl: undefined });
    saveWithHeldMetricsLock(unqueued);
    let startedAt = 0;
    let doneAt = 0;
    let deadlineMs = 0;
    const { renameSessionFiles } = await import('../session-generation.js');
    const hook = {
      ...pipeline(),
      renameSessionFiles: async (...args: Parameters<typeof renameSessionFiles>) => {
        deadlineMs = args[1]?.deadlineMs ?? 0;
        return renameSessionFiles(...args);
      },
    };
    const readFile = vi.mocked(fsPromises.readFile);
    const originalRead = readFile.getMockImplementation()!;
    let delayed = false;
    readFile.mockImplementation(async (...args: Parameters<typeof fsPromises.readFile>) => {
      if (!delayed && String(args[0]) === join(sessionsDir, `${unqueued.sessionId}.json`)) {
        delayed = true;
        // Discovery precedes the per-attempt deadline; make its otherwise load-dependent latency deterministic.
        vi.setSystemTime(Date.now() + 600);
      }
      return originalRead(...args);
    });
    try {
      await onFakeClock(async () => {
        startedAt = Date.now();
        await reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: hook }).done;
        doneAt = Date.now();
      }, { while: () => deadlineMs !== 0 && Date.now() >= deadlineMs, maxRealMs: 2_000 });
    } finally {
      readFile.mockImplementation(originalRead);
    }

    expect(delayed).toBe(true);
    expect(deadlineMs - startedAt).toBeGreaterThanOrEqual(10_600);
    expect(doneAt).toBeGreaterThanOrEqual(deadlineMs);
    expect(doneAt - deadlineMs).toBeLessThan(500);
    expectStillLive(unqueued.sessionId);
  });
});

describe('a failed flush through the real hook pipeline', () => {
  /** A claude transcript whose only line does not parse */
  function unparseableTranscript(): string {
    const path = join(home, 'unparseable.jsonl');
    writeFileSync(path, '{"type":"user","uuid":\n');
    return path;
  }

  /** A claude transcript with one counted turn. */
  function oneTurnTranscript(name: string): string {
    const path = join(home, name);
    const at = new Date(Date.now() - HOUR / 2).toISOString();
    writeFileSync(path, `${[
      { type: 'user', uuid: 'u-1', sessionId: 'native-u', timestamp: at, message: { role: 'user', content: 'hi' } },
      {
        type: 'assistant', uuid: 'a-1', sessionId: 'native-u', timestamp: at,
        message: { id: 'msg-a-1', role: 'assistant', content: [{ type: 'text', text: 'hello' }], usage: { input_tokens: 1, output_tokens: 1 } },
      },
    ].map((line) => JSON.stringify(line)).join('\n')}\n`);
    return path;
  }

  /** A claude transcript with one counted turn whose delta write fails: the disk is full, so the flush fails. */
  async function transcriptWithFailingDeltaWrite(): Promise<string> {
    const path = oneTurnTranscript('failing-write.jsonl');
    const actualAppendFile = (await vi.importActual<typeof import('fs/promises')>('fs/promises')).appendFile;
    vi.mocked(fsPromises.appendFile).mockImplementation((async (file: string, data: string, options: unknown) => {
      if (String(file).endsWith('_metrics.jsonl')) {
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      }
      return actualAppendFile(file, data, options as Parameters<typeof actualAppendFile>[2]);
    }) as typeof fsPromises.appendFile);
    return path;
  }

  /**
   * A claude transcript with one counted turn whose delta write takes 11 s of the fake clock and then lands:
   * the flush succeeds past the attempt's 10 s deadline. The caller fakes `Date`.
   */
  async function transcriptWithSlowDeltaWrite(): Promise<string> {
    const path = oneTurnTranscript('slow-write.jsonl');
    const actualAppendFile = (await vi.importActual<typeof import('fs/promises')>('fs/promises')).appendFile;
    vi.mocked(fsPromises.appendFile).mockImplementation((async (file: string, data: string, options: unknown) => {
      if (String(file).endsWith('_metrics.jsonl')) vi.setSystemTime(Date.now() + 11_000);
      return actualAppendFile(file, data, options as Parameters<typeof actualAppendFile>[2]);
    }) as typeof fsPromises.appendFile);
    return path;
  }

  afterEach(async () => {
    vi.mocked(fsPromises.appendFile).mockImplementation((await vi.importActual<typeof import('fs/promises')>('fs/promises')).appendFile);
  });

  /** Runs `work` with every request recorded and answered 200; returns the requested URLs. */
  async function recordingRequests(work: () => Promise<void>): Promise<string[]> {
    const urls: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      urls.push(String(url));
      return new Response(JSON.stringify({ success: true, message: 'ok' }), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    try {
      await work();
    } finally {
      fetchSpy.mockRestore();
    }
    return urls;
  }

  it('a stranded record whose flush fails stays active with its attempt given back (no request was made): nothing sent, not renamed', async () => {
    const stranded = record({ correlation: { status: 'matched', retryCount: 0, agentSessionId: 'native-u', agentSessionFile: await transcriptWithFailingDeltaWrite() } });
    save(stranded);

    const urls = await recordingRequests(() => reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: { processEvent } }).done);

    expect(urls).toEqual([]);
    expect(load(stranded.sessionId)).toMatchObject({ status: 'active', deliveryRealAttempts: 0 });
    expect(load(stranded.sessionId).deliveryFailingSince).toBeUndefined();
    expect(existsSync(join(sessionsDir, `completed_${stranded.sessionId}.json`))).toBe(false);
  });

  it('a stranded record whose slow flush runs past the attempt deadline, nothing sent, spends nothing: the flush went through', async () => {
    const transcript = await transcriptWithSlowDeltaWrite();
    const stranded = record({ deliveryRealAttempts: 1, correlation: { status: 'matched', retryCount: 0, agentSessionId: 'native-u', agentSessionFile: transcript } });
    save(stranded);
    // The clock passes the attempt's 10 s deadline at the delta write; the flush still succeeds
    vi.useFakeTimers({ toFake: ['Date'] });

    let urls: string[];
    try {
      urls = await recordingRequests(() => reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: { processEvent } }).done);
    } finally {
      vi.useRealTimers();
    }

    expect(urls).toEqual([]);
    const counted = load(stranded.sessionId);
    expect(counted).toMatchObject({ status: 'completed', deliveryRealAttempts: 1 });
    expect(counted.endTime).toBeTypeOf('number');
    expect(counted.droppedAt).toBeUndefined();
    expect(existsSync(join(sessionsDir, `completed_${stranded.sessionId}.json`))).toBe(false);
  });

  it('past the evidence retention, a finalize without the flush whose status write fails is closed locally at its last delta, nothing sent', async () => {
    vi.stubEnv('CODEMIE_EVIDENCE_RECORD_IDLE_DAYS', '1');
    const start = Date.parse('2026-10-01T10:00:00Z');
    const stranded = record({
      startTime: start,
      correlation: { status: 'matched', retryCount: 0, agentSessionId: 'native-u', agentSessionFile: unparseableTranscript() },
    });
    save(stranded);
    writeFileSync(join(sessionsDir, `${stranded.sessionId}_metrics.jsonl`), `${JSON.stringify({
      recordId: 'rec-0', sessionId: stranded.sessionId, timestamp: start + 300_000, syncStatus: 'pending', syncAttempts: 0,
    })}\n`);
    // The disk fills at the status write: the first `completed` copy of the record fails to land
    const actualWriteFile = (await vi.importActual<typeof import('fs/promises')>('fs/promises')).writeFile;
    let failed = false;
    vi.mocked(fsPromises.writeFile).mockImplementation((async (path: string, data: string, options: unknown) => {
      if (!failed && String(path).startsWith(join(sessionsDir, `${stranded.sessionId}.json.`)) && String(data).includes('"status": "completed"')) {
        failed = true;
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      }
      return actualWriteFile(path, data, options as Parameters<typeof actualWriteFile>[2]);
    }) as typeof fsPromises.writeFile);

    let urls: string[];
    try {
      urls = await recordingRequests(() => reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: { processEvent } }).done);
    } finally {
      vi.mocked(fsPromises.writeFile).mockImplementation(actualWriteFile);
    }

    expect(failed).toBe(true);
    expect(urls).toEqual([]);
    expect(existsSync(join(sessionsDir, `${stranded.sessionId}.json`))).toBe(false);
    const closed = load(stranded.sessionId, 'completed_');
    expect(closed).toMatchObject({ status: 'completed', reason: 'interrupted', endTime: start + 300_000 });
    expect(closed.droppedAt).toBeTypeOf('number');
    expect(closed.droppedReason).toBe('retention expired');
  });

  it('a hook process (no config) whose flush fails logs the failure, returns normally and still ends the record', async () => {
    const session = record({ ownerPid: undefined, ownerStartedAt: undefined, correlation: { status: 'matched', retryCount: 0, agentSessionId: 'native-u' } });
    save(session);
    const envBefore = { ...process.env };
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('CODEMIE_') && key !== 'CODEMIE_HOME') delete process.env[key];
    }
    Object.assign(process.env, { CODEMIE_AGENT: 'claude', CODEMIE_SESSION_ID: session.sessionId, CODEMIE_PROVIDER: 'ai-run-sso' });
    vi.mocked(logger.warn).mockClear();
    try {
      await expect(processEvent({
        hook_event_name: 'SessionEnd',
        session_id: 'native-u',
        transcript_path: await transcriptWithFailingDeltaWrite(),
        permission_mode: 'default',
        cwd: '/repo',
        reason: 'exit',
      } as BaseHookEvent)).resolves.toBeUndefined();
    } finally {
      for (const key of Object.keys(process.env)) {
        if (!(key in envBefore)) delete process.env[key];
      }
      Object.assign(process.env, envBefore);
    }

    expect(logger.warn).toHaveBeenCalledWith('[hook:SessionEnd] Session processing had failures: metrics');
    // Ended, but kept under its own name: the conversation the flush did write waits for delivery
    expect(load(session.sessionId)).toMatchObject({ status: 'completed', reason: 'exit' });
  });
});

describe('a copilot-cli record whose transcript lookup could not conclude', () => {
  const canDeny = process.platform !== 'win32' && process.getuid?.() !== 0;
  const native = 'abababab-abab-4bab-8bab-abababababab';
  const correlation = { status: 'matched' as const, retryCount: 0, agentSessionId: native };

  /** A record whose search cannot list its Copilot home's session-state. */
  function unlistableRoot(): { record: Partial<Session>; deny: () => void; allow: () => void } {
    const root = join(home, 'copilot', 'session-state');
    mkdirSync(root, { recursive: true });
    return {
      record: { agentName: 'copilot-cli', agentHome: join(home, 'copilot'), correlation },
      deny: () => chmodSync(root, 0o300),
      allow: () => chmodSync(root, 0o755),
    };
  }

  async function startPass(hook: Partial<{ processEvent: typeof processEvent }>): Promise<string[]> {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify({ success: true, message: 'ok' }), { status: 200, headers: { 'content-type': 'application/json' } }));
    try {
      await reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: hook }).done;
      return fetchSpy.mock.calls.map(([, init]) => String(init?.body ?? ''));
    } finally {
      fetchSpy.mockRestore();
    }
  }

  it.skipIf(!canDeny)('a regular attempt leaves it active, correlation untouched, no attempt spent (a local failure), nothing sent; the next candidate still runs', async () => {
    const { record: copilot, deny, allow } = unlistableRoot();
    const stuck = record(copilot);
    const next = record({ startTime: stuck.startTime - HOUR });
    save(stuck);
    save(next);
    const hook = pipeline();

    deny();
    try {
      await reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: hook }).done;
    } finally {
      allow();
    }

    expect(load(stuck.sessionId)).toMatchObject({ status: 'active', deliveryRealAttempts: 0, correlation });
    expect(load(stuck.sessionId).correlation.agentSessionFile).toBeUndefined();
    expect(hook.processEvent.mock.calls.map(([event]) => event.session_id)).toEqual(['native-1']);
  });

  it.skipIf(!canDeny)('repeated starts spend no attempt on the local failure; at the cap of them it is closed locally: completed, correlation untouched, nothing sent', async () => {
    const { record: copilot, deny, allow } = unlistableRoot();
    const stuck = record(copilot);
    save(stuck);
    const hook = { processEvent: vi.fn(processEvent) };
    const { LOCAL_FINALIZE_FAILURE_CAP } = await import('../stale-session-reconciliation.js');
    const sent: string[] = [];

    deny();
    try {
      for (let i = 1; i < LOCAL_FINALIZE_FAILURE_CAP; i++) {
        sent.push(...await startPass(hook));
        expect(load(stuck.sessionId)).toMatchObject({ status: 'active', deliveryRealAttempts: 0, localFinalizeFailures: i, correlation });
        expect(load(stuck.sessionId).deliveryFailingSince).toBeUndefined();
      }
      expect(hook.processEvent.mock.calls).toEqual([]);
      sent.push(...await startPass(hook));
    } finally {
      allow();
    }

    expect(sent).toEqual([]);
    const ended = load(stuck.sessionId, 'completed_');
    expect(ended.status).toBe('completed');
    expect(ended.correlation).toEqual(correlation);
    expect(hook.processEvent.mock.calls).toEqual([]);
    expect(readdirSync(sessionsDir).filter((name) => name.endsWith('_metrics.jsonl') || name.endsWith('_conversation.jsonl'))).toEqual([]);
  });

  it.skipIf(!canDeny)('its named transcript that cannot be checked is not gone: an attempt throws, the one past the cap of local failures keeps the file named', async () => {
    const dir = join(home, 'named');
    mkdirSync(dir);
    const named = { ...correlation, agentSessionFile: join(dir, 'events.jsonl') };
    const stuck = record({ agentName: 'copilot-cli', correlation: named });
    save(stuck);
    const hook = pipeline();

    chmodSync(dir, 0o000);
    try {
      await reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: hook }).done;
      expect(hook.processEvent.mock.calls).toEqual([]);
      expect(load(stuck.sessionId)).toMatchObject({ status: 'active', deliveryRealAttempts: 0, correlation: named });

      const { LOCAL_FINALIZE_FAILURE_CAP } = await import('../stale-session-reconciliation.js');
      save({ ...stuck, localFinalizeFailures: LOCAL_FINALIZE_FAILURE_CAP - 1 });
      await reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: hook }).done;
    } finally {
      chmodSync(dir, 0o755);
    }

    expect(hook.processEvent.mock.calls).toEqual([]);
    expect(load(stuck.sessionId, 'completed_')).toMatchObject({ status: 'completed', correlation: named });
  });

  it('a stored home that is gone: a regular attempt leaves it active, correlation untouched', async () => {
    const stuck = record({ agentName: 'copilot-cli', agentHome: join(home, 'unmounted'), correlation });
    save(stuck);
    const hook = pipeline();

    await reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: hook }).done;

    expect(hook.processEvent.mock.calls).toEqual([]);
    expect(load(stuck.sessionId)).toMatchObject({ status: 'active', deliveryRealAttempts: 0, correlation });
    expect(load(stuck.sessionId).correlation.agentSessionFile).toBeUndefined();
  });

  it('its named transcript under a stored home with no session-state: an attempt leaves it active, the one past the cap of local failures is closed locally and reported dropped, correlation untouched', async () => {
    const agentHome = join(home, 'copilot');
    mkdirSync(agentHome);
    const named = { ...correlation, agentSessionFile: join(agentHome, 'session-state', native, 'events.jsonl') };
    const stuck = record({ agentName: 'copilot-cli', agentHome, correlation: named });
    save(stuck);
    const hook = pipeline();

    await reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: hook }).done;

    expect(hook.processEvent.mock.calls).toEqual([]);
    expect(load(stuck.sessionId)).toMatchObject({ status: 'active', deliveryRealAttempts: 0, correlation: named });

    const { LOCAL_FINALIZE_FAILURE_CAP } = await import('../stale-session-reconciliation.js');
    save({ ...stuck, localFinalizeFailures: LOCAL_FINALIZE_FAILURE_CAP - 1 });
    await reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: hook }).done;

    expect(hook.processEvent.mock.calls).toEqual([]);
    expect(load(stuck.sessionId, 'completed_')).toMatchObject({ status: 'completed', correlation: named });
    expect(load(stuck.sessionId, 'completed_').droppedAt).toBeTypeOf('number');
  });

  it.each([['no attempt', {}], ['its budget', spentBudget()]])('its named transcript gone while the stored root exists ends uncorrelated, %s spent', async (_case, spent) => {
    const agentHome = join(home, 'copilot');
    mkdirSync(join(agentHome, 'session-state'), { recursive: true });
    const stuck = record({
      agentName: 'copilot-cli', agentHome, ...spent,
      correlation: { ...correlation, agentSessionFile: join(agentHome, 'session-state', native, 'events.jsonl') },
    });
    save(stuck);
    const hook = pipeline();

    await reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: hook }).done;

    expect(load(stuck.sessionId).correlation).toEqual({ status: 'failed', retryCount: 0, agentSessionId: stuck.sessionId });
    expect(hook.processEvent.mock.calls[0][0]).toMatchObject({ session_id: stuck.sessionId, transcript_path: '' });
  });

  it.skipIf(!canDeny)('its named transcript with no read permission: a regular attempt leaves it active, correlation untouched', async () => {
    const file = join(home, 'events.jsonl');
    writeFileSync(file, '{}\n');
    const named = { ...correlation, agentSessionFile: file };
    const stuck = record({ agentName: 'copilot-cli', correlation: named });
    save(stuck);
    const hook = pipeline();

    chmodSync(file, 0o000);
    try {
      await reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: hook }).done;
    } finally {
      chmodSync(file, 0o644);
    }

    expect(hook.processEvent.mock.calls).toEqual([]);
    expect(load(stuck.sessionId)).toMatchObject({ status: 'active', deliveryRealAttempts: 0, correlation: named });
  });

  it.skipIf(!canDeny)('a record past the evidence retention of "unknown" native id ends under its CodeMie id, correlation untouched', async () => {
    const { record: copilot, deny, allow } = unlistableRoot();
    const unknown = { ...correlation, agentSessionId: 'unknown' };
    const stuck = record({ ...copilot, ...pastRetention(), correlation: unknown });
    save(stuck);
    const hook = pipeline();

    deny();
    try {
      await reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: hook }).done;
    } finally {
      allow();
    }

    expect(load(stuck.sessionId).correlation).toEqual(unknown);
    expect(hook.processEvent.mock.calls[0][0]).toMatchObject({ session_id: stuck.sessionId, transcript_path: '' });
  });

  it.skipIf(!canDeny)('finalizeOwnRecord throws to the wrapper step with the record active, correlation untouched, its lock released', async () => {
    const { record: copilot, deny, allow } = unlistableRoot();
    const own = record({ ...copilot, ownerPid: process.pid, ownerStartedAt: processStartedAt() });
    save(own);
    const hook = pipeline();

    deny();
    try {
      await expect(finalizeOwnRecord(own.sessionId, { env: launchEnv, deadlineMs: Date.now() + 10_000, pipeline: hook })).rejects.toMatchObject({ code: 'EACCES' });
    } finally {
      allow();
    }

    expect(load(own.sessionId)).toMatchObject({ status: 'active', correlation });
    expect(hook.processEvent.mock.calls).toEqual([]);
    expect(existsSync(join(sessionsDir, `${own.sessionId}.reconcile.lock`))).toBe(false);
  });

  it('another agent whose adapter\'s lookup throws: a caught error is an empty result, no correlation rewrite', async () => {
    const { CodexSessionAdapter } = await import('../../../plugins/codex/codex.session.js');
    const spy = vi.spyOn(CodexSessionAdapter.prototype, 'locateTranscript').mockRejectedValue(Object.assign(new Error('denied'), { code: 'EACCES' }));
    const other = record({ agentName: 'codex', correlation: { status: 'matched', retryCount: 0, agentSessionId: 'native-codex' } });
    save(other);
    const hook = pipeline();

    try {
      await reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: hook }).done;
    } finally {
      spy.mockRestore();
    }

    expect(load(other.sessionId).correlation).toEqual({ status: 'matched', retryCount: 0, agentSessionId: 'native-codex' });
    expect(hook.processEvent.mock.calls[0][0]).toMatchObject({ session_id: 'native-codex', transcript_path: '' });
  });

  it('a stale claude-acp record naming no transcript resolves ClaudeSessionAdapter.locateTranscript and ends over the located file', async () => {
    const { ClaudeSessionAdapter } = await import('../../../plugins/claude/claude.session.js');
    const located = join(home, 'located.jsonl');
    writeFileSync(located, '{}\n');
    const spy = vi.spyOn(ClaudeSessionAdapter.prototype, 'locateTranscript').mockResolvedValue([located]);
    const stale = record({ agentName: 'claude-acp', correlation: { status: 'pending', retryCount: 0 } });
    save(stale);
    const hook = pipeline();

    await reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: hook }).done;
    const lookups = spy.mock.calls.map(([lookedUp]) => lookedUp);
    spy.mockRestore();

    expect(lookups).toHaveLength(1);
    expect(lookups[0]).toMatchObject({ sessionId: stale.sessionId, agentName: 'claude-acp' });
    expect(hook.processEvent.mock.calls.map(([event]) => event.transcript_path)).toContain(located);
  });

  it('a claude record that already names its transcript does not call locateTranscript', async () => {
    const { ClaudeSessionAdapter } = await import('../../../plugins/claude/claude.session.js');
    const named = join(home, 'named.jsonl');
    writeFileSync(named, '{}\n');
    const spy = vi.spyOn(ClaudeSessionAdapter.prototype, 'locateTranscript').mockResolvedValue([]);
    save(record({ correlation: { status: 'matched', retryCount: 0, agentSessionId: 'native-1', agentSessionFile: named } }));
    const hook = pipeline();

    await reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: hook }).done;
    const lookups = spy.mock.calls.length;
    spy.mockRestore();

    expect(lookups).toBe(0);
    expect(hook.processEvent).toHaveBeenCalledTimes(1);
  });

  it('the plugin\'s SessionStart stores the run\'s home on the record', async () => {
    const { CopilotCliPluginMetadata } = await import('../../../plugins/copilot-cli/copilot-cli.plugin.js');
    const id = uuid();
    const cwd = process.cwd();
    process.chdir(home);
    try {
      await CopilotCliPluginMetadata.lifecycle!.onSessionStart!(id, { CODEMIE_PROVIDER: 'ai-run-sso', COPILOT_HOME: '/run/copilot-home' });
    } finally {
      process.chdir(cwd);
    }

    expect(load(id).agentHome).toBe(resolve(home, '/run/copilot-home'));
  });
});

describe('finalizeOwnRecord', () => {
  it('ends an own record still active through the synthetic end', async () => {
    const own = record({ ownerPid: process.pid, ownerStartedAt: processStartedAt() });
    save(own);
    const hook = pipeline();

    await finalizeOwnRecord(own.sessionId, { env: launchEnv, deadlineMs: Date.now() + 10_000, pipeline: hook });

    expect(hook.processEvent).toHaveBeenCalledTimes(1);
    expect(hook.processEvent.mock.calls[0][0]).toMatchObject({ endTimeFromActivity: true, session_id: 'native-1' });
  });

  it('ends an own copilot-cli record with no transcript under its CodeMie id, its correlation failed', async () => {
    const own = record({
      agentName: 'copilot-cli', ownerPid: process.pid, ownerStartedAt: processStartedAt(),
      correlation: { status: 'matched', retryCount: 0, agentSessionId: 'abababab-abab-4bab-8bab-abababababab', agentSessionFile: join(home, 'gone.jsonl') },
    });
    save(own);
    const hook = pipeline();

    await finalizeOwnRecord(own.sessionId, { env: launchEnv, deadlineMs: Date.now() + 10_000, pipeline: hook });

    const saved = load(own.sessionId);
    expect(saved.correlation).toMatchObject({ status: 'failed', agentSessionId: own.sessionId });
    expect(saved.correlation.agentSessionFile).toBeUndefined();
    expect(hook.processEvent.mock.calls[0][0]).toMatchObject({ session_id: own.sessionId, transcript_path: '' });
  });

  it('delivers an own completed but undelivered record, the attempt saved before the send', async () => {
    const own = record({ status: 'completed', ownerPid: process.pid });
    save(own);
    let seen: number | undefined;
    const hook = pipeline({ deliverSession: async (id) => { seen = load(id).deliveryRealAttempts; } });

    await finalizeOwnRecord(own.sessionId, { env: launchEnv, deadlineMs: Date.now() + 10_000, pipeline: hook });

    expect(hook.deliverSession).toHaveBeenCalledTimes(1);
    expect(seen).toBe(1);
  });

  it('leaves an own completed record undelivered when the launch has no send path: no delivery, no attempt counted', async () => {
    const own = record({ status: 'completed', ownerPid: process.pid });
    save(own);
    const hook = pipeline();

    await finalizeOwnRecord(own.sessionId, {
      env: { CODEMIE_URL: HOST, CODEMIE_BASE_URL: 'https://litellm.example.com' },
      deadlineMs: Date.now() + 10_000,
      pipeline: hook,
    });

    expect(hook.deliverSession).not.toHaveBeenCalled();
    expect(load(own.sessionId).deliveryRealAttempts).toBeUndefined();
  });

  it('does nothing for an own record already completed_', async () => {
    const own = record({ status: 'completed' });
    save(own, `completed_${own.sessionId}.json`);
    const hook = pipeline();

    await finalizeOwnRecord(own.sessionId, { env: launchEnv, deadlineMs: Date.now() + 10_000, pipeline: hook });

    expect(hook.processEvent).not.toHaveBeenCalled();
    expect(hook.deliverSession).not.toHaveBeenCalled();
  });

  it('waits for a held lock, then re-checks: the holder finished the record, nothing is left to do', async () => {
    const own = record({ ownerPid: process.pid });
    save(own);
    const lockPath = join(sessionsDir, `${own.sessionId}.reconcile.lock`);
    // A holder from another process (a pid that is alive: this one, with its real start time)
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, startedAt: processStartedAt() }));
    const hook = pipeline();

    const step = finalizeOwnRecord(own.sessionId, { env: launchEnv, deadlineMs: Date.now() + 5_000, pipeline: hook });
    await vi.waitFor(() => expect(vi.mocked(fsPromises.readFile).mock.calls.some(([p]) => String(p) === lockPath)).toBe(true));
    // The holder finalizes and renames the record, then releases its lock
    writeFileSync(join(sessionsDir, `completed_${own.sessionId}.json`), JSON.stringify({ ...own, status: 'completed' }));
    rmSync(join(sessionsDir, `${own.sessionId}.json`));
    rmSync(lockPath);
    await step;

    expect(hook.processEvent).not.toHaveBeenCalled();
    expect(hook.deliverSession).not.toHaveBeenCalled();
  });

  it('gives up at the deadline when the lock stays held', async () => {
    const own = record({ ownerPid: process.pid });
    save(own);
    writeFileSync(join(sessionsDir, `${own.sessionId}.reconcile.lock`), JSON.stringify({ pid: process.pid, startedAt: processStartedAt() }));
    const hook = pipeline();
    const startedAt = Date.now();

    await finalizeOwnRecord(own.sessionId, { env: launchEnv, deadlineMs: startedAt + 150, pipeline: hook });

    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(140);
    expect(hook.processEvent).not.toHaveBeenCalled();
  });

  it('with no sessions folder yet, takes its lock and finds nothing to do', async () => {
    rmSync(sessionsDir, { recursive: true });
    vi.mocked(logger.error).mockClear();
    const hook = pipeline();

    await expect(finalizeOwnRecord(uuid(), { env: launchEnv, deadlineMs: Date.now() + 1_000, pipeline: hook })).resolves.toBeUndefined();

    expect(logger.error).not.toHaveBeenCalled();
    expect(hook.processEvent).not.toHaveBeenCalled();
  });
});

describe('nextRecordStart', () => {
  const transcript = '/transcripts/a.jsonl';

  function claudeRecord(startTime: number, file: string): Session {
    return record({ startTime, ownerPid: process.pid, correlation: { status: 'matched', retryCount: 0, agentSessionFile: file } });
  }

  it('gives a record the start of the later record over the same transcript; the later one gets none', async () => {
    const t0 = Date.now() - 3 * HOUR;
    const earlier = claudeRecord(t0, transcript);
    const later = claudeRecord(t0 + HOUR, transcript);
    const unrelated = claudeRecord(t0 + 30 * 60 * 1000, '/transcripts/b.jsonl');
    save(earlier);
    save(later, `completed_${later.sessionId}.json`);
    save(unrelated);

    expect(await nextRecordStart(earlier)).toBe(t0 + HOUR);
    expect(await nextRecordStart(later)).toBeUndefined();
  });

  it('is bounded by a later record saved under a /clear generation name', async () => {
    const t0 = Date.now() - 3 * HOUR;
    const stranded = claudeRecord(t0, '/transcripts/cleared.jsonl');
    const later = claudeRecord(t0 + HOUR, '/transcripts/cleared.jsonl');
    save(stranded);
    save(later, `completed_${later.sessionId}-native-gen-1.json`);

    expect(await nextRecordStart(stranded)).toBe(t0 + HOUR);
  });

  it('gives a stranded claude-acp record the start of the later record over the same transcript', async () => {
    const t0 = Date.now() - 3 * HOUR;
    const stranded = { ...claudeRecord(t0, '/transcripts/acp.jsonl'), agentName: 'claude-acp' };
    const later = claudeRecord(t0 + HOUR, '/transcripts/acp.jsonl');
    save(stranded);
    save(later);

    expect(await nextRecordStart(stranded)).toBe(t0 + HOUR);
  });

  it('gives an agy-acp record the start of the later agy record over the same conversation transcript', async () => {
    const t0 = Date.now() - 3 * HOUR;
    const transcript = '/brain/conv-1/.system_generated/logs/transcript_full.jsonl';
    const acp = { ...claudeRecord(t0, transcript), agentName: 'agy-acp' };
    const later = { ...claudeRecord(t0 + HOUR, transcript), agentName: 'agy' };
    save(acp);
    save(later);

    expect(await nextRecordStart(acp)).toBe(t0 + HOUR);
  });

  it('never stats or parses a marker file', async () => {
    const earlier = claudeRecord(Date.now() - HOUR, '/transcripts/c.jsonl');
    save(earlier);
    const marker = join(sessionsDir, 'deadbeef-codemie-marker.json');
    writeFileSync(marker, '{}');

    await nextRecordStart(earlier);

    expect(vi.mocked(fsPromises.stat).mock.calls.map(([p]) => String(p))).not.toContain(marker);
    expect(vi.mocked(fsPromises.readFile).mock.calls.map(([p]) => String(p))).not.toContain(marker);
  });

  it('a batch gives each record the later start over its own transcript; a record with no later sibling gets none', async () => {
    const t0 = Date.now() - 3 * HOUR;
    const minute = 60 * 1000;
    const a = claudeRecord(t0, '/transcripts/batch-a.jsonl');
    const b = claudeRecord(t0 + 30 * minute, '/transcripts/batch-b.jsonl');
    const alone = claudeRecord(t0 + 5 * minute, '/transcripts/batch-c.jsonl');
    [
      a, b, alone,
      claudeRecord(t0 + 60 * minute, '/transcripts/batch-a.jsonl'),
      // An earlier record over b's transcript: it bounds nothing of b's
      claudeRecord(t0 + 15 * minute, '/transcripts/batch-b.jsonl'),
      claudeRecord(t0 + 90 * minute, '/transcripts/batch-b.jsonl'),
    ].forEach((r) => save(r));

    const bounds = await nextRecordStarts([a, b, alone]);

    expect(bounds.get(a.sessionId)).toBe(t0 + 60 * minute);
    expect(bounds.get(b.sessionId)).toBe(t0 + 90 * minute);
    expect(bounds.get(alone.sessionId)).toBeUndefined();
  });

  it('parses a file again only when its mtime changed', async () => {
    const t0 = Date.now() - 3 * HOUR;
    const earlier = claudeRecord(t0, '/transcripts/d.jsonl');
    const later = claudeRecord(t0 + HOUR, '/transcripts/d.jsonl');
    const other = claudeRecord(t0 + 2 * HOUR, '/transcripts/e.jsonl');
    save(earlier);
    const laterPath = save(later);
    const otherPath = save(other);

    await nextRecordStart(earlier);
    vi.mocked(fsPromises.readFile).mockClear();
    const touched = new Date(Date.now() + 5_000);
    utimesSync(otherPath, touched, touched);
    await nextRecordStart(earlier);

    const reparsed = vi.mocked(fsPromises.readFile).mock.calls.map(([p]) => String(p));
    expect(reparsed).toContain(otherPath);
    expect(reparsed).not.toContain(laterPath);
  });

  it('bounds a copilot-cli record by the later one of the same native session; an unknown id bounds nothing', async () => {
    const t0 = Date.now() - 3 * HOUR;
    const copilot = (startTime: number, agentSessionId: string) =>
      record({ agentName: 'copilot-cli', startTime, ownerPid: process.pid, correlation: { status: 'matched', retryCount: 0, agentSessionId } });
    const earlier = copilot(t0, 'copilot-native-1');
    const unknown = copilot(t0, 'unknown');
    [earlier, unknown, copilot(t0 + HOUR, 'copilot-native-1'), copilot(t0 + 30 * 60 * 1000, 'copilot-native-2'), copilot(t0 + 20 * 60 * 1000, 'unknown')]
      .forEach((r) => save(r));

    expect(await nextRecordStart(earlier)).toBe(t0 + HOUR);
    expect(await nextRecordStart(unknown)).toBeUndefined();
  });

  it('bounds a copilot-cli run by a later run that continued its native session under its own id', async () => {
    const t0 = Date.now() - 3 * HOUR;
    const file = '/home/u/.copilot/session-state/copilot-native-a/events.jsonl';
    const copilot = (startTime: number, agentSessionId: string) =>
      record({ agentName: 'copilot-cli', startTime, ownerPid: process.pid, correlation: { status: 'matched', retryCount: 0, agentSessionId, agentSessionFile: file } });
    const a = copilot(t0, 'copilot-native-a');
    save(a);
    save(copilot(t0 + HOUR, 'codemie-run-c'));

    expect(await nextRecordStart(a)).toBe(t0 + HOUR);
  });

  it.each(['opencode', 'codemie-code'])('bounds a %s record by the later one in the same directory reached through a symlink', async (agentName) => {
    const t0 = Date.now() - 3 * HOUR;
    const repo = join(home, 'repo');
    const other = join(home, 'other');
    mkdirSync(repo);
    mkdirSync(other);
    // 'junction' avoids the Windows symlink privilege requirement; ignored elsewhere
    symlinkSync(repo, join(home, 'repo-link'), 'junction');
    const earlier = record({ agentName, startTime: t0, ownerPid: process.pid, workingDirectory: repo });
    save(earlier);
    save(record({ agentName, startTime: t0 + HOUR, ownerPid: process.pid, workingDirectory: join(home, 'repo-link') }));
    save(record({ agentName, startTime: t0 + 30 * 60 * 1000, ownerPid: process.pid, workingDirectory: other }));
    save(record({ agentName: 'claude', startTime: t0 + 20 * 60 * 1000, ownerPid: process.pid, workingDirectory: repo }));

    expect(await nextRecordStart(earlier)).toBe(t0 + HOUR);
  });

  it('bounds a pi record by the later one whose run ledger shares a transcript', async () => {
    const t0 = Date.now() - 3 * HOUR;
    const shared = join(home, 'pi-shared.jsonl');
    const own = join(home, 'pi-own.jsonl');
    writeFileSync(shared, '{}\n');
    writeFileSync(own, '{}\n');
    const pi = (startTime: number, transcripts: string[]) => {
      const r = record({ agentName: 'pi', startTime, ownerPid: process.pid });
      save(r);
      const ledger = transcripts.map((file) => JSON.stringify({ t: 'session', file }));
      writeFileSync(join(sessionsDir, `${r.sessionId}_pi-run.jsonl`), `${ledger.join('\n')}\n`);
      return r;
    };
    const earlier = pi(t0, [shared]);
    pi(t0 + 30 * 60 * 1000, [own]);
    pi(t0 + HOUR, [shared, own]);

    expect(await nextRecordStart(earlier)).toBe(t0 + HOUR);
  });

  it('sees a transcript a later pi record\'s run ledger gained after the first lookup', async () => {
    const t0 = Date.now() - 3 * HOUR;
    const shared = join(home, 'pi-late.jsonl');
    writeFileSync(shared, '{}\n');
    const earlier = record({ agentName: 'pi', startTime: t0, ownerPid: process.pid });
    const later = record({ agentName: 'pi', startTime: t0 + HOUR, ownerPid: process.pid });
    save(earlier);
    save(later);
    writeFileSync(join(sessionsDir, `${earlier.sessionId}_pi-run.jsonl`), `${JSON.stringify({ t: 'session', file: shared })}\n`);

    expect(await nextRecordStart(earlier)).toBeUndefined();

    // The later run links the transcript: only its ledger grows, its record file is not rewritten.
    writeFileSync(join(sessionsDir, `${later.sessionId}_pi-run.jsonl`), `${JSON.stringify({ t: 'session', file: shared })}\n`);
    expect(await nextRecordStart(earlier)).toBe(t0 + HOUR);
  });
});

describe('EPMCDME-17054 a legacy gate skip counts as delivered', () => {
  function completedWithPendingDeltas(endMetricSkipped: string): Session {
    const closed = record({ status: 'completed', endTime: Date.now(), provider: 'anthropic-subscription', endMetricSkipped });
    save(closed);
    writeFileSync(join(sessionsDir, `${closed.sessionId}_metrics.jsonl`), `${JSON.stringify({ recordId: 'r-1', syncStatus: 'pending', syncAttempts: 0 })}\n`);
    return closed;
  }

  it('a record skipped for no work consent leaves the queue with its pending deltas but no droppedAt', async () => {
    const closed = completedWithPendingDeltas('no-work-consent');

    await leaveQueue(closed, 'retry budget exhausted', Date.now());

    expect(load(closed.sessionId, 'completed_').droppedAt).toBeUndefined();
  });

  it('an end metric sent before a final gate verdict withheld the deltas: no droppedAt', async () => {
    const closed = record({ status: 'completed', endTime: Date.now(), provider: 'anthropic-subscription', endMetricSentAt: 1, legacyMetricsWithheld: 'consent-revoked' });
    save(closed);
    writeFileSync(join(sessionsDir, `${closed.sessionId}_metrics.jsonl`), `${JSON.stringify({ recordId: 'r-1', syncStatus: 'pending', syncAttempts: 0 })}\n`);

    await leaveQueue(closed, 'retry budget exhausted', Date.now());

    expect(load(closed.sessionId, 'completed_').droppedAt).toBeUndefined();
  });

  it('a record skipped for another reason with pending deltas is still marked dropped', async () => {
    const closed = completedWithPendingDeltas('no-analytics-config');

    await leaveQueue(closed, 'retry budget exhausted', Date.now());

    expect(load(closed.sessionId, 'completed_').droppedAt).toBeTypeOf('number');
  });

  it('a gate-skipped record with a pending conversation payload is still marked dropped', async () => {
    const closed = completedWithPendingDeltas('destination-held');
    writeFileSync(join(sessionsDir, `${closed.sessionId}_conversation.jsonl`), `${JSON.stringify({ status: 'pending', payload: { conversationId: 'c', history: [] }, timestamp: 1 })}\n`);

    await leaveQueue(closed, 'retry budget exhausted', Date.now());

    expect(load(closed.sessionId, 'completed_').droppedAt).toBeTypeOf('number');
  });
});

describe('EPMCDME-17068 the start pass reports outcomes to the delivery budget', () => {
  /** What the API clients note on the attempt's signal for one answer of the server. */
  function answering(status: number, bodyIsJson = true) {
    return pipeline({
      deliverSession: async (_id, config) => {
        const request = boundedRequest(30_000, { abortSignal: config.abortSignal });
        request.noteAnswer(status, bodyIsJson, false);
        request.dispose();
      },
    });
  }

  const pass = (hook: ReturnType<typeof pipeline>) => reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: hook }).done;

  it('4 launches of 503 then a healthy start: 0 dropped, 5 delivered', async () => {
    const records = Array.from({ length: 5 }, (_, i) => record({ status: 'completed', endTime: Date.now() - HOUR, startTime: Date.now() - (i + 1) * HOUR }));
    records.forEach((r) => save(r));

    for (let launch = 0; launch < 4; launch++) await pass(answering(503));

    for (const r of records) {
      expect(load(r.sessionId).droppedAt).toBeUndefined();
      expect(load(r.sessionId).deliveryRealAttempts).toBe(0);
    }
    const { renameSessionFiles } = await import('../session-generation.js');
    const healthy = pipeline({ deliverSession: async (id) => { await renameSessionFiles(id); } });
    await pass(healthy);

    expect(healthy.deliverSession).toHaveBeenCalledTimes(5);
    for (const r of records) expect(load(r.sessionId, 'completed_').droppedAt).toBeUndefined();
  });

  it('old-cap records are sent at the next healthy start', async () => {
    const transcript = join(home, 'transcript.jsonl');
    writeFileSync(transcript, '{}\n');
    const capped = record({ status: 'completed', endTime: Date.now() - HOUR, deliveryAttempts: 3, startTime: Date.now() - HOUR });
    const stranded = record({ localFinalizeFailures: 3, startTime: Date.now() - 2 * HOUR, correlation: { status: 'matched', retryCount: 0, agentSessionId: 'n', agentSessionFile: transcript } });
    save(capped);
    save(stranded);
    const hook = pipeline();

    await pass(hook);

    expect(hook.deliverSession.mock.calls.map(([id]) => id)).toEqual([capped.sessionId]);
    expect(hook.processEvent.mock.calls[0][0].transcript_path).toBe(transcript);
    expect(load(capped.sessionId).droppedAt).toBeUndefined();
  });

  it('25 h of failing with 2 counted attempts keeps the record; the 3rd counted attempt drops it', async () => {
    const failing = record({ status: 'completed', endTime: Date.now() - HOUR, deliveryFailingSince: Date.now() - 25 * HOUR, deliveryRealAttempts: 1 });
    save(failing);

    await pass(answering(404));
    expect(load(failing.sessionId)).toMatchObject({ deliveryRealAttempts: 2 });
    expect(load(failing.sessionId).droppedAt).toBeUndefined();

    await pass(answering(404));
    expect(load(failing.sessionId, 'completed_')).toMatchObject({ deliveryRealAttempts: 3, droppedReason: 'retry budget exhausted' });
    expect(load(failing.sessionId, 'completed_').droppedAt).toBeTypeOf('number');
  });

  it('a >24h 503 outage over 3 starts keeps the record, whatever the retry window is', async () => {
    vi.stubEnv('CODEMIE_DELIVERY_RETRY_WINDOW_MS', '1000');
    const outage = record({ status: 'completed', endTime: Date.now() - HOUR, deliveryFailingSince: Date.now() - 48 * HOUR });
    save(outage);

    for (let launch = 0; launch < 3; launch++) await pass(answering(503));

    expect(load(outage.sessionId)).toMatchObject({ deliveryRealAttempts: 0 });
    expect(load(outage.sessionId).droppedAt).toBeUndefined();
  });

  it.each([['401', 401], ['an expiry 403', 403]])('%s is no real attempt and the record stays queued', async (_case, status) => {
    const waiting = record({ status: 'completed', endTime: Date.now() - HOUR, deliveryRealAttempts: 2, deliveryFailingSince: Date.now() - 30 * HOUR });
    save(waiting);

    await pass(answering(status, false));

    expect(load(waiting.sessionId)).toMatchObject({ deliveryRealAttempts: 2 });
    expect(load(waiting.sessionId).droppedAt).toBeUndefined();
  });

  it('a send cut by the deadline leaves deliveryRealAttempts unchanged', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const cut = record({ status: 'completed', endTime: Date.now() - HOUR, deliveryRealAttempts: 1 });
      save(cut);
      let entered!: () => void;
      const requestSent = new Promise<void>((resolve) => { entered = resolve; });
      const hook = pipeline({
        deliverSession: async (_id, config) => {
          const request = boundedRequest(60_000, { deadlineMs: config.deadlineMs, abortSignal: config.abortSignal });
          entered();
          await new Promise((resolve) => request.signal.addEventListener('abort', resolve, { once: true }));
          request.noteOutcome(new DOMException('This operation was aborted', 'AbortError'));
          request.dispose();
        },
      });

      const running = reconcileOtherSessions({ env: launchEnv, ownSessionId: 'own', pipeline: hook });
      await requestSent;
      await vi.advanceTimersByTimeAsync(60_000);
      await running.done;

      expect(load(cut.sessionId).deliveryRealAttempts).toBe(1);
      expect(load(cut.sessionId).droppedAt).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('attemptResult', () => {
  it('a throw no request outcome explains is a local failure: no attempt', async () => {
    const { attemptResult } = await import('../stale-session-reconciliation.js');
    expect(attemptResult(new AbortController().signal, true)).toBe('not-attempt');
  });

  it('a processor failure the sync caught, with no request outcome, is a local failure: no attempt, the failing clock stays', async () => {
    const { attemptResult } = await import('../stale-session-reconciliation.js');
    const { noteLocalFailure } = await import('@/providers/plugins/sso/session/bounded-request.js');
    const signal = new AbortController().signal;
    noteLocalFailure(signal);
    expect(attemptResult(signal, false)).toBe('not-attempt');
  });

  it('a request outcome still wins over a caught local failure of the same attempt', async () => {
    const { attemptResult } = await import('../stale-session-reconciliation.js');
    const { noteLocalFailure } = await import('@/providers/plugins/sso/session/bounded-request.js');
    const signal = new AbortController().signal;
    const request = boundedRequest(1000, { abortSignal: signal });
    request.noteAnswer(404, true, false);
    request.dispose();
    noteLocalFailure(signal);
    expect(attemptResult(signal, false)).toBe('counted');
  });

  it('rejected credentials win over a counted answer of the same attempt', async () => {
    const { attemptResult } = await import('../stale-session-reconciliation.js');
    const { noteAuthFailure } = await import('@/providers/plugins/sso/session/bounded-request.js');
    const signal = new AbortController().signal;
    const request = boundedRequest(1000, { abortSignal: signal });
    request.noteAnswer(404, true, false);
    request.dispose();
    noteAuthFailure(signal);
    expect(attemptResult(signal, false)).toBe('auth');
  });

  it('an abort after a send that noted no failing outcome is no attempt: a deadline or an abandon never spends budget', async () => {
    const { attemptResult } = await import('../stale-session-reconciliation.js');
    const controller = new AbortController();
    noteSendAttempt(controller.signal);
    const request = boundedRequest(1000, { abortSignal: controller.signal });
    request.noteAnswer(200, true, true);
    request.dispose();
    controller.abort();
    expect(attemptResult(controller.signal, false)).toBe('not-attempt');
    expect(attemptResult(controller.signal, true)).toBe('not-attempt');
  });

  it('a 403 and a JSON 404 under one signal are an auth answer: the permission denial outranks the counted failure', async () => {
    const { attemptResult } = await import('../stale-session-reconciliation.js');
    for (const order of [[403, 404], [404, 403]]) {
      const signal = new AbortController().signal;
      for (const status of order) {
        const request = boundedRequest(1000, { abortSignal: signal });
        request.noteAnswer(status, true, false);
        request.dispose();
      }
      expect(attemptResult(signal, false)).toBe('auth');
    }
  });
});
