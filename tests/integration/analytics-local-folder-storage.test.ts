/**
 * The move of a session from the local spool into `analytics/sessions/`, through the CLI as a process: a machine
 * installed with `sync install` whose daemon runs with the spool timers at a fraction of a minute, a session played
 * through the client's hook entry and its telemetry posted to the daemon, then the moved files read back. Each case
 * has its own CODEMIE_HOME, user home, daemon and scheduler.
 *
 * The stand-ins are POSIX shell scripts: on Windows the install would reach the real `schtasks`, so the suite skips.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { describeRun, expectExit, realDir, runIsolatedCli } from '../helpers/isolated-cli.js';
import { cleanUpHomes, DAEMON_DIST, freeLoopbackPort } from '../helpers/local-daemon.js';
import { localFolderHome, type LocalClientName, type LocalFolderHome } from '../helpers/local-folder-home.js';
import { playSession } from '../helpers/client-events.js';
import { schedulerStandIns } from '../helpers/scheduler-stand-ins.js';

const CASE_TIMEOUT_MS = 60_000;
const WAIT = { timeout: 15_000, interval: 200 };

describe.skipIf(process.platform === 'win32' || !existsSync(DAEMON_DIST))('the move into analytics/sessions', () => {
  let sandbox: string;
  const homes: string[] = [];

  beforeAll(() => {
    sandbox = realDir(mkdtempSync(join(tmpdir(), 'codemie-local-storage-')));
  });

  afterAll(async () => {
    await cleanUpHomes(sandbox, homes);
  }, 30_000);

  /** A machine with `client` installed; `timers` (minutes) reach the daemon the install starts. */
  async function installed(name: string, client: LocalClientName, timers: { ended: string; abandoned: string }): Promise<LocalFolderHome> {
    const h = localFolderHome(sandbox, name, { clients: [client], port: await freeLoopbackPort() });
    homes.push(h.codemieHome);
    Object.assign(h.env, {
      OTLP_SWEEP_INTERVAL_MINUTES: '0.005',
      OTLP_ENDED_SESSION_GRACE_MINUTES: timers.ended,
      OTLP_ABANDONED_SESSION_GRACE_MINUTES: timers.abandoned,
    });
    const scheduler = schedulerStandIns(join(h.root, 'scheduler'));
    const install = runIsolatedCli(h, ['analytics', 'sync', 'install', '--webhook', 'https://hooks.example.invalid/storage', '--include-external', 'always'], {
      cwd: h.cwd, env: h.env, pathPrefix: scheduler.dir, timeoutMs: 45_000,
    });
    expectExit(install, 0);
    expect(install.stdout, describeRun(install)).toMatch(/^ {2}Mode: {13}local — /m);
    return h;
  }

  // An ended session's move, line for line (TC_017), is checked by the full journey (analytics-local-folder-journey.test.ts)
  // for every client and stream.

  // @case local-folder_TC_018
  it('a Copilot Chat session with no end moves only once the abandoned grace has passed', async () => {
    const SESSION = '66666666-2222-4333-8444-000000000002';
    // Ended grace 1.2 s, abandoned grace 6 s: a move before 6 s would be the ended grace taken for an open session.
    const h = await installed('l2-02', 'copilot-chat', { ended: '0.02', abandoned: '0.1' });
    const moved = join(h.codemieHome, 'analytics', 'sessions', `${SESSION}.hooks.jsonl`);

    for (const run of await playSession(h, 'copilot-chat', SESSION, h.cwd, h.env, ['start'])) expect(run.code, run.stderr).toBe(0);
    // Taken before the last hook starts, so never later than the write the daemon counts the grace from.
    const beforeLastEvent = Date.now();
    for (const run of await playSession(h, 'copilot-chat', SESSION, h.cwd, h.env, ['prompt'])) expect(run.code, run.stderr).toBe(0);

    await vi.waitFor(() => expect(existsSync(moved)).toBe(true), WAIT);

    expect(Date.now() - beforeLastEvent).toBeGreaterThanOrEqual(6_000);
  }, CASE_TIMEOUT_MS);
});
