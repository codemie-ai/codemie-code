/**
 * Isolated homes for CLI Analytics contract tests: the real CLI (and the proxy daemon it starts) runs with private
 * CODEMIE_HOME and user homes (`isolated-cli.ts`), keytar blocked so logins stay in the temp file store, and delivery
 * ticks every 3 s. Pair with `mock-codemie-backend.ts`. Requires dist/ built.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  describeRun,
  isolatedCliEnv,
  realDir,
  runIsolatedCli,
  runIsolatedCliAsync,
  type IsolatedHomes,
  type IsolatedRunResult,
} from './isolated-cli.js';
import type { HookEvent } from './mock-codemie-backend.js';

const HELPERS = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HELPERS, '..', '..');
export const DAEMON_DIST = join(REPO_ROOT, 'dist', 'bin', 'proxy-daemon.js');
const SECURITY_DIST = join(REPO_ROOT, 'dist', 'utils', 'security.js');
// Synchronous setup children block the test's event loop, so each is killed inside the `cli` project's 30 s default.
const SETUP_TIMEOUT_MS = 20_000;

export interface AnalyticsHomes extends IsolatedHomes {
  /** The temp directory holding both homes; removed by `disposeAnalyticsHomes`. */
  root: string;
}

export interface AnalyticsRunOptions {
  /** Working directory of the CLI process; the user home when absent. */
  cwd?: string;
  /** Added to (and overriding) the analytics environment. */
  env?: Record<string, string>;
  timeoutMs?: number;
}

