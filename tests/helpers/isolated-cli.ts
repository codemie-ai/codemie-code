/**
 * Isolated CLI Runner - runs the real CLI in a child process against a private CODEMIE_HOME and
 * user home, so tests cross a process boundary and read state back from disk.
 *
 * Unlike CLIRunner (execSync on a command string) it controls cwd, stdin and environment, and
 * reports spawn errors and signals, which keeps a timeout from looking like an empty run.
 */

import { spawn, spawnSync } from 'child_process';
import { mkdirSync, readdirSync, realpathSync, statSync } from 'fs';
import { delimiter, join, relative, resolve } from 'path';
import { expect } from 'vitest';

export interface IsolatedRunResult {
  stdout: string;
  stderr: string;
  status: number | null;
  signal: NodeJS.Signals | null;
  error?: string;
}

export interface IsolatedRunOptions {
  cwd?: string;
  input?: string;
  env?: Record<string, string>;
  /** Directory put in front of PATH, e.g. to stand in for a CLI the machine may not have. */
  pathPrefix?: string;
}

export interface IsolatedHomes {
  codemieHome: string;
  userHome: string;
}

const DEFAULT_SPAWN_TIMEOUT_MS = 25_000;

/** Creates `path` and returns its real path (macOS /var symlinks, Windows 8.3 names). */
export function realDir(path: string): string {
  mkdirSync(path, { recursive: true });
  return realpathSync.native(path);
}

/** Drops developer/CI settings that would change the profile, proxy or analytics path of the child. */
export function isolatedEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!/^(CODEMIE_|CLAUDE_|ANTHROPIC_|OTEL_)/i.test(key)) env[key] = value;
  }
  return env;
}

/** The environment the isolated CLI runs with: the scrubbed parent's, the private homes, then `options.env`. */
export function isolatedCliEnv(homes: IsolatedHomes, options: IsolatedRunOptions): NodeJS.ProcessEnv {
  const baseEnv = isolatedEnv();
  if (options.pathPrefix) {
    // Windows spells the variable `Path`; setting a second `PATH` would be ambiguous.
    const pathKey = Object.keys(baseEnv).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';
    baseEnv[pathKey] = `${options.pathPrefix}${delimiter}${baseEnv[pathKey] ?? ''}`;
  }
  return {
    ...baseEnv,
    NO_COLOR: '1',
    FORCE_COLOR: '0',
    CODEMIE_HOME: homes.codemieHome,
    HOME: homes.userHome,
    USERPROFILE: homes.userHome,
    ...options.env,
  };
}

const CLI_BIN = (): string => resolve('./bin/codemie.js');

export function runIsolatedCli(
  homes: IsolatedHomes,
  args: string[],
  options: IsolatedRunOptions & { cwd: string; timeoutMs?: number }
): IsolatedRunResult {
  const result = spawnSync(process.execPath, [CLI_BIN(), ...args], {
    cwd: options.cwd,
    input: options.input ?? '',
    encoding: 'utf-8',
    timeout: options.timeoutMs ?? DEFAULT_SPAWN_TIMEOUT_MS,
    env: isolatedCliEnv(homes, options),
  });
  return {
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    status: result.status,
    signal: result.signal,
    error: result.error?.message,
  };
}

/**
 * `runIsolatedCli` without blocking the test's event loop, for a CLI that talks to a server the test itself runs (a
 * mock backend in this process cannot answer while `spawnSync` waits). A timeout kills the child and is reported in
 * `error`, as `spawnSync` reports it.
 */
export function runIsolatedCliAsync(
  homes: IsolatedHomes,
  args: string[],
  options: IsolatedRunOptions & { cwd: string; timeoutMs?: number }
): Promise<IsolatedRunResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_SPAWN_TIMEOUT_MS;
  return new Promise((done) => {
    const child = spawn(process.execPath, [CLI_BIN(), ...args], {
      cwd: options.cwd,
      env: isolatedCliEnv(homes, options),
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let error: string | undefined;
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    const timer = setTimeout(() => {
      error = `timed out after ${timeoutMs}ms`;
      child.kill('SIGKILL');
    }, timeoutMs);
    const finish = (status: number | null, signal: NodeJS.Signals | null): void => {
      clearTimeout(timer);
      done({ stdout, stderr, status, signal, ...(error ? { error } : {}) });
    };
    // A child that cannot be spawned may emit no `close`.
    child.on('error', (err) => {
      error = err.message;
      if (child.pid === undefined) finish(null, null);
    });
    child.on('close', finish);
    child.stdin.end(options.input ?? '');
  });
}

/** Assertion message that surfaces a timeout or spawn error instead of an empty run. */
export function describeRun(result: IsolatedRunResult): string {
  return JSON.stringify({ ...result, stdout: result.stdout.slice(0, 500), stderr: result.stderr.slice(0, 500) });
}

export function expectExit(result: IsolatedRunResult, code: number): void {
  expect(result.error, describeRun(result)).toBeUndefined();
  expect(result.status, describeRun(result)).toBe(code);
}

/**
 * Every file and directory under `dir`, relative and sorted, files with their size so an
 * append to an existing file shows up; `skip` prunes whole subtrees.
 */
export function snapshotDir(dir: string, skip: (relPath: string) => boolean = () => false): string[] {
  const entries: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      const rel = relative(dir, full).split('\\').join('/');
      if (skip(rel)) continue;
      if (entry.isDirectory()) {
        entries.push(rel);
        walk(full);
      } else {
        entries.push(`${rel}:${statSync(full).size}`);
      }
    }
  };
  walk(dir);
  return entries.sort();
}
