/**
 * Analytics sync with a git target: when the sync email changes after a delivery (the CLI config's `userEmail` is set,
 * as `codemie setup` saves it), the change is flagged. `sync status` prints a `Note:` and the next `sync run` logs a
 * `warn sync email changed from <old> to <new>` line, so the developer is told that the sessions of the lookback go out
 * under the new email too.
 *
 * Behavior asserted: the flag (the remedy the fix chose). Delivering the lookback again under the new email is the
 * accepted cost and is not asserted either way.
 *
 * The real CLI runs as a child process in a private CODEMIE_HOME and HOME: `analytics sync install --git-repo` over a
 * local bare repository, a first `sync run` under the git email, then the config email is written and `sync status` and
 * a second `sync run` are read.
 */

// @case sync_email_change_flag_TC_001

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { describeRun, expectExit, realDir, runIsolatedCli } from '../../helpers/isolated-cli.js';

const TEST_TIMEOUT_MS = 180_000;

const GIT_EMAIL = 'qa.local@example.com';
const CONFIG_EMAIL = 'sso.user@corp.example';
const GIT_FOLDER = 'qa-local-example-com';
const CONFIG_FOLDER = 'sso-user-corp-example';
const SESSIONS = ['3f0c1d2e-0000-4000-8000-00000000b001', '3f0c1d2e-0000-4000-8000-00000000b002'];

let sandbox: string;
let shimDir: string;
let remote: string;
let codemieHome: string;
let userHome: string;
let project: string;
let gitEnv: Record<string, string>;
let clientHomes: Record<string, string>;

const hookLine = (event: Record<string, unknown>): string => JSON.stringify({ agentName: 'claude-code-otlp', hookEvent: JSON.stringify(event) }) + '\n';

/** The daemon-side spool of one session, old enough for the move into the analytics folder to take it. */
function seedSession(sessionId: string): void {
  const spool = join(codemieHome, 'analytics', 'spool');
  mkdirSync(spool, { recursive: true });
  const at = (offsetMs: number): string => new Date(Date.now() - 3 * 3600_000 + offsetMs).toISOString();
  const hooks =
    hookLine({ type: 'agent.session.start', session_id: sessionId, event_id: `${sessionId}-1`, timestamp: at(0) }) +
    hookLine({ type: 'agent.prompt.submit', session_id: sessionId, event_id: `${sessionId}-2`, timestamp: at(1000) });
  const file = join(spool, `${sessionId}.hooks.ndjson`);
  writeFileSync(file, hooks, { mode: 0o600 });
  const old = (Date.now() - 3 * 3600_000) / 1000;
  utimesSync(file, old, old);
}

/** Stops the local daemon `sync install` started, so the CLI itself moves the spool on `sync run`. */
async function stopLocalDaemon(): Promise<void> {
  const stateFile = join(codemieHome, 'proxy-daemon.json');
  if (!existsSync(stateFile)) return;
  const { pid } = JSON.parse(readFileSync(stateFile, 'utf-8')) as { pid?: number };
  if (!pid) return;
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    return;
  }
  for (let i = 0; i < 50; i++) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise((done) => setTimeout(done, 100));
  }
}

/** The top-level folders of the team's repository that hold delivered OTLP files. */
function deliveredFolders(): string[] {
  const clone = join(sandbox, 'clone');
  rmSync(clone, { recursive: true, force: true });
  execFileSync('git', ['clone', '-q', `file://${remote}`, clone], { env: { ...process.env, ...gitEnv }, stdio: 'pipe' });
  const folders: string[] = [];
  for (const entry of readdirSync(clone)) {
    if (entry === '.git' || !statSync(join(clone, entry)).isDirectory()) continue;
    if (readdirSync(join(clone, entry)).some((name) => name.endsWith('.otlp.jsonl.gz'))) folders.push(entry);
  }
  return folders.sort();
}

/** Sets `userEmail` in the global CLI config, the way `codemie setup` saves it. */
function writeConfigEmail(email: string): void {
  const path = join(codemieHome, 'codemie-cli.config.json');
  const current = existsSync(path) ? (JSON.parse(readFileSync(path, 'utf-8')) as Record<string, unknown>) : {};
  // The multi-provider shape (`version: 2` with `profiles` and `activeProfile`) is what the loader reads `userEmail` from.
  writeFileSync(path, JSON.stringify({ version: 2, activeProfile: 'default', profiles: {}, ...current, userEmail: email }, null, 2), { mode: 0o600 });
}

