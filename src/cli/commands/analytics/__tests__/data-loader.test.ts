/**
 * Unit tests for MetricsDataLoader's session-id filtering — regression coverage for
 * the bug where `--session <id>` silently matched every session.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { MetricsDataLoader, type RawSessionData } from '../data-loader.js';
import { AnalyticsAggregator } from '../aggregator.js';
import { parseDateOnly } from '../../../../utils/date-filter.js';

// The file system as it is, unless a test makes one of its checks fail.
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return { ...actual, existsSync: vi.fn(actual.existsSync), readdirSync: vi.fn(actual.readdirSync) };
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

describe('MetricsDataLoader.sessionMatchesFilter — projectPattern', () => {
  const loader = new MetricsDataLoader('/nonexistent');
  const inDir = (workingDirectory: string): RawSessionData => {
    const session = rawSession('s');
    session.startEvent.data.workingDirectory = workingDirectory;
    return session;
  };
  const matches = (workingDirectory: string, projectPattern: string | string[]): boolean =>
    loader.sessionMatchesFilter(inDir(workingDirectory), {
      projectPattern: Array.isArray(projectPattern) ? projectPattern : [projectPattern],
    });

  const windowsPatterns = [
    'C:/projects/qa-analytics-fixture',
    'projects/qa-analytics-fixture',
    'c:\\projects\\qa-analytics-fixture',
    'C:\\projects\\qa-analytics-fixture',
    'qa-analytics-fixture',
  ];
  it.each(
    ['C:\\projects\\qa-analytics-fixture', 'C:\\projects\\qa-analytics-fixture\\src\\sub'].flatMap((dir) =>
      windowsPatterns.map((pattern) => [dir, pattern])
    )
  )('a session in %s matches %s', (dir, pattern) => {
    expect(matches(dir, pattern)).toBe(true);
  });

  it.each(['team/app', 'app', 'team\\app'])('a session in /work/team/app matches %s', (pattern) => {
    expect(matches('/work/team/app', pattern)).toBe(true);
  });

  it.each([
    ['/work/team/service', 'team/app'],
    ['C:\\projects\\other', 'projects/qa-analytics-fixture'],
  ])('a session in %s does not match %s', (dir, pattern) => {
    expect(matches(dir, pattern)).toBe(false);
  });

  it.each([
    'C:\\projects\\qa-analytics-fixture',
    'C:\\projects\\qa-analytics-fixture\\src\\sub',
    '/work/team/app',
    '/work/team/service',
    'C:\\projects\\other',
  ])('an empty pattern matches a session in %s', (dir) => {
    expect(matches(dir, '')).toBe(true);
  });
});

describe('MetricsDataLoader.sessionMatchesFilter — several projectPatterns (any-of)', () => {
  const loader = new MetricsDataLoader('/nonexistent');
  const inDir = (workingDirectory: string): RawSessionData => {
    const session = rawSession('s');
    session.startEvent.data.workingDirectory = workingDirectory;
    return session;
  };

  it.each([
    ['/a/one', ['/a', '/b'], true],
    ['/b/two', ['/a', '/b'], true],
    ['/c/three', ['/a', '/b'], false],
    ['/a/b/deep', ['/a', '/a/b'], true],
    ['/c/three', [], true],
  ])('a session in %s with patterns %j matches: %s', (dir, projectPattern, expected) => {
    expect(loader.sessionMatchesFilter(inDir(dir), { projectPattern })).toBe(expected);
  });

  it('keeps an overlapping-pattern session once when filtering a list', () => {
    const sessions = [inDir('/a/b/deep'), inDir('/c/x')];
    const kept = sessions.filter((s) => loader.sessionMatchesFilter(s, { projectPattern: ['/a', '/a/b'] }));
    expect(kept).toHaveLength(1);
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
});

describe('MetricsDataLoader.loadSessions — the sessions folder itself', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'data-loader-folder-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('a folder that does not exist answers no sessions', () => {
    expect(new MetricsDataLoader(join(dir, 'missing')).loadSessions()).toEqual([]);
  });

  it('a folder that cannot be listed throws its EACCES', () => {
    writeFileSync(join(dir, 's1.json'), JSON.stringify({ startTime: 1000, agentName: 'claude' }));
    vi.mocked(readdirSync).mockImplementationOnce(() => {
      throw Object.assign(new Error(`EACCES: permission denied, scandir '${dir}'`), { code: 'EACCES' });
    });

    expect(() => new MetricsDataLoader(dir).loadSessions()).toThrow(`EACCES: permission denied, scandir '${dir}'`);
  });

  it('a path that is a file throws its ENOTDIR', () => {
    const file = join(dir, 'sessions');
    writeFileSync(file, '');

    expect(() => new MetricsDataLoader(file).loadSessions()).toThrow(expect.objectContaining({ code: 'ENOTDIR' }));
  });
});

describe('MetricsDataLoader.loadSessions — broken session records', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'data-loader-broken-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function writeRecord(id: string, content: string): void {
    writeFileSync(join(dir, `${id}.json`), content);
  }
  const record = (agentName: unknown) =>
    JSON.stringify({ startTime: 1000, agentName, provider: 'ai-run-sso', workingDirectory: '/tmp/p' });

  it.each([
    ['123', record(123)],
    ['{}', record({})],
    ['true', record(true)],
  ])('an agentName of %s is left out and reported as agent-name', (_label, content) => {
    writeRecord('bad', content);
    writeRecord('good', record('claude'));

    const sessions = new MetricsDataLoader(dir).loadSessions();

    expect(sessions.map((s) => s.sessionId)).toEqual(['good']);
    expect(sessions.leftOut).toEqual([
      { path: join(dir, 'bad.json'), reason: 'agent-name', message: 'its agentName is not text' },
    ]);
  });

  it.each([['7'], ['"x"'], ['[]'], ['{not json'], ['null']])(
    'a file holding %s is left out and reported as unparsable',
    (content) => {
      writeRecord('bad', content);
      writeRecord('good', record('claude'));

      const sessions = new MetricsDataLoader(dir).loadSessions();

      expect(sessions.map((s) => s.sessionId)).toEqual(['good']);
      expect(sessions.leftOut).toEqual([
        { path: join(dir, 'bad.json'), reason: 'unparsable', message: 'not a JSON object' },
      ]);
    }
  );

  it('an agentName of null or a missing one is kept', () => {
    writeRecord('null-agent', record(null));
    writeRecord('no-agent', JSON.stringify({ startTime: 1000, provider: 'ai-run-sso', workingDirectory: '/tmp/p' }));

    const sessions = new MetricsDataLoader(dir).loadSessions();

    expect(sessions.map((s) => s.sessionId).sort()).toEqual(['no-agent', 'null-agent']);
    expect(sessions.leftOut).toBeUndefined();
  });

  it('a folder with broken records alone → no session, its records in leftOut', () => {
    writeRecord('a', '7');
    writeRecord('b', record(123));

    const sessions = new MetricsDataLoader(dir).loadSessions();

    expect(sessions).toHaveLength(0);
    expect(sessions.leftOut?.map((r) => [r.path, r.reason]).sort()).toEqual([
      [join(dir, 'a.json'), 'unparsable'],
      [join(dir, 'b.json'), 'agent-name'],
    ]);
  });

  it('a record whose file cannot be opened is left out and not reported', () => {
    // A directory where the record belongs: a read that fails on every platform, as for a file removed after the listing.
    mkdirSync(join(dir, 'gone.json'));
    writeRecord('good', record('claude'));

    const sessions = new MetricsDataLoader(dir).loadSessions();

    expect(sessions.map((s) => s.sessionId)).toEqual(['good']);
    expect(sessions.leftOut).toBeUndefined();
  });

  it('a session whose build throws is left out, not reported; the other session and leftOut are kept', async () => {
    const actual = await vi.importActual<typeof import('fs')>('fs');
    const failing = join(dir, 'transcript-on-a-failing-disk.jsonl');
    vi.mocked(existsSync).mockImplementation((path) => {
      if (path === failing) throw new Error('EIO: i/o error');
      return actual.existsSync(path);
    });
    try {
      writeRecord('bad', '7');
      writeRecord('boom', JSON.stringify({ startTime: 1000, agentName: 'claude', correlation: { agentSessionFile: failing } }));
      writeRecord('good', record('claude'));

      const sessions = new MetricsDataLoader(dir).loadSessions();

      expect(sessions.map((s) => s.sessionId)).toEqual(['good']);
      expect(sessions.leftOut).toEqual([
        { path: join(dir, 'bad.json'), reason: 'unparsable', message: 'not a JSON object' },
      ]);
    } finally {
      vi.mocked(existsSync).mockImplementation(actual.existsSync);
    }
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
