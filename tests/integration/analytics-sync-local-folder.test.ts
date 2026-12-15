/**
 * The local folder through the CLI as a process, each run in a private CODEMIE_HOME and HOME and a global git config
 * of its own: `sync install` with no terminal over a project record, the first switch of a scheduled run on a home an
 * earlier release made, and the notice that switch leaves, printed once by the next command run in a terminal. A
 * command that reaches the scheduler runs with stand-in `launchctl`, `systemctl` and `loginctl` first on PATH, so no
 * real scheduler is touched.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, join, resolve } from 'path';
import { describeRun, expectExit, isolatedEnv, realDir, runIsolatedCli } from '../helpers/isolated-cli.js';
import { cleanUpHomes, DAEMON_DIST, freeLoopbackPort } from '../helpers/local-daemon.js';
import { localFolderHome, staleLocalState, type LocalClientName, type LocalFolderHome } from '../helpers/local-folder-home.js';
import { schedulerStandIns } from '../helpers/scheduler-stand-ins.js';

const TEST_TIMEOUT_MS = 60_000;
const WEBHOOK = 'https://127.0.0.1:9/local-folder-test';

let sandbox: string;
let standIns: string;

function home(name: string): { codemieHome: string; userHome: string; cwd: string; env: Record<string, string> } {
  const userHome = realDir(join(sandbox, name, 'user-home'));
  const gitConfig = join(userHome, '.gitconfig');
  writeFileSync(gitConfig, '[user]\n\temail = dev@example.com\n');
  return {
    codemieHome: realDir(join(sandbox, name, 'codemie-home')),
    userHome,
    cwd: realDir(join(sandbox, name, 'project')),
    // Every home a client writer of the local folder reads is the case's own.
    env: {
      GIT_CONFIG_GLOBAL: gitConfig,
      APPDATA: userHome,
      LOCALAPPDATA: userHome,
      XDG_CONFIG_HOME: userHome,
      COPILOT_HOME: join(userHome, '.copilot'),
      CODEX_HOME: join(userHome, '.codex'),
    },
  };
}

describe('the local folder through the CLI', () => {
  beforeAll(() => {
    if (!existsSync(resolve('./dist/cli/index.js'))) {
      throw new Error('dist not found: run `npm run build` before the cli integration tests.');
    }
    sandbox = realDir(mkdtempSync(join(tmpdir(), 'codemie-sync-local-folder-')));
    standIns = schedulerStandIns(join(sandbox, 'stand-ins')).dir;
  });

  afterAll(() => {
    rmSync(sandbox, { recursive: true, force: true });
  });

  // The stand-ins are POSIX shell scripts: on Windows the install would reach the real `schtasks`.
  it.skipIf(process.platform === 'win32')('sync install with no terminal over a project record: the one line, exit 0, the JSON-report job registered', () => {
    const h = home('install-over-project');
    const record = JSON.stringify({
      version: 1, project: 'Proj-A', environmentUrl: 'https://env.example.com/api', owner: 'o@example.com', loginUrl: 'https://env.example.com', savedAt: 1,
    });
    writeFileSync(join(h.codemieHome, 'background-destination.json'), record);

    const result = runIsolatedCli(h, ['analytics', 'sync', 'install', '--webhook', WEBHOOK], {
      cwd: h.cwd, pathPrefix: standIns, env: h.env, timeoutMs: 45_000,
    });

    expectExit(result, 0);
    expect(result.stdout, describeRun(result)).toContain(
      'Local folder not turned on: the background proxy sends to project `Proj-A`. To replace it, run the `codemie analytics sync install` line your team lead shared in a terminal.'
    );
    expect(result.stdout).toContain('Analytics sync installed.');
    expect(readFileSync(join(h.codemieHome, 'background-destination.json'), 'utf-8')).toBe(record);
    expect(JSON.parse(readFileSync(join(h.codemieHome, 'analytics-sync.json'), 'utf-8'))).toMatchObject({ webhookUrl: WEBHOOK });
  }, TEST_TIMEOUT_MS);

  /** A home an earlier release made, switched by `sync run --scheduled`, which reaches no scheduler: the notice text. */
  function switchEarlierRelease(name: string): { h: ReturnType<typeof home>; text: string } {
    const h = home(name);
    writeFileSync(
      join(h.codemieHome, 'analytics-sync.json'),
      JSON.stringify({ webhookUrl: WEBHOOK, format: 'json', at: '03:00', includeExternal: 'never', local: true, localJob: { node: '/n', entry: '/e' } })
    );
    writeFileSync(
      join(h.codemieHome, 'proxy-daemon.json'),
      JSON.stringify({ pid: 999999, port: 4999, url: 'http://127.0.0.1:4999', profile: '', gatewayKey: 'codemie-proxy', mode: 'local', startedAt: '2026-11-01T00:00:00.000Z' })
    );
    for (const folder of ['sessions', 'spool', 'excluded']) mkdirSync(join(h.codemieHome, 'analytics', folder), { recursive: true });
    mkdirSync(join(h.userHome, '.copilot'), { recursive: true });

    const run = runIsolatedCli(h, ['analytics', 'sync', 'run', '--scheduled'], { cwd: h.cwd, env: h.env, timeoutMs: 45_000 });

    // No session in the window: the run skips the delivery.
    expectExit(run, 0);
    expect(run.stdout).toMatch(/ skip no sessions in window \S+ target=webhook\n$/);
    expect(JSON.parse(readFileSync(join(h.codemieHome, 'background-destination.json'), 'utf-8'))).toMatchObject({ version: 2, kind: 'local-folder' });
    const log = readFileSync(join(h.codemieHome, 'logs', 'analytics-sync.log'), 'utf-8');
    expect(log, describeRun(run)).toMatch(/^\S+ (ok|warn) local folder turned on: .*Copilot CLI/m);
    expect(existsSync(join(h.userHome, '.copilot', 'hooks', 'codemie-copilot-cli-hooks.json'))).toBe(true);
    const text = readFileSync(join(h.codemieHome, 'analytics-local-notice.txt'), 'utf-8').trim();
    expect(text).toMatch(/^The daily analytics job: local folder turned on: /);
    return { h, text };
  }

  it('a home an earlier release made, through sync run --scheduled: the local folder turned on, the run log line, the notice', () => {
    switchEarlierRelease('earlier-release');
  }, TEST_TIMEOUT_MS);

  // `script` gives the command a terminal on macOS and Linux alone, and `sync status` reaches the scheduler.
  it.skipIf(process.platform === 'win32')('the notice of that switch is printed once, by the next command run in a terminal', () => {
    const { h, text } = switchEarlierRelease('earlier-release-notice');
    const notice = join(h.codemieHome, 'analytics-local-notice.txt');

    // In a terminal: `script` gives the command one, on macOS and on Linux.
    const inTerminal = (): string => {
      const cli = [process.execPath, resolve('./bin/codemie.js'), 'analytics', 'sync', 'status'];
      const args = process.platform === 'darwin'
        ? ['-q', '/dev/null', ...cli]
        : ['-qec', cli.map((part) => `'${part}'`).join(' '), '/dev/null'];
      const env = isolatedEnv();
      const result = spawnSync('script', args, {
        cwd: h.cwd,
        encoding: 'utf-8',
        timeout: 30_000,
        // `script` takes the terminal it gives the command from a stdin that is not a socket.
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...env, PATH: `${standIns}${delimiter}${env.PATH ?? ''}`, ...h.env, CODEMIE_HOME: h.codemieHome, HOME: h.userHome, NO_COLOR: '1' },
      });
      expect(result.error, JSON.stringify(result)).toBeUndefined();
      return `${result.stdout}${result.stderr}`;
    };
    expect(inTerminal().split(text).length - 1).toBe(1);
    expect(existsSync(notice)).toBe(false);
    expect(inTerminal()).not.toContain(text);
  }, TEST_TIMEOUT_MS);
});

