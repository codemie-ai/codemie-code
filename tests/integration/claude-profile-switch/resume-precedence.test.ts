/**
 * The relay follows the same --resume as the launcher: the last one, never one after `--`.
 * The same holds for --input-format and --output-format. Observed with the real Claude CLI (temp HOME,
 * fake API key, closed stdin): `--input-format text --input-format stream-json` is read as stream-json
 * (complains that stream-json needs output-format=stream-json), the reverse order as text; likewise
 * `--output-format stream-json --output-format text` is text. So Claude's own parser is last-wins.
 * Run: npx vitest run --project cli tests/integration/claude-profile-switch/resume-precedence.test.ts
 */
import { describe, it, expect, afterEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { built, makeHome, startRelay, streamArgs, until, type Relay } from './helpers.js';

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

  it('dispatches by the last --input-format and --output-format', async () => {
    const { home, entry } = makeHome();
    const args = ['--input-format', 'text', '--input-format', 'stream-json',
      '--output-format', 'text', '--output-format', 'stream-json', '--session-id', randomUUID()];
    const relay = startRelay({ home, entry, args });
    relays.push(relay);
    await relay.init();
    expect(relay.starts()).toHaveLength(1);
  });

  it('does not relay when the last format is not stream-json', async () => {
    const { home, entry } = makeHome();
    const id = randomUUID();
    for (const args of [
      ['--input-format', 'stream-json', '--input-format', 'text', '--output-format', 'stream-json', '--session-id', id],
      ['--input-format', 'stream-json', '--output-format', 'stream-json', '--output-format', 'text', '--session-id', id],
    ]) {
      const relay = startRelay({ home, entry, args });
      relays.push(relay);
      await until(() => relay.child.exitCode !== null, 'the launcher to hand over to plain Claude');
      expect(relay.starts()).toHaveLength(0);
    }
  });

  it('ignores a format after --', async () => {
    const { home, entry } = makeHome();
    const relay = startRelay({ home, entry, args: [...streamArgs(randomUUID()), '--', '--input-format', 'text'] });
    relays.push(relay);
    await relay.init();
    expect(relay.starts()).toHaveLength(1);
  });
});
