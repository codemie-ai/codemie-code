import { describe, expect, it } from 'vitest';

import type { MetricDelta } from '../../../../../agents/core/metrics/types.js';
import type { RawSessionData } from '../../data-loader.js';
import type { AnalyticsSource, SourceLoadOptions, SourceResult } from '../../sources/types.js';
import type { CostSummary, SessionCost, SessionCostIndex } from '../../cost/types.js';
import { ReportSource, buildSyncReport } from '../report-builder.js';
import { dailyWindow } from '../window.js';
import { ConfigurationError } from '../../../../../utils/errors.js';

const EMAIL = 'Dev.User+tag@example.com';
const ID = async () => 'install-0001';
const NAME = 'codemie-analytics-dev-user-tag-example-com-a045315f-2026-10-29.report.json';

function delta(sessionId: string, i: number): MetricDelta {
  return {
    recordId: `${sessionId}-${i}`,
    sessionId,
    agentSessionId: sessionId,
    timestamp: 1000 + i,
    gitBranch: 'main',
    tools: { Read: 1 },
    toolStatus: { Read: { success: 1, failure: 0 } },
    fileOperations: [{ type: 'edit', path: `f${i}.ts`, linesAdded: 3, linesRemoved: 1 }],
    models: ['claude-sonnet-4-6'],
    syncStatus: 'synced',
    syncAttempts: 0,
  } as MetricDelta;
}

function session(sessionId: string): RawSessionData {
  return {
    sessionId,
    startEvent: {
      recordId: sessionId,
      type: 'session_start',
      timestamp: 1000,
      codeMieSessionId: sessionId,
      agentName: 'claude',
      syncStatus: 'synced',
      data: { provider: 'native', workingDirectory: '/repo', startTime: 1000 },
    },
    endEvent: {
      recordId: `${sessionId}-end`,
      type: 'session_end',
      timestamp: 2000,
      codeMieSessionId: sessionId,
      agentName: 'claude',
      syncStatus: 'synced',
      data: { endTime: 2000, duration: 1000, totalTurns: 2 },
    },
    deltas: [delta(sessionId, 0), delta(sessionId, 1)],
  } as RawSessionData;
}

function cost(sessionId: string): { index: SessionCostIndex; summary: CostSummary } {
  const sessionCost: SessionCost = {
    sessionId,
    tokens: { input: 100, output: 50, cacheRead: 0, cacheCreation: 0, cacheCreation1h: 0, total: 150 },
    costUSD: 0.01,
    perModel: [],
    priced: true,
    hadLog: true,
  };
  const index: SessionCostIndex = new Map([[sessionId, sessionCost]]);
  const summary: CostSummary = {
    totalCostUSD: 0.01,
    pricedSessions: 1,
    totalSessions: 1,
    unpricedModels: [],
    estimatedModels: [],
    localModels: [],
  };
  return { index, summary };
}

/** Stub `AnalyticsSource` that returns `cost` directly so the real cost-enricher is skipped. */
class StubSource implements AnalyticsSource {
  constructor(private readonly result: SourceResult) {}

  async load(_opts: SourceLoadOptions): Promise<SourceResult> {
    return this.result;
  }
}

