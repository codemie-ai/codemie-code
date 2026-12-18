/**
 * Stream-json launcher: handles the `codemie:switch-profile` command itself and translates
 * the native fork id back to the original session id.
 * Drives the real bin/claude-profile-switch.js with a fake Claude entry (no real Claude, no tmux).
 * Run: npx vitest run --project cli tests/integration/claude-profile-switch/launcher-stream.test.ts
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { built, makeHome, seedSession, startRelay, streamArgs, type Frame, type Relay } from './helpers.js';

describe.skipIf(!built || process.platform === 'win32')('stream-json launcher', () => {
  const sessionId = randomUUID();
  let relay: Relay;
  let initializeCommands: Frame[];
  let seen: Frame[];

  // The fake Claude lists the command in `commands` the way Claude with the codemie plugin does, but not in
  // `slash_commands`, so one run covers both the no-duplicate and the add-when-missing paths.
  beforeAll(async () => {
    const { home, entry } = makeHome();
    seedSession(home, sessionId);
    relay = startRelay({ home, entry, args: streamArgs(sessionId), env: { FAKE_PLUGIN_COMMAND: '1', FAKE_RECORD_SESSION: '1' } });
    await relay.init();
    initializeCommands = relay.frames.find(f => f.type === 'control_response')!.response.response.commands;
    await relay.say('hello', sessionId);
    await relay.say('/codemie:switch-profile b', sessionId);
    await relay.say('after switch', sessionId);
    relay.child.stdin!.end();
    expect(await relay.exited).toBe(0);
    seen = relay.records().filter(e => e.line);
  }, 60000);

  afterAll(() => relay?.cleanup());

  it('lists codemie:switch-profile once in commands, though Claude already lists it', () => {
    expect(initializeCommands.filter(c => c.name === 'codemie:switch-profile')).toHaveLength(1);
    expect(initializeCommands.find(c => c.name === 'codemie:switch-profile')!.description).toBe('from the plugin');
  });

  it('adds codemie:switch-profile to slash_commands once when Claude does not list it', () => {
    const inits = relay.frames.filter(f => f.type === 'system' && f.subtype === 'init');
    expect(inits.length).toBeGreaterThan(0);
    for (const frame of inits) {
      expect(frame.slash_commands.filter((n: string) => n === 'codemie:switch-profile')).toHaveLength(1);
    }
  });

  it('handles /codemie:switch-profile b as a local switch and forks the session', () => {
    const switched = relay.results().find(f => f.local_command === 'codemie:switch-profile')!;
    expect(switched.is_error).toBe(false);
    expect(switched.result).toBe('Switched to CodeMie profile b.');
    const starts = relay.starts();
    expect(starts).toHaveLength(2);
    const forkId = starts[1].session;
    expect(forkId).not.toBe(sessionId);
    expect(starts[1].argv.slice(0, 2)).toEqual(['--profile', 'b']);
    expect(starts[1].argv.join(' ')).toContain(`--resume ${sessionId} --fork-session --session-id ${forkId}`);
    // The command itself never reaches Claude.
    expect(seen.some(e => JSON.stringify(e.line).includes('/codemie:switch-profile'))).toBe(false);
  });

  it('translates inbound session ids to the fork id and outbound ones back to the original', () => {
    const [first, second] = relay.starts();
    const forkId = second.session;
    const afterSwitch = seen.filter(e => e.pid === second.pid && e.line.type === 'user');
    expect(afterSwitch).toHaveLength(1);
    expect(afterSwitch[0].line.session_id).toBe(forkId);
    expect(seen.filter(e => e.pid === first.pid && e.line.type === 'user').every(e => e.line.session_id === sessionId)).toBe(true);

    const last = relay.results()[2];
    expect(last.session_id).toBe(sessionId);
    expect(relay.frames.some(f => f.session_id === forkId)).toBe(false);
  });
});

describe.skipIf(!built || process.platform === 'win32')('stream-json launcher with slash commands disabled', () => {
  const cleanups: Array<() => void> = [];
  afterAll(() => cleanups.forEach(clean => clean()));

  async function run(extra: string[], tail: string[] = []) {
    const id = randomUUID();
    const { home, entry } = makeHome();
    seedSession(home, id);
    const relay = startRelay({ home, entry, args: [...streamArgs(id), ...extra, ...tail], env: { FAKE_RECORD_SESSION: '1' } });
    cleanups.push(() => relay.cleanup());
    await relay.init();
    await relay.say('hello', id);
    const result = await relay.say('/codemie:switch-profile b', id);
    relay.child.stdin!.end();
    expect(await relay.exited).toBe(0);
    return { relay, result };
  }

  const commandNames = (relay: Relay): string[] =>
    relay.frames.find(f => f.type === 'control_response')!.response.response.commands.map((c: Frame) => c.name);

  it('does not add or intercept the command, and passes the message to Claude untouched', async () => {
    const { relay, result } = await run(['--disable-slash-commands']);
    expect(commandNames(relay)).toEqual([]);
    expect(relay.frames.filter(f => f.type === 'system').every(f => !f.slash_commands.includes('codemie:switch-profile'))).toBe(true);
    expect(result.local_command).toBeUndefined();
    expect(relay.records().some(e => e.line?.type === 'user' &&
      e.line.message.content[0].text === '/codemie:switch-profile b')).toBe(true);
    expect(relay.starts()).toHaveLength(1);
  }, 30000);

  it('does not count the flag after `--`', async () => {
    const { relay, result } = await run([], ['--', '--disable-slash-commands']);
    expect(result.local_command).toBe('codemie:switch-profile');
    expect(relay.starts()).toHaveLength(2);
    expect(commandNames(relay)).toEqual(['codemie:switch-profile']);
  }, 30000);
});
