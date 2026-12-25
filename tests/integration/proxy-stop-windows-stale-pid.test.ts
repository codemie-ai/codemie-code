/**
 * `codemie proxy stop` when `proxy-daemon.json` names a pid that now belongs to an unrelated live process, with the
 * daemon stop code taking its Windows path.
 *
 * WHY: on Windows the CLI used to take any live pid in the state file for the daemon and send it SIGTERM, which Node
 * turns into an immediate termination. A crashed or reboot-orphaned daemon whose pid Windows had handed to another
 * program (Notepad, an editor with unsaved work) took that program down with it. The CLI has to ask the daemon itself
 * (its `/health` on the state's port must name that port and pid) before it signals anything.
 *
 * What runs for real: the built CLI (`bin/codemie.js`) in a child process over an isolated CODEMIE_HOME / HOME, the
 * real `proxy stop` command, the real state file, a real live process and real signals. What stands in:
 *  - the unrelated process: a node sleeper this test starts, owns and kills in cleanup (no other pid is ever named);
 *  - the platform: a `--require` preload makes `process.platform` read `win32` ONLY for code that runs inside
 *    `daemon-manager` / `daemon-stop-identity` (the daemon stop code), so nothing else in the CLI changes behaviour.
 *    A precondition below proves the stop code really sees `win32`.
 * The state's `startedAt` is the sleeper's own start, so on macOS / Linux the sleeper would pass the start-time check
 * and be signalled: the identity proof is the only thing between the sleeper and SIGTERM.
 *
 * Never touches the shared proxy on port 4001 or its state: the state names a free loopback port nothing listens on.
 *
 * Requires dist/ built (`npm run build`); without it the suite skips.
 * Run: npx vitest run --project cli tests/integration/proxy-stop-windows-stale-pid.test.ts
 */
// @case windows_stale_daemon_pid_TC_001
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import net from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describeRun, realDir, runIsolatedCli, isolatedEnv } from '../helpers/isolated-cli.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const DAEMON_MANAGER_DIST = join(REPO_ROOT, 'dist', 'cli', 'commands', 'proxy', 'daemon-manager.js');
const SHARED_PROXY_PORT = 4001;

/** `process.platform` is `win32` only for a caller inside the daemon stop code; everything else sees the real one. */
const WINDOWS_STOP_PATH_PRELOAD = `
const real = process.platform;
Object.defineProperty(process, 'platform', {
  configurable: true,
  enumerable: true,
  get() {
    const stack = new Error().stack || '';
    return /daemon-manager|daemon-stop-identity/.test(stack) ? 'win32' : real;
  },
});
`;

const SLEEPER_SOURCE = 'setInterval(() => {}, 1000);';

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** A loopback port nothing listens on: bound once to get a number, then released. */
async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()));
  const { port } = server.address() as net.AddressInfo;
  await new Promise<void>((done) => server.close(() => done()));
  return port;
}

describe.skipIf(!existsSync(DAEMON_MANAGER_DIST))('proxy stop with a stale daemon pid on the Windows stop path', () => {
  let root: string;
  let sleeper: ChildProcess | undefined;

  beforeEach(() => {
    root = realDir(mkdtempSync(join(tmpdir(), 'proxy-stop-stale-pid-')));
  });

  afterEach(() => {
    // The sleeper is the only process this test starts; it is stopped by the handle it was started with.
    if (sleeper && sleeper.exitCode === null && sleeper.signalCode === null) sleeper.kill('SIGKILL');
    sleeper = undefined;
    rmSync(root, { recursive: true, force: true });
  });

  it('sends no signal to a live unrelated process named by the state file', async () => {
    const codemieHome = join(root, 'codemie-home');
    const userHome = join(root, 'home');
    mkdirSync(codemieHome, { recursive: true });
    mkdirSync(userHome, { recursive: true });
    const preload = join(root, 'windows-stop-path-preload.cjs');
    writeFileSync(preload, WINDOWS_STOP_PATH_PRELOAD);
    const nodeOptions = `--require ${JSON.stringify(preload)}`;

    sleeper = spawn(process.execPath, ['-e', SLEEPER_SOURCE], { stdio: 'ignore' });
    const sleeperPid = sleeper.pid as number;
    const deadPort = await freePort();
    expect(deadPort).not.toBe(SHARED_PROXY_PORT);
    await sleep(200);

    // The state a crashed daemon leaves behind, its pid now another program's: its port answers nothing.
    const stateFile = join(codemieHome, 'proxy-daemon.json');
    writeFileSync(
      stateFile,
      JSON.stringify({
        pid: sleeperPid,
        port: deadPort,
        url: `http://127.0.0.1:${deadPort}`,
        profile: 'stale-daemon-profile',
        gatewayKey: 'codemie-proxy',
        startedAt: new Date().toISOString(),
      })
    );

    // The stop code must see win32: with an old `startedAt` only the Windows path (pid alone) calls this pid alive.
    const probe = spawnSync(
      process.execPath,
      [
        '-e',
        `import(${JSON.stringify(pathToFileURL(DAEMON_MANAGER_DIST).href)})` +
          `.then((m) => m.isDaemonAlive({ pid: ${sleeperPid}, port: ${deadPort}, startedAt: '2000-01-01T00:00:00.000Z' }))` +
          `.then((v) => console.log('ALIVE=' + v));`,
      ],
      {
        encoding: 'utf-8',
        env: { ...isolatedEnv(), CODEMIE_HOME: codemieHome, HOME: userHome, NODE_OPTIONS: nodeOptions },
      }
    );
    expect(probe.stdout, probe.stderr).toContain('ALIVE=true'); // repro:precondition
    expect(alive(sleeperPid)).toBe(true);

    const run = runIsolatedCli({ codemieHome, userHome }, ['proxy', 'stop'], {
      cwd: root,
      env: { NODE_OPTIONS: nodeOptions },
      timeoutMs: 40_000,
    });
    expect(run.error, describeRun(run)).toBeUndefined();
    expect(run.signal, describeRun(run)).toBeNull();
    await sleep(500);

    // The unrelated process was never signalled.
    expect(alive(sleeperPid) && sleeper.signalCode === null && sleeper.exitCode === null, describeRun(run)).toBe(true); // repro:symptom

    // The stale state is cleared, not left to be trusted again.
    expect(existsSync(stateFile)).toBe(false);
  }, 60_000);
});
