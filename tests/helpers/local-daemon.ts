/**
 * The daemon of the local folder in tests that run it as a real process: a free loopback port, its state file, the
 * hook that starts it, and the clean-up that kills it before its home is removed.
 */
import { spawn } from 'child_process';
import { existsSync, readFileSync, rmSync } from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { expect, vi } from 'vitest';
import { isolatedEnv } from './isolated-cli.js';

export const DAEMON_DIST = resolve('./dist/bin/proxy-daemon.js');
export const CLI_BIN = resolve('./bin/codemie.js');
const HOOK_TIMEOUT_MS = 25_000;
/** The start time of a seeded daemon state whose pid has exited: never killed, its pid may be another process's now. */
export const STALE_STARTED_AT = '2000-01-01T00:00:00.000Z';

/** A loopback port no process listens on now. */
export async function freeLoopbackPort(): Promise<number> {
  const server = http.createServer();
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((done) => server.close(() => done()));
  return port;
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export interface DaemonState {
  pid: number;
  port: number;
  url: string;
  mode?: string;
  profile?: string;
  [key: string]: unknown;
}

/** The daemon state of `codemieHome`, or `undefined` when there is none. */
export function stateOf(codemieHome: string): DaemonState | undefined {
  const file = join(codemieHome, 'proxy-daemon.json');
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf-8')) as DaemonState) : undefined;
}

/** Kills the daemon of `codemieHome`, if one is alive, and waits for it to exit. */
export async function killDaemon(codemieHome: string): Promise<void> {
  const state = stateOf(codemieHome);
  const pid = state?.pid;
  if (pid === undefined || state?.startedAt === STALE_STARTED_AT || !alive(pid)) return;
  process.kill(pid, 'SIGKILL');
  await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 10_000, interval: 50 });
}

/** Kills the daemon of each home, then removes `root`: a folder a live process holds cannot be removed on Windows. */
export async function cleanUpHomes(root: string, codemieHomes: string[]): Promise<void> {
  for (const home of codemieHomes) await killDaemon(home);
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

/**
 * The spool timers at a fraction of a minute, for the env of the command that starts the daemon: the sweep every
 * ~1.2 s, an ended session moved after ~1.2 s, an abandoned one after ~3 s.
 */
export function fastTimers(): Record<string, string> {
  return {
    OTLP_SWEEP_INTERVAL_MINUTES: '0.005',
    OTLP_ENDED_SESSION_GRACE_MINUTES: '0.02',
    OTLP_ABANDONED_SESSION_GRACE_MINUTES: '0.05',
  };
}

export interface HookRun {
  code: number | null;
  stdout: string;
  stderr: string;
}

/**
 * This build's `codemie hook --agent <agent> [args]` with `input` on stdin, in an isolated home. The working folder is the
 * system temp folder: the daemon the hook may start inherits it, and on Windows a folder a process works in cannot be
 * removed.
 */
export function runHook(
  homes: { codemieHome: string; userHome: string },
  agent: string,
  input: unknown,
  env: Record<string, string> = {},
  args: string[] = []
): Promise<HookRun> {
  const childEnv: NodeJS.ProcessEnv = { ...isolatedEnv() };
  for (const key of Object.keys(childEnv)) if (key.startsWith('VITEST')) delete childEnv[key];
  Object.assign(childEnv, {
    HOME: homes.userHome,
    USERPROFILE: homes.userHome,
    CODEMIE_HOME: homes.codemieHome,
    DO_NOT_TRACK: '1',
    NO_COLOR: '1',
    FORCE_COLOR: '0',
    ...env,
  });
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [CLI_BIN, 'hook', '--agent', agent, ...args], {
      cwd: tmpdir(),
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      fail(new Error(`codemie hook did not exit within ${HOOK_TIMEOUT_MS}ms`));
    }, HOOK_TIMEOUT_MS);
    child.on('error', fail);
    child.on('close', (code) => {
      clearTimeout(timer);
      done({ code, stdout, stderr });
    });
    child.stdin.end(typeof input === 'string' ? input : JSON.stringify(input));
  });
}
