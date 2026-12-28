/**
 * The local folder replacing a CodeMie project, and a project's proxy meeting the local folder, through the CLI as a
 * process. A project machine is made with no login and no backend: the records `proxy connect` writes, a JWT profile
 * and a project daemon started by hand, its upstream a loopback port nothing listens on (see project-machine.ts).
 * `sync install` asks its question only in a terminal, so those cases run it in a PTY.
 *
 * The `--yes` half of `proxy connect` over the local folder needs an SSO-backed profile: it runs only with
 * CODEMIE_IT_SSO_BASE_URL set, as `proxy-connect-claude-route-decision.test.ts` does, and reads the SSO login that
 * already exists on the machine (no login or logout is run):
 *
 *   CODEMIE_IT_SSO_BASE_URL=https://<codemie-host>/code-assistant-api \
 *     npx vitest run tests/integration/analytics-local-folder-replace.test.ts
 *
 * The scheduler stand-ins are POSIX shell scripts: on Windows the install would reach the real `schtasks`, so the suite
 * skips there.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { describeRun, expectExit, realDir, runIsolatedCli } from '../helpers/isolated-cli.js';
import { alive, cleanUpHomes, DAEMON_DIST, freeLoopbackPort, stateOf } from '../helpers/local-daemon.js';
import { claudeSettingsPath, localFolderHome, vsCodeDir, type LocalClientName, type LocalFolderHome } from '../helpers/local-folder-home.js';
import { claudeExport, playSession } from '../helpers/client-events.js';
import {
  answerInTerminal, PROJECT, projectAuthEnv, projectMachine, projectProfile, REPLACE_QUESTION, routeVsCodeClaudeCode, startProjectDaemon,
} from '../helpers/project-machine.js';
import { loadedName, schedulerStandIns, type SchedulerStandIns } from '../helpers/scheduler-stand-ins.js';

const CASE_TIMEOUT_MS = 90_000;
const WEBHOOK_URL = 'https://hooks.example.invalid/replace';
const TASK = 'com.example.codemie-replace';
const CLIENTS: LocalClientName[] = ['claude-code', 'copilot-cli', 'copilot-chat'];
const SSO_BASE_URL = process.env.CODEMIE_IT_SSO_BASE_URL;

const read = (path: string): string | null => (existsSync(path) ? readFileSync(path, 'utf-8') : null);

describe.skipIf(process.platform === 'win32' || !existsSync(DAEMON_DIST))('the local folder and a CodeMie project', () => {
  let sandbox: string;
  const homes: string[] = [];
  /** Every daemon a case started or left, killed in the end whatever the case did. */
  const pids: number[] = [];

  beforeAll(() => {
    sandbox = realDir(mkdtempSync(join(tmpdir(), 'codemie-local-replace-')));
  });

  afterAll(async () => {
    for (const pid of pids) if (alive(pid)) process.kill(pid, 'SIGKILL');
    await cleanUpHomes(sandbox, homes);
  }, 30_000);

  async function machine(name: string, clients: LocalClientName[]): Promise<{ h: LocalFolderHome; scheduler: SchedulerStandIns }> {
    const h = localFolderHome(sandbox, name, { clients, port: await freeLoopbackPort() });
    homes.push(h.codemieHome);
    return { h, scheduler: schedulerStandIns(join(h.root, 'scheduler')) };
  }

  const installArgs = ['analytics', 'sync', 'install', '--webhook', WEBHOOK_URL, '--include-external', 'always', '--task-name', TASK];

  /** `sync install` in a terminal, answering the replacement question with `answer`. */
  const installInTerminal = (h: LocalFolderHome, scheduler: SchedulerStandIns, answer: 'n' | 'y') =>
    answerInTerminal(h, scheduler.dir, installArgs, REPLACE_QUESTION, answer);

  /** The files a replacement may change, by name: their contents, null when absent. */
  function routeFiles(h: LocalFolderHome): Record<string, string | null> {
    return {
      record: read(join(h.codemieHome, 'background-destination.json')),
      connection: read(join(h.codemieHome, 'proxy-connection.json')),
      claude: read(claudeSettingsPath(h.userHome)),
      vscode: read(join(vsCodeDir(h.userHome), 'User', 'settings.json')),
      copilotCli: read(join(h.userHome, '.copilot', 'hooks', 'codemie-copilot-cli-hooks.json')),
    };
  }

  // @case local-folder_TC_029
  it('sync install in a terminal on a project machine, answered No: the question is asked and nothing of the project changes', async () => {
    const { h, scheduler } = await machine('l1-11', CLIENTS);
    const project = await projectMachine(h, await freeLoopbackPort());
    pids.push(project.pid);
    routeVsCodeClaudeCode(h, h.port);
    const before = routeFiles(h);

    const { lines, exitCode } = await installInTerminal(h, scheduler, 'n');

    expect(exitCode, lines.join('\n')).toBe(0);
    expect(lines).toEqual(expect.arrayContaining([
      `The local folder replaces project \`${PROJECT}\` (\`${project.environmentUrl}\`).`,
      'This removes the CodeMie proxy route from:',
      '- VS Code Claude Code extension',
      `What the proxy has not sent to project \`${PROJECT}\` yet is sent only by a CodeMie launcher on that login.`,
      `Local folder:     not turned on — the background proxy still sends to project \`${PROJECT}\``,
    ]));
    expect(stateOf(h.codemieHome)!.pid).toBe(project.pid);
    expect(alive(project.pid)).toBe(true);
    expect(routeFiles(h)).toEqual(before);
    expect(scheduler.loaded()).toEqual([loadedName(TASK)]);
    const settings = JSON.parse(readFileSync(join(h.codemieHome, 'analytics-sync.json'), 'utf-8')) as Record<string, unknown>;
    expect(settings).not.toHaveProperty('local');
  }, CASE_TIMEOUT_MS);

  // Answered Yes (TC_029) is checked by the replacement journey (analytics-local-folder-journey-replace.test.ts), which
  // also delivers what the machine gathers afterwards.

  // @case local-folder_TC_030
  it('a project daemon started by hand on a local machine is replaced by the next local hook, on its port', async () => {
    const SESSION = '77777777-2222-4333-8444-000000000044';
    const { h, scheduler } = await machine('l1-44', ['claude-code']);
    const install = runIsolatedCli(h, ['analytics', 'sync', 'install', '--webhook', WEBHOOK_URL, '--include-external', 'always'], {
      cwd: h.cwd, env: h.env, pathPrefix: scheduler.dir, timeoutMs: 45_000,
    });
    expectExit(install, 0);
    const local = stateOf(h.codemieHome)!;
    process.kill(local.pid, 'SIGKILL');
    await expect.poll(() => alive(local.pid), { timeout: 10_000 }).toBe(false);
    const hand = await startProjectDaemon({ ...h, port: local.port }, `http://127.0.0.1:${await freeLoopbackPort()}`);
    pids.push(hand);

    const runs = await playSession(h, 'claude-code', SESSION, h.cwd, h.env);

    for (const run of runs) expect(run.code, run.stderr).toBe(0);
    const state = stateOf(h.codemieHome)!;
    pids.push(state.pid);
    expect(state).toMatchObject({ mode: 'local', port: local.port });
    expect(state.pid).not.toBe(hand);
    await expect.poll(() => alive(hand), { timeout: 10_000 }).toBe(false);
    expect(readdirSync(join(h.codemieHome, 'analytics', 'spool'))).toContain(`${SESSION}.hooks.ndjson`);
    // Claude Code's own telemetry, sent as its settings say, is taken by the new daemon.
    const claudeEnv = (JSON.parse(readFileSync(claudeSettingsPath(h.userHome), 'utf-8')) as { env: Record<string, string> }).env;
    const status = await fetch(`${claudeEnv.OTEL_EXPORTER_OTLP_ENDPOINT}/v1/logs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: claudeEnv.OTEL_EXPORTER_OTLP_HEADERS.replace(/^Authorization=/, '') },
      body: JSON.stringify(claudeExport('logs', SESSION)),
    }).then((response) => response.status);
    expect(status, describeRun(install)).toBe(200);
    expect(readdirSync(join(h.codemieHome, 'analytics', 'spool'))).toContain(`${SESSION}.otel_logs.ndjson`);
  }, CASE_TIMEOUT_MS);

  // @case local-folder_TC_031
  it('proxy connect on a local machine with no terminal and no --yes: exit 1, nothing changed', async () => {
    const { h, scheduler } = await machine('l1-52', ['claude-code']);
    expectExit(runIsolatedCli(h, ['analytics', 'sync', 'install', '--webhook', WEBHOOK_URL, '--include-external', 'always'], {
      cwd: h.cwd, env: h.env, pathPrefix: scheduler.dir, timeoutMs: 45_000,
    }), 0);
    const daemon = stateOf(h.codemieHome)!;
    pids.push(daemon.pid);
    projectProfile(h, `http://127.0.0.1:${await freeLoopbackPort()}`);
    const before = routeFiles(h);

    const connect = runIsolatedCli(h, ['proxy', 'connect', '--claude-otlp', '--profile', 'p1'], {
      cwd: h.cwd, env: { ...h.env, ...projectAuthEnv() }, pathPrefix: scheduler.dir, timeoutMs: 45_000,
    });

    expectExit(connect, 1);
    expect(connect.stderr).toContain('no interactive terminal is available');
    expect(routeFiles(h)).toEqual(before);
    expect(stateOf(h.codemieHome)).toMatchObject({ pid: daemon.pid, mode: 'local' });
    expect(alive(daemon.pid)).toBe(true);
  }, CASE_TIMEOUT_MS);
});

