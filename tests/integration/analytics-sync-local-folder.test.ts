/**
 * The local folder through the CLI as a process, each run in a private CODEMIE_HOME and HOME and a global git config
 * of its own: `sync install` with no terminal over a project record, the first switch of a scheduled run on a home an
 * earlier release made, and the notice that switch leaves, printed once by the next command run in a terminal. A
 * command that reaches the scheduler runs with stand-in `launchctl`, `systemctl` and `loginctl` first on PATH, so no
 * real scheduler is touched.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, join, resolve } from 'path';
import { describeRun, expectExit, isolatedEnv, realDir, runIsolatedCli } from '../helpers/isolated-cli.js';

const TEST_TIMEOUT_MS = 60_000;
const WEBHOOK = 'https://127.0.0.1:9/local-folder-test';

let sandbox: string;
let standIns: string;

/**
 * `launchctl`, `systemctl` and `loginctl` that do nothing and answer success, except to the question whether a job
 * exists (`launchctl print`, `systemctl is-enabled` and `is-active`): no job is registered, and an install asks before
 * it replaces a task it cannot read.
 */
function schedulerStandIns(dir: string): string {
  const shimDir = realDir(dir);
  const scripts: Record<string, string> = {
    launchctl: '#!/bin/sh\n[ "$1" = "print" ] && exit 113\nexit 0\n',
    systemctl:
      '#!/bin/sh\nfor arg in "$@"; do\n  if [ "$arg" = "is-enabled" ]; then\n' +
      '    echo "Failed to get unit file state: No such file or directory" >&2\n    exit 1\n  fi\n' +
      '  if [ "$arg" = "is-active" ]; then\n    echo "inactive"\n    exit 3\n  fi\ndone\nexit 0\n',
    loginctl: '#!/bin/sh\nexit 0\n',
  };
  for (const [name, script] of Object.entries(scripts)) {
    writeFileSync(join(shimDir, name), script, 'utf-8');
    chmodSync(join(shimDir, name), 0o755);
  }
  return shimDir;
}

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
    standIns = schedulerStandIns(join(sandbox, 'stand-ins'));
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
