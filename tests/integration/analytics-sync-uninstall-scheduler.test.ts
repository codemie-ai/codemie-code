/**
 * `codemie analytics sync uninstall` through the CLI as a process, against stand-in schedulers that remember their
 * jobs: what it leaves of the user's own client settings, how it finds and removes its job when the sync settings are
 * lost, what it says and keeps when the scheduler refuses to stop the job, and the CODEMIE_HOME the job and the client
 * hooks carry. Each case has its own CODEMIE_HOME, user home and scheduler.
 *
 * The stand-ins are POSIX shell scripts: on Windows the CLI would reach the real `schtasks`, so the suite skips there.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { describeRun, expectExit, realDir, runIsolatedCli, type IsolatedRunResult } from '../helpers/isolated-cli.js';
import { alive, cleanUpHomes, DAEMON_DIST, freeLoopbackPort, runHook, stateOf } from '../helpers/local-daemon.js';
import {
  claudeSettingsPath,
  localFolderHome,
  vsCodeDir,
  type LocalClientName,
  type LocalFolderHome,
} from '../helpers/local-folder-home.js';
import { loadedName, schedulerStandIns, type SchedulerStandIns } from '../helpers/scheduler-stand-ins.js';
import { storeSession } from '../helpers/stored-sessions.js';

const CASE_TIMEOUT_MS = 90_000;

/** The file the CLI writes the job into, under `userHome`. */
function jobFile(userHome: string, name: string): string {
  return process.platform === 'darwin'
    ? join(userHome, 'Library', 'LaunchAgents', `${name}.plist`)
    : join(userHome, '.config', 'systemd', 'user', `${name}.service`);
}

const json = (path: string): Record<string, unknown> => JSON.parse(readFileSync(path, 'utf-8')) as Record<string, unknown>;

