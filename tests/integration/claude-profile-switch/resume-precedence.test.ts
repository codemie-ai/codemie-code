/**
 * The relay follows the same --resume as the launcher: the last one, never one after `--`.
 * Run: npx vitest run --project cli tests/integration/claude-profile-switch/resume-precedence.test.ts
 */
import { describe, it, expect, afterEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { built, makeHome, startRelay, type Relay } from './helpers.js';

const relays: Relay[] = [];

afterEach(() => {
  for (const relay of relays.splice(0)) relay.cleanup();
});

const stream = ['--input-format', 'stream-json', '--output-format', 'stream-json'];

describe.skipIf(!built || process.platform === 'win32')('resume id precedence', () => {
  it('opens the last --resume, not the first one with a saved selection', async () => {
    const { home, entry } = makeHome();
    const [first, last, fork] = [randomUUID(), randomUUID(), randomUUID()];
    const stateDir = join(home, 'claude-profile-switch');
    mkdirSync(stateDir, { mode: 0o700 });
    writeFileSync(join(stateDir, first + '.profile'), JSON.stringify({ profile: 'b', sessionId: fork }));
    const relay = startRelay({ home, entry, args: [...stream, '--resume', first, '--resume', last] });
    relays.push(relay);
    await relay.init();
    const argv = relay.starts()[0].argv.join(' ');
    expect(argv).not.toContain(fork);
    expect(argv).toContain(`--resume ${last}`);
    expect(argv).not.toContain('--profile');
  });

  it('ignores a resume id after --', async () => {
    const { home, entry } = makeHome();
    const relay = startRelay({ home, entry, args: [...stream, '--session-id', randomUUID(), '--', '--resume', 'x'] });
    relays.push(relay);
    await relay.init();
    expect(relay.starts()).toHaveLength(1);
  });
});
