/**
 * Harness for launcher tests: a throwaway CODEMIE_HOME, a fake Claude entry and the real launcher
 * running in its own process group, so that signals never reach the Vitest process.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const LAUNCHER = join(REPO_ROOT, 'bin', 'claude-profile-switch.js');

/** Whether dist/ exists: the launcher imports it, so these suites need a build. */
export const built = existsSync(join(REPO_ROOT, 'dist', 'utils', 'config.js'));

export type Frame = Record<string, any>;

// Env switches: FAKE_INIT_DELAY, FAKE_EXIT_DELAY (after stdin ends), FAKE_REPLAY_DELAY (milliseconds),
// FAKE_RECORD_SESSION, FAKE_RECORD_FORK (record only a switch fork, as a destination with CodeMie hooks does;
// startRelay sets it, an empty value models a destination without hooks), FAKE_FAIL_REPLAY, FAKE_IGNORE_EOF (restarted child only), FAKE_HELPER (a grandchild
// that holds the stdout pipe, as Claude does under the wrapper).
const FAKE_ENTRY = `
const fs = require('node:fs');
const { join } = require('node:path');
const { createInterface } = require('node:readline');
const env = process.env;
const argv = process.argv.slice(2);
const value = flag => argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined;
const session = value('--session-id') || value('--resume');
const note = entry => fs.appendFileSync(env.TEST_RECORD, JSON.stringify({ pid: process.pid, session, ...entry }) + '\\n');
const later = (name, run) => setTimeout(run, Number(env[name] || 0));
process.on('SIGINT', () => note({ signal: 'SIGINT' }));
for (const signal of ['SIGTERM', 'SIGHUP', 'SIGQUIT']) process.on(signal, () => { note({ signal }); process.exit(0); });
if (env.FAKE_RECORD_SESSION || (env.FAKE_RECORD_FORK && argv.includes('--fork-session'))) {
  fs.mkdirSync(join(env.CODEMIE_HOME, 'sessions'), { recursive: true });
  fs.writeFileSync(join(env.CODEMIE_HOME, 'sessions', 'fake-' + session + '.json'),
    JSON.stringify({ sessionId: 'fake-' + session, agentName: 'claude', correlation: { agentSessionId: session } }));
}
note({ start: true, argv });
if (env.FAKE_HELPER) {
  const idle = ['-e', 'setInterval(() => {}, 1000)'];
  note({ helper: require('node:child_process').spawn(process.execPath, idle, { stdio: ['ignore', 'inherit', 'ignore'] }).pid });
}
const out = frame => process.stdout.write(JSON.stringify(frame) + '\\n');
later('FAKE_INIT_DELAY', () => out({ type: 'system', subtype: 'init', session_id: session, slash_commands: [] }));
createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', line => {
  const message = JSON.parse(line);
  note({ line: message });
  if (message.type === 'user') return out({ type: 'result', subtype: 'success', session_id: session, result: 'ok' });
  const replay = message.request_id.startsWith('codemie-switch-');
  const subtype = replay && env.FAKE_FAIL_REPLAY ? 'error' : 'success';
  const reply = () => out({ type: 'control_response', response: { subtype, request_id: message.request_id, response: { commands: [] } } });
  if (replay) later('FAKE_REPLAY_DELAY', reply); else later('FAKE_INIT_DELAY', reply);
}).on('close', () => {
  note({ eof: true });
  const restarted = argv.includes('--resume') && !argv.includes('--fork-session');
  if (env.FAKE_IGNORE_EOF && restarted) setInterval(() => {}, 1000); else later('FAKE_EXIT_DELAY', () => process.exit(0));
});
`;

const DRIVER = `
if (process.env.FAKE_UID) process.getuid = () => Number(process.env.FAKE_UID);
const { handleClaudeProfileSwitch } = await import(process.env.DRIVER_LAUNCHER);
await handleClaudeProfileSwitch(process.env.DRIVER_ENTRY, JSON.parse(process.env.DRIVER_ARGS));
`;

/** A temporary CODEMIE_HOME with profiles a and b, the fake Claude entry and its record file. */
export function makeHome(): { home: string; entry: string; record: string } {
  const home = mkdtempSync(join('/tmp', 'cmh-'));
  const entry = join(home, 'entry.cjs');
  writeFileSync(entry, FAKE_ENTRY);
  writeFileSync(join(home, 'driver.mjs'), DRIVER);
  writeFileSync(join(home, 'codemie-cli.config.json'), JSON.stringify({
    version: 2, activeProfile: 'a',
    profiles: { a: { name: 'a', provider: 'ai-run-sso' }, b: { name: 'b', provider: 'ai-run-sso' } },
  }));
  return { home, entry, record: join(home, 'record.jsonl') };
}

