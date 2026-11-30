/**
 * Fixtures shared by the integration tests of the local analytics mode: private homes for the CLI, the sync settings
 * of a local machine, the real proxy daemon's state file and a stand-in `claude` executable.
 *
 * Everything lives under a temporary directory the test owns. A daemon started by these tests listens on a free port
 * the OS handed out (never the shared default 4001) and is killed by the test that started it.
 */

import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { expectExit, realDir, runIsolatedCli, type IsolatedHomes } from './isolated-cli.js';

/** The fields of `proxy-daemon.json` the tests read. */
export interface DaemonStateFile {
  pid: number;
  port: number;
  url: string;
  gatewayKey: string;
  mode?: string;
  profile?: string;
  targetUrl?: string;
}

/** A webhook no test ever reaches: the sync settings only need a target to be read as installed. */
export const UNREACHABLE_WEBHOOK = 'https://hooks.example.invalid/analytics?sig=FAKE';

/**
 * Throws when `dist/` lacks the local mode: the CLI under test is the built `bin/codemie.js`, and a stale build
 * would answer as the backend mode and fail with a misleading assertion.
 */
export function assertLocalModeBuild(): void {
  for (const rel of ['dist/cli/commands/shared/analytics-collection/local.js', 'dist/bin/proxy-daemon.js']) {
    if (!existsSync(resolve(rel))) {
      throw new Error(`${rel} not found: run \`npm run build\` before the cli integration tests.`);
    }
  }
}

/** A currently free loopback port: listen on 0, read the assigned port, close. */
export function getFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolvePort(port));
    });
  });
}

export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Polls `check` every `stepMs` until it answers true; false when it never did within `timeoutMs`. */
export async function waitFor(check: () => boolean, timeoutMs = 10_000, stepMs = 100): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise((done) => setTimeout(done, stepMs));
  }
  return check();
}

/**
 * The first CLI run in an empty CODEMIE_HOME prints the one-time migration banner and writes its bookkeeping files.
 * One home is primed here and copied per scenario, so a snapshot taken before and after a command shows only what the
 * command did.
 */
export function primeTemplateHome(root: string): string {
  const template = realDir(join(root, 'template-home'));
  const primed = runIsolatedCli(
    { codemieHome: template, userHome: realDir(join(root, 'template-user')) },
    ['proxy', 'analytics', 'status'],
    { cwd: root }
  );
  expectExit(primed, 0);
  return template;
}

/** Fresh homes for one scenario, the CODEMIE_HOME a copy of `template` when one is given. */
export function freshHomes(root: string, name: string, template?: string): IsolatedHomes {
  const codemieHome = join(root, name, 'codemie-home');
  if (template) cpSync(template, codemieHome, { recursive: true });
  return { codemieHome: realDir(codemieHome), userHome: realDir(join(root, name, 'user-home')) };
}

/** The sync settings of a machine in the local mode, `overrides` applied last. */
export function localModeSettings(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    webhookUrl: UNREACHABLE_WEBHOOK,
    format: 'json',
    includeExternal: 'never',
    at: '03:00',
    local: true,
    localJob: { node: process.execPath, entry: resolve('./bin/codemie.js') },
    ...overrides,
  };
}

/** Writes `analytics-sync.json` into `codemieHome`, mode 0o600 as the CLI does. */
export function writeSyncSettings(codemieHome: string, settings: Record<string, unknown>): void {
  writeFileSync(join(codemieHome, 'analytics-sync.json'), JSON.stringify(settings, null, 2), { mode: 0o600 });
}

/**
 * The Claude Code settings CodeMie leaves for the local daemon: the OTLP endpoint on `port` and its gateway header.
 * The daemon is started on the port this endpoint names, so a test picks the port by writing it here.
 */
export function writeClaudeOtlpSettings(userHome: string, port: number): void {
  mkdirSync(join(userHome, '.claude'), { recursive: true });
  writeFileSync(
    join(userHome, '.claude', 'settings.json'),
    JSON.stringify({
      env: {
        OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${port}/v1/analytics/otlp`,
        OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Bearer codemie-proxy',
      },
    }, null, 2),
    'utf-8'
  );
}

/** The daemon state file of `codemieHome`; null when there is none or it is mid-write. */
export function readDaemonState(codemieHome: string): DaemonStateFile | null {
  try {
    return JSON.parse(readFileSync(join(codemieHome, 'proxy-daemon.json'), 'utf-8')) as DaemonStateFile;
  } catch {
    return null;
  }
}

/** Kills the daemon the state file of `codemieHome` names, for a test's cleanup. */
export function killDaemon(codemieHome: string): void {
  const state = readDaemonState(codemieHome);
  if (!state) return;
  try {
    process.kill(state.pid, 'SIGKILL');
  } catch {
    /* already gone */
  }
}

/**
 * A `claude` executable that answers `--version`, for hosts without the real CLI: the hook resolves the client's
 * version by running it, and the real one must not be. Node spawns it without a shell, so Windows needs a real .exe.
 */
export function createClaudeShim(dir: string): string {
  const shimDir = realDir(dir);
  if (process.platform === 'win32') {
    // A copy, not a link: a hard link to the running node.exe cannot be unlinked on Windows.
    copyFileSync(process.execPath, join(shimDir, 'claude.exe'));
  } else {
    const script = join(shimDir, 'claude');
    writeFileSync(script, '#!/bin/sh\necho 9.9.9\n', 'utf-8');
    chmodSync(script, 0o755);
  }
  return shimDir;
}
