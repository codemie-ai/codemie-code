/**
 * The control-socket directory is never trusted when something else already sits there, and it never blocks a chat
 * that has no saved selection. A pre-created directory of another account is simulated by a group/other-writable
 * directory or a symlink at the path, which XDG_RUNTIME_DIR lets a test place under the throwaway home.
 * Run: npx vitest run --project cli tests/integration/claude-profile-switch/socket-dir.test.ts
 */
import { describe, it, expect, afterEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { built, makeHome, startRelay, streamArgs, type Relay } from './helpers.js';

const relays: Relay[] = [];

afterEach(() => {
  for (const relay of relays.splice(0)) relay.cleanup();
});

function prepare() {
  const { home, entry } = makeHome();
  const runtime = join(home, 'runtime');
  mkdirSync(runtime, { mode: 0o700 });
  return { home, entry, runtime, socketDir: join(runtime, 'cmsw'), id: randomUUID() };
}

function launch(run: ReturnType<typeof prepare>): Relay {
  const relay = startRelay({ home: run.home, entry: run.entry, args: streamArgs(run.id), env: { XDG_RUNTIME_DIR: run.runtime } });
  relays.push(relay);
  return relay;
}

function saveSelection(run: ReturnType<typeof prepare>): void {
  const stateDir = join(run.home, 'claude-profile-switch');
  mkdirSync(stateDir, { mode: 0o700 });
  writeFileSync(join(stateDir, run.id + '.profile'), JSON.stringify({ profile: 'b', sessionId: randomUUID() }));
}

describe.skipIf(!built || process.platform === 'win32')('switch socket directory', () => {
  it('puts the sockets in the private runtime directory of the user', async () => {
    const run = prepare();
    const relay = launch(run);
    await relay.init();
    expect(readdirSync(run.socketDir)).toEqual([run.id]);
  });

  it('ignores a runtime directory that others can write to', async () => {
    const run = prepare();
    chmodSync(run.runtime, 0o777);
    const relay = launch(run);
    await relay.init();
    expect(existsSync(run.socketDir)).toBe(false);
  });

  it('starts a chat without a saved selection without switching over a permissive socket directory', async () => {
    const run = prepare();
    mkdirSync(run.socketDir, { mode: 0o777 });
    chmodSync(run.socketDir, 0o777);
    const relay = launch(run);
    expect(await relay.exited).toBe(0);
    expect(relay.stderr()).toContain(run.socketDir);
    expect(relay.stderr()).toContain('Starting without profile switching');
    expect(readdirSync(run.socketDir)).toEqual([]);
  });

  it('starts a chat without a saved selection without switching over a symlinked socket directory', async () => {
    const run = prepare();
    const target = join(run.home, 'elsewhere');
    mkdirSync(target, { mode: 0o700 });
    symlinkSync(target, run.socketDir);
    const relay = launch(run);
    expect(await relay.exited).toBe(0);
    expect(relay.stderr()).toContain('Starting without profile switching');
    expect(readdirSync(target)).toEqual([]);
  });

  it('stops a chat with a saved selection and names the socket directory', async () => {
    const run = prepare();
    saveSelection(run);
    mkdirSync(run.socketDir, { mode: 0o777 });
    chmodSync(run.socketDir, 0o777);
    const relay = launch(run);
    expect(await relay.exited).not.toBe(0);
    expect(relay.stderr()).toContain(run.socketDir);
    expect(relay.records()).toEqual([]);
    expect(readdirSync(run.socketDir)).toEqual([]);
  });
});