/** Writes the session record that makes `nativeId` a chat CodeMie knows. */
export function seedSession(home: string, nativeId: string, origin?: string): void {
  const id = randomUUID();
  mkdirSync(join(home, 'sessions'), { recursive: true });
  writeFileSync(join(home, 'sessions', id + '.json'), JSON.stringify({
    sessionId: id, agentName: 'claude', correlation: { agentSessionId: nativeId }, ...(origin ? { origin } : {}),
  }));
}

/** Launch arguments of a stream-json session. */
export function streamArgs(id: string): string[] {
  return ['--input-format', 'stream-json', '--output-format', 'stream-json', '--session-id', id];
}

/** Polls until the predicate holds. */
export async function until(predicate: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 400; i += 1) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('timed out waiting for ' + what);
}

function quietKill(pid: number): void {
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // already gone
  }
}

// The protocol frames and the stderr text the launcher has written so far.
function collect(child: ReturnType<typeof spawn>): { frames: Frame[]; stderr: () => string } {
  const frames: Frame[] = [];
  let partial = '';
  let errors = '';
  child.stdout!.on('data', (chunk) => {
    const lines = (partial + chunk).split('\n');
    partial = lines.pop() ?? '';
    for (const line of lines) {
      try { frames.push(JSON.parse(line)); } catch { /* not a protocol frame */ }
    }
  });
  child.stderr!.on('data', (chunk) => { errors += chunk; });
  return { frames, stderr: () => errors };
}

/** Runs the launcher as its own detached process over piped stdio. */
export function startRelay(options: { home: string; entry: string; args: string[]; env?: Record<string, string> }) {
  const { home, entry, args } = options;
  const record = join(home, 'record.jsonl');
  const env: NodeJS.ProcessEnv = {
    ...process.env, CODEMIE_HOME: home, CLAUDE_CONFIG_DIR: home, TEST_RECORD: record, FAKE_RECORD_FORK: '1', ...options.env,
    DRIVER_LAUNCHER: pathToFileURL(LAUNCHER).href, DRIVER_ENTRY: entry, DRIVER_ARGS: JSON.stringify(args),
  };
  if (!options.env || !('XDG_RUNTIME_DIR' in options.env)) delete env.XDG_RUNTIME_DIR; // sockets default to /tmp/cmsw-<uid>
  delete env.CODEMIE_CLAUDE_PROFILE_FORK;
  delete env.CODEMIE_CLAUDE_PROFILE_SWITCH_CHILD;
  const child = spawn(process.execPath, [join(home, 'driver.mjs')], { detached: true, env, stdio: 'pipe' });
  const { frames, stderr } = collect(child);
  child.stdin!.on('error', () => undefined);
  const exited = new Promise<number | null>((done) => child.on('close', (code) => done(code)));
  const records = (): Frame[] => existsSync(record)
    ? readFileSync(record, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
  const send = (frame: Frame) => child.stdin!.write(JSON.stringify(frame) + '\n');
  return {
    child, frames, records, send, exited,
    stderr,
    starts: () => records().filter((r) => r.start),
    results: () => frames.filter((f) => f.type === 'result'),
    /** Sends `initialize` and waits for its response. */
    async init(): Promise<void> {
      send({ type: 'control_request', request_id: 'init-1', request: { subtype: 'initialize' } });
      await until(() => frames.some((f) => f.type === 'control_response'), 'initialize response: ' + stderr());
    },
    /** Sends a user message and returns the result that answers it. */
    async say(text: string, session: string): Promise<Frame> {
      const count = frames.filter((f) => f.type === 'result').length;
      send({ type: 'user', session_id: session, parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'text', text }] } });
      await until(() => frames.filter((f) => f.type === 'result').length > count, 'result of ' + text + ': ' + stderr());
      return frames.filter((f) => f.type === 'result')[count];
    },
    /** Kills the launcher and every child it recorded, then removes the home. */
    cleanup(): void {
      for (const pid of [child.pid!, ...records().filter((r) => r.start).map((r) => r.pid as number)]) {
        quietKill(-pid);
        quietKill(pid);
      }
      rmSync(home, { recursive: true, force: true });
    },
  };
}

export type Relay = ReturnType<typeof startRelay>;
