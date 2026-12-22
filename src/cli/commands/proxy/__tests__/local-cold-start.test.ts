/**
 * The local folder's cold start: a hook adopts a live local daemon, starts one when none runs — once for two hooks at
 * once — and starts nothing once the machine is no longer local; a local start writes no connection record. A start
 * that does not come up leaves the failed-start record, which pauses the hooks' starts for 30 s.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// A start that never comes up polls out the daemon's 5 s readiness deadline: those runs go on a fake clock
import { onFakeClock } from '../../../../../tests/helpers/fake-clock.js';

// The process spawn is the boundary: a stand-in writes the state a local daemon writes once it is up.
vi.mock('@/utils/processes.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/processes.js')>()),
  spawnDetached: vi.fn(),
}));
vi.mock('../connectors/desktop.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../connectors/desktop.js')>()),
  readDesktopGateway: vi.fn(async () => null),
}));

const version = (JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf-8')) as { version: string }).version;
let home: string;
/** Every argument list the stand-in spawn was given, without the daemon's entry. */
let spawned: string[][];
const sleepers: ChildProcess[] = [];

/** A live process standing for a daemon, so liveness checks and stops act on a real pid. */
function sleeper(): ChildProcess {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  sleepers.push(child);
  return child;
}

const stateFile = () => join(home, 'proxy-daemon.json');
const localState = (pid: number, extra: Record<string, unknown> = {}) => ({
  pid, port: 4999, url: 'http://127.0.0.1:4999', profile: '', gatewayKey: 'codemie-proxy', mode: 'local', version, startedAt: 'x', ...extra,
});

/** The start log opens, but its close closes the real handle and then fails with EIO. */
function startLogCloseFails(): void {
  vi.doMock('node:fs/promises', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:fs/promises')>();
    return {
      ...actual,
      open: async (...args: Parameters<typeof actual.open>) => {
        const handle = await actual.open(...args);
        if (!String(args[0]).endsWith('proxy-daemon-start.log')) return handle;
        const close = handle.close.bind(handle);
        return Object.assign(handle, {
          close: async () => {
            await close();
            throw Object.assign(new Error('EIO: i/o error, close'), { code: 'EIO' });
          },
        });
      },
    };
  });
}

/** The start log opens, but its `chmod` fails with EPERM; every handle opened for the start log is kept in `opened`. */
function startLogChmodFails(): { opened: Array<{ fd: number }> } {
  const seen: { opened: Array<{ fd: number }> } = { opened: [] };
  vi.doMock('node:fs/promises', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:fs/promises')>();
    return {
      ...actual,
      open: async (...args: Parameters<typeof actual.open>) => {
        const handle = await actual.open(...args);
        if (String(args[0]).endsWith('proxy-daemon-start.log')) seen.opened.push(handle);
        return handle;
      },
      chmod: async (...args: Parameters<typeof actual.chmod>) => {
        if (String(args[0]).endsWith('proxy-daemon-start.log')) {
          throw Object.assign(new Error('EPERM: operation not permitted, chmod'), { code: 'EPERM' });
        }
        return actual.chmod(...args);
      },
    };
  });
  return seen;
}

beforeEach(async () => {
  vi.resetModules();
  home = mkdtempSync(join(tmpdir(), 'local-cold-start-'));
  vi.stubEnv('CODEMIE_HOME', home);
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  spawned = [];
  const { spawnDetached } = await import('@/utils/processes.js');
  vi.mocked(spawnDetached).mockImplementation(((_command: string, args: string[]) => {
    spawned.push(args.slice(1));
    const child = sleeper();
    const arg = (name: string): string => args[args.indexOf(name) + 1];
    writeFileSync(arg('--state-file'), JSON.stringify(localState(child.pid!, { gatewayKey: arg('--gateway-key') })), 'utf-8');
    return child.pid!;
  }) as unknown as typeof spawnDetached);
});

