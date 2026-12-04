/**
 * `codemie analytics view` — the Analytics page's numbers, one session's trace, or the HTML
 * report, computed from an existing `codemie analytics --export json` file. It never reads agent
 * logs, so it answers in well under a second for any range the file covers.
 *
 * Machine output: JSON on stdout (or `-o`), no prompts, no colours. A problem is one `✗ …` line
 * on stderr and exit code 1.
 *
 * Privacy follows `codemie analytics`: a session whose project opted in to prompt reduction is reduced
 * in every output unless `--unreduced` is given; `--redact` applies to the others.
 */

import { Command, Option } from 'commander';
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { logger } from '@/utils/logger.js';
import { generateReport } from '../report/report-generator.js';
import { REDACTED_PROJECT_FILTER, redactPayloadPerSession } from '../report/redact.js';
import type { AgentCoverage } from '../cost/types.js';
import type { ReportPayload, ReportSessionRecord } from '../report/types.js';
import { ViewInputError, readExportFile, viewFilterFrom, type ViewFilterOptions } from './input.js';
import { buildSummary, filterRecords, isPriced } from './summary.js';
import { buildTrace } from './trace.js';
import { SESSION_SCHEMA, type AnalyticsSummary, type SessionDetail, type ViewFilter } from './types.js';

interface ViewOptions extends ViewFilterOptions {
  input: string;
  compare?: boolean;
  session?: string;
  /** `true` when `--export` typed before `view` was bound to `analytics`'s `--export [format]` without a value. */
  export: string | true;
  output?: string;
  /** `--redact`: honoured as `codemie analytics --redact` honours it. */
  redact?: boolean;
  /** `--unreduced`: shows full fields of sessions with prompt reduction on, as `codemie analytics --unreduced` does. */
  unreduced?: boolean;
  /** `analytics` options that mean nothing for an export file; rejected, typed before or after `view`. */
  open?: boolean;
  verbose?: boolean;
  includeExternal?: string | true;
}

const UNSUPPORTED: ReadonlyArray<readonly [keyof ViewOptions, string]> = [
  ['open', '--open'],
  ['verbose', '--verbose'],
  ['includeExternal', '--include-external'],
];

export function createViewCommand(): Command {
  return new Command('view')
    .description('Summaries, one session\'s trace or the HTML report from an exported JSON file, without reading agent logs')
    .requiredOption('--input <file>', 'A file written by `codemie analytics --export json`')
    .option('--from <date>', 'Start, inclusive: YYYY-MM-DD (a UTC day) or an ISO timestamp')
    .option('--to <date>', 'End, inclusive: YYYY-MM-DD (the whole UTC day) or an ISO timestamp')
    .option('--last <duration>', 'Sessions from the last duration (e.g. 7d, 24h); overrides --from/--to')
    .option('--agent <name>', 'Only this agent (claude, codex, …)')
    .option('--project <path>', 'Only this project: its exact project path or its folder name')
    .option('--branch <name>', 'Only sessions whose main branch is this one')
    .option('--compare', 'Add the totals of the same-length range just before, and the change')
    .option('--session <id>', 'Print one session with its step trace instead of a summary')
    .option('--export <format>', 'summary (JSON) or html', 'summary')
    .option('-o, --output <path>', 'Write to this file instead of stdout (required for html)')
    .option('--redact', 'Omit prompt text (session titles) and absolute paths, as `codemie analytics --redact` does')
    .option('--unreduced', 'Show full fields of sessions with prompt reduction on, as `codemie analytics --unreduced` does')
    // The root program and `analytics` both parse positional options, so every option typed after
    // `view` reaches `view` alone: it declares the `analytics` options it honours (above) and,
    // hidden, those it rejects in runView (--open, -v, --include-external). Options typed before
    // `view` (`codemie analytics --last 7d view …`) bind to `analytics`; optsWithGlobals() merges
    // both, as `otel` does.
    .addOption(new Option('--open').hideHelp())
    .addOption(new Option('-v, --verbose').hideHelp())
    .addOption(new Option('--include-external [policy]').hideHelp())
    .action(async (_options: ViewOptions, command: Command) => runView(command.optsWithGlobals() as ViewOptions));
}

