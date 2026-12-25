/**
 * A claude-acp run names only its first transcript but marks every transcript of the run as
 * CodeMie-owned; the later chats must be counted inside the run's record, not again as `claude`
 * sessions. Real loader and aggregator over temp CODEMIE_HOME / CLAUDE_CONFIG_DIR / HOME.
 * @group unit
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('@/utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), success: vi.fn() },
}));

const RUN_ID = '00000000-0000-4000-8000-0000000000a7';
const KEYS = ['HOME', 'CODEMIE_HOME', 'CLAUDE_CONFIG_DIR'] as const;
const saved: Record<string, string | undefined> = {};

let root: string;
let sessionsDir: string;
let projectDir: string;
let cwd: string;

/** A chat of `lines` added lines: one Write tool call and its result, as the ACP adapter writes them. */
function transcript(name: string, sessionId: string, lines: number, startMs: number): string {
  const content = Array.from({ length: lines }, (_, i) => `line ${i + 1}`).join('\n') + '\n';
  const common = { userType: 'external', entrypoint: 'sdk-cli', cwd, sessionId, version: '2.1.331', gitBranch: 'HEAD', isSidechain: false };
  const toolId = `toolu_${sessionId}`;
  const assistant = {
    ...common, type: 'assistant', uuid: `${sessionId}-a`, parentUuid: `${sessionId}-u`, timestamp: new Date(startMs).toISOString(),
    message: {
      model: 'claude-sonnet-4-6', id: `msg_${sessionId}`, type: 'message', role: 'assistant',
      content: [{ type: 'tool_use', id: toolId, name: 'Write', input: { file_path: '/tmp/x.txt', content } }],
      usage: { input_tokens: 10, output_tokens: 20, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    },
  };
  const result = {
    ...common, type: 'user', uuid: `${sessionId}-r`, parentUuid: `${sessionId}-a`, timestamp: new Date(startMs + 1000).toISOString(),
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: 'File created successfully' }] },
    toolUseResult: { type: 'create', filePath: '/tmp/x.txt', content, structuredPatch: [], originalFile: null },
  };
  const path = join(projectDir, name);
  writeFileSync(path, [assistant, result].map((l) => JSON.stringify(l)).join('\n') + '\n');
  return path;
}

/** The run's completed record with its metrics: 8 added lines over both chats, the first transcript named. */
function writeRun(firstTranscript: string, agentName = 'claude-acp'): void {
  writeFileSync(join(sessionsDir, `completed_${RUN_ID}.json`), JSON.stringify({
    sessionId: RUN_ID, agentName, provider: 'ai-run-sso', startTime: Date.parse('2026-06-08T10:00:00Z'), endTime: Date.parse('2026-06-08T11:00:00Z'),
    workingDirectory: cwd, status: 'completed', activeDurationMs: 0,
    correlation: { status: 'matched', retryCount: 0, agentSessionId: 'a1', agentSessionFile: firstTranscript },
  }));
  writeFileSync(join(sessionsDir, `completed_${RUN_ID}_metrics.jsonl`), JSON.stringify({
    recordId: 'r1', sessionId: RUN_ID, agentSessionId: 'a1', timestamp: Date.parse('2026-06-08T10:01:00Z'), syncStatus: 'synced',
    tools: { Write: 2 }, toolStatus: { Write: { success: 2, failure: 0 } },
    fileOperations: [{ type: 'write', path: '/tmp/x.txt', linesAdded: 8 }],
  }) + '\n');
}

async function load(includeExternal: boolean) {
  const { loadAnalytics } = await import('../analytics-core.js');
  const { SessionsSource } = await import('../sources/sessions-source.js');
  const result = await loadAnalytics(new SessionsSource(), {}, includeExternal, false);
  if (result.kind !== 'ok') throw new Error(`analytics returned ${result.kind}`);
  return {
    sessions: result.analytics.projects.flatMap((p) => p.branches.flatMap((b) => b.sessions)).map((s) => ({ id: s.sessionId, agent: s.agentName, provider: s.provider })),
    lines: result.analytics.totalLinesAdded,
    tokens: Object.fromEntries([...result.costResult.index.values()].map((c) => [c.sessionId, c.tokens.total])),
  };
}

