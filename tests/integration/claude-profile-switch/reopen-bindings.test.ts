/**
 * Reopening a switched chat under its saved profile drops the launch's endpoint and credential settings.
 * Run: npx vitest run --project cli tests/integration/claude-profile-switch/reopen-bindings.test.ts
 */
import { describe, it, expect, afterEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { built, makeHome, startRelay, streamArgs, type Relay } from './helpers.js';

const relays: Relay[] = [];

afterEach(() => {
  for (const relay of relays.splice(0)) relay.cleanup();
});

function reopen(extra: string[]) {
  const { home, entry } = makeHome();
  const [id, fork] = [randomUUID(), randomUUID()];
  const stateDir = join(home, 'claude-profile-switch');
  mkdirSync(stateDir, { mode: 0o700 });
  writeFileSync(join(stateDir, id + '.profile'), JSON.stringify({ profile: 'b', sessionId: fork }));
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
});
