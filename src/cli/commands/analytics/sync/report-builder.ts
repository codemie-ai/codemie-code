/**
 * Builds the JSON report `codemie analytics sync` uploads to the configured webhook target.
 *
 * Reuses the same in-process pipeline the interactive `codemie analytics` command uses
 * (`loadAnalytics`) and the same payload shape (`buildPayload`), so the bytes produced here are
 * byte-for-byte identical to what `generateReportJson` would write for the same payload — just
 * built in memory instead of hitting disk, since sync uploads the report rather than saving it.
 */
import { stat } from 'fs/promises';

import { loadAnalytics } from '../analytics-core.js';
import type { LeftOutRecord } from '../data-loader.js';
import type { AnalyticsSource } from '../sources/types.js';
import { buildPayload } from '../report/payload-builder.js';
import { redactPayloadPerSession } from '../report/redact.js';
import type { SyncReport } from './types.js';
import type { SyncWindow } from './window.js';

export interface BuildSyncReportOptions {
  source: AnalyticsSource;
  window: SyncWindow;
  email: string;
  includeExternal: boolean;
  now: Date;
  /** The run's file name base (`exportBaseName`): the report is `<baseName>.report.json`. */
  baseName: string;
}

/**
 * What `buildSyncReport` answers: the report, or `leftOut` alone when there is no report but session records were
 * left out. `leftOut` names the records the source left out whose file was last written inside the window.
 */
export type SyncReportBuild = (SyncReport & { leftOut?: LeftOutRecord[] }) | { leftOut: LeftOutRecord[] };

/** The records of `leftOut` whose file was last written inside `window`; one that cannot be read is not named. */
async function leftOutInWindow(leftOut: LeftOutRecord[], window: SyncWindow): Promise<LeftOutRecord[]> {
  const mtimes = await Promise.all(leftOut.map(async (record) => {
    try {
      return (await stat(record.path)).mtimeMs;
    } catch {
      return null;
    }
  }));
  return leftOut.filter((_, i) => {
    const mtime = mtimes[i];
    return mtime !== null && mtime >= window.from.getTime() && mtime <= window.to.getTime();
  });
}

/**
 * Loads, enriches and aggregates sessions for `window`, then builds the same JSON report the
 * interactive `--export json` path writes. Returns `null` when there are no sessions (or the
 * aggregate is empty) for the window and no record left out — the caller decides how to react (e.g. skip + log).
 */
export async function buildSyncReport(opts: BuildSyncReportOptions): Promise<SyncReportBuild | null> {
  const { source, window, email, includeExternal, now, baseName } = opts;

  const loaded = await loadAnalytics(
    source,
    { fromDate: window.from, toDate: window.to },
    includeExternal,
    true
  );

  const leftOut = await leftOutInWindow(loaded.leftOut ?? [], window);
  const withLeftOut = leftOut.length === 0 ? {} : { leftOut };

  if (loaded.kind !== 'ok') {
    return leftOut.length === 0 ? null : { leftOut };
  }

  const { analytics, costResult } = loaded;
  const { index: costIndex, summary } = costResult;

  const builtPayload = buildPayload(analytics, costIndex, summary, {
    rangeLabel: window.label,
    projectFilter: 'all',
    generatedAt: now.toISOString(),
    userEmail: email,
    periodStart: window.from.toISOString(),
    periodEnd: window.to.toISOString(),
  });

  // Each session is reduced by its own project's setting (global is the floor); there is no unreduced override.
  const payload = await redactPayloadPerSession(builtPayload, {});

  return {
    fileName: `${baseName}.report.json`,
    bytes: Buffer.from(JSON.stringify(payload, null, 2), 'utf-8'),
    ...withLeftOut,
  };
}
