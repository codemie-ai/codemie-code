/**
 * claude-acp from the real wrapper start to the real end: the SessionStart hook creates the record,
 * a transcript placed in the run window is located at exit, and its line metrics are recorded.
 * Nothing in the hook pipeline is mocked. Isolated: temp HOME / CODEMIE_HOME / cwd / CLAUDE_CONFIG_DIR,
 * provider 'litellm' so no session metrics are sent.
 * @group unit
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync, realpathSync, utimesSync } from 'fs';
import { tmpdir } from 'os';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

vi.mock('@/utils/logger.js', () => ({
  logger: {
    debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), success: vi.fn(),
    setAgentName: vi.fn(), setSessionId: vi.fn(), setProfileName: vi.fn(),
    runWithContext: (_ctx: unknown, fn: () => unknown) => fn(),
  },
}));

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'acp-fixture.jsonl');
const SESSION_ID = '00000000-0000-4000-8000-0000000000f6';
const KEYS = ['HOME', 'CODEMIE_HOME', 'CLAUDE_CONFIG_DIR', 'CODEMIE_SESSION_ID', 'CODEMIE_PROVIDER', 'CODEMIE_AGENT'] as const;

let root: string;
let cwd: string;
let originalCwd: string;
const saved: Record<string, string | undefined> = {};

const sessionsDir = () => join(root, 'codemie', 'sessions');
// SessionEnd renames the live set to completed_<id>*, so the record and its metrics are read from there once it ends
const readRecord = (prefix = '') => JSON.parse(readFileSync(join(sessionsDir(), `${prefix}${SESSION_ID}.json`), 'utf-8'));

/** The fixture with every timestamp moved so that its first event is `firstMs`. */
function shiftedFixture(firstMs: number): string {
  const text = readFileSync(FIXTURE, 'utf-8');
  const first = Date.parse(/"timestamp":"([^"]+)"/.exec(text)![1]);
  return text.replace(/"timestamp":"([^"]+)"/g, (_m, ts: string) => `"timestamp":"${new Date(Date.parse(ts) - first + firstMs).toISOString()}"`);
}

function lineTotals(): { added: number; removed: number } {
  const path = join(sessionsDir(), `completed_${SESSION_ID}_metrics.jsonl`);
  const deltas = existsSync(path) ? readFileSync(path, 'utf-8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  const ops = deltas.flatMap((d) => d.fileOperations ?? []) as Array<{ linesAdded?: number; linesRemoved?: number }>;
  return {
    added: ops.reduce((s, o) => s + (o.linesAdded ?? 0), 0),
    removed: ops.reduce((s, o) => s + (o.linesRemoved ?? 0), 0),
  };
}

beforeEach(() => {
  for (const key of KEYS) saved[key] = process.env[key];
  originalCwd = process.cwd();
  root = realpathSync(mkdtempSync(join(tmpdir(), 'claude-acp-start-end-')));
  mkdirSync(join(root, 'home'));
  cwd = join(root, 'work');
  mkdirSync(cwd);
  mkdirSync(sessionsDir(), { recursive: true });
  process.env.HOME = join(root, 'home');
  process.env.CODEMIE_HOME = join(root, 'codemie');
  process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
  process.env.CODEMIE_SESSION_ID = SESSION_ID;
  process.env.CODEMIE_PROVIDER = 'litellm';
  process.env.CODEMIE_AGENT = 'claude-acp';
  // The lifecycle reads process.cwd(); make it the temp work directory
  process.chdir(cwd);
  vi.resetModules();
});

afterEach(() => {
  process.chdir(originalCwd);
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
  }
  rmSync(root, { recursive: true, force: true });
});

describe('claude-acp real start -> end', () => {
  it('creates the record at start, then locates the transcript at end and records 7 added / 2 removed', async () => {
    const { ClaudeAcpPluginMetadata } = await import('../claude-acp.plugin.js');
    const env = {
      CODEMIE_SESSION_ID: SESSION_ID, CODEMIE_AGENT: 'claude-acp', CODEMIE_PROVIDER: 'litellm',
      CODEMIE_WRAPPER_PID: String(process.pid), CODEMIE_WRAPPER_STARTED_AT: '1700000000000',
    } as NodeJS.ProcessEnv;

    await ClaudeAcpPluginMetadata.lifecycle!.onSessionStart!(SESSION_ID, env);

    const started = readRecord();
    expect(started).toMatchObject({ sessionId: SESSION_ID, agentName: 'claude-acp', workingDirectory: cwd, status: 'active' });
    expect(started.endTime).toBeUndefined();
    // The wrapper's identity is what lets a later start recognise this run as stranded when the wrapper is killed
    expect(started).toMatchObject({ ownerPid: process.pid, ownerStartedAt: 1700000000000 });

    // A real start records the current time; the transcript begins just after it
    const path = join(root, 'claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), 'acp.jsonl');
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, shiftedFixture(started.startTime + 1000));
    const now = new Date();
    utimesSync(path, now, now);

    await ClaudeAcpPluginMetadata.lifecycle!.onSessionEnd!(0, env);

    expect(lineTotals()).toEqual({ added: 7, removed: 2 });
    const ended = readRecord('completed_');
    expect(ended.status).toBe('completed');
    expect(ended.correlation.agentSessionFile).toBe(path);
    // One record for the run: the live file is gone, only its completed_ copy remains
    expect(readdirSync(sessionsDir()).filter((n) => n.endsWith('.json') && !n.includes('marker'))).toEqual([`completed_${SESSION_ID}.json`]);
  });
});
