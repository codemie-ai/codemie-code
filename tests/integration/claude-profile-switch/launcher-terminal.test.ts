/**
 * Terminal launcher: exposes the switch command through the persistent, hash-named --plugin-dir plugin.
 * Drives the real bin/claude-profile-switch.js with a fake Claude entry (no real Claude, no tmux).
 * Run: npx vitest run --project cli tests/integration/claude-profile-switch/launcher-terminal.test.ts
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn } from 'node:child_process';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { seedSession } from './helpers.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const LAUNCHER = join(REPO_ROOT, 'bin', 'claude-profile-switch.js');
const built = existsSync(join(REPO_ROOT, 'dist', 'utils', 'config.js'));
if (!built) console.warn('launcher-terminal.test.ts skipped: run npm run build first');

const FILES = ['.claude-plugin/plugin.json', 'skills/switch-profile/SKILL.md', 'hooks/hooks.json'];
const NOTICE = /Cannot prepare the profile switch plugin \(.+\)\. Starting without profile switching\./;

type Run = {
  argv: string[];
  socket: string | null;
  env: { CODEMIE_CLAUDE_PROFILE_FORK: string | null; CODEMIE_CLAUDE_PROFILE_SWITCH_CHILD: string | null };
  pluginExists?: boolean;
  plugin?: {
    manifest: { name: string };
    skill: string;
    hooks: { hooks: { UserPromptSubmit: Array<{ hooks: Array<{ type: string; command: string; timeout: number }> }> } };
  };
};

// Every spawn records itself; spawn 1 and 2 ask for a switch, spawn 3 exits. TEST_REMOVE_PLUGIN deletes the
// plugin folder during spawn 1, before the switch is requested.
const FAKE_ENTRY = `
const { appendFileSync, readFileSync, existsSync, rmSync } = require('node:fs');
const { createConnection } = require('node:net');
const { join } = require('node:path');
const record = process.env.TEST_RECORD;
const runs = existsSync(record) ? readFileSync(record, 'utf8').split('\\n').filter(Boolean).length : 0;
const argv = process.argv.slice(2);
const entry = { argv, socket: process.env.CODEMIE_CLAUDE_SWITCH_SOCKET ?? null, env: {
  CODEMIE_CLAUDE_PROFILE_FORK: process.env.CODEMIE_CLAUDE_PROFILE_FORK ?? null,
  CODEMIE_CLAUDE_PROFILE_SWITCH_CHILD: process.env.CODEMIE_CLAUDE_PROFILE_SWITCH_CHILD ?? null,
} };
if (argv.includes('--plugin-dir')) {
  const dir = argv[argv.indexOf('--plugin-dir') + 1];
  entry.pluginExists = existsSync(join(dir, 'hooks', 'hooks.json'));
  if (runs === 0 && entry.pluginExists) {
    entry.plugin = {
      manifest: JSON.parse(readFileSync(join(dir, '.claude-plugin', 'plugin.json'), 'utf8')),
      skill: readFileSync(join(dir, 'skills', 'switch-profile', 'SKILL.md'), 'utf8'),
      hooks: JSON.parse(readFileSync(join(dir, 'hooks', 'hooks.json'), 'utf8')),
    };
    if (process.env.TEST_REMOVE_PLUGIN) rmSync(dir, { recursive: true, force: true });
  }
}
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

describe.skipIf(!built || process.platform === 'win32')('terminal launcher persistent plugin', () => {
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
      profiles: { a: { name: 'a', provider: 'ollama' }, b: { name: 'b', provider: 'ollama' } },
    }));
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
    const child = spawn(process.execPath, [join(base, 'driver.mjs')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout!.on('data', chunk => { stdout += chunk; });
    child.stderr!.on('data', chunk => { stderr += chunk; });
    const code = await new Promise<number | null>(done => child.on('close', done));
    const runs: Run[] = existsSync(record)
      ? readFileSync(record, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
    return { runs, stdout, stderr, code };
  }

  // Node itself may print unrelated warnings to stderr: only the launcher's notice counts.
  const notices = (stderr: string) => stderr.split('\n').filter(line => line.includes('Cannot prepare'));
  const pluginArg = (run: Run) => run.argv[run.argv.indexOf('--plugin-dir') + 1];
  const pluginDirs = (run: Run) => run.argv.filter(arg => arg === '--plugin-dir');
  const snapshot = (dir: string) => [dir, ...FILES.map(file => join(dir, file))]
    .map(path => [path, statSync(path).ino, statSync(path).mtimeMs]);
  const assertWithoutSwitching = (result: Awaited<ReturnType<typeof launch>>) => {
    expect(result.runs).toHaveLength(3);
    for (const run of result.runs) expect(run.argv).not.toContain('--plugin-dir');
    expect(result.stdout).not.toContain('To switch profiles');
    expect(notices(result.stderr)).toHaveLength(1);
    expect(result.stderr).toMatch(NOTICE);
  };

  describe('first launch', () => {
    let home: string;
    let result: Awaited<ReturnType<typeof launch>>;
    let runs: Run[];

    beforeAll(async () => {
      home = makeHome();
      result = await launch(home);
      runs = result.runs;
    }, 60000);

    it('spawns with one plugin dir under <CODEMIE_HOME>/claude-switch-plugin/<hash>, no --settings or --add-dir', () => {
      expect(runs).toHaveLength(3);
      const first = runs[0];
      expect(first.argv).not.toContain('--settings');
      expect(first.argv).not.toContain('--add-dir');
      expect(pluginDirs(first)).toHaveLength(1);
      expect(pluginArg(first)).toMatch(new RegExp('^' + join(home, 'claude-switch-plugin') + '/[0-9a-f]{16}$'));
      expect(first.plugin?.manifest.name).toBe('codemie-cli');
      const skill = first.plugin!.skill;
      expect(skill).toMatch(/^description: .+$/m);
      expect(skill).toContain('argument-hint: "<profile>"');
      expect(skill).toContain('disable-model-invocation: true');
      expect(skill).toContain('If the local switch hook is disabled, report that profile switching is unavailable.');
    });

    it('carries the switch hook in the plugin', () => {
      const [{ hooks }] = runs[0].plugin!.hooks.hooks.UserPromptSubmit;
      expect(hooks).toEqual([{ type: 'command', command: expect.stringContaining('claude-profile-hook.js'), timeout: 10 }]);
    });

    it('announces the command without asking to accept a directory', () => {
      expect(result.stdout).toContain('To switch profiles, type /codemie-cli:switch-profile');
      expect(result.stdout.toLowerCase()).not.toContain('accept');
      expect(notices(result.stderr)).toEqual([]);
    });

    it('writes no plugin under the temp dir and removes the socket dir on exit, keeping the plugin folder', () => {
      const socketDir = dirname(runs[0].socket!);
      expect(socketDir.startsWith(tmpdir())).toBe(true);
      expect(pluginArg(runs[0]).startsWith(socketDir)).toBe(false);
      expect(readdirSync(socketDir.slice(0, socketDir.lastIndexOf('/'))).filter(name => name === basename(socketDir))).toEqual([]);
      expect(existsSync(socketDir)).toBe(false);
      expect(existsSync(pluginArg(runs[0]))).toBe(true);
      expect(readdirSync(join(home, 'claude-switch-plugin'))).toEqual([basename(pluginArg(runs[0]))]);
    });

    it('sets the fork var only on forked spawns (recording is meaningful)', () => {
      expect(runs[0].env.CODEMIE_CLAUDE_PROFILE_FORK).toBeNull();
      expect(runs[0].env.CODEMIE_CLAUDE_PROFILE_SWITCH_CHILD).toBe('1');
      expect(typeof runs[1].env.CODEMIE_CLAUDE_PROFILE_FORK).toBe('string');
    });

    it('restarts after the first switch with one plugin dir and fork env', () => {
      const second = runs[1];
      const forkId = second.argv[second.argv.indexOf('--session-id') + 1];
      expect(second.argv.join(' ')).toMatch(new RegExp(`--profile b --resume [0-9a-f-]{36} --fork-session --session-id ${forkId}`));
      expect(pluginDirs(second)).toHaveLength(1);
      expect(pluginArg(second)).toBe(pluginArg(runs[0]));
      expect(second.env.CODEMIE_CLAUDE_PROFILE_FORK).toBe(forkId);
    });

    it('restarts without the launch model and profile overrides', () => {
      expect(runs[0].argv).toEqual(expect.arrayContaining(['--profile', 'a', '--model', 'v']));
      const args = runs[1].argv;
      expect(args.filter(arg => ['--model', '-m', 'v', 'a'].includes(arg) || arg.startsWith('--model='))).toEqual([]);
      expect(args[args.indexOf('--profile') + 1]).toBe('b');
    });

    it('keeps one plugin dir after the second switch and resolves when run 3 exits', () => {
      expect(pluginDirs(runs[2])).toHaveLength(1);
      expect(pluginArg(runs[2])).toBe(pluginArg(runs[0]));
    });
  });

  it('writes nothing on a second launch', async () => {
    const home = makeHome();
    const first = await launch(home);
    const dir = pluginArg(first.runs[0]);
    const before = snapshot(dir);
    const second = await launch(home);
    expect(pluginArg(second.runs[0])).toBe(dir);
    expect(snapshot(dir)).toEqual(before);
  }, 60000);

  it('gives a launch through another node binary its own folder and leaves the first untouched', async () => {
    const home = makeHome();
    const first = await launch(home);
    const dir = pluginArg(first.runs[0]);
    const before = snapshot(dir);
    const link = join(base, 'node-link' + counter);
    symlinkSync(process.execPath, link);
    const second = await launch(home, { execPath: link });
    expect(pluginArg(second.runs[0])).not.toBe(dir);
    expect(notices(second.stderr)).toEqual([]);
    expect(snapshot(dir)).toEqual(before);
    expect(readdirSync(join(home, 'claude-switch-plugin'))).toHaveLength(2);
  }, 60000);

  it('starts without switching, with one notice, when a file takes the place of the plugin root', async () => {
    const home = makeHome();
    writeFileSync(join(home, 'claude-switch-plugin'), 'x');
    assertWithoutSwitching(await launch(home));
  }, 60000);

  it.skipIf(process.getuid?.() === 0)('starts without switching, with one notice, when the plugin root cannot be written', async () => {
    const home = makeHome();
    mkdirSync(join(home, 'sessions'));
    chmodSync(home, 0o500);
    try {
      assertWithoutSwitching(await launch(home));
      expect(existsSync(join(home, 'claude-switch-plugin'))).toBe(false);
    } finally {
      chmodSync(home, 0o700);
    }
  }, 60000);

  it('starts without switching when the plugin root is a symlink', async () => {
    const home = makeHome();
    const elsewhere = join(home, 'elsewhere');
    mkdirSync(elsewhere, { mode: 0o700 });
    symlinkSync(elsewhere, join(home, 'claude-switch-plugin'));
    assertWithoutSwitching(await launch(home));
    expect(readdirSync(elsewhere)).toEqual([]);
  }, 60000);

  it('starts without switching when the content folder exists but is empty', async () => {
    const learn = await launch(makeHome());
    const home = makeHome();
    const root = join(home, 'claude-switch-plugin');
    mkdirSync(join(root, basename(pluginArg(learn.runs[0]))), { recursive: true, mode: 0o700 });
    assertWithoutSwitching(await launch(home));
    expect(readdirSync(join(root, basename(pluginArg(learn.runs[0]))))).toEqual([]);
  }, 60000);

  it('recreates a content folder that disappeared between spawns before the respawn', async () => {
    const home = makeHome();
    const { runs, stderr } = await launch(home, { env: { TEST_REMOVE_PLUGIN: '1' } });
    expect(notices(stderr)).toEqual([]);
    expect(runs).toHaveLength(3);
    expect(runs[1].pluginExists).toBe(true);
    expect(pluginArg(runs[1])).toBe(pluginArg(runs[0]));
  }, 60000);

  it('lets two simultaneous launches both succeed with one intact folder', async () => {
    const home = makeHome();
    const [one, two] = await Promise.all([launch(home), launch(home)]);
    for (const result of [one, two]) {
      expect(result.runs).toHaveLength(3);
      expect(notices(result.stderr)).toEqual([]);
      expect(pluginArg(result.runs[0])).toBe(pluginArg(one.runs[0]));
      expect(result.runs[0].plugin?.manifest.name).toBe('codemie-cli');
    }
    const root = join(home, 'claude-switch-plugin');
    expect(readdirSync(root)).toEqual([basename(pluginArg(one.runs[0]))]);
    for (const file of FILES) expect(existsSync(join(pluginArg(one.runs[0]), file))).toBe(true);
  }, 60000);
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
    process.env.CLAUDE_CONFIG_DIR = join(tmp, 'claude');
    process.env.TEST_RECORD = record;
    process.env.CODEMIE_CLAUDE_SWITCH_SOCKET = '/stale/socket';
    const before = SIGNALS.map(name => process.listenerCount(name));
    const errors: string[] = [];
    const original = console.error;
    console.error = (...parts: unknown[]) => { errors.push(parts.join(' ')); };
    try {
      const { runTerminal } = await import(pathToFileURL(join(REPO_ROOT, 'bin', 'claude-profile-terminal.js')).href);
      const code = await runTerminal(join(base, 'entry.cjs'), [], deps);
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