describe('analytics sync email change', () => {
  beforeAll(() => {
    if (!existsSync(resolve('./dist/cli/index.js'))) {
      throw new Error('dist not found: run `npm run build` before the cli integration tests.');
    }
    sandbox = realDir(mkdtempSync(join(tmpdir(), 'codemie-sync-email-change-')));
    userHome = realDir(join(sandbox, 'user-home'));
    codemieHome = realDir(join(sandbox, 'codemie-home'));
    // Every home a client writer of `sync install` reads is the test's own, also when the developer has these set.
    clientHomes = {
      APPDATA: userHome,
      LOCALAPPDATA: userHome,
      XDG_CONFIG_HOME: userHome,
      COPILOT_HOME: join(userHome, '.copilot'),
      CODEX_HOME: join(userHome, '.codex'),
    };
    project = realDir(join(sandbox, 'project'));
    shimDir = realDir(join(sandbox, 'shims'));
    for (const name of ['launchctl', 'systemctl', 'loginctl']) {
      writeFileSync(join(shimDir, name), '#!/bin/sh\nexit 0\n', 'utf-8');
      chmodSync(join(shimDir, name), 0o755);
    }
    const gitConfig = join(userHome, '.gitconfig');
    writeFileSync(gitConfig, `[user]\n\temail = ${GIT_EMAIL}\n\tname = Dev\n`);
    gitEnv = { GIT_CONFIG_GLOBAL: gitConfig, GIT_ALLOW_PROTOCOL: 'file' };
    remote = join(sandbox, 'remote.git');
    execFileSync('git', ['init', '-q', '--bare', remote], { env: { ...process.env, ...gitEnv }, stdio: 'pipe' });
  });

  afterAll(async () => {
    await stopLocalDaemon();
    rmSync(sandbox, { recursive: true, force: true });
  });

  // The stand-ins are POSIX shell scripts: on Windows the install would reach the real `schtasks`.
  it.skipIf(process.platform === 'win32')('tells the developer, in sync status and in the next sync run, that the sync email changed', async () => {
    const options = { cwd: project, pathPrefix: shimDir, env: { ...gitEnv, ...clientHomes }, timeoutMs: 120_000 };
    const cli = (args: string[]) => runIsolatedCli({ codemieHome, userHome }, ['analytics', 'sync', ...args], options);

    expectExit(cli(['install', '--git-repo', `file://${remote}`, '--include-external', 'always']), 0);
    await stopLocalDaemon();
    for (const sessionId of SESSIONS) seedSession(sessionId);

    // first delivery, under the git email
    const first = cli(['run']);
    expectExit(first, 0);
    const foldersAfterFirst = deliveredFolders();

    // the config email as `codemie setup` saves it
    writeConfigEmail(CONFIG_EMAIL);
    const status = cli(['status']);
    expectExit(status, 0);
    const second = cli(['run']);
    expectExit(second, 0);

    const state = {
      firstRunDeliveredUnderGitEmail: foldersAfterFirst.includes(GIT_FOLDER) && /ok sent/.test(first.stdout),
      statusShowsNewEmail: status.stdout.includes(CONFIG_EMAIL),
      secondRunDeliveredUnderNewEmail: deliveredFolders().includes(CONFIG_FOLDER),
    };
    expect(state, describeRun(second)).toEqual({ firstRunDeliveredUnderGitEmail: true, statusShowsNewEmail: true, secondRunDeliveredUnderNewEmail: true }); // repro:precondition

    const flagged = {
      statusNote: status.stdout.includes(`sync email changed from ${GIT_EMAIL} to ${CONFIG_EMAIL}`),
      runWarning: new RegExp(` warn sync email changed from ${GIT_EMAIL.replace(/\./g, '\\.')} to ${CONFIG_EMAIL.replace(/\./g, '\\.')}`).test(second.stdout),
    };
    expect(flagged, `${describeRun(status)}\n${describeRun(second)}`).toEqual({ statusNote: true, runWarning: true }); // repro:symptom
  }, TEST_TIMEOUT_MS);
});