describe('buildSyncReport', () => {
  it('returns null when the source has zero sessions', async () => {
    const now = new Date('2026-10-29T00:00:00.000Z');
    const window = dailyWindow(now, null, 7);
    const source = new StubSource({ rawSessions: [] });

    const report = await buildSyncReport({ source, window, email: EMAIL, includeExternal: false, now, installationId: ID });

    expect(report).toBeNull();
  });

  it('builds a daily report with the lowercased, slugged filename and matching meta fields', async () => {
    const now = new Date('2026-10-29T12:34:56.000Z');
    const window = dailyWindow(now, null, 7);
    const source = new StubSource({ rawSessions: [session('s1')], cost: cost('s1') });

    const reports = await buildSyncReport({ source, window, email: EMAIL, includeExternal: false, now, installationId: ID });

    expect(reports).toHaveLength(1);
    const report = reports![0];
    // emailSlug is applied to the lowercased email, so sync filenames never carry mixed case
    // even though the shared `emailSlug` helper itself is unchanged.
    expect(report!.fileName).toBe(NAME);
    expect(report!.contentType).toBe('application/json');

    const payload = JSON.parse(report!.bytes.toString('utf-8'));
    expect(payload.meta.userEmail).toBe(EMAIL);
    expect(payload.meta.generatedAt).toBe(now.toISOString());
    expect(payload.meta.periodStart).toBe(window.from.toISOString());
    expect(payload.meta.periodEnd).toBe(window.to.toISOString());

    // Bytes match the exact `generateReportJson` shape: JSON.stringify(payload, null, 2).
    expect(report!.bytes.toString('utf-8')).toBe(JSON.stringify(payload, null, 2));
  });

  async function nameFor(email: string, id: string): Promise<string | undefined> {
    const now = new Date('2026-10-29T12:34:56.000Z');
    const source = new StubSource({ rawSessions: [session('s1')], cost: cost('s1') });
    const reports = await buildSyncReport({
      source, window: dailyWindow(now, null, 7), email, includeExternal: false, now, installationId: async () => id,
    });
    return reports?.[0]?.fileName;
  }

  it('names two emails with one slug, and one email on two installations, by two names; case does not count', async () => {
    expect(await nameFor('john.doe@x.com', 'install-0001')).toBe('codemie-analytics-john-doe-x-com-a8fb16a6-2026-10-29.report.json');
    expect(await nameFor('john_doe@x.com', 'install-0001')).toBe('codemie-analytics-john-doe-x-com-14040a6c-2026-10-29.report.json');
    expect(await nameFor('john.doe@x.com', 'install-0002')).not.toBe(await nameFor('john.doe@x.com', 'install-0001'));
    expect(await nameFor('John.Doe@X.com', 'install-0001')).toBe('codemie-analytics-john-doe-x-com-a8fb16a6-2026-10-29.report.json');
  });

  it('keeps: no sessions answers null and reads no installation id', async () => {
    const now = new Date('2026-10-29T12:34:56.000Z');
    const installationId = async (): Promise<string> => {
      throw new Error('the installation id was read');
    };

    const report = await buildSyncReport({
      source: new StubSource({ rawSessions: [] }), window: dailyWindow(now, null, 7), email: EMAIL, includeExternal: false, now, installationId,
    });

    expect(report).toBeNull();
  });

  it('fails with the error of an installation id that cannot be read', async () => {
    const now = new Date('2026-10-29T12:34:56.000Z');
    const source = new StubSource({ rawSessions: [session('s1')], cost: cost('s1') });
    const installationId = async (): Promise<string> => {
      throw new Error('id unreadable');
    };

    await expect(
      buildSyncReport({ source, window: dailyWindow(now, null, 7), email: EMAIL, includeExternal: false, now, installationId })
    ).rejects.toThrow('id unreadable');
  });

  it.each([
    ['empty', ''],
    ['blank', '  \n'],
  ])('fails with a ConfigurationError on an installation id that is %s', async (_label, id) => {
    const now = new Date('2026-10-29T12:34:56.000Z');
    const source = new StubSource({ rawSessions: [session('s1')], cost: cost('s1') });
    const report = buildSyncReport({
      source, window: dailyWindow(now, null, 7), email: EMAIL, includeExternal: false, now, installationId: async () => id,
    });

    await expect(report).rejects.toBeInstanceOf(ConfigurationError);
    await expect(report).rejects.toThrow('installation id is empty');
  });

  async function filesFor(result: SourceResult) {
    const now = new Date('2026-10-29T12:34:56.000Z');
    return buildSyncReport({
      source: new StubSource(result), window: dailyWindow(now, null, 7), email: EMAIL, includeExternal: false, now, installationId: ID,
    });
  }

  it('names the broken session records the load left out on the report', async () => {
    const one = await filesFor({
      rawSessions: [session('s1')],
      cost: cost('s1'),
      leftOut: [{ file: '/h/.codemie/sessions/bad.json', reason: 'agent_name_not_text' }],
    });
    expect(one?.map((file) => file.fileName)).toEqual([NAME]);
    expect(one?.leftOut).toBe(
      'JSON report built without 1 broken session record, remove the file to clear this line: /h/.codemie/sessions/bad.json (agentName is not text)'
    );

    const four = await filesFor({
      rawSessions: [session('s1')],
      cost: cost('s1'),
      leftOut: [
        { file: '/h/a.json', reason: 'agent_name_not_text' },
        { file: '/h/b.json', reason: 'unparsable' },
        { file: '/h/c.json', reason: 'unparsable' },
        { file: '/h/d.json', reason: 'unparsable' },
      ],
    });
    expect(four?.leftOut).toBe(
      'JSON report built without 4 broken session records, remove the files to clear this line: ' +
        '/h/a.json (agentName is not text), /h/b.json (cannot be parsed), /h/c.json (cannot be parsed), and 1 more'
    );
  });

  it('answers an empty list that names the records left out when no session loads, and null when none was left out', async () => {
    const none = await filesFor({ rawSessions: [], leftOut: [{ file: '/h/broken.json', reason: 'unparsable' }] });
    expect(none).toHaveLength(0);
    expect(none?.leftOut).toBe(
      'JSON report built without 1 broken session record, remove the file to clear this line: /h/broken.json (cannot be parsed)'
    );

    expect(await filesFor({ rawSessions: [], leftOut: [] })).toBeNull();
  });

  it('answers an empty list that names the records left out when the loaded sessions aggregate to none', async () => {
    const result = await filesFor({
      rawSessions: [{ ...session('s1'), deltas: [] }],
      cost: { index: new Map(), summary: cost('s1').summary },
      leftOut: [{ file: '/h/broken.json', reason: 'unparsable' }],
    });
    expect(result).toHaveLength(0);
    expect(result?.leftOut).toBe(
      'JSON report built without 1 broken session record, remove the file to clear this line: /h/broken.json (cannot be parsed)'
    );
  });
});

describe('ReportSource', () => {
  it('answers its one report as a list of one, and null for no sessions', async () => {
    const now = new Date('2026-10-29T12:34:56.000Z');
    const window = dailyWindow(now, null, 7);
    const input = { window, email: EMAIL, includeExternal: false, now };

    const reports = await new ReportSource(new StubSource({ rawSessions: [session('s1')], cost: cost('s1') }), ID).build(input);

    expect(reports?.map((report) => report.fileName)).toEqual([NAME]);
    expect(await new ReportSource(new StubSource({ rawSessions: [] }), ID).build(input)).toBeNull();
  });
});
