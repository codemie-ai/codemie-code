/**
 * DaemonManager state file utilities tests
 * @group unit
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import os, { tmpdir } from 'os';
import { join, basename } from 'path';
import { writeFile, readFile, readdir, unlink, mkdir, rm, rmdir, stat } from 'fs/promises';
import { existsSync } from 'fs';
import { createServer } from 'http';
import type { AddressInfo } from 'net';

// Override state file path before importing
const TEST_STATE_FILE = join(tmpdir(), `codemie-proxy-daemon-test-${Date.now()}.json`);
const DEFAULT_TEST_STATE_FILE = join(tmpdir(), 'proxy-daemon.json');
const DEFAULT_TEST_CONNECTION_FILE = join(tmpdir(), 'proxy-connection.json');
// `getDirname` is mocked below, so the install identity cannot infer its own package: the hand-off value is set.
vi.hoisted(() => {
  (globalThis as Record<symbol, unknown>)[Symbol.for('codemie.install-identity')] = {
    stableEntry: '/codemie-test/global/bin/codemie.js',
    globalRoot: '/codemie-test/global',
    codeRoot: '/codemie-test/global',
    version: '0.17.0',
    invokedAs: 'codemie',
  };
});
vi.mock('../../../../utils/paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../utils/paths.js')>();
  return {
    ...actual,
    getCodemieHome: () => tmpdir(),
    getCodemiePath: (...p: string[]) => join(tmpdir(), ...p),
    getDirname: () => tmpdir(),
    resolveHomeDir: (p: string) => p,
  };
});

vi.mock('../../../../utils/processes.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../utils/processes.js')>();
  return {
    ...actual,
    spawnDetached: vi.fn(),
    // The start comparison runs `ps`; tests that exercise it switch this to the real one with `ps` mocked
    isOwnerAlive: vi.fn(async () => true),
  };
});

// The CLI's own version is read from its package.json: `isOlderDaemon` tests pin it.
vi.mock('../../../../utils/cli-updater.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../utils/cli-updater.js')>()),
  getCurrentCliVersion: vi.fn(async () => '0.17.0'),
}));

import * as exec from '../../../../utils/exec.js';
import { getCurrentCliVersion } from '../../../../utils/cli-updater.js';
import { isOwnerAlive, isProcessAlive, processStartedAt, spawnDetached } from '../../../../utils/processes.js';
import { logger } from '../../../../utils/logger.js';

import {
  readState,
  writeState,
  clearState,
  checkStatus,
  daemonStartedAt,
  isDaemonAlive,
  isOlderDaemon,
  isOlderVersionDaemon,
  lacksConsentProtocol,
  DAEMON_CONSENT_PROTOCOL,
  spawnDaemon,
  stopDaemon,
  readConnectionRecord,
  readDaemonStatus,
  writeConnectionRecord,
  writeConnectionPort,
  clearLegacyClientIdentity,
  hasLegacyClientIdentity,
  seedConnectionRecord,
  type DaemonState,
} from '../daemon-manager.js';
import { readStateForStop, STOP_IDENTITY_TIMEOUT_MS } from '../daemon-stop-identity.js';
import { RESTART_IN_PROGRESS_REASON } from '../health-reasons.js';
import { fetchProxyHealth, SHALLOW_TIMEOUT_MS } from '../health-check.js';

/**
 * `/health` answers that are no JSON body: a refused connection, no answer within the deadline, a reset connection, a
 * rejection with a plain string, a rejection with `undefined`, a failure whose cause has no code, a 200 whose body read
 * is reset, a 502, an HTML page.
 */
const REFUSED = Symbol('refused');
const NO_ANSWER = Symbol('no answer');
const RESET = Symbol('reset');
const PLAIN_REJECT = Symbol('plain string');
const UNDEFINED_REJECT = Symbol('undefined');
const CODELESS = Symbol('cause without code');
const OWN_CODE = Symbol('own code');
const BODY_RESET = Symbol('body reset');
const NOT_OK = Symbol('502');
const NOT_JSON = Symbol('not JSON');
/** What `/health` answers per port; a port missing here refuses the connection, as no proxy listens on it. */
const healthAnswers = new Map<number, unknown>();
/** Answers given first, one per request, before `healthAnswers`. */
const healthQueue = new Map<number, unknown[]>();
const healthRequests: string[] = [];
/** `Date.now()` at each request. */
const healthRequestedAt: number[] = [];
const realFetch = globalThis.fetch;
// Never a real request: a proxy on this machine (the user's daemon on 4001) must not answer a test
vi.stubGlobal('fetch', vi.fn(async (url: string | URL) => {
  healthRequests.push(String(url));
  healthRequestedAt.push(Date.now());
  const port = Number(new URL(String(url)).port);
  const queued = healthQueue.get(port);
  const answer = queued?.length ? queued.shift() : healthAnswers.has(port) ? healthAnswers.get(port) : REFUSED;
  // The shapes Node's `fetch` rejects with: a refused loopback connection, and the deadline's abort.
  if (answer === REFUSED) {
    throw Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error(`connect ECONNREFUSED 127.0.0.1:${port}`), { code: 'ECONNREFUSED' }),
    });
  }
  if (answer === NO_ANSWER) throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  const reset = () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) });
  if (answer === RESET) throw reset();
  if (answer === PLAIN_REJECT) return Promise.reject('socket hang up');
  if (answer === UNDEFINED_REJECT) return Promise.reject(undefined);
  if (answer === OWN_CODE) throw Object.assign(new Error('write after end'), { code: 'EPIPE' });
  if (answer === CODELESS) throw Object.assign(new TypeError('fetch failed'), { cause: new Error('other side closed') });
  if (answer === BODY_RESET) {
    return Object.assign(new Response('{', { status: 200 }), { json: () => Promise.reject(reset()) });
  }
  if (answer === NOT_OK) return new Response('Bad Gateway', { status: 502 });
  if (answer === NOT_JSON) return new Response('<html>a web app</html>', { status: 200, headers: { 'content-type': 'text/html' } });
  return new Response(JSON.stringify(answer), { status: 200, headers: { 'content-type': 'application/json' } });
}));

const actualProcesses = await vi.importActual<typeof import('../../../../utils/processes.js')>('../../../../utils/processes.js');

const HOST_PLATFORM = process.platform;

/** `isDaemonAlive` runs the start check only off Windows: tests of that check pin the platform. */
function setPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value });
}

function killError(code: string): Error {
  return Object.assign(new Error(code), { code });
}

const SAMPLE_STATE: DaemonState = {
  pid: process.pid,
  port: 4001,
  url: 'http://localhost:4001',
  profile: 'default',
  gatewayKey: 'codemie-proxy',
  startedAt: new Date(processStartedAt()).toISOString(),
};

describe('readState', () => {
  afterEach(async () => { try { await unlink(TEST_STATE_FILE); } catch { /* ignore */ } });

  it('returns null when state file does not exist', async () => {
    expect(await readState(TEST_STATE_FILE)).toBeNull();
  });

  it('returns parsed state when file exists', async () => {
    await writeFile(TEST_STATE_FILE, JSON.stringify(SAMPLE_STATE), 'utf-8');
    const state = await readState(TEST_STATE_FILE);
    expect(state?.pid).toBe(SAMPLE_STATE.pid);
    expect(state?.url).toBe(SAMPLE_STATE.url);
  });

  it('reads daemon state files without optional client metadata', async () => {
    await writeFile(TEST_STATE_FILE, JSON.stringify(SAMPLE_STATE), 'utf-8');

    const state = await readState(TEST_STATE_FILE);

    expect(state).toMatchObject(SAMPLE_STATE);
    expect(state?.clientType).toBeUndefined();
  });
});

describe('readStateForStop', () => {
  afterEach(async () => { try { await unlink(TEST_STATE_FILE); } catch { /* ignore */ } });

  it('returns null when the state file does not exist', async () => {
    expect(await readStateForStop(TEST_STATE_FILE)).toBeNull();
  });

  it('returns the parsed state when the file exists', async () => {
    await writeFile(TEST_STATE_FILE, JSON.stringify(SAMPLE_STATE), 'utf-8');
    expect(await readStateForStop(TEST_STATE_FILE)).toEqual(SAMPLE_STATE);
  });

  it('returns unreadable for a body that is not JSON', async () => {
    await writeFile(TEST_STATE_FILE, '{not json', 'utf-8');
    expect(await readStateForStop(TEST_STATE_FILE)).toBe('unreadable');
  });

  it('returns unreadable for a read error other than a missing file', async () => {
    // A directory at the state path: readFile fails with EISDIR.
    await mkdir(TEST_STATE_FILE);
    try {
      expect(await readStateForStop(TEST_STATE_FILE)).toBe('unreadable');
    } finally {
      await rmdir(TEST_STATE_FILE);
    }
  });
});

describe('writeState', () => {
  afterEach(async () => { try { await unlink(TEST_STATE_FILE); } catch { /* ignore */ } });

  it('writes state atomically (file is readable immediately after)', async () => {
    await writeState(SAMPLE_STATE, TEST_STATE_FILE);
    expect(existsSync(TEST_STATE_FILE)).toBe(true);
    const state = await readState(TEST_STATE_FILE);
    expect(state?.port).toBe(4001);
  });

  it('does not leave a .tmp file behind', async () => {
    await writeState(SAMPLE_STATE, TEST_STATE_FILE);
    expect(existsSync(`${TEST_STATE_FILE}.${process.pid}.tmp`)).toBe(false);
  });

  it('writes through a temp file named by its own pid', async () => {
    // A directory in the way of the per-process temp name: only a writer that uses it fails
    const tmp = `${TEST_STATE_FILE}.${process.pid}.tmp`;
    await mkdir(tmp);
    try {
      await expect(writeState(SAMPLE_STATE, TEST_STATE_FILE)).rejects.toThrow(tmp);
    } finally {
      await rmdir(tmp);
    }
  });
});

describe('clearState', () => {
  it('removes the state file if it exists', async () => {
    await writeFile(TEST_STATE_FILE, '{}', 'utf-8');
    await clearState(TEST_STATE_FILE);
    expect(existsSync(TEST_STATE_FILE)).toBe(false);
  });

  it('does not throw when file does not exist', async () => {
    await expect(clearState(TEST_STATE_FILE)).resolves.not.toThrow();
  });
});

describe('isProcessAlive', () => {
  it('returns true for current process', () => {
    expect(isProcessAlive(process.pid)).toBe(true);
  });

  it('returns false for non-existent PID', () => {
    expect(isProcessAlive(9999999)).toBe(false);
  });
});

describe('daemonStartedAt', () => {
  it('is the start of the daemon process, not the moment the state is written', () => {
    const processStart = Date.now() - process.uptime() * 1000;
    expect(Math.abs(Date.parse(daemonStartedAt()) - processStart)).toBeLessThanOrEqual(50);
  });
});

