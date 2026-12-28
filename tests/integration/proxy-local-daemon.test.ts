/**
 * The daemon of the local folder as a real process (`--mode local`, the built entry): its state, its intake into the
 * local spool behind the gateway key, the 404 of a model request, and the lead's `--include-external` read from the
 * sync settings at each batch.
 *
 * Requires dist/ built (`npm run build`); without it the suite skips.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { alive, cleanUpHomes, freeLoopbackPort, killDaemon, runHook, stateOf } from '../helpers/local-daemon.js';
import { localFolderHome, staleLocalState, type LocalClientName, type LocalFolderHome } from '../helpers/local-folder-home.js';
import { expectExit, realDir, runIsolatedCli } from '../helpers/isolated-cli.js';
import { playStep } from '../helpers/client-events.js';
import { schedulerStandIns } from '../helpers/scheduler-stand-ins.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const DAEMON_DIST = join(REPO_ROOT, 'dist', 'bin', 'proxy-daemon.js');
const CLI_VERSION = (JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf-8')) as { version: string }).version;
const KEY = 'codemie-proxy';
const A = '11111111-2222-4333-8444-555555555555';
const B = '11111111-2222-4333-8444-666666666666';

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
  let home: string;
  const homes = () => ({ codemieHome: home, userHome: home });

  /** This build's `codemie hook` for a fresh Claude Code SessionStart of `sessionId`, in the test's home. */
  const sessionStart = async (sessionId: string): Promise<number | null> =>
    (await runHook(homes(), 'claude-code-otlp', {
      hook_event_name: 'SessionStart', source: 'startup', session_id: sessionId, transcript_path: join(home, 'transcript.jsonl'), cwd: home,
    })).code;

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'proxy-local-daemon-hook-'));
    writeFileSync(join(home, 'transcript.jsonl'), '');
    writeFileSync(join(home, 'background-destination.json'), JSON.stringify({ version: 2, kind: 'local-folder', savedAt: 1 }));
    writeFileSync(
      join(home, 'analytics-sync.json'),
      JSON.stringify({ webhookUrl: 'https://hooks.example.invalid/x', format: 'json', at: '03:00', includeExternal: 'always' })
    );
    // The port the daemon is started on: a free one of the test's, never the default. A connection record with no
    // profile is ignored; the port of the last daemon state is used.
    writeFileSync(join(home, 'proxy-daemon.json'), JSON.stringify(staleLocalState(await freeLoopbackPort())));
  });

  // The daemon holds its home until it has exited: on Windows a folder a live process holds cannot be removed.
  afterAll(() => cleanUpHomes(home, [home]));

  it('the next hook starts a local daemon again and its batch is stored in the local spool', async () => {
    const port = stateOf(home)!.port;
    expect(await sessionStart(A)).toBe(0);
    const first = stateOf(home)!;
    expect(first.mode).toBe('local');
    expect(first.port).toBe(port);
    process.kill(first.pid, 'SIGKILL');
    await expect.poll(() => alive(first.pid), { timeout: 10_000 }).toBe(false);

    expect(await sessionStart(B)).toBe(0);

    const second = stateOf(home)!;
    expect(second.mode).toBe('local');
    expect(second.pid).not.toBe(first.pid);
    expect(alive(second.pid)).toBe(true);
    expect(readdirSync(join(home, 'analytics', 'spool'))).toContain(`${B}.hooks.ndjson`);
  }, 2 * 30_000 + 10_000);
});

