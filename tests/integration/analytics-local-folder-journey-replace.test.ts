/**
 * A machine that sent to a CodeMie project, from `sync install` replacing it (answered Yes in a terminal, the VS Code
 * Claude Code extension routed to the project's daemon) to the delivery of the sessions gathered afterwards, through the CLI as a process. The project machine has no login: its
 * records, a JWT profile and a project daemon started by hand (see project-machine.ts). Its upstream is a loopback
 * listener that records every request, so the test can tell that nothing of the later sessions reaches the project.
 *
 * The scheduler stand-ins are POSIX shell scripts: on Windows the install would reach the real `schtasks`, so the suite
 * skips there.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'http';
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, relative, sep } from 'path';
import { describeRun, expectExit, realDir, runIsolatedCli } from '../helpers/isolated-cli.js';
import { alive, cleanUpHomes, DAEMON_DIST, freeLoopbackPort, stateOf } from '../helpers/local-daemon.js';
import { localFolderHome, type LocalClientName } from '../helpers/local-folder-home.js';
import { claudeExport, playSession, postOtlp } from '../helpers/client-events.js';
import { answerInTerminal, projectMachine, REPLACE_QUESTION, routeVsCodeClaudeCode } from '../helpers/project-machine.js';
import { loadedName, schedulerStandIns } from '../helpers/scheduler-stand-ins.js';
import { gunzipLines, lineIds, movedLineIds, SHORT_MOVE_TIMERS, teamRepo, waitForMoves } from '../helpers/team-repo.js';

const TASK = 'com.example.codemie-journey-replace';
const SESSIONS: Partial<Record<LocalClientName, string>> = {
  'claude-code': 'aaaaaaaa-2222-4333-8444-000000000001',
  'copilot-cli': 'aaaaaaaa-2222-4333-8444-000000000002',
};

/** Every file under `dir`, as paths relative to it. */
function filesUnder(dir: string, root = dir): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return filesUnder(path, root);
    return entry.isFile() ? [relative(root, path)] : [];
  });
}

describe.skipIf(process.platform === 'win32' || !existsSync(DAEMON_DIST))('the local folder after it replaced a project', () => {
  let sandbox: string;
  let upstream: Server | undefined;
  const requests: string[] = [];
  const homes: string[] = [];
  const pids: number[] = [];

  beforeAll(() => {
    sandbox = realDir(mkdtempSync(join(tmpdir(), 'codemie-local-journey-replace-')));
  });

  afterAll(async () => {
    for (const pid of pids) if (alive(pid)) process.kill(pid, 'SIGKILL');
    await new Promise<void>((done) => (upstream ? upstream.close(() => done()) : done()));
    await cleanUpHomes(sandbox, homes);
  }, 30_000);

  // @case local-folder_TC_029
  // @case local-folder_TC_034
  it('Yes gives the routed app its own login back and sets up the local folder; the next sessions are delivered, and the project gets none of them', async () => {
    const clients = Object.keys(SESSIONS) as LocalClientName[];
    const h = localFolderHome(sandbox, 'replace', { clients, port: await freeLoopbackPort() });
    homes.push(h.codemieHome);
    const scheduler = schedulerStandIns(join(h.root, 'scheduler'));
    Object.assign(h.env, { GIT_ALLOW_PROTOCOL: 'file', ...SHORT_MOVE_TIMERS });
    const team = teamRepo(h);
    const upstreamPort = await freeLoopbackPort();
    upstream = createServer((request, response) => {
      requests.push(`${request.method} ${request.url}`);
      response.writeHead(500).end();
    });
    await new Promise<void>((done) => upstream!.listen(upstreamPort, '127.0.0.1', done));
    const project = await projectMachine(h, upstreamPort);
    pids.push(project.pid);
    // The VS Code Claude Code extension routed to the project's daemon, as `proxy connect --vscode-claude-code` leaves it.
    const vscode = routeVsCodeClaudeCode(h, h.port);

    // 1. The replacement, answered Yes.
    const { lines, exitCode } = await answerInTerminal(h, scheduler.dir, [
      'analytics', 'sync', 'install', '--git-repo', team.url, '--include-external', 'always', '--task-name', TASK,
    ], REPLACE_QUESTION, 'y');

    expect(exitCode, lines.join('\n')).toBe(0);
    // Its VS Code folder makes Copilot Chat present too.
    expect(lines).toEqual(expect.arrayContaining([
      'Clients set up:   Claude Code, Copilot CLI, Copilot Chat',
      'Given back their own login: VS Code Claude Code extension',
    ]));
    expect(lines.some((line) => line.startsWith('✓ VS Code Claude Code disconnected'))).toBe(true);
    const vscodeSettings = JSON.parse(readFileSync(vscode, 'utf-8')) as Record<string, unknown>;
    expect(vscodeSettings).not.toHaveProperty('claudeCode.environmentVariables');
    expect(vscodeSettings['editor.fontSize']).toBe(13);
    expect(alive(project.pid)).toBe(false);
    expect(existsSync(join(h.codemieHome, 'proxy-connection.json'))).toBe(false);
    expect(JSON.parse(readFileSync(join(h.codemieHome, 'background-destination.json'), 'utf-8'))).toMatchObject({ version: 2, kind: 'local-folder' });
    expect(scheduler.loaded()).toEqual([loadedName(TASK)]);
    const daemon = stateOf(h.codemieHome)!;
    pids.push(daemon.pid);
    expect(daemon).toMatchObject({ mode: 'local', profile: '' });
    expect(alive(daemon.pid)).toBe(true);

    // 2. The next sessions, with Claude Code's logs.
    for (const client of clients) {
      const runs = await playSession(h, client, SESSIONS[client]!, h.cwd, h.env, ['start', 'prompt', 'tool', 'end']);
      for (const run of runs) expect(run.code, `${client}: ${run.stderr}`).toBe(0);
    }
    expect(await postOtlp(daemon.url, 'logs', claudeExport('logs', SESSIONS['claude-code']!))).toBe(200);
    expect(stateOf(h.codemieHome)!.pid).toBe(daemon.pid);
    await waitForMoves(h, [
      ...clients.map((client) => `${SESSIONS[client]}.hooks.jsonl`),
      `${SESSIONS['claude-code']}.otel_logs.jsonl`,
    ], Object.values(SESSIONS));
    const movedIds = movedLineIds(h);

    // 3. The daily run delivers them to the team repository.
    const run = runIsolatedCli(h, ['analytics', 'sync', 'run'], { cwd: h.cwd, env: h.env, pathPrefix: scheduler.dir, timeoutMs: 60_000 });

    expectExit(run, 0);
    const files = team.delivered();
    expect([...files.keys()], describeRun(run)).toHaveLength(1);
    const [otlpName] = [...files.keys()];
    expect(lineIds(gunzipLines(files.get(otlpName)!)).sort()).toEqual([...movedIds].sort());

    // 4. Nothing of these sessions went the project's way: no request to its upstream, no file outside the local folder
    // but the Copilot CLI hook's own per-session state (tool pairing and usage counters, kept whatever the destination
    // and swept after a day).
    expect(requests).toEqual([]);
    const hookState = join('otlp', 'copilot-cli') + sep;
    const elsewhere = filesUnder(h.codemieHome)
      .filter((path) => Object.values(SESSIONS).some((id) => path.includes(id!)))
      .filter((path) => !path.startsWith(`analytics${sep}`) && !path.startsWith(hookState));
    expect(elsewhere).toEqual([]);
  }, 120_000);
});