describe('checkStatus', () => {
  afterEach(async () => {
    setPlatform(HOST_PLATFORM);
    vi.restoreAllMocks();
    vi.mocked(isOwnerAlive).mockImplementation(async () => true);
    try { await unlink(TEST_STATE_FILE); } catch { /* ignore */ }
  });

  it('returns running=false when no state file', async () => {
    const { running } = await checkStatus(TEST_STATE_FILE);
    expect(running).toBe(false);
  });

  it.each([
    ['an empty', ''],
    ['an unparsable', '{'],
  ])('reads %s state file as no daemon at a start and leaves the file in place', async (_label, content) => {
    await writeFile(TEST_STATE_FILE, content, 'utf-8');

    expect(await readState(TEST_STATE_FILE)).toBeNull();
    expect(await checkStatus(TEST_STATE_FILE)).toEqual({ running: false, state: null });
    expect(await readFile(TEST_STATE_FILE, 'utf-8')).toBe(content);
  });

  it('returns running=true when state file has alive PID', async () => {
    await writeState({ ...SAMPLE_STATE, pid: process.pid }, TEST_STATE_FILE);
    const { running, state } = await checkStatus(TEST_STATE_FILE);
    expect(running).toBe(true);
    expect(state?.pid).toBe(process.pid);
    expect(existsSync(TEST_STATE_FILE)).toBe(true);
  });

  it('returns running=false and cleans stale state when PID is dead', async () => {
    await writeState({ ...SAMPLE_STATE, pid: 9999999 }, TEST_STATE_FILE);
    const { running } = await checkStatus(TEST_STATE_FILE);
    expect(running).toBe(false);
    expect(existsSync(TEST_STATE_FILE)).toBe(false);
  });

  it.each(['EPERM', 'ESRCH'])('returns running=false and cleans the state when kill(pid, 0) fails with %s', async (code) => {
    await writeState({ ...SAMPLE_STATE, pid: 4242 }, TEST_STATE_FILE);
    vi.spyOn(process, 'kill').mockImplementation(() => { throw killError(code); });

    expect(await checkStatus(TEST_STATE_FILE)).toEqual({ running: false, state: null });
    expect(existsSync(TEST_STATE_FILE)).toBe(false);
  });

  it('returns running=false and cleans the state when the live pid fails the start check', async () => {
    setPlatform('linux');
    await writeState({ ...SAMPLE_STATE, pid: 4242 }, TEST_STATE_FILE);
    vi.spyOn(process, 'kill').mockImplementation(() => true);
    vi.mocked(isOwnerAlive).mockResolvedValue(false);

    expect(await checkStatus(TEST_STATE_FILE)).toEqual({ running: false, state: null });
    expect(existsSync(TEST_STATE_FILE)).toBe(false);
  });

  it('returns running=true when the live pid passes the start check', async () => {
    setPlatform('linux');
    await writeState({ ...SAMPLE_STATE, pid: 4242 }, TEST_STATE_FILE);
    vi.spyOn(process, 'kill').mockImplementation(() => true);

    expect((await checkStatus(TEST_STATE_FILE)).running).toBe(true);
    expect(existsSync(TEST_STATE_FILE)).toBe(true);
  });

  describe('on Windows', () => {
    beforeEach(() => {
      setPlatform('win32');
      // A start check that ran would read the daemon gone
      vi.mocked(isOwnerAlive).mockResolvedValue(false);
    });

    it('returns running=true from the pid check alone, without the start check', async () => {
      await writeState({ ...SAMPLE_STATE, pid: 4242 }, TEST_STATE_FILE);
      vi.spyOn(process, 'kill').mockImplementation(() => true);

      expect((await checkStatus(TEST_STATE_FILE)).running).toBe(true);
      expect(existsSync(TEST_STATE_FILE)).toBe(true);
    });

    it('returns running=false when kill(pid, 0) fails with EPERM', async () => {
      await writeState({ ...SAMPLE_STATE, pid: 4242 }, TEST_STATE_FILE);
      vi.spyOn(process, 'kill').mockImplementation(() => { throw killError('EPERM'); });

      expect(await checkStatus(TEST_STATE_FILE)).toEqual({ running: false, state: null });
      expect(existsSync(TEST_STATE_FILE)).toBe(false);
    });
  });

  describe('the start comparison', () => {
    const NOW = Date.parse('2026-10-31T12:00:00Z');
    const originalPlatform = process.platform;
    let ps: ReturnType<typeof vi.spyOn>;

    /** `ps` reports the live pid running for `etime`: its real start is NOW minus that. */
    function psReports(etime: string): void {
      ps.mockResolvedValue({ code: 0, stdout: `${etime}\n`, stderr: '' });
    }

    beforeEach(() => {
      Object.defineProperty(process, 'platform', { value: 'darwin' });
      vi.spyOn(Date, 'now').mockReturnValue(NOW);
      vi.spyOn(process, 'kill').mockImplementation(() => true);
      ps = vi.spyOn(exec, 'exec');
      vi.mocked(isOwnerAlive).mockImplementation(actualProcesses.isOwnerAlive);
    });

    afterEach(() => {
      Object.defineProperty(process, 'platform', { value: originalPlatform });
    });

    it('returns running=false and cleans the state when the live pid started over 60 s after the recorded start', async () => {
      // A reused pid: its process started 2 minutes after the daemon recorded its own start
      psReports('05:00');
      await writeState({ ...SAMPLE_STATE, pid: 4242, startedAt: new Date(NOW - 420_000).toISOString() }, TEST_STATE_FILE);

      expect(await checkStatus(TEST_STATE_FILE)).toEqual({ running: false, state: null });
      expect(existsSync(TEST_STATE_FILE)).toBe(false);
    });

    it('returns running=true for an old-format state written 10 minutes after the daemon started', async () => {
      psReports('20:00');
      await writeState({ ...SAMPLE_STATE, pid: 4242, startedAt: new Date(NOW - 600_000).toISOString() }, TEST_STATE_FILE);

      expect((await checkStatus(TEST_STATE_FILE)).running).toBe(true);
      expect(existsSync(TEST_STATE_FILE)).toBe(true);
    });

    it('returns running=true after a backward wall-clock step puts the real start 2 minutes before the recorded one', async () => {
      psReports('05:00');
      await writeState({ ...SAMPLE_STATE, pid: 4242, startedAt: new Date(NOW - 180_000).toISOString() }, TEST_STATE_FILE);

      expect((await checkStatus(TEST_STATE_FILE)).running).toBe(true);
    });

    it('judges a state without a start time by its pid alone', async () => {
      ps.mockRejectedValue(new Error('ps must not run without a start time'));
      const { startedAt: _omitted, ...withoutStart } = SAMPLE_STATE;
      await writeState({ ...withoutStart, pid: 4242 } as DaemonState, TEST_STATE_FILE);
      expect((await checkStatus(TEST_STATE_FILE)).running).toBe(true);
      expect(existsSync(TEST_STATE_FILE)).toBe(true);
    });
  });
});

describe('readDaemonStatus', () => {
  afterEach(async () => { try { await unlink(TEST_STATE_FILE); } catch { /* ignore */ } });

  it('reads the state of a dead daemon as stopped and leaves its file byte-identical', async () => {
    const content = JSON.stringify({ ...SAMPLE_STATE, pid: 9999999 }, null, 2);
    await writeFile(TEST_STATE_FILE, content, 'utf-8');

    expect(await readDaemonStatus(TEST_STATE_FILE)).toEqual({ running: false, state: null });
    expect(await readFile(TEST_STATE_FILE, 'utf-8')).toBe(content);
  });

  it('reads a live daemon as running with its state', async () => {
    await writeState(SAMPLE_STATE, TEST_STATE_FILE);

    expect(await readDaemonStatus(TEST_STATE_FILE)).toEqual({ running: true, state: SAMPLE_STATE });
  });
});

describe('stopDaemon', () => {
  afterEach(async () => {
    setPlatform(HOST_PLATFORM);
    vi.restoreAllMocks();
    try { await unlink(DEFAULT_TEST_STATE_FILE); } catch { /* ignore */ }
  });

  it('clears the state without throwing when its pid now belongs to another user', async () => {
    await writeState({ ...SAMPLE_STATE, pid: 4242 }, DEFAULT_TEST_STATE_FILE);
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    });

    await expect(stopDaemon()).resolves.toBe(true);

    expect(existsSync(DEFAULT_TEST_STATE_FILE)).toBe(false);
  });

  it('confirms the daemon once, then waits on its pid alone and sends SIGKILL after 5 s of SIGTERM', async () => {
    setPlatform('linux');
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    await writeState({ ...SAMPLE_STATE, pid: 4242 }, DEFAULT_TEST_STATE_FILE);
    // The start check holds only once: a wait loop that re-ran it would read the daemon gone and never escalate
    vi.mocked(isOwnerAlive).mockResolvedValueOnce(true).mockResolvedValue(false);
    const signals: Array<string | number | undefined> = [];
    let killed = false;
    vi.spyOn(process, 'kill').mockImplementation((_pid, signal) => {
      if (signal === 'SIGTERM' || signal === 'SIGKILL') {
        signals.push(signal);
        killed = signal === 'SIGKILL';
        return true;
      }
      if (killed) throw killError('ESRCH');
      return true;
    });

    try {
      let done = false;
      const stopping = stopDaemon().finally(() => { done = true; });
      while (!done) {
        await vi.advanceTimersByTimeAsync(100);
        await new Promise<void>(resolve => setImmediate(resolve));
      }
      await stopping;
    } finally {
      vi.useRealTimers();
      vi.mocked(isOwnerAlive).mockImplementation(async () => true);
    }

    expect(signals).toEqual(['SIGTERM', 'SIGKILL']);
    expect(existsSync(DEFAULT_TEST_STATE_FILE)).toBe(false);
  });

  it('with graceful: false sends SIGKILL at once and no SIGTERM, so the daemon runs no shutdown flush', async () => {
    setPlatform('linux');
    await writeState({ ...SAMPLE_STATE, pid: 4242 }, DEFAULT_TEST_STATE_FILE);
    vi.mocked(isOwnerAlive).mockResolvedValueOnce(true).mockResolvedValue(false);
    const signals: Array<string | number | undefined> = [];
    let killed = false;
    vi.spyOn(process, 'kill').mockImplementation((_pid, signal) => {
      if (signal === 'SIGTERM' || signal === 'SIGKILL') {
        signals.push(signal);
        killed = signal === 'SIGKILL';
        return true;
      }
      if (killed) throw killError('ESRCH');
      return true;
    });

    let gone: boolean | undefined;
    try {
      gone = await stopDaemon({ graceful: false });
    } finally {
      vi.mocked(isOwnerAlive).mockImplementation(async () => true);
    }

    expect(signals).toEqual(['SIGKILL']);
    expect(gone).toBe(true);
    expect(existsSync(DEFAULT_TEST_STATE_FILE)).toBe(false);
  });

  it('answers false when the pid is still alive after the SIGKILL wait, and keeps the state so a retry finds the daemon', async () => {
    setPlatform('linux');
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    await writeState({ ...SAMPLE_STATE, pid: 4242 }, DEFAULT_TEST_STATE_FILE);
    vi.mocked(isOwnerAlive).mockResolvedValueOnce(true).mockResolvedValue(false);
    // Every signal is accepted and the pid never dies.
    vi.spyOn(process, 'kill').mockImplementation(() => true);

    try {
      let done = false;
      const stopping = stopDaemon({ graceful: false }).finally(() => { done = true; });
      while (!done) {
        await vi.advanceTimersByTimeAsync(100);
        await new Promise<void>(resolve => setImmediate(resolve));
      }
      expect(await stopping).toBe(false);
    } finally {
      vi.useRealTimers();
      vi.mocked(isOwnerAlive).mockImplementation(async () => true);
    }

    expect(existsSync(DEFAULT_TEST_STATE_FILE)).toBe(true);
  });

  it('answers true with no daemon state', async () => {
    await expect(stopDaemon()).resolves.toBe(true);
  });
});

