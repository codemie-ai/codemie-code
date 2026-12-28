/**
 * A machine an earlier release installed, from its one-time switch to the local folder to the delivery of what it
 * gathers afterwards, through the CLI as a process. The earlier install left sync settings with a git target and
 * `--include-external always`, and no record; the machine has no profile, email or proxy. The first scheduled run
 * switches it (no daemon is started then); the next client event starts the local daemon; the next scheduled run
 * delivers what the sweep moved.
 *
 * The scheduler stand-ins are POSIX shell scripts: on Windows a run could reach the real `schtasks`, so the suite skips.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { describeRun, expectExit, realDir, runIsolatedCli } from '../helpers/isolated-cli.js';
import { alive, cleanUpHomes, DAEMON_DIST, freeLoopbackPort, stateOf } from '../helpers/local-daemon.js';
import { localFolderHome, type LocalClientName } from '../helpers/local-folder-home.js';
import { playSession } from '../helpers/client-events.js';
import { schedulerStandIns } from '../helpers/scheduler-stand-ins.js';
import { gunzipLines, lineIds, movedLineIds, SHORT_MOVE_TIMERS, teamRepo, waitForMoves } from '../helpers/team-repo.js';

const SESSIONS: Partial<Record<LocalClientName, string>> = {
  'claude-code': '99999999-2222-4333-8444-000000000001',
  'copilot-cli': '99999999-2222-4333-8444-000000000002',
};

describe.skipIf(process.platform === 'win32' || !existsSync(DAEMON_DIST))('the local folder after the scheduled switch', () => {
  let sandbox: string;
  const homes: string[] = [];

  beforeAll(() => {
    sandbox = realDir(mkdtempSync(join(tmpdir(), 'codemie-local-journey-switch-')));
  });

  afterAll(async () => {
    await cleanUpHomes(sandbox, homes);
  }, 30_000);

  // @case local-folder_TC_033
  it('an earlier release\'s install is switched by the scheduled run, gathers the next sessions and delivers them at the next run', async () => {
    const clients = Object.keys(SESSIONS) as LocalClientName[];
    const h = localFolderHome(sandbox, 'switch', { clients, port: await freeLoopbackPort() });
    homes.push(h.codemieHome);
    const scheduler = schedulerStandIns(join(h.root, 'scheduler'));
    Object.assign(h.env, { GIT_ALLOW_PROTOCOL: 'file', ...SHORT_MOVE_TIMERS });
    const cli = (args: string[]) => runIsolatedCli(h, args, { cwd: h.cwd, env: h.env, pathPrefix: scheduler.dir, timeoutMs: 60_000 });
    const team = teamRepo(h);
    // What an earlier release's `sync install --git-repo … --include-external always` left.
    writeFileSync(join(h.codemieHome, 'analytics-sync.json'), JSON.stringify({ git: { repoUrl: team.url }, format: 'json', at: '03:00', includeExternal: 'always' }));
    const record = join(h.codemieHome, 'background-destination.json');

    // 1. The first scheduled run switches the machine: the record, both clients set up, no daemon started.
    const switched = cli(['analytics', 'sync', 'run', '--scheduled']);

    expectExit(switched, 0);
    expect(JSON.parse(readFileSync(record, 'utf-8')), describeRun(switched)).toMatchObject({ version: 2, kind: 'local-folder' });
    expect(existsSync(join(h.codemieHome, 'analytics-local-switch-tried'))).toBe(true);
    expect(readFileSync(join(h.codemieHome, 'logs', 'analytics-sync.log'), 'utf-8')).toMatch(/local folder turned on: .*Claude Code.*Copilot CLI/);
    expect(stateOf(h.codemieHome)?.mode).toBe('local');
    expect(alive(stateOf(h.codemieHome)!.pid)).toBe(false);

    // 2. The next sessions start the local daemon through their hooks and are moved by its sweep.
    for (const client of clients) {
      const runs = await playSession(h, client, SESSIONS[client]!, h.cwd, h.env, ['start', 'prompt', 'tool', 'end']);
      for (const run of runs) expect(run.code, `${client}: ${run.stderr}`).toBe(0);
    }
    const daemon = stateOf(h.codemieHome)!;
    expect(daemon.mode).toBe('local');
    expect(alive(daemon.pid)).toBe(true);
    await waitForMoves(h, clients.map((client) => `${SESSIONS[client]}.hooks.jsonl`), Object.values(SESSIONS));
    const movedIds = movedLineIds(h);

    // 3. The next scheduled run delivers every moved line once, and switches nothing again.
    const delivery = cli(['analytics', 'sync', 'run', '--scheduled']);

    expectExit(delivery, 0);
    const files = team.delivered();
    expect([...files.keys()], describeRun(delivery)).toHaveLength(1);
    const [otlpName] = [...files.keys()];
    expect(otlpName).toMatch(/\.otlp\.jsonl\.gz$/);
    expect(lineIds(gunzipLines(files.get(otlpName)!)).sort()).toEqual([...movedIds].sort());
    expect(readFileSync(join(h.codemieHome, 'logs', 'analytics-sync.log'), 'utf-8').match(/local folder turned on/g)).toHaveLength(1);
  }, 120_000);
});