afterEach(async () => {
  for (const child of sleepers.splice(0)) child.kill('SIGKILL');
  await (await import('@/utils/logger.js')).logger.close();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe('ensureLocalOtlpProxy', () => {
  it('no live daemon: two hooks at once start one local daemon, and no connection record is written', async () => {
    const { ensureLocalOtlpProxy } = await import('../local-daemon.js');

    await Promise.all([ensureLocalOtlpProxy(async () => true), ensureLocalOtlpProxy(async () => true)]);

    expect(spawned).toEqual([['--mode', 'local', '--gateway-key', 'codemie-proxy', '--state-file', stateFile(), '--port', '4001']]);
    expect(existsSync(join(home, 'proxy-connection.json'))).toBe(false);
  });

  it('a live local daemon of this CLI is adopted', async () => {
    writeFileSync(stateFile(), JSON.stringify(localState(sleeper().pid!)));
    const { ensureLocalOtlpProxy } = await import('../local-daemon.js');

    await ensureLocalOtlpProxy(async () => true);

    expect(spawned).toEqual([]);
  });

  it('a live local daemon of an older CLI is replaced, keeping its gateway key and port', async () => {
    writeFileSync(stateFile(), JSON.stringify(localState(sleeper().pid!, { version: '0.0.1', gatewayKey: 'own-key' })));
    const { ensureLocalOtlpProxy } = await import('../local-daemon.js');

    await ensureLocalOtlpProxy(async () => true);

    expect(spawned).toEqual([['--mode', 'local', '--gateway-key', 'own-key', '--state-file', stateFile(), '--port', '4999']]);
  });

  it('the machine is no longer local under the lock: nothing starts', async () => {
    const { ensureLocalOtlpProxy } = await import('../local-daemon.js');

    await ensureLocalOtlpProxy(async () => false);

    expect(spawned).toEqual([]);
    expect(existsSync(stateFile())).toBe(false);
  });

  it('the launcher of the local collection asks the record anew: with it gone, nothing starts', async () => {
    const { localCollection } = await import('../../shared/analytics-collection/local.js');

    await localCollection().launcher('claude-code-otlp');

    expect(spawned).toEqual([]);
  });

  it('a start log that does not close on a good start → the state is returned, no record, the endpoint refreshed', async () => {
    const settings = join(home, '.claude', 'settings.json');
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(settings, JSON.stringify({
      env: {
        OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4001/v1/analytics/otlp',
        OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Bearer codemie-proxy',
      },
    }));
    startLogCloseFails();
    try {
      const { startLocalDaemon } = await import('../local-daemon.js');

      const state = await startLocalDaemon();

      expect(state).toMatchObject({ url: 'http://127.0.0.1:4999', mode: 'local' });
      expect(existsSync(join(home, 'proxy-daemon-start-failure.json'))).toBe(false);
      expect(JSON.parse(readFileSync(settings, 'utf-8')).env).toEqual({
        OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4999/v1/analytics/otlp',
        OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Bearer codemie-proxy',
      });
    } finally {
      vi.doUnmock('node:fs/promises');
    }
  });

  it('edge: the daemon killed between two hooks → the next hook starts it again', async () => {
    writeFileSync(join(home, 'background-destination.json'), JSON.stringify({ version: 2, kind: 'local-folder', savedAt: 1 }));
    const { localCollection } = await import('../../shared/analytics-collection/local.js');
    const collection = localCollection();
    await collection.launcher('claude-code-otlp');
    const first = JSON.parse(readFileSync(stateFile(), 'utf-8')) as { pid: number };
    const killed = sleepers.find((child) => child.pid === first.pid)!;
    await new Promise((resolve) => {
      killed.once('exit', resolve);
      killed.kill('SIGKILL');
    });

    await collection.launcher('claude-code-otlp');

    const second = JSON.parse(readFileSync(stateFile(), 'utf-8')) as { pid: number; mode: string };
    expect(second.pid).not.toBe(first.pid);
    expect(second.mode).toBe('local');
    expect(await collection.intake!()).toEqual({ url: 'http://127.0.0.1:4999', key: 'codemie-proxy' });
  });
});

describe('a failed local start', () => {
  const recordFile = () => join(home, 'proxy-daemon-start-failure.json');
  const record = () => JSON.parse(readFileSync(recordFile(), 'utf-8')) as { at: string; reason: string; log: string };
  const writeRecord = (agoMs: number) =>
    writeFileSync(recordFile(), JSON.stringify({ at: new Date(Date.now() - agoMs).toISOString(), reason: 'r', log: 'l' }));

  /** A child that writes `stderr` to the file its spawn was given and never comes up. */
  async function childFailsWith(stderr: string): Promise<void> {
    const { spawnDetached } = await import('@/utils/processes.js');
    vi.mocked(spawnDetached).mockImplementation(((_command: string, args: string[], options?: { stdio?: unknown }) => {
      spawned.push(args.slice(1));
      writeSync((options?.stdio as [string, string, number])[2], stderr);
      return -1;
    }) as unknown as typeof spawnDetached);
  }

  it('a daemon that exits on its arguments → the record names its last [proxy-daemon] line and the start log', async () => {
    await childFailsWith('[proxy-daemon] starting\n[proxy-daemon] Invalid --port value: abc\n');
    const { ensureLocalOtlpProxy } = await import('../local-daemon.js');

    await expect(onFakeClock(() => ensureLocalOtlpProxy(async () => true))).rejects.toThrow('Daemon failed to start within 5 seconds');

    expect(record()).toEqual({
      at: expect.any(String),
      reason: '[proxy-daemon] Invalid --port value: abc',
      log: join(home, 'logs', 'proxy-daemon-start.log'),
    });
    expect(readFileSync(join(home, 'logs', 'proxy-daemon-start.log'), 'utf-8')).toContain('Invalid --port value: abc');
  });

  it('a start log that cannot be opened → the record names the start\'s own error and no log', async () => {
    // A file where the logs folder belongs: the start log cannot be opened on any platform.
    writeFileSync(join(home, 'logs'), '');
    const { spawnDetached } = await import('@/utils/processes.js');
    vi.mocked(spawnDetached).mockImplementation(((_command: string, args: string[]) => {
      spawned.push(args.slice(1));
      return -1;
    }) as unknown as typeof spawnDetached);
    const { ensureLocalOtlpProxy } = await import('../local-daemon.js');

    await expect(onFakeClock(() => ensureLocalOtlpProxy(async () => true))).rejects.toThrow('Daemon failed to start within 5 seconds');

    expect(record()).toEqual({
      at: expect.any(String),
      reason: 'Tool proxy-daemon failed: Daemon failed to start within 5 seconds. Check logs: ~/.codemie/logs/',
    });
  });

  it('a start log whose chmod fails → its handle is closed, the daemon starts without it and the record names no log', async () => {
    const seen = startLogChmodFails();
    try {
      const { spawnDetached } = await import('@/utils/processes.js');
      const stdio: unknown[] = [];
      vi.mocked(spawnDetached).mockImplementation(((_command: string, args: string[], options?: { stdio?: unknown }) => {
        spawned.push(args.slice(1));
        stdio.push(options?.stdio);
        return -1;
      }) as unknown as typeof spawnDetached);
      const { ensureLocalOtlpProxy } = await import('../local-daemon.js');

      await expect(onFakeClock(() => ensureLocalOtlpProxy(async () => true))).rejects.toThrow('Daemon failed to start within 5 seconds');

      expect(seen.opened).toHaveLength(1);
      // A closed FileHandle answers fd -1.
      expect(seen.opened[0].fd).toBe(-1);
      expect(spawned).toHaveLength(1);
      expect(stdio).toEqual([undefined]);
      expect(record()).toEqual({
        at: expect.any(String),
        reason: 'Tool proxy-daemon failed: Daemon failed to start within 5 seconds. Check logs: ~/.codemie/logs/',
      });
    } finally {
      vi.doUnmock('node:fs/promises');
    }
  });

  it('a start log that does not close → the record is written and the start\'s own error is rethrown', async () => {
    startLogCloseFails();
    try {
      await childFailsWith('[proxy-daemon] Invalid --port value: abc\n');
      const { ensureLocalOtlpProxy } = await import('../local-daemon.js');

      await expect(onFakeClock(() => ensureLocalOtlpProxy(async () => true))).rejects.toThrow('Daemon failed to start within 5 seconds');

      expect(record()).toEqual({
        at: expect.any(String),
        reason: '[proxy-daemon] Invalid --port value: abc',
        log: join(home, 'logs', 'proxy-daemon-start.log'),
      });
    } finally {
      vi.doUnmock('node:fs/promises');
    }
  });

  it('a daemon that crashes with a Node stack → the record names its Error line', async () => {
    await childFailsWith('file:///dist/bin/proxy-daemon.js:12\n  foo();\n  ^\n\nTypeError: foo is not a function\n    at file:///dist/bin/proxy-daemon.js:12:3\n');
    const { ensureLocalOtlpProxy } = await import('../local-daemon.js');

    await expect(onFakeClock(() => ensureLocalOtlpProxy(async () => true))).rejects.toThrow('Daemon failed to start within 5 seconds');

    expect(record().reason).toBe('TypeError: foo is not a function');
  });

  it('a record older than 30 s → the hook starts the daemon and the record is removed', async () => {
    writeRecord(31_000);
    const { ensureLocalOtlpProxy } = await import('../local-daemon.js');

    await ensureLocalOtlpProxy(async () => true);

    expect(spawned).toHaveLength(1);
    expect(existsSync(recordFile())).toBe(false);
  });

  it('a record younger than 30 s → the hook starts nothing', async () => {
    writeRecord(1_000);
    const { ensureLocalOtlpProxy } = await import('../local-daemon.js');

    await ensureLocalOtlpProxy(async () => true);

    expect(spawned).toEqual([]);
    expect(existsSync(recordFile())).toBe(true);
  });

  it('a record dated an hour ahead → the hook starts the daemon', async () => {
    writeRecord(-3_600_000);
    const { ensureLocalOtlpProxy } = await import('../local-daemon.js');

    await ensureLocalOtlpProxy(async () => true);

    expect(spawned).toHaveLength(1);
  });

  it('two hooks at once with a start that fails → one spawn; the hook queued on the lock sees the record', async () => {
    await childFailsWith('[proxy-daemon] Invalid --port value: abc\n');
    const { ensureLocalOtlpProxy } = await import('../local-daemon.js');

    const results = await Promise.allSettled([ensureLocalOtlpProxy(async () => true), ensureLocalOtlpProxy(async () => true)]);

    expect(spawned).toHaveLength(1);
    expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
  });

  it('a live local daemon adopted → the record is removed', async () => {
    writeRecord(1_000);
    writeFileSync(stateFile(), JSON.stringify(localState(sleeper().pid!)));
    const { ensureLocalOtlpProxy } = await import('../local-daemon.js');

    await ensureLocalOtlpProxy(async () => true);

    expect(spawned).toEqual([]);
    expect(existsSync(recordFile())).toBe(false);
  });

  it('`proxy start` with a record younger than 30 s → a start, the record removed', async () => {
    writeRecord(1_000);
    const { startLocalDaemon } = await import('../local-daemon.js');

    await startLocalDaemon();

    expect(spawned).toHaveLength(1);
    expect(existsSync(recordFile())).toBe(false);
  });
});

describe('the stop before a local start, on Windows, with a not-proven stop of a live local daemon of an older CLI recorded a moment ago', () => {
  const hostPlatform = process.platform;
  /** The stand-in's `/health`, answering its pid on its port, so a stop that asks proves it; the requests it got. */
  let health: Server;
  let healthHits: number;
  let port: number;
  let stale: ChildProcess;
  let replay: string;

  beforeEach(async () => {
    stale = sleeper();
    healthHits = 0;
    health = createServer((_req, res) => {
      healthHits++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', port, pid: stale.pid }));
    });
    await new Promise<void>((resolve) => health.listen(0, '127.0.0.1', resolve));
    port = (health.address() as AddressInfo).port;
    writeFileSync(stateFile(), JSON.stringify(localState(stale.pid!, { version: '0.0.1', port, url: `http://127.0.0.1:${port}` })));
    const at = new Date().toISOString();
    writeFileSync(join(home, 'proxy-daemon-unproven.json'), JSON.stringify({
      pid: stale.pid, port, startedAt: 'x', at, cause: `no answer on port ${port} within 5 s`,
    }));
    replay = `the process at pid ${stale.pid} could not be confirmed as the proxy daemon (no answer on port ${port} within 5 s, at ${at})`;
    Object.defineProperty(process, 'platform', { value: 'win32' });
  });

  afterEach(async () => {
    Object.defineProperty(process, 'platform', { value: hostPlatform });
    health.closeAllConnections();
    await new Promise<void>((resolve) => health.close(() => resolve()));
  });

  it('the hook throws from the record: no /health asked, nothing started, the state kept', async () => {
    const { ensureLocalOtlpProxy } = await import('../local-daemon.js');

    await expect(ensureLocalOtlpProxy(async () => true)).rejects.toThrow(replay);

    expect(healthHits).toBe(0);
    expect(spawned).toEqual([]);
    expect(JSON.parse(readFileSync(stateFile(), 'utf-8'))).toMatchObject({ pid: stale.pid });
  });

  it('`proxy start` asks /health, proves the daemon and replaces it', async () => {
    const { startLocalDaemon } = await import('../local-daemon.js');

    await startLocalDaemon();

    expect(healthHits).toBeGreaterThan(0);
    expect(spawned).toHaveLength(1);
  });
});