describe('stopDaemon on Windows', () => {
  const PORT = 47125;
  const OTHER_PORT = 47126;
  const RECORD = join(tmpdir(), 'proxy-daemon-unproven.json');
  const STATE: DaemonState = { ...SAMPLE_STATE, pid: 4242, port: PORT, version: '0.17.8' };
  const PROVEN = { status: 'ok', port: PORT, pid: 4242 };
  const NO_ANSWER_ERROR =
    `Tool proxy-daemon failed: the process at pid 4242 could not be confirmed as the proxy daemon (no answer on port ${PORT} within 5 s), ` +
    'so it was not stopped; if Task Manager shows it as node.exe running CodeMie, end it, else restart Windows; then run the command again';
  const REFUSED_CAUSE = `port ${PORT} refuses connections and the daemon's state records a failed restart`;

  beforeEach(() => {
    setPlatform('win32');
    healthAnswers.clear();
    healthQueue.clear();
    healthRequests.length = 0;
    healthRequestedAt.length = 0;
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
  });

  afterEach(async () => {
    vi.useRealTimers();
    setPlatform(HOST_PLATFORM);
    vi.restoreAllMocks();
    vi.mocked(isOwnerAlive).mockImplementation(async () => true);
    healthAnswers.clear();
    healthQueue.clear();
    for (const file of [DEFAULT_TEST_STATE_FILE, RECORD]) {
      try { await unlink(file); } catch { /* ignore */ }
    }
  });

  /** Pid 4242 answers `kill(pid, 0)` until one of `diesOn` was sent to it; SIGTERM / SIGKILL are recorded. */
  function livePid(diesOn: string[] = ['SIGTERM', 'SIGKILL']): string[] {
    const signals: string[] = [];
    vi.spyOn(process, 'kill').mockImplementation((_pid, signal) => {
      if (signal === 'SIGTERM' || signal === 'SIGKILL') {
        signals.push(signal);
        return true;
      }
      if (signals.some(sent => diesOn.includes(sent))) throw killError('ESRCH');
      return true;
    });
    return signals;
  }

  /** Runs the stop to its end, advancing the faked timers. */
  async function runStop(options?: Parameters<typeof stopDaemon>[0]): Promise<{ result?: boolean; error?: Error }> {
    let done = false;
    const stopping = stopDaemon(options).finally(() => { done = true; });
    stopping.catch(() => undefined);
    while (!done) {
      await vi.advanceTimersByTimeAsync(100);
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    return stopping.then(result => ({ result }), (error: Error) => ({ error }));
  }

  async function arrange(state: Partial<DaemonState> & Record<string, unknown> = {}): Promise<void> {
    await writeState({ ...STATE, ...state } as DaemonState, DEFAULT_TEST_STATE_FILE);
  }

  it('the pid and port answered: SIGTERM, true once the pid is gone, one request', async () => {
    healthAnswers.set(PORT, PROVEN);
    const signals = livePid();
    await arrange();

    expect(await runStop()).toEqual({ result: true });
    expect(signals).toEqual(['SIGTERM']);
    expect(healthRequests).toEqual([`http://127.0.0.1:${PORT}/health`]);
    expect(existsSync(DEFAULT_TEST_STATE_FILE)).toBe(false);
  });

  it('asks /health with the stop\'s 5 s deadline, not the shallow one', async () => {
    const deadlines = vi.spyOn(AbortSignal, 'timeout');
    healthAnswers.set(PORT, PROVEN);
    livePid();
    await arrange();

    await runStop();

    const asked = deadlines.mock.calls.map(([ms]) => ms);
    deadlines.mockRestore();
    expect(asked).toEqual([5000]);
  });

  it.each([
    ['0.16.4', ['SIGTERM']],
    ['0.17.8', []],
    [undefined, ['SIGTERM']],
  ])('an answer with no pid over a state of version %s: signals %j', async (version, expected) => {
    healthAnswers.set(PORT, { status: 'ok', port: PORT });
    const signals = livePid();
    await arrange({ version });

    expect(await runStop()).toEqual({ result: true });
    expect(signals).toEqual(expected);
    expect(healthRequests).toEqual([`http://127.0.0.1:${PORT}/health`]);
    expect(existsSync(DEFAULT_TEST_STATE_FILE)).toBe(false);
  });

  it('a version that is not a string and an answer with no pid: no signal, true, the state removed', async () => {
    healthAnswers.set(PORT, { status: 'ok', port: PORT });
    const signals = livePid();
    await arrange({ version: 42 });

    expect(await runStop()).toEqual({ result: true });
    expect(signals).toEqual([]);
    expect(existsSync(DEFAULT_TEST_STATE_FILE)).toBe(false);
  });

  it('refused twice: no signal, true, the state removed, two requests 1500 ms apart', async () => {
    const signals = livePid();
    await arrange();

    expect(await runStop()).toEqual({ result: true });
    expect(signals).toEqual([]);
    expect(healthRequests).toHaveLength(2);
    expect(healthRequestedAt[1] - healthRequestedAt[0]).toBe(1500);
    expect(existsSync(DEFAULT_TEST_STATE_FILE)).toBe(false);
  });

  it('refused, then the pid and port answered: SIGTERM', async () => {
    healthQueue.set(PORT, [REFUSED]);
    healthAnswers.set(PORT, PROVEN);
    const signals = livePid();
    await arrange();

    expect(await runStop()).toEqual({ result: true });
    expect(signals).toEqual(['SIGTERM']);
    expect(healthRequests).toHaveLength(2);
    expect(healthRequestedAt[1] - healthRequestedAt[0]).toBe(1500);
  });

  it.each([
    ['the in-process restart failed: x', REFUSED_CAUSE],
    ['Proxy did not recover after 3 restart attempts. Run codemie proxy restart', REFUSED_CAUSE],
    ['the in-process restart is in progress', `port ${PORT} refuses connections while the daemon's state records a restart in progress`],
  ])('refused twice over a state whose healthReason is %j: the throw, no signal, the state kept, the record written', async (healthReason, cause) => {
    const signals = livePid();
    await arrange({ health: 'unhealthy', healthReason });

    const { error } = await runStop();

    expect(error?.message).toContain(`(${cause})`);
    expect(signals).toEqual([]);
    expect(existsSync(DEFAULT_TEST_STATE_FILE)).toBe(true);
    expect(JSON.parse(await readFile(RECORD, 'utf-8'))).toMatchObject({ pid: 4242, port: PORT, startedAt: STATE.startedAt, cause });
  });

  /** The first `/health` of the stop runs `change` on the state file, then refuses as the stub does. */
  function changeStateAtFirstAsk(change: () => Promise<void>): void {
    const refuse = vi.mocked(globalThis.fetch).getMockImplementation()!;
    vi.mocked(globalThis.fetch).mockImplementationOnce(async (url) => {
      await change();
      return refuse(url);
    });
  }

  it('a restart mark written after the stop read the state, inside the first ask: the in-progress throw, no signal, the state kept, the record written', async () => {
    changeStateAtFirstAsk(() => arrange({ health: 'unhealthy', healthReason: RESTART_IN_PROGRESS_REASON }));
    const signals = livePid();
    await arrange();

    const { error } = await runStop();

    const cause = `port ${PORT} refuses connections while the daemon's state records a restart in progress`;
    expect(error?.message).toContain(`(${cause})`);
    expect(signals).toEqual([]);
    expect(existsSync(DEFAULT_TEST_STATE_FILE)).toBe(true);
    expect(JSON.parse(await readFile(RECORD, 'utf-8'))).toMatchObject({ pid: 4242, port: PORT, startedAt: STATE.startedAt, cause });
  });

  it.each([
    ['another pid', { pid: 5151 }],
    ['the same pid and another startedAt', { startedAt: '2020-01-01T00:00:00.000Z' }],
  ])('the state rewritten during the asks with %s and the in-progress reason: no signal, true', async (_case, other) => {
    changeStateAtFirstAsk(() => arrange({ ...other, health: 'unhealthy', healthReason: RESTART_IN_PROGRESS_REASON }));
    const signals = livePid();
    await arrange();

    expect(await runStop()).toEqual({ result: true });
    expect(signals).toEqual([]);
  });

  it('the state file removed during the asks: no signal, true', async () => {
    changeStateAtFirstAsk(() => unlink(DEFAULT_TEST_STATE_FILE));
    const signals = livePid();
    await arrange({ health: 'unhealthy', healthReason: RESTART_IN_PROGRESS_REASON });

    expect(await runStop()).toEqual({ result: true });
    expect(signals).toEqual([]);
  });

  it('refused twice, the state file replaced during the asks by a body that is not JSON: the throw, no signal, the state kept, the record written', async () => {
    changeStateAtFirstAsk(() => writeFile(DEFAULT_TEST_STATE_FILE, '{not json', 'utf-8'));
    const signals = livePid();
    await arrange();

    const { error } = await runStop();

    const cause = `port ${PORT} refuses connections and the daemon's state cannot be read`;
    expect(error?.message).toContain(`(${cause})`);
    expect(signals).toEqual([]);
    expect(await readFile(DEFAULT_TEST_STATE_FILE, 'utf-8')).toBe('{not json');
    expect(JSON.parse(await readFile(RECORD, 'utf-8'))).toMatchObject({ pid: 4242, port: PORT, startedAt: STATE.startedAt, cause });
  });

  it('a state started 2 min before the machine\'s boot, refused twice, the state file replaced during the asks by a body that is not JSON: no signal, true', async () => {
    // The uptime runs with the faked clock, so the boot stays where it is however far the stop's real I/O moves that clock.
    const boot = Date.now() - 60_000;
    vi.spyOn(os, 'uptime').mockImplementation(() => (Date.now() - boot) / 1000);
    changeStateAtFirstAsk(() => writeFile(DEFAULT_TEST_STATE_FILE, '{not json', 'utf-8'));
    const signals = livePid();
    await arrange({ startedAt: new Date(boot - 120_000).toISOString() });

    expect(await runStop()).toEqual({ result: true });
    expect(signals).toEqual([]);
  });

  it('the state begins with the in-progress reason and is rewritten with none during the asks, refused a third time: no signal, true', async () => {
    changeStateAtFirstAsk(() => arrange());
    const signals = livePid();
    await arrange({ health: 'unhealthy', healthReason: RESTART_IN_PROGRESS_REASON });

    expect(await runStop()).toEqual({ result: true });
    expect(signals).toEqual([]);
    expect(healthRequests).toHaveLength(3);
  });

  it('refused twice, the state rewritten during the asks with the same pid and startedAt and no mark, the third ask proves the daemon: SIGTERM', async () => {
    healthQueue.set(PORT, [REFUSED, REFUSED]);
    healthAnswers.set(PORT, PROVEN);
    changeStateAtFirstAsk(() => arrange({ health: 'ok' }));
    const signals = livePid();
    await arrange({ health: 'unhealthy', healthReason: RESTART_IN_PROGRESS_REASON });

    expect(await runStop()).toEqual({ result: true });
    expect(signals).toEqual(['SIGTERM']);
    expect(healthRequests).toHaveLength(3);
  });

  it('refused twice, the state rewritten during the asks with the same pid and startedAt and no mark, no answer to the third ask: the throw, no signal, the state kept, the record written', async () => {
    healthQueue.set(PORT, [REFUSED, REFUSED]);
    healthAnswers.set(PORT, NO_ANSWER);
    changeStateAtFirstAsk(() => arrange({ health: 'ok' }));
    const signals = livePid();
    await arrange({ health: 'unhealthy', healthReason: RESTART_IN_PROGRESS_REASON });

    expect((await runStop()).error?.message).toBe(NO_ANSWER_ERROR);
    expect(signals).toEqual([]);
    expect(healthRequests).toHaveLength(3);
    expect(existsSync(DEFAULT_TEST_STATE_FILE)).toBe(true);
    expect(JSON.parse(await readFile(RECORD, 'utf-8'))).toMatchObject({
      pid: 4242, port: PORT, startedAt: STATE.startedAt, cause: `no answer on port ${PORT} within 5 s`,
    });
  });

  it.each([
    [{ health: 'unhealthy', healthReason: 'SSO credentials not found; run codemie profile login' }],
    [{ health: 'ok' }],
    [{}],
  ])('refused twice over a state %j: no signal, true, the state removed', async (health) => {
    const signals = livePid();
    await arrange(health as Partial<DaemonState>);

    expect(await runStop()).toEqual({ result: true });
    expect(signals).toEqual([]);
    expect(existsSync(DEFAULT_TEST_STATE_FILE)).toBe(false);
  });

  it('a state started 2 min before the machine\'s boot and no answer: no signal, true, the state removed', async () => {
    // The uptime runs with the faked clock, so the boot stays where it is however far the stop's real I/O moves that clock.
    const boot = Date.now() - 60_000;
    vi.spyOn(os, 'uptime').mockImplementation(() => (Date.now() - boot) / 1000);
    healthAnswers.set(PORT, NO_ANSWER);
    const signals = livePid();
    await arrange({ startedAt: new Date(boot - 120_000).toISOString() });

    expect(await runStop()).toEqual({ result: true });
    expect(signals).toEqual([]);
    expect(existsSync(DEFAULT_TEST_STATE_FILE)).toBe(false);
  });

  it('a state started 30 s before the machine\'s boot, within the clock margin, and no answer: the throw, the state kept', async () => {
    // The uptime runs with the faked clock, so the boot stays where it is however far the stop's real I/O moves that clock.
    const boot = Date.now() - 60_000;
    vi.spyOn(os, 'uptime').mockImplementation(() => (Date.now() - boot) / 1000);
    healthAnswers.set(PORT, NO_ANSWER);
    const signals = livePid();
    await arrange({ startedAt: new Date(boot - 30_000).toISOString() });

    expect((await runStop()).error?.message).toBe(NO_ANSWER_ERROR);
    expect(signals).toEqual([]);
    expect(existsSync(DEFAULT_TEST_STATE_FILE)).toBe(true);
  });

  it.each([
    ['another pid', { status: 'ok', port: PORT, pid: 5151 }],
    ['another port', { status: 'ok', port: OTHER_PORT, pid: 4242 }],
    ['a non-200 answer', NOT_OK],
    ['a body that is not JSON', NOT_JSON],
  ])('%s: no signal, true, the state removed', async (_case, answer) => {
    healthAnswers.set(PORT, answer);
    const signals = livePid();
    await arrange();

    expect(await runStop()).toEqual({ result: true });
    expect(signals).toEqual([]);
    expect(existsSync(DEFAULT_TEST_STATE_FILE)).toBe(false);
  });

  it('no answer: rejects with the not-proven message, no signal, the state file kept', async () => {
    healthAnswers.set(PORT, NO_ANSWER);
    const signals = livePid();
    await arrange();

    const { error } = await runStop();

    expect(error?.message).toBe(NO_ANSWER_ERROR);
    expect(signals).toEqual([]);
    expect(existsSync(DEFAULT_TEST_STATE_FILE)).toBe(true);
  });

  it('a reset connection: the not-proven throw naming ECONNRESET, no signal, the state kept', async () => {
    healthAnswers.set(PORT, RESET);
    const signals = livePid();
    await arrange();

    expect((await runStop()).error?.message).toBe(
      NO_ANSWER_ERROR.replace(`(no answer on port ${PORT} within 5 s)`, `(port ${PORT} failed the request: ECONNRESET)`)
    );
    expect(signals).toEqual([]);
    expect(existsSync(DEFAULT_TEST_STATE_FILE)).toBe(true);
  });

  it('a rejection with a plain string: the not-proven throw naming it, no signal, the state kept', async () => {
    healthAnswers.set(PORT, PLAIN_REJECT);
    const signals = livePid();
    await arrange();

    expect((await runStop()).error?.message).toBe(
      NO_ANSWER_ERROR.replace(`(no answer on port ${PORT} within 5 s)`, `(port ${PORT} failed the request: socket hang up)`)
    );
    expect(signals).toEqual([]);
    expect(existsSync(DEFAULT_TEST_STATE_FILE)).toBe(true);
  });

  it('a rejection with undefined: the not-proven throw naming an unknown error, no signal, the state kept', async () => {
    healthAnswers.set(PORT, UNDEFINED_REJECT);
    const signals = livePid();
    await arrange();

    expect((await runStop()).error?.message).toBe(
      NO_ANSWER_ERROR.replace(`(no answer on port ${PORT} within 5 s)`, `(port ${PORT} failed the request: unknown error)`)
    );
    expect(signals).toEqual([]);
    expect(existsSync(DEFAULT_TEST_STATE_FILE)).toBe(true);
  });

  it('a failure with its own code and no cause: the not-proven throw naming the code, no signal, the state kept', async () => {
    healthAnswers.set(PORT, OWN_CODE);
    const signals = livePid();
    await arrange();

    expect((await runStop()).error?.message).toBe(
      NO_ANSWER_ERROR.replace(`(no answer on port ${PORT} within 5 s)`, `(port ${PORT} failed the request: EPIPE)`)
    );
    expect(signals).toEqual([]);
    expect(existsSync(DEFAULT_TEST_STATE_FILE)).toBe(true);
  });

  it('a failure whose cause has no code: the not-proven throw naming the error, no signal, the state kept', async () => {
    healthAnswers.set(PORT, CODELESS);
    const signals = livePid();
    await arrange();

    expect((await runStop()).error?.message).toBe(
      NO_ANSWER_ERROR.replace(`(no answer on port ${PORT} within 5 s)`, `(port ${PORT} failed the request: TypeError: fetch failed: other side closed)`)
    );
    expect(signals).toEqual([]);
    expect(existsSync(DEFAULT_TEST_STATE_FILE)).toBe(true);
  });

  it('a 200 whose body read is reset: the not-proven throw naming ECONNRESET, no signal, the state kept', async () => {
    healthAnswers.set(PORT, BODY_RESET);
    const signals = livePid();
    await arrange();

    expect((await runStop()).error?.message).toBe(
      NO_ANSWER_ERROR.replace(`(no answer on port ${PORT} within 5 s)`, `(port ${PORT} failed the request: ECONNRESET)`)
    );
    expect(signals).toEqual([]);
    expect(existsSync(DEFAULT_TEST_STATE_FILE)).toBe(true);
  });

  it('edge: a second stop after the throw asks again, with the same outcome', async () => {
    healthAnswers.set(PORT, NO_ANSWER);
    const signals = livePid();
    await arrange();

    expect((await runStop()).error?.message).toBe(NO_ANSWER_ERROR);
    expect((await runStop()).error?.message).toBe(NO_ANSWER_ERROR);
    expect(healthRequests).toHaveLength(2);
    expect(signals).toEqual([]);
  });

  it('edge: the pid dies between the liveness check and the ask, refused twice: no signal, the state cleared', async () => {
    const signals: string[] = [];
    let checks = 0;
    vi.spyOn(process, 'kill').mockImplementation((_pid, signal) => {
      if (signal === 'SIGTERM' || signal === 'SIGKILL') {
        signals.push(signal);
        return true;
      }
      if (++checks > 1) throw killError('ESRCH');
      return true;
    });
    await arrange();

    expect(await runStop()).toEqual({ result: true });
    expect(signals).toEqual([]);
    expect(existsSync(DEFAULT_TEST_STATE_FILE)).toBe(false);
  });

  describe('graceful, the pid alive through the 5 s wait', () => {
    it('proven at the first ask, refused twice at the second: SIGTERM only, the throw, the state kept, the record written', async () => {
      const cause = `port ${PORT} refuses connections after SIGTERM`;
      healthQueue.set(PORT, [PROVEN, REFUSED, REFUSED]);
      const signals = livePid(['SIGKILL']);
      await arrange();

      expect((await runStop()).error?.message).toContain(`(${cause})`);
      expect(signals).toEqual(['SIGTERM']);
      expect(existsSync(DEFAULT_TEST_STATE_FILE)).toBe(true);
      expect(JSON.parse(await readFile(RECORD, 'utf-8'))).toMatchObject({ pid: 4242, port: PORT, startedAt: STATE.startedAt, cause });
    });

    it.each([
      ['refused twice', [PROVEN, REFUSED, REFUSED]],
      ['no answer', [PROVEN, NO_ANSWER]],
      ['a failed request', [PROVEN, RESET]],
    ])('proven at the first ask, %s at the second while the pid exits: SIGTERM only, true, the state cleared', async (_case, queue) => {
      healthQueue.set(PORT, queue);
      const signals: string[] = [];
      vi.spyOn(process, 'kill').mockImplementation((_pid, signal) => {
        if (signal === 'SIGTERM' || signal === 'SIGKILL') {
          signals.push(signal);
          return true;
        }
        // The pid lives through the 5 s wait and exits during the ask before the SIGKILL.
        if (healthRequests.length >= 2) throw killError('ESRCH');
        return true;
      });
      await arrange();

      expect(await runStop()).toEqual({ result: true });
      expect(signals).toEqual(['SIGTERM']);
      expect(existsSync(DEFAULT_TEST_STATE_FILE)).toBe(false);
    });

    it('proven at both asks: SIGTERM, then SIGKILL', async () => {
      healthAnswers.set(PORT, PROVEN);
      const signals = livePid(['SIGKILL']);
      await arrange();

      expect(await runStop()).toEqual({ result: true });
      expect(signals).toEqual(['SIGTERM', 'SIGKILL']);
      expect(healthRequests).toHaveLength(2);
    });

    it('proven, then no answer: SIGTERM, then the throw, the state kept', async () => {
      healthQueue.set(PORT, [PROVEN, NO_ANSWER]);
      const signals = livePid(['SIGKILL']);
      await arrange();

      expect((await runStop()).error?.message).toBe(NO_ANSWER_ERROR);
      expect(signals).toEqual(['SIGTERM']);
      expect(existsSync(DEFAULT_TEST_STATE_FILE)).toBe(true);
    });

    it('proven, then a reset: SIGTERM, then the throw naming ECONNRESET, the state kept', async () => {
      healthQueue.set(PORT, [PROVEN, RESET]);
      const signals = livePid(['SIGKILL']);
      await arrange();

      expect((await runStop()).error?.message).toBe(
        NO_ANSWER_ERROR.replace(`(no answer on port ${PORT} within 5 s)`, `(port ${PORT} failed the request: ECONNRESET)`)
      );
      expect(signals).toEqual(['SIGTERM']);
      expect(existsSync(DEFAULT_TEST_STATE_FILE)).toBe(true);
    });
  });

  describe('graceful: false', () => {
    it('refused twice: no signal, true', async () => {
      const signals = livePid();
      await arrange();

      expect(await runStop({ graceful: false })).toEqual({ result: true });
      expect(signals).toEqual([]);
    });

    it('proven: SIGKILL after one request', async () => {
      healthAnswers.set(PORT, PROVEN);
      const signals = livePid();
      await arrange();

      expect(await runStop({ graceful: false })).toEqual({ result: true });
      expect(signals).toEqual(['SIGKILL']);
      expect(healthRequests).toEqual([`http://127.0.0.1:${PORT}/health`]);
    });

    it('no answer: the throw, no signal', async () => {
      healthAnswers.set(PORT, NO_ANSWER);
      const signals = livePid();
      await arrange();

      expect((await runStop({ graceful: false })).error?.message).toBe(NO_ANSWER_ERROR);
      expect(signals).toEqual([]);
    });
  });

  it('off Windows a stop asks no /health', async () => {
    setPlatform('linux');
    const signals = livePid();
    await arrange();

    expect(await runStop()).toEqual({ result: true });
    expect(signals).toEqual(['SIGTERM']);
    expect(healthRequests).toEqual([]);
  });

  describe('the record of a not-proven stop', () => {
    async function unprovenOnce(): Promise<Record<string, unknown>> {
      healthAnswers.set(PORT, NO_ANSWER);
      await arrange();
      expect((await runStop()).error?.message).toBe(NO_ANSWER_ERROR);
      healthRequests.length = 0;
      return JSON.parse(await readFile(RECORD, 'utf-8')) as Record<string, unknown>;
    }

    it('no answer: the record written with the state\'s pid, port, startedAt, the time and the cause', async () => {
      livePid();
      const record = await unprovenOnce();

      expect(record).toEqual({
        pid: 4242, port: PORT, startedAt: STATE.startedAt, at: expect.any(String), cause: `no answer on port ${PORT} within 5 s`,
      });
      if (HOST_PLATFORM !== 'win32') expect((await stat(RECORD)).mode & 0o777).toBe(0o600);
    });

    it('a hook\'s stop within 30 s throws from the record with no request; a stop with no option asks again', async () => {
      const signals = livePid();
      const record = await unprovenOnce();

      // The first stop's run advances the faked clock while its record is written: the clock is set back to the record's
      // time, and no timer runs before the replay's throw, so the clock stands still and real I/O cannot age the record.
      vi.setSystemTime(Date.parse(String(record.at)));
      const replay = await stopDaemon({ unprovenPause: true }).then(result => ({ result }), (error: Error) => ({ error }));
      expect(replay.error?.message).toBe(NO_ANSWER_ERROR.replace('within 5 s)', `within 5 s, at ${record.at})`));
      expect(healthRequests).toEqual([]);

      expect((await runStop()).error?.message).toBe(NO_ANSWER_ERROR);
      expect(healthRequests).toEqual([`http://127.0.0.1:${PORT}/health`]);
      expect(signals).toEqual([]);
    });

    it('a hook\'s stop after 30 s asks again', async () => {
      livePid();
      await unprovenOnce();
      vi.setSystemTime(Date.now() + 30_001);

      expect((await runStop({ unprovenPause: true })).error?.message).toBe(NO_ANSWER_ERROR);
      expect(healthRequests).toEqual([`http://127.0.0.1:${PORT}/health`]);
    });

    it.each([
      ['another pid', { pid: 5151 }],
      ['another startedAt', { startedAt: '2020-01-01T00:00:00.000Z' }],
      ['the same pid and startedAt and another port', { port: OTHER_PORT }],
    ])('a record of %s: a hook\'s stop asks', async (_case, other) => {
      livePid();
      const record = await unprovenOnce();
      await writeFile(RECORD, JSON.stringify({ ...record, ...other }));

      // The record's age is held at 0, as in the replay case above: only the mismatch can make the hook's stop ask.
      vi.setSystemTime(Date.parse(String(record.at)));
      const run = await stopDaemon({ unprovenPause: true }).then(result => ({ result }), (error: Error) => ({ error }));
      expect(run.error?.message).toBe(NO_ANSWER_ERROR);
      expect(healthRequests).toEqual([`http://127.0.0.1:${PORT}/health`]);
    });

    it('an unreadable record: a hook\'s stop asks, and the record throws nothing', async () => {
      const signals = livePid();
      await writeFile(RECORD, '{ not json');
      healthAnswers.set(PORT, PROVEN);
      await arrange();

      expect(await runStop({ unprovenPause: true })).toEqual({ result: true });
      expect(healthRequests).toEqual([`http://127.0.0.1:${PORT}/health`]);
      expect(signals).toEqual(['SIGTERM']);
    });

    it('a stop that proves the daemon removes the record', async () => {
      livePid();
      await unprovenOnce();
      healthAnswers.set(PORT, PROVEN);

      expect(await runStop()).toEqual({ result: true });
      expect(existsSync(RECORD)).toBe(false);
    });

    it('graceful: false over a proven daemon that outlives the SIGKILL: false, the state kept, the record removed', async () => {
      const signals = livePid([]);
      await unprovenOnce();
      healthAnswers.set(PORT, PROVEN);

      expect(await runStop({ graceful: false })).toEqual({ result: false });
      expect(signals).toEqual(['SIGKILL']);
      expect(existsSync(DEFAULT_TEST_STATE_FILE)).toBe(true);
      expect(existsSync(RECORD)).toBe(false);
    });

    it('a stop with no state removes the record', async () => {
      livePid();
      await unprovenOnce();
      await unlink(DEFAULT_TEST_STATE_FILE);

      expect(await runStop()).toEqual({ result: true });
      expect(existsSync(RECORD)).toBe(false);
    });

    it('a stop that finds a stale state removes the record', async () => {
      livePid();
      await unprovenOnce();
      healthAnswers.delete(PORT);

      expect(await runStop()).toEqual({ result: true });
      expect(existsSync(RECORD)).toBe(false);
    });
  });

  // A real `fetch` on Windows: the refusal of a closed loopback port is the shape and within the time the stop relies on.
  it.runIf(HOST_PLATFORM === 'win32')('a closed loopback port refuses with ECONNREFUSED within the stop\'s deadline', async () => {
    vi.useRealTimers();
    const stub = globalThis.fetch;
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    vi.stubGlobal('fetch', realFetch);
    try {
      const started = Date.now();
      const error = await fetchProxyHealth(port, undefined, STOP_IDENTITY_TIMEOUT_MS).catch((e: unknown) => e);
      const elapsed = Date.now() - started;

      expect((error as { cause?: { code?: unknown } }).cause?.code).toBe('ECONNREFUSED');
      expect(elapsed, `refused after ${elapsed} ms`).toBeLessThan(STOP_IDENTITY_TIMEOUT_MS);
    } finally {
      vi.stubGlobal('fetch', stub);
    }
  });
});

describe('a live pid that fails the start check', () => {
  const PORT = 47123;

  beforeEach(() => {
    setPlatform('linux');
    healthAnswers.clear();
    healthRequests.length = 0;
    vi.mocked(isOwnerAlive).mockResolvedValue(false);
  });

  afterEach(async () => {
    setPlatform(HOST_PLATFORM);
    vi.restoreAllMocks();
    vi.mocked(isOwnerAlive).mockImplementation(async () => true);
    healthAnswers.clear();
    for (const file of [TEST_STATE_FILE, DEFAULT_TEST_STATE_FILE]) {
      try { await unlink(file); } catch { /* ignore */ }
    }
  });

  /** The pid runs until SIGTERM / SIGKILL; the signals sent are collected. */
  function livePidUntilSignalled(): string[] {
    const signals: string[] = [];
    vi.spyOn(process, 'kill').mockImplementation((_pid, signal) => {
      if (signal === 'SIGTERM' || signal === 'SIGKILL') {
        signals.push(signal);
        return true;
      }
      if (signals.length > 0) throw killError('ESRCH');
      return true;
    });
    return signals;
  }

  it('reads running and stops with SIGTERM when the proxy answers /health on the state\'s port', async () => {
    healthAnswers.set(PORT, { status: 'ok', port: PORT, startedAt: SAMPLE_STATE.startedAt, pid: 4242 });
    const signals = livePidUntilSignalled();
    await writeState({ ...SAMPLE_STATE, pid: 4242, port: PORT }, TEST_STATE_FILE);

    expect((await checkStatus(TEST_STATE_FILE)).running).toBe(true);
    expect(existsSync(TEST_STATE_FILE)).toBe(true);

    await writeState({ ...SAMPLE_STATE, pid: 4242, port: PORT }, DEFAULT_TEST_STATE_FILE);
    await stopDaemon();
    expect(signals).toEqual(['SIGTERM']);
    expect(existsSync(DEFAULT_TEST_STATE_FILE)).toBe(false);
  });

  it('reads not running, clears the state and sends no signal when nothing answers on the state\'s port', async () => {
    const signals = livePidUntilSignalled();
    await writeState({ ...SAMPLE_STATE, pid: 4242, port: PORT }, TEST_STATE_FILE);

    expect(await checkStatus(TEST_STATE_FILE)).toEqual({ running: false, state: null });
    expect(existsSync(TEST_STATE_FILE)).toBe(false);

    await writeState({ ...SAMPLE_STATE, pid: 4242, port: PORT }, DEFAULT_TEST_STATE_FILE);
    await stopDaemon();
    expect(signals).toEqual([]);
    expect(existsSync(DEFAULT_TEST_STATE_FILE)).toBe(false);
  });

  it('reads not running when the proxy on the state\'s port reports another port', async () => {
    healthAnswers.set(PORT, { status: 'ok', port: PORT + 1 });
    livePidUntilSignalled();
    await writeState({ ...SAMPLE_STATE, pid: 4242, port: PORT }, TEST_STATE_FILE);

    expect(await checkStatus(TEST_STATE_FILE)).toEqual({ running: false, state: null });
    expect(existsSync(TEST_STATE_FILE)).toBe(false);
  });

  it('reads not running and sends no signal when the proxy on the state\'s port reports another pid', async () => {
    healthAnswers.set(PORT, { status: 'ok', port: PORT, startedAt: SAMPLE_STATE.startedAt, pid: 4243 });
    const signals = livePidUntilSignalled();
    await writeState({ ...SAMPLE_STATE, pid: 4242, port: PORT }, TEST_STATE_FILE);

    expect(await checkStatus(TEST_STATE_FILE)).toEqual({ running: false, state: null });
    expect(existsSync(TEST_STATE_FILE)).toBe(false);

    await writeState({ ...SAMPLE_STATE, pid: 4242, port: PORT }, DEFAULT_TEST_STATE_FILE);
    await stopDaemon();
    expect(signals).toEqual([]);
  });

  it('makes no health request when the start check passes', async () => {
    vi.mocked(isOwnerAlive).mockResolvedValue(true);
    livePidUntilSignalled();
    await writeState({ ...SAMPLE_STATE, pid: 4242, port: PORT }, TEST_STATE_FILE);

    expect((await checkStatus(TEST_STATE_FILE)).running).toBe(true);
    expect(healthRequests).toEqual([]);
  });

  it('reads not running within the shallow deadline when the /health body stalls after the headers', async () => {
    const stub = globalThis.fetch;
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.flushHeaders();
    });
    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as AddressInfo;
      vi.stubGlobal('fetch', realFetch);
      livePidUntilSignalled();

      expect(await isDaemonAlive({ ...SAMPLE_STATE, pid: 4242, port })).toBe(false);
    } finally {
      vi.stubGlobal('fetch', stub);
      server.closeAllConnections();
      server.close();
    }
  }, SHALLOW_TIMEOUT_MS + 1_000);
});

