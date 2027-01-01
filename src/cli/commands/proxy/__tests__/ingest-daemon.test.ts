/**
 * The ingest daemon (`--mode ingest`): a hook's launcher adopts a live one, restarts a dead one from the background
 * record, and starts nothing once the record is no longer an ingest URL; the login cold start never adopts it or
 * seeds a connection record for it; two CODEMIE_HOME values keep two daemons apart. The process spawn is mocked.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('@/utils/processes.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/processes.js')>()),
  spawnDetached: vi.fn(),
}));
vi.mock('../connectors/desktop.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../connectors/desktop.js')>()),
  readDesktopGateway: vi.fn(async () => null),
}));

const version = (JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf-8')) as { version: string }).version;
const homes: string[] = [];
let spawned: string[][];
let spawnedEnvs: Array<NodeJS.ProcessEnv | undefined>;
const sleepers: ChildProcess[] = [];

function sleeper(): ChildProcess {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  sleepers.push(child);
  return child;
}

const ingestState = (pid: number, extra: Record<string, unknown> = {}) => ({
  pid, port: 4999, url: 'http://127.0.0.1:4999', profile: '', gatewayKey: 'codemie-proxy', mode: 'ingest', version, startedAt: 'x', ...extra,
});

/** A fresh CODEMIE_HOME with its own module graph, and the spawn stand-in writing the state an ingest daemon writes. */
async function useHome(): Promise<string> {
  vi.resetModules();
  const home = mkdtempSync(join(tmpdir(), 'ingest-daemon-'));
  homes.push(home);
  vi.stubEnv('CODEMIE_HOME', home);
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  const { spawnDetached } = await import('@/utils/processes.js');
  vi.mocked(spawnDetached).mockImplementation(((_command: string, args: string[], options?: { env?: NodeJS.ProcessEnv }) => {
    spawned.push(args.slice(1));
    spawnedEnvs.push(options?.env);
    const child = sleeper();
    const arg = (name: string): string => args[args.indexOf(name) + 1];
    writeFileSync(arg('--state-file'), JSON.stringify(ingestState(child.pid!, { gatewayKey: arg('--gateway-key') })), 'utf-8');
    return child.pid!;
  }) as unknown as typeof spawnDetached);
  return home;
}

async function recordIngest(extra: { flushIntervalSeconds?: number } = {}): Promise<void> {
  const { writeIngestDestination } = await import('@/cli/commands/shared/analytics-collection/stored-destination.js');
  await writeIngestDestination({ ingestUrl: 'https://ingest.example.com/api', receiverAssignsOwner: true, ...extra });
}

beforeEach(() => {
  spawned = [];
  spawnedEnvs = [];
});