/** The environment every CLI process of these tests adds to the isolated one. */
function analyticsEnv(homes: AnalyticsHomes, extra: Record<string, string> = {}): Record<string, string> {
  return {
    // Keep the credential store off the OS keychain: the file store in CODEMIE_HOME only.
    NODE_OPTIONS: `--import=${pathToFileURL(join(HELPERS, 'no-keytar-register.mjs')).href}`,
    // Client folders under the user home on every platform (Claude Desktop's `Claude-3p` among them).
    APPDATA: join(homes.userHome, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(homes.userHome, 'AppData', 'Local'),
    XDG_CONFIG_HOME: join(homes.userHome, '.config'),
    DO_NOT_TRACK: '1',
    npm_config_update_notifier: 'false',
    // Deliver every 3 s; hooks-only sessions are sent on each tick instead of waiting for OTel data.
    OTLP_SEND_INTERVAL_MINUTES: '0.05',
    OTLP_SEND_MAX_ATTEMPTS: '0',
    ...extra,
  };
}

/**
 * Warm homes: `codemie version` has run once, so start-up work is done and the migration ledger is complete; no
 * migration rewrites the config the test writes next. The update check is stamped as just done, or the first run of an
 * outdated build would install the latest release on the machine running the tests.
 */
export function createAnalyticsHomes(homesList: AnalyticsHomes[]): AnalyticsHomes {
  const root = realDir(mkdtempSync(join(tmpdir(), 'codemie-analytics-')));
  const homes: AnalyticsHomes = { root, codemieHome: realDir(join(root, 'codemie-home')), userHome: realDir(join(root, 'user-home')) };
  homesList.push(homes);
  writeFileSync(join(homes.codemieHome, '.last-update-check'), String(Date.now()), 'utf-8');
  writeFileSync(join(homes.userHome, 'transcript.jsonl'), '', 'utf-8');
  const first = runIsolatedCli(homes, ['version'], { cwd: homes.userHome, env: analyticsEnv(homes), timeoutMs: SETUP_TIMEOUT_MS });
  if (first.status !== 0 || !existsSync(join(homes.codemieHome, 'migrations.json'))) {
    throw new Error(`setup: codemie version did not write a migration ledger\n${describeRun(first)}`);
  }
  return homes;
}

/** Runs the built CLI in the homes without blocking the event loop, so it can reach a mock backend of this process. */
export function runAnalyticsCli(homes: AnalyticsHomes, args: string[], options: AnalyticsRunOptions = {}): Promise<IsolatedRunResult> {
  return runIsolatedCliAsync(homes, args, {
    cwd: options.cwd ?? homes.userHome,
    env: analyticsEnv(homes, options.env),
    timeoutMs: options.timeoutMs ?? 30_000,
  });
}

/**
 * One Claude Code hook event of `sessionId`, as Claude Code writes it to the hook's stdin. No `codemie-claude` launch
 * marks the environment, so it is a native session.
 */
export function runHook(homes: AnalyticsHomes, sessionId: string, event: HookEvent, options: AnalyticsRunOptions = {}): Promise<IsolatedRunResult> {
  const cwd = options.cwd ?? homes.userHome;
  const input = JSON.stringify({ session_id: sessionId, transcript_path: join(homes.userHome, 'transcript.jsonl'), cwd, ...event });
  return runIsolatedCliAsync(homes, ['hook', '--agent', 'claude-code-otlp'], {
    cwd,
    input,
    env: analyticsEnv(homes, options.env),
    timeoutMs: options.timeoutMs ?? 30_000,
  });
}

/** Writes the global config: SSO profiles of a project-carrying provider. */
export function writeGlobalConfig(
  homes: AnalyticsHomes,
  activeProfile: string,
  profiles: Record<string, { baseUrl: string; codeMieUrl?: string; codeMieProject?: string }>
): void {
  const entries = Object.fromEntries(
    Object.entries(profiles).map(([name, profile]) => [name, { name, provider: 'ai-run-sso', authMethod: 'sso', model: 'claude-haiku-5-5', ...profile }])
  );
  writeFileSync(
    join(homes.codemieHome, 'codemie-cli.config.json'),
    JSON.stringify({ version: 2, activeProfile, profiles: entries }, null, 2),
    'utf-8'
  );
}

/**
 * Stores an SSO login for `apiUrl` the way `codemie profile login` does, through the built CredentialStore. A login
 * expires only when it carries a `codemie_access_token` cookie; `expiresAt` defaults to an hour from now.
 */
export function storeSsoLogin(
  homes: AnalyticsHomes,
  apiUrl: string,
  cookies: Record<string, string>,
  expiresAt: number = Date.now() + 3_600_000
): void {
  const script = `const { CredentialStore } = await import(${JSON.stringify(pathToFileURL(SECURITY_DIST).href)});
await CredentialStore.getInstance().storeSSOCredentials(
  { cookies: ${JSON.stringify(cookies)}, apiUrl: ${JSON.stringify(apiUrl)}, expiresAt: ${expiresAt} },
  ${JSON.stringify(apiUrl)}
);`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    env: isolatedCliEnv(homes, { env: analyticsEnv(homes) }),
    encoding: 'utf-8',
    timeout: SETUP_TIMEOUT_MS,
    killSignal: 'SIGKILL',
  });
  if (result.status !== 0) throw new Error(`setup: the SSO login was not stored\n${result.error?.message ?? ''}${result.stderr}`);
}

export async function waitFor<T>(probe: () => T | undefined, timeoutMs: number, what: string): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs}ms waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

/** The CLI's and the daemon's file logs. */
export function fileLog(homes: AnalyticsHomes): string {
  const dir = join(homes.codemieHome, 'logs');
  if (!existsSync(dir)) return '';
  return readdirSync(dir).map((name) => readFileSync(join(dir, name), 'utf-8')).join('\n');
}

/** Kills the homes' proxy daemon and removes the homes. */
export function disposeAnalyticsHomes(homes: AnalyticsHomes): void {
  const stateFile = join(homes.codemieHome, 'proxy-daemon.json');
  if (existsSync(stateFile)) {
    try {
      process.kill((JSON.parse(readFileSync(stateFile, 'utf-8')) as { pid: number }).pid, 'SIGKILL');
    } catch {
      /* already exited */
    }
  }
  // Retries cover file handles a killed daemon releases a moment later on Windows.
  rmSync(homes.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
