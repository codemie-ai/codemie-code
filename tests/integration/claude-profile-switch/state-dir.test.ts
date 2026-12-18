/**
 * The directory holding the switch sockets and saved selections is trusted only when it is the user's own.
 * Run: npx vitest run --project cli tests/integration/claude-profile-switch/state-dir.test.ts
 */
import { describe, it, expect, afterEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { built, makeHome, startRelay, streamArgs, type Relay } from './helpers.js';

const relays: Relay[] = [];

afterEach(() => {
  for (const relay of relays.splice(0)) relay.cleanup();
});

function prepare() {
  const { home, entry } = makeHome();
  return { home, entry, id: randomUUID(), stateDir: join(home, 'claude-profile-switch') };
}

function launch(run: ReturnType<typeof prepare>, env?: Record<string, string>): Relay {
  const relay = startRelay({ home: run.home, entry: run.entry, args: streamArgs(run.id), env });
  relays.push(relay);
  return relay;
}

const mode = (path: string) => lstatSync(path).mode & 0o777;

async function expectRefused(run: ReturnType<typeof prepare>, directory: string, env?: Record<string, string>) {
  const before = mode(directory);
  const relay = launch(run, env);
  expect(await relay.exited).not.toBe(0);
  expect(relay.stderr()).toContain(run.stateDir);
  expect(relay.records()).toEqual([]);
  expect(mode(directory)).toBe(before);
  expect(readdirSync(directory)).toEqual([]);
}

describe.skipIf(!built || process.platform === 'win32')('switch state directory', () => {
  it('tightens an existing 0755 directory and keeps its saved selection', async () => {
    const run = prepare();
    const fork = randomUUID();
    mkdirSync(run.stateDir);
    chmodSync(run.stateDir, 0o755);
    writeFileSync(join(run.stateDir, run.id + '.profile'), JSON.stringify({ profile: 'b', sessionId: fork }));
    const relay = launch(run);
    await relay.init();
    expect(mode(run.stateDir)).toBe(0o700);
    expect(relay.starts()[0].argv.join(' ')).toContain(`--resume ${fork}`);
  });

  it('lets the chat start without switching when the directory cannot be created', async () => {
    const run = prepare();
    const record = join(run.home, 'record.jsonl');
    writeFileSync(record, '');
    chmodSync(run.home, 0o500);
    try {
      const relay = launch(run);
      expect(await relay.exited).toBe(0);
      expect(relay.stderr()).toContain('Starting without profile switching');
      expect(relay.starts()).toEqual([]); // the driver stops where AgentCLI would launch the agent itself
    } finally {
      chmodSync(run.home, 0o700);
    }
  });

  it('refuses a directory others can write to', async () => {
    const run = prepare();
    mkdirSync(run.stateDir);
    chmodSync(run.stateDir, 0o770);
    await expectRefused(run, run.stateDir);
  });

  it('refuses a symlink', async () => {
    const run = prepare();
    const target = join(run.home, 'elsewhere');
    mkdirSync(target, { mode: 0o700 });
    symlinkSync(target, run.stateDir);
    await expectRefused(run, target);
  });

  it('refuses a directory another user owns', async () => {
    const run = prepare();
    mkdirSync(run.stateDir, { mode: 0o700 });
    await expectRefused(run, run.stateDir, { FAKE_UID: String(process.getuid!() + 1) });
  });
});