// The SSO-backed half of TC_031: opt-in, never in CI (see the file comment).
describe.skipIf(!SSO_BASE_URL || process.platform === 'win32' || !existsSync(DAEMON_DIST))('proxy connect --yes over the local folder (SSO, opt-in)', () => {
  let sandbox: string;
  const homes: string[] = [];

  beforeAll(() => {
    sandbox = realDir(mkdtempSync(join(tmpdir(), 'codemie-local-replace-sso-')));
  });

  afterAll(async () => {
    await cleanUpHomes(sandbox, homes);
  }, 30_000);

  // @case local-folder_TC_031
  it('--yes settles the half-done moves, drops the spool and writes the project record', async () => {
    const MOVED = '77777777-2222-4333-8444-000000000053';
    const UNMOVED = '77777777-2222-4333-8444-000000000054';
    const h = localFolderHome(sandbox, 'l1-53', { clients: ['claude-code'], port: await freeLoopbackPort() });
    homes.push(h.codemieHome);
    const scheduler = schedulerStandIns(join(h.root, 'scheduler'));
    expectExit(runIsolatedCli(h, ['analytics', 'sync', 'install', '--webhook', WEBHOOK_URL, '--include-external', 'always'], {
      cwd: h.cwd, env: h.env, pathPrefix: scheduler.dir, timeoutMs: 45_000,
    }), 0);
    await playSession(h, 'claude-code', UNMOVED, h.cwd, h.env);
    // A move cut short: the marker, and a folder file that ends in half a line.
    const sessions = join(h.codemieHome, 'analytics', 'sessions');
    mkdirSync(sessions, { recursive: true });
    const spool = join(h.codemieHome, 'analytics', 'spool');
    writeFileSync(join(spool, `${MOVED}.hooks.ndjson`), readFileSync(join(spool, `${UNMOVED}.hooks.ndjson`), 'utf-8').replaceAll(UNMOVED, MOVED));
    writeFileSync(join(sessions, `${MOVED}.moving`), '');
    writeFileSync(join(sessions, `${MOVED}.hooks.jsonl`), '{"partial":');
    const codeMieUrl = process.env.CODEMIE_IT_SSO_CODEMIE_URL ?? new URL(SSO_BASE_URL as string).origin;
    writeFileSync(join(h.codemieHome, 'codemie-cli.config.json'), JSON.stringify({
      version: 2,
      activeProfile: 'it-local-replace',
      profiles: { 'it-local-replace': { name: 'it-local-replace', provider: 'ai-run-sso', baseUrl: SSO_BASE_URL, codeMieUrl, codeMieProject: 'it' } },
    }));

    const connect = runIsolatedCli(h, ['proxy', 'connect', '--claude-otlp', '--profile', 'it-local-replace', '--yes'], {
      cwd: h.cwd, env: h.env, pathPrefix: scheduler.dir, timeoutMs: 120_000,
    });

    try {
      expectExit(connect, 0);
      expect(existsSync(join(sessions, `${MOVED}.moving`))).toBe(false);
      const moved = readFileSync(join(sessions, `${MOVED}.hooks.jsonl`), 'utf-8').split('\n').filter(Boolean);
      expect(moved.length).toBeGreaterThan(0);
      for (const line of moved) expect(() => JSON.parse(line)).not.toThrow();
      expect(existsSync(spool)).toBe(false);
      expect(JSON.parse(readFileSync(join(h.codemieHome, 'background-destination.json'), 'utf-8'))).toMatchObject({ version: 1, owner: 'it-local-replace' });
      expect(existsSync(join(h.codemieHome, 'proxy-connection.json'))).toBe(true);
    } finally {
      runIsolatedCli(h, ['proxy', 'disconnect', '--all'], { cwd: h.cwd, env: h.env, pathPrefix: scheduler.dir, timeoutMs: 60_000 });
    }
  }, 180_000);
});