beforeEach(() => {
  for (const key of KEYS) saved[key] = process.env[key];
  root = realpathSync(mkdtempSync(join(tmpdir(), 'native-acp-')));
  cwd = join(root, 'work');
  mkdirSync(cwd);
  mkdirSync(join(root, 'home'));
  process.env.HOME = join(root, 'home');
  process.env.CODEMIE_HOME = join(root, 'codemie');
  process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
  sessionsDir = join(root, 'codemie', 'sessions');
  mkdirSync(sessionsDir, { recursive: true });
  projectDir = join(root, 'claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
  mkdirSync(projectDir, { recursive: true });
  vi.resetModules();
});

afterEach(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
  }
  rmSync(root, { recursive: true, force: true });
});

describe('native loader — later chats of a claude-acp run', () => {
  async function runWithTwoChats(): Promise<void> {
    const { writeOwnershipMarker } = await import('@/agents/core/session/session-origin-audit.js');
    const first = transcript('a1.jsonl', 'a1', 3, Date.parse('2026-06-08T10:01:00Z'));
    const second = transcript('a2.jsonl', 'a2', 5, Date.parse('2026-06-08T10:30:00Z'));
    writeRun(first);
    writeOwnershipMarker(first, RUN_ID, 'claude-acp');
    writeOwnershipMarker(second, RUN_ID, 'claude-acp');
  }

  it.each([false, true])('counts the run once, with 8 added lines (external sessions included: %s)', async (includeExternal) => {
    await runWithTwoChats();
    const out = await load(includeExternal);
    expect(out.sessions.map((s) => s.id)).toEqual([RUN_ID]);
    expect(out.lines).toBe(8);
  });

  it('keeps the transcript of an unrelated agent marker as before: a pi marker does not make a transcript tracked', async () => {
    const { writeOwnershipMarker } = await import('@/agents/core/session/session-origin-audit.js');
    const first = transcript('a1.jsonl', 'a1', 3, Date.parse('2026-06-08T10:01:00Z'));
    const second = transcript('a2.jsonl', 'a2', 5, Date.parse('2026-06-08T10:30:00Z'));
    writeRun(first, 'pi');
    writeOwnershipMarker(second, RUN_ID, 'pi');
    const { realNativeDeps } = await import('../native-loader.js');
    const tracked = realNativeDeps.trackedLogPaths();
    expect(tracked.has(realNativeDeps.realPath(first))).toBe(true);
    expect(tracked.has(realNativeDeps.realPath(second))).toBe(false);
  });

  it('does not track a claude-acp marked transcript whose session record does not exist', async () => {
    const { writeOwnershipMarker } = await import('@/agents/core/session/session-origin-audit.js');
    const orphan = transcript('a2.jsonl', 'a2', 5, Date.parse('2026-06-08T10:30:00Z'));
    writeOwnershipMarker(orphan, RUN_ID, 'claude-acp');
    const { realNativeDeps } = await import('../native-loader.js');
    expect(realNativeDeps.trackedLogPaths().has(realNativeDeps.realPath(orphan))).toBe(false);
  });

  it('tracks a marked transcript of a live (not yet completed) record too', async () => {
    const { writeOwnershipMarker } = await import('@/agents/core/session/session-origin-audit.js');
    const first = transcript('a1.jsonl', 'a1', 3, Date.parse('2026-06-08T10:01:00Z'));
    const second = transcript('a2.jsonl', 'a2', 5, Date.parse('2026-06-08T10:30:00Z'));
    writeFileSync(join(sessionsDir, `${RUN_ID}.json`), JSON.stringify({
      sessionId: RUN_ID, agentName: 'claude-acp', provider: 'ai-run-sso', startTime: 1, status: 'active',
      correlation: { status: 'matched', retryCount: 0, agentSessionFile: first },
    }));
    writeOwnershipMarker(second, RUN_ID, 'claude-acp');
    const { realNativeDeps } = await import('../native-loader.js');
    expect(realNativeDeps.trackedLogPaths().has(realNativeDeps.realPath(second))).toBe(true);
  });
});
