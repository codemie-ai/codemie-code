/**
 * Harness for launcher tests: a throwaway CODEMIE_HOME, a fake Claude entry and the real launcher
 * running in its own process group, so that signals never reach the Vitest process.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const LAUNCHER = join(REPO_ROOT, 'bin', 'claude-profile-switch.js');

/** Whether dist/ exists: the launcher imports it, so these suites need a build. */
export const built = existsSync(join(REPO_ROOT, 'dist', 'utils', 'config.js'));

export type Frame = Record<string, any>;

// Env switches: FAKE_INIT_DELAY, FAKE_EXIT_DELAY (after stdin ends), FAKE_REPLAY_DELAY (milliseconds),
// FAKE_RECORD_SESSION, FAKE_RECORD_FORK (record only a switch fork, as a destination with CodeMie hooks does;
// startRelay sets it, an empty value models a destination without hooks), FAKE_FAIL_REPLAY (every replay) or
// TEST_FAIL_PROFILE (the replay of the child started with that --profile), FAKE_IGNORE_EOF (restarted child only),
// FAKE_HELPER (a grandchild that holds the stdout pipe, as Claude does under the wrapper), FAKE_PLUGIN_COMMAND
// (initialize lists codemie:switch-profile, as Claude with the codemie plugin does).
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
// What a settings file passed to this child holds while it runs.
const path = value('--settings');
const settingsFile = path && fs.existsSync(path)
  ? { mode: fs.statSync(path).mode & 0o777, content: JSON.parse(fs.readFileSync(path, 'utf8')) } : undefined;
