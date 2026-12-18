/**
 * Stream-json launcher: handles the `codemie:switch-profile` command itself and translates
 * the native fork id back to the original session id.
 * Drives the real bin/claude-profile-switch.js with a fake Claude entry (no real Claude, no tmux).
 * Run: npx vitest run --project cli tests/integration/claude-profile-switch/launcher-stream.test.ts
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const LAUNCHER = join(REPO_ROOT, 'bin', 'claude-profile-switch.js');
const built = existsSync(join(REPO_ROOT, 'dist', 'utils', 'config.js'));
if (!built) console.warn('launcher-stream.test.ts skipped: run npm run build first');

type Frame = Record<string, any>;
type Seen = { run: number; session: string; line: Frame };

// Run N answers `initialize`, announces system/init with its own --session-id, and answers
// every user message with a result. Everything it reads from stdin goes to the record file.
const FAKE_ENTRY = `
const { appendFileSync, readFileSync, existsSync } = require('node:fs');
const { createInterface } = require('node:readline');
const record = process.env.TEST_RECORD;
const run = existsSync(record) ? readFileSync(record, 'utf8').split('\\n').filter(Boolean).filter(l => JSON.parse(l).start).length : 0;
const argv = process.argv.slice(2);
const session = argv[argv.indexOf('--session-id') + 1];
const { mkdirSync, writeFileSync } = require('node:fs');
mkdirSync(process.env.CODEMIE_HOME + '/sessions', { recursive: true });
writeFileSync(process.env.CODEMIE_HOME + '/sessions/fake-' + session + '.json',
  JSON.stringify({ sessionId: 'fake-' + session, agentName: 'claude', correlation: { agentSessionId: session } }));
appendFileSync(record, JSON.stringify({ start: true, run, session, argv }) + '\\n');
const out = frame => process.stdout.write(JSON.stringify(frame) + '\\n');
out({ type: 'system', subtype: 'init', session_id: session, slash_commands: ['compact'] });
createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', line => {
  const message = JSON.parse(line);
  appendFileSync(record, JSON.stringify({ run, session, line: message }) + '\\n');
  if (message.type === 'control_request') {
    out({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id,
      response: { commands: [{ name: 'compact', description: 'x', argumentHint: '' },
        { name: 'codemie:switch-profile', description: 'from the plugin', argumentHint: '<profile>' }] } } });
  } else if (message.type === 'user') {
    out({ type: 'result', subtype: 'success', session_id: session, result: 'ok' });
  }
}).on('close', () => process.exit(0));
`;

describe.skipIf(!built || process.platform === 'win32')('stream-json launcher', () => {
  let dir: string;
  let record: string;
  let sessionId: string;
  let stdin: PassThrough;
  let outbound: Frame[] = [];
  let seen: Seen[];
  let stdoutPartial = '';
  let initializeCommands: Frame[];
  const saved: Record<string, string | undefined> = {};
  const descriptors: Array<[string, PropertyDescriptor | undefined]> = [];

  const until = async (predicate: () => boolean, what: string) => {
    for (let i = 0; i < 400; i += 1) {
      if (predicate()) return;
      await new Promise(r => setTimeout(r, 25));
    }
    throw new Error('timed out waiting for ' + what);
  };
  const send = (frame: Frame) => stdin.write(JSON.stringify(frame) + '\n');
  const userMessage = (text: string, session: string) => ({
    type: 'user', session_id: session, parent_tool_use_id: null,
    message: { role: 'user', content: [{ type: 'text', text }] },
  });
  const results = () => outbound.filter(f => f.type === 'result');

  beforeAll(async () => {
    dir = mkdtempSync(join('/tmp', 'cms-'));
    record = join(dir, 'record.jsonl');
    sessionId = randomUUID();
    const entry = join(dir, 'entry.cjs');
    writeFileSync(entry, FAKE_ENTRY);
    writeFileSync(join(dir, 'codemie-cli.config.json'), JSON.stringify({
      version: 2, activeProfile: 'a',
      profiles: { a: { name: 'a', provider: 'ollama' }, b: { name: 'b', provider: 'ollama' } },
    }));

    for (const key of ['CODEMIE_HOME', 'CODEMIE_CLAUDE_PROFILE_FORK', 'CODEMIE_CLAUDE_PROFILE_SWITCH_CHILD', 'TEST_RECORD']) {
      saved[key] = process.env[key];
    }
    delete process.env.CODEMIE_CLAUDE_PROFILE_FORK;
    delete process.env.CODEMIE_CLAUDE_PROFILE_SWITCH_CHILD;
    process.env.CODEMIE_HOME = dir;
    process.env.TEST_RECORD = record;

    // Feed the launcher through a fake stdin and capture what it writes to stdout.
    stdin = new PassThrough();
    descriptors.push(['stdin', Object.getOwnPropertyDescriptor(process, 'stdin')]);
    Object.defineProperty(process, 'stdin', { value: stdin, configurable: true });
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      stdoutPartial += chunk.toString();
      const lines = stdoutPartial.split('\n');
      stdoutPartial = lines.pop() ?? '';
      for (const line of lines) {
        try { outbound.push(JSON.parse(line)); } catch { /* not a protocol frame */ }
      }
      return true;
    }) as typeof process.stdout.write);

    vi.resetModules();
    const { handleClaudeProfileSwitch } = await import(LAUNCHER);
    const args = ['--input-format', 'stream-json', '--output-format', 'stream-json', '--session-id', sessionId];
    const launcher = handleClaudeProfileSwitch(entry, args) as Promise<boolean>;
    try {
      send({ type: 'control_request', request_id: 'init-1', request: { subtype: 'initialize' } });
      await until(() => outbound.some(f => f.type === 'control_response'), 'initialize response');
      initializeCommands = outbound.find(f => f.type === 'control_response')!.response.response.commands;

      send(userMessage('hello', sessionId));
      await until(() => results().length === 1, 'first result');

      send(userMessage('/codemie:switch-profile b', sessionId));
      await until(() => results().length === 2, 'switch result');

      send(userMessage('after switch', sessionId));
      await until(() => results().length === 3, 'result after switch');
      stdin.end();
      expect(await launcher).toBe(true);
    } finally {
      write.mockRestore();
    }
    seen = readFileSync(record, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(e => !e.start);
  }, 60000);

  afterAll(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    for (const [name, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(process, name, descriptor);
    }
    process.exitCode = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  // The fake Claude lists the command in `commands` the way Claude with the codemie plugin does, but not in
  // `slash_commands`, so one run covers both the no-duplicate and the add-when-missing paths.
  it('lists codemie:switch-profile once in commands, though Claude already lists it', () => {
    expect(initializeCommands.filter(c => c.name === 'codemie:switch-profile')).toHaveLength(1);
    expect(initializeCommands.find(c => c.name === 'codemie:switch-profile')!.description).toBe('from the plugin');
  });

  it('adds codemie:switch-profile to slash_commands once when Claude does not list it', () => {
    const inits = outbound.filter(f => f.type === 'system' && f.subtype === 'init');
    expect(inits.length).toBeGreaterThan(0);
    for (const frame of inits) {
      expect(frame.slash_commands.filter((n: string) => n === 'codemie:switch-profile')).toHaveLength(1);
    }
  });

  it('handles /codemie:switch-profile b as a local switch and forks the session', () => {
    const switched = results().find(f => f.local_command === 'codemie:switch-profile')!;
    expect(switched.is_error).toBe(false);
    expect(switched.result).toBe('Switched to CodeMie profile b.');
    const starts = readFileSync(record, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(e => e.start);
    expect(starts).toHaveLength(2);
    const forkId = starts[1].session;
    expect(forkId).not.toBe(sessionId);
    expect(starts[1].argv.slice(0, 2)).toEqual(['--profile', 'b']);
    expect(starts[1].argv.join(' ')).toContain(`--resume ${sessionId} --fork-session --session-id ${forkId}`);
    // The command itself never reaches Claude.
    expect(seen.some(e => JSON.stringify(e.line).includes('/codemie:switch-profile'))).toBe(false);
  });

  it('translates inbound session ids to the fork id and outbound ones back to the original', () => {
    const forkId = seen.find(e => e.run === 1)!.session;
    const afterSwitch = seen.filter(e => e.run === 1 && e.line.type === 'user');
    expect(afterSwitch).toHaveLength(1);
    expect(afterSwitch[0].line.session_id).toBe(forkId);
    expect(seen.filter(e => e.run === 0 && e.line.type === 'user').every(e => e.line.session_id === sessionId)).toBe(true);

    const last = results()[2];
    expect(last.session_id).toBe(sessionId);
    expect(outbound.some(f => f.session_id === forkId)).toBe(false);
  });
});
