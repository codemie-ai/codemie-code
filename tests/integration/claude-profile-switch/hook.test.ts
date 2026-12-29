/**
 * UserPromptSubmit hook: matches only the plugin's /codemie:switch-profile command.
 * Spawns the built `node bin/codemie.js hook` (as the plugin's hooks.json does) against a unix socket listener,
 * and against the real launcher switch server: request fields {profile, id, transcript}, reply {reason} and the block decision.
 * Run: npx vitest run --project cli tests/integration/claude-profile-switch/hook.test.ts
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:net';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { built, seedSession } from './helpers.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const CLI = join(REPO_ROOT, 'bin', 'codemie.js');
const LAUNCHER = join(REPO_ROOT, 'bin', 'claude-profile-switch.js');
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

// First spawn runs the real `codemie hook` as Claude would and records its stdout, then waits to be told to exit;
// a restarted spawn only records its argv.
const FAKE_ENTRY = `
const { appendFileSync, readFileSync, existsSync } = require('node:fs');
const { spawn } = require('node:child_process');
const record = process.env.TEST_RECORD;
const first = !existsSync(record);
appendFileSync(record, JSON.stringify({ argv: process.argv.slice(2) }) + '\\n');
if (!first) process.exit(0);
let asked = false;
let done = false;
const finish = () => { if (asked && done) process.exit(0); };
process.on('message', m => { if (m === 'switch-profile') { asked = true; finish(); } });
const hook = spawn(process.execPath, [process.env.TEST_CLI, 'hook'], {
  env: { ...process.env, CODEMIE_AGENT: 'claude', CODEMIE_SESSION_ID: 'codemie-' + process.env.TEST_SESSION_ID },
});
let out = '';
hook.stdout.on('data', c => { out += c; });
hook.on('close', () => {
  appendFileSync(record, JSON.stringify({ hookOut: out }) + '\\n');
  done = true;
  if (!JSON.parse(process.env.TEST_PROMPT_SWITCHES)) process.exit(0);
  finish();
});
hook.stdin.end(JSON.stringify({
  prompt: process.env.TEST_PROMPT, hook_event_name: 'UserPromptSubmit', session_id: process.env.TEST_SESSION_ID, transcript_path: process.env.TEST_TRANSCRIPT,
}));
setTimeout(() => process.exit(4), 20000);
`;

const DRIVER = `
for (const stream of [process.stdin, process.stdout]) Object.defineProperty(stream, 'isTTY', { value: true, configurable: true });
const { handleClaudeProfileSwitch } = await import(process.env.DRIVER_LAUNCHER);
await handleClaudeProfileSwitch(process.env.DRIVER_ENTRY, ['--profile', 'a']);
`;

describe.skipIf(!built || process.platform === 'win32')('switch hook against the switch server', () => {
  let base: string;
  let counter = 0;

  beforeAll(() => {
    base = mkdtempSync(join('/tmp', 'chs-'));
    writeFileSync(join(base, 'entry.cjs'), FAKE_ENTRY);
    writeFileSync(join(base, 'driver.mjs'), DRIVER);
  });

  afterAll(() => rmSync(base, { recursive: true, force: true }));

  async function run(prompt: string, options: { transcript: boolean }) {
    counter += 1;
    const home = join(base, 'home' + counter);
    mkdirSync(join(home, '.codemie', 'claude-plugin', '.claude-plugin'), { recursive: true });
    writeFileSync(join(home, '.codemie', 'claude-plugin', '.claude-plugin', 'plugin.json'), JSON.stringify({ version: '1.0.37' }));
    writeFileSync(join(home, 'codemie-cli.config.json'), JSON.stringify({
      version: 2, activeProfile: 'a',
      profiles: { a: { name: 'a', provider: 'ai-run-sso' }, b: { name: 'b', provider: 'bearer-auth' } },
    }));
    const sessionId = randomUUID();
    seedSession(home, sessionId);
    const transcript = join(base, 'transcript' + counter + '.jsonl');
    if (options.transcript) writeFileSync(transcript, '{"type":"user"}\n');
    const record = join(base, 'record' + counter + '.jsonl');
    const env: NodeJS.ProcessEnv = {
      ...process.env, CODEMIE_HOME: home, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: join(home, 'claude'),
      TEST_RECORD: record, TEST_CLI: CLI, TEST_PROMPT: prompt, TEST_SESSION_ID: sessionId, TEST_TRANSCRIPT: transcript,
      TEST_PROMPT_SWITCHES: JSON.stringify(/\sb$/.test(prompt) && options.transcript),
      DRIVER_LAUNCHER: pathToFileURL(LAUNCHER).href, DRIVER_ENTRY: join(base, 'entry.cjs'),
    };
    for (const key of ['CODEMIE_CLAUDE_PROFILE_FORK', 'CODEMIE_CLAUDE_PROFILE_SWITCH_CHILD', 'CODEMIE_CLAUDE_SWITCH_SOCKET']) {
      delete env[key];
    }
    const child = spawn(process.execPath, [join(base, 'driver.mjs')], { cwd: home, env, stdio: ['ignore', 'pipe', 'pipe'] });
    await new Promise(done => child.on('close', done));
    const lines: Array<Record<string, any>> = readFileSync(record, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
    const hookOut = lines.find(line => 'hookOut' in line)!.hookOut as string;
    return { sessionId, lines, block: JSON.parse(hookOut) };
  }

  it('forwards profile, id and transcript; the server replies and the hook blocks the prompt', async () => {
    const { sessionId, lines, block } = await run('/codemie:switch-profile b', { transcript: true });
    expect(block).toEqual({ decision: 'block', reason: 'Switching CodeMie profile…' });
    // The request reached the server intact: it resumed the sent id with the sent profile.
    const restarted = lines.filter(line => 'argv' in line)[1].argv as string[];
    expect(restarted[restarted.indexOf('--profile') + 1]).toBe('b');
    expect(restarted[restarted.indexOf('--resume') + 1]).toBe(sessionId);
  }, 60000);

  it('relays the server refusal as the block reason when the transcript is missing', async () => {
    const { block } = await run('/codemie:switch-profile b', { transcript: false });
    expect(block).toEqual({ decision: 'block', reason: 'Finish a conversation turn before switching profiles.' });
  }, 60000);

  it('relays the usage message when no profile is given', async () => {
    const { block } = await run('/codemie:switch-profile', { transcript: true });
    expect(block.decision).toBe('block');
    expect(block.reason).toContain('Usage: /codemie:switch-profile');
  }, 60000);
});
