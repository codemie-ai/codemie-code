/**
 * Daemon status / state / conflict contract.
 *
 * Pins the pure state-machine behavior of `daemon-manager.ts` (readState /
 * writeState / clearState / checkStatus / isProcessAlive), the strict
 * `daemonMatchesRequest` matcher from `connect-orchestrator.ts`, and the
 * `proxy status --json` "stopped" output shape — all WITHOUT spawning a real
 * daemon or touching the network. Live-daemon coverage lives in
 * tests/integration/proxy-daemon-lifecycle.test.ts; the mocked-spawn path lives
 * in ./daemon-manager.test.ts. This file deliberately does NOT re-assert those.
 *
 * @group unit
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { mkdtempSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The analytics-project report prints only with an analytics connector connected: pinned here, never read from the machine.
vi.mock('../analytics-connectors.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../analytics-connectors.js')>()),
  hasActiveAnalyticsConnector: async () => true,
}));

import {
  readState,
  writeState,
  clearState,
  checkStatus,
  type DaemonState,
} from '../daemon-manager.js';
import { isProcessAlive, processStartedAt } from '../../../../utils/processes.js';
import {
  daemonMatchesRequest,
  type RequestedDaemonConfig,
} from '../connect-orchestrator.js';
import { createProxyCommand } from '../index.js';
import { getCodemieHome } from '../../../../utils/paths.js';

/** A fully-populated state, including every optional field, for round-trip fidelity. */
function makeFullState(overrides: Partial<DaemonState> = {}): DaemonState {
  return {
    pid: process.pid,
    port: 4001,
    url: 'http://localhost:4001',
    profile: 'work',
    gatewayKey: 'codemie-proxy',
    targetUrl: 'https://upstream.example.com',
    provider: 'ai-run-sso',
    project: 'team-project',
    syncApiUrl: 'https://api.example.com',
    syncCodeMieUrl: 'https://codemie.example.com',
    version: '0.17.0',
    desktopConnectedSince: '2026-11-16T10:00:00.000Z',
    startedAt: new Date(processStartedAt()).toISOString(),
    health: 'ok',
    healthReason: undefined,
    recoveryAttempts: 0,
    ...overrides,
  };
}

// A PID that is (effectively) guaranteed never to be a live process.
const DEAD_PID = 999999;

describe('daemon-manager: state file round-trip (explicit stateFile in a temp dir)', () => {
  let dir: string;
  let stateFile: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'codemie-daemon-state-'));
    stateFile = join(dir, 'proxy-daemon.json');
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('write → read preserves every field, including all optional metadata', async () => {
    const state = makeFullState();
    await writeState(state, stateFile);

    const read = await readState(stateFile);
    // Full-fidelity: the persisted JSON must round-trip byte-equivalently.
    expect(read).toEqual(state);
    // Spot-check optional fields the minimal fixtures elsewhere never exercise.
    expect(read?.version).toBe('0.17.0');
    expect(read?.desktopConnectedSince).toBe('2026-11-16T10:00:00.000Z');
    expect(read?.syncApiUrl).toBe('https://api.example.com');
    expect(read?.syncCodeMieUrl).toBe('https://codemie.example.com');
  });

  it('reads a state file that still holds telemetryMode and clientType with no error', async () => {
    const { writeFile } = await import('node:fs/promises');
    await writeFile(stateFile, JSON.stringify({
      ...makeFullState(),
      telemetryMode: 'claude-desktop',
      clientType: 'codemie-daemon',
    }), 'utf-8');

    await expect(readState(stateFile)).resolves.toMatchObject({ pid: process.pid, version: '0.17.0' });
  });

  it('write → clear → read yields null (full lifecycle)', async () => {
    await writeState(makeFullState(), stateFile);
    expect(existsSync(stateFile)).toBe(true);

    await clearState(stateFile);
    expect(existsSync(stateFile)).toBe(false);
    expect(await readState(stateFile)).toBeNull();
  });

  it('readState returns null on malformed JSON rather than throwing', async () => {
    // Probe pins current contract: parse failure is swallowed → null.
    const { writeFile } = await import('node:fs/promises');
    await writeFile(stateFile, '{ not valid json', 'utf-8');
    await expect(readState(stateFile)).resolves.toBeNull();
  });

  it('clearState is idempotent (second clear on a missing file does not throw)', async () => {
    await writeState(makeFullState(), stateFile);
    await clearState(stateFile);
    await expect(clearState(stateFile)).resolves.toBeUndefined();
  });
});