// The stand-ins are POSIX shell scripts: on Windows the install would reach the real `schtasks`.
describe.skipIf(process.platform === 'win32' || !existsSync(DAEMON_DIST))('sync install and the scheduled switch of the local folder', () => {
  const WEBHOOK_URL = 'https://hooks.example.invalid/local-install';
  let root: string;
  const homes: string[] = [];

  beforeAll(() => {
    root = realDir(mkdtempSync(join(tmpdir(), 'codemie-local-install-')));
  });

  afterAll(async () => {
    await cleanUpHomes(root, homes);
  }, 30_000);

  async function machine(name: string, clients: LocalClientName[]): Promise<LocalFolderHome> {
    const h = localFolderHome(root, name, { clients, port: await freeLoopbackPort() });
    homes.push(h.codemieHome);
    return h;
  }

  function install(h: LocalFolderHome, extra: string[] = []) {
    const scheduler = schedulerStandIns(join(h.root, 'scheduler'));
    return runIsolatedCli(h, ['analytics', 'sync', 'install', '--webhook', WEBHOOK_URL, '--include-external', 'always', ...extra], {
      cwd: h.cwd, env: h.env, pathPrefix: scheduler.dir, timeoutMs: 45_000,
    });
  }

  // As the CLI writes it: `saveUserEmail` on an empty config keeps `activeProfile: 'default'` with no profile, and a config
  // with an empty `activeProfile` is not read as one at all.
  const configWith = (fields: Record<string, unknown>) => JSON.stringify({ version: 2, activeProfile: 'default', profiles: {}, ...fields });
  const PROFILE = { p1: { name: 'p1', provider: 'openai', baseUrl: 'https://api.example.invalid/v1', model: 'gpt-x', apiKey: 'not-a-key' } };

  // @case local-folder_TC_002
  it('every client on the machine: set up in the order Claude Code, Copilot CLI, Copilot Chat; the Copilot hooks run this Node and this CLI', async () => {
    const h = await machine('l1-02', ['claude-code', 'copilot-cli', 'copilot-chat']);

    const result = install(h);

    expectExit(result, 0);
    expect(result.stdout).toMatch(/^ {2}Clients set up: {3}Claude Code, Copilot CLI, Copilot Chat$/m);
    const cliScript = resolve('./bin/codemie.js');
    const sameNode = (path: string) => realpathSync(path) === realpathSync(process.execPath);
    const cliHooks = JSON.parse(readFileSync(join(h.userHome, '.copilot', 'hooks', 'codemie-copilot-cli-hooks.json'), 'utf-8')) as {
      hooks: Record<string, Array<{ exec: string; args: string[] }>>;
    };
    const cliEntries = Object.values(cliHooks.hooks).flat();
    expect(cliEntries.length).toBeGreaterThan(0);
    for (const entry of cliEntries) {
      expect(sameNode(entry.exec), entry.exec).toBe(true);
      expect(entry.args[0]).toBe(cliScript);
    }
    const chatHooks = JSON.parse(readFileSync(join(h.codemieHome, 'hooks', 'copilot-chat-hooks.json'), 'utf-8')) as {
      hooks: Record<string, Array<{ command: string }>>;
    };
    const chatEntries = Object.values(chatHooks.hooks).flat();
    expect(chatEntries.length).toBeGreaterThan(0);
    for (const entry of chatEntries) {
      const [node, script] = [...entry.command.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
      expect(sameNode(node), entry.command).toBe(true);
      expect(script).toBe(cliScript);
    }
  }, 90_000);

  // @case local-folder_TC_003
  it('a profile and a userEmail in the CLI config: local mode turns on with no question, under the config\'s email', async () => {
    const h = await machine('l1-03', ['claude-code']);
    writeFileSync(join(h.codemieHome, 'codemie-cli.config.json'), configWith({ activeProfile: 'p1', profiles: PROFILE, userEmail: 'config.user@example.com' }));

    const result = install(h);

    expectExit(result, 0);
    expect(result.stdout).toMatch(/^ {2}Mode: {13}local — /m);
    expect(result.stdout).toMatch(/^ {2}Email: {12}config\.user@example\.com$/m);
    expect(JSON.parse(readFileSync(join(h.codemieHome, 'background-destination.json'), 'utf-8'))).toMatchObject({ version: 2, kind: 'local-folder' });
  }, 90_000);

  // @case local-folder_TC_004
  it('after install the analytics folder is 0700 and the sync settings 0600', async () => {
    const h = await machine('l3-52', ['claude-code']);

    expectExit(install(h), 0);

    expect(statSync(join(h.codemieHome, 'analytics')).mode & 0o777).toBe(0o700);
    expect(statSync(join(h.codemieHome, 'analytics-sync.json')).mode & 0o777).toBe(0o600);
  }, 90_000);

  // @case local-folder_TC_005
  // @case local-folder_TC_006
  // @case local-folder_TC_007
  // @case local-folder_TC_008
  // @case local-folder_TC_009
  it.each([
    ['the lead\'s `never`', (h: LocalFolderHome) => settingsWith(h, 'never'), (h: LocalFolderHome) => settingsWith(h, 'always')],
    ['a profile', (h: LocalFolderHome) => writeFileSync(configFile(h), configWith({ activeProfile: 'p1', profiles: PROFILE })), (h: LocalFolderHome) => rmSync(configFile(h))],
    ['a userEmail', (h: LocalFolderHome) => writeFileSync(configFile(h), configWith({ userEmail: 'config.user@example.com' })), (h: LocalFolderHome) => rmSync(configFile(h))],
    [
      'a daemon state with an upstream',
      (h: LocalFolderHome) => writeFileSync(stateFile(h), JSON.stringify({ ...staleLocalState(h.port), mode: undefined, profile: 'p1', targetUrl: 'https://codemie.example.invalid/api' })),
      (h: LocalFolderHome) => writeFileSync(stateFile(h), JSON.stringify(staleLocalState(h.port))),
    ],
    [
      'a connection record',
      (h: LocalFolderHome) => writeFileSync(join(h.codemieHome, 'proxy-connection.json'), JSON.stringify({ version: 1, profile: 'p1', updatedAt: '' })),
      (h: LocalFolderHome) => rmSync(join(h.codemieHome, 'proxy-connection.json')),
    ],
  ] as const)('a home an earlier release made, with %s: the scheduled run writes nothing; once it is gone the next run switches', async (_case, block, unblock) => {
    const h = await machine(`l3-11-${_case.replace(/\W+/g, '-')}`, ['copilot-cli']);
    settingsWith(h, 'always');
    block(h);
    const scheduledRun = () => runIsolatedCli(h, ['analytics', 'sync', 'run', '--scheduled'], { cwd: h.cwd, env: h.env, timeoutMs: 45_000 });
    const record = join(h.codemieHome, 'background-destination.json');
    const tried = join(h.codemieHome, 'analytics-local-switch-tried');

    expectExit(scheduledRun(), 0);
    expect(existsSync(record)).toBe(false);
    expect(existsSync(tried)).toBe(false);

    unblock(h);
    const switched = scheduledRun();

    expectExit(switched, 0);
    expect(existsSync(tried)).toBe(true);
    expect(JSON.parse(readFileSync(record, 'utf-8')), describeRun(switched)).toMatchObject({ version: 2, kind: 'local-folder' });
  }, 90_000);

  function settingsWith(h: LocalFolderHome, includeExternal: string): void {
    writeFileSync(join(h.codemieHome, 'analytics-sync.json'), JSON.stringify({ webhookUrl: WEBHOOK_URL, format: 'json', at: '03:00', includeExternal }));
  }
  const configFile = (h: LocalFolderHome) => join(h.codemieHome, 'codemie-cli.config.json');
  const stateFile = (h: LocalFolderHome) => join(h.codemieHome, 'proxy-daemon.json');
});
