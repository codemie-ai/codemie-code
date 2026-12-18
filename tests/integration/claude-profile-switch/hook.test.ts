/**
 * UserPromptSubmit hook: matches only the plugin's /codemie:switch-profile command.
 * Spawns the built `node bin/codemie.js hook` (as the plugin's hooks.json does) against a unix socket listener.
 * Run: npx vitest run --project cli tests/integration/claude-profile-switch/hook.test.ts
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:net';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const CLI = join(REPO_ROOT, 'bin', 'codemie.js');
const built = existsSync(join(REPO_ROOT, 'dist', 'utils', 'config.js'));
if (!built) console.warn('hook.test.ts skipped: run npm run build first');

let dir: string;
let home: string;
let server: Server;
let socketPath: string;
let received: Array<Record<string, unknown>> = [];

function runHookRaw(stdin: string, socket: string | undefined): Promise<{ out: string; err: string; code: number | null }> {
  return new Promise((done, fail) => {
    // A throwaway home keeps the real hook away from the user's ~/.codemie and ~/.claude.
    const env: NodeJS.ProcessEnv = {
      ...process.env, HOME: home, USERPROFILE: home, CODEMIE_HOME: join(home, '.codemie'), CLAUDE_CONFIG_DIR: join(home, '.claude'),
      CODEMIE_AGENT: 'claude', CODEMIE_SESSION_ID: 'codemie-sid-1',
    };
    for (const key of ['CODEMIE_PROVIDER', 'CODEMIE_URL', 'CODEMIE_SYNC_API_URL', 'CODEMIE_API_KEY', 'FORCE_COLOR', 'NO_COLOR']) delete env[key];
    if (socket === undefined) delete env.CODEMIE_CLAUDE_SWITCH_SOCKET; else env.CODEMIE_CLAUDE_SWITCH_SOCKET = socket;
    const child = spawn(process.execPath, [CLI, 'hook'], { env });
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
  const payload = JSON.stringify({ prompt, hook_event_name: 'UserPromptSubmit', session_id: 'sid-1', transcript_path: '/t/x.jsonl' });
  return (await runHookRaw(payload, socketPath)).out;
}

describe.skipIf(!built || process.platform === 'win32')('codemie hook switch check', { timeout: 60000 }, () => {
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cps-'));
    home = join(dir, 'home');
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
    ['/codemie:switch-profile b', 'b'],
    ['/codemie:switch-profile', undefined],
  ])('matches %s', async (prompt, profile) => {
    received = [];
    const out = await runHook(prompt);
    expect(received).toEqual([{ profile, id: 'sid-1', transcript: '/t/x.jsonl' }]);
    expect(JSON.parse(out)).toEqual({ decision: 'block', reason: 'switched' });
  });

  it.each([
    ['unset', undefined, JSON.stringify({ prompt: '/codemie:switch-profile b', hook_event_name: 'UserPromptSubmit', session_id: 's', transcript_path: '/t' })],
    ['empty', '', JSON.stringify({ prompt: '/codemie:switch-profile b', hook_event_name: 'UserPromptSubmit', session_id: 's', transcript_path: '/t' })],
    ['non-JSON stdin', undefined, 'not json'],
  ])('is harmless without a socket variable (%s)', async (_name, socket, stdin) => {
    const result = await runHookRaw(stdin, socket);
    // Unparseable input is rejected by the generic hook input check, never answered as a switch request.
    expect(result.out).toBe('');
    if (stdin !== 'not json') expect(result).toEqual({ out: '', err: '', code: 0 });
  });

  it('lets the prompt through on malformed stdin when the socket is set', async () => {
    received = [];
    const result = await runHookRaw('not json', socketPath);
    expect(result.out).toBe('');
    expect(received).toEqual([]);
  });

  it('still blocks with the reason when the socket cannot be reached', async () => {
    const payload = JSON.stringify({ prompt: '/codemie:switch-profile b', hook_event_name: 'UserPromptSubmit', session_id: 's', transcript_path: '/t' });
    const result = await runHookRaw(payload, join(dir, 'missing.sock'));
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toEqual({
      decision: 'block', reason: 'Profile switching is unavailable in this session.',
    });
  });

  it.each(['hello', '/codemie:other b', '/codemie-cli:switch-profile b', '/codemie-switch-profile b', '/codemie-switch-profile'])('ignores %s', async (prompt) => {
    received = [];
    const out = await runHook(prompt);
    expect(received).toEqual([]);
    expect(out).not.toContain('block');
  });
});
