/**
 * The export source of the analytics folder: the OTLP files of the folder beside the JSON report, whatever the mode.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RawSessionData } from '../../../analytics/data-loader.js';
import type { CostSummary, SessionCostIndex } from '../../../analytics/cost/types.js';
import type { AnalyticsSource } from '../../../analytics/sources/types.js';
import { dailyWindow } from '../../../analytics/sync/window.js';
import { setUpHome, tearDownHome } from './stand.js';

let home: string;
beforeEach(() => {
  home = setUpHome();
  vi.resetModules();
});
afterEach(async () => {
  await tearDownHome(home);
});

const NOW = new Date('2026-10-29T12:00:00.000Z');
const EMAIL = 'Jane.Doe@x.com';
const OTLP_NAME = 'codemie-analytics-jane-doe-x-com-0e5329f1-2026-10-29.otlp.jsonl.gz';
const REPORT_NAME = 'codemie-analytics-jane-doe-x-com-2026-10-29.report.json';

/** A session in the analytics folder, its file written a day before NOW. */
function folderSession(home: string, sessionId: string): void {
  const folder = join(home, 'analytics', 'sessions');
  mkdirSync(folder, { recursive: true });
  const file = join(folder, `${sessionId}.hooks.jsonl`);
  writeFileSync(file, `${JSON.stringify({ resourceLogs: [] })}\n`);
  const written = new Date(NOW.getTime() - 24 * 60 * 60 * 1000);
  utimesSync(file, written, written);
}

/** An analytics source holding `sessionIds` with their cost, so the report needs no client logs. */
function reportSessions(...sessionIds: string[]): AnalyticsSource {
  const rawSessions = sessionIds.map((sessionId) => ({
    sessionId,
    startEvent: { recordId: sessionId, type: 'session_start', timestamp: 1000, codeMieSessionId: sessionId, agentName: 'claude', syncStatus: 'synced', data: { provider: 'native', workingDirectory: '/repo', startTime: 1000 } },
    endEvent: { recordId: `${sessionId}-end`, type: 'session_end', timestamp: 2000, codeMieSessionId: sessionId, agentName: 'claude', syncStatus: 'synced', data: { endTime: 2000, duration: 1000, totalTurns: 1 } },
    deltas: [],
  })) as unknown as RawSessionData[];
  const index: SessionCostIndex = new Map(sessionIds.map((sessionId) => [sessionId, {
    sessionId,
    tokens: { input: 100, output: 50, cacheRead: 0, cacheCreation: 0, cacheCreation1h: 0, total: 150 },
    costUSD: 0.01,
    perModel: [],
    priced: true,
    hadLog: true,
  }]));
  const summary: CostSummary = { totalCostUSD: 0.01 * sessionIds.length, pricedSessions: sessionIds.length, totalSessions: sessionIds.length, unpricedModels: [], estimatedModels: [], localModels: [] };
  return { load: async () => ({ rawSessions, ...(sessionIds.length > 0 && { cost: { index, summary } }) }) };
}