async function runView(options: ViewOptions): Promise<void> {
  // A removed `analytics` flag (--report …) given after `view` already wrote its one stderr line
  // and set the exit code while commander parsed it: fail without printing a summary.
  if (process.exitCode) return;
  const now = Date.now();
  try {
    for (const [key, flag] of UNSUPPORTED) {
      if (options[key] !== undefined) throw new ViewInputError(`${flag} is not supported by analytics view`);
    }
    const format = options.export === true ? 'summary' : options.export.toLowerCase();
    if (format !== 'summary' && format !== 'html') {
      throw new ViewInputError(`Invalid --export format "${options.export}" — use summary or html`);
    }
    if (format === 'html' && !options.output) {
      throw new ViewInputError('--export html writes a file: add -o <path>');
    }
    if (options.session && format === 'html') {
      throw new ViewInputError('--session prints one session as JSON: leave out --export html');
    }
    if (options.output && isDirectory(options.output)) {
      throw new ViewInputError(`-o must be a file path: ${options.output} is a directory`);
    }
    const filter = viewFilterFrom(options, now);
    const payload = readExportFile(options.input);

    if (options.session) {
      const session = payload.sessions.find((s) => s.sessionId === options.session);
      if (!session) {
        throw new ViewInputError(`No session "${options.session}" in ${options.input}`);
      }
      const shown = (await privatePayload({ meta: payload.meta, sessions: [session] }, options)).sessions[0];
      const detail: SessionDetail = { schema: SESSION_SCHEMA, session: shown, trace: buildTrace(shown) };
      writeOutput(`${JSON.stringify(detail, null, 2)}\n`, options.output);
    } else if (format === 'html') {
      const sessions = filterRecords(payload.sessions, filter);
      const report = reportPayloadFor(payload, sessions, options, filter, now);
      generateReport(await privatePayload(report, options), options.output!);
    } else {
      writeOutput(`${JSON.stringify(await summaryFor(payload, filter, options, now), null, 2)}\n`, options.output);
    }
  } catch (error) {
    if (!(error instanceof ViewInputError)) {
      logger.debug('analytics view failed:', error);
    }
    const message = error instanceof ViewInputError ? error.message : `Analytics view failed: ${error instanceof Error ? error.message : String(error)}`;
    process.stderr.write(`✗ ${message.split('\n')[0]}\n`);
    process.exitCode = 1;
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false; // missing: it will be created as a file
  }
}

/** The payload as `codemie analytics` would show it: each session reduced, redacted or as it is. */
function privatePayload(payload: ReportPayload, options: ViewOptions): Promise<ReportPayload> {
  return redactPayloadPerSession(payload, { redact: options.redact, unreduced: options.unreduced });
}

/**
 * The summary, or, when any session is reduced or redacted, the summary of those sessions as
 * `privatePayload` leaves them (no titles, project folder names only). --project is matched on the
 * full paths first.
 */
async function summaryFor(payload: ReportPayload, filter: ViewFilter, options: ViewOptions, now: number): Promise<AnalyticsSummary> {
  const opts = { compare: Boolean(options.compare), now };
  const { project, ...rest } = filter;
  const scoped = project ? { ...payload, sessions: filterRecords(payload.sessions, { project }) } : payload;
  const shown = await privatePayload(scoped, options);
  if (shown === scoped) return buildSummary(payload, filter, opts);
  const summary = buildSummary(shown, rest, opts);
  return project ? { ...summary, filter: { ...summary.filter, project: REDACTED_PROJECT_FILTER } } : summary;
}

function writeOutput(text: string, output: string | undefined): void {
  if (!output) {
    process.stdout.write(text);
    return;
  }
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, text, 'utf-8');
}

/**
 * The export's payload cut to `sessions`, with the meta a direct export of those sessions would
 * carry: totals and coverage as `payload-builder.ts` computes them, the agents and model lists of
 * these sessions only, and the filter's period.
 */
function reportPayloadFor(source: ReportPayload, sessions: ReportSessionRecord[], options: ViewOptions, filter: ViewFilter, now: number): ReportPayload {
  const totals = { sessions: sessions.length, durationMs: 0, turns: 0, files: 0, netLines: 0, toolCallsTotal: 0, toolSuccessRate: 0, totalCostUSD: 0, cacheReadCostUSD: 0, pricedSessions: 0 };
  let toolCallsSuccess = 0;
  const coverage = new Map<string, AgentCoverage>();
  const models = new Set<string>();
  for (const s of sessions) {
    const priced = isPriced(s);
    totals.durationMs += s.durationMs;
    totals.turns += s.turns;
    totals.files += s.fileOps;
    totals.netLines += s.netLines;
    totals.toolCallsTotal += s.toolCallsTotal;
    toolCallsSuccess += s.toolCallsSuccess;
    totals.totalCostUSD += s.costUSD;
    totals.cacheReadCostUSD += s.cacheReadCostUSD;
    if (priced) totals.pricedSessions += 1;
    const cov = coverage.get(s.agentName) ?? { agentName: s.agentName, total: 0, priced: 0, withLog: 0 };
    cov.total += 1;
    if (s.hadLog) cov.withLog += 1;
    if (priced) cov.priced += 1;
    coverage.set(s.agentName, cov);
    for (const m of s.perModelCost ?? []) models.add(m.model);
  }
  totals.toolSuccessRate = totals.toolCallsTotal ? Math.round((toolCallsSuccess / totals.toolCallsTotal) * 1000) / 10 : 0;
  const meta = source.meta;
  return {
    meta: {
      ...meta,
      generatedAt: new Date(now).toISOString(),
      rangeLabel: options.last ?? (options.from || options.to ? 'custom' : meta.rangeLabel),
      agents: [...new Set(sessions.map((s) => s.agentName))],
      projectFilter: options.project ?? meta.projectFilter,
      totals,
      unpricedModels: (meta.unpricedModels ?? []).filter((m) => models.has(m)),
      estimatedModels: (meta.estimatedModels ?? []).filter((m) => models.has(m)),
      localModels: (meta.localModels ?? []).filter((m) => models.has(m)),
      coverage: [...coverage.values()].sort((a, b) => b.total - a.total),
      ...(filter.from !== undefined && { periodStart: new Date(filter.from).toISOString() }),
      ...(filter.to !== undefined && { periodEnd: new Date(filter.to).toISOString() }),
    },
    sessions,
  };
}
