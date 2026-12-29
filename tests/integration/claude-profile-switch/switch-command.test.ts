/**
 * `codemie-claude switch-profile` talks only to a socket in a trusted directory and reports success only when the
 * launcher confirms it. Fake launchers listen on the real control-socket location under a throwaway runtime directory.
 * Run: npx vitest run --project cli tests/integration/claude-profile-switch/switch-command.test.ts
 */
import { describe, it, expect, afterEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { join } from 'node:path';
import { built, makeHome, startRelay, type Relay } from './helpers.js';

const relays: Relay[] = [];
const servers: Server[] = [];

afterEach(() => {
  for (const server of servers.splice(0)) server.close();
  for (const relay of relays.splice(0)) relay.cleanup();
});

async function fakeLauncher(mode: number, reply: string) {
  const { home, entry } = makeHome();
  const runtime = join(home, 'runtime');
  mkdirSync(runtime, { mode: 0o700 });
  const dir = join(runtime, 'cmsw');
  mkdirSync(dir, { mode });
  chmodSync(dir, mode);
  const id = randomUUID();
  const requests: string[] = [];
  const server = createServer((socket) => {
    socket.on('data', (chunk) => { requests.push(String(chunk)); socket.end(reply); });
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(join(dir, id), done));
  const relay = startRelay({ home, entry, args: ['switch-profile', id, 'b'], env: { XDG_RUNTIME_DIR: runtime } });
  relays.push(relay);
  return { relay, requests };
}

describe.skipIf(!built || process.platform === 'win32')('switch-profile command', () => {
  it('confirms a switch the launcher acknowledged', async () => {
    const { relay, requests } = await fakeLauncher(0o700, '{"ok":true}\n');
    expect(await relay.exited).toBe(0);
    expect(requests).toEqual(['{"profile":"b"}\n']);
  });

  it('does not connect to a socket directory that others can write to', async () => {
    const { relay, requests } = await fakeLauncher(0o777, '{"ok":true}\n');
    expect(await relay.exited).not.toBe(0);
    expect(relay.stderr()).toContain('group or others can write to it');
    expect(requests).toEqual([]);
  });

  it('does not report a switch the launcher did not confirm', async () => {
    const { relay } = await fakeLauncher(0o700, '{}\n');
    expect(await relay.exited).not.toBe(0);
    expect(relay.stderr()).toContain('did not confirm');
  });
});
