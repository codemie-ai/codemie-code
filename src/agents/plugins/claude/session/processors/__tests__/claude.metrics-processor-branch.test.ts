/**
 * Tests that the Claude MetricsProcessor never stores the "HEAD" literal as gitBranch (EPMCDME-16985).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

// Aliased, not relative: a relative specifier copied from the module under test is one
// directory short from here, resolves to nothing, and leaves the real file logger running —
// which opens a write stream under the temp CODEMIE_HOME that afterEach then deletes out
// from under it, failing the run with an unhandled ENOENT.
vi.mock('@/utils/logger.js', () => ({
  logger: {
    debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), success: vi.fn(),
  },
}));

vi.mock('@/utils/security.js', () => ({
  sanitizeLogArgs: (...args: unknown[]) => args,
}));

const SESSION_ID = 'test-session-branch';
const AGENT_SESSION_ID = 'agent-session-branch';

function makeMsgs(gitBranch: string) {
  return [
    {
      uuid: 'u1', type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      timestamp: new Date().toISOString(), sessionId: SESSION_ID,
    },
    {
      uuid: 'a1', type: 'assistant', gitBranch,
      message: {
        id: 'msg-a1', role: 'assistant', content: [{ type: 'text', text: 'ok' }],
        usage: { input_tokens: 10, output_tokens: 5 }, model: 'claude-sonnet-4-6',
      },
      timestamp: new Date().toISOString(), sessionId: SESSION_ID,
    },
  ];
}

describe('MetricsProcessor — gitBranch HEAD guard', () => {
  let tempHome: string;
  let originalCodemieHome: string | undefined;

  beforeEach(() => {
    tempHome = mkdtempSync(join(tmpdir(), 'claude-names-test-'));
    originalCodemieHome = process.env.CODEMIE_HOME;
    process.env.CODEMIE_HOME = tempHome;

    // Pre-create the session record so SessionStore.loadSession returns metadata.
    const sessionsDir = join(tempHome, 'sessions');
    mkdirSync(sessionsDir, { recursive: true });
    writeFileSync(
      join(sessionsDir, `${SESSION_ID}.json`),
      JSON.stringify({
        sessionId: SESSION_ID,
        agentName: 'claude',
        provider: 'ai-run-sso',
        startTime: Date.now(),
        workingDirectory: '/tmp/work',
        status: 'active',
        activeDurationMs: 0,
        sync: { metrics: { processedRecordIds: [] } },
      })
    );

    vi.resetModules();
  });

  afterEach(() => {
    // Windows deletes files asynchronously, so a recursive rmSync can hit ENOTEMPTY/EBUSY right
    // after removing children (force only suppresses ENOENT). Retry, and treat cleanup as
    // best-effort — the OS reclaims the temp dir and a teardown failure must not fail the suite.
    try {
      rmSync(tempHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      /* ignore temp-dir cleanup races */
    }
    if (originalCodemieHome !== undefined) {
      process.env.CODEMIE_HOME = originalCodemieHome;
    } else {
      delete process.env.CODEMIE_HOME;
    }
  });

  function buildSession(messages: unknown[]) {
    return {
      sessionId: SESSION_ID,
      agentName: 'claude',
      agentSessionId: AGENT_SESSION_ID,
      messages,
    } as unknown as import('../../../../core/session/BaseSessionAdapter.js').ParsedSession;
  }

  async function runProcessor(messages: unknown[]) {
    const { MetricsProcessor } = await import('../claude.metrics-processor.js');
    const session = buildSession(messages);
    await new MetricsProcessor().process(session, {} as never);

    // Read the written deltas from the JSONL file
    const metricsPath = join(tempHome, 'sessions', `${SESSION_ID}_metrics.jsonl`);
    if (!existsSync(metricsPath)) {
      return [];
    }
    return readFileSync(metricsPath, 'utf-8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  }

  it('does not store "HEAD" as gitBranch (AC9)', async () => {
    const deltas = await runProcessor(makeMsgs('HEAD'));
    expect(deltas.length).toBeGreaterThan(0);
    expect(deltas[0].gitBranch).toBeFalsy();
  });

  it('keeps a real branch', async () => {
    const deltas = await runProcessor(makeMsgs('feature/x'));
    expect(deltas[0].gitBranch).toBe('feature/x');
  });
});