describe('spawnDaemon', () => {
  afterEach(async () => {
    vi.clearAllMocks();
    try { await unlink(DEFAULT_TEST_STATE_FILE); } catch { /* ignore */ }
    try { await unlink(DEFAULT_TEST_CONNECTION_FILE); } catch { /* ignore */ }
  });

  function arrangeReadyDaemon(): void {
    vi.mocked(spawnDetached).mockImplementation(() => {
      void writeFile(DEFAULT_TEST_STATE_FILE, JSON.stringify(SAMPLE_STATE), 'utf-8');
      return SAMPLE_STATE.pid;
    });
  }

  it('passes the project and no client identity, without model arguments', async () => {
    arrangeReadyDaemon();

    await spawnDaemon({
      targetUrl: 'https://upstream.example.com',
      provider: 'ai-run-sso',
      profile: 'work',
      port: 4001,
      project: 'team-project',
    });

    const args = vi.mocked(spawnDetached).mock.calls[0][1];
    expect(args).toEqual(expect.arrayContaining(['--project', 'team-project']));
    expect(args).not.toContain('--model');
    expect(args).not.toContain('--client-type');
    expect(args).not.toContain('--telemetry-mode');
  });

  it('turns the start values into the daemon arguments one for one, the shared gateway key by default', async () => {
    arrangeReadyDaemon();

    await spawnDaemon({
      targetUrl: 'https://t',
      provider: 'ai-run-sso',
      profile: 'p',
      port: 4001,
      model: 'm1',
      project: 'A',
      projectBinding: 'own',
      syncApiUrl: 'https://s',
      syncCodeMieUrl: 'https://c',
    });

    expect(vi.mocked(spawnDetached).mock.calls[0][1].slice(1)).toEqual([
      '--target-url', 'https://t',
      '--provider', 'ai-run-sso',
      '--profile', 'p',
      '--gateway-key', 'codemie-proxy',
      '--model', 'm1',
      '--project', 'A',
      '--project-binding', 'own',
      '--state-file', DEFAULT_TEST_STATE_FILE,
      '--port', '4001',
      '--sync-api-url', 'https://s',
      '--sync-codemie-url', 'https://c',
    ]);
  });

  it('ignores a live state of another pid and returns the state its own child writes', async () => {
    const other: DaemonState = { ...SAMPLE_STATE, pid: process.ppid, port: 4002 };
    vi.mocked(spawnDetached).mockImplementation(() => {
      void writeFile(DEFAULT_TEST_STATE_FILE, JSON.stringify(other), 'utf-8');
      // The child is slow to start: its own state lands a few polls after the other daemon's.
      setTimeout(() => { void writeFile(DEFAULT_TEST_STATE_FILE, JSON.stringify(SAMPLE_STATE), 'utf-8'); }, 400);
      return SAMPLE_STATE.pid;
    });

    const state = await spawnDaemon({ targetUrl: 'https://t', provider: 'ai-run-sso', profile: 'default', port: 4001 });

    expect(state).toMatchObject({ pid: SAMPLE_STATE.pid, port: 4001 });
  });

  describe('a child that writes no state of its own within the ready wait', () => {
    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    async function spawnUntilSettled(): Promise<unknown> {
      vi.useFakeTimers({ toFake: ['setTimeout'] });
      let outcome: unknown;
      let done = false;
      const spawning = spawnDaemon({ targetUrl: 'https://t', provider: 'ai-run-sso', profile: 'default', port: 4001 })
        .then(() => { outcome = 'resolved'; }, (error: unknown) => { outcome = error; })
        .finally(() => { done = true; });
      while (!done) {
        await vi.advanceTimersByTimeAsync(100);
        await new Promise<void>(resolve => setImmediate(resolve));
      }
      await spawning;
      return outcome;
    }

    it.each([
      ['a child that died before writing it', 9999999],
      ['a failed spawn', -1],
    ])('%s ends in the timeout error and no signal is sent to it', async (_label, pid) => {
      const signals: Array<string | number | undefined> = [];
      vi.spyOn(process, 'kill').mockImplementation((_pid, signal) => {
        if (signal !== undefined && signal !== 0) signals.push(signal);
        return true;
      });
      vi.mocked(spawnDetached).mockImplementation(() => pid);

      const outcome = await spawnUntilSettled();

      expect(String(outcome)).toContain('Daemon failed to start within 5 seconds');
      expect(signals).toEqual([]);
    });

    it('a live state of another daemon is not taken for the child', async () => {
      await writeFile(DEFAULT_TEST_STATE_FILE, JSON.stringify({ ...SAMPLE_STATE, pid: process.ppid }), 'utf-8');
      vi.mocked(spawnDetached).mockImplementation(() => SAMPLE_STATE.pid);

      expect(String(await spawnUntilSettled())).toContain('Daemon failed to start within 5 seconds');
    });
  });

  it('forwards the profile model as a --model argument when set', async () => {
    arrangeReadyDaemon();

    await spawnDaemon({
      targetUrl: 'https://upstream.example.com',
      provider: 'ai-run-sso',
      profile: 'work',
      port: 4001,
      model: 'gpt-5.6-luna-2026-07-09',
    });

    const args = vi.mocked(spawnDetached).mock.calls[0][1];
    expect(args).toEqual(expect.arrayContaining(['--model', 'gpt-5.6-luna-2026-07-09']));
  });

  it('omits optional context when it is not configured', async () => {
    arrangeReadyDaemon();

    await spawnDaemon({
      targetUrl: 'https://upstream.example.com',
      provider: 'ai-run-sso',
      profile: 'work',
      port: 4001,
    });

    const args = vi.mocked(spawnDetached).mock.calls[0][1];
    expect(args).not.toContain('--model');
    expect(args).not.toContain('--project');
  });

  it('keeps the gateway key out of every log call', async () => {
    arrangeReadyDaemon();
    const gatewayKey = 'gw-key-must-not-be-logged';
    const logged = [
      vi.spyOn(logger, 'debug'),
      vi.spyOn(logger, 'info'),
      vi.spyOn(logger, 'warn'),
    ].map((spy) => spy.mockImplementation(() => undefined));

    await spawnDaemon({
      targetUrl: 'https://upstream.example.com',
      provider: 'ai-run-sso',
      profile: 'work',
      port: 4001,
      gatewayKey,
    });

    expect(vi.mocked(spawnDetached).mock.calls[0][1]).toEqual(expect.arrayContaining(['--gateway-key', gatewayKey]));
    expect(logged[0]).toHaveBeenCalledWith('[daemon-manager] Spawning daemon', expect.anything());
    expect(JSON.stringify(logged.flatMap((spy) => spy.mock.calls))).not.toContain(gatewayKey);
  });

  describe('connection record', () => {
    const WORK_STATE: DaemonState = {
      ...SAMPLE_STATE,
      profile: 'work',
      project: 'team-project',
      clientType: 'codemie-claude',
    };
    const WORK_SPAWN = {
      targetUrl: 'https://upstream.example.com',
      provider: 'ai-run-sso',
      profile: 'work',
      port: 4001,
      project: 'team-project',
    };

    function arrangeDaemonState(state: DaemonState): void {
      vi.mocked(spawnDetached).mockImplementation(() => {
        void writeFile(DEFAULT_TEST_STATE_FILE, JSON.stringify(state), 'utf-8');
        return state.pid;
      });
    }

    afterEach(async () => {
      try { await unlink(DEFAULT_TEST_CONNECTION_FILE); } catch { /* ignore */ }
      try { await rm(DEFAULT_TEST_CONNECTION_FILE, { recursive: true, force: true }); } catch { /* ignore */ }
    });

    it('records the profile, and with no record the port it asked for, once the daemon runs on it', async () => {
      arrangeDaemonState(WORK_STATE);

      await spawnDaemon(WORK_SPAWN);

      const record = JSON.parse(await readFile(DEFAULT_TEST_CONNECTION_FILE, 'utf-8'));
      expect(record).toMatchObject({ profile: 'work', port: 4001 });
      expect(record).not.toHaveProperty('clientType');
      expect(record).not.toHaveProperty('telemetryMode');
    });

    it('writes the profileDir it is given in its one record write', async () => {
      arrangeDaemonState(WORK_STATE);
      const repo = join(tmpdir(), 'repo-work');

      await spawnDaemon({ ...WORK_SPAWN, profileDir: repo });

      expect(JSON.parse(await readFile(DEFAULT_TEST_CONNECTION_FILE, 'utf-8'))).toMatchObject({ profile: 'work', port: 4001, profileDir: repo });
    });

    it('records no port when the daemon came up on another port than it asked for', async () => {
      arrangeDaemonState({ ...WORK_STATE, port: 60122 });

      await spawnDaemon(WORK_SPAWN);

      const record = JSON.parse(await readFile(DEFAULT_TEST_CONNECTION_FILE, 'utf-8'));
      expect(record.profile).toBe('work');
      expect(record).not.toHaveProperty('port');
    });

    it('keeps the recorded port when the record has one', async () => {
      await writeFile(DEFAULT_TEST_CONNECTION_FILE, JSON.stringify({ version: 1, profile: 'work', port: 52311 }), 'utf-8');
      arrangeDaemonState(WORK_STATE);

      await spawnDaemon(WORK_SPAWN);

      expect(JSON.parse(await readFile(DEFAULT_TEST_CONNECTION_FILE, 'utf-8')).port).toBe(52311);
    });

    it('without writeRecord sets only the port of a record that has none', async () => {
      const existing = { version: 1, profile: 'recorded', clientType: 'codex-desktop', updatedAt: 'x' };
      await writeFile(DEFAULT_TEST_CONNECTION_FILE, JSON.stringify(existing), 'utf-8');
      arrangeDaemonState(WORK_STATE);

      await spawnDaemon({ ...WORK_SPAWN, writeRecord: false });

      expect(JSON.parse(await readFile(DEFAULT_TEST_CONNECTION_FILE, 'utf-8'))).toEqual({ ...existing, port: 4001 });
    });

    it('with writeRecord and recordPort false leaves a record without port as it is', async () => {
      const existing = { version: 1, profile: 'recorded', updatedAt: 'x' };
      await writeFile(DEFAULT_TEST_CONNECTION_FILE, JSON.stringify(existing), 'utf-8');
      arrangeDaemonState(WORK_STATE);

      await spawnDaemon({ ...WORK_SPAWN, writeRecord: false, recordPort: false });

      expect(JSON.parse(await readFile(DEFAULT_TEST_CONNECTION_FILE, 'utf-8'))).toEqual(existing);
    });

    it('writes nothing when writeRecord is false', async () => {
      arrangeDaemonState(WORK_STATE);

      await spawnDaemon({ ...WORK_SPAWN, writeRecord: false });

      expect(existsSync(DEFAULT_TEST_CONNECTION_FILE)).toBe(false);
    });

    it('does not pass writeRecord to the daemon argv', async () => {
      arrangeDaemonState(WORK_STATE);

      await spawnDaemon({ ...WORK_SPAWN, writeRecord: false });

      const args = vi.mocked(spawnDetached).mock.calls[0][1] as string[];
      expect(args.some(a => a.toLowerCase().includes('writerecord') || a.includes('write-record'))).toBe(false);
    });

    it('does not record a daemon running another profile than requested', async () => {
      arrangeDaemonState({ ...WORK_STATE, profile: 'other' });

      await spawnDaemon(WORK_SPAWN);

      expect(existsSync(DEFAULT_TEST_CONNECTION_FILE)).toBe(false);
    });

    it('leaves no record when the daemon never becomes ready', async () => {
      vi.mocked(spawnDetached).mockImplementation(() => WORK_STATE.pid);

      await expect(spawnDaemon(WORK_SPAWN)).rejects.toThrow('Daemon failed to start');

      expect(existsSync(DEFAULT_TEST_CONNECTION_FILE)).toBe(false);
    }, 15000);

    it('still resolves the daemon state when the record cannot be written', async () => {
      await mkdir(DEFAULT_TEST_CONNECTION_FILE);
      arrangeDaemonState(WORK_STATE);

      await expect(spawnDaemon(WORK_SPAWN)).resolves.toMatchObject({ profile: 'work', pid: WORK_STATE.pid });
    });
  });
});

