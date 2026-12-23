/**
 * Terminal launcher: opens the switch socket and restarts Claude (the command itself comes from the codemie plugin),
 * refuses targets that cannot load the plugin or chats CodeMie did not record, leaves a terminal interrupt to the
 * foreground group, and starts without switching when the socket setup fails. Drives the real
 * bin/claude-profile-switch.js with a fake Claude entry (no real Claude, no tmux): spawned, or runTerminal in-process
 * for the signal and degrade cases, whose handlers are called directly so no signal reaches the Vitest process.
 * Run: npx vitest run --project cli tests/integration/claude-profile-switch/terminal.test.ts
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import {
  MIN_SWITCH_PLUGIN_VERSION, PLUGIN_LOADING_PROVIDERS, installedPluginSupportsSwitching, providerLoadsPlugin,
} from '../../../bin/claude-profile-terminal.js';
import {
  built, makeHome, runTerminalInProcess, seedSession, startTerminal, until, type Terminal,
} from './helpers.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const PROVIDERS = ['sso', 'jwt', 'anthropic-subscription', 'bedrock', 'ollama', 'moonshot-subscription'];
const skip = !built || process.platform === 'win32';
const homes: string[] = [];
const terminals: Terminal[] = [];

afterEach(() => {
  for (const terminal of terminals.splice(0)) terminal.cleanup();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

/** A home with the given profiles ({ name: provider }) and, unless `plugin` is false, the installed plugin marker. */
function home(profiles?: Record<string, string>, plugin = true) {
  const made = makeHome({ profiles, plugin });
  homes.push(made.home);
  return made.home;
}

function terminal(...args: Parameters<typeof startTerminal>): Terminal {
  const started = startTerminal(...args);
  terminals.push(started);
  return started;
}

// A template installs the codemie plugin when it spreads defaultAgentHooks or calls an installer itself.
function reachesInstall(provider: string): boolean {
  const source = readFileSync(
    join(REPO_ROOT, 'src', 'providers', 'plugins', provider, provider + '.template.ts'), 'utf8');
  return /agentHooks:\s*defaultAgentHooks\b/.test(source) || /\.install\(\)/.test(source);
}

