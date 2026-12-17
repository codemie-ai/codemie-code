/**
 * UserPromptSubmit hook: matches the terminal and legacy switch-profile commands.
 * Spawns the real bin/claude-profile-hook.js against a unix socket listener.
 * Run: npx vitest run --project cli tests/integration/claude-profile-switch/hook.test.ts
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const HOOK = join(REPO_ROOT, 'bin', 'claude-profile-hook.js');
const COMMANDS = join(REPO_ROOT, 'bin', 'claude-profile-commands.js');

let dir: string;
let server: Server;
let socketPath: string;
let received: Array<Record<string, unknown>> = [];

function runHook(prompt: string): Promise<string> {
  return new Promise((done, fail) => {
    const child = spawn('node', [HOOK], {
      env: { ...process.env, CODEMIE_CLAUDE_SWITCH_SOCKET: socketPath },
    });
    let out = '';
    child.stdout.on('data', (c) => (out += c));
    child.on('error', fail);
    child.on('close', () => done(out));
    child.stdin.end(JSON.stringify({ prompt, session_id: 'sid-1', transcript_path: '/t/x.jsonl' }));
  });
}

describe.skipIf(process.platform === 'win32')('claude-profile-hook', () => {
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cps-'));
    socketPath = join(dir, 's.sock');
    server = createServer((conn) => {
      let data = '';
      conn.on('data', (c) => {
        data += c;
        if (data.includes('\n')) {
          received.push(JSON.parse(data.trim()));
          conn.end(JSON.stringify({ reason: 'switched' }));
        }
      });
    });
    await new Promise<void>((r) => server.listen(socketPath, r));
  });

  afterAll(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    ['/codemie-cli:switch-profile b', 'b'],
    ['/codemie-cli:switch-profile', undefined],
    ['/codemie-switch-profile b', 'b'],
    ['/codemie-switch-profile', undefined],
  ])('matches %s', async (prompt, profile) => {
    received = [];
    const out = await runHook(prompt);
    expect(received).toEqual([{ profile, id: 'sid-1', transcript: '/t/x.jsonl' }]);
    expect(JSON.parse(out)).toEqual({ decision: 'block', reason: 'switched' });
  });

  it.each(['hello', '/codemie-cli:other b'])('ignores %s', async (prompt) => {
    received = [];
    const out = await runHook(prompt);
    expect(received).toEqual([]);
    expect(out).not.toContain('block');
  });
});

describe('claude-profile-commands', () => {
  it('switchPromptPattern matches the terminal and stream command names', async () => {
    const m = await import(COMMANDS);
    const re = m.switchPromptPattern();
    expect(re.test('/' + m.TERMINAL_COMMAND_NAME)).toBe(true);
    expect(re.test('/' + m.STREAM_COMMAND_NAME)).toBe(true);
  });
});