describe('daemon cleanup never deletes the connection record', () => {
  const DEAD_STATE: DaemonState = { ...SAMPLE_STATE, profile: 'work', pid: 9999999, clientType: 'codemie-claude' };

  afterEach(async () => {
    try { await unlink(DEFAULT_TEST_CONNECTION_FILE); } catch { /* ignore */ }
    try { await unlink(DEFAULT_TEST_STATE_FILE); } catch { /* ignore */ }
    try { await unlink(TEST_STATE_FILE); } catch { /* ignore */ }
  });

  it('checkStatus on a dead pid clears the state file but keeps the record', async () => {
    await writeConnectionRecord(DEAD_STATE, 'work', {}, DEFAULT_TEST_CONNECTION_FILE);
    await writeState(DEAD_STATE, TEST_STATE_FILE);

    const { running } = await checkStatus(TEST_STATE_FILE);

    expect(running).toBe(false);
    expect(existsSync(TEST_STATE_FILE)).toBe(false);
    expect(await readConnectionRecord(DEFAULT_TEST_CONNECTION_FILE)).toMatchObject({ profile: 'work' });
  });

  it('stopDaemon on a dead-pid state clears proxy-daemon.json but keeps the record', async () => {
    await writeConnectionRecord(DEAD_STATE, 'work', {}, DEFAULT_TEST_CONNECTION_FILE);
    await writeState(DEAD_STATE, DEFAULT_TEST_STATE_FILE);

    await stopDaemon();

    expect(existsSync(DEFAULT_TEST_STATE_FILE)).toBe(false);
    expect(await readConnectionRecord(DEFAULT_TEST_CONNECTION_FILE)).toMatchObject({ profile: 'work' });
  });
});