note({ start: true, argv, settingsFile });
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
  const failing = env.FAKE_FAIL_REPLAY || (env.TEST_FAIL_PROFILE && value('--profile') === env.TEST_FAIL_PROFILE);
  const subtype = replay && failing ? 'error' : 'success';
  const commands = env.FAKE_PLUGIN_COMMAND ? [{ name: 'compact', description: 'x', argumentHint: '' },
    { name: 'codemie:switch-profile', description: 'from the plugin', argumentHint: '<profile>' }] : [];
  const reply = () => out({ type: 'control_response', response: { subtype, request_id: message.request_id, response: { commands } } });
  if (replay) later('FAKE_REPLAY_DELAY', reply); else later('FAKE_INIT_DELAY', reply);
}).on('close', () => {
  note({ eof: true });
  const restarted = argv.includes('--resume') && !argv.includes('--fork-session');
  if (env.FAKE_IGNORE_EOF && restarted) setInterval(() => {}, 1000); else later('FAKE_EXIT_DELAY', () => process.exit(0));
});
`;

// DRIVER_TTY runs the launcher as a terminal session: stdin and stdout look like a TTY to it.
const DRIVER = `
if (process.env.FAKE_UID) process.getuid = () => Number(process.env.FAKE_UID);
if (process.env.DRIVER_TTY) for (const stream of [process.stdin, process.stdout]) Object.defineProperty(stream, 'isTTY', { value: true, configurable: true });
const { handleClaudeProfileSwitch } = await import(process.env.DRIVER_LAUNCHER);
await handleClaudeProfileSwitch(process.env.DRIVER_ENTRY, JSON.parse(process.env.DRIVER_ARGS));
`;

/**
 * A temporary CODEMIE_HOME with the fake Claude entry and its record file. Profiles are `{ name: provider }`
 * (a and b on SSO unless given, `a` active); `plugin` also installs the plugin marker the terminal launcher
 * looks for under HOME, which the terminal harnesses point at this same folder.
 */
export function makeHome(options: { profiles?: Record<string, string>; plugin?: boolean } = {}): { home: string; entry: string; record: string } {
  const { profiles = { a: 'ai-run-sso', b: 'ai-run-sso' }, plugin = false } = options;
  const home = mkdtempSync(join('/tmp', 'cmh-'));
  const entry = join(home, 'entry.cjs');
  writeFileSync(entry, FAKE_ENTRY);
  writeFileSync(join(home, 'driver.mjs'), DRIVER);
  writeFileSync(join(home, 'codemie-cli.config.json'), JSON.stringify({
    version: 2, activeProfile: 'a',
    profiles: Object.fromEntries(Object.entries(profiles).map(([name, provider]) => [name, { name, provider }])),
  }));
  if (plugin) {
    mkdirSync(join(home, '.codemie', 'claude-plugin', '.claude-plugin'), { recursive: true });
    writeFileSync(join(home, '.codemie', 'claude-plugin', '.claude-plugin', 'plugin.json'), JSON.stringify({ version: '1.0.37' }));
  }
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

/** What a spawned launcher must not inherit from the session that runs the tests. */
const INHERITED_ENV = ['CODEMIE_CLAUDE_PROFILE_FORK', 'CODEMIE_CLAUDE_PROFILE_SWITCH_CHILD', 'CODEMIE_CLAUDE_SWITCH_SOCKET'];

/** What an in-process terminal run points at the temp home, and restores afterwards. */
const SAVED_ENV = ['TMPDIR', 'HOME', 'CODEMIE_HOME', 'CLAUDE_CONFIG_DIR', 'TEST_RECORD', 'CODEMIE_CLAUDE_SWITCH_SOCKET'];
const SIGNALS = ['SIGTERM', 'SIGHUP', 'SIGINT'] as const;

function readRecords(record: string): Frame[] {
  return existsSync(record)
    ? readFileSync(record, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
}

/** The environment of the driver that runs the launcher over `entry`; `extra` may override all but DRIVER_*. */
function driverEnv(home: string, entry: string, args: string[], base: Record<string, string>, extra?: Record<string, string>) {
  const env: NodeJS.ProcessEnv = {
    ...process.env, CODEMIE_HOME: home, TEST_RECORD: join(home, 'record.jsonl'), ...base, ...extra,
    DRIVER_LAUNCHER: pathToFileURL(LAUNCHER).href, DRIVER_ENTRY: entry, DRIVER_ARGS: JSON.stringify(args),
  };
  for (const key of INHERITED_ENV) delete env[key];
  return env;
}

/** Runs the launcher as its own detached process over piped stdio. */
export function startRelay(options: { home: string; entry: string; args: string[]; env?: Record<string, string> }) {
  const { home, entry, args } = options;
  const record = join(home, 'record.jsonl');
  const env = driverEnv(home, entry, args, { CLAUDE_CONFIG_DIR: home, FAKE_RECORD_FORK: '1' }, options.env);
  // Sockets default to /tmp/cmsw-<uid>, where the tests look for them, unless a test sets its own XDG_RUNTIME_DIR.
  if (!options.env || !('XDG_RUNTIME_DIR' in options.env)) delete env.XDG_RUNTIME_DIR;
  const child = spawn(process.execPath, [join(home, 'driver.mjs')], { detached: true, env, stdio: 'pipe' });
  const { frames, stderr } = collect(child);
  child.stdin!.on('error', () => undefined);
  const exited = new Promise<number | null>((done) => child.on('close', (code) => done(code)));
  const records = (): Frame[] => readRecords(record);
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

/** Writes a fake Claude entry (CommonJS source) into the home and returns its path. */
function writeScript(home: string, script: string): string {
  const entry = join(home, 'terminal-entry.cjs');
  writeFileSync(entry, script);
  return entry;
}

/**
 * Runs the terminal launcher as its own process on a TTY-like stdio, over a fake Claude entry given as source.
 * The entry sees TEST_RECORD (`record`) and the env given here; HOME is the home, which is where the plugin marker is.
 */
export function startTerminal(options: { home: string; script: string; args?: string[]; env?: Record<string, string> }) {
  const { home } = options;
  const entry = writeScript(home, options.script);
  const env = driverEnv(home, entry, options.args ?? [], { HOME: home, CLAUDE_CONFIG_DIR: join(home, 'claude'), DRIVER_TTY: '1' }, options.env);
  const child = spawn(process.execPath, [join(home, 'driver.mjs')], { cwd: home, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout!.on('data', (chunk) => { stdout += chunk; });
  child.stderr!.on('data', (chunk) => { stderr += chunk; });
  const record = join(home, 'record.jsonl');
  return {
    child, record,
    exited: new Promise<number | null>((done) => child.on('close', (code) => done(code))),
    stdout: () => stdout,
    stderr: () => stderr,
    records: (): Frame[] => readRecords(record),
    cleanup(): void {
      quietKill(child.pid!);
    },
  };
}

export type Terminal = ReturnType<typeof startTerminal>;

type InProcess = { handlers: () => Record<string, (signal: string) => void>; records: () => Frame[] };

/** Points the process at the temp home and returns what undoes it. */
function pointAtHome(home: string, tmp: string, staleSocket: boolean): () => void {
  const saved = SAVED_ENV.map((key) => [key, process.env[key]] as const);
  Object.assign(process.env, {
    TMPDIR: tmp, HOME: home, CODEMIE_HOME: home, CLAUDE_CONFIG_DIR: join(home, 'claude'), TEST_RECORD: join(home, 'record.jsonl'),
  });
  if (staleSocket) process.env.CODEMIE_CLAUDE_SWITCH_SOCKET = '/stale/socket'; // a variable inherited from an outer launcher
  else delete process.env.CODEMIE_CLAUDE_SWITCH_SOCKET;
  return () => {
    for (const [key, value] of saved) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  };
}

/**
 * Runs `runTerminal` of the terminal launcher in this process over a fake Claude entry given as source, so that the
 * handlers it registers can be called directly: `during` runs while it is up (inside `deps.listen` when one is
 * injected), `deps` injects failures of the socket setup. `staleSocket` leaves a socket variable inherited from an
 * outer launcher. Console errors are captured, console output dropped.
 */
export async function runTerminalInProcess(options: {
  home: string; script: string; args?: string[]; deps?: Record<string, any>; staleSocket?: boolean;
  during?: (run: InProcess) => Promise<void>;
}) {
  const { home, deps = {}, during } = options;
  const tmp = join(home, 'tmp');
  mkdirSync(tmp);
  const entry = writeScript(home, options.script);
  const record = join(home, 'record.jsonl');
  const restoreEnv = pointAtHome(home, tmp, options.staleSocket ?? false);
  const known = SIGNALS.map((name) => process.listeners(name));
  const handlers = () => Object.fromEntries(SIGNALS.map((name, i) =>
    [name, process.listeners(name).find((l) => !known[i].includes(l)) as (signal: string) => void]));
  const run: InProcess = { handlers, records: () => readRecords(record) };
  const errors: string[] = [];
  const { log, error } = console;
  console.log = () => undefined;
  console.error = (...parts: unknown[]) => { errors.push(parts.join(' ')); };
  try {
    const { runTerminal } = await import(pathToFileURL(join(REPO_ROOT, 'bin', 'claude-profile-terminal.js')).href);
    const listen = deps.listen && during
      ? { listen: async (...a: unknown[]) => { await during(run); return deps.listen(...a); } } : {};
    const result = runTerminal(entry, options.args ?? ['--profile', 'a'], { ...deps, ...listen });
    if (!deps.listen) await during?.(run);
    const code = await result;
    return {
      code, errors, before: known.map((l) => l.length), listeners: SIGNALS.map((name) => process.listenerCount(name)),
      dirs: readdirSync(tmp).filter((name) => name.startsWith('cm-')), records: run.records(),
    };
  } finally {
    console.log = log;
    console.error = error;
    restoreEnv();
  }
}
