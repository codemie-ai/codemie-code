import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Session } from '../../../../../agents/core/session/types.js';
import type { ProcessingContext } from '../../../../../agents/core/session/BaseProcessor.js';

const mockLoadSession = vi.fn();
const mockSaveSession = vi.fn().mockResolvedValue(undefined);

vi.mock('../../../../../agents/core/session/SessionStore.js', () => ({
  SessionStore: vi.fn(function (this: Record<string, unknown>) {
    this.loadSession = mockLoadSession;
    this.saveSession = mockSaveSession;
  })
}));

const mockMetricsShouldProcess = vi.fn().mockReturnValue(true);
const mockMetricsProcess = vi.fn().mockResolvedValue({ success: true, message: 'metrics ok' });

vi.mock('../processors/metrics/metrics-sync-processor.js', () => ({
  MetricsSyncProcessor: vi.fn(function (this: Record<string, unknown>) {
    this.name = 'metrics-sync';
    this.priority = 2;
    this.shouldProcess = mockMetricsShouldProcess;
    this.process = mockMetricsProcess;
  })
}));

const mockConvShouldProcess = vi.fn().mockReturnValue(true);
const mockConvProcess = vi.fn().mockResolvedValue({ success: true, message: 'conversations ok' });

vi.mock('../processors/conversations/syncProcessor.js', () => ({
  createSyncProcessor: vi.fn(() => ({
    name: 'conversation-sync',
    priority: 3,
    shouldProcess: mockConvShouldProcess,
    process: mockConvProcess,
  }))
}));

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    sessionId: 'session-1',
    agentName: 'claude',
    provider: 'ai-run-sso',
    startTime: Date.now(),
    workingDirectory: '/tmp/project',
    status: 'active',
    activeDurationMs: 0,
    correlation: {
      status: 'matched',
      agentSessionId: 'agent-session-1',
      agentSessionFile: '/tmp/transcript.jsonl',
      retryCount: 0,
    },
    ...overrides,
  };
}

const context: ProcessingContext = {
  apiBaseUrl: 'https://api.example.com',
  cookies: 'session=abc',
  clientType: 'codemie-cli',
  version: '1.0.0',
  dryRun: false,
};

