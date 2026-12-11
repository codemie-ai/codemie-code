/**
 * The move of the local spool a CLI process makes: inside one hold of the daemon lock, never beside a live local daemon.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** What each move saw when it ran: whether the daemon lock was held, and the spool root of its call chain. */
let sweeps: Array<{ lockHeld: boolean; root: string }>;

vi.mock('@/providers/plugins/sso/proxy/plugins/otlp-spool/analytics-folder.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/providers/plugins/sso/proxy/plugins/otlp-spool/analytics-folder.js')>();
  return {
    ...actual,
    sweepToFolder: async () => {
      const { spoolBaseRoot } = await import('@/providers/plugins/sso/proxy/plugins/otlp-spool/spool-paths.js');
      sweeps.push({ lockHeld: existsSync(lockPath()), root: spoolBaseRoot() });
    },
  };
});

let home: string;
const lockPath = () => join(home, 'proxy-daemon.lock');
const spool = () => join(home, 'analytics', 'spool');
/** A pid no process holds. */
const DEAD_PID = 0x7fffffff;

async function writeDaemonState(extra: Record<string, unknown>): Promise<void> {
  const { daemonStartedAt } = await import('@/cli/commands/proxy/daemon-manager.js');
  writeFileSync(
    join(home, 'proxy-daemon.json'),
    JSON.stringify({ pid: process.pid, port: 4999, url: 'http://127.0.0.1:4999', profile: '', gatewayKey: 'k', startedAt: daemonStartedAt(), ...extra })
  );
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'local-spool-'));
  vi.stubEnv('CODEMIE_HOME', home);
  mkdirSync(spool(), { recursive: true });
  sweeps = [];
  // The state file's path is fixed when its module loads.
  vi.resetModules();
});

afterEach(async () => {
  await (await import('@/utils/logger.js')).logger.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe('moveLocalSpool', () => {
  it('a live local daemon\'s state → no move: the daemon moves its own spool', async () => {
    await writeDaemonState({ mode: 'local' });
    const { moveLocalSpool } = await import('../local-spool.js');

    await moveLocalSpool();

    expect(sweeps).toEqual([]);
  });

  it.each([
    ['no daemon state', async () => undefined],
    ['a dead local daemon\'s state', () => writeDaemonState({ mode: 'local', pid: DEAD_PID })],
    ['a live profile daemon\'s state', () => writeDaemonState({ profile: 'work', targetUrl: 'https://t.example.com', provider: 'ai-run-sso' })],
  ] as const)('%s → the local spool moved inside the daemon lock\'s hold', async (_case, arrange) => {
    await arrange();
    const { moveLocalSpool } = await import('../local-spool.js');

    await moveLocalSpool();

    expect(sweeps).toEqual([{ lockHeld: true, root: spool() }]);
    expect(existsSync(lockPath())).toBe(false);
  });

  it('no local spool → the daemon lock not waited for: no warning, no move, the lock left to its holder', async () => {
    rmSync(spool(), { recursive: true });
    writeFileSync(lockPath(), JSON.stringify({ pid: process.pid }));
    // A clock a second ahead at every read: a lock wait would reach its budget in a few polls instead of 25 s.
    const realNow = Date.now.bind(Date);
    let reads = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 1000 * reads++);
    const { logger } = await import('@/utils/logger.js');
    const warn = vi.spyOn(logger, 'warn');
    const { moveLocalSpool } = await import('../local-spool.js');

    await expect(moveLocalSpool()).resolves.toBeUndefined();

    expect(warn).not.toHaveBeenCalled();
    expect(sweeps).toEqual([]);
    expect(readFileSync(lockPath(), 'utf-8')).toBe(JSON.stringify({ pid: process.pid }));
  });

  it('the daemon lock held by a live process past the budget → no move, nothing thrown', async () => {
    writeFileSync(lockPath(), JSON.stringify({ pid: process.pid }));
    // A clock a second ahead at every read: the lock wait reaches its budget in a few polls instead of 25 s.
    const realNow = Date.now.bind(Date);
    let reads = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 1000 * reads++);
    const { moveLocalSpool } = await import('../local-spool.js');

    await expect(moveLocalSpool()).resolves.toBeUndefined();

    expect(sweeps).toEqual([]);
  });
});
