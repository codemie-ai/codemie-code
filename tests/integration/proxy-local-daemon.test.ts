/**
 * The daemon of the local folder as a real process (`--mode local`, the built entry): its state, its intake into the
 * local spool behind the gateway key, the 404 of a model request, and the lead's `--include-external` read from the
 * sync settings at each batch.
 *
 * Requires dist/ built (`npm run build`); without it the suite skips.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const DAEMON_DIST = join(REPO_ROOT, 'dist', 'bin', 'proxy-daemon.js');
const BIN = join(REPO_ROOT, 'bin', 'codemie.js');
const CLI_VERSION = (JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf-8')) as { version: string }).version;
const KEY = 'codemie-proxy';
const A = '11111111-2222-4333-8444-555555555555';
const B = '11111111-2222-4333-8444-666666666666';

/** A loopback port no process listens on now. */
async function freeLoopbackPort(): Promise<number> {
  const server = http.createServer();
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((done) => server.close(() => done()));
  return port;
}

describe.skipIf(!existsSync(DAEMON_DIST))('the local daemon (real spawn)', () => {
  let home: string;
  const saved: Record<string, string | undefined> = {};
  let url = '';
  let state: Record<string, unknown>;
  let stopDaemon: () => Promise<boolean>;

  const spool = () => join(home, 'analytics', 'spool');
  const spooled = (): string[] => (existsSync(spool()) ? readdirSync(spool()).sort() : []);
  const settings = (includeExternal: string, bytes?: string) =>
    writeFileSync(
      join(home, 'analytics-sync.json'),
      bytes ?? JSON.stringify({ webhookUrl: 'https://hooks.example.invalid/x', format: 'json', at: '03:00', includeExternal })
    );
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${url}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}`, ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  const hooks = (sessionId: string, type = 'agent.prompt.submit') =>
    post('/v1/analytics/hooks', { agentName: 'claude-code-otlp', hookEvents: [{ type, session_id: sessionId }] });
  const logsOf = (...sessions: string[]) => ({
    resourceLogs: [{
      resource: { attributes: [] },
      scopeLogs: [{ logRecords: sessions.map((id) => ({ attributes: [{ key: 'session.id', value: { stringValue: id } }] })) }],
    }],
  });

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'proxy-local-daemon-'));
    for (const name of ['CODEMIE_HOME', 'HOME', 'USERPROFILE']) saved[name] = process.env[name];
    // The spawned daemon inherits this environment: its home is the test's.
    process.env.CODEMIE_HOME = home;
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    settings('always');
    const manager = await import('../../src/cli/commands/proxy/daemon-manager.js');
    const { spawnLocalDaemon } = await import('../../src/cli/commands/proxy/local-daemon.js');
    stopDaemon = () => manager.stopDaemon();
    await spawnLocalDaemon(await freeLoopbackPort());
    state = JSON.parse(readFileSync(join(home, 'proxy-daemon.json'), 'utf-8')) as Record<string, unknown>;
    url = String(state.url);
  }, 30_000);

  afterAll(async () => {
    await stopDaemon?.();
    await (await import('../../src/utils/logger.js')).logger.close();
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(home, { recursive: true, force: true });
  }, 30_000);

  it('writes the state of a daemon with no upstream, and no connection record', () => {
    expect(state).toMatchObject({ profile: '', gatewayKey: KEY, mode: 'local', version: CLI_VERSION, health: 'ok' });
    expect(Object.keys(state).sort()).toEqual(['gatewayKey', 'health', 'lastHealthyAt', 'mode', 'pid', 'port', 'profile', 'startedAt', 'url', 'version']);
    expect(existsSync(join(home, 'proxy-connection.json'))).toBe(false);
  });

  it('a hooks batch and an OTLP export with the gateway key land in the local spool', async () => {
    expect((await hooks(A)).status).toBe(202);
    expect((await post('/v1/analytics/otlp/v1/logs', logsOf(A))).status).toBe(200);

    expect(spooled()).toEqual(expect.arrayContaining([`${A}.hooks.ndjson`, `${A}.otel_logs.ndjson`]));
    expect(existsSync(join(home, 'proxy', 'otlp-spool'))).toBe(false);
  });

  it('without the gateway key → 401; a model request → 404 "This proxy has no upstream"', async () => {
    const batch = { agentName: 'claude-code-otlp', hookEvents: [{ type: 'agent.prompt.submit', session_id: A }] };
    expect((await post('/v1/analytics/hooks', batch, { authorization: 'Bearer wrong' })).status).toBe(401);
    const model = await post('/v1/messages', { model: 'x', messages: [] });
    expect(model.status).toBe(404);
    expect((await model.json()) as unknown).toEqual({ type: 'error', error: { type: 'not_found_error', message: 'This proxy has no upstream' } });
  });

  it('edge: an export naming two sessions → each session\'s records in its own file', async () => {
    expect((await post('/v1/analytics/otlp/v1/logs', logsOf(B, A))).status).toBe(200);
    const records = (id: string) =>
      readFileSync(join(spool(), `${id}.otel_logs.ndjson.held`), 'utf-8').trimEnd().split('\n').at(-1)!;
    expect(records(B)).toContain(B);
    expect(records(B)).not.toContain(A);
  });

  it('edge: a binary export is stored as .bin', async () => {
    const C = '11111111-2222-4333-8444-777777777777';
    const res = await post('/v1/analytics/otlp/v1/traces', Buffer.from(`\u0001\u0002${C}\u0003`).toString('latin1'), {
      'content-type': 'application/x-protobuf',
    });
    expect(res.status).toBe(200);
    expect(spooled()).toContain(`${C}.otel_traces.bin.held`);
  });

  it.each([
    ['never', () => settings('never')],
    ['settings that do not parse', () => settings('always', '{not json')],
    ...(process.platform === 'win32' ? [] : [['windows off Windows', () => settings('windows')] as const]),
  ] as const)('the lead\'s %s: a hooks batch 202 and an OTLP export 200, nothing stored', async (_case, arrange) => {
    const D = '11111111-2222-4333-8444-888888888888';
    arrange();
    try {
      expect((await hooks(D)).status).toBe(202);
      expect((await post('/v1/analytics/otlp/v1/logs', logsOf(D))).status).toBe(200);
      expect(spooled().filter((name) => name.startsWith(D))).toEqual([]);
    } finally {
      settings('always');
    }
  });
});

describe.skipIf(!existsSync(DAEMON_DIST))('the daemon entry\'s --mode', () => {
  it('another value than local → one line on stderr, exit 1', () => {
    // lint-staged sets NO_COLOR; with vitest's FORCE_COLOR Node would warn on the child's stderr
    const env = { ...process.env };
    delete env.NO_COLOR;
    const run = spawnSync(process.execPath, [DAEMON_DIST, '--mode', 'remote', '--state-file', join(tmpdir(), 'unused-state.json')], {
      encoding: 'utf-8',
      env,
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toBe('[proxy-daemon] Invalid --mode value: remote\n');
  });
});

describe.skipIf(!existsSync(DAEMON_DIST))('a hook of the local folder after its daemon was killed (the CLI as a process)', () => {
  const HOOK_TIMEOUT_MS = 30_000;
  let home: string;

  const stateOf = (): { pid: number; mode?: string } =>
    JSON.parse(readFileSync(join(home, 'proxy-daemon.json'), 'utf-8')) as { pid: number; mode?: string };
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  /** This build's `codemie hook` for a fresh Claude Code SessionStart of `sessionId`, in the test's home. */
  function runHook(sessionId: string): Promise<number | null> {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key.startsWith('CODEMIE_') || key.startsWith('VITEST')) delete env[key];
    }
    Object.assign(env, { HOME: home, USERPROFILE: home, CODEMIE_HOME: home, DO_NOT_TRACK: '1' });
    const input = JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', session_id: sessionId, transcript_path: join(home, 'transcript.jsonl'), cwd: home });
    return new Promise((done, fail) => {
      // Not `home` as the working folder: the daemon the hook starts inherits it, and on Windows a folder a process
      // works in cannot be removed, also for a moment after that process was killed.
      const child = spawn(process.execPath, [BIN, 'hook', '--agent', 'claude-code-otlp'], { cwd: tmpdir(), env, stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        fail(new Error(`codemie hook did not exit within ${HOOK_TIMEOUT_MS}ms`));
      }, HOOK_TIMEOUT_MS);
      child.on('error', fail);
      child.on('close', (code) => {
        clearTimeout(timer);
        done(code);
      });
      child.stdin.end(input);
    });
  }

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'proxy-local-daemon-hook-'));
    writeFileSync(join(home, 'transcript.jsonl'), '');
    writeFileSync(join(home, 'background-destination.json'), JSON.stringify({ version: 2, kind: 'local-folder', savedAt: 1 }));
    writeFileSync(
      join(home, 'analytics-sync.json'),
      JSON.stringify({ webhookUrl: 'https://hooks.example.invalid/x', format: 'json', at: '03:00', includeExternal: 'always' })
    );
    // The port the daemon is started on: a free one of the test's, never the default.
    writeFileSync(join(home, 'proxy-connection.json'), JSON.stringify({ version: 1, port: await freeLoopbackPort(), updatedAt: '' }));
  });

  afterAll(async () => {
    // The daemon holds its home until it has exited: on Windows a folder a live process holds cannot be removed.
    const pid = existsSync(join(home, 'proxy-daemon.json')) ? stateOf().pid : undefined;
    if (pid !== undefined && alive(pid)) {
      process.kill(pid, 'SIGKILL');
      await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 10_000, interval: 50 });
    }
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('the next hook starts a local daemon again and its batch is stored in the local spool', async () => {
    expect(await runHook(A)).toBe(0);
    const first = stateOf();
    expect(first.mode).toBe('local');
    process.kill(first.pid, 'SIGKILL');
    await expect.poll(() => alive(first.pid), { timeout: 10_000 }).toBe(false);

    expect(await runHook(B)).toBe(0);

    const second = stateOf();
    expect(second.mode).toBe('local');
    expect(second.pid).not.toBe(first.pid);
    expect(alive(second.pid)).toBe(true);
    expect(readdirSync(join(home, 'analytics', 'spool'))).toContain(`${B}.hooks.ndjson`);
  }, 2 * 30_000 + 10_000);
});
