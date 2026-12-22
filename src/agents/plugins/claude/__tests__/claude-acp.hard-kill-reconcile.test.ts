/**
 * A claude-acp wrapper killed without running its exit path (SIGKILL) leaves an `active` record.
 * The next launch's start pass must finalize it with the line totals of the transcript the
 * agent wrote. Isolated: temp CODEMIE_HOME, temp CLAUDE_CONFIG_DIR; the real hook pipeline runs
 * (dry run), a delivered record is renamed to completed_{id}.
 * @group unit
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync, rmSync, existsSync, readFileSync, realpathSync } from 'fs';
import { tmpdir } from 'os';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const log = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), success: vi.fn() }));
vi.mock('@/utils/logger.js', () => ({
  logger: { ...log, setAgentName: vi.fn(), setSessionId: vi.fn(), setProfileName: vi.fn(), isDebugMode: () => false, runWithContext: (_ctx: unknown, fn: () => unknown) => fn() },
}));

vi.mock('@/providers/plugins/sso/auth/index.js', async (importOriginal) => {
  const { toSSOAuth } = await import('@/providers/plugins/sso/auth/selection.js');
  return {
    ...(await importOriginal<typeof import('@/providers/plugins/sso/auth/index.js')>()),
    resolveAnalyticsSSOAuth: vi.fn(async (ssoUrl: string) =>
      toSSOAuth({ type: 'cookie', record: { cookies: { session: 'abc' }, apiUrl: ssoUrl } }, ssoUrl)),
  };
});

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'acp-fixture.jsonl');
const SESSION_ID = '00000000-0000-4000-8000-0000000000e1';
const OTHER_ID = '00000000-0000-4000-8000-0000000000e2';
const HOUR = 60 * 60 * 1000;
const HOST = 'https://codemie.example.com';
// The fixture's own timestamps are around 2026-11-26; the record starts before them
const RECORD_START = Date.parse('2026-11-26T00:00:00Z');

// A pid verified dead at runtime: walk down from a large value until the kernel reports ESRCH
function findDeadPid(): number {
  for (let pid = 4_194_000; pid > 1_000; pid--) {
    try { process.kill(pid, 0); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ESRCH') return pid; }
  }
  throw new Error('no dead pid found');
}
const DEAD_PID = findDeadPid();

const { reconcileOtherSessions } = await import('@/agents/core/session/stale-session-reconciliation.js');
const { processStartedAt } = await import('@/utils/processes.js');
const { processEvent } = await import('@/cli/commands/hook.js');
const { renameSessionFiles } = await import('@/agents/core/session/session-generation.js');

const launchEnv: NodeJS.ProcessEnv = {
  CODEMIE_URL: HOST,
  CODEMIE_BASE_URL: 'http://127.0.0.1:4000',
  CODEMIE_TARGET_API_URL: `${HOST}/code-assistant-api`,
  CODEMIE_PROFILE_NAME: 'work',
  CODEMIE_CLI_VERSION: '9.9.9',
};

let root: string;
let sessionsDir: string;
let cwd: string;
const saved: Record<string, string | undefined> = {};
const ENV_KEYS = ['CODEMIE_HOME', 'CLAUDE_CONFIG_DIR', 'CODEMIE_SESSION_DRY_RUN', 'CODEMIE_CONV_SYNC_DISABLED'];

function strandedRecord(id: string, workingDirectory: string, extra: Record<string, unknown> = {}): void {
  writeFileSync(join(sessionsDir, `${id}.json`), JSON.stringify({
    sessionId: id, agentName: 'claude-acp', provider: 'ai-run-sso', codemieUrl: HOST,
    ownerPid: DEAD_PID, ownerStartedAt: RECORD_START, startTime: RECORD_START,
    workingDirectory, status: 'active', activeDurationMs: 0,
    correlation: { status: 'matched', retryCount: 0, agentSessionId: id, agentSessionFile: '' },
    ...extra,
  }));
}

function placeTranscript(name: string): void {
  const dir = join(root, 'claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
  mkdirSync(dir, { recursive: true });
  copyFileSync(FIXTURE, join(dir, name));
}

function placeTranscriptText(name: string, text: string): string {
  const dir = join(root, 'claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), text);
  return join(dir, name);
}

function lineTotals(id: string, prefix = ''): { added: number; removed: number } {
  const path = join(sessionsDir, `${prefix}${id}_metrics.jsonl`);
  const deltas = existsSync(path) ? readFileSync(path, 'utf-8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  const ops = deltas.flatMap((d) => d.fileOperations ?? []) as Array<{ linesAdded?: number; linesRemoved?: number }>;
  return {
    added: ops.reduce((s, o) => s + (o.linesAdded ?? 0), 0),
    removed: ops.reduce((s, o) => s + (o.linesRemoved ?? 0), 0),
  };
}

async function startPass(): Promise<void> {
  await reconcileOtherSessions({
    env: launchEnv,
    ownSessionId: 'own',
    pipeline: { processEvent, deliverSession: async (id) => { await renameSessionFiles(id); } },
  }).done;
}

beforeEach(() => {
  vi.clearAllMocks();
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  root = realpathSync(mkdtempSync(join(tmpdir(), 'claude-acp-kill-')));
  cwd = join(root, 'work');
  mkdirSync(cwd);
  process.env.CODEMIE_HOME = join(root, 'codemie');
  sessionsDir = join(root, 'codemie', 'sessions');
  mkdirSync(sessionsDir, { recursive: true });
  process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
  process.env.CODEMIE_SESSION_DRY_RUN = '1';
  process.env.CODEMIE_CONV_SYNC_DISABLED = '1';
  // The analytics API: every request is accepted
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ success: true }), { status: 200, headers: { 'content-type': 'application/json' } })));
});

afterEach(() => {
  vi.unstubAllGlobals();
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
  }
  rmSync(root, { recursive: true, force: true });
});

describe('hard-killed claude-acp record at the next start', () => {
  it('finalizes it as completed with 7 added / 2 removed, counted once over a second pass', async () => {
    strandedRecord(SESSION_ID, cwd);
    placeTranscript('acp.jsonl');

    // Stranded state before reconcile: record still active, no metrics written
    const stranded = JSON.parse(readFileSync(join(sessionsDir, `${SESSION_ID}.json`), 'utf-8'));
    expect(stranded.status).toBe('active');
    expect(existsSync(join(sessionsDir, `${SESSION_ID}_metrics.jsonl`))).toBe(false);
    expect(existsSync(join(sessionsDir, `completed_${SESSION_ID}.json`))).toBe(false);

    await startPass();

    expect(existsSync(join(sessionsDir, `${SESSION_ID}.json`))).toBe(false);
    const done = JSON.parse(readFileSync(join(sessionsDir, `completed_${SESSION_ID}.json`), 'utf-8'));
    expect(done.status).toBe('completed');
    expect(done.endTime).toBeTypeOf('number');
    expect(lineTotals(SESSION_ID, 'completed_')).toEqual({ added: 7, removed: 2 });

    await startPass();
    expect(lineTotals(SESSION_ID, 'completed_')).toEqual({ added: 7, removed: 2 });
  });

  it('gives each of two stranded records in one directory its own transcript and totals, unchanged over a second pass', async () => {
    const SECOND_ID = '00000000-0000-4000-8000-0000000000e3';
    const SECOND_START = Date.parse('2026-11-26T15:00:00Z');
    strandedRecord(SESSION_ID, cwd);
    strandedRecord(SECOND_ID, cwd, { startTime: SECOND_START, ownerStartedAt: SECOND_START });

    // A's chat (14:50, 7 added / 2 removed) began after A's start and before B's; B's chat (16:50) is only
    // the fixture's first Write, under other ids and a later hour: 5 added / 0 removed
    const own = placeTranscriptText('acp-a.jsonl', readFileSync(FIXTURE, 'utf-8'));
    const secondText = readFileSync(FIXTURE, 'utf-8').split('\n').filter(Boolean).slice(0, 2).join('\n')
      .replace(/uuid-/g, 'uuid-b-').replace(/msg_bdrk_/g, 'msg_bdrk_b').replace(/toolu_bdrk_/g, 'toolu_bdrk_b')
      .replace(/2026-11-26T14:/g, '2026-11-26T16:') + '\n';
    const second = placeTranscriptText('acp-b.jsonl', secondText);

    const check = (): void => {
      const a = JSON.parse(readFileSync(join(sessionsDir, `completed_${SESSION_ID}.json`), 'utf-8'));
      const b = JSON.parse(readFileSync(join(sessionsDir, `completed_${SECOND_ID}.json`), 'utf-8'));
      expect([a.status, b.status]).toEqual(['completed', 'completed']);
      expect(a.correlation.agentSessionFile).toBe(own);
      expect(b.correlation.agentSessionFile).toBe(second);
      expect(lineTotals(SESSION_ID, 'completed_')).toEqual({ added: 7, removed: 2 });
      expect(lineTotals(SECOND_ID, 'completed_')).toEqual({ added: 5, removed: 0 });
    };

    await startPass();
    check();
    await startPass();
    check();
  });

  it('counts a chat begun after another agent started in the directory, when the ACP run was killed', async () => {
    const CODEX_ID = '00000000-0000-4000-8000-0000000000e4';
    strandedRecord(SESSION_ID, cwd);
    // codemie-codex starts in the same directory at 15:00 and is still running
    strandedRecord(CODEX_ID, cwd, {
      agentName: 'codex', startTime: Date.parse('2026-11-26T15:00:00Z'), ownerPid: process.pid, ownerStartedAt: processStartedAt(),
    });
    // First chat 14:50 (7 added / 2 removed); second chat 16:50, after codex started (5 added / 0 removed)
    placeTranscriptText('acp-1.jsonl', readFileSync(FIXTURE, 'utf-8'));
    placeTranscriptText('acp-2.jsonl', readFileSync(FIXTURE, 'utf-8').split('\n').filter(Boolean).slice(0, 2).join('\n')
      .replace(/uuid-/g, 'uuid-b-').replace(/msg_bdrk_/g, 'msg_bdrk_b').replace(/toolu_bdrk_/g, 'toolu_bdrk_b')
      .replace(/2026-11-26T14:/g, '2026-11-26T16:') + '\n');

    await startPass();

    expect(JSON.parse(readFileSync(join(sessionsDir, `completed_${SESSION_ID}.json`), 'utf-8')).status).toBe('completed');
    expect(lineTotals(SESSION_ID, 'completed_')).toEqual({ added: 12, removed: 2 });
  });

  it('ends a killed run at its last recorded activity: a chat that began two days later is not counted', async () => {
    // Last active at 14:55, after the first chat (14:50); the next chat is on 2026-11-28 (a terminal-style leftover in the directory)
    strandedRecord(SESSION_ID, cwd, { activityStartedAt: Date.parse('2026-11-26T14:55:00Z') });
    placeTranscriptText('acp-1.jsonl', readFileSync(FIXTURE, 'utf-8'));
    placeTranscriptText('acp-late.jsonl', readFileSync(FIXTURE, 'utf-8').split('\n').filter(Boolean).slice(0, 2).join('\n')
      .replace(/uuid-/g, 'uuid-b-').replace(/msg_bdrk_/g, 'msg_bdrk_b').replace(/toolu_bdrk_/g, 'toolu_bdrk_b')
      .replace(/2026-11-26T14:/g, '2026-11-28T14:') + '\n');

    await startPass();

    expect(JSON.parse(readFileSync(join(sessionsDir, `completed_${SESSION_ID}.json`), 'utf-8')).status).toBe('completed');
    expect(lineTotals(SESSION_ID, 'completed_')).toEqual({ added: 7, removed: 2 });
  });

  it('finalizes a stranded plain claude record without metrics, as on main, whatever transcripts sit in its project dir', async () => {
    strandedRecord(SESSION_ID, cwd, { agentName: 'claude' });
    placeTranscript('terminal.jsonl');

    await startPass();

    expect(existsSync(join(sessionsDir, `${SESSION_ID}.json`))).toBe(false);
    const done = JSON.parse(readFileSync(join(sessionsDir, `completed_${SESSION_ID}.json`), 'utf-8'));
    expect(done.status).toBe('completed');
    expect(lineTotals(SESSION_ID, 'completed_')).toEqual({ added: 0, removed: 0 });
  });

  it('leaves the record of a live owner and other ids untouched', async () => {
    strandedRecord(OTHER_ID, cwd, { ownerPid: process.pid, ownerStartedAt: processStartedAt(), startTime: Date.now() - HOUR });
    const path = join(sessionsDir, `${OTHER_ID}.json`);
    const before = readFileSync(path, 'utf-8');

    await startPass();

    expect(readFileSync(path, 'utf-8')).toBe(before);
  });
});
