/**
 * Terminal launcher: exposes the switch command through a temporary --plugin-dir plugin.
 * Drives the real bin/claude-profile-switch.js with a fake Claude entry (no real Claude, no tmux).
 * Run: npx vitest run --project cli tests/integration/claude-profile-switch/launcher-terminal.test.ts
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { seedSession } from './helpers.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const LAUNCHER = join(REPO_ROOT, 'bin', 'claude-profile-switch.js');
const built = existsSync(join(REPO_ROOT, 'dist', 'utils', 'config.js'));
if (!built) console.warn('launcher-terminal.test.ts skipped: run npm run build first');

type Run = {
  argv: string[];
  env: { CODEMIE_CLAUDE_PROFILE_FORK: string | null; CODEMIE_CLAUDE_PROFILE_SWITCH_CHILD: string | null };
  plugin?: {
    manifest: { name: string };
    skill: string;
    hooks: { hooks: { UserPromptSubmit: Array<{ hooks: Array<{ type: string; command: string; timeout: number }> }> } };
  };
};

const FAKE_ENTRY = `
const { appendFileSync, readFileSync, existsSync, readdirSync } = require('node:fs');
const { createConnection } = require('node:net');
const { join } = require('node:path');
const record = process.env.TEST_RECORD;
const runs = existsSync(record) ? readFileSync(record, 'utf8').split('\\n').filter(Boolean).length : 0;
const argv = process.argv.slice(2);
const entry = { argv, env: {
  CODEMIE_CLAUDE_PROFILE_FORK: process.env.CODEMIE_CLAUDE_PROFILE_FORK ?? null,
  CODEMIE_CLAUDE_PROFILE_SWITCH_CHILD: process.env.CODEMIE_CLAUDE_PROFILE_SWITCH_CHILD ?? null,
} };
if (runs === 0 && argv.includes('--plugin-dir')) {
  const dir = argv[argv.indexOf('--plugin-dir') + 1];
  entry.plugin = {
    manifest: JSON.parse(readFileSync(join(dir, '.claude-plugin', 'plugin.json'), 'utf8')),
    skill: readFileSync(join(dir, 'skills', 'switch-profile', 'SKILL.md'), 'utf8'),
    hooks: existsSync(join(dir, 'hooks', 'hooks.json'))
      ? JSON.parse(readFileSync(join(dir, 'hooks', 'hooks.json'), 'utf8')) : undefined,
  };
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

describe.skipIf(!built || process.platform === 'win32')('terminal launcher temporary plugin', () => {
  let dir: string;
  let record: string;
  let sessionId: string;
  let stdout = '';
  let runs: Run[];
  const saved: Record<string, string | undefined> = {};
  const ttyDescriptors: Array<[NodeJS.ReadStream | NodeJS.WriteStream, PropertyDescriptor | undefined]> = [];

  beforeAll(async () => {
    dir = mkdtempSync(join('/tmp', 'cmt-'));
    record = join(dir, 'record.jsonl');
    sessionId = randomUUID();
    seedSession(dir, sessionId);
    const transcript = join(dir, 'transcript.jsonl');
    writeFileSync(transcript, '{"type":"user"}\n');
    const entry = join(dir, 'entry.cjs');
    writeFileSync(entry, FAKE_ENTRY);
    writeFileSync(join(dir, 'codemie-cli.config.json'), JSON.stringify({
      version: 2, activeProfile: 'a',
      profiles: { a: { name: 'a', provider: 'ollama' }, b: { name: 'b', provider: 'ollama' } },
    }));

    for (const key of ['CODEMIE_HOME', 'CODEMIE_CLAUDE_PROFILE_FORK', 'CODEMIE_CLAUDE_PROFILE_SWITCH_CHILD',
      'CODEMIE_CLAUDE_SWITCH_SOCKET', 'TEST_RECORD', 'TEST_SESSION_ID', 'TEST_TRANSCRIPT']) saved[key] = process.env[key];
    delete process.env.CODEMIE_CLAUDE_PROFILE_FORK; // the test process must not leak the fork var
    delete process.env.CODEMIE_CLAUDE_PROFILE_SWITCH_CHILD;
    process.env.CODEMIE_HOME = dir;
    process.env.TEST_RECORD = record;
    process.env.TEST_SESSION_ID = sessionId;
    process.env.TEST_TRANSCRIPT = transcript;
    for (const stream of [process.stdin, process.stdout]) {
      ttyDescriptors.push([stream, Object.getOwnPropertyDescriptor(stream, 'isTTY')]);
      Object.defineProperty(stream, 'isTTY', { value: true, configurable: true });
    }
    const log = vi.spyOn(console, 'log').mockImplementation((...parts) => { stdout += parts.join(' ') + '\n'; });

    vi.resetModules();
    const { handleClaudeProfileSwitch } = await import(LAUNCHER);
    try {
      expect(await handleClaudeProfileSwitch(entry, ['--profile', 'a', '--model', 'v'])).toBe(true);
    } finally {
      log.mockRestore();
    }
    runs = readFileSync(record, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
  }, 60000);

  afterAll(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    for (const [stream, descriptor] of ttyDescriptors) {
      if (descriptor) Object.defineProperty(stream, 'isTTY', descriptor); else delete (stream as { isTTY?: boolean }).isTTY;
    }
    process.exitCode = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  const pluginDirs = (run: Run) => run.argv.filter(arg => arg === '--plugin-dir');

  it('spawns with --plugin-dir and neither --settings nor --add-dir', () => {
    const first = runs[0];
    expect(first.argv).not.toContain('--settings');
    expect(pluginDirs(first)).toHaveLength(1);
    expect(first.argv).not.toContain('--add-dir');
    expect(first.plugin?.manifest.name).toBe('codemie-cli');
    const skill = first.plugin!.skill;
    expect(skill).toMatch(/^description: .+$/m);
    expect(skill).toContain('argument-hint: "<profile>"');
    expect(skill).toContain('disable-model-invocation: true');
    expect(skill).toContain('If the local switch hook is disabled, report that profile switching is unavailable.');
  });

  it('carries the switch hook in the temporary plugin', () => {
    const [{ hooks }] = runs[0].plugin!.hooks.hooks.UserPromptSubmit;
    expect(hooks).toEqual([{ type: 'command', command: expect.stringContaining('claude-profile-hook.js'), timeout: 10 }]);
  });

  it('announces the command without asking to accept a directory', () => {
    expect(stdout).toContain('To switch profiles, type /codemie-cli:switch-profile');
    expect(stdout.toLowerCase()).not.toContain('accept');
  });

  it('sets the fork var only on forked spawns (recording is meaningful)', () => {
    expect(runs[0].env.CODEMIE_CLAUDE_PROFILE_FORK).toBeNull();
    expect(runs[0].env.CODEMIE_CLAUDE_PROFILE_SWITCH_CHILD).toBe('1');
    expect(typeof runs[1].env.CODEMIE_CLAUDE_PROFILE_FORK).toBe('string');
  });

  it('restarts after the first switch with one plugin dir and fork env', () => {
    const second = runs[1];
    const args = second.argv;
    const forkId = args[args.indexOf('--session-id') + 1];
    expect(args.join(' ')).toContain(`--profile b --resume ${sessionId} --fork-session --session-id ${forkId}`);
    expect(pluginDirs(second)).toHaveLength(1);
    expect(second.env.CODEMIE_CLAUDE_PROFILE_FORK).toBe(forkId);
    expect(second.env.CODEMIE_CLAUDE_PROFILE_SWITCH_CHILD).toBe('1');
  });

  it('restarts without the launch model and profile overrides', () => {
    expect(runs[0].argv).toEqual(expect.arrayContaining(['--profile', 'a', '--model', 'v']));
    const args = runs[1].argv;
    expect(args.filter(arg => ['--model', '-m', 'v', 'a'].includes(arg) || arg.startsWith('--model='))).toEqual([]);
    expect(args.filter(arg => arg === '--profile')).toHaveLength(1);
    expect(args[args.indexOf('--profile') + 1]).toBe('b');
  });

  it('keeps one plugin dir after the second switch and resolves when run 3 exits', () => {
    expect(runs).toHaveLength(3);
    expect(pluginDirs(runs[2])).toHaveLength(1);
  });
});
