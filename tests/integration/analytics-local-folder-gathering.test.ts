/**
 * What the local folder gathers from each client, through the CLI as a process: a machine installed with
 * `sync install` (its daemon real, its scheduler the stand-ins), then one session played through the client's hook
 * entry. The lead's `--include-external` decides whether anything is stored; an excluded folder stores nothing and
 * marks the session. Each case has its own CODEMIE_HOME, user home, daemon and scheduler.
 *
 * The stand-ins are POSIX shell scripts: on Windows the install would reach the real `schtasks`, so the suite skips.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, readFileSync, utimesSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { describeRun, expectExit, realDir, runIsolatedCli } from '../helpers/isolated-cli.js';
import { cleanUpHomes, DAEMON_DIST, freeLoopbackPort } from '../helpers/local-daemon.js';
import { localFolderHome, type LocalClientName, type LocalFolderHome } from '../helpers/local-folder-home.js';
import { playSession, playStep } from '../helpers/client-events.js';
import { waitForMoves } from '../helpers/team-repo.js';
import { schedulerStandIns, type SchedulerStandIns } from '../helpers/scheduler-stand-ins.js';

const CASE_TIMEOUT_MS = 60_000;
const CLIENTS: LocalClientName[] = ['claude-code', 'copilot-cli', 'copilot-chat'];

describe.skipIf(process.platform === 'win32' || !existsSync(DAEMON_DIST))('what the local folder gathers', () => {
  let sandbox: string;
  const homes: string[] = [];

  beforeAll(() => {
    sandbox = realDir(mkdtempSync(join(tmpdir(), 'codemie-local-gathering-')));
  });

  afterAll(async () => {
    await cleanUpHomes(sandbox, homes);
  }, 30_000);

  /** A machine with `client` installed for the local folder under `policy`; `env` reaches the daemon it starts. */
  async function installed(
    name: string,
    client: LocalClientName,
    policy: 'always' | 'never',
    env: Record<string, string> = {}
  ): Promise<{ h: LocalFolderHome; scheduler: SchedulerStandIns; env: Record<string, string> }> {
    const h = localFolderHome(sandbox, name, { clients: [client], port: await freeLoopbackPort() });
    homes.push(h.codemieHome);
    const scheduler = schedulerStandIns(join(h.root, 'scheduler'));
    const allEnv = { ...h.env, ...env };
    const install = runIsolatedCli(h, ['analytics', 'sync', 'install', '--webhook', 'https://hooks.example.invalid/gathering', '--include-external', policy], {
      cwd: h.cwd, env: allEnv, pathPrefix: scheduler.dir, timeoutMs: 45_000,
    });
    expectExit(install, 0);
    expect(install.stdout, describeRun(install)).toMatch(/^ {2}Mode: {13}local — /m);
    return { h, scheduler, env: allEnv };
  }

  const folder = (h: LocalFolderHome, name: 'spool' | 'sessions' | 'excluded'): string[] => {
    const dir = join(h.codemieHome, 'analytics', name);
    return existsSync(dir) ? readdirSync(dir).sort() : [];
  };
  const ofSession = (names: string[], sessionId: string): string[] => names.filter((name) => name.startsWith(sessionId));

  // `always` for each client (TC_010) is checked by the full journey (analytics-local-folder-journey.test.ts), all three
  // clients on one machine.

  // @case local-folder_TC_011
  it.each(CLIENTS)('%s with `never`: the same session stores nothing, its hooks exit 0 and warn of nothing', async (client) => {
    const SESSION = `33333333-2222-4333-8444-${String(CLIENTS.indexOf(client)).padStart(12, '0')}`;
    const { h, env } = await installed(`l1-21-${client}`, client, 'never');

    const runs = await playSession(h, client, SESSION, h.cwd, env);

    for (const run of runs) {
      expect(run.code, run.stderr).toBe(0);
      expect(run.stderr).toBe('');
    }
    expect(ofSession(folder(h, 'spool'), SESSION)).toEqual([]);
    expect(ofSession(folder(h, 'sessions'), SESSION)).toEqual([]);
  }, CASE_TIMEOUT_MS);

  // @case local-folder_TC_012
  it('a session in a folder excluded with `proxy analytics exclude` stores nothing and is marked excluded', async () => {
    const SESSION = '44444444-2222-4333-8444-000000000030';
    const { h, scheduler, env } = await installed('l1-30', 'claude-code', 'always');
    const excluded = realDir(join(h.root, 'excluded-project'));
    const exclude = runIsolatedCli(h, ['proxy', 'analytics', 'exclude', excluded], { cwd: h.cwd, env, pathPrefix: scheduler.dir });
    expectExit(exclude, 0);

    const runs = await playSession(h, 'claude-code', SESSION, excluded, env);

    for (const run of runs) expect(run.code, run.stderr).toBe(0);
    expect(ofSession(folder(h, 'spool'), SESSION).filter((name) => name.endsWith('.hooks.ndjson'))).toEqual([]);
    expect(folder(h, 'excluded')).toContain(SESSION);
  }, CASE_TIMEOUT_MS);

  // @case local-folder_TC_013
  it('a tracked session, partly moved, sends one event from an excluded folder: marked, its moved part kept, its spool part not moved', async () => {
    const SESSION = '44444444-2222-4333-8444-000000000031';
    const { h, scheduler, env } = await installed('l1-31', 'claude-code', 'always', { OTLP_SWEEP_INTERVAL_MINUTES: '0.005' });
    const work = realDir(join(h.root, 'work'));
    const excluded = realDir(join(h.root, 'excluded-project'));
    expectExit(runIsolatedCli(h, ['proxy', 'analytics', 'exclude', excluded], { cwd: h.cwd, env, pathPrefix: scheduler.dir }), 0);
    const moved = join(h.codemieHome, 'analytics', 'sessions', `${SESSION}.hooks.jsonl`);

    await playSession(h, 'claude-code', SESSION, work, env);
    // Not ended: moved once nothing was written for the abandoned grace, an hour by default. Its files are dated back past
    // it, so this part moves at the next sweep, and the prompt below stays in the spool however slow its hooks are.
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    for (const name of ofSession(folder(h, 'spool'), SESSION).filter((file) => file.endsWith('.ndjson'))) {
      utimesSync(join(h.codemieHome, 'analytics', 'spool', name), twoHoursAgo, twoHoursAgo);
    }
    await waitForMoves(h, [`${SESSION}.hooks.jsonl`], [SESSION]);
    const movedBefore = readFileSync(moved, 'utf-8');

    expect((await playStep(h, 'claude-code', 'prompt', SESSION, work, env)).code).toBe(0);
    expect((await playStep(h, 'claude-code', 'tool', SESSION, excluded, env)).code).toBe(0);
    await vi.waitFor(() => expect(folder(h, 'excluded')).toContain(SESSION), { timeout: 15_000, interval: 200 });
    // A sweep drops what the spool holds of an excluded session instead of moving it.
    await vi.waitFor(() => expect(ofSession(folder(h, 'spool'), SESSION).filter((name) => name.endsWith('.hooks.ndjson'))).toEqual([]), {
      timeout: 15_000, interval: 200,
    });

    expect(readFileSync(moved, 'utf-8')).toBe(movedBefore);
  }, CASE_TIMEOUT_MS);
});
