/**
 * The control-socket directory is never trusted when something else already sits there, and it never blocks a chat
 * that has no saved selection. A pre-created directory of another account is simulated by a group/other-writable
 * directory or a symlink at the path, which XDG_RUNTIME_DIR lets a test place under the throwaway home.
 * Run: npx vitest run --project cli tests/integration/claude-profile-switch/socket-dir.test.ts
 */
import { describe, it, expect, afterEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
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

describe.skipIf(process.platform === 'win32')('socket directory choice by byte length', () => {
  const roots: string[] = [];
  afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

  /** A private runtime directory under /tmp whose own path is `bytes` bytes long, named with `unit`. */
  function runtime(unit: string, count: number): string {
    const root = mkdtempSync(join('/tmp', 'x'));
    roots.push(root);
    const dir = join(root, unit.repeat(count));
    mkdirSync(dir, { mode: 0o700 });
    chmodSync(dir, 0o700);
    return dir;
  }

  async function resolve(base: string): Promise<string> {
    const module = await import(pathToFileURL(join(process.cwd(), 'bin', 'claude-profile-dirs.js')).href);
    return module.resolveSocketDir({ XDG_RUNTIME_DIR: base });
  }

  const fallback = '/tmp/cmsw-' + (process.getuid?.() ?? 0);

  it('uses the runtime directory when the whole socket path fits', async () => {
    const base = runtime('a', 20);
    expect(await resolve(base)).toBe(join(base, 'cmsw'));
  });

  it('falls back when only the cmsw folder and the session file push the path over the limit', async () => {
    const base = runtime('a', 100 - 42 - 10 - 1);
    expect(Buffer.byteLength(base) + 42).toBeGreaterThan(100);
    expect(await resolve(base)).toBe(fallback);
  });

  it('falls back to /tmp/cmsw-<uid> for a group-writable XDG_RUNTIME_DIR', async () => {
    const base = runtime('a', 20);
    chmodSync(base, 0o770);
    expect(await resolve(base)).toBe(fallback);
  });

  it('counts bytes, not characters, of a multibyte runtime path', async () => {
    const base = runtime('\u00e9', 25);
    expect(base.length + 42).toBeLessThanOrEqual(100);
    expect(Buffer.byteLength(base) + 42).toBeGreaterThan(100);
    expect(await resolve(base)).toBe(fallback);
  });
});
