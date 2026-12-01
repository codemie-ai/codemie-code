import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { Session } from '@/agents/core/session/types.js';
import { logger } from '@/utils/logger.js';

const saveSession = vi.fn().mockResolvedValue(undefined);

vi.mock('@/agents/core/session/SessionStore.js', () => ({
  SessionStore: vi.fn(function (this: Record<string, unknown>) {
    this.saveSession = saveSession;
  })
}));

function record(agentName: string): Session {
  return {
    sessionId: 'rec-1',
    agentName,
    provider: 'ai-run-sso',
    startTime: 1,
    workingDirectory: '/tmp',
    status: 'active',
    activeDurationMs: 0,
    correlation: { status: 'pending', agentSessionId: 'native-1', retryCount: 0 },
  } as Session;
}

describe('recordLocatedTranscript', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'record-located-'));
    saveSession.mockClear();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('leaves a claude record unmatched when the transcript is missing', async () => {
    const { recordLocatedTranscript } = await import('../session-record-updates.js');
    const rec = record('claude');
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);

    await recordLocatedTranscript(rec, join(dir, 'missing.jsonl'));

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('still absent'));
    warn.mockRestore();
    expect(saveSession).not.toHaveBeenCalled();
    expect(rec.correlation.status).toBe('pending');
    expect(rec.correlation.agentSessionFile).toBeUndefined();
  });

  it('matches a claude record when the transcript exists', async () => {
    const { recordLocatedTranscript } = await import('../session-record-updates.js');
    const path = join(dir, 'present.jsonl');
    writeFileSync(path, '{}\n');
    const rec = record('claude');

    await recordLocatedTranscript(rec, path);

    expect(saveSession).toHaveBeenCalledTimes(1);
    expect(rec.correlation).toMatchObject({ status: 'matched', agentSessionFile: path });
  });

  it('still matches a non-claude record whose path is missing', async () => {
    const { recordLocatedTranscript } = await import('../session-record-updates.js');
    const path = join(dir, 'missing.jsonl');
    const rec = record('codex');

    await recordLocatedTranscript(rec, path);

    expect(saveSession).toHaveBeenCalledTimes(1);
    expect(rec.correlation).toMatchObject({ status: 'matched', agentSessionFile: path });
  });
});
