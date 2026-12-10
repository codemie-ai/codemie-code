/**
 * The local folder's cold start: a hook adopts a live local daemon, starts one when none runs — once for two hooks at
 * once — and starts nothing once the machine is no longer local; a local start writes no connection record.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
