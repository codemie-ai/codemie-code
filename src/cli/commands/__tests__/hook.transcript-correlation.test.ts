/**
 * EPMCDME-16974: for the claude agent a SessionStart must not mark a session `matched` from a
 * `transcript_path` that is not on disk.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getCodemiePath } from '../../../utils/paths.js';
import { getSessionPath } from '../../../agents/core/session/session-config.js';
import { logger } from '../../../utils/logger.js';
import type { BaseHookEvent } from '../../../agents/core/types.js';
import type { HookProcessingConfig } from '../hook.js';

const mockWait = vi.fn();

vi.mock('@/agents/core/session/no-transcript-correlation.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/agents/core/session/no-transcript-correlation.js')>();
  return { ...actual, waitForTranscript: (...args: unknown[]) => mockWait(...args) };
});

vi.mock('../../../providers/plugins/sso/index.js', () => ({
  MetricsSender: vi.fn(function (this: Record<string, unknown>) {
    this.sendSessionStart = vi.fn().mockResolvedValue(undefined);
    this.sendSessionEnd = vi.fn().mockResolvedValue(undefined);
  })
}));

vi.mock('../../../providers/plugins/sso/sso.auth.js', () => ({
  CodeMieSSO: vi.fn(function (this: Record<string, unknown>) {
    this.getStoredCredentials = vi.fn().mockResolvedValue({ cookies: { session: 'abc123' } });
  })
}));

const TMP = join(tmpdir(), `codemie-hook-correlation-test-${process.pid}`);

function markerFiles(transcriptPath: string): string[] {
  const dir = getCodemiePath('sessions');
  return readdirSync(dir)
    .filter((file) => file.endsWith('-codemie-marker.json'))
    .map((file) => join(dir, file))
    .filter((file) => JSON.parse(readFileSync(file, 'utf-8')).transcriptPath === transcriptPath);
}

function cleanup(sessionId: string, transcriptPath: string): void {
  const p = getSessionPath(sessionId);
  if (existsSync(p)) rmSync(p, { force: true });
  for (const m of markerFiles(transcriptPath)) rmSync(m, { force: true });
}

function startEvent(claudeSessionId: string, transcriptPath: string, source = 'startup'): BaseHookEvent {
  const event = {
    session_id: claudeSessionId,
    hook_event_name: 'SessionStart',
    transcript_path: transcriptPath,
    permission_mode: 'default',
    cwd: process.cwd(),
    source,
  };
  return event as unknown as BaseHookEvent;
}

describe('hook.ts SessionStart transcript correlation', () => {
  const baseConfig: Omit<HookProcessingConfig, 'sessionId'> = {
    agentName: 'claude',
    provider: 'ai-run-sso',
    ssoUrl: 'https://sso.example.invalid',
    syncApiUrl: 'https://api.example.invalid',
  };

  beforeEach(() => {
    mkdirSync(TMP, { recursive: true });
    mkdirSync(getCodemiePath('sessions'), { recursive: true });
    mockWait.mockReset();
  });

  afterEach(() => {
    rmSync(TMP, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('matches a claude session whose transcript is present', async () => {
    const sessionId = 'test-corr-present';
    const transcriptPath = join(TMP, 'claude-present.jsonl');
    writeFileSync(transcriptPath, '{"type":"user"}\n');
    cleanup(sessionId, transcriptPath);
    mockWait.mockResolvedValue(true);

    const { processEvent } = await import('../hook.js');
    await processEvent(startEvent('claude-present', transcriptPath), { ...baseConfig, sessionId });

    const saved = JSON.parse(readFileSync(getSessionPath(sessionId), 'utf-8'));
    expect(saved.correlation.status).toBe('matched');
    expect(saved.correlation.agentSessionFile).toBe(transcriptPath);
    expect(mockWait).toHaveBeenCalledTimes(1);
    expect(mockWait.mock.calls[0][0]).toBe(transcriptPath);
    expect(markerFiles(transcriptPath)).toHaveLength(1);
    cleanup(sessionId, transcriptPath);
  });

  it('leaves a claude session pending, with no path or marker, when the transcript never appears', async () => {
    const sessionId = 'test-corr-missing';
    const transcriptPath = join(TMP, 'claude-missing.jsonl');
    cleanup(sessionId, transcriptPath);
    mockWait.mockResolvedValue(false);
    const warn = vi.spyOn(logger, 'warn');
    const info = vi.spyOn(logger, 'info');

    const { processEvent } = await import('../hook.js');
    await processEvent(startEvent('claude-missing', transcriptPath), { ...baseConfig, sessionId });

    const saved = JSON.parse(readFileSync(getSessionPath(sessionId), 'utf-8'));
    expect(saved.correlation.status).toBe('pending');
    expect(saved.correlation.agentSessionFile).toBeUndefined();
    expect(saved.correlation.agentSessionId).toBe('claude-missing');
    expect(info).toHaveBeenCalledWith(expect.stringContaining('not written yet'));
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('not written yet'));
    expect(markerFiles(transcriptPath)).toHaveLength(0);
    cleanup(sessionId, transcriptPath);
  });

  it('does not wait or change correlation for a non-claude agent with a missing file', async () => {
    const sessionId = 'test-corr-codex';
    const transcriptPath = join(TMP, 'codex-missing.jsonl');
    cleanup(sessionId, transcriptPath);

    const { processEvent } = await import('../hook.js');
    await processEvent(startEvent('codex-missing', transcriptPath), { ...baseConfig, agentName: 'codex', sessionId });

    const saved = JSON.parse(readFileSync(getSessionPath(sessionId), 'utf-8'));
    expect(saved.correlation.status).toBe('matched');
    expect(mockWait).not.toHaveBeenCalled();
    cleanup(sessionId, transcriptPath);
  });

  it('does not mark a live claude record matched on re-entry when the transcript is absent', async () => {
    const sessionId = 'test-corr-reentry';
    const transcriptPath = join(TMP, 'claude-reentry.jsonl');
    cleanup(sessionId, transcriptPath);
    writeFileSync(
      getSessionPath(sessionId),
      JSON.stringify({
        sessionId,
        agentName: 'claude',
        provider: 'ai-run-sso',
        startTime: Date.now() - 1000,
        workingDirectory: process.cwd(),
        status: 'active',
        activeDurationMs: 5,
        correlation: { status: 'pending', agentSessionId: 'claude-reentry', retryCount: 0 },
      })
    );
    mockWait.mockResolvedValue(false);

    const { processEvent } = await import('../hook.js');
    await processEvent(startEvent('claude-reentry', transcriptPath, 'compact'), { ...baseConfig, sessionId });

    const saved = JSON.parse(readFileSync(getSessionPath(sessionId), 'utf-8'));
    expect(saved.correlation.status).not.toBe('matched');
    expect(saved.correlation.agentSessionFile).toBeUndefined();
    expect(markerFiles(transcriptPath)).toHaveLength(0);
    cleanup(sessionId, transcriptPath);
  });

  it('skips the wait on re-entry of a record already matched to a transcript file', async () => {
    const sessionId = 'test-corr-matched';
    const transcriptPath = join(TMP, 'claude-matched.jsonl');
    cleanup(sessionId, transcriptPath);
    writeFileSync(
      getSessionPath(sessionId),
      JSON.stringify({
        sessionId,
        agentName: 'claude',
        provider: 'ai-run-sso',
        startTime: Date.now() - 1000,
        workingDirectory: process.cwd(),
        status: 'active',
        activeDurationMs: 5,
        correlation: { status: 'matched', agentSessionId: 'claude-matched', agentSessionFile: transcriptPath, retryCount: 0 },
      })
    );

    const { processEvent } = await import('../hook.js');
    await processEvent(startEvent('claude-matched', transcriptPath, 'compact'), { ...baseConfig, sessionId });

    const saved = JSON.parse(readFileSync(getSessionPath(sessionId), 'utf-8'));
    expect(mockWait).not.toHaveBeenCalled();
    expect(saved.correlation.status).toBe('matched');
    expect(saved.correlation.agentSessionFile).toBe(transcriptPath);
    cleanup(sessionId, transcriptPath);
  });

  it('waits for the transcript before taking the reconcile lock of a new generation', async () => {
    const sessionId = 'test-corr-lock-order';
    const transcriptPath = join(TMP, 'claude-lock-order.jsonl');
    cleanup(sessionId, transcriptPath);
    writeFileSync(
      getSessionPath(sessionId),
      JSON.stringify({
        sessionId,
        agentName: 'claude',
        provider: 'ai-run-sso',
        startTime: Date.now() - 1000,
        workingDirectory: process.cwd(),
        status: 'active',
        activeDurationMs: 5,
        correlation: { status: 'matched', agentSessionId: 'claude-old-generation', retryCount: 0 },
      })
    );
    const { reconcileLockPath } = await import('../../../agents/core/session/stale-session-reconciliation.js');
    let lockHeldDuringWait: boolean | undefined;
    mockWait.mockImplementation(async () => {
      lockHeldDuringWait = existsSync(reconcileLockPath(sessionId));
      return false;
    });

    const { processEvent } = await import('../hook.js');
    await processEvent(startEvent('claude-new-generation', transcriptPath, 'clear'), { ...baseConfig, sessionId });

    expect(mockWait).toHaveBeenCalledTimes(1);
    expect(lockHeldDuringWait).toBe(false);
    cleanup(sessionId, transcriptPath);
  });

  describe('mid-session correlation of a pending record', () => {
    function eventNamed(name: string, claudeSessionId: string, transcriptPath?: string): BaseHookEvent {
      return {
        session_id: claudeSessionId,
        hook_event_name: name,
        ...(transcriptPath ? { transcript_path: transcriptPath } : {}),
        permission_mode: 'default',
        cwd: process.cwd(),
      } as unknown as BaseHookEvent;
    }

    function writePending(sessionId: string, claudeSessionId: string, agentName = 'claude'): void {
      writeFileSync(
        getSessionPath(sessionId),
        JSON.stringify({
          sessionId,
          agentName,
          provider: 'ai-run-sso',
          startTime: Date.now() - 1000,
          workingDirectory: process.cwd(),
          status: 'active',
          activeDurationMs: 5,
          correlation: { status: 'pending', agentSessionId: claudeSessionId, retryCount: 0 },
        })
      );
    }

    const readSaved = (sessionId: string) => JSON.parse(readFileSync(getSessionPath(sessionId), 'utf-8'));

    it('SessionStart leaves the record pending, then Stop correlates it once the transcript is written', async () => {
      const sessionId = 'test-corr-stop-later';
      const transcriptPath = join(TMP, 'claude-stop-later.jsonl');
      cleanup(sessionId, transcriptPath);
      mockWait.mockResolvedValue(false);

      const { processEvent } = await import('../hook.js');
      await processEvent(startEvent('claude-stop-later', transcriptPath), { ...baseConfig, sessionId });
      expect(readSaved(sessionId).correlation.status).toBe('pending');

      writeFileSync(transcriptPath, '{"type":"user"}\n');
      await processEvent(eventNamed('Stop', 'claude-stop-later', transcriptPath), { ...baseConfig, sessionId });

      const saved = readSaved(sessionId);
      expect(saved.correlation.status).toBe('matched');
      expect(saved.correlation.agentSessionFile).toBe(transcriptPath);
      cleanup(sessionId, transcriptPath);
    });

    it('Stop keeps a pending record pending while the transcript is still absent', async () => {
      const sessionId = 'test-corr-stop-absent';
      const transcriptPath = join(TMP, 'claude-stop-absent.jsonl');
      cleanup(sessionId, transcriptPath);
      writePending(sessionId, 'claude-stop-absent');

      const { processEvent } = await import('../hook.js');
      await processEvent(eventNamed('Stop', 'claude-stop-absent', transcriptPath), { ...baseConfig, sessionId });

      const saved = readSaved(sessionId);
      expect(saved.correlation.status).toBe('pending');
      expect(saved.correlation.agentSessionFile).toBeUndefined();
      cleanup(sessionId, transcriptPath);
    });

    it('SessionEnd afterwards keeps the file Stop recorded', async () => {
      const sessionId = 'test-corr-stop-then-end';
      const transcriptPath = join(TMP, 'claude-stop-then-end.jsonl');
      cleanup(sessionId, transcriptPath);
      writePending(sessionId, 'claude-stop-then-end');
      writeFileSync(transcriptPath, '{"type":"user"}\n');

      const { processEvent } = await import('../hook.js');
      await processEvent(eventNamed('Stop', 'claude-stop-then-end', transcriptPath), { ...baseConfig, sessionId });
      await processEvent(eventNamed('SessionEnd', 'claude-stop-then-end', join(TMP, 'other.jsonl')), { ...baseConfig, sessionId });

      expect(readSaved(sessionId).correlation.agentSessionFile).toBe(transcriptPath);
      cleanup(sessionId, transcriptPath);
    });

    it('UserPromptSubmit correlates a pending record when transcript_path exists, and does nothing while it is absent', async () => {
      const sessionId = 'test-corr-prompt';
      const transcriptPath = join(TMP, 'claude-prompt.jsonl');
      cleanup(sessionId, transcriptPath);
      writePending(sessionId, 'claude-prompt');
      writeFileSync(transcriptPath, '{"type":"user"}\n');

      const promptConfig = (id: string): HookProcessingConfig => ({ agentName: 'claude', provider: 'litellm', sessionId: id } as HookProcessingConfig);
      const { processEvent } = await import('../hook.js');
      await processEvent(eventNamed('UserPromptSubmit', 'claude-prompt', join(TMP, 'not-yet.jsonl')), promptConfig(sessionId));
      expect(readSaved(sessionId).correlation.status).toBe('pending');

      await processEvent(eventNamed('UserPromptSubmit', 'claude-prompt', transcriptPath), promptConfig(sessionId));
      const saved = readSaved(sessionId);
      expect(saved.correlation.status).toBe('matched');
      expect(saved.correlation.agentSessionFile).toBe(transcriptPath);
      cleanup(sessionId, transcriptPath);
    });

    it("Stop leaves a non-claude agent's record untouched", async () => {
      const sessionId = 'test-corr-stop-codex';
      const transcriptPath = join(TMP, 'codex-stop.jsonl');
      cleanup(sessionId, transcriptPath);
      writePending(sessionId, 'codex-stop', 'codex');
      writeFileSync(transcriptPath, '{"type":"user"}\n');

      const { processEvent } = await import('../hook.js');
      await processEvent(eventNamed('Stop', 'codex-stop', transcriptPath), { ...baseConfig, agentName: 'codex', sessionId });

      const saved = readSaved(sessionId);
      expect(saved.correlation.status).toBe('pending');
      expect(saved.correlation.agentSessionFile).toBeUndefined();
      cleanup(sessionId, transcriptPath);
    });
  });
});