describe('plugin-loading providers', () => {
  it('lists exactly the providers whose templates reach install()', () => {
    const reaching = PROVIDERS.filter(reachesInstall).sort();
    expect(reaching).toEqual([...PLUGIN_LOADING_PROVIDERS].sort());
    for (const provider of PROVIDERS) expect(providerLoadsPlugin(provider)).toBe(reaching.includes(provider));
    expect(providerLoadsPlugin(undefined)).toBe(false);
  });

  it('knows the names profiles store for the SSO and JWT providers', () => {
    expect(providerLoadsPlugin('ai-run-sso')).toBe(true);
    expect(providerLoadsPlugin('bearer-auth')).toBe(true);
    expect(providerLoadsPlugin('litellm')).toBe(false);
  });

  it('finds the installed plugin that answers the switch command', () => {
    const dir = mkdtempSync(join('/tmp', 'cmg-'));
    const manifest = join(dir, '.codemie', 'claude-plugin', '.claude-plugin', 'plugin.json');
    try {
      expect(MIN_SWITCH_PLUGIN_VERSION).toBe('1.0.37');
      expect(installedPluginSupportsSwitching(dir)).toBe(false);
      mkdirSync(dirname(manifest), { recursive: true });
      const supports = (content: string) => { writeFileSync(manifest, content); return installedPluginSupportsSwitching(dir); };
      expect(supports(JSON.stringify({ name: 'codemie', version: '1.0.36' }))).toBe(false);
      expect(supports(JSON.stringify({ name: 'codemie', version: '1.0.37' }))).toBe(true);
      expect(supports(JSON.stringify({ name: 'codemie', version: '1.1.0' }))).toBe(true);
      expect(supports(JSON.stringify({ name: 'codemie', version: '1.0.100' }))).toBe(true);
      expect(supports('not json')).toBe(false);
      expect(supports(JSON.stringify({ name: 'codemie' }))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

type Run = {
  argv: string[];
  socket: string | null;
  env: { CODEMIE_CLAUDE_PROFILE_FORK: string | null; CODEMIE_CLAUDE_PROFILE_SWITCH_CHILD: string | null };
};

// Every spawn records itself; spawn 1 and 2 ask for a switch, spawn 3 exits.
const SWITCHING_ENTRY = `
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

describe.skipIf(skip)('terminal launcher', () => {
  describe('first launch', () => {
    let dir: string;
    let result: Terminal;
    let runs: Run[];

    // One launch for all the cases, so its home outlives each of them.
    beforeAll(async () => {
      dir = makeHome({ plugin: true }).home;
      const sessionId = randomUUID();
      seedSession(dir, sessionId);
      const transcript = join(dir, 'transcript.jsonl');
      writeFileSync(transcript, '{"type":"user"}\n');
      result = startTerminal({
        home: dir, script: SWITCHING_ENTRY, args: ['--profile', 'a', '--model', 'v'],
        env: { TEST_SESSION_ID: sessionId, TEST_TRANSCRIPT: transcript },
      });
      await result.exited;
      runs = result.records() as Run[];
    }, 60000);

    afterAll(() => {
      result?.cleanup();
      rmSync(dir, { recursive: true, force: true });
    });

    it('passes no --plugin-dir, --settings or --add-dir: the codemie plugin delivers the command', () => {
      expect(runs).toHaveLength(3);
      for (const run of runs) {
        for (const flag of ['--plugin-dir', '--settings', '--add-dir']) expect(run.argv).not.toContain(flag);
      }
    });

    it('announces the command once without asking to accept a directory', () => {
      const stdout = result.stdout();
      expect(stdout).toContain('/codemie:switch-profile');
      expect(stdout).not.toContain('codemie-cli:switch-profile');
      expect(stdout.match(/type \/codemie:switch-profile/g)).toHaveLength(1);
      expect(stdout.toLowerCase()).not.toContain('accept');
    });

    it('removes the socket dir on exit', () => {
      const socketDir = dirname(runs[0].socket!);
      expect(socketDir.startsWith(tmpdir())).toBe(true);
      expect(existsSync(socketDir)).toBe(false);
      expect(existsSync(join(dir, 'claude-switch-plugin'))).toBe(false);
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

// Records its start and every signal; exits 7 after a short while, or at once on SIGTERM. The start record comes last:
// a test treats it as "ready for signals", so the handlers must already be installed or an early signal kills it unrecorded.
const SIGNAL_ENTRY = `
const { appendFileSync } = require('node:fs');
const note = entry => appendFileSync(process.env.TEST_RECORD, JSON.stringify(entry) + '\\n');
process.on('SIGINT', () => note({ signal: 'SIGINT' }));
process.on('SIGTERM', () => { note({ signal: 'SIGTERM' }); process.exit(0); });
setTimeout(() => process.exit(7), 600);
note({ start: true });
`;

describe.skipIf(skip)('terminal launcher signals', () => {
  const run = (withHook: boolean, options: Omit<Parameters<typeof runTerminalInProcess>[0], 'home' | 'script'>) =>
    runTerminalInProcess({ home: home({ a: 'ai-run-sso' }, withHook), script: SIGNAL_ENTRY, ...options });
  const started = (records: () => unknown[]) => until(() => records().length > 0, 'the child to start');

  it('cancels the pending launch when a signal arrives while the switch socket is set up', async () => {
    const result = await run(true, {
      deps: { listen: async () => undefined },
      during: async ({ handlers }) => { handlers().SIGINT('SIGINT'); },
    });
    expect(result.records).toEqual([]);
    expect(result.code).toBe(130);
    expect(result.dirs).toEqual([]);
  });

  it('does not forward a terminal interrupt: the foreground group already delivers it', async () => {
    const result = await run(false, {
      during: async ({ handlers, records }) => { await started(records); handlers().SIGINT('SIGINT'); },
    });
    expect(result.records).toEqual([{ start: true }]);
    expect(result.code).toBe(7);
  });

  it('still forwards a termination signal to the child', async () => {
    const result = await run(false, {
      during: async ({ handlers, records }) => { await started(records); handlers().SIGTERM('SIGTERM'); },
    });
    expect(result.records).toEqual([{ start: true }, { signal: 'SIGTERM' }]);
  });
});

// Records the socket it was given, then exits 7.
const DEGRADED_ENTRY = `
const { appendFileSync } = require('node:fs');
appendFileSync(process.env.TEST_RECORD, JSON.stringify({ socket: process.env.CODEMIE_CLAUDE_SWITCH_SOCKET ?? null }) + '\\n');
process.exit(7);
`;

describe.skipIf(skip)('terminal launcher without a switch socket', () => {
  // Failures of the socket setup are injected through the deps seam of runTerminal.
  const degraded = (deps: Record<string, unknown>) =>
    runTerminalInProcess({ home: home({ a: 'ai-run-sso' }), script: DEGRADED_ENTRY, deps, staleSocket: true });

  const assertDegraded = (result: Awaited<ReturnType<typeof degraded>>) => {
    expect(result.errors.filter(line => /Cannot set up profile switching/.test(line))).toHaveLength(1);
    expect(result.dirs).toEqual([]);
    expect(result.listeners).toEqual(result.before);
    expect(result.records).toEqual([{ socket: null }]);
    expect(result.code).toBe(7);
  };

  it('drops an inherited switch socket variable', async () => {
    const result = await degraded({ mkdtemp: async () => { throw new Error('no space'); } });
    expect(result.records).toEqual([{ socket: null }]);
  });

  it('starts without switching when the temp dir cannot be made', async () => {
    assertDegraded(await degraded({ mkdtemp: async () => { throw new Error('EACCES'); } }));
  });

  it('starts without switching when listening fails', async () => {
    assertDegraded(await degraded({ listen: async () => { throw new Error('EADDRINUSE'); } }));
  });
});

// Asks for a switch to profile b and records the server's answer, then exits.
const ASKING_ENTRY = `
const { appendFileSync } = require('node:fs');
const { createConnection } = require('node:net');
const note = entry => appendFileSync(process.env.TEST_RECORD, JSON.stringify(entry) + '\\n');
const socketPath = process.env.CODEMIE_CLAUDE_SWITCH_SOCKET;
if (!socketPath) { note({ socket: null }); process.exit(0); }
const socket = createConnection(socketPath);
let answer = '';
socket.on('connect', () => socket.write(JSON.stringify({
  id: process.env.TEST_SESSION_ID || 'x', profile: 'b', transcript: process.env.TEST_TRANSCRIPT || '/none',
}) + '\\n'));
socket.on('data', chunk => { answer += chunk; });
socket.on('close', () => { note({ socket: socketPath, answer }); process.exit(0); });
setTimeout(() => process.exit(4), 15000);
`;

describe.skipIf(skip)('terminal launcher provider gate', () => {
  async function launch(profiles: Record<string, string>, options: { plugin: boolean; args?: string[] }) {
    const launched = terminal({ home: home(profiles, options.plugin), script: ASKING_ENTRY, args: options.args });
    await launched.exited;
    return { runs: launched.records(), stdout: launched.stdout() };
  }

  const refusal = (detail: string) =>
    'Cannot switch to profile "b" (' + detail + '): it would not load the codemie plugin, ' +
    'so switching back from that session would be impossible. ' +
    'Working providers: ' + PLUGIN_LOADING_PROVIDERS.join(', ') + '.';

  it('refuses a target profile whose provider does not load the codemie plugin', async () => {
    const { runs } = await launch({ a: 'ai-run-sso', b: 'bedrock' }, { plugin: true });
    expect(runs).toHaveLength(1);
    expect(JSON.parse(runs[0].answer).reason).toBe(refusal('provider "bedrock"'));
  }, 60000);

  it('refuses a target profile with no provider set, with the same wording', async () => {
    const { runs } = await launch({ a: 'ai-run-sso', b: '' }, { plugin: true });
    expect(runs).toHaveLength(1);
    expect(JSON.parse(runs[0].answer).reason).toBe(refusal('no provider set'));
  }, 60000);

  it('gives no socket and no hint without the installed script', async () => {
    const { runs, stdout } = await launch({ a: 'ai-run-sso', b: 'ai-run-sso' }, { plugin: false });
    expect(runs).toEqual([{ socket: null }]);
    expect(stdout).not.toContain('/codemie:switch-profile');
  }, 60000);

  it('gives no socket and no hint when the launch profile is on a non-loading provider', async () => {
    const named = await launch({ a: 'ai-run-sso', b: 'bedrock' }, { plugin: true, args: ['--profile', 'b'] });
    expect(named.runs).toEqual([{ socket: null }]);
    expect(named.stdout).not.toContain('/codemie:switch-profile');
    const active = await launch({ a: 'ollama', b: 'ai-run-sso' }, { plugin: true });
    expect(active.runs).toEqual([{ socket: null }]);
    expect(active.stdout).not.toContain('/codemie:switch-profile');
  }, 60000);

  it('sets the socket and prints the hint for a loading provider with the script present', async () => {
    for (const args of [undefined, ['--profile', 'b']]) {
      const { runs, stdout } = await launch({ a: 'ai-run-sso', b: 'bearer-auth' }, { plugin: true, args });
      expect(typeof runs[0].socket).toBe('string');
      expect(stdout).toContain('type /codemie:switch-profile');
    }
  }, 60000);

  it('forwards SIGTERM to the child on a launch that cannot switch', async () => {
    const launched = terminal({
      home: home({ a: 'ai-run-sso' }, false),
      script: `
const fs = require('node:fs');
process.on('SIGTERM', () => { fs.writeFileSync(process.env.TEST_RECORD + '.term', 'got'); process.exit(0); });
fs.writeFileSync(process.env.TEST_RECORD + '.ready', '1');
setTimeout(() => process.exit(3), 20000);
`,
    });
    await until(() => existsSync(launched.record + '.ready'), 'the child to be ready');
    launched.child.kill('SIGTERM');
    await launched.exited;
    expect(existsSync(launched.record + '.term')).toBe(true);
  }, 60000);
});

describe.skipIf(skip)('terminal ownership gate', () => {
  it('replies with the refusal to the hook and does not restart', async () => {
    const dir = home();
    const transcript = join(dir, 'transcript.jsonl');
    writeFileSync(transcript, '{"type":"user"}\n');
    const launched = terminal({
      home: dir, script: ASKING_ENTRY, args: ['--profile', 'a'],
      env: { TEST_SESSION_ID: randomUUID(), TEST_TRANSCRIPT: transcript },
    });
    await launched.exited;
    const runs = launched.records();
    expect(runs).toHaveLength(1); // no restart: a switch would have started a second child
    expect(JSON.parse(runs[0].answer).reason).toMatch(/no record of this chat/);
  });
});
