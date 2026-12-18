import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { Session } from '@/agents/core/session/types.js';
import { logger } from '@/utils/logger.js';

const saveSession = vi.fn().mockResolvedValue(undefined);
const loadSession = vi.fn();
const release = vi.fn().mockResolvedValue(undefined);
const acquirePidLock = vi.fn();

vi.mock('@/agents/core/session/SessionStore.js', () => ({
  SessionStore: vi.fn(function (this: Record<string, unknown>) {
    this.saveSession = saveSession;
    this.loadSession = loadSession;
  })
}));

vi.mock('@/utils/pid-lock.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/pid-lock.js')>()),
  acquirePidLock: (...args: unknown[]) => acquirePidLock(...args),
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

  it('leaves a claude record unmatched and warns when the transcript is missing after a prompt', async () => {
    const { recordLocatedTranscript } = await import('../session-record-updates.js');
    const rec = { ...record('claude'), activeDurationMs: 1500 };
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);

    await recordLocatedTranscript(rec, join(dir, 'missing.jsonl'));

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('still absent'));
    warn.mockRestore();
    expect(saveSession).not.toHaveBeenCalled();
    expect(rec.correlation.status).toBe('pending');
    expect(rec.correlation.agentSessionFile).toBeUndefined();
  });

  it('warns when the transcript is missing and a prompt is still in progress', async () => {
    const { recordLocatedTranscript } = await import('../session-record-updates.js');
    const rec = { ...record('claude'), activityStartedAt: 1000 };
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);

    await recordLocatedTranscript(rec, join(dir, 'missing.jsonl'));

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('still absent'));
    warn.mockRestore();
  });

  it('does not warn when a claude session ended before any prompt', async () => {
    const { recordLocatedTranscript } = await import('../session-record-updates.js');
    const rec = { ...record('claude'), activeDurationMs: 0, activityStartedAt: undefined };
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const debug = vi.spyOn(logger, 'debug').mockImplementation(() => undefined);

    await recordLocatedTranscript(rec, join(dir, 'missing.jsonl'));

    expect(warn).not.toHaveBeenCalled();
    expect(debug).toHaveBeenCalledWith(expect.stringContaining('before any prompt'));
    warn.mockRestore();
    debug.mockRestore();
    expect(saveSession).not.toHaveBeenCalled();
    expect(rec.correlation.status).toBe('pending');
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

describe('recordPendingTranscript', () => {
  let dir: string;
  let path: string;
  const options = { hookProcess: true };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'record-pending-'));
    path = join(dir, 'present.jsonl');
    writeFileSync(path, '{}\n');
    saveSession.mockClear();
    loadSession.mockReset();
    release.mockClear();
    acquirePidLock.mockReset();
    acquirePidLock.mockResolvedValue({ release });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('correlates a pending record once the transcript exists', async () => {
    const { recordPendingTranscript } = await import('../session-record-updates.js');
    const later = join(dir, 'later.jsonl');
    loadSession.mockResolvedValue(record('claude'));
    await recordPendingTranscript('rec-1', later, options, 'native-1');
    expect(saveSession).not.toHaveBeenCalled();

    writeFileSync(later, '{}\n');
    await recordPendingTranscript('rec-1', later, options, 'native-1');

    expect(saveSession).toHaveBeenCalledTimes(1);
    expect(saveSession.mock.calls[0][0].correlation).toMatchObject({ status: 'matched', agentSessionFile: later });
    expect(acquirePidLock).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ mode: 'try' }));
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('leaves a matched record untouched and takes no lock', async () => {
    const { recordPendingTranscript } = await import('../session-record-updates.js');
    const rec = record('claude');
    rec.correlation = { ...rec.correlation, status: 'matched' };
    loadSession.mockResolvedValue(rec);
    await recordPendingTranscript('rec-1', path, options, 'native-1');
    expect(saveSession).not.toHaveBeenCalled();
    expect(acquirePidLock).not.toHaveBeenCalled();
  });

  it('takes no lock for a record of another agent', async () => {
    const { recordPendingTranscript } = await import('../session-record-updates.js');
    loadSession.mockResolvedValue(record('codex'));
    await recordPendingTranscript('rec-1', path, options, 'native-1');
    expect(saveSession).not.toHaveBeenCalled();
    expect(acquirePidLock).not.toHaveBeenCalled();
  });

  it('takes no lock for the record of another generation', async () => {
    const { recordPendingTranscript } = await import('../session-record-updates.js');
    loadSession.mockResolvedValue(record('claude'));
    await recordPendingTranscript('rec-1', path, options, 'native-other-generation');
    expect(saveSession).not.toHaveBeenCalled();
    expect(acquirePidLock).not.toHaveBeenCalled();
  });

  it('re-reads under the lock and keeps a record matched meanwhile', async () => {
    const { recordPendingTranscript } = await import('../session-record-updates.js');
    const matchedMeanwhile = record('claude');
    matchedMeanwhile.correlation = { ...matchedMeanwhile.correlation, status: 'matched' };
    loadSession.mockResolvedValueOnce(record('claude')).mockResolvedValueOnce(matchedMeanwhile);
    await recordPendingTranscript('rec-1', path, options, 'native-1');
    expect(acquirePidLock).toHaveBeenCalledTimes(1);
    expect(saveSession).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('keeps a different stored file', async () => {
    const { recordPendingTranscript } = await import('../session-record-updates.js');
    const rec = record('claude');
    rec.correlation = { ...rec.correlation, agentSessionFile: '/other.jsonl' };
    loadSession.mockResolvedValue(rec);
    await recordPendingTranscript('rec-1', path, options, 'native-1');
    expect(saveSession).not.toHaveBeenCalled();
    expect(rec.correlation.agentSessionFile).toBe('/other.jsonl');
  });

  it('leaves a pending record pending while the transcript is absent, saving nothing and taking no lock', async () => {
    const { recordPendingTranscript } = await import('../session-record-updates.js');
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    loadSession.mockResolvedValue(record('claude'));
    await recordPendingTranscript('rec-1', join(dir, 'missing.jsonl'), options, 'native-1');
    expect(saveSession).not.toHaveBeenCalled();
    expect(acquirePidLock).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('treats an unreadable transcript as present, like the SessionEnd path', async () => {
    const { recordPendingTranscript } = await import('../session-record-updates.js');
    const unreadable = join(dir, 'unreadable.jsonl');
    writeFileSync(unreadable, '{}\n');
    chmodSync(unreadable, 0o000);
    loadSession.mockResolvedValue(record('claude'));
    await recordPendingTranscript('rec-1', unreadable, options, 'native-1');
    chmodSync(unreadable, 0o600);
    expect(saveSession).toHaveBeenCalledTimes(1);
    expect(saveSession.mock.calls[0][0].correlation).toMatchObject({ status: 'matched', agentSessionFile: unreadable });
  });

  it('ignores a non-claude record', async () => {
    const { recordPendingTranscript } = await import('../session-record-updates.js');
    loadSession.mockResolvedValue(record('codex'));
    await recordPendingTranscript('rec-1', path, options, 'native-1');
    expect(saveSession).not.toHaveBeenCalled();
  });

  it('ignores a shared-store path', async () => {
    const { recordPendingTranscript } = await import('../session-record-updates.js');
    const shared = join(dir, 'store.db');
    writeFileSync(shared, 'x');
    loadSession.mockResolvedValue(record('claude'));
    await recordPendingTranscript('rec-1', shared, options, 'native-1');
    expect(saveSession).not.toHaveBeenCalled();
    expect(acquirePidLock).not.toHaveBeenCalled();
  });

  it('writes nothing when the reconcile lock is not obtained, without waiting', async () => {
    const { recordPendingTranscript } = await import('../session-record-updates.js');
    acquirePidLock.mockResolvedValue(null);
    loadSession.mockResolvedValue(record('claude'));
    await recordPendingTranscript('rec-1', path, options, 'native-1');
    expect(saveSession).not.toHaveBeenCalled();
    expect(loadSession).toHaveBeenCalledTimes(1);
    expect(acquirePidLock.mock.calls[0][1]).toMatchObject({ mode: 'try' });
  });

  it('takes no lock when the caller already holds it', async () => {
    const { recordPendingTranscript } = await import('../session-record-updates.js');
    loadSession.mockResolvedValue(record('claude'));
    await recordPendingTranscript('rec-1', path, { holdsReconcileLock: true }, 'native-1');
    expect(acquirePidLock).not.toHaveBeenCalled();
    expect(saveSession).toHaveBeenCalledTimes(1);
  });

  it("leaves another generation's record untouched", async () => {
    const { recordPendingTranscript } = await import('../session-record-updates.js');
    loadSession.mockResolvedValue(record('claude'));
    await recordPendingTranscript('rec-1', path, options, 'native-OTHER');
    expect(saveSession).not.toHaveBeenCalled();
  });

  it('re-reads the record under the lock so a concurrent start-id write is kept', async () => {
    const { recordPendingTranscript } = await import('../session-record-updates.js');
    const fresh = { ...record('claude'), startMetricSessionId: 'start-id' } as Session;
    loadSession.mockResolvedValue(fresh);
    await recordPendingTranscript('rec-1', path, options, 'native-1');
    expect(loadSession).toHaveBeenCalledTimes(2);
    expect(saveSession.mock.calls[0][0]).toMatchObject({ startMetricSessionId: 'start-id', correlation: { status: 'matched' } });
  });

  it('never throws when the record cannot be read before the lock', async () => {
    const { recordPendingTranscript } = await import('../session-record-updates.js');
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    loadSession.mockRejectedValue(new Error('boom'));
    await expect(recordPendingTranscript('rec-1', path, options, 'native-1')).resolves.toBeUndefined();
    expect(acquirePidLock).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('never throws, and releases the lock, when the record cannot be read under it', async () => {
    const { recordPendingTranscript } = await import('../session-record-updates.js');
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    loadSession.mockResolvedValueOnce(record('claude')).mockRejectedValueOnce(new Error('boom'));
    await expect(recordPendingTranscript('rec-1', path, options, 'native-1')).resolves.toBeUndefined();
    expect(release).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});
