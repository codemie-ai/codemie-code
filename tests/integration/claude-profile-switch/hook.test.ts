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

function runHookRaw(stdin: string, socket: string | undefined): Promise<{ out: string; err: string; code: number | null }> {
  return new Promise((done, fail) => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (socket === undefined) delete env.CODEMIE_CLAUDE_SWITCH_SOCKET; else env.CODEMIE_CLAUDE_SWITCH_SOCKET = socket;
    const child = spawn('node', [HOOK], { env });
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => (out += c));
    child.stderr.on('data', (c) => (err += c));
    child.on('error', fail);
    child.on('close', (code) => done({ out, err, code }));
    child.stdin.end(stdin);
  });
}

async function runHook(prompt: string): Promise<string> {
  const payload = JSON.stringify({ prompt, session_id: 'sid-1', transcript_path: '/t/x.jsonl' });
  return (await runHookRaw(payload, socketPath)).out;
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

  it.each([
    ['unset', undefined, JSON.stringify({ prompt: '/codemie-cli:switch-profile b' })],
    ['empty', '', JSON.stringify({ prompt: '/codemie-cli:switch-profile b' })],
    ['non-JSON stdin', undefined, 'not json'],
  ])('is harmless without a socket variable (%s)', async (_name, socket, stdin) => {
    const result = await runHookRaw(stdin, socket);
    expect(result).toEqual({ out: '', err: '', code: 0 });
  });

  it('lets the prompt through on malformed stdin when the socket is set', async () => {
    received = [];
    const result = await runHookRaw('not json', socketPath);
    expect(result).toEqual({ out: '', err: '', code: 0 });
    expect(received).toEqual([]);
  });

  it('still blocks with the reason when the socket cannot be reached', async () => {
    const payload = JSON.stringify({ prompt: '/codemie-cli:switch-profile b', session_id: 's', transcript_path: '/t' });
    const result = await runHookRaw(payload, join(dir, 'missing.sock'));
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toEqual({
      decision: 'block', reason: 'Profile switching is unavailable in this session.',
    });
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