describe('daemon-manager: checkStatus', () => {
  let dir: string;
  let stateFile: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'codemie-daemon-status-'));
    stateFile = join(dir, 'proxy-daemon.json');
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('reports running=false and leaves no file when there is no state', async () => {
    const result = await checkStatus(stateFile);
    expect(result).toEqual({ running: false, state: null });
    expect(existsSync(stateFile)).toBe(false);
  });

  it('reports running=true and keeps the state file when the recorded PID is alive', async () => {
    await writeState(makeFullState({ pid: process.pid }), stateFile);

    const { running, state } = await checkStatus(stateFile);

    expect(running).toBe(true);
    expect(state?.pid).toBe(process.pid);
    // A live daemon's state file must survive the check.
    expect(existsSync(stateFile)).toBe(true);
  });

  it('reports running=false AND clears the stale state file when the PID is not alive', async () => {
    await writeState(makeFullState({ pid: DEAD_PID }), stateFile);
    expect(existsSync(stateFile)).toBe(true);

    const { running, state } = await checkStatus(stateFile);

    expect(running).toBe(false);
    expect(state).toBeNull();
    // Stale state must be garbage-collected on read.
    expect(existsSync(stateFile)).toBe(false);
  });
});

describe('daemon-manager: isProcessAlive', () => {
  it('is true for the current process', () => {
    expect(isProcessAlive(process.pid)).toBe(true);
  });

  it('is false for a definitely-dead PID', () => {
    expect(isProcessAlive(DEAD_PID)).toBe(false);
  });
});

describe('connect-orchestrator: daemonMatchesRequest matrix', () => {
  const baseState: DaemonState = makeFullState({ pid: 1234 });
  const request: RequestedDaemonConfig = {
    profile: 'work',
    port: 4001,
    project: 'team-project',
    provider: 'ai-run-sso',
    targetUrl: 'https://upstream.example.com',
  };

  it('matches when every dimension is identical', () => {
    expect(daemonMatchesRequest(baseState, request)).toBe(true);
  });

  it('does not match on a different profile', () => {
    expect(daemonMatchesRequest({ ...baseState, profile: 'other' }, request)).toBe(false);
  });

  it('does not match on a different port', () => {
    expect(daemonMatchesRequest({ ...baseState, port: 5005 }, request)).toBe(false);
  });

  it('does not match on a different project', () => {
    expect(daemonMatchesRequest({ ...baseState, project: 'other' }, request)).toBe(false);
  });

  it('does not match on a different provider', () => {
    expect(daemonMatchesRequest({ ...baseState, provider: 'other-provider' }, request)).toBe(false);
  });

  it('does not match on a different targetUrl', () => {
    expect(daemonMatchesRequest({ ...baseState, targetUrl: 'https://elsewhere' }, request)).toBe(false);
  });

  it('ignores provider when the request omits it', () => {
    const req = { ...request, provider: undefined };
    expect(daemonMatchesRequest({ ...baseState, provider: 'anything' }, req)).toBe(true);
  });

  it('ignores targetUrl when the request omits it', () => {
    const req = { ...request, targetUrl: undefined };
    expect(daemonMatchesRequest({ ...baseState, targetUrl: 'https://anything' }, req)).toBe(true);
  });
});