describe('proxy connection record', () => {
  const TEST_CONNECTION_FILE = join(tmpdir(), `codemie-proxy-connection-test-${Date.now()}.json`);
  const RUNNING_STATE: DaemonState = { ...SAMPLE_STATE, profile: 'work', clientType: 'codemie-claude' };

  afterEach(async () => {
    vi.restoreAllMocks();
    try { await unlink(TEST_CONNECTION_FILE); } catch { /* ignore */ }
    const leftovers = (await readdir(tmpdir())).filter(f => f.startsWith('codemie-proxy-connection-test-') && f.endsWith('.tmp'));
    for (const f of leftovers) { try { await unlink(join(tmpdir(), f)); } catch { /* ignore */ } }
  });

  describe('readConnectionRecord', () => {
    it('returns null for a missing file', async () => {
      expect(await readConnectionRecord(TEST_CONNECTION_FILE)).toBeNull();
    });

    it('returns a valid record with its identity fields', async () => {
      await writeFile(TEST_CONNECTION_FILE, JSON.stringify({
        version: 1, profile: 'work', project: 'p', clientType: 'codemie-claude', telemetryMode: 'none', updatedAt: 'now',
      }), 'utf-8');

      const record = await readConnectionRecord(TEST_CONNECTION_FILE);
      expect(record).toMatchObject({ profile: 'work', clientType: 'codemie-claude', telemetryMode: 'none' });
      expect(record).not.toHaveProperty('project');
    });

    it.each([
      ['null', 'null'],
      ['an array', '[]'],
      ['a record without a profile', '{"version":1}'],
      ['a record with an empty profile', '{"version":1,"profile":""}'],
    ])('returns null with a warning for %s', async (_label, content) => {
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
      await writeFile(TEST_CONNECTION_FILE, content, 'utf-8');

      expect(await readConnectionRecord(TEST_CONNECTION_FILE)).toBeNull();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toMatch(/profile|object/i);
    });

    it('round-trips the port of the clients\' connection', async () => {
      await writeConnectionRecord(RUNNING_STATE, 'work', { port: 52311 }, TEST_CONNECTION_FILE);

      expect((await readConnectionRecord(TEST_CONNECTION_FILE))?.port).toBe(52311);
    });

    it.each([
      ['clientType', { clientType: 7 }],
      ['telemetryMode', { telemetryMode: 'bogus' }],
      ['port', { port: '52311' }],
      ['port', { port: 0 }],
      ['port', { port: -1 }],
      ['profileDir', { profileDir: 7 }],
      ['profileDir', { profileDir: '' }],
      ['profileDir', { profileDir: 'repo' }],
    ])('drops a wrongly typed %s with a warning naming the field', async (field, bad) => {
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
      await writeFile(TEST_CONNECTION_FILE, JSON.stringify({ version: 1, profile: 'work', ...bad }), 'utf-8');

      const record = await readConnectionRecord(TEST_CONNECTION_FILE);

      expect(record?.profile).toBe('work');
      expect(record).not.toHaveProperty(field);
      expect(String(warn.mock.calls[0][0])).toContain(field);
    });
  });

  describe('writeConnectionRecord', () => {
    it('writes the record and returns true', async () => {
      const ok = await writeConnectionRecord({ ...RUNNING_STATE, project: 'p', telemetryMode: 'none' }, 'work', {}, TEST_CONNECTION_FILE);

      expect(ok).toBe(true);
      const record = JSON.parse(await readFile(TEST_CONNECTION_FILE, 'utf-8'));
      expect(record).toMatchObject({ version: 1, profile: 'work' });
      expect(record).not.toHaveProperty('clientType');
      expect(record).not.toHaveProperty('telemetryMode');
      expect(record).not.toHaveProperty('port');
      expect(record).not.toHaveProperty('project');
      expect(typeof record.updatedAt).toBe('string');
      expect(record).not.toHaveProperty('gatewayKey');
      expect(record).not.toHaveProperty('url');
    });

    it('merges over the existing record keeping unknown fields and the legacy identity and port', async () => {
      await writeFile(TEST_CONNECTION_FILE, JSON.stringify({
        version: 1, profile: 'old', clientType: 'claude-desktop', telemetryMode: 'claude-desktop', port: 52311, custom: 'keep-me', updatedAt: 'x',
      }), 'utf-8');

      const ok = await writeConnectionRecord(RUNNING_STATE, 'work', {}, TEST_CONNECTION_FILE);

      expect(ok).toBe(true);
      const record = JSON.parse(await readFile(TEST_CONNECTION_FILE, 'utf-8'));
      expect(record).toMatchObject({
        profile: 'work', clientType: 'claude-desktop', telemetryMode: 'claude-desktop', port: 52311, custom: 'keep-me',
      });
    });

    it('replaces only the port when one is given', async () => {
      await writeFile(TEST_CONNECTION_FILE, JSON.stringify({
        version: 1, profile: 'work', clientType: 'codex-desktop', port: 52311, updatedAt: 'x',
      }), 'utf-8');

      await writeConnectionRecord(RUNNING_STATE, 'work', { port: 60122 }, TEST_CONNECTION_FILE);

      expect(JSON.parse(await readFile(TEST_CONNECTION_FILE, 'utf-8'))).toMatchObject({
        profile: 'work', clientType: 'codex-desktop', port: 60122,
      });
    });

    it('returns false with a warning naming both profiles on a profile mismatch', async () => {
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);

      const ok = await writeConnectionRecord(RUNNING_STATE, 'other', {}, TEST_CONNECTION_FILE);

      expect(ok).toBe(false);
      expect(existsSync(TEST_CONNECTION_FILE)).toBe(false);
      const message = warn.mock.calls.map(c => String(c[0])).join(' ');
      expect(message).toContain('work');
      expect(message).toContain('other');
    });

    it('writes profileDir and reads it back; absent keeps it; null removes it', async () => {
      const repo = join(tmpdir(), 'repo');
      await writeConnectionRecord(RUNNING_STATE, 'work', { profileDir: repo }, TEST_CONNECTION_FILE);
      expect((await readConnectionRecord(TEST_CONNECTION_FILE))?.profileDir).toBe(repo);

      await writeConnectionRecord(RUNNING_STATE, 'work', { port: 4100 }, TEST_CONNECTION_FILE);
      expect((await readConnectionRecord(TEST_CONNECTION_FILE))?.profileDir).toBe(repo);

      await writeConnectionRecord(RUNNING_STATE, 'work', { profileDir: null }, TEST_CONNECTION_FILE);
      expect(JSON.parse(await readFile(TEST_CONNECTION_FILE, 'utf-8'))).not.toHaveProperty('profileDir');
    });

    it('a write of another profile with no profileDir drops the one the record held; with one, writes it', async () => {
      await writeFile(TEST_CONNECTION_FILE, JSON.stringify({ version: 1, profile: 'old', profileDir: join(tmpdir(), 'repo'), updatedAt: 'x' }), 'utf-8');

      await writeConnectionRecord(RUNNING_STATE, 'work', {}, TEST_CONNECTION_FILE);
      expect(JSON.parse(await readFile(TEST_CONNECTION_FILE, 'utf-8'))).not.toHaveProperty('profileDir');

      await writeConnectionRecord({ ...RUNNING_STATE, profile: 'other' }, 'other', { profileDir: join(tmpdir(), 'other-repo') }, TEST_CONNECTION_FILE);
      expect((await readConnectionRecord(TEST_CONNECTION_FILE))?.profileDir).toBe(join(tmpdir(), 'other-repo'));
    });

    it('records a daemon whose state names another client type than the record', async () => {
      await writeFile(TEST_CONNECTION_FILE, JSON.stringify({ version: 1, profile: 'work', clientType: 'vscode-byok' }), 'utf-8');

      const ok = await writeConnectionRecord(RUNNING_STATE, 'work', {}, TEST_CONNECTION_FILE);

      expect(ok).toBe(true);
      expect(JSON.parse(await readFile(TEST_CONNECTION_FILE, 'utf-8')).clientType).toBe('vscode-byok');
    });

    it('returns false without throwing when the path is unwritable', async () => {
      vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
      const unwritable = join(tmpdir(), `no-such-dir-${Date.now()}`, 'proxy-connection.json');

      await expect(writeConnectionRecord(RUNNING_STATE, 'work', {}, unwritable)).resolves.toBe(false);
    });

    it('leaves a parseable file after two concurrent writers', async () => {
      const results = await Promise.all([
        writeConnectionRecord(RUNNING_STATE, 'work', {}, TEST_CONNECTION_FILE),
        writeConnectionRecord({ ...RUNNING_STATE, telemetryMode: 'none' }, 'work', {}, TEST_CONNECTION_FILE),
      ]);

      // On Windows a rename over a file another rename is replacing can be refused; a refused
      // writer reports false (never throws), the other one wins and the file stays parseable.
      expect(results).toContain(true);
      expect(JSON.parse(await readFile(TEST_CONNECTION_FILE, 'utf-8')).profile).toBe('work');
      const leftovers = (await readdir(tmpdir())).filter(f => f.startsWith(basename(TEST_CONNECTION_FILE)) && f.endsWith('.tmp'));
      expect(leftovers).toEqual([]);
    });
  });

  describe('writeConnectionPort', () => {
    it('writes nothing when there is no record', async () => {
      expect(await writeConnectionPort(4001, TEST_CONNECTION_FILE)).toBe(false);

      expect(existsSync(TEST_CONNECTION_FILE)).toBe(false);
    });

    it('sets the port of an existing record and changes nothing else', async () => {
      const existing = { version: 1, profile: 'work', clientType: 'codex-desktop', updatedAt: 'x', custom: 1 };
      await writeFile(TEST_CONNECTION_FILE, JSON.stringify(existing), 'utf-8');

      expect(await writeConnectionPort(4100, TEST_CONNECTION_FILE)).toBe(true);

      expect(JSON.parse(await readFile(TEST_CONNECTION_FILE, 'utf-8'))).toEqual({ ...existing, port: 4100 });
    });

    it('keeps the record\'s profileDir', async () => {
      const existing = { version: 1, profile: 'work', profileDir: join(tmpdir(), 'repo'), updatedAt: 'x' };
      await writeFile(TEST_CONNECTION_FILE, JSON.stringify(existing), 'utf-8');

      expect(await writeConnectionPort(4100, TEST_CONNECTION_FILE)).toBe(true);

      expect(JSON.parse(await readFile(TEST_CONNECTION_FILE, 'utf-8'))).toEqual({ ...existing, port: 4100 });
    });
  });

  describe('clearLegacyClientIdentity', () => {
    it('removes clientType and telemetryMode and keeps every other field', async () => {
      await writeFile(TEST_CONNECTION_FILE, JSON.stringify({
        version: 1,
        profile: 'work',
        port: 4100,
        clientType: 'claude-desktop',
        telemetryMode: 'claude-desktop',
        updatedAt: '2026-11-17T00:00:00.000Z',
      }), 'utf-8');

      expect(await clearLegacyClientIdentity(TEST_CONNECTION_FILE)).toBe(true);

      expect(JSON.parse(await readFile(TEST_CONNECTION_FILE, 'utf-8'))).toEqual({
        version: 1,
        profile: 'work',
        port: 4100,
        updatedAt: '2026-11-17T00:00:00.000Z',
      });
    });

    it('does not write a record without them', async () => {
      const text = JSON.stringify({ version: 1, profile: 'work', port: 4100, updatedAt: 'x' });
      await writeFile(TEST_CONNECTION_FILE, text, 'utf-8');

      expect(await clearLegacyClientIdentity(TEST_CONNECTION_FILE)).toBe(false);

      // A write would have replaced the compact text with the writer's indented JSON.
      expect(await readFile(TEST_CONNECTION_FILE, 'utf-8')).toBe(text);
    });

    it('creates nothing when there is no record', async () => {
      expect(await clearLegacyClientIdentity(TEST_CONNECTION_FILE)).toBe(false);

      expect(existsSync(TEST_CONNECTION_FILE)).toBe(false);
    });
  });

  describe('hasLegacyClientIdentity', () => {
    it.each([
      ['clientType', { clientType: 'codex-desktop' }, true],
      ['telemetryMode alone', { telemetryMode: 'none' }, true],
      ['clientType claude-code-otlp', { clientType: 'claude-code-otlp' }, true],
      ['neither field', {}, false],
    ])('answers for a record with %s', async (_case, identity, expected) => {
      await writeFile(TEST_CONNECTION_FILE, JSON.stringify({ version: 1, profile: 'work', port: 4100, ...identity }), 'utf-8');

      expect(await hasLegacyClientIdentity(TEST_CONNECTION_FILE)).toBe(expected);
    });

    it('is false with no record', async () => {
      expect(await hasLegacyClientIdentity(TEST_CONNECTION_FILE)).toBe(false);
    });

    it('is false for a record file that is not JSON', async () => {
      await writeFile(TEST_CONNECTION_FILE, '{"clientType": "claude-desktop"', 'utf-8');

      expect(await hasLegacyClientIdentity(TEST_CONNECTION_FILE)).toBe(false);
    });
  });

  describe('seedConnectionRecord', () => {
    it('writes the record from the running daemon once and logs info', async () => {
      const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined);

      await seedConnectionRecord(RUNNING_STATE, TEST_CONNECTION_FILE);

      expect(JSON.parse(await readFile(TEST_CONNECTION_FILE, 'utf-8')).profile).toBe('work');
      expect(info).toHaveBeenCalledWith('Seeding proxy-connection.json from the running daemon (profile: work)');
    });

    it('leaves an existing valid record alone', async () => {
      const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined);
      await writeFile(TEST_CONNECTION_FILE, JSON.stringify({ version: 1, profile: 'recorded' }), 'utf-8');

      await seedConnectionRecord(RUNNING_STATE, TEST_CONNECTION_FILE);

      expect(JSON.parse(await readFile(TEST_CONNECTION_FILE, 'utf-8')).profile).toBe('recorded');
      expect(info).not.toHaveBeenCalled();
    });
  });
});