describe('FolderReportSource', () => {
  const input = () => ({ window: dailyWindow(NOW, null, 7), email: EMAIL, includeExternal: false, now: NOW });

  async function build(source: AnalyticsSource) {
    const { FolderReportSource } = await import('../export-source.js');
    const { OtlpFolderSource } = await import('../../../analytics/sync/otlp-file-builder.js');
    const { ReportSource } = await import('../../../analytics/sync/report-builder.js');
    return new FolderReportSource(new OtlpFolderSource(undefined, async () => 'install-0001'), new ReportSource(source)).build(input());
  }

  it('a folder session and a report session: the OTLP file, then the report ReportSource alone builds', async () => {
    folderSession(home, 's1');
    const { ReportSource } = await import('../../../analytics/sync/report-builder.js');
    const alone = await new ReportSource(reportSessions('r1')).build(input());

    const files = await build(reportSessions('r1'));

    expect(files?.map((file) => file.fileName)).toEqual([OTLP_NAME, REPORT_NAME]);
    expect(files?.[1].bytes.equals(alone![0].bytes)).toBe(true);
  });

  it('a report session alone: that one report', async () => {
    expect((await build(reportSessions('r1')))?.map((file) => file.fileName)).toEqual([REPORT_NAME]);
  });

  it('a folder session alone: the OTLP file alone', async () => {
    folderSession(home, 's1');
    expect((await build(reportSessions()))?.map((file) => file.fileName)).toEqual([OTLP_NAME]);
  });

  it('neither: null', async () => {
    expect(await build(reportSessions())).toBeNull();
  });

  it('the folder failing and a report session: the report alone, with a warning that names the failure', async () => {
    const { FolderReportSource } = await import('../export-source.js');
    const { ReportSource } = await import('../../../analytics/sync/report-builder.js');
    const failing = { build: async () => { throw new Error('cannot read s1.hooks.jsonl'); } };

    const files = await new FolderReportSource(failing, new ReportSource(reportSessions('r1'))).build(input());

    expect(files?.map((file) => file.fileName)).toEqual([REPORT_NAME]);
    expect(files?.warning).toBe('OTLP files not built, the marker stays and the next run tries them again: cannot read s1.hooks.jsonl');
  });

  it('the folder failing and no report session: the folder\'s error', async () => {
    const { FolderReportSource } = await import('../export-source.js');
    const { ReportSource } = await import('../../../analytics/sync/report-builder.js');
    const failing = { build: async () => { throw new Error('cannot read s1.hooks.jsonl'); } };

    await expect(new FolderReportSource(failing, new ReportSource(reportSessions())).build(input())).rejects.toThrow('cannot read s1.hooks.jsonl');
  });

  const failingReport = { build: async () => { throw new Error('cannot load the sessions'); } };

  it('the report failing and a folder session: the OTLP file alone, with a warning that names the failure', async () => {
    folderSession(home, 's1');
    const { FolderReportSource } = await import('../export-source.js');
    const { OtlpFolderSource } = await import('../../../analytics/sync/otlp-file-builder.js');

    const files = await new FolderReportSource(new OtlpFolderSource(undefined, async () => 'install-0001'), failingReport).build(input());

    expect(files?.map((file) => file.fileName)).toEqual([OTLP_NAME]);
    expect(files?.warning).toBe('JSON report not built, the marker stays and the next run tries it again: cannot load the sessions');
  });

  it('the report failing and no folder session: the report\'s error', async () => {
    const { FolderReportSource } = await import('../export-source.js');
    const { OtlpFolderSource } = await import('../../../analytics/sync/otlp-file-builder.js');

    await expect(new FolderReportSource(new OtlpFolderSource(undefined, async () => 'install-0001'), failingReport).build(input())).rejects.toThrow('cannot load the sessions');
  });

  it('both failing: the report\'s error', async () => {
    const { FolderReportSource } = await import('../export-source.js');
    const failingFolder = { build: async () => { throw new Error('cannot read s1.hooks.jsonl'); } };

    await expect(new FolderReportSource(failingFolder, failingReport).build(input())).rejects.toThrow('cannot load the sessions');
  });

  /** A folder source answering `files` with `fields` (`leftOut`, `warning`). */
  const answering = (files: string[], fields: { leftOut?: string; warning?: string }) => ({
    build: async () =>
      Object.assign(
        files.map((fileName) => ({ fileName, bytes: Buffer.from(fileName), contentType: 'application/gzip' })),
        fields
      ),
  });
  const leavingOut = (files: string[], leftOut: string) => answering(files, { leftOut });

  it('the folder leaving sessions out and a report session: both files, leftOut carried, no warning', async () => {
    const { FolderReportSource } = await import('../export-source.js');
    const { ReportSource } = await import('../../../analytics/sync/report-builder.js');

    const files = await new FolderReportSource(leavingOut([OTLP_NAME], 'X'), new ReportSource(reportSessions('r1'))).build(input());

    expect(files?.map((file) => file.fileName)).toEqual([OTLP_NAME, REPORT_NAME]);
    expect(files?.leftOut).toBe('X');
    expect(files?.warning).toBeUndefined();
  });

  it('the folder leaving sessions out with no file and no report session: an empty list with leftOut', async () => {
    const { FolderReportSource } = await import('../export-source.js');
    const { ReportSource } = await import('../../../analytics/sync/report-builder.js');

    const files = await new FolderReportSource(leavingOut([], 'X'), new ReportSource(reportSessions())).build(input());

    expect(files).toHaveLength(0);
    expect(files?.leftOut).toBe('X');
  });

  it('the folder leaving sessions out and the report failing: the folder\'s files with the warning and leftOut', async () => {
    const { FolderReportSource } = await import('../export-source.js');

    const files = await new FolderReportSource(leavingOut([OTLP_NAME], 'X'), failingReport).build(input());

    expect(files?.map((file) => file.fileName)).toEqual([OTLP_NAME]);
    expect(files?.warning).toBe('JSON report not built, the marker stays and the next run tries it again: cannot load the sessions');
    expect(files?.leftOut).toBe('X');
  });

  it('the folder with a warning and a report session: both files, the folder\'s warning carried', async () => {
    const { FolderReportSource } = await import('../export-source.js');
    const { ReportSource } = await import('../../../analytics/sync/report-builder.js');

    const files = await new FolderReportSource(answering([OTLP_NAME], { warning: 'W' }), new ReportSource(reportSessions('r1'))).build(input());

    expect(files?.map((file) => file.fileName)).toEqual([OTLP_NAME, REPORT_NAME]);
    expect(files?.warning).toBe('W');
    expect(files?.leftOut).toBeUndefined();
  });

  it('the folder with a warning and leftOut and the report failing: the folder\'s file, both warnings joined, leftOut carried', async () => {
    const { FolderReportSource } = await import('../export-source.js');
    const boom = { build: async () => { throw new Error('boom'); } };

    const files = await new FolderReportSource(answering([OTLP_NAME], { warning: 'W', leftOut: 'X' }), boom).build(input());

    expect(files?.map((file) => file.fileName)).toEqual([OTLP_NAME]);
    expect(files?.warning).toBe('W; JSON report not built, the marker stays and the next run tries it again: boom');
    expect(files?.leftOut).toBe('X');
  });

  it('the folder with a warning and no file, no report session: an empty list with the warning', async () => {
    const { FolderReportSource } = await import('../export-source.js');
    const { ReportSource } = await import('../../../analytics/sync/report-builder.js');

    const files = await new FolderReportSource(answering([], { warning: 'W' }), new ReportSource(reportSessions())).build(input());

    expect(files).toHaveLength(0);
    expect(files?.warning).toBe('W');
  });
});
