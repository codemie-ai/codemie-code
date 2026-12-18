/**
 * The stream relay passes signals to its child and never starts a new one once it is shutting down.
 * Signals go only to the launcher's own process or group, never to the Vitest process.
 * Run: npx vitest run --project cli tests/integration/claude-profile-switch/signals.test.ts
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { built, makeHome, seedSession, startRelay, streamArgs, until, type Frame, type Relay } from './helpers.js';

const skip = !built || process.platform === 'win32';
const relays: Relay[] = [];

afterEach(() => {
  for (const relay of relays.splice(0)) relay.cleanup();
});

/** A launcher over a recorded chat, so that switches are accepted. */
function launch(env: Record<string, string> = {}) {
  const { home, entry } = makeHome();
  const id = randomUUID();
  seedSession(home, id);
  const relay = startRelay({ home, entry, args: streamArgs(id), env: { FAKE_RECORD_SESSION: '1', ...env } });
  relays.push(relay);
  return { relay, id };
}

/** The same, initialized and with one completed turn. */
async function ready(env?: Record<string, string>) {
  const run = launch(env);
  await run.relay.init();
  await run.relay.say('hello', run.id);
  return run;
}

const alive = (pid: number) => { try { return process.kill(pid, 0); } catch { return false; } };
const pause = () => new Promise((r) => setTimeout(r, 300));
const signals = (relay: Relay) => relay.records().filter((r) => r.signal);
const seen = (relay: Relay, what: (r: Frame) => boolean) => until(() => relay.records().some(what), 'record: ' + relay.stderr());

function startSwitch(relay: Relay, id: string) {
  relay.send({ type: 'user', session_id: id, parent_tool_use_id: null,
    message: { role: 'user', content: '/codemie-switch-profile b' } });
}

describe.skipIf(skip)('SIGINT pass-through', () => {
  it.each(['process', 'group'])('reaches the child once when sent to the relay %s', async (target) => {
    const { relay, id } = await ready();
    process.kill(target === 'group' ? -relay.child.pid! : relay.child.pid!, 'SIGINT');
    await seen(relay, (r) => r.signal);
    await relay.say('again', id);
    await pause();
    expect(signals(relay).map((r) => r.signal)).toEqual(['SIGINT']);
  });

  it('reaches the child that replaced the first one', async () => {
    const { relay, id } = await ready();
    expect((await relay.say('/codemie-switch-profile b', id)).is_error).toBe(false);
    relay.child.kill('SIGINT');
    await seen(relay, (r) => r.signal);
    expect(signals(relay).map((r) => [r.pid, r.signal])).toEqual([[relay.starts()[1].pid, 'SIGINT']]);
  });

  it('reaches a child that has not produced output yet, so one interrupt cancels startup', async () => {
    const { relay, id } = launch({ FAKE_INIT_DELAY: '1500' });
    const initialized = relay.init();
    await seen(relay, (r) => r.start);
    relay.child.kill('SIGINT');
    await seen(relay, (r) => r.signal);
    await initialized;
    await relay.say('hello', id);
    expect(signals(relay).map((r) => r.signal)).toEqual(['SIGINT']);
  });

  it('is not forwarded during a switch, which still completes', async () => {
    const { relay, id } = await ready({ FAKE_EXIT_DELAY: '1000' });
    startSwitch(relay, id);
    await seen(relay, (r) => r.eof);
    relay.child.kill('SIGINT');
    await until(() => relay.results().length === 2, 'switch result: ' + relay.stderr());
    expect(relay.results()[1].is_error).toBe(false);
    expect(signals(relay)).toEqual([]);
  });
});

describe.skipIf(skip)('shutdown signals', () => {
  it('starts nothing new after SIGTERM while the old child is exiting', async () => {
    const { relay, id } = await ready({ FAKE_EXIT_DELAY: '1000' });
    startSwitch(relay, id);
    await seen(relay, (r) => r.eof);
    relay.child.kill('SIGTERM');
    await relay.exited;
    expect(relay.starts()).toHaveLength(1);
  });

  it('starts nothing new after SIGTERM while the new child replays settings', async () => {
    const { relay, id } = await ready({ FAKE_REPLAY_DELAY: '3000' });
    startSwitch(relay, id);
    await seen(relay, (r) => r.line?.request_id === 'codemie-switch-initialize');
    relay.child.kill('SIGTERM');
    await relay.exited;
    expect(relay.starts()).toHaveLength(2);
  });

  it('treats a second SIGINT within 2 s as a shutdown', async () => {
    const { relay, id } = await ready();
    relay.child.kill('SIGINT');
    await seen(relay, (r) => r.signal);
    relay.child.kill('SIGINT');
    await until(() => signals(relay).length === 2, 'second SIGINT');
    startSwitch(relay, id);
    await relay.exited;
    expect(relay.starts()).toHaveLength(1);
  });

  it('passes SIGQUIT to the child and leaves nothing of its group alive', async () => {
    const { relay } = await ready({ FAKE_HELPER: '1' });
    const pids = [relay.starts()[0].pid, relay.records().find((r) => r.helper)!.helper];
    relay.child.kill('SIGQUIT');
    await relay.exited;
    await until(() => !pids.some(alive), 'the child group to end');
    expect(signals(relay).map((r) => r.signal)).toEqual(['SIGQUIT']);
  });

  it('leaves no child alive when the restart after a failed switch fails too', async () => {
    const { relay, id } = await ready({ FAKE_FAIL_REPLAY: '1', FAKE_IGNORE_EOF: '1' });
    startSwitch(relay, id);
    expect(await relay.exited).toBe(1);
    expect(relay.starts()).toHaveLength(3);
    await until(() => !relay.starts().some((r) => alive(r.pid)), 'children to end');
  });
});

describe.skipIf(skip)('shutdown backstop', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function relayOverFakeChild() {
    vi.useFakeTimers();
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const { relaySignals } = await import('../../../bin/claude-profile-signals.js');
    const child = { process: { pid: 4242, kill: vi.fn(), stdin: { writableEnded: false } }, code: undefined, ready: true };
    return { kill, child, relay: relaySignals({ child, switching: false }) };
  }

  it('kills the child group 30 s after a shutdown signal, not before', async () => {
    const { kill, relay } = await relayOverFakeChild();
    try {
      relay.receive('SIGTERM');
      vi.advanceTimersByTime(29000);
      expect(kill).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1000);
      expect(kill).toHaveBeenCalledWith(-4242, 'SIGKILL');
    } finally {
      relay.dispose();
    }
  });

  it('cancels a launch that has no child yet on a single SIGINT', async () => {
    const { relaySignals } = await import('../../../bin/claude-profile-signals.js');
    const state: { child?: object; switching: boolean; shutdown?: boolean } = { switching: false };
    const relay = relaySignals(state);
    try {
      relay.receive('SIGINT');
      expect(state.shutdown).toBe(true);
    } finally {
      relay.dispose();
    }
  });

  it('arms no kill after a single SIGINT', async () => {
    const { kill, child, relay } = await relayOverFakeChild();
    try {
      relay.receive('SIGINT');
      vi.advanceTimersByTime(60000);
      expect(child.process.kill).toHaveBeenCalledWith('SIGINT');
      expect(kill).not.toHaveBeenCalled();
    } finally {
      relay.dispose();
    }
  });
});