describe.skipIf(process.platform === 'win32' || !existsSync(DAEMON_DIST))('sync uninstall and the OS job', () => {
  let sandbox: string;
  const homes: string[] = [];

  beforeAll(() => {
    sandbox = realDir(mkdtempSync(join(tmpdir(), 'codemie-sync-uninstall-')));
  });

  afterAll(async () => {
    await cleanUpHomes(sandbox, homes);
  }, 30_000);

  async function machine(name: string, clients: LocalClientName[], codemieHome?: string): Promise<{ h: LocalFolderHome; scheduler: SchedulerStandIns }> {
    const h = localFolderHome(sandbox, name, { clients, port: await freeLoopbackPort(), codemieHome });
    homes.push(h.codemieHome);
    return { h, scheduler: schedulerStandIns(join(h.root, 'scheduler')) };
  }

  function sync(h: LocalFolderHome, scheduler: SchedulerStandIns, args: string[], env: Record<string, string> = {}): IsolatedRunResult {
    return runIsolatedCli(h, ['analytics', 'sync', ...args], {
      cwd: h.cwd, env: { ...h.env, ...env }, pathPrefix: scheduler.dir, timeoutMs: 45_000,
    });
  }

  function bareRepo(h: LocalFolderHome): string {
    const remote = join(h.root, 'remote.git');
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
    return pathToFileURL(remote).href;
  }

  // @case local-folder_TC_026
  it('the user\'s own client entries stay and the CodeMie ones go; the stored sessions, the markers and the log are kept', async () => {
    const { h, scheduler } = await machine('l1-60', ['claude-code', 'copilot-cli', 'copilot-chat']);
    const TASK = 'com.example.codemie-uninstall-l160';

    // The user's own entries, and a Copilot CLI hook file an earlier `proxy connect` wrote.
    const claudeBefore = {
      env: { MY_KEY: 'mine' },
      hooks: { Stop: [{ matcher: '', hooks: [{ type: 'command', command: 'echo user-stop' }] }] },
    };
    writeFileSync(claudeSettingsPath(h.userHome), `${JSON.stringify(claudeBefore, null, 2)}\n`);
    const copilotHooks = join(h.userHome, '.copilot', 'hooks');
    mkdirSync(copilotHooks, { recursive: true });
    const oldCli = '/opt/old/node_modules/@codemieai/code/bin/codemie.js';
    const oldEntry = (event: string) => [{ exec: '/usr/local/bin/node', args: [oldCli, 'hook', '--agent', 'copilot-cli-otlp', '--event', event], timeoutSec: 30 }];
    writeFileSync(join(copilotHooks, 'codemie-copilot-cli-hooks.json'), JSON.stringify({ version: 1, hooks: { sessionStart: oldEntry('sessionStart'), sessionEnd: oldEntry('sessionEnd') } }));
    const userCopilotHooks = `${JSON.stringify({ version: 1, hooks: { sessionStart: [{ bash: 'echo user-copilot-start', timeoutSec: 5 }] } })}\n`;
    writeFileSync(join(copilotHooks, 'my-hooks.json'), userCopilotHooks);
    const vsCodeSettings = join(vsCodeDir(h.userHome), 'User', 'settings.json');
    const vsCodeBefore = { 'editor.fontSize': 13, 'chat.hookFilesLocations': { '~/my-chat-hooks.json': true } };
    writeFileSync(vsCodeSettings, JSON.stringify(vsCodeBefore, null, 2));

    expectExit(sync(h, scheduler, ['install', '--git-repo', bareRepo(h), '--include-external', 'always', '--task-name', TASK]), 0);
    const daemon = stateOf(h.codemieHome)!;
    expect(daemon.mode).toBe('local');
    expect(existsSync(join(h.codemieHome, 'hooks', 'copilot-chat-hooks.json'))).toBe(true);
    // A session left in the spool, and a delivery that writes the markers and the log.
    const hook = await runHook(h, 'claude-code-otlp', {
      hook_event_name: 'UserPromptSubmit', session_id: '11111111-2222-4333-8444-000000000060', transcript_path: join(h.root, 't.jsonl'), cwd: h.cwd, prompt: 'hi',
    }, h.env);
    expect(hook.code, hook.stderr).toBe(0);
    const sessions = join(h.codemieHome, 'analytics', 'sessions');
    storeSession(h.codemieHome, '11111111-2222-4333-8444-000000000061');
    const run = sync(h, scheduler, ['run']);
    expectExit(run, 0);
    expect(run.stdout).toMatch(/ ok sent \S+\.otlp\.jsonl\.gz /);
    const markers = readdirSync(h.codemieHome).filter((name) => name.startsWith('analytics-last-sent'));
    expect(markers.length).toBeGreaterThan(0);

    const uninstall = sync(h, scheduler, ['uninstall']);

    expectExit(uninstall, 0);
    expect(uninstall.stdout).toContain(`The OS job ${TASK} was removed.`);
    expect(uninstall.stdout).toContain('The sync settings were removed.');
    // Every client: the user's entries exactly as they were.
    expect(json(claudeSettingsPath(h.userHome))).toEqual(claudeBefore);
    expect(existsSync(join(copilotHooks, 'codemie-copilot-cli-hooks.json'))).toBe(false);
    expect(readFileSync(join(copilotHooks, 'my-hooks.json'), 'utf-8')).toBe(userCopilotHooks);
    expect(json(vsCodeSettings)).toEqual(vsCodeBefore);
    expect(existsSync(join(h.codemieHome, 'hooks', 'copilot-chat-hooks.json'))).toBe(false);
    // The proxy and what only it used are gone.
    expect(alive(daemon.pid)).toBe(false);
    for (const gone of ['proxy-daemon.json', 'proxy-connection.json', 'background-destination.json', 'analytics-sync.json', join('analytics', 'spool'), join('analytics', 'excluded')]) {
      expect(existsSync(join(h.codemieHome, gone)), gone).toBe(false);
    }
    expect(scheduler.loaded()).toEqual([]);
    expect(existsSync(jobFile(h.userHome, TASK))).toBe(false);
    // Kept: what was gathered, the markers, the run log.
    expect(readdirSync(sessions)).toContain('11111111-2222-4333-8444-000000000061.hooks.jsonl');
    for (const marker of markers) expect(existsSync(join(h.codemieHome, marker)), marker).toBe(true);
    expect(existsSync(join(h.codemieHome, 'logs', 'analytics-sync.log'))).toBe(true);
  }, CASE_TIMEOUT_MS);

  // A JSON-report install (no client on the machine, so no daemon) is enough for the job: its search, its removal.
  it.each([
    ['are `{}`', (file: string) => writeFileSync(file, '{}'), true],
    ['were deleted', (file: string) => rmSync(file), false],
  ] as const)('the sync settings %s: the job is found by its command and removed; the job of another CODEMIE_HOME is left', async (_case, lose, fileRemoved) => {
    // @case local-folder_TC_027
    const { h, scheduler } = await machine(`r-01-${fileRemoved ? 'empty' : 'deleted'}`, []);
    const TASK = 'com.example.codemie-uninstall-r01';
    const OTHER = 'com.example.codemie-uninstall-r01-other';
    const otherHome = realDir(join(h.root, 'other-codemie-home'));
    expectExit(sync(h, scheduler, ['install', '--webhook', 'https://hooks.example.invalid/r01', '--task-name', TASK]), 0);
    expectExit(sync(h, scheduler, ['install', '--webhook', 'https://hooks.example.invalid/r01', '--task-name', OTHER], { CODEMIE_HOME: otherHome }), 0);
    expect(scheduler.loaded().sort()).toEqual([loadedName(TASK), loadedName(OTHER)].sort());
    lose(join(h.codemieHome, 'analytics-sync.json'));

    const uninstall = sync(h, scheduler, ['uninstall']);

    expectExit(uninstall, 0);
    expect(uninstall.stdout).toContain(`The OS job ${TASK} was removed.`);
    expect(uninstall.stdout).not.toContain(OTHER);
    expect(uninstall.stdout.includes('The sync settings were removed.'), describeRun(uninstall)).toBe(fileRemoved);
    expect(scheduler.loaded()).toEqual([loadedName(OTHER)]);
    expect(existsSync(jobFile(h.userHome, TASK))).toBe(false);
    expect(existsSync(jobFile(h.userHome, OTHER))).toBe(true);
    expect(existsSync(join(otherHome, 'analytics-sync.json'))).toBe(true);
  }, CASE_TIMEOUT_MS);

  it('the scheduler refuses to stop the job: "could not be removed", exit 1, the name kept; the next uninstall removes it', async () => {
    // @case local-folder_TC_027
    const { h, scheduler } = await machine('r-01-refused', []);
    const TASK = 'com.example.codemie-uninstall-refused';
    expectExit(sync(h, scheduler, ['install', '--webhook', 'https://hooks.example.invalid/r01', '--task-name', TASK]), 0);
    scheduler.refuse(TASK.replace(/\./g, '\\.'));

    const refused = sync(h, scheduler, ['uninstall']);

    expectExit(refused, 1);
    expect(refused.stdout).toContain(`Analytics sync uninstalled, but the OS job ${TASK} could not be removed.`);
    expect(scheduler.loaded()).toEqual([loadedName(TASK)]);
    const kept = json(join(h.codemieHome, 'analytics-sync.json'));
    expect(kept).toEqual({ taskName: TASK, taskNames: [TASK] });

    scheduler.refuse(null);
    const retry = sync(h, scheduler, ['uninstall']);

    expectExit(retry, 0);
    expect(retry.stdout).toContain(`The OS job ${TASK} was removed.`);
    expect(scheduler.loaded()).toEqual([]);
    expect(existsSync(join(h.codemieHome, 'analytics-sync.json'))).toBe(false);
  }, CASE_TIMEOUT_MS);

  // @case local-folder_TC_028
  it('with CODEMIE_HOME set: the job and every client hook carry that home', async () => {
    const { h, scheduler } = await machine('r-02', ['claude-code', 'copilot-cli'], 'alt-codemie-home');
    const TASK = 'com.example.codemie-uninstall-r02';

    expectExit(sync(h, scheduler, ['install', '--git-repo', bareRepo(h), '--include-external', 'always', '--task-name', TASK]), 0);

    const job = readFileSync(jobFile(h.userHome, TASK), 'utf-8');
    if (process.platform === 'darwin') {
      expect(job).toMatch(new RegExp(`<key>CODEMIE_HOME</key>\\s*<string>${h.codemieHome.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</string>`));
    } else {
      expect(job).toContain(`Environment="CODEMIE_HOME=${h.codemieHome}"`);
    }
    const claude = json(claudeSettingsPath(h.userHome)) as { env: Record<string, string> };
    expect(claude.env.CODEMIE_HOME).toBe(h.codemieHome);
    const copilot = json(join(h.userHome, '.copilot', 'hooks', 'codemie-copilot-cli-hooks.json')) as {
      hooks: Record<string, Array<{ env?: Record<string, string> }>>;
    };
    const entries = Object.values(copilot.hooks).flat();
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) expect(entry.env?.CODEMIE_HOME).toBe(h.codemieHome);
  }, CASE_TIMEOUT_MS);
});