afterEach(async () => {
  for (const child of sleepers.splice(0)) child.kill('SIGKILL');
  await (await import('@/utils/logger.js')).logger.close();
  vi.unstubAllEnvs();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

describe('ensureIngestOtlpProxy', () => {
  it('a dead ingest daemon is restarted from the record, keeping its gateway key and port', async () => {
    const home = await useHome();
    await recordIngest();
    const dead = sleeper();
    await new Promise((resolve) => { dead.once('exit', resolve); dead.kill('SIGKILL'); });
    writeFileSync(join(home, 'proxy-daemon.json'), JSON.stringify(ingestState(dead.pid!, { gatewayKey: 'own-key' })));
    const { ensureIngestOtlpProxy } = await import('../ingest-daemon.js');

    await ensureIngestOtlpProxy();

    expect(spawned).toEqual([['--mode', 'ingest', '--gateway-key', 'own-key', '--state-file', join(home, 'proxy-daemon.json'), '--port', '4999']]);
    expect(JSON.parse(readFileSync(join(home, 'proxy-daemon.json'), 'utf-8')).mode).toBe('ingest');
    expect(existsSync(join(home, 'proxy-connection.json'))).toBe(false);
  });

  it('with no daemon, two hooks at once start one', async () => {
    await useHome();
    await recordIngest();
    const { ensureIngestOtlpProxy } = await import('../ingest-daemon.js');

    await Promise.all([ensureIngestOtlpProxy(), ensureIngestOtlpProxy()]);

    expect(spawned).toHaveLength(1);
    expect(spawned[0].slice(0, 2)).toEqual(['--mode', 'ingest']);
  });

  it('a live ingest daemon of this CLI is adopted', async () => {
    const home = await useHome();
    await recordIngest();
    writeFileSync(join(home, 'proxy-daemon.json'), JSON.stringify(ingestState(sleeper().pid!)));
    const { ensureIngestOtlpProxy } = await import('../ingest-daemon.js');

    await ensureIngestOtlpProxy();

    expect(spawned).toEqual([]);
  });

  it('the record is no longer an ingest URL under the lock: nothing starts', async () => {
    const home = await useHome();
    writeFileSync(join(home, 'background-destination.json'), JSON.stringify({ version: 2, kind: 'local-folder', savedAt: 1 }));
    const { ensureIngestOtlpProxy } = await import('../ingest-daemon.js');

    await ensureIngestOtlpProxy();

    expect(spawned).toEqual([]);
    expect(existsSync(join(home, 'proxy-daemon.json'))).toBe(false);
  });
  it('uses an overall launcher deadline well below 10s across lock wait, prior daemon shutdown, and startup readiness', async () => {
    await useHome();
    await recordIngest();
    const lockBudgets: number[] = [];
    const deadlines: Array<number | undefined> = [];
    vi.doMock('../daemon-lock.js', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../daemon-lock.js')>();
      return {
        ...actual,
        withDaemonLock: vi.fn((budgetMs: number, fn: () => Promise<unknown>) => {
          lockBudgets.push(budgetMs);
          return actual.withDaemonLock(budgetMs, fn);
        }),
      };
    });
    vi.doMock('../local-daemon.js', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../local-daemon.js')>();
      return {
        ...actual,
        spawnNoUpstreamDaemon: vi.fn((mode: 'local' | 'ingest', port: number, opts?: { deadlineMs?: number }) => {
          deadlines.push(opts?.deadlineMs);
          return actual.spawnNoUpstreamDaemon(mode, port, opts);
        }),
      };
    });
    try {
      const { ensureIngestOtlpProxy, INGEST_DAEMON_LOCK_HOOK_BUDGET_MS, INGEST_HOOK_LAUNCHER_BUDGET_MS } = await import('../ingest-daemon.js');
      expect(INGEST_HOOK_LAUNCHER_BUDGET_MS).toBeLessThan(10_000);
      expect(INGEST_DAEMON_LOCK_HOOK_BUDGET_MS).toBeLessThanOrEqual(INGEST_HOOK_LAUNCHER_BUDGET_MS);

      const started = Date.now();
      await ensureIngestOtlpProxy();

      expect(lockBudgets).toEqual([INGEST_DAEMON_LOCK_HOOK_BUDGET_MS]);
      expect(deadlines).toHaveLength(1);
      expect(deadlines[0]).toBeGreaterThanOrEqual(started + INGEST_HOOK_LAUNCHER_BUDGET_MS - 50);
      expect(deadlines[0]).toBeLessThanOrEqual(started + INGEST_HOOK_LAUNCHER_BUDGET_MS + 500);
    } finally {
      vi.doUnmock('../daemon-lock.js');
      vi.doUnmock('../local-daemon.js');
    }
  });

  it('bounds prior daemon shutdown and deducts shutdown time from the readiness timeout when replacing a daemon under a deadline', async () => {
    await useHome();
    await recordIngest();
    const stopCalls: Array<Record<string, unknown>> = [];
    const launchTimeouts: Array<number | undefined> = [];
    vi.doMock('../daemon-manager.js', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../daemon-manager.js')>();
      return {
        ...actual,
        stopDaemon: vi.fn(async (opts: Record<string, unknown> = {}) => {
          stopCalls.push(opts);
          await new Promise<void>((r) => setTimeout(r, 200));
          return true;
        }),
      };
    });
    vi.doMock('../daemon-process.js', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../daemon-process.js')>();
      return {
        ...actual,
        launchDaemonProcess: vi.fn(async (args: string[], fd?: number, env?: NodeJS.ProcessEnv, timeoutMs?: number) => {
          launchTimeouts.push(timeoutMs);
          return actual.launchDaemonProcess(args, fd, env, timeoutMs);
        }),
      };
    });
    try {
      const { spawnNoUpstreamDaemon } = await import('../local-daemon.js');
      const deadline = Date.now() + 2_000;
      await spawnNoUpstreamDaemon('ingest', 4999, { unprovenPause: true, deadlineMs: deadline });

      expect(stopCalls).toHaveLength(1);
      expect(Number(stopCalls[0].gracefulTimeoutMs)).toBeGreaterThan(0);
      expect(Number(stopCalls[0].gracefulTimeoutMs)).toBeLessThanOrEqual(1_000);
      expect(launchTimeouts).toHaveLength(1);
      expect(launchTimeouts[0]!).toBeLessThanOrEqual(1_850);
      expect(launchTimeouts[0]!).toBeGreaterThan(0);

      // If shutdown exhausts the deadline, launchDaemonProcess is never called.
      launchTimeouts.length = 0;
      await expect(
        spawnNoUpstreamDaemon('ingest', 4999, { unprovenPause: true, deadlineMs: Date.now() + 100 })
      ).rejects.toThrow();
      expect(launchTimeouts).toEqual([]);
    } finally {
      vi.doUnmock('../daemon-manager.js');
      vi.doUnmock('../daemon-process.js');
    }
  });
});