// The scheduler stand-ins are POSIX shell scripts: on Windows `sync install` would reach the real `schtasks`.
describe.skipIf(process.platform === 'win32' || !existsSync(DAEMON_DIST))('the local proxy through the CLI (a machine of the local folder)', () => {
  let root: string;
  const homes: string[] = [];

  beforeAll(() => {
    root = realDir(mkdtempSync(join(tmpdir(), 'proxy-local-cli-')));
  });

  afterAll(() => cleanUpHomes(root, homes), 30_000);

  async function machine(name: string, clients: LocalClientName[] = []): Promise<LocalFolderHome> {
    const h = localFolderHome(root, name, { clients, port: await freeLoopbackPort() });
    homes.push(h.codemieHome);
    return h;
  }

  /** The record and the sync settings of a local machine, written as an install leaves them; no daemon runs. */
  function localRecord(h: LocalFolderHome): void {
    writeFileSync(join(h.codemieHome, 'background-destination.json'), JSON.stringify({ version: 2, kind: 'local-folder', savedAt: 1 }));
    writeFileSync(join(h.codemieHome, 'analytics-sync.json'), JSON.stringify({ webhookUrl: 'https://hooks.example.invalid/x', format: 'json', at: '03:00', includeExternal: 'always' }));
  }

  // `proxy doctor` reads the scheduler: the stand-ins answer, never the real one.
  const cli = (h: LocalFolderHome, args: string[]) =>
    runIsolatedCli(h, args, { cwd: h.cwd, env: h.env, pathPrefix: schedulerStandIns(join(h.root, 'scheduler')).dir, timeoutMs: 45_000 });

  // @case local-folder_TC_014
  it('the daemon killed, the next Copilot CLI hook starts a local one and its event is stored', async () => {
    const SESSION = '55555555-2222-4333-8444-000000000040';
    const h = await machine('l1-40', ['copilot-cli']);
    const scheduler = schedulerStandIns(join(h.root, 'scheduler'));
    expectExit(runIsolatedCli(h, ['analytics', 'sync', 'install', '--webhook', 'https://hooks.example.invalid/x', '--include-external', 'always'], {
      cwd: h.cwd, env: h.env, pathPrefix: scheduler.dir, timeoutMs: 45_000,
    }), 0);
    const first = stateOf(h.codemieHome)!;
    process.kill(first.pid, 'SIGKILL');
    await expect.poll(() => alive(first.pid), { timeout: 10_000 }).toBe(false);

    const hook = await playStep(h, 'copilot-cli', 'start', SESSION, h.cwd, h.env);

    expect(hook.code, hook.stderr).toBe(0);
    const second = stateOf(h.codemieHome)!;
    expect(second.mode).toBe('local');
    expect(second.pid).not.toBe(first.pid);
    expect(alive(second.pid)).toBe(true);
    expect(readdirSync(join(h.codemieHome, 'analytics', 'spool'))).toContain(`${SESSION}.hooks.ndjson`);
  }, 60_000);

  // @case local-folder_TC_015
  it('proxy start: the local proxy and its URL; a second start says it runs; --port is honoured', async () => {
    const h = await machine('l1-50');
    localRecord(h);

    const started = cli(h, ['proxy', 'start']);

    expectExit(started, 0);
    const state = stateOf(h.codemieHome)!;
    expect(state).toMatchObject({ mode: 'local', port: h.port });
    expect(started.stdout).toContain(`The local analytics proxy is running on ${state.url}.`);

    const again = cli(h, ['proxy', 'start']);

    expectExit(again, 0);
    expect(again.stdout).toContain(`The local analytics proxy is running on ${state.url}.`);
    expect(stateOf(h.codemieHome)!.pid).toBe(state.pid);

    expectExit(cli(h, ['proxy', 'stop']), 0);
    expect(alive(state.pid)).toBe(false);
    const port = await freeLoopbackPort();
    const onPort = cli(h, ['proxy', 'start', '--port', String(port)]);

    expectExit(onPort, 0);
    expect(stateOf(h.codemieHome)).toMatchObject({ mode: 'local', port });
    expect(onPort.stdout).toContain(`The local analytics proxy is running on http://127.0.0.1:${port}.`);
    await killDaemon(h.codemieHome);
  }, 60_000);

  // @case local-folder_TC_016
  it('proxy doctor with the local daemon down: its row points at `sync install`, never at `proxy connect`', async () => {
    const h = await machine('l3-02');
    localRecord(h);

    const doctor = cli(h, ['proxy', 'doctor']);

    expect(doctor.error).toBeUndefined();
    const text = `${doctor.stdout}${doctor.stderr}`;
    expect(text).toContain('Proxy is not running');
    expect(text).toContain('codemie analytics sync install');
    expect(text).not.toContain('proxy connect');
  }, 60_000);
});
