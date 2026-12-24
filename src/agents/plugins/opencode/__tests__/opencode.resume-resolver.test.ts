/**
 * @group unit
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, utimesSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

vi.mock('@/utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const probeSessions = vi.fn();
vi.mock('../opencode.resume-storage.js', () => ({ probeSessions }));

const { resolveOpenCodeResume } = await import('../opencode.resume-resolver.js');

const STORAGE = '/fake/storage';
let dir: string;

interface Fixture {
  sessionId: string;
  agentName?: string;
  origin?: string;
  conversationId?: string;
  history?: string[];
  fileName?: string;
}

function writeRecord(f: Fixture): void {
  const conversations: Record<string, unknown> = {};
  if (f.conversationId) conversations.conversationId = f.conversationId;
  if (f.history) {
    conversations.historyIndexByConversation = Object.fromEntries(f.history.map((id) => [id, {}]));
  }
  writeFileSync(
    join(dir, f.fileName ?? `${f.sessionId}.json`),
    JSON.stringify({
      sessionId: f.sessionId,
      agentName: f.agentName ?? 'codemie-code',
      ...(f.origin && { origin: f.origin }),
      sync: { conversations },
    }),
  );
}

const resolve = (resumeId: string, agentName = 'codemie-code') =>
  resolveOpenCodeResume({ resumeId, agentName, storagePath: STORAGE, sessionsDir: dir });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'oc-resolver-'));
  probeSessions.mockReset();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('resolveOpenCodeResume: ses_ id', () => {
  it('resolves from an own record without reading storage', async () => {
    writeRecord({ sessionId: 'cm-1', conversationId: 'ses_abc' });
    expect(await resolve('ses_abc')).toMatchObject({ supported: true, owned: true, nativeResumeId: 'ses_abc' });
    expect(probeSessions).not.toHaveBeenCalled();
  });

  it('still resolves an own-record hit when storage is unreadable', async () => {
    writeRecord({ sessionId: 'cm-1', history: ['ses_abc'] });
    probeSessions.mockResolvedValue({ state: 'unreadable', reason: 'EACCES' });
    expect(await resolve('ses_abc')).toMatchObject({ owned: true, nativeResumeId: 'ses_abc' });
  });

  it('gives owned:false for an external-resume record', async () => {
    writeRecord({ sessionId: 'cm-1', conversationId: 'ses_abc', origin: 'external-resume' });
    expect(await resolve('ses_abc')).toMatchObject({ owned: false, nativeResumeId: 'ses_abc' });
  });

  it('ignores records of another agent and falls back to storage (owned:false)', async () => {
    writeRecord({ sessionId: 'cm-1', conversationId: 'ses_abc', agentName: 'opencode' });
    probeSessions.mockResolvedValue({ state: 'ok', updated: new Map([['ses_abc', 5]]) });
    expect(await resolve('ses_abc')).toMatchObject({ supported: true, owned: false, nativeResumeId: 'ses_abc' });
    expect(probeSessions).toHaveBeenCalledWith(STORAGE, ['ses_abc']);
  });

  it('fails with (a) when storage has no such id', async () => {
    probeSessions.mockResolvedValue({ state: 'absent' });
    expect(await resolve('ses_nope')).toEqual({
      supported: true,
      owned: false,
      failure: 'No session found for id ses_nope',
    });
  });

  it('fails with (c) when storage is unreadable', async () => {
    probeSessions.mockResolvedValue({ state: 'unreadable', reason: 'EACCES' });
    expect(await resolve('ses_nope')).toEqual({
      supported: true,
      owned: false,
      failure: `OpenCode storage at ${STORAGE} cannot be read (EACCES), so id ses_nope cannot be checked`,
    });
  });
});

describe('resolveOpenCodeResume: CodeMie id', () => {
  it('fails with (a) when no record matches', async () => {
    expect(await resolve('missing-id')).toMatchObject({ failure: 'No session found for id missing-id' });
  });

  it('does not treat a leading-dash id as ses_', async () => {
    const result = await resolve('-ses_abc');
    expect(result.failure).toBe('No session found for id -ses_abc');
    expect(probeSessions).not.toHaveBeenCalled();
  });

  it('only considers records of the given agent', async () => {
    writeRecord({ sessionId: 'cm-1', conversationId: 'ses_abc', agentName: 'opencode' });
    expect(await resolve('cm-1')).toMatchObject({ failure: 'No session found for id cm-1' });
  });

  it('fails with (b) when the record has no ses_ candidate', async () => {
    writeRecord({ sessionId: 'cm-1', conversationId: 'not-a-ses-id' });
    expect(await resolve('cm-1')).toEqual({
      supported: true,
      owned: false,
      failure:
        'Session cm-1 exists but has no recorded OpenCode session id (its conversation did not finish syncing), so it cannot be resumed by this id',
    });
  });

  it('resolves through the sibling generation that has a ses_ id when the newest record has none', async () => {
    writeRecord({ sessionId: 'cm-1', conversationId: 'ses_sibling', fileName: 'cm-1-1.json' });
    writeRecord({ sessionId: 'cm-1', conversationId: 'not-a-ses-id', fileName: 'cm-1-2.json' });
    utimesSync(join(dir, 'cm-1-1.json'), new Date(1000), new Date(1000));
    utimesSync(join(dir, 'cm-1-2.json'), new Date(2000), new Date(2000));
    expect(await resolve('cm-1')).toMatchObject({ supported: true, nativeResumeId: 'ses_sibling' });
  });

  it('uses a single candidate with no storage read', async () => {
    writeRecord({ sessionId: 'cm-1', conversationId: 'ses_one' });
    expect(await resolve('cm-1')).toMatchObject({ supported: true, owned: true, nativeResumeId: 'ses_one' });
    expect(probeSessions).not.toHaveBeenCalled();
  });

  it('marks an external-resume record as not owned', async () => {
    writeRecord({ sessionId: 'cm-1', conversationId: 'ses_one', origin: 'external-resume' });
    expect(await resolve('cm-1')).toMatchObject({ owned: false, nativeResumeId: 'ses_one' });
  });

  it('picks the most recently updated candidate, not conversationId or map order', async () => {
    writeRecord({ sessionId: 'cm-1', conversationId: 'ses_old', history: ['ses_new', 'ses_old'] });
    probeSessions.mockResolvedValue({
      state: 'ok',
      updated: new Map([['ses_old', 10], ['ses_new', 20]]),
    });
    expect(await resolve('cm-1')).toMatchObject({ nativeResumeId: 'ses_new' });
    expect(probeSessions).toHaveBeenCalledWith(STORAGE, expect.arrayContaining(['ses_old', 'ses_new']));
  });

  it('prefers a candidate with a time over one without', async () => {
    writeRecord({ sessionId: 'cm-1', conversationId: 'ses_a', history: ['ses_b'] });
    probeSessions.mockResolvedValue({ state: 'ok', updated: new Map([['ses_b', 1]]) });
    expect(await resolve('cm-1')).toMatchObject({ nativeResumeId: 'ses_b' });
  });

  it('breaks an equal-time tie by conversationId, then the greater id', async () => {
    writeRecord({ sessionId: 'cm-1', conversationId: 'ses_a', history: ['ses_b'] });
    probeSessions.mockResolvedValue({ state: 'ok', updated: new Map([['ses_a', 5], ['ses_b', 5]]) });
    expect(await resolve('cm-1')).toMatchObject({ nativeResumeId: 'ses_a' });

    writeRecord({ sessionId: 'cm-2', history: ['ses_a', 'ses_c'] });
    probeSessions.mockResolvedValue({ state: 'ok', updated: new Map([['ses_a', 5], ['ses_c', 5]]) });
    expect(await resolve('cm-2')).toMatchObject({ nativeResumeId: 'ses_c' });
  });

  it('falls back to conversationId, else the greater id, when storage gives no times', async () => {
    writeRecord({ sessionId: 'cm-1', conversationId: 'ses_a', history: ['ses_b'] });
    probeSessions.mockResolvedValue({ state: 'absent' });
    expect(await resolve('cm-1')).toMatchObject({ nativeResumeId: 'ses_a' });

    writeRecord({ sessionId: 'cm-2', history: ['ses_a', 'ses_c'] });
    probeSessions.mockResolvedValue({ state: 'unreadable', reason: 'boom' });
    expect(await resolve('cm-2')).toMatchObject({ nativeResumeId: 'ses_c' });
  });

  it('passes the given storage path to the probe', async () => {
    writeRecord({ sessionId: 'cm-1', history: ['ses_a', 'ses_b'] });
    probeSessions.mockResolvedValue({ state: 'absent' });
    await resolveOpenCodeResume({
      resumeId: 'cm-1',
      agentName: 'codemie-code',
      storagePath: '/other/storage',
      sessionsDir: dir,
    });
    expect(probeSessions).toHaveBeenCalledWith('/other/storage', expect.any(Array));
  });

  it('never throws', async () => {
    writeRecord({ sessionId: 'cm-1', history: ['ses_a', 'ses_b'] });
    probeSessions.mockRejectedValue(new Error('boom'));
    expect(await resolve('cm-1')).toMatchObject({ supported: true, nativeResumeId: 'ses_b' });
  });
});