/** Lines of the analytics-project report only (ANSI colour stripped): the project line or warning, and the connect hint. */
function analyticsProjectReport(lines: string[]): boolean {
  // eslint-disable-next-line no-control-regex
  const plain = lines.map((line) => line.replace(/\u001b\[[0-9;]*m/g, '').trim());
  // A finding's fix hint is printed on the line below it (`<reason> — run: <command>`)
  return plain.length > 0 && plain.every((line) =>
    /^(Analytics project: |No proxy connection recorded|No background destination|Background destination not saved yet)|— run: /.test(line));
}

describe('proxy status --json: stopped shape (no live daemon)', () => {
  // The status action reads the DEFAULT state file under CODEMIE_HOME (an
  // isolated per-pid temp dir in the unit env). We guarantee absence up front so
  // checkStatus() resolves to "not running" and the stopped JSON branch is hit —
  // no socket, no health check, no network.
  const defaultStateFile = join(getCodemieHome(), 'proxy-daemon.json');
  const logSpy: string[] = [];
  let originalLog: typeof console.log;

  beforeEach(async () => {
    await clearState(defaultStateFile);
    logSpy.length = 0;
    originalLog = console.log;
    console.log = (...args: unknown[]) => {
      logSpy.push(args.map(String).join(' '));
    };
  });
  afterEach(async () => {
    console.log = originalLog;
    await clearState(defaultStateFile);
  });

  it('emits versioned schemaVersion 1 stopped payload as pretty JSON when nothing is running', async () => {
    const proxy = createProxyCommand();
    await proxy.parseAsync(['status', '--json'], { from: 'user' });

    expect(logSpy).toHaveLength(1);
    const parsed = JSON.parse(logSpy[0]);
    expect(parsed).toEqual({
      schemaVersion: 1,
      status: 'stopped',
      destination: { kind: 'none' },
      claudeOtlp: {
        hooksInstalled: false,
        maxHookTimeoutSec: null,
        otelEndpointConfigured: false,
      },
    });
    // No health-derived fields leak into the stopped payload.
    expect(parsed).not.toHaveProperty('url');
    expect(parsed).not.toHaveProperty('port');
    expect(parsed).not.toHaveProperty('level');
    expect(parsed).not.toHaveProperty('analytics');
  });

  it('includes ingest destination (without secret headers) and claudeOtlp summary in stopped JSON', async () => {
    const { writeIngestDestination, storedDestinationPath } = await import('@/agents/core/analytics-destination/stored-destination.js');
    const { getClaudeSettingsPath } = await import('@/agents/plugins/claude-code-otlp/claude-code-otlp.allowlist.js');
    const { mkdir, writeFile, rm } = await import('node:fs/promises');
    const { dirname } = await import('node:path');
    const settingsPath = getClaudeSettingsPath();
    await writeIngestDestination({
      ingestUrl: 'https://ingest.example.com/analytics',
      project: 'codeminions',
      consent: 'yes',
      receiverAssignsOwner: true,
      ingestHeaders: { Authorization: 'Bearer super-secret-value' },
      flushIntervalSeconds: 15,
    });
    await mkdir(dirname(settingsPath), { recursive: true });
    await writeFile(settingsPath, JSON.stringify({
      hooks: {
        PreToolUse: [{ matcher: '', hooks: [{ type: 'command', command: '/usr/bin/codemie hook --agent claude-code-otlp', timeout: 10 }] }],
        Stop: [{ matcher: '', hooks: [{ type: 'command', command: '/usr/bin/codemie hook --agent claude-code-otlp', timeout: 8 }] }],
      },
      env: {
        OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4999/v1/analytics/otlp',
        OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Bearer codemie-proxy',
      },
    }), 'utf-8');
    try {
      const proxy = createProxyCommand();
      await proxy.parseAsync(['status', '--json'], { from: 'user' });

      expect(logSpy).toHaveLength(1);
      expect(logSpy[0]).not.toContain('super-secret-value');
      const parsed = JSON.parse(logSpy[0]);
      expect(parsed).toEqual({
        schemaVersion: 1,
        status: 'stopped',
        destination: {
          kind: 'ingest',
          ingestUrl: 'https://ingest.example.com/analytics',
          project: 'codeminions',
          receiverAssignsOwner: true,
          flushIntervalSeconds: 15,
        },
        claudeOtlp: {
          hooksInstalled: true,
          maxHookTimeoutSec: 10,
          otelEndpointConfigured: true,
        },
      });
    } finally {
      await rm(storedDestinationPath(), { force: true });
      await rm(settingsPath, { force: true });
    }
  });

  it('prints "Status: stopped" in text mode and, with no state and no connection record, only that connect is to run (no delivery line)', async () => {
    const proxy = createProxyCommand();
    await proxy.parseAsync(['status'], { from: 'user' });

    expect(logSpy[0]).toBe('Status: stopped');
    // No target profile: the working directory's profile is no longer reported as the analytics destination (AC18).
    expect(logSpy.slice(1).filter((line) => !line.includes('No background destination — run codemie proxy connect'))).toEqual([]);
  });

  it('reads the state of a dead daemon as stopped and leaves its file byte-identical', async () => {
    const content = JSON.stringify(makeFullState({ pid: DEAD_PID }), null, 2);
    const { mkdir, writeFile, readFile } = await import('node:fs/promises');
    await mkdir(getCodemieHome(), { recursive: true });
    await writeFile(defaultStateFile, content, 'utf-8');

    const proxy = createProxyCommand();
    await proxy.parseAsync(['status'], { from: 'user' });

    expect(logSpy[0]).toBe('Status: stopped');
    expect(analyticsProjectReport(logSpy.slice(1))).toBe(true);
    expect(await readFile(defaultStateFile, 'utf-8')).toBe(content);
  });
});
