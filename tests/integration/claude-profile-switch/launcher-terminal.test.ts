/**
 * Terminal launcher: opens the switch socket and restarts Claude; the command itself comes from the codemie plugin.
 * Drives the real bin/claude-profile-switch.js with a fake Claude entry (no real Claude, no tmux).
 * Run: npx vitest run --project cli tests/integration/claude-profile-switch/launcher-terminal.test.ts
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { seedSession } from './helpers.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const LAUNCHER = join(REPO_ROOT, 'bin', 'claude-profile-switch.js');
const built = existsSync(join(REPO_ROOT, 'dist', 'utils', 'config.js'));
if (!built) console.warn('launcher-terminal.test.ts skipped: run npm run build first');

// The installer writes the plugin under <HOME>/.codemie/claude-plugin whatever CODEMIE_HOME says.
function installSwitchHook(home: string): void {
  mkdirSync(join(home, '.codemie', 'claude-plugin', '.claude-plugin'), { recursive: true });
  writeFileSync(join(home, '.codemie', 'claude-plugin', '.claude-plugin', 'plugin.json'), JSON.stringify({ version: '1.0.37' }));
}

type Run = {
  argv: string[];
  socket: string | null;
  env: { CODEMIE_CLAUDE_PROFILE_FORK: string | null; CODEMIE_CLAUDE_PROFILE_SWITCH_CHILD: string | null };
};

// Every spawn records itself; spawn 1 and 2 ask for a switch, spawn 3 exits.
const FAKE_ENTRY = `
const { appendFileSync, readFileSync, existsSync } = require('node:fs');
const { createConnection } = require('node:net');
const record = process.env.TEST_RECORD;
const runs = existsSync(record) ? readFileSync(record, 'utf8').split('\\n').filter(Boolean).length : 0;
const argv = process.argv.slice(2);
const entry = { argv, socket: process.env.CODEMIE_CLAUDE_SWITCH_SOCKET ?? null, env: {
  CODEMIE_CLAUDE_PROFILE_FORK: process.env.CODEMIE_CLAUDE_PROFILE_FORK ?? null,
  CODEMIE_CLAUDE_PROFILE_SWITCH_CHILD: process.env.CODEMIE_CLAUDE_PROFILE_SWITCH_CHILD ?? null,
} };
appendFileSync(record, JSON.stringify(entry) + '\\n');
if (runs >= 2) process.exit(0);
process.on('message', m => { if (m === 'switch-profile') process.exit(0); });
const socket = createConnection(process.env.CODEMIE_CLAUDE_SWITCH_SOCKET);
socket.on('connect', () => socket.write(JSON.stringify({
  id: process.env.TEST_SESSION_ID, profile: 'b', transcript: process.env.TEST_TRANSCRIPT,
}) + '\\n'));
socket.on('error', () => process.exit(3));
setTimeout(() => process.exit(4), 20000);
`;

// DRIVER_EXEC_PATH models a launch through another node binary: Node resolves symlinks in execPath itself.
const DRIVER = `
if (process.env.DRIVER_EXEC_PATH) process.execPath = process.env.DRIVER_EXEC_PATH;
for (const stream of [process.stdin, process.stdout]) Object.defineProperty(stream, 'isTTY', { value: true, configurable: true });
const { handleClaudeProfileSwitch } = await import(process.env.DRIVER_LAUNCHER);
await handleClaudeProfileSwitch(process.env.DRIVER_ENTRY, ['--profile', 'a', '--model', 'v']);
`;

describe.skipIf(!built || process.platform === 'win32')('terminal launcher', () => {
  let base: string;
  let counter = 0;

  beforeAll(() => {
    base = mkdtempSync(join('/tmp', 'cmt-'));
    writeFileSync(join(base, 'entry.cjs'), FAKE_ENTRY);
    writeFileSync(join(base, 'driver.mjs'), DRIVER);
  });

  afterAll(() => rmSync(base, { recursive: true, force: true }));

  function makeHome(): string {
    counter += 1;
    const home = join(base, 'home' + counter);
    mkdirSync(home);
    writeFileSync(join(home, 'codemie-cli.config.json'), JSON.stringify({
      version: 2, activeProfile: 'a',
      profiles: { a: { name: 'a', provider: 'ai-run-sso' }, b: { name: 'b', provider: 'ai-run-sso' } },
    }));
    installSwitchHook(home);
    return home;
  }

  // Runs the real launcher in its own process and returns what it printed and what each fake Claude saw.
  async function launch(home: string, options: { execPath?: string; env?: Record<string, string> } = {}) {
    counter += 1;
    const record = join(base, 'record' + counter + '.jsonl');
    const sessionId = randomUUID();
    seedSession(home, sessionId);
    const transcript = join(base, 'transcript' + counter + '.jsonl');
    writeFileSync(transcript, '{"type":"user"}\n');
    const env: NodeJS.ProcessEnv = {
      ...process.env, CODEMIE_HOME: home, HOME: home, CLAUDE_CONFIG_DIR: join(home, 'claude'),
      TEST_RECORD: record, TEST_SESSION_ID: sessionId, TEST_TRANSCRIPT: transcript,
      DRIVER_LAUNCHER: pathToFileURL(LAUNCHER).href, DRIVER_ENTRY: join(base, 'entry.cjs'), ...options.env,
    };
    if (options.execPath) env.DRIVER_EXEC_PATH = options.execPath;
    for (const key of ['CODEMIE_CLAUDE_PROFILE_FORK', 'CODEMIE_CLAUDE_PROFILE_SWITCH_CHILD', 'CODEMIE_CLAUDE_SWITCH_SOCKET']) {
      delete env[key];
    }
    const child = spawn(process.execPath, [join(base, 'driver.mjs')], { cwd: home, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout!.on('data', chunk => { stdout += chunk; });
    child.stderr!.on('data', chunk => { stderr += chunk; });
    const code = await new Promise<number | null>(done => child.on('close', done));
    const runs: Run[] = existsSync(record)
      ? readFileSync(record, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
    return { runs, stdout, stderr, code };
  }

  describe('first launch', () => {
    let home: string;
    let result: Awaited<ReturnType<typeof launch>>;
    let runs: Run[];

    beforeAll(async () => {
      home = makeHome();
      result = await launch(home);
      runs = result.runs;
    }, 60000);

    it('passes no --plugin-dir, --settings or --add-dir: the codemie plugin delivers the command', () => {
      expect(runs).toHaveLength(3);
      for (const run of runs) {
        for (const flag of ['--plugin-dir', '--settings', '--add-dir']) expect(run.argv).not.toContain(flag);
      }
    });

    it('announces the command once without asking to accept a directory', () => {
      expect(result.stdout).toContain('/codemie:switch-profile');
      expect(result.stdout).not.toContain('codemie-cli:switch-profile');
      expect(result.stdout.match(/type \/codemie:switch-profile/g)).toHaveLength(1);
      expect(result.stdout.toLowerCase()).not.toContain('accept');
    });

    it('removes the socket dir on exit', () => {
      const socketDir = dirname(runs[0].socket!);
      expect(socketDir.startsWith(tmpdir())).toBe(true);
      expect(existsSync(socketDir)).toBe(false);
      expect(existsSync(join(home, 'claude-switch-plugin'))).toBe(false);
    });

    it('sets the fork var only on forked spawns (recording is meaningful)', () => {
      expect(runs[0].env.CODEMIE_CLAUDE_PROFILE_FORK).toBeNull();
      expect(runs[0].env.CODEMIE_CLAUDE_PROFILE_SWITCH_CHILD).toBe('1');
      expect(typeof runs[1].env.CODEMIE_CLAUDE_PROFILE_FORK).toBe('string');
    });

    it('restarts after the first switch with fork env', () => {
      const second = runs[1];
      const forkId = second.argv[second.argv.indexOf('--session-id') + 1];
      expect(second.argv.join(' ')).toMatch(new RegExp(`--profile b --resume [0-9a-f-]{36} --fork-session --session-id ${forkId}`));
      expect(second.env.CODEMIE_CLAUDE_PROFILE_FORK).toBe(forkId);
    });

    it('restarts without the launch model and profile overrides', () => {
      expect(runs[0].argv).toEqual(expect.arrayContaining(['--profile', 'a', '--model', 'v']));
      const args = runs[1].argv;
      expect(args.filter(arg => ['--model', '-m', 'v', 'a'].includes(arg) || arg.startsWith('--model='))).toEqual([]);
      expect(args[args.indexOf('--profile') + 1]).toBe('b');
    });
  });
});

// In-process: failures of the socket setup are injected through the deps seam of runTerminal.
const DEGRADED_ENTRY = `
const { appendFileSync } = require('node:fs');
appendFileSync(process.env.TEST_RECORD, JSON.stringify({ socket: process.env.CODEMIE_CLAUDE_SWITCH_SOCKET ?? null }) + '\\n');
process.exit(7);
`;

describe.skipIf(!built || process.platform === 'win32')('terminal launcher without a switch socket', () => {
  const SIGNALS = ['SIGTERM', 'SIGHUP', 'SIGINT'] as const;
  const KEYS = ['TMPDIR', 'HOME', 'CODEMIE_HOME', 'CLAUDE_CONFIG_DIR', 'TEST_RECORD', 'CODEMIE_CLAUDE_SWITCH_SOCKET'];
  let base: string;

  beforeAll(() => {
    base = mkdtempSync(join('/tmp', 'cmd-'));
    writeFileSync(join(base, 'entry.cjs'), DEGRADED_ENTRY);
  });

  afterAll(() => rmSync(base, { recursive: true, force: true }));

  async function degraded(deps: Record<string, unknown>) {
    const tmp = join(base, 'tmp-' + randomUUID());
    mkdirSync(tmp);
    const record = join(base, 'record-' + randomUUID() + '.jsonl');
    const saved = KEYS.map(key => [key, process.env[key]] as const);
    process.env.TMPDIR = tmp;
    process.env.HOME = tmp;
    process.env.CODEMIE_HOME = join(tmp, 'home');
    mkdirSync(process.env.CODEMIE_HOME);
    writeFileSync(join(process.env.CODEMIE_HOME, 'codemie-cli.config.json'), JSON.stringify({
      version: 2, activeProfile: 'a', profiles: { a: { name: 'a', provider: 'ai-run-sso' } },
    }));
    installSwitchHook(tmp);
    process.env.CLAUDE_CONFIG_DIR = join(tmp, 'claude');
    process.env.TEST_RECORD = record;
    process.env.CODEMIE_CLAUDE_SWITCH_SOCKET = '/stale/socket';
    const before = SIGNALS.map(name => process.listenerCount(name));
    const errors: string[] = [];
    const original = console.error;
    console.error = (...parts: unknown[]) => { errors.push(parts.join(' ')); };
    try {
      const { runTerminal } = await import(pathToFileURL(join(REPO_ROOT, 'bin', 'claude-profile-terminal.js')).href);
      const code = await runTerminal(join(base, 'entry.cjs'), ['--profile', 'a'], deps);
      return {
        code, errors, before,
        listeners: SIGNALS.map(name => process.listenerCount(name)),
        dirs: readdirSync(tmp).filter(name => name.startsWith('cm-')),
        runs: existsSync(record) ? readFileSync(record, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [],
      };
    } finally {
      console.error = original;
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
  }

  const assertDegraded = (result: Awaited<ReturnType<typeof degraded>>) => {
    expect(result.errors.filter(line => /Cannot set up profile switching/.test(line))).toHaveLength(1);
    expect(result.dirs).toEqual([]);
    expect(result.listeners).toEqual(result.before);
    expect(result.runs).toEqual([{ socket: null }]);
    expect(result.code).toBe(7);
  };

  it('drops an inherited switch socket variable', async () => {
    const result = await degraded({ mkdtemp: async () => { throw new Error('no space'); } });
    expect(result.runs).toEqual([{ socket: null }]);
  });

  it('starts without switching when the temp dir cannot be made', async () => {
    assertDegraded(await degraded({ mkdtemp: async () => { throw new Error('EACCES'); } }));
  });

  it('starts without switching when listening fails', async () => {
    assertDegraded(await degraded({ listen: async () => { throw new Error('EADDRINUSE'); } }));
  });
});
