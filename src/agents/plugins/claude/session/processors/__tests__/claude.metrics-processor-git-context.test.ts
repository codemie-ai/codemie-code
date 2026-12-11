/**
 * The Claude transcript's `gitBranch: "HEAD"` is never reported as a branch, and the first
 * message cwd that resolves to a repository gives the session record its root, repository
 * and branch (EPMCDME-16985).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

vi.mock('@/utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), success: vi.fn() },
}));

vi.mock('@/utils/security.js', () => ({
  sanitizeLogArgs: (...args: unknown[]) => args,
}));

const CLONE = { root: '/work/parent/clone', repository: 'acme/clone', branch: 'feature/clone' };

vi.mock('@/utils/processes.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/processes.js')>()),
  resolveSessionGitContext: vi.fn(async (dir: string) =>
    dir.startsWith('/work/parent/clone') ? CLONE : undefined),
}));

const SESSION_ID = 'test-session-gitctx';

function assistant(id: string, extra: Record<string, unknown> = {}) {
  return {
    uuid: id,
    type: 'assistant',
    message: {
      id: `msg-${id}`,
      role: 'assistant',
      content: [{ type: 'text', text: 'response' }],
      usage: { input_tokens: 10, output_tokens: 5 },
      model: 'claude-sonnet-4-6',
    },
    timestamp: new Date().toISOString(),
    sessionId: SESSION_ID,
    ...extra,
  };
}

describe('MetricsProcessor — branch normalization and cwd walk-up', () => {
  let tempHome: string;
  let originalCodemieHome: string | undefined;

  function writeRecord(extra: Record<string, unknown>): void {
    writeFileSync(
      join(tempHome, 'sessions', `${SESSION_ID}.json`),
      JSON.stringify({
        sessionId: SESSION_ID,
        agentName: 'claude',
        provider: 'ai-run-sso',
        startTime: Date.now(),
        workingDirectory: '/work/parent',
        status: 'active',
        activeDurationMs: 0,
        sync: { metrics: { processedRecordIds: [] } },
        ...extra,
      })
    );
  }

  beforeEach(() => {
    tempHome = mkdtempSync(join(tmpdir(), 'metrics-gitctx-test-'));
    originalCodemieHome = process.env.CODEMIE_HOME;
    process.env.CODEMIE_HOME = tempHome;
    mkdirSync(join(tempHome, 'sessions'), { recursive: true });
    vi.resetModules();
  });

  afterEach(() => {
    try {
      rmSync(tempHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch { /* ignore cleanup races */ }
    if (originalCodemieHome !== undefined) process.env.CODEMIE_HOME = originalCodemieHome;
    else delete process.env.CODEMIE_HOME;
  });

  async function run(messages: unknown[]) {
    const { MetricsProcessor } = await import('../claude.metrics-processor.js');
    const session = {
      sessionId: SESSION_ID,
      agentName: 'claude',
      agentSessionId: 'agent-gitctx',
      messages,
    } as unknown as import('../../../../../core/session/BaseSessionAdapter.js').ParsedSession;
    await new MetricsProcessor().process(session, {} as never);
    const metricsPath = join(tempHome, 'sessions', `${SESSION_ID}_metrics.jsonl`);
    const deltas = existsSync(metricsPath)
      ? readFileSync(metricsPath, 'utf-8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
      : [];
    const record = JSON.parse(readFileSync(join(tempHome, 'sessions', `${SESSION_ID}.json`), 'utf-8'));
    return { deltas, record };
  }

  it('replaces a "HEAD" transcript branch with the session record branch', async () => {
    writeRecord({ workingDirectory: '/work/other', gitBranch: 'record-branch' });
    const { deltas } = await run([assistant('a1', { gitBranch: 'HEAD' })]);
    expect(deltas[0].gitBranch).toBe('record-branch');
  });

  it('passes a real transcript branch through', async () => {
    writeRecord({ gitBranch: 'record-branch' });
    const { deltas } = await run([assistant('a1', { gitBranch: 'topic' })]);
    expect(deltas[0].gitBranch).toBe('topic');
  });

  it('carries no branch when the record has none either', async () => {
    writeRecord({});
    const { deltas } = await run([assistant('a1', { gitBranch: 'HEAD' })]);
    expect(deltas[0].gitBranch).toBeUndefined();
  });

  it('attributes a non-git-parent session to the first message cwd that resolves, and uses its branch', async () => {
    writeRecord({ workingDirectory: '/work/parent' });
    const { deltas, record } = await run([
      assistant('a1', { cwd: '/work/parent', gitBranch: 'HEAD' }),
      assistant('a2', { cwd: '/work/parent/clone/src', gitBranch: 'HEAD' }),
    ]);

    expect(record.workingDirectory).toBe(CLONE.root);
    expect(record.repository).toBe(CLONE.repository);
    expect(record.gitBranch).toBe(CLONE.branch);
    expect(deltas.every((d) => d.gitBranch === CLONE.branch)).toBe(true);
  });
});