describe('isOlderDaemon', () => {
  it.each([
    [undefined, '0.17.0', true],
    [undefined, null, true],
    ['0.16.9', '0.17.0', true],
    ['0.0.0', '0.17.0', true],
    ['0.17.0', '0.17.0', false],
    ['0.18.0', '0.17.0', false],
    ['0.17.0-rc.1', '0.17.0', true],
    ['0.17.0-rc.1', '0.18.0', true],
    ['0.16.0', '0.17.0-rc.1', true],
    ['0.17.0', '0.17.0-rc.1', false],
    ['0.17.0-rc.1', '0.17.0-rc.2', true],
    ['0.17.0-rc.2', '0.17.0-rc.1', false],
    ['0.17.0-rc.1', '0.17.0-rc.1', false],
    ['abc', '0.17.0', false],
    ['0.16.0', 'abc', false],
    ['0.16.0', null, false],
    [17, '0.17.0', false],
  ] as const)('a state version %s beside an own version %s is older: %s', async (version, own, older) => {
    vi.mocked(getCurrentCliVersion).mockResolvedValue(own);

    expect(await isOlderDaemon({ version, consentProtocol: DAEMON_CONSENT_PROTOCOL } as unknown as Pick<DaemonState, 'version' | 'consentProtocol'>)).toBe(older);
  });

  it.each([
    ['no consent protocol marker', {}, true],
    ['a lower consent protocol', { consentProtocol: 0 }, true],
    ['a consent protocol that is not a number', { consentProtocol: '1' }, true],
    ['the current consent protocol', { consentProtocol: 1 }, false],
  ] as const)('a state of the own version with %s is older: %s', async (_label, marker, older) => {
    vi.mocked(getCurrentCliVersion).mockResolvedValue('0.17.0');

    expect(await isOlderDaemon({ version: '0.17.0', ...marker } as unknown as Pick<DaemonState, 'version' | 'consentProtocol'>)).toBe(older);
  });
});

