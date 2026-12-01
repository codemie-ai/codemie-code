/**
 * Unit tests for MetricsDataLoader's session-id filtering — regression coverage for
 * the bug where `--session <id>` silently matched every session.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { MetricsDataLoader, type RawSessionData } from '../data-loader.js';
import { AnalyticsAggregator } from '../aggregator.js';
import { parseDateOnly } from '../../../../utils/date-filter.js';

// A hook run before each read of a file, so a test can remove a record between the folder's listing and its read.
const fsHooks = vi.hoisted(() => ({ beforeRead: null as ((path: string) => void) | null }));
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  const readFileSync = ((path: Parameters<typeof actual.readFileSync>[0], ...rest: unknown[]) => {
    fsHooks.beforeRead?.(String(path));
    return (actual.readFileSync as (...args: unknown[]) => unknown)(path, ...rest);
  }) as typeof actual.readFileSync;
  return { ...actual, readFileSync, default: { ...actual, readFileSync } };
});

function rawSession(sessionId: string): RawSessionData {
  return {
    sessionId,
    startEvent: {
      recordId: sessionId,
      type: 'session_start',
      timestamp: 1000,
      codeMieSessionId: sessionId,
      agentName: 'claude',
      syncStatus: 'synced',
      data: {
        provider: 'anthropic',
        workingDirectory: '/tmp/project',
        startTime: 1000,
      },
    },
    deltas: [],
  };
}

describe('MetricsDataLoader.sessionMatchesFilter', () => {
  it('matches when sessionId equals the filter sessionId', () => {
    const loader = new MetricsDataLoader('/nonexistent');
    const session = rawSession('abc-123');
    expect(loader.sessionMatchesFilter(session, { sessionId: 'abc-123' })).toBe(true);
  });

  it('rejects when sessionId differs from the filter sessionId', () => {
    const loader = new MetricsDataLoader('/nonexistent');
    const session = rawSession('abc-123');
    expect(loader.sessionMatchesFilter(session, { sessionId: 'other-999' })).toBe(false);
  });

  it('matches any session when no sessionId filter is set', () => {
    const loader = new MetricsDataLoader('/nonexistent');
    const session = rawSession('abc-123');
    expect(loader.sessionMatchesFilter(session, { agentName: 'claude' })).toBe(true);
  });
});

describe('MetricsDataLoader.sessionMatchesFilter — inclusive date-only --to', () => {
  const startedAt = (iso: string): RawSessionData => {
    const session = rawSession('s');
    session.startEvent.data.startTime = Date.parse(iso);
    return session;
  };
  const filter = {
    fromDate: parseDateOnly('2026-10-25', 'from')!,
    toDate: parseDateOnly('2026-10-25', 'to')!,
  };

  it.each([
    ['2026-10-24T12:00:00Z', false],
    ['2026-10-25T09:00:00Z', true],
    ['2026-10-25T18:00:00Z', true],
    ['2026-10-26T09:00:00Z', false],
  ])('session starting %s matches --from D --to D: %s', (iso, expected) => {
    const loader = new MetricsDataLoader('/nonexistent');
    expect(loader.sessionMatchesFilter(startedAt(iso), filter)).toBe(expected);
  });
});

describe('MetricsDataLoader.loadSessions — completed_ prefixed sessions', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'data-loader-test-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function writeCompletedSession(id: string): void {
    writeFileSync(
      join(dir, `completed_${id}.json`),
      JSON.stringify({
        startTime: 1000,
        endTime: 2000,
        status: 'completed',
        agentName: 'claude',
        provider: 'anthropic',
        workingDirectory: '/tmp/project',
      })
    );
  }

  it('derives the bare UUID (not "completed_<uuid>") as sessionId', () => {
    const sessionId = 'eddd66b2-0e73-4167-841c-9263207870ae';
    writeCompletedSession(sessionId);

    const loader = new MetricsDataLoader(dir);
    const sessions = loader.loadSessions();

    expect(sessions).toHaveLength(1);
    expect(sessions[0].sessionId).toBe(sessionId);
  });

  it('filters to exactly the requested completed session by bare UUID', () => {
    const target = 'eddd66b2-0e73-4167-841c-9263207870ae';
    const other = '086cca74-d58d-4007-a529-fa73910c085e';
    writeCompletedSession(target);
    writeCompletedSession(other);

    const loader = new MetricsDataLoader(dir);
    const sessions = loader.loadSessions({ sessionId: target });

    expect(sessions).toHaveLength(1);
    expect(sessions[0].sessionId).toBe(target);
  });

  it('still reads deltas from the completed_-prefixed metrics file', () => {
    const sessionId = 'eddd66b2-0e73-4167-841c-9263207870ae';
    writeCompletedSession(sessionId);
    const delta = { recordId: 'd1', sessionId, syncStatus: 'synced', gitBranch: 'main' };
    writeFileSync(join(dir, `completed_${sessionId}_metrics.jsonl`), JSON.stringify(delta) + '\n');

    const loader = new MetricsDataLoader(dir);
    const sessions = loader.loadSessions({ sessionId });

    expect(sessions).toHaveLength(1);
    expect(sessions[0].deltas).toHaveLength(1);
  });

  it('does not double-count a session when both the active and completed_ filenames exist for the same id', () => {
    const sessionId = 'eddd66b2-0e73-4167-841c-9263207870ae';
    // Simulate an interrupted/non-atomic hook.ts rename: both filenames present at once.
    writeFileSync(
      join(dir, `${sessionId}.json`),
      JSON.stringify({
        startTime: 1000,
        agentName: 'claude',
        provider: 'anthropic',
        workingDirectory: '/tmp/project',
      })
    );
    writeCompletedSession(sessionId);

    const loader = new MetricsDataLoader(dir);
    const sessions = loader.loadSessions();

    expect(sessions).toHaveLength(1);
    expect(sessions[0].sessionId).toBe(sessionId);
  });

  it('returns null and skips the session when neither filename variant exists', () => {
    const loader = new MetricsDataLoader(dir);
    // Filter targets an id with no backing file at all.
    const sessions = loader.loadSessions({ sessionId: 'no-such-session' });

    expect(sessions).toHaveLength(0);
  });

  it('resolves the .json and _metrics.jsonl suffixes independently when only one has been renamed', () => {
    const sessionId = 'eddd66b2-0e73-4167-841c-9263207870ae';
    // Active metadata file, but the metrics file was already renamed to completed_ (partial rename).
    writeFileSync(
      join(dir, `${sessionId}.json`),
      JSON.stringify({
        startTime: 1000,
        agentName: 'claude',
        provider: 'anthropic',
        workingDirectory: '/tmp/project',
      })
    );
    const delta = { recordId: 'd1', sessionId, syncStatus: 'synced', gitBranch: 'main' };
    writeFileSync(join(dir, `completed_${sessionId}_metrics.jsonl`), JSON.stringify(delta) + '\n');

    const loader = new MetricsDataLoader(dir);
    const sessions = loader.loadSessions({ sessionId });

    expect(sessions).toHaveLength(1);
    expect(sessions[0].deltas).toHaveLength(1);
  });

  it('populates agentSessionFile from correlation.agentSessionFile for a completed_ session', () => {
    const sessionId = 'eddd66b2-0e73-4167-841c-9263207870ae';
    const agentSessionFile = '/home/user/.claude/projects/proj/native-log.jsonl';
    writeFileSync(
      join(dir, `completed_${sessionId}.json`),
      JSON.stringify({
        startTime: 1000,
        endTime: 2000,
        status: 'completed',
        agentName: 'claude',
        provider: 'anthropic',
        workingDirectory: '/tmp/project',
        correlation: { status: 'matched', agentSessionId: 'native-1', agentSessionFile, retryCount: 0 },
      })
    );

    const loader = new MetricsDataLoader(dir);
    const sessions = loader.loadSessions({ sessionId });

    expect(sessions).toHaveLength(1);
    expect(sessions[0].agentSessionFile).toBe(agentSessionFile);
  });

  it('takes runtimeCheckpoint.transcriptPath when the agentSessionFile is gone (a Desktop folder switch)', () => {
    const sessionId = 'eddd66b2-0e73-4167-841c-9263207870ae';
    const livePath = join(dir, 'folder-b-transcript.jsonl');
    writeFileSync(livePath, '');
    writeFileSync(
      join(dir, `completed_${sessionId}.json`),
      JSON.stringify({
        startTime: 1000,
        endTime: 2000,
        status: 'completed',
        agentName: 'claude-desktop',
        provider: 'ai-run-sso',
        workingDirectory: '/tmp/folder-a',
        correlation: { status: 'matched', agentSessionId: 'native-1', agentSessionFile: join(dir, 'folder-a-gone.jsonl'), retryCount: 0 },
        runtimeCheckpoint: { externalSessionId: 'local_1', transcriptPath: livePath, lastDiscoveredAt: 2000 },
      })
    );

    const sessions = new MetricsDataLoader(dir).loadSessions({ sessionId });

    expect(sessions[0].agentSessionFile).toBe(livePath);
  });

  it('keeps the agentSessionFile when the runtimeCheckpoint transcript is gone too', () => {
    const sessionId = 'eddd66b2-0e73-4167-841c-9263207870ae';
    const gone = join(dir, 'folder-a-gone.jsonl');
    writeFileSync(
      join(dir, `completed_${sessionId}.json`),
      JSON.stringify({
        startTime: 1000,
        endTime: 2000,
        status: 'completed',
        agentName: 'claude-desktop',
        provider: 'ai-run-sso',
        workingDirectory: '/tmp/folder-a',
        correlation: { status: 'matched', agentSessionId: 'native-1', agentSessionFile: gone, retryCount: 0 },
        runtimeCheckpoint: { externalSessionId: 'local_1', transcriptPath: join(dir, 'folder-b-gone.jsonl'), lastDiscoveredAt: 2000 },
      })
    );

    const sessions = new MetricsDataLoader(dir).loadSessions({ sessionId });

    expect(sessions[0].agentSessionFile).toBe(gone);
  });

  it('leaves agentSessionFile undefined when the session has no correlation', () => {
    const sessionId = 'eddd66b2-0e73-4167-841c-9263207870ae';
    writeCompletedSession(sessionId); // helper writes no correlation key

    const loader = new MetricsDataLoader(dir);
    const sessions = loader.loadSessions({ sessionId });

    expect(sessions).toHaveLength(1);
    expect(sessions[0].agentSessionFile).toBeUndefined();
  });

  it('leaves agentSessionFile undefined when correlation is present but not yet matched (no file)', () => {
    const sessionId = 'eddd66b2-0e73-4167-841c-9263207870ae';
    writeFileSync(
      join(dir, `completed_${sessionId}.json`),
      JSON.stringify({
        startTime: 1000,
        endTime: 2000,
        status: 'completed',
        agentName: 'claude',
        provider: 'anthropic',
        workingDirectory: '/tmp/project',
        // Correlation exists but never matched a native log: no agentSessionFile.
        correlation: { status: 'pending', retryCount: 2 },
      })
    );

    const loader = new MetricsDataLoader(dir);
    const sessions = loader.loadSessions({ sessionId });

    expect(sessions).toHaveLength(1);
    expect(sessions[0].agentSessionFile).toBeUndefined();
  });
});

describe('MetricsDataLoader.loadSessions — marker sidecars and malformed records', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'data-loader-marker-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function writeSession(id: string, agentName: string): void {
    writeFileSync(
      join(dir, `${id}.json`),
      JSON.stringify({ startTime: 1000, agentName, provider: 'ai-run-sso', workingDirectory: '/tmp/p' })
    );
  }

  it('ignores ownership marker sidecars so an agent filter still returns valid sessions', () => {
    writeSession('copilot-1', 'copilot-cli');
    writeSession('claude-1', 'claude');
    writeFileSync(join(dir, 'abc-codemie-marker.json'), JSON.stringify({ codemieSessionId: 'copilot-1' }));

    const sessions = new MetricsDataLoader(dir).loadSessions({ agentName: 'copilot-cli' });

    expect(sessions.map(s => s.sessionId)).toEqual(['copilot-1']);
  });

  it('skips malformed and agent-less records without hiding valid sessions', () => {
    writeSession('copilot-1', 'copilot-cli');
    writeFileSync(join(dir, 'broken.json'), '{not json');
    writeFileSync(join(dir, 'noagent.json'), JSON.stringify({ startTime: 1000 }));

    const sessions = new MetricsDataLoader(dir).loadSessions({ agentName: 'copilot-cli' });

    expect(sessions.map(s => s.sessionId)).toEqual(['copilot-1']);
  });

  it('keeps the unfiltered behaviour for other agents', () => {
    writeSession('claude-1', 'claude');
    writeSession('copilot-1', 'copilot-cli');

    expect(new MetricsDataLoader(dir).loadSessions({ agentName: 'claude' }).map(s => s.sessionId)).toEqual([
      'claude-1',
    ]);
    expect(new MetricsDataLoader(dir).loadSessions()).toHaveLength(2);
  });

  it('leaves out a record whose agentName is present and not a string', () => {
    writeSession('claude-1', 'claude');
    for (const [id, agentName] of [['num', 123], ['bool', true], ['obj', {}]] as const) {
      writeFileSync(join(dir, `${id}.json`), JSON.stringify({ startTime: 1000, agentName }));
    }

    expect(new MetricsDataLoader(dir).loadSessions().map(s => s.sessionId)).toEqual(['claude-1']);
  });

  it('keeps a record whose agentName is null or missing', () => {
    writeFileSync(join(dir, 'nullagent.json'), JSON.stringify({ startTime: 1000, agentName: null }));
    writeFileSync(join(dir, 'noagent.json'), JSON.stringify({ startTime: 1000 }));

    expect(new MetricsDataLoader(dir).loadSessions().map(s => s.sessionId).sort()).toEqual(['noagent', 'nullagent']);
  });

  it('answers no session for a folder of records with non-string agentName alone', () => {
    writeFileSync(join(dir, 'num.json'), JSON.stringify({ startTime: 1000, agentName: 123 }));

    expect(new MetricsDataLoader(dir).loadSessions()).toEqual([]);
  });
});

describe('MetricsDataLoader.readSessions — broken records left out', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'data-loader-left-out-'));
  });

  afterEach(() => {
    fsHooks.beforeRead = null;
    rmSync(dir, { recursive: true, force: true });
  });

  function writeRecord(id: string, body: Record<string, unknown>): void {
    writeFileSync(join(dir, `${id}.json`), JSON.stringify({ startTime: 1000, provider: 'ai-run-sso', workingDirectory: '/tmp/p', ...body }));
  }

  it('lists the records whose agentName is not text or that do not parse, sorted by path, and answers the other sessions', () => {
    writeRecord('valid', { agentName: 'claude' });
    writeRecord('z-num', { agentName: 123 });
    writeFileSync(join(dir, 'a-broken.json'), '{not json');
    writeRecord('resumed', { agentName: 'claude', origin: 'external-resume' });

    const loader = new MetricsDataLoader(dir);
    const { sessions, leftOut } = loader.readSessions();

    expect(sessions.map(s => s.sessionId)).toEqual(['valid']);
    expect(leftOut).toEqual([
      { file: join(dir, 'a-broken.json'), reason: 'unparsable' },
      { file: join(dir, 'z-num.json'), reason: 'agent_name_not_text' },
    ]);
    expect(loader.loadSessions().map(s => s.sessionId)).toEqual(['valid']);
  });

  it('answers a record whose agentName is null as a session and does not list it', () => {
    writeRecord('nullagent', { agentName: null });

    const { sessions, leftOut } = new MetricsDataLoader(dir).readSessions();

    expect(sessions.map(s => s.sessionId)).toEqual(['nullagent']);
    expect(leftOut).toEqual([]);
  });

  it('lists a broken record only when it was written at or after fromDate, and every one with no fromDate', () => {
    writeFileSync(join(dir, 'old.json'), '{not json');
    writeFileSync(join(dir, 'new.json'), '{not json');
    utimesSync(join(dir, 'old.json'), new Date('2026-09-01T00:00:00Z'), new Date('2026-09-01T00:00:00Z'));
    utimesSync(join(dir, 'new.json'), new Date('2026-10-15T00:00:00Z'), new Date('2026-10-15T00:00:00Z'));
    const loader = new MetricsDataLoader(dir);

    expect(loader.readSessions({ fromDate: new Date('2026-10-01T00:00:00Z') }).leftOut).toEqual([
      { file: join(dir, 'new.json'), reason: 'unparsable' },
    ]);
    expect(loader.readSessions().leftOut).toEqual([
      { file: join(dir, 'new.json'), reason: 'unparsable' },
      { file: join(dir, 'old.json'), reason: 'unparsable' },
    ]);
  });

  it('does not list a record removed after the folder was listed and answers the other sessions', () => {
    writeRecord('valid', { agentName: 'claude' });
    writeRecord('gone', { agentName: 'claude' });
    fsHooks.beforeRead = (path) => {
      if (path === join(dir, 'gone.json')) unlinkSync(path);
    };

    const { sessions, leftOut } = new MetricsDataLoader(dir).readSessions();

    expect(sessions.map(s => s.sessionId)).toEqual(['valid']);
    expect(leftOut).toEqual([]);
  });

  it('edge: does not list a record whose read is held by another process and answers the other sessions', () => {
    writeRecord('valid', { agentName: 'claude' });
    writeRecord('busy', { agentName: 'claude' });
    fsHooks.beforeRead = (path) => {
      if (path === join(dir, 'busy.json')) {
        throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      }
    };

    const { sessions, leftOut } = new MetricsDataLoader(dir).readSessions();

    expect(sessions.map(s => s.sessionId)).toEqual(['valid']);
    expect(leftOut).toEqual([]);
  });

  it('edge: lists a record whose content is the JSON null as unparsable and answers the other sessions', () => {
    writeRecord('valid', { agentName: 'claude' });
    writeFileSync(join(dir, 'nullrecord.json'), 'null');

    const { sessions, leftOut } = new MetricsDataLoader(dir).readSessions();

    expect(sessions.map(s => s.sessionId)).toEqual(['valid']);
    expect(leftOut).toEqual([{ file: join(dir, 'nullrecord.json'), reason: 'unparsable' }]);
  });

  it('edge: lists records whose content is a JSON number, string or array as unparsable and answers the other sessions', () => {
    writeRecord('valid', { agentName: 'claude' });
    writeFileSync(join(dir, 'numberrecord.json'), '5');
    writeFileSync(join(dir, 'stringrecord.json'), '"text"');
    writeFileSync(join(dir, 'arrayrecord.json'), '[]');

    const { sessions, leftOut } = new MetricsDataLoader(dir).readSessions();

    expect(sessions.map(s => s.sessionId)).toEqual(['valid']);
    expect(leftOut).toEqual([
      { file: join(dir, 'arrayrecord.json'), reason: 'unparsable' },
      { file: join(dir, 'numberrecord.json'), reason: 'unparsable' },
      { file: join(dir, 'stringrecord.json'), reason: 'unparsable' },
    ]);
  });
});

describe('MetricsDataLoader.loadSessions — /clear generations', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'data-loader-gen-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function writeRecord(name: string, extra: Record<string, unknown> = {}): void {
    writeFileSync(
      join(dir, name),
      JSON.stringify({ startTime: 1000, endTime: 2000, status: 'completed', agentName: 'claude', provider: 'ai-run-sso', workingDirectory: '/tmp/p', ...extra })
    );
  }

  it('--session <uuid> also selects a generation /clear re-keyed under a fresh id (its originSessionId)', () => {
    const id = 'eddd66b2-0e73-4167-841c-9263207870ae';
    const requeued = '5b0c0f4e-1a2b-4c3d-8e9f-0a1b2c3d4e5f';
    writeRecord(`completed_${id}.json`);
    writeRecord(`completed_${requeued}.json`, { sessionId: requeued, originSessionId: id });
    writeRecord('completed_086cca74-d58d-4007-a529-fa73910c085e.json');

    const sessions = new MetricsDataLoader(dir).loadSessions({ sessionId: id });

    expect(sessions.map((s) => s.sessionId).sort()).toEqual([requeued, id].sort());
  });

  it('--session <uuid> selects the uuid and its generations <uuid>-<gen>, nothing else', () => {
    const id = 'eddd66b2-0e73-4167-841c-9263207870ae';
    writeRecord(`completed_${id}.json`);
    writeRecord(`completed_${id}-gen-alpha.json`);
    writeRecord('completed_086cca74-d58d-4007-a529-fa73910c085e.json');

    const sessions = new MetricsDataLoader(dir).loadSessions({ sessionId: id });

    expect(sessions.map((s) => s.sessionId).sort()).toEqual([id, `${id}-gen-alpha`]);
  });

  it('a partial id still matches the whole id only', () => {
    writeRecord('completed_eddd66b2-0e73-4167-841c-9263207870ae.json');

    expect(new MetricsDataLoader(dir).loadSessions({ sessionId: 'eddd66b2' })).toHaveLength(0);
  });
});

describe('report / export inclusion of a live session', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'data-loader-active-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('an active session with metrics is exported (no end yet)', () => {
    const id = 'aaaaaaaa-1111-4222-8333-444444444444';
    writeFileSync(
      join(dir, `${id}.json`),
      JSON.stringify({ sessionId: id, startTime: 1000, status: 'active', agentName: 'claude', provider: 'ai-run-sso', workingDirectory: '/tmp/project' })
    );
    writeFileSync(
      join(dir, `${id}_metrics.jsonl`),
      JSON.stringify({ recordId: 'd1', sessionId: id, agentSessionId: id, timestamp: 2000, gitBranch: 'main', tools: { Read: 1 }, syncStatus: 'pending', syncAttempts: 0 }) + '\n'
    );

    const loaded = new MetricsDataLoader(dir).loadSessions();
    const analytics = AnalyticsAggregator.aggregate(loaded);

    expect(loaded.map((s) => [s.sessionId, s.endEvent])).toEqual([[id, undefined]]);
    expect(analytics.totalSessions).toBe(1);
  });
});