describe('SessionSyncer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('skips all processors and reports success for an external-resume session', async () => {
    mockLoadSession.mockResolvedValue(makeSession({ origin: 'external-resume' }));

    const { SessionSyncer } = await import('../SessionSyncer.js');
    const syncer = new SessionSyncer();
    const result = await syncer.sync('session-1', context);

    expect(result).toEqual({
      success: true,
      message: 'Sync skipped: external-resume session',
      processorResults: {},
      failedProcessors: [],
    });
    expect(mockMetricsProcess).not.toHaveBeenCalled();
    expect(mockConvProcess).not.toHaveBeenCalled();
    expect(mockSaveSession).not.toHaveBeenCalled();
  });

  it('skips a pending Claude record without a transcript, then processes the same record once matched', async () => {
    const pending = makeSession({ correlation: { status: 'pending', agentSessionId: 'agent-session-1', retryCount: 0 } });
    mockLoadSession.mockResolvedValue(pending);

    const { SessionSyncer } = await import('../SessionSyncer.js');
    const syncer = new SessionSyncer();
    const skipped = await syncer.sync('session-1', context);

    expect(skipped.success).toBe(false);
    expect(skipped.message).toContain('Session not correlated (status: pending)');
    expect(mockMetricsProcess).not.toHaveBeenCalled();

    mockLoadSession.mockResolvedValue(makeSession());
    const processed = await syncer.sync('session-1', context);

    expect(processed.success).toBe(true);
    expect(mockMetricsProcess).toHaveBeenCalledTimes(1);
    expect(mockConvProcess).toHaveBeenCalledTimes(1);
  });

  it('runs processors normally for a codemie-owned session', async () => {
    mockLoadSession.mockResolvedValue(makeSession({ origin: 'codemie' }));

    const { SessionSyncer } = await import('../SessionSyncer.js');
    const syncer = new SessionSyncer();
    const result = await syncer.sync('session-1', context);

    expect(result.success).toBe(true);
    expect(mockMetricsProcess).toHaveBeenCalledTimes(1);
    expect(mockConvProcess).toHaveBeenCalledTimes(1);
  });

  it('runs processors normally for a legacy session with no origin field (back-compat)', async () => {
    mockLoadSession.mockResolvedValue(makeSession());

    const { SessionSyncer } = await import('../SessionSyncer.js');
    const syncer = new SessionSyncer();
    const result = await syncer.sync('session-1', context);

    expect(result.success).toBe(true);
    expect(mockMetricsProcess).toHaveBeenCalledTimes(1);
    expect(mockConvProcess).toHaveBeenCalledTimes(1);
  });

  it('reports an early stop and the processors it skipped instead of "No pending data to sync"', async () => {
    mockLoadSession.mockResolvedValue(makeSession());
    const controller = new AbortController();
    // The abort arrives while the first processor runs, before the second one starts.
    mockMetricsProcess.mockImplementationOnce(async () => {
      controller.abort();
      return { success: true, message: 'metrics ok' };
    });

    const { SessionSyncer } = await import('../SessionSyncer.js');
    const result = await new SessionSyncer().sync('session-1', { ...context, abortSignal: controller.signal });

    expect(result.message).toBe('sync stopped early (aborted), 1 processors skipped');
    expect(mockConvProcess).not.toHaveBeenCalled();
  });

  describe('a processor failure no request explains', () => {
    it("is noted as a local failure on the attempt's signal", async () => {
      mockLoadSession.mockResolvedValue(makeSession());
      mockMetricsProcess.mockImplementationOnce(async () => ({ success: false, message: 'lock timeout' }));
      const { hadLocalFailure } = await import('../bounded-request.js');
      const signal = new AbortController().signal;

      const { SessionSyncer } = await import('../SessionSyncer.js');
      await new SessionSyncer().sync('session-1', { ...context, abortSignal: signal });

      expect(hadLocalFailure(signal)).toBe(true);
    });

    it('is not one when a request outcome explains it (a server answered 503)', async () => {
      mockLoadSession.mockResolvedValue(makeSession());
      const { boundedRequest, hadLocalFailure } = await import('../bounded-request.js');
      const signal = new AbortController().signal;
      mockMetricsProcess.mockImplementationOnce(async (_session: unknown, ctx: ProcessingContext) => {
        const request = boundedRequest(1000, { abortSignal: ctx.abortSignal });
        request.noteAnswer(503, false, false);
        request.dispose();
        return { success: false, message: 'Sync failed: 503' };
      });

      const { SessionSyncer } = await import('../SessionSyncer.js');
      await new SessionSyncer().sync('session-1', { ...context, abortSignal: signal });

      expect(hadLocalFailure(signal)).toBe(false);
    });
  });

  describe('a timer run (stopAtFirstFailure)', () => {
    it('ends at the metrics request answered 503: the conversation processor is not run', async () => {
      mockLoadSession.mockResolvedValue(makeSession());
      const { boundedRequest } = await import('../bounded-request.js');
      mockMetricsProcess.mockImplementationOnce(async (_session: unknown, ctx: ProcessingContext) => {
        const request = boundedRequest(1000, { abortSignal: ctx.abortSignal });
        request.noteAnswer(503, false, false);
        request.dispose();
        return { success: false, message: 'Sync failed: 503' };
      });

      const { SessionSyncer } = await import('../SessionSyncer.js');
      const result = await new SessionSyncer().sync('session-1', { ...context, abortSignal: new AbortController().signal, stopAtFirstFailure: true });

      expect(mockMetricsProcess).toHaveBeenCalledTimes(1);
      expect(mockConvProcess).not.toHaveBeenCalled();
      expect(result.failedProcessors).toEqual(['metrics-sync']);
      expect(result.processorResults['conversation-sync']).toBeUndefined();
    });

    it('a request the caller stopped (not-attempt) does not end the run', async () => {
      mockLoadSession.mockResolvedValue(makeSession());
      const { boundedRequest } = await import('../bounded-request.js');
      mockMetricsProcess.mockImplementationOnce(async (_session: unknown, ctx: ProcessingContext) => {
        // The request's own deadline cut it: a stop, no attempt
        const request = boundedRequest(1000, { abortSignal: ctx.abortSignal, deadlineMs: Date.now() - 1 });
        await new Promise((resolve) => setTimeout(resolve, 5));
        request.noteOutcome(new Error('aborted'));
        request.dispose();
        return { success: true, message: 'Sync deferred' };
      });

      const { SessionSyncer } = await import('../SessionSyncer.js');
      await new SessionSyncer().sync('session-1', { ...context, abortSignal: new AbortController().signal, stopAtFirstFailure: true });

      expect(mockConvProcess).toHaveBeenCalledTimes(1);
    });
  });
});