describe('the login cold start', () => {
  it('never adopts a live ingest daemon or seeds proxy-connection.json', async () => {
    const home = await useHome();
    // A profile name on the state is what a seed would copy into the record
    writeFileSync(join(home, 'proxy-daemon.json'), JSON.stringify(ingestState(sleeper().pid!, { profile: 'p' })));
    const { ensureOtlpProxy } = await import('../otlp-cold-start.js');

    await ensureOtlpProxy('claude-code-otlp', 'UserPromptSubmit');

    expect(existsSync(join(home, 'proxy-connection.json'))).toBe(false);
    expect(spawned).toEqual([]);
  });
});

describe('two CODEMIE_HOME values (AC14)', () => {
  it('give two ingest daemons with distinct state files and spool roots', async () => {
    const first = await useHome();
    await recordIngest();
    const a = await import('../ingest-daemon.js');
    const daemonA = await import('../daemon-manager.js');
    const { getCodemiePath } = await import('@/utils/paths.js');
    await a.ensureIngestOtlpProxy();
    const stateA = daemonA.DEFAULT_STATE_FILE;
    const spoolA = getCodemiePath('proxy', 'otlp-spool');

    const second = await useHome();
    await recordIngest();
    const b = await import('../ingest-daemon.js');
    const daemonB = await import('../daemon-manager.js');
    const pathsB = await import('@/utils/paths.js');
    await b.ensureIngestOtlpProxy();

    expect(first).not.toBe(second);
    expect(stateA).toBe(join(first, 'proxy-daemon.json'));
    expect(daemonB.DEFAULT_STATE_FILE).toBe(join(second, 'proxy-daemon.json'));
    expect(spoolA).not.toBe(pathsB.getCodemiePath('proxy', 'otlp-spool'));
    expect(JSON.parse(readFileSync(stateA, 'utf-8')).pid).not.toBe(JSON.parse(readFileSync(daemonB.DEFAULT_STATE_FILE, 'utf-8')).pid);
  });
});

describe('flushIntervalSeconds daemon env (AR-4)', () => {
  it('passes OTLP_SEND_INTERVAL_MINUTES and scaled OTLP_SEND_MAX_ATTEMPTS when flushIntervalSeconds is set', async () => {
    await useHome();
    vi.stubEnv('OTLP_SEND_MAX_ATTEMPTS', '');
    delete process.env.OTLP_SEND_MAX_ATTEMPTS;
    await recordIngest({ flushIntervalSeconds: 15 });
    const { startIngestDaemon } = await import('../ingest-daemon.js');

    await startIngestDaemon();

    expect(spawnedEnvs).toHaveLength(1);
    expect(spawnedEnvs[0]?.OTLP_SEND_INTERVAL_MINUTES).toBe(String(15 / 60));
    expect(spawnedEnvs[0]?.OTLP_SEND_MAX_ATTEMPTS).toBe('24');
  });

  it('preserves an explicit OTLP_SEND_MAX_ATTEMPTS and floors scaled attempts at 3', async () => {
    await useHome();
    const { ingestDaemonEnv } = await import('../ingest-daemon.js');

    const preserved = ingestDaemonEnv(15, { OTLP_SEND_MAX_ATTEMPTS: '7' });
    expect(preserved?.OTLP_SEND_INTERVAL_MINUTES).toBe('0.25');
    expect(preserved?.OTLP_SEND_MAX_ATTEMPTS).toBe('7');

    const floored = ingestDaemonEnv(300, {});
    expect(floored?.OTLP_SEND_INTERVAL_MINUTES).toBe('5');
    expect(floored?.OTLP_SEND_MAX_ATTEMPTS).toBe('3');

    expect(ingestDaemonEnv(undefined, {})).toBeUndefined();
  });

  it('leaves env undefined (preserving the 120-second default) when flushIntervalSeconds is omitted', async () => {
    await useHome();
    await recordIngest();
    const { startIngestDaemon } = await import('../ingest-daemon.js');

    await startIngestDaemon();

    expect(spawnedEnvs).toEqual([undefined]);
  });
});
