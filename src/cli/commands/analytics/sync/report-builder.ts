/**
 * Builds the JSON report `codemie analytics sync` uploads to the configured webhook target.
 *
 * Reuses the same in-process pipeline the interactive `codemie analytics` command uses
 * (`loadAnalytics`) and the same payload shape (`buildPayload`), so the bytes produced here are
 * byte-for-byte identical to what `generateReportJson` would write for the same payload — just
 * built in memory instead of hitting disk, since sync uploads the report rather than saving it.
 */
import { loadAnalytics } from '../analytics-core.js';
import type { AnalyticsSource } from '../sources/types.js';
import { SessionsSource } from '../sources/sessions-source.js';
import { buildPayload } from '../report/payload-builder.js';
import type { LeftOutRecord } from '../data-loader.js';
import { getInstallationId } from '@/utils/config.js';
import { exportBaseName } from './export-name.js';
import { leftOutText } from './left-out.js';
import type { ExportSource, SyncFiles } from './types.js';
import type { SyncWindow } from './window.js';

export interface BuildSyncReportOptions {
  source: AnalyticsSource;
  window: SyncWindow;
  email: string;
  includeExternal: boolean;
  now: Date;
  /** The reader of the installation id the file's name hashes; read only when a report is built. */
  installationId: () => Promise<string>;
}

const REASON_TEXT: Record<LeftOutRecord['reason'], string> = {
  agent_name_not_text: 'agentName is not text',
  unparsable: 'cannot be parsed',
};

/** The run's line about the session records the load left out as broken: their paths and the reasons in fixed words. */
function recordsLeftOutText(records: LeftOutRecord[]): string {
  const s = records.length === 1 ? '' : 's';
  return leftOutText(
    `JSON report built without ${records.length} broken session record${s}, remove the file${s} to clear this line`,
    records.map((record) => `${record.file} (${REASON_TEXT[record.reason]})`)
  );
}

/**
 * Loads, enriches and aggregates sessions for `window`, then builds the same JSON report the
 * interactive `--export json` path writes, as an export source's files: `[report]`; with no sessions
 * (or an empty aggregate) for the window an empty list, or `null` when no record was left out either.
 * Session records the load left out as broken are named in the answer's `leftOut`. The file is named
 * after the email and the installation id, read after the payload is built; the id's error is thrown.
 */
export async function buildSyncReport(opts: BuildSyncReportOptions): Promise<SyncFiles | null> {
  const { source, window, email, includeExternal, now, installationId } = opts;

  const loaded = await loadAnalytics(
    source,
    { fromDate: window.from, toDate: window.to },
    includeExternal,
    true
  );

  const leftOut = loaded.leftOut === undefined ? {} : { leftOut: recordsLeftOutText(loaded.leftOut) };

  if (loaded.kind !== 'ok') {
    return loaded.leftOut === undefined ? null : Object.assign([], leftOut);
  }

  const { analytics, costResult } = loaded;
  const { index: costIndex, summary } = costResult;

  const payload = buildPayload(analytics, costIndex, summary, {
    rangeLabel: window.label,
    projectFilter: 'all',
    generatedAt: now.toISOString(),
    userEmail: email,
    periodStart: window.from.toISOString(),
    periodEnd: window.to.toISOString(),
  });

  const fileName = `${await exportBaseName(email, now, installationId)}.report.json`;

  const report = {
    fileName,
    bytes: Buffer.from(JSON.stringify(payload, null, 2), 'utf-8'),
    contentType: 'application/json',
  };
  return Object.assign([report], leftOut);
}

/** The JSON report every machine delivers, built from the analytics `source` ({@link buildSyncReport}'s answer). */
export class ReportSource implements ExportSource {
  constructor(
    private readonly source: AnalyticsSource = new SessionsSource(),
    private readonly installationId: () => Promise<string> = getInstallationId
  ) {}

  async build(input: Parameters<ExportSource['build']>[0]): Promise<SyncFiles | null> {
    return buildSyncReport({ source: this.source, installationId: this.installationId, ...input });
  }
}
