/**
 * `codemie hook` answers the plugin's /codemie:switch-profile command on UserPromptSubmit: it forwards the request
 * to the launcher's switch socket and blocks the prompt, before the analytics auth gate runs.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('@/providers/plugins/sso/sso.auth-gate.js', () => ({
  ensureCodeMieSsoAuth: vi.fn(async () => ({ ok: true })),
  ensureCodeMieSsoAuthOrWait: vi.fn(async () => ({ ok: true })),
}));
vi.mock('@/utils/logger.js', () => ({
  logger: {
    info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), close: vi.fn(),
    setAgentName: vi.fn(), setSessionId: vi.fn(), setProfileName: vi.fn(),
    runWithContext: vi.fn((_context: unknown, fn: () => Promise<unknown>) => fn()),
  },
}));
vi.mock('@/agents/core/session/SessionStore.js', () => ({
  SessionStore: vi.fn(function () {
    return { startActivityTracking: vi.fn(), loadSession: vi.fn(async () => null) };
  }),
}));

import { processEvent } from '../hook.js';
import { ensureCodeMieSsoAuthOrWait } from '@/providers/plugins/sso/sso.auth-gate.js';
import type { BaseHookEvent } from '@/agents/core/types.js';

const promptEvent = (prompt: string): BaseHookEvent =>
  ({ session_id: 'agent-session-1', hook_event_name: 'UserPromptSubmit', transcript_path: '/t/x.jsonl', prompt }) as BaseHookEvent;

describe.skipIf(process.platform === 'win32')('codemie hook switch check', () => {
  const originalEnv = { ...process.env };
  let dir: string;
  let server: Server;
  let received: Array<Record<string, unknown>>;
  let stdout: ReturnType<typeof vi.spyOn>;

  const decisions = (): unknown[] => stdout.mock.calls.map((c) => JSON.parse(String(c[0])));

  beforeEach(async () => {
    vi.clearAllMocks();
    received = [];
    dir = mkdtempSync(join(tmpdir(), 'hsw-'));
    server = createServer((conn) => {
      let data = '';
      conn.on('data', (chunk) => {
        data += chunk;
        if (!data.includes('\n')) return;
        received.push(JSON.parse(data.trim()));
        conn.end(JSON.stringify({ reason: 'switched' }));
      });
    });
    await new Promise<void>((done) => server.listen(join(dir, 's.sock'), done));
    process.env.CODEMIE_AGENT = 'claude';
    process.env.CODEMIE_SESSION_ID = 'codemie-session-1';
    process.env.CODEMIE_CLAUDE_SWITCH_SOCKET = join(dir, 's.sock');
    stdout = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    server.close();
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('blocks only /codemie:switch-profile and ignores other prompts', async () => {
    await processEvent(promptEvent('/codemie:switch-profile b'));
    expect(received).toEqual([{ profile: 'b', id: 'agent-session-1', transcript: '/t/x.jsonl' }]);
    expect(decisions()).toEqual([{ decision: 'block', reason: 'switched' }]);
    // The switch command returns before the analytics auth gate.
    expect(ensureCodeMieSsoAuthOrWait).not.toHaveBeenCalled();

    received = [];
    stdout.mockClear();
    await processEvent(promptEvent('/codemie:switch-profile'));
    expect(received).toEqual([{ profile: undefined, id: 'agent-session-1', transcript: '/t/x.jsonl' }]);

    for (const prompt of ['hello', '/codemie:other b', '/codemie-cli:switch-profile b', '/codemie-switch-profile b']) {
      received = [];
      stdout.mockClear();
      await processEvent(promptEvent(prompt));
      expect(received).toEqual([]);
      expect(decisions()).toEqual([]);
    }
    expect(ensureCodeMieSsoAuthOrWait).toHaveBeenCalled();
  });

  it('still blocks with the default reason when the launcher cannot be reached', async () => {
    process.env.CODEMIE_CLAUDE_SWITCH_SOCKET = join(dir, 'missing.sock');
    await processEvent(promptEvent('/codemie:switch-profile b'));
    expect(decisions()).toEqual([{ decision: 'block', reason: 'Profile switching is unavailable in this session.' }]);
  });
});

describe('codemie hook switch check without a launcher socket', () => {
  const originalEnv = { ...process.env };
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  let stdout: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.CODEMIE_AGENT = 'claude';
    process.env.CODEMIE_SESSION_ID = 'codemie-session-1';
    stdout = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', originalPlatform);
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  it('makes no decision when CODEMIE_CLAUDE_SWITCH_SOCKET is unset or empty', async () => {
    delete process.env.CODEMIE_CLAUDE_SWITCH_SOCKET;
    await processEvent(promptEvent('/codemie:switch-profile b'));
    process.env.CODEMIE_CLAUDE_SWITCH_SOCKET = '';
    await processEvent(promptEvent('/codemie:switch-profile b'));
    expect(stdout).not.toHaveBeenCalled();
  });

  it('makes no decision on win32 even when a socket path is set', async () => {
    // The path is never connected to: the check returns before createConnection on win32.
    process.env.CODEMIE_CLAUDE_SWITCH_SOCKET = join(tmpdir(), 'hsw-never-opened.sock');
    Object.defineProperty(process, 'platform', { value: 'win32' });
    await processEvent(promptEvent('/codemie:switch-profile b'));
    expect(stdout).not.toHaveBeenCalled();
  });
});
