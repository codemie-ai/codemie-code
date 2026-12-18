/**
 * A deeply nested CODEMIE_HOME must not stop a stream chat or the switch-profile subcommand.
 * Run: npx vitest run --project cli tests/integration/claude-profile-switch/long-home.test.ts
 */
import { describe, it, expect, afterEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { built, makeHome, seedSession, startRelay, streamArgs, type Relay } from './helpers.js';

const relays: Relay[] = [];
const roots: string[] = [];

afterEach(() => {
  for (const relay of relays.splice(0).reverse()) relay.cleanup();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe.skipIf(!built || process.platform === 'win32')('long CODEMIE_HOME', () => {
  it('starts a chat and accepts switch-profile although the home path exceeds the socket limit', async () => {
    const base = makeHome();
    const nested = join(base.home, 'a'.repeat(60), 'b'.repeat(60));
    mkdirSync(nested, { recursive: true });
    for (const file of ['entry.cjs', 'driver.mjs', 'codemie-cli.config.json']) copyFileSync(join(base.home, file), join(nested, file));
    roots.push(base.home);
    const id = randomUUID();
    seedSession(nested, id);
    const entry = join(nested, 'entry.cjs');
    const relay = startRelay({ home: nested, entry, args: streamArgs(id) });
    relays.push(relay);
    await relay.init();
    await relay.say('hello', id);
    const other = startRelay({ home: nested, entry, args: ['switch-profile', id, 'b'] });
    relays.push(other);
    expect(await other.exited).toBe(0);
    expect(relay.starts()).toHaveLength(2);
    expect(readFileSync(join(nested, 'claude-profile-switch', id + '.profile'), 'utf8')).toContain('"profile":"b"');
  });
});