describe('lacksConsentProtocol', () => {
  it.each([
    ['no marker', {}, true],
    ['a lower protocol', { consentProtocol: 0 }, true],
    ['a protocol that is not a number', { consentProtocol: '1' }, true],
    ['the current protocol', { consentProtocol: DAEMON_CONSENT_PROTOCOL }, false],
    ['a higher protocol', { consentProtocol: DAEMON_CONSENT_PROTOCOL + 1 }, false],
  ] as const)('a state with %s lacks it: %s, whatever its version', (_label, marker, lacks) => {
    for (const version of [undefined, '0.0.1', '99.0.0']) {
      expect(lacksConsentProtocol({ version, ...marker } as unknown as Pick<DaemonState, 'consentProtocol'>)).toBe(lacks);
    }
  });
});

describe('isOlderVersionDaemon', () => {
  it.each([
    [undefined, true],
    ['0.16.9', true],
    ['0.17.0', false],
    ['0.18.0', false],
  ] as const)('a state version %s beside the own 0.17.0 is older: %s, whatever its consent protocol marker', async (version, older) => {
    vi.mocked(getCurrentCliVersion).mockResolvedValue('0.17.0');

    for (const marker of [{}, { consentProtocol: 0 }, { consentProtocol: DAEMON_CONSENT_PROTOCOL }]) {
      expect(await isOlderVersionDaemon({ version, ...marker } as unknown as Pick<DaemonState, 'version'>)).toBe(older);
    }
  });
});
