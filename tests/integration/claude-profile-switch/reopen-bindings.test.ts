/**
 * Reopening a switched chat under its saved profile drops the launch's endpoint and credential settings.
 * Run: npx vitest run --project cli tests/integration/claude-profile-switch/reopen-bindings.test.ts
 */
import { describe, it, expect, afterEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { built, makeHome, startRelay, streamArgs, until, type Frame, type Relay } from './helpers.js';

const relays: Relay[] = [];

afterEach(() => {
  for (const relay of relays.splice(0)) relay.cleanup();
});

function reopen(extra: string[], saved = true) {
  const { home, entry } = makeHome();
  const [id, fork] = [randomUUID(), randomUUID()];
  const stateDir = join(home, 'claude-profile-switch');
  mkdirSync(stateDir, { mode: 0o700 });
  if (saved) writeFileSync(join(stateDir, id + '.profile'), JSON.stringify({ profile: 'b', sessionId: fork }));
  const relay = startRelay({ home, entry, args: [...streamArgs(id), ...extra] });
  relays.push(relay);
  return { relay, fork };
}

describe.skipIf(!built || process.platform === 'win32')('reopen under a saved profile', () => {
  it('keeps unrelated settings and drops the previous endpoint and credentials', async () => {
    const settings = JSON.stringify({ theme: 'dark', env: { ANTHROPIC_BASE_URL: 'http://old.example', ANTHROPIC_AUTH_TOKEN: 'secret' } });
    const { relay, fork } = reopen(['--settings', settings, '--model', 'sonnet']);
    await relay.init();
    const argv = relay.starts()[0].argv as string[];
    expect(argv.join(' ')).toContain("--profile b");
    expect(argv.join(' ')).toContain(`--resume ${fork}`);
    expect(argv.join(' ')).not.toMatch(/ANTHROPIC_|secret|old\.example/);
    expect(argv[argv.indexOf('--settings') + 1]).toContain('dark');
    expect(argv[argv.indexOf('--model') + 1]).toBe('sonnet');
  });

  const oldGateway = {
    theme: 'dark', model: 'old-model', env: { ANTHROPIC_BASE_URL: 'http://old.example', ANTHROPIC_AUTH_TOKEN: 'secret', KEEP: '1' },
  };

  /** Sends the settings request a reconnecting client repeats and returns what the child received. */
  async function reapply(relay: Relay): Promise<Frame> {
    await relay.init();
    relay.send({ type: 'control_request', request_id: 'again-1', request: { subtype: 'apply_flag_settings', settings: oldGateway } });
    await until(() => relay.records().some((r) => r.line?.request_id === 'again-1'), 'settings request: ' + relay.stderr());
    return relay.records().find((r) => r.line?.request_id === 'again-1')!.line.request.settings;
  }

  it('drops the previous gateway from settings a reconnecting client sends again', async () => {
    const { relay } = reopen([]);
    expect(await reapply(relay)).toEqual({ theme: 'dark', env: { KEEP: '1' } });
  });

  it('passes the settings through unchanged for a chat with no saved profile', async () => {
    const { relay } = reopen([], false);
    expect(await reapply(relay)).toEqual(oldGateway);
  });

  it('drops the previous gateway from settings re-sent after a live switch', async () => {
    const { home, entry } = makeHome();
    const id = randomUUID();
    const relay = startRelay({ home, entry, args: streamArgs(id), env: { FAKE_RECORD_SESSION: '1' } });
    relays.push(relay);
    await relay.init();
    await relay.say('hello', id);
    const switched = await relay.say('/codemie:switch-profile b', id);
    expect(switched.local_command).toBe('codemie:switch-profile');
    await until(() => relay.starts().length === 2, 'the switched child: ' + relay.stderr());
    relay.send({ type: 'control_request', request_id: 'again-2', request: { subtype: 'apply_flag_settings', settings: oldGateway } });
    await until(() => relay.records().some((r) => r.line?.request_id === 'again-2'), 'settings request: ' + relay.stderr());
    const seen = relay.records().find((r) => r.line?.request_id === 'again-2')!;
    expect(seen.line.request.settings).toEqual({ theme: 'dark', env: { KEEP: '1' } });
  });
});
