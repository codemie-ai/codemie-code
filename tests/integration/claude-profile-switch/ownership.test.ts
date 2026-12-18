/**
 * A chat CodeMie has no record of cannot be switched, in either launcher.
 * Run: npx vitest run --project cli tests/integration/claude-profile-switch/ownership.test.ts
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { built, makeHome, seedSession, startRelay, streamArgs, type Relay } from './helpers.js';

const skip = !built || process.platform === 'win32';
const relays: Relay[] = [];

afterEach(() => {
  for (const relay of relays.splice(0).reverse()) relay.cleanup();
});

/** A stream session whose chat is recorded only when `seed` says so. */
async function session(seed?: (home: string, id: string) => void, env?: Record<string, string>) {
  const { home, entry } = makeHome();
  const id = randomUUID();
  seed?.(home, id);
  const relay = startRelay({ home, entry, args: streamArgs(id), env });
  relays.push(relay);
  await relay.init();
  await relay.say('hello', id); // a switch is only accepted between replies
  return { relay, id, home, entry };
}

async function expectRefused(relay: Relay, id: string, starts = 1) {
  const refused = await relay.say('/codemie:switch-profile b', id);
  expect(refused.is_error).toBe(true);
  expect(refused.errors[0]).toMatch(/no record of this chat/);
  const pid = relay.starts().at(-1)!.pid;
  await relay.say('still there?', id);
  expect(relay.starts()).toHaveLength(starts);
  expect(relay.records().filter((r) => r.line?.type === 'user').at(-1)!.pid).toBe(pid);
  expect(relay.records().some((r) => r.eof || r.signal)).toBe(starts > 1);
}

describe.skipIf(skip)('stream ownership gate', () => {
  it('refuses the slash command for an unrecorded chat and keeps the child', async () => {
    const { relay, id } = await session();
    await expectRefused(relay, id);
  });

  it('refuses switch-profile for an unrecorded chat', async () => {
    const { relay, id, home, entry } = await session();
    const other = startRelay({ home, entry, args: ['switch-profile', id, 'b'] });
    relays.push(other);
    expect(await other.exited).not.toBe(0);
    expect(other.stderr()).toMatch(/no record of this chat/);
    await relay.say('still there?', id);
    expect(relay.starts()).toHaveLength(1);
  });

  it('refuses a chat that only an external resume recorded', async () => {
    const { relay, id } = await session((home, chat) => seedSession(home, chat, 'external-resume'));
    await expectRefused(relay, id);
  });

  it('switches a recorded chat and then switches its recorded fork', async () => {
    const { relay, id } = await session(seedSession);
    expect((await relay.say('/codemie:switch-profile b', id)).is_error).toBe(false);
    expect((await relay.say('/codemie:switch-profile a', id)).is_error).toBe(false);
    expect(relay.starts()).toHaveLength(3);
  });

  it('refuses a switch whose fork CodeMie never records, keeps the old selection and restarts the old profile', async () => {
    const { relay, id, home } = await session(seedSession, { FAKE_RECORD_FORK: '' });
    const refused = await relay.say('/codemie:switch-profile b', id);
    expect(refused.is_error).toBe(true);
    expect(refused.errors[0]).toMatch(/did not record the switched chat/);
    expect(existsSync(join(home, 'claude-profile-switch', id + '.profile'))).toBe(false);
    expect(relay.starts()).toHaveLength(3); // the original, the unrecorded fork, the restart of the original
    expect(relay.starts().at(-1)!.argv.join(' ')).not.toContain('--fork-session');
    expect((await relay.say('still there?', id)).is_error).toBeFalsy();
  });
});

// Asks for a switch over the hook socket and records what the launcher answered.
const TERMINAL_ENTRY = `
const { appendFileSync, existsSync } = require('node:fs');
const { createConnection } = require('node:net');
const note = entry => appendFileSync(process.env.TEST_RECORD, JSON.stringify(entry) + '\\n');
const restarted = existsSync(process.env.TEST_RECORD);
note({ start: true });
if (restarted) process.exit(0);
process.on('message', () => process.exit(0));
const socket = createConnection(process.env.CODEMIE_CLAUDE_SWITCH_SOCKET);
socket.on('connect', () => socket.write(JSON.stringify({
  id: process.env.TEST_SESSION_ID, profile: 'b', transcript: process.env.TEST_TRANSCRIPT,
}) + '\\n'));
socket.on('data', data => note({ reply: JSON.parse(data) }));
socket.on('end', () => setTimeout(() => process.exit(0), 200));
`;

describe.skipIf(skip)('terminal ownership gate', () => {
  const descriptors = [process.stdin, process.stdout]
    .map((stream) => [stream, Object.getOwnPropertyDescriptor(stream, 'isTTY')] as const);

  afterEach(() => {
    for (const [stream, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(stream, 'isTTY', descriptor);
      else delete (stream as { isTTY?: boolean }).isTTY;
    }
    vi.unstubAllEnvs();
    process.exitCode = undefined;
  });

  it('replies with the refusal to the hook and does not restart', async () => {
    const { home, record } = makeHome();
    const entry = join(home, 'terminal.cjs');
    writeFileSync(entry, TERMINAL_ENTRY);
    const transcript = join(home, 'transcript.jsonl');
    writeFileSync(transcript, '{"type":"user"}\n');
    // The plugin the profile's provider loads is installed under HOME, whatever CODEMIE_HOME says.
    mkdirSync(join(home, '.codemie', 'claude-plugin', '.claude-plugin'), { recursive: true });
    writeFileSync(join(home, '.codemie', 'claude-plugin', '.claude-plugin', 'plugin.json'), JSON.stringify({ version: '1.0.37' }));
    const env = { HOME: home, CODEMIE_HOME: home, CLAUDE_CONFIG_DIR: home, TEST_RECORD: record,
      TEST_SESSION_ID: randomUUID(), TEST_TRANSCRIPT: transcript, CODEMIE_CLAUDE_PROFILE_SWITCH_CHILD: '' };
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    for (const [stream] of descriptors) Object.defineProperty(stream, 'isTTY', { value: true, configurable: true });
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const { handleClaudeProfileSwitch } = await import('../../../bin/claude-profile-switch.js');
      expect(await handleClaudeProfileSwitch(entry, ['--profile', 'a'])).toBe(true);
      const entries = readFileSync(record, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
      expect(entries.filter((e) => e.start)).toHaveLength(1);
      expect(entries.find((e) => e.reply)!.reply.reason).toMatch(/no record of this chat/);
    } finally {
      log.mockRestore();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
