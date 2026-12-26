/**
 * A chat CodeMie has no record of cannot be switched in the stream launcher; the terminal launcher's gate is in terminal.test.ts.
 * Run: npx vitest run --project cli tests/integration/claude-profile-switch/ownership.test.ts
 */
import { describe, it, expect, afterEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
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
