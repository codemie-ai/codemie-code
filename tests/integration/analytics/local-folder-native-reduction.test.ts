/**
 * Local-folder analytics destination: the native Claude Code telemetry (log and trace records) of a session whose
 * hooks carry the prompt-reduction stamp reaches the team's git target reduced, as its hook events do.
 *
 * The real CLI runs as a child process in a private CODEMIE_HOME and HOME: `analytics sync install --git-repo` over a
 * local bare repository, then `analytics sync run`, which moves the local spool into the analytics folder and delivers
 * the folder. The spool is seeded the way the local daemon leaves it (stamped hook records, raw native telemetry), and
 * a second session without the stamp is the control: it must still be delivered whole.
 */

// @case local_folder_native_reduction_TC_001

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { gunzipSync } from 'zlib';
import { describeRun, expectExit, realDir, runIsolatedCli } from '../../helpers/isolated-cli.js';

const TEST_TIMEOUT_MS = 180_000;

const REDUCED_SESSION = '3f0c1d2e-0000-4000-8000-00000000a108';
const CONTROL_SESSION = '3f0c1d2e-0000-4000-8000-00000000a109';
const SECRET_COMMAND = 'cat /nope/SECRET-CMD';
const SECRET_DESCRIPTION = 'SECRET-DESC';
const CONTROL_COMMAND = 'cat /nope/CONTROL-CMD';

let sandbox: string;
let shimDir: string;
let remote: string;
let codemieHome: string;
let userHome: string;
let project: string;
let gitEnv: Record<string, string>;
let clientHomes: Record<string, string>;

const attr = (key: string, value: string): { key: string; value: { stringValue: string } } => ({ key, value: { stringValue: value } });
const hookLine = (event: Record<string, unknown>): string => JSON.stringify({ agentName: 'claude-code-otlp', hookEvent: JSON.stringify(event) }) + '\n';

/** The daemon-side spool of one Bash-calling session: hook records, native logs and native traces. */
function seedSession(sessionId: string, command: string, description: string, reduced: boolean): void {
  const spool = join(codemieHome, 'analytics', 'spool');
  mkdirSync(spool, { recursive: true });
  const stamp = reduced ? { analytics_reduction: true } : {};
  const hooks =
    hookLine({ type: 'agent.session.start', session_id: sessionId, event_id: 'e1', timestamp: '2026-12-21T10:00:00.000Z', user_email: 'dev@example.com', ...stamp }) +
    hookLine({ type: 'agent.prompt.submit', session_id: sessionId, event_id: 'e2', timestamp: '2026-12-21T10:00:01.000Z', ...stamp });
  const logs =
    JSON.stringify({
      resourceLogs: [{ resource: { attributes: [attr('session.id', sessionId)] }, scopeLogs: [{ logRecords: [{ attributes: [
        attr('event.name', 'tool_result'),
        attr('session.id', sessionId),
        attr('tool_name', 'Bash'),
        attr('tool_parameters', JSON.stringify({ bash_command: 'cat', full_command: command, description })),
      ] }] }] }],
    }) + '\n';
  const traces =
    JSON.stringify({
      resourceSpans: [{ resource: { attributes: [attr('session.id', sessionId)] }, scopeSpans: [{ spans: [{ name: 'claude_code.tool', attributes: [
        attr('session.id', sessionId),
        attr('tool_name', 'Bash'),
        attr('full_command', command),
        attr('tool_input', JSON.stringify({ command, description })),
      ] }] }] }],
    }) + '\n';
  // Well past the 15-minute grace, so the move into the analytics folder takes the session.
  const old = (Date.now() - 3 * 3600_000) / 1000;
  for (const [stream, text] of [['hooks', hooks], ['otel_logs', logs], ['otel_traces', traces]] as const) {
    const file = join(spool, `${sessionId}.${stream}.ndjson`);
    writeFileSync(file, text, { mode: 0o600 });
    utimesSync(file, old, old);
  }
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

/** Every delivered OTLP file of the team's repository, decompressed and joined. */
function deliveredText(): string {
  const clone = join(sandbox, 'clone');
  rmSync(clone, { recursive: true, force: true });
  execFileSync('git', ['clone', '-q', `file://${remote}`, clone], { env: { ...process.env, ...gitEnv }, stdio: 'pipe' });
  const texts: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git') continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.otlp.jsonl.gz')) texts.push(gunzipSync(readFileSync(full)).toString('utf-8'));
    }
  };
  walk(clone);
  return texts.join('\n');
}

describe('local folder destination with prompt reduction', () => {
  beforeAll(() => {
    if (!existsSync(resolve('./dist/cli/index.js'))) {
      throw new Error('dist not found: run `npm run build` before the cli integration tests.');
    }
    sandbox = realDir(mkdtempSync(join(tmpdir(), 'codemie-local-native-reduction-')));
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
    writeFileSync(gitConfig, '[user]\n\temail = dev@example.com\n\tname = Dev\n');
    gitEnv = { GIT_CONFIG_GLOBAL: gitConfig, GIT_ALLOW_PROTOCOL: 'file' };
    remote = join(sandbox, 'remote.git');
    execFileSync('git', ['init', '-q', '--bare', remote], { env: { ...process.env, ...gitEnv }, stdio: 'pipe' });
  });

  afterAll(async () => {
    await stopLocalDaemon();
    rmSync(sandbox, { recursive: true, force: true });
  });

  // The stand-ins are POSIX shell scripts: on Windows the install would reach the real `schtasks`.
  it.skipIf(process.platform === 'win32')('delivers the native telemetry of a reduced session without its command text, and a session without reduction whole', async () => {
    const options = { cwd: project, pathPrefix: shimDir, env: { ...gitEnv, ...clientHomes }, timeoutMs: 120_000 };
    const install = runIsolatedCli({ codemieHome, userHome }, ['analytics', 'sync', 'install', '--git-repo', `file://${remote}`, '--include-external', 'always'], options);
    expectExit(install, 0);
    await stopLocalDaemon();

    seedSession(REDUCED_SESSION, SECRET_COMMAND, SECRET_DESCRIPTION, true);
    seedSession(CONTROL_SESSION, CONTROL_COMMAND, 'CONTROL-DESC', false);

    const run = runIsolatedCli({ codemieHome, userHome }, ['analytics', 'sync', 'run'], options);
    expectExit(run, 0);
    expect(run.stdout, describeRun(run)).toMatch(/ ok sent \S+\.otlp\.jsonl\.gz /);

    const delivered = deliveredText();
    const linesOf = (sessionId: string): string[] => delivered.split('\n').filter((line) => line.includes(sessionId));
    const reducedLines = linesOf(REDUCED_SESSION);
    const state = {
      // the control session reaches the target with its command: the delivery carries raw values when nothing reduces them
      controlDeliveredWhole: delivered.includes(CONTROL_COMMAND),
      // the reduced session's hook events are stamped, and its native records are delivered (event name kept)
      reducedHooksStamped: reducedLines.some((line) => line.includes('analytics_reduction') && line.includes('agent.session.start')),
      reducedNativeDelivered: reducedLines.some((line) => line.includes('tool_result')) && reducedLines.some((line) => line.includes('claude_code.tool')),
    };
    expect(state).toEqual({ controlDeliveredWhole: true, reducedHooksStamped: true, reducedNativeDelivered: true }); // repro:precondition

    const leaked = [SECRET_COMMAND, SECRET_DESCRIPTION, 'SECRET-CMD'].filter((text) => reducedLines.join('\n').includes(text));
    expect(leaked).toEqual([]); // repro:symptom
  }, TEST_TIMEOUT_MS);
});
