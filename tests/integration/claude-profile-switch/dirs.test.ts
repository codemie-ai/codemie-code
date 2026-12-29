/**
 * Where the launcher keeps its files. The state directory (saved selections) and the control-socket directory are
 * trusted only when they are the user's own, and neither blocks a chat that has no saved selection. A pre-created
 * directory of another account is simulated by a group/other-writable directory or a symlink at the path, which
 * XDG_RUNTIME_DIR lets a test place under the throwaway home. A deeply nested CODEMIE_HOME must not stop a chat.
 * Run: npx vitest run --project cli tests/integration/claude-profile-switch/dirs.test.ts
 */
import { describe, it, expect, afterEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { built, makeHome, seedSession, startRelay, streamArgs, type Relay } from './helpers.js';

const relays: Relay[] = [];
const roots: string[] = [];

afterEach(() => {
  for (const relay of relays.splice(0).reverse()) relay.cleanup();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A throwaway home with a fresh session id; `runtime` is the private XDG_RUNTIME_DIR a socket test points the launcher at. */
function prepare(options: { runtime?: boolean } = {}) {
  const { home, entry } = makeHome();
  const runtime = join(home, 'runtime');
  if (options.runtime) mkdirSync(runtime, { mode: 0o700 });
  return { home, entry, runtime, socketDir: join(runtime, 'cmsw'), stateDir: join(home, 'claude-profile-switch'), id: randomUUID() };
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


function saveSelection(run: ReturnType<typeof prepare>): void {
  mkdirSync(run.stateDir, { mode: 0o700 });
  writeFileSync(join(run.stateDir, run.id + '.profile'), JSON.stringify({ profile: 'b', sessionId: randomUUID() }));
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

describe.skipIf(!built || process.platform === 'win32')('switch socket directory', () => {
  it('puts the sockets in the private runtime directory of the user', async () => {
    const run = prepare({ runtime: true });
    const relay = launch(run, { XDG_RUNTIME_DIR: run.runtime });
    await relay.init();
    expect(readdirSync(run.socketDir)).toEqual([run.id]);
  });

  it('ignores a runtime directory that others can write to', async () => {
    const run = prepare({ runtime: true });
    chmodSync(run.runtime, 0o777);
    const relay = launch(run, { XDG_RUNTIME_DIR: run.runtime });
    await relay.init();
    expect(existsSync(run.socketDir)).toBe(false);
  });

  it('starts a chat without a saved selection without switching over a permissive socket directory', async () => {
    const run = prepare({ runtime: true });
    mkdirSync(run.socketDir, { mode: 0o777 });
    chmodSync(run.socketDir, 0o777);
    const relay = launch(run, { XDG_RUNTIME_DIR: run.runtime });
    expect(await relay.exited).toBe(0);
    expect(relay.stderr()).toContain(run.socketDir);
    expect(relay.stderr()).toContain('Starting without profile switching');
    expect(readdirSync(run.socketDir)).toEqual([]);
  });

  it('starts a chat without a saved selection without switching over a symlinked socket directory', async () => {
    const run = prepare({ runtime: true });
    const target = join(run.home, 'elsewhere');
    mkdirSync(target, { mode: 0o700 });
    symlinkSync(target, run.socketDir);
    const relay = launch(run, { XDG_RUNTIME_DIR: run.runtime });
    expect(await relay.exited).toBe(0);
    expect(relay.stderr()).toContain('Starting without profile switching');
    expect(readdirSync(target)).toEqual([]);
  });

  it('stops a chat with a saved selection and names the socket directory', async () => {
    const run = prepare({ runtime: true });
    saveSelection(run);
    mkdirSync(run.socketDir, { mode: 0o777 });
    chmodSync(run.socketDir, 0o777);
    const relay = launch(run, { XDG_RUNTIME_DIR: run.runtime });
    expect(await relay.exited).not.toBe(0);
    expect(relay.stderr()).toContain(run.socketDir);
    expect(relay.records()).toEqual([]);
    expect(readdirSync(run.socketDir)).toEqual([]);
  });
});

describe.skipIf(process.platform === 'win32')('socket directory choice by byte length', () => {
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

describe.skipIf(process.platform === 'win32')('assertTrustedSocket', () => {
  const load = async () => import(pathToFileURL(join(process.cwd(), 'bin', 'claude-profile-dirs.js')).href);

  function privateRoot(): string {
    const root = mkdtempSync(join('/tmp', 'ats'));
    roots.push(root);
    chmodSync(root, 0o700);
    return root;
  }

  it('maps a missing socket to NO_ACTIVE_SESSION', async () => {
    const { assertTrustedSocket, NO_ACTIVE_SESSION } = await load();
    expect(() => assertTrustedSocket(join(privateRoot(), 'none'))).toThrow(NO_ACTIVE_SESSION);
  });

  it('refuses a regular file', async () => {
    const { assertTrustedSocket } = await load();
    const path = join(privateRoot(), 'file');
    writeFileSync(path, '');
    expect(() => assertTrustedSocket(path)).toThrow('Not a control socket of this user');
  });

  it('refuses a group-writable directory without masking the error', async () => {
    const { assertTrustedSocket, NO_ACTIVE_SESSION } = await load();
    const root = privateRoot();
    chmodSync(root, 0o770);
    expect(() => assertTrustedSocket(join(root, 'sock'))).toThrow('group or others can write to it');
    expect(() => assertTrustedSocket(join(root, 'sock'))).not.toThrow(NO_ACTIVE_SESSION);
  });

  it('refuses a symlinked directory', async () => {
    const { assertTrustedSocket } = await load();
    const root = privateRoot();
    const link = join(root, 'link');
    symlinkSync(root, link);
    expect(() => assertTrustedSocket(join(link, 'sock'))).toThrow('not a real directory');
  });
});
