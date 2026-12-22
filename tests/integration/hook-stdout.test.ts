/**
 * Hook process stdout — CLI contract tests
 *
 * An agent adds a hook's stdout to the model's context (Claude Code on
 * SessionStart / UserPromptSubmit), so `codemie hook` and `codemie sound`
 * must write nothing there but their protocol answer. Drives the built
 * `bin/codemie.js` in an isolated temp home that looks like a fresh upgrade:
 * pending migrations, an older what's-new marker, no update-check timestamp.
 *
 * NODE_ENV / VITEST are stripped so the start-up update check and what's-new
 * notice run as in a real install; the npm registry is a local server that
 * records every request, so no network is touched and a hook's registry call
 * is observable.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { type AddressInfo } from 'node:net';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, existsSync, cpSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGlobalInstall } from '../helpers/global-install.js';
import { seedLegacyHookSession } from '../helpers/legacy-hook-session.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
/** `bin/codemie.js` of a global install, set in beforeAll: a checkout never checks for updates. */
let BIN: string;
const VERSION = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf-8')).version as string;
const OLD_MARKER = '0.0.1';
const RUN_TIMEOUT_MS = 20_000;

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

describe('hook process stdout (codemie hook / codemie sound)', () => {
  let registry: Server;
  let registryUrl: string;
  let registryHits = 0;
  let prefix: string;
  const homes: string[] = [];

  beforeAll(async () => {
    prefix = mkdtempSync(join(tmpdir(), 'codemie-hook-stdout-prefix-'));
    BIN = join(createGlobalInstall(prefix), 'bin', 'codemie.js');
    registry = createServer((_req, res) => {
      registryHits++;
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"error":"not found"}');
    });
    await new Promise<void>(done => registry.listen(0, '127.0.0.1', done));
    registryUrl = `http://127.0.0.1:${(registry.address() as AddressInfo).port}/`;
  }, 60_000);

  afterAll(async () => {
    await new Promise<void>(done => registry.close(() => done()));
    rmSync(prefix, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }, 60_000);

  beforeEach(() => {
    registryHits = 0;
  });

  afterEach(() => {
    for (const home of homes.splice(0)) {
      try {
        rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        /* ignore cleanup errors */
      }
    }
  });

  /** A home right after an upgrade: no migrations.json, an older what's-new marker, no .last-update-check. */
  function freshHome(): string {
    const home = mkdtempSync(join(tmpdir(), 'codemie-hook-stdout-'));
    homes.push(home);
    writeFileSync(join(home, '.last-seen-version'), OLD_MARKER, 'utf-8');
    writeFileSync(join(home, 'transcript.jsonl'), '', 'utf-8');
    return home;
  }

  function sessionStart(home: string): string {
    return JSON.stringify({
      hook_event_name: 'SessionStart',
      session_id: 'agent-session-under-test',
      transcript_path: join(home, 'transcript.jsonl'),
      cwd: home,
    });
  }

  function fileLog(home: string): string {
    const dir = join(home, 'logs');
    if (!existsSync(dir)) return '';
    return readdirSync(dir).map(name => readFileSync(join(dir, name), 'utf-8')).join('\n');
  }

  /** The hook's own completion line for this test's session, as the file log records it. */
  const PROCESSED = '[codemie-session-under-test] [hook] Completed SessionStart event successfully';

  function cliEnv(home: string, extraEnv: Record<string, string>): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    // lint-staged sets NO_COLOR; with vitest's FORCE_COLOR Node would warn on the child's stderr
    delete env.NO_COLOR;
    for (const key of Object.keys(env)) {
      if (key.startsWith('CODEMIE_') || key.startsWith('VITEST') || key.toLowerCase().startsWith('npm_config_')) {
        delete env[key];
      }
    }
    delete env.NODE_ENV;
    env.HOME = home;
    env.USERPROFILE = home;
    env.APPDATA = join(home, 'AppData', 'Roaming');
    env.LOCALAPPDATA = join(home, 'AppData', 'Local');
    env.DO_NOT_TRACK = '1';
    env.npm_config_registry = registryUrl;
    env.npm_config_update_notifier = 'false';
    env.CODEMIE_HOME = home;
    env.CODEMIE_AGENT = 'claude';
    env.CODEMIE_SESSION_ID = 'codemie-session-under-test';
    Object.assign(env, extraEnv);
    return env;
  }

  function run(
    home: string,
    args: string[],
    input: string,
    extraEnv: Record<string, string> = {},
    bin: string = BIN,
    nodeArgs: string[] = []
  ): Promise<RunResult> {
    const env = cliEnv(home, extraEnv);
    return new Promise((done, fail) => {
      const child = spawn(process.execPath, [...nodeArgs, bin, ...args], { cwd: home, env, windowsHide: true });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', chunk => (stdout += chunk));
      child.stderr.on('data', chunk => (stderr += chunk));
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        fail(new Error(`codemie ${args.join(' ')} did not exit within ${RUN_TIMEOUT_MS}ms\nstderr: ${stderr}`));
      }, RUN_TIMEOUT_MS);
      child.on('error', fail);
      child.on('close', code => {
        clearTimeout(timer);
        done({ code, stdout, stderr });
      });
      child.stdin.end(input);
    });
  }

  /** A home where start-up work is done: the same command's exit code without migrations, update check or notice. */
  async function warmHome(): Promise<string> {
    const home = freshHome();
    await run(home, ['version'], '');
    return home;
  }

  it('control: a piped non-hook command still prints the migrations block and checks for updates, but prints no what\'s-new notice', async () => {
    const home = freshHome();
    const res = await run(home, ['version'], '');
    expect(res.code).toBe(0);
    expect(res.stdout).toContain('migration(s)...');
    expect(res.stdout).not.toContain('Updated to');
    expect(readFileSync(join(home, '.last-seen-version'), 'utf-8').trim()).toBe(OLD_MARKER);
    expect(registryHits).toBeGreaterThan(0);
  });

  it('control: --version still prints the migrations block and skips the notice', async () => {
    const home = freshHome();
    const res = await run(home, ['--version'], '');
    expect(res.code).toBe(0);
    expect(res.stdout).toContain('migration(s)...');
    expect(res.stdout).not.toContain('Updated to');
    expect(readFileSync(join(home, '.last-seen-version'), 'utf-8').trim()).toBe(OLD_MARKER);
  });

  it('codemie hook writes 0 bytes to stdout, runs migrations to the file log, skips the update check and the notice', async () => {
    const warm = await warmHome();
    const control = await run(warm, ['hook'], sessionStart(warm));
    registryHits = 0;
    const home = freshHome();

    const res = await run(home, ['hook'], sessionStart(home));

    expect(res.stdout).toBe('');
    expect(res.code).toBe(control.code);
    expect(registryHits).toBe(0);
    expect(existsSync(join(home, 'migrations.json'))).toBe(true);
    expect(fileLog(home)).toContain('[MigrationRunner] Found');
    expect(fileLog(warm)).toContain(PROCESSED);
    expect(fileLog(home)).toContain(PROCESSED);
    expect(readFileSync(join(home, '.last-seen-version'), 'utf-8').trim()).toBe(OLD_MARKER);
    expect(existsSync(join(home, '.last-update-check'))).toBe(false);
  });

  it('codemie sound SessionStart writes 0 bytes to stdout and skips the update check', async () => {
    const warm = await warmHome();
    const control = await run(warm, ['sound', 'SessionStart'], sessionStart(warm));
    registryHits = 0;
    const home = freshHome();

    const res = await run(home, ['sound', 'SessionStart'], sessionStart(home));

    expect(res.stdout).toBe('');
    expect(res.code).toBe(control.code);
    expect(registryHits).toBe(0);
    expect(fileLog(home)).toContain('[MigrationRunner] Found');
    expect(readFileSync(join(home, '.last-seen-version'), 'utf-8').trim()).toBe(OLD_MARKER);
  });

  describe('--json invocations (EPMCDME-16716)', () => {
    it('proxy analytics status --json on a fresh home writes only JSON to stdout, still runs migrations, and skips the update check', async () => {
      const home = freshHome();

      const res = await run(home, ['proxy', 'analytics', 'status', '--json'], '');

      expect(res.code).toBe(0);
      expect(res.stdout).not.toContain('migration(s)');
      expect(() => JSON.parse(res.stdout)).not.toThrow();
      expect(existsSync(join(home, 'migrations.json'))).toBe(true);
      expect(fileLog(home)).toContain('[MigrationRunner] Found');
      expect(registryHits).toBe(0);
      expect(res.stderr).not.toContain('migration(s) failed');
    });

    it('proxy analytics status --json warns on stderr when a start-up migration fails, and keeps stdout pure JSON', async () => {
      const home = freshHome();
      // 001-config-rename reports success:false (invalid-json) for an unparsable legacy config.json.
      writeFileSync(join(home, 'config.json'), '{not json', 'utf-8');

      const res = await run(home, ['proxy', 'analytics', 'status', '--json'], '');

      expect(res.code).toBe(0);
      expect(() => JSON.parse(res.stdout)).not.toThrow();
      expect(res.stdout).not.toContain('migration(s)');
      expect(res.stderr).toMatch(/1 migration\(s\) failed/);
    });
  });

  describe('OTLP hook on a cold proxy daemon', () => {
    const daemonHomes: string[] = [];

    // A daemon that came up wrote its pid to the temp state file; stop it so the case leaves nothing running.
    afterEach(() => {
      for (const home of daemonHomes.splice(0)) {
        const stateFile = join(home, 'proxy-daemon.json');
        if (!existsSync(stateFile)) continue;
        const { pid } = JSON.parse(readFileSync(stateFile, 'utf-8')) as { pid: number };
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          /* already exited */
        }
      }
    });

    // Notification is forwarded as is: the SSO gate (and its browser sign-in) runs only on UserPromptSubmit.
    // The profile has no stored SSO credentials, so the daemon holds a listener and answers 401 until the user
    // signs in. `recordedProfile` seeds the proxy-connection.json that `proxy connect` would have written;
    // without it the hook falls back to the working directory's profile.
    /** A loopback port no process listens on now. */
    async function freeLoopbackPort(): Promise<number> {
      const server = createServer();
      await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
      const { port } = server.address() as AddressInfo;
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      return port;
    }

    async function runColdOtlpHook(
      extraEnv: Record<string, string>,
      recordedProfile?: string,
      activeProfile = 'hook-stdout-test',
      recordedSession = true,
      deadDaemonPort?: number
    ): Promise<{ home: string; res: RunResult }> {
      const home = freshHome();
      daemonHomes.push(home);
      // The state a dead daemon left, naming no upstream: the cold start asks for its port.
      if (deadDaemonPort !== undefined) {
        writeFileSync(
          join(home, 'proxy-daemon.json'),
          JSON.stringify({ pid: 999999, port: deadDaemonPort, url: `http://127.0.0.1:${deadDaemonPort}`, profile: 'gone', gatewayKey: 'codemie-proxy', startedAt: new Date().toISOString() }),
          'utf-8'
        );
      }
      // Notification belongs to an existing session; an unknown owner-less mid-session hook must not start a daemon.
      if (recordedSession) seedLegacyHookSession(home, 'agent-session-under-test');
      writeFileSync(
        join(home, 'codemie-cli.config.json'),
        JSON.stringify({
          version: 2,
          activeProfile,
          profiles: {
            'hook-stdout-test': {
              name: 'hook-stdout-test',
              provider: 'ai-run-sso',
              baseUrl: 'http://127.0.0.1:9/codemie-hook-stdout-test',
            },
            'hook-stdout-other': {
              name: 'hook-stdout-other',
              provider: 'ai-run-sso',
              baseUrl: 'http://127.0.0.1:9/codemie-hook-stdout-other',
            },
          },
        }),
        'utf-8'
      );
      if (recordedProfile) {
        writeFileSync(
          join(home, 'proxy-connection.json'),
          JSON.stringify({
            version: 1,
            profile: recordedProfile,
            clientType: 'claude-code-otlp',
            updatedAt: new Date().toISOString(),
          }),
          'utf-8'
        );
      }
      const notification = JSON.stringify({
        hook_event_name: 'Notification',
        session_id: 'agent-session-under-test',
        transcript_path: join(home, 'transcript.jsonl'),
        cwd: home,
        message: 'Claude is waiting for your input',
        notification_type: 'idle_prompt',
      });

      const res = await run(home, ['hook', '--agent', 'claude-code-otlp'], notification, extraEnv);
      return { home, res };
    }

    it('an unknown mid-session notification without an owner does not start a daemon', async () => {
      const { home, res } = await runColdOtlpHook({}, undefined, 'hook-stdout-test', false);
      expect(res.code).toBe(0);
      expect(res.stdout).toBe('');
      expect(res.stderr).toBe('');
      expect(existsSync(join(home, 'proxy-daemon.json'))).toBe(false);
      expect(fileLog(home)).not.toContain('[daemon-manager] Spawning daemon');
    });

    /**
     * The daemon the hook started holds its port: it answers /health, rejects a request without the gateway key,
     * and gives one with the key a 401 that names the login command. The keyed request goes to an analytics path,
     * which never starts a browser sign-in (any other path would).
     */
    async function expectPortHeldAwaitingLogin(home: string): Promise<void> {
      const state = JSON.parse(readFileSync(join(home, 'proxy-daemon.json'), 'utf-8')) as {
        port: number; pid: number; health: string; gatewayKey: string;
      };
      expect(state.health).toBe('unhealthy');
      const health = await fetch(`http://127.0.0.1:${state.port}/health`, { signal: AbortSignal.timeout(5000) });
      expect(health.status).toBe(200);
      expect(await health.json()).toEqual({
        status: 'ok',
        port: state.port,
        pid: state.pid,
        analytics: { credentials: 'stale' },
      });
      const keyless = await fetch(`http://127.0.0.1:${state.port}/v1/messages`, {
        method: 'POST',
        body: '{}',
        signal: AbortSignal.timeout(5000),
      });
      expect(keyless.status).toBe(401);
      expect(await keyless.json()).toEqual({
        type: 'error',
        error: { type: 'authentication_error', message: 'Invalid API key' },
      });
      const response = await fetch(`http://127.0.0.1:${state.port}/v1/analytics/hooks`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${state.gatewayKey}` },
        body: '{}',
        signal: AbortSignal.timeout(5000),
      });
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({
        type: 'error',
        error: { type: 'authentication_error', message: expect.stringContaining('codemie profile login') },
      });
    }

    // The only cases that take a real `codemie hook` process through spawnDaemon: a write to stdout or stderr
    // there (the record write, the status line) would reach the agent's protocol channel.
    it('after a dead daemon that named no upstream the cold start starts the recorded profile on that port, writes nothing to stdout or stderr, holds the port and records the profile and port', async () => {
      const port = await freeLoopbackPort();
      const { home, res } = await runColdOtlpHook({ CODEMIE_DEBUG: '1' }, 'hook-stdout-test', 'hook-stdout-test', true, port);

      expect(res.stdout).toBe('');
      expect(res.stderr).toBe('');
      expect(fileLog(home)).toContain('[daemon-manager] Spawning daemon');
      expect(fileLog(home)).toContain('Starting proxy (profile: hook-stdout-test)...');
      expect(existsSync(join(home, 'sso-login.lock'))).toBe(false);
      await expectPortHeldAwaitingLogin(home);
      const record = JSON.parse(readFileSync(join(home, 'proxy-connection.json'), 'utf-8')) as Record<string, unknown>;
      expect(record).toMatchObject({ version: 1, profile: 'hook-stdout-test', port });
    });

    it('with a recorded connection the cold start restarts the recorded profile, warns that it has no SSO credentials, writes nothing to stdout or stderr and holds the port', async () => {
      const { home, res } = await runColdOtlpHook({ CODEMIE_DEBUG: '1' }, 'hook-stdout-test');

      expect(res.stdout).toBe('');
      expect(res.stderr).toBe('');
      expect(fileLog(home)).toMatch(/\[WARN\][^\n]*\[ensureOtlpProxy\] no SSO credentials \(profile: hook-stdout-test, global scope\)/);
      expect(fileLog(home)).toContain('[ensureOtlpProxy] cold start (profile: hook-stdout-test, global scope)');
      expect(fileLog(home)).toContain('Starting proxy (profile: hook-stdout-test)...');
      expect(fileLog(home)).not.toContain('no recorded proxy connection');
      expect(existsSync(join(home, 'sso-login.lock'))).toBe(false);
      await expectPortHeldAwaitingLogin(home);
    });

    // The bug of EPMCDME-16321: the restart followed the working directory's profile, not the one the user connected.
    it('restarts the daemon on the recorded profile even though the working directory profile is another one', async () => {
      const { home, res } = await runColdOtlpHook({}, 'hook-stdout-test', 'hook-stdout-other');

      expect(res.stdout).toBe('');
      expect(res.stderr).toBe('');
      const state = JSON.parse(readFileSync(join(home, 'proxy-daemon.json'), 'utf-8')) as { profile: string; targetUrl: string };
      expect(state.profile).toBe('hook-stdout-test');
      expect(state.targetUrl).toContain('codemie-hook-stdout-test');
      const record = JSON.parse(readFileSync(join(home, 'proxy-connection.json'), 'utf-8')) as { profile: string };
      expect(record.profile).toBe('hook-stdout-test');
    });

    // The working directory's profile is never a fallback: `proxy connect` names the profile a daemon starts on.
    it('without a recorded connection nothing starts, whatever the working directory profile is', async () => {
      const { home, res } = await runColdOtlpHook({ CODEMIE_DEBUG: '1' }, undefined, 'hook-stdout-other');

      expect(res.code).toBe(0);
      expect(res.stdout).toBe('');
      expect(res.stderr).toBe('');
      expect(existsSync(join(home, 'proxy-daemon.json'))).toBe(false);
      expect(existsSync(join(home, 'proxy-connection.json'))).toBe(false);
      expect(fileLog(home)).not.toContain('[daemon-manager] Spawning daemon');
      expect(fileLog(home)).toContain('no proxy connection recorded; proxy not started');
    });

    it('without CODEMIE_DEBUG the proxy status line still reaches the file log, and nothing reaches stdout or stderr', async () => {
      const { home, res } = await runColdOtlpHook({}, 'hook-stdout-test');

      expect(res.stdout).toBe('');
      expect(res.stderr).toBe('');
      expect(fileLog(home)).toMatch(/\[INFO\][^\n]* Starting proxy \(profile: hook-stdout-test\)\.\.\.\n/);
      expect(fileLog(home)).not.toContain('[DEBUG]');
    });
  });

  // Spawned, not a processEvent unit call: the failure line is printed by the command's action, so the whole
  // stderr of a missing CODEMIE_AGENT is observable only on the CLI process.
  it('a missing CODEMIE_AGENT exits 0 with empty stderr; the variable names go to the file log under CODEMIE_DEBUG', async () => {
    const home = freshHome();
    const res = await run(home, ['hook'], sessionStart(home), { CODEMIE_AGENT: '', CODEMIE_DEBUG: '1' });

    expect(res.code).toBe(0);
    expect(res.stdout).toBe('');
    expect(res.stderr).toBe('');
    expect(fileLog(home)).toContain('[hook:debug] CODEMIE_AGENT missing. Available CODEMIE_* vars: ');
  });

  it('with CODEMIE_DEBUG=1 the hook keeps stdout and stderr empty and writes its debug lines to the file log', async () => {
    const home = freshHome();
    const res = await run(home, ['hook'], sessionStart(home), { CODEMIE_DEBUG: '1' });
    expect(res.stdout).toBe('');
    expect(res.stderr).toBe('');
    expect(fileLog(home)).toContain('[hook] Received input');
  });

  it('with CODEMIE_DEBUG=1 invalid JSON exits 2 with only the hook\'s own message on stderr', async () => {
    const home = freshHome();
    const res = await run(home, ['hook'], '{not json', { CODEMIE_DEBUG: '1' });
    expect(res.code).toBe(2);
    expect(res.stdout).toBe('');
    const lines = res.stderr.trimEnd().split('\n');
    expect(lines).toHaveLength(1);
    expect(lines[0].startsWith('codemie hook: failed to parse hook input JSON')).toBe(true);
  });

  it('a failing migration inside a hook stays off stdout and stderr, is logged to the file, and the event is still processed', async () => {
    const warm = await warmHome();
    const control = await run(warm, ['hook'], sessionStart(warm));
    const home = freshHome();
    // An unparseable legacy config makes migration 001 fail.
    writeFileSync(join(home, 'config.json'), '{ not json', 'utf-8');

    // CODEMIE_DEBUG: the failure's logger.error then has a console copy that must stay off stderr too.
    const res = await run(home, ['hook'], sessionStart(home), { CODEMIE_DEBUG: '1' });

    expect(res.stdout).toBe('');
    expect(res.stderr).toBe('');
    expect(res.code).toBe(control.code);
    expect(fileLog(home)).toContain('Migration 001-config-rename failed');
    expect(fileLog(warm)).toContain(PROCESSED);
    expect(fileLog(home)).toContain(PROCESSED);
  });

  it('a hook with stdin closed at EOF exits as the control does (no prompt reads its stdin)', async () => {
    const control = await run(await warmHome(), ['hook'], '');
    const home = freshHome();

    const res = await run(home, ['hook'], '');

    expect(res.stdout).toBe('');
    expect(res.code).toBe(control.code);
  });

  describe('what\'s-new notice', () => {
    let pkg: string;

    // A copy of the package with its own CHANGELOG.md: the notice reads the
    // changelog next to dist/, and ESM resolves a symlinked dist to the repo.
    beforeAll(() => {
      pkg = mkdtempSync(join(tmpdir(), 'codemie-whatsnew-pkg-'));
      for (const entry of ['bin', 'dist', 'package.json']) {
        cpSync(join(REPO_ROOT, entry), join(pkg, entry), { recursive: true });
      }
      mkdirSync(join(pkg, 'src', 'utils'), { recursive: true });
      cpSync(join(REPO_ROOT, 'src', 'utils', 'tips.json'), join(pkg, 'src', 'utils', 'tips.json'));
      symlinkSync(join(REPO_ROOT, 'node_modules'), join(pkg, 'node_modules'), 'junction');
    }, 60_000);

    // Same budget as the copy above: removing a copied dist/ can pass 10 s on a slow Windows runner.
    afterAll(() => {
      rmSync(pkg, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }, 60_000);

    // Above the installed version, so it is outside the notice's last-seen..installed range.
    const OTHER_VERSION = '99.0.0';
    const WITH_ENTRY = [
      '# Changelog',
      '',
      `## [${OTHER_VERSION}] - 2026-01-02`,
      '',
      '### Added',
      '',
      '- Newer entry bullet',
      '',
      `## [${VERSION}] - 2026-01-01`,
      '',
      '### Fixed',
      '',
      '- Installed version bullet',
      '',
    ].join('\n');
    const WITHOUT_ENTRY = [
      '# Changelog',
      '',
      `## [${OTHER_VERSION}] - 2026-01-02`,
      '',
      '### Added',
      '',
      '- Newer entry bullet',
      '',
    ].join('\n');

    function writeChangelog(text: string): void {
      writeFileSync(join(pkg, 'CHANGELOG.md'), text, 'utf-8');
    }

    // The terminal gate reads only process.stdout.isTTY, so a preload stubs it on a piped child instead of a
    // real pty: the cli project runs in CI on Linux and Windows, where a native pty module may not load or
    // behaves differently under ConPTY. --require, not --import: the engines floor (Node 20.0) predates --import.
    async function runInTerminal(home: string, args: string[]): Promise<string> {
      const preload = join(home, 'stdout-is-tty.cjs');
      writeFileSync(preload, 'process.stdout.isTTY = true;\n', 'utf-8');
      const res = await run(home, args, '', {}, join(pkg, 'bin', 'codemie.js'), ['--require', preload]);
      return res.stdout;
    }

    const marker = (home: string): string => readFileSync(join(home, '.last-seen-version'), 'utf-8').trim();

    it('a piped command prints no notice and keeps the marker', async () => {
      writeChangelog(WITH_ENTRY);
      const home = await warmHome();
      writeFileSync(join(home, '.last-seen-version'), OLD_MARKER, 'utf-8');

      const res = await run(home, ['list'], '', {}, join(pkg, 'bin', 'codemie.js'));

      expect(res.stdout).not.toContain('Updated to');
      expect(marker(home)).toBe(OLD_MARKER);
    });

    it('in a terminal the notice shows the installed version\'s own entry and writes the marker', async () => {
      writeChangelog(WITH_ENTRY);
      const home = await warmHome();
      writeFileSync(join(home, '.last-seen-version'), OLD_MARKER, 'utf-8');

      const out = await runInTerminal(home, ['list']);

      expect(out).toContain(`Updated to ${VERSION}`);
      expect(out).toContain(`What's new in ${VERSION}`);
      expect(out).toContain('Installed version bullet');
      expect(out).not.toContain('Newer entry bullet');
      expect(marker(home)).toBe(VERSION);
    });

    it('in a terminal, no entry for the installed version prints no notes and still writes the marker', async () => {
      writeChangelog(WITHOUT_ENTRY);
      const home = await warmHome();
      writeFileSync(join(home, '.last-seen-version'), OLD_MARKER, 'utf-8');

      const out = await runInTerminal(home, ['list']);

      expect(out).toContain(`Updated to ${VERSION}`);
      expect(out).toContain('codemie whatsnew --all');
      expect(out).not.toContain("What's new in");
      expect(out).not.toContain('Newer entry bullet');
      expect(marker(home)).toBe(VERSION);
    });

    it('codemie whatsnew for a version without an entry says so and shows no other version', async () => {
      writeChangelog(WITHOUT_ENTRY);
      const home = await warmHome();

      const res = await run(home, ['whatsnew', VERSION], '', {}, join(pkg, 'bin', 'codemie.js'));

      expect(res.code).toBe(0);
      expect(res.stdout).toContain(`No release notes for ${VERSION}`);
      expect(res.stdout).not.toContain('Newer entry bullet');
    });
  });
});
