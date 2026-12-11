/**
 * What `codemie analytics view` reads: an export file and the filter flags. Every problem is a
 * {@link ViewInputError} whose message is one line a user can act on.
 */

import { readFileSync } from 'node:fs';
import { CodeMieError } from '@/utils/errors.js';
import { parseFilterDate } from '@/utils/date-filter.js';
import { parseDuration } from '../date-args.js';
import type { DispatchEvent, TokenUsage } from '../cost/types.js';
import type { ReportMeta, ReportPayload, ReportSessionRecord } from '../report/types.js';
import type { NamedInvocationStats } from '../types.js';
import type { ViewFilter } from './types.js';

export class ViewInputError extends CodeMieError {
  constructor(message: string) {
    super(message);
    this.name = 'ViewInputError';
  }
}

/**
 * The JSON kind of each field of `T` as `codemie analytics --export json` writes it: a finite
 * number, a string, true/false, a list of strings, a nested object or a list of objects. Built
 * from the record types, so a field added to them or retyped there fails to compile until the
 * schema below follows.
 */
type Kind<T> =
  T extends number ? 'number'
  : T extends string ? 'string'
  : T extends boolean ? 'boolean'
  : T extends readonly string[] ? 'string[]'
  : T extends ReadonlyArray<infer Item> ? readonly [Fields<Item>]
  : Fields<T>;
type Fields<T> = { readonly [K in keyof T]-?: Kind<NonNullable<T[K]>> };

interface ShapeFields { readonly [field: string]: Shape }
type Shape = 'number' | 'string' | 'boolean' | 'string[]' | ShapeFields | readonly [ShapeFields];

const TOKENS: Fields<TokenUsage> = {
  input: 'number', output: 'number', cacheRead: 'number', cacheCreation: 'number', cacheCreation1h: 'number', total: 'number',
};
const INVOCATIONS: Fields<NamedInvocationStats> = { name: 'string', totalCalls: 'number', successCount: 'number', failureCount: 'number' };
const DISPATCH: Fields<DispatchEvent> = {
  kind: 'string', name: 'string', start: 'number', durationMs: 'number', id: 'string', ownerAgentId: 'string',
  agentId: 'string', parentId: 'string', depth: 'number', relationshipStatus: 'string', acknowledgedAt: 'number',
  observedEnd: 'number', completedAt: 'number', elapsedMs: 'number', status: 'string', tokens: TOKENS, costUSD: 'number',
  inclusiveTokens: TOKENS, inclusiveCostUSD: 'number', attributionStatus: 'string', attributionScope: 'string',
  tools: [{ name: 'string', calls: 'number' }],
};
const SESSION: Fields<ReportSessionRecord> = {
  sessionId: 'string', agentName: 'string', provider: 'string', project: 'string', branch: 'string', title: 'string',
  startTime: 'number', durationMs: 'number', turns: 'number', fileOps: 'number', linesAdded: 'number',
  linesRemoved: 'number', linesModified: 'number', netLines: 'number', filesChanged: 'number', filesWritten: 'number',
  filesEdited: 'number', toolCallsTotal: 'number', toolCallsSuccess: 'number', toolCallsFailure: 'number',
  models: 'string[]', languages: 'string[]',
  tools: [{ toolName: 'string', totalCalls: 'number', successCount: 'number', failureCount: 'number', successRate: 'number' }],
  skillInvocations: [INVOCATIONS], agentInvocations: [INVOCATIONS], commandInvocations: [INVOCATIONS],
  sessionSource: 'string', tokens: TOKENS, costUSD: 'number', cacheReadCostUSD: 'number',
  perModelCost: [{ model: 'string', tokens: TOKENS, costUSD: 'number', unpriced: 'boolean', estimated: 'boolean', local: 'boolean', partial: 'boolean' }],
  hadLog: 'boolean', agentSessionFile: 'string',
  costSeries: [{ t: 'number', cost: 'number', tokens: 'number' }],
  modelTimeline: [{
    t: 'number', model: 'string', costUSD: 'number', tokens: 'number', requestedModel: 'string', requestedAlias: 'string',
    routingFamily: 'string', routingTier: 'string', routingTierRaw: 'string', routedModel: 'string',
    classifierModel: 'string', routerType: 'string', routingSource: 'string', decisionSource: 'string',
    counterfactualModel: 'string', estimatedMaxCostUSD: 'number', potentialSavingsUSD: 'number',
  }],
  dispatches: [DISPATCH], dispatchesComplete: 'boolean',
  capturedAt: 'number', observedStart: 'number', observedEnd: 'number', costSource: 'string', costBasis: 'string',
  rootOwnTokens: TOKENS, rootOwnCostUSD: 'number', unlinkedTokens: TOKENS, unlinkedCostUSD: 'number',
  unlinkedAgentIds: 'string[]', classifierCostUSD: 'number', routingCostKnown: 'boolean', routedTurnsPct: 'number',
  premiumRequests: 'number', usagePartial: 'boolean', usageUnavailableReason: 'string',
};
const META: Fields<ReportMeta> = {
  generatedAt: 'string', capturedAt: 'number', rangeLabel: 'string', agents: 'string[]', projectFilter: 'string',
  totals: {
    sessions: 'number', durationMs: 'number', turns: 'number', files: 'number', netLines: 'number',
    toolCallsTotal: 'number', toolSuccessRate: 'number', totalCostUSD: 'number', cacheReadCostUSD: 'number',
    pricedSessions: 'number',
  },
  unpricedModels: 'string[]', estimatedModels: 'string[]', localModels: 'string[]',
  coverage: [{ agentName: 'string', total: 'number', priced: 'number', withLog: 'number' }],
  userEmail: 'string', periodStart: 'string', periodEnd: 'string',
};

function isList(shape: ShapeFields | readonly [ShapeFields]): shape is readonly [ShapeFields] {
  return Array.isArray(shape);
}

/**
 * The first place where `value` is not of the kind `shape` gives it, as `at.path is not …`; or
 * undefined. A field that is left out passes, since an older export lacks the newer fields.
 */
function mismatch(value: unknown, shape: Shape, at: string): string | undefined {
  if (shape === 'number') return typeof value === 'number' && Number.isFinite(value) ? undefined : `${at} is not a number`;
  if (shape === 'string') return typeof value === 'string' ? undefined : `${at} is not a string`;
  if (shape === 'boolean') return typeof value === 'boolean' ? undefined : `${at} is not true or false`;
  if (shape === 'string[]') {
    return Array.isArray(value) && value.every((item) => typeof item === 'string') ? undefined : `${at} is not a list of strings`;
  }
  if (isList(shape)) {
    if (!Array.isArray(value)) return `${at} is not a list`;
    for (let i = 0; i < value.length; i++) {
      const found = mismatch(value[i], shape[0], `${at}[${i}]`);
      if (found) return found;
    }
    return undefined;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return `${at} is not an object`;
  for (const [field, fieldShape] of Object.entries(shape)) {
    const fieldValue = (value as Record<string, unknown>)[field];
    if (fieldValue === undefined) continue;
    const found = mismatch(fieldValue, fieldShape, `${at}.${field}`);
    if (found) return found;
  }
  return undefined;
}

/**
 * Why `data` is not an export, or undefined when it is one: `{meta, sessions}` with every field of
 * the kind the export writes, and every session with a `sessionId` and a `startTime`. The HTML
 * report puts numbers into its markup as they are, so a string where a number belongs would run
 * as HTML in the report: no such file is read.
 */
function exportProblem(data: unknown): string | undefined {
  const { meta, sessions } = (typeof data === 'object' && data !== null ? data : {}) as { meta?: unknown; sessions?: unknown };
  if (typeof meta !== 'object' || meta === null || !Array.isArray(sessions)) {
    return 'expected the {meta, sessions} of codemie analytics --export json';
  }
  const metaProblem = mismatch(meta, META, 'meta');
  if (metaProblem) return metaProblem;
  for (let i = 0; i < sessions.length; i++) {
    const at = `sessions[${i}]`;
    const problem = mismatch(sessions[i], SESSION, at);
    if (problem) return problem;
    const { sessionId, startTime } = sessions[i] as Partial<ReportSessionRecord>;
    if (sessionId === undefined) return `${at}.sessionId is missing`;
    if (startTime === undefined) return `${at}.startTime is missing`;
  }
  return undefined;
}

/**
 * Reads a `codemie analytics --export json` file (or several merged into one). When two rows
 * share a `sessionId`, the later one wins: it is the newer capture of that session.
 */
export function readExportFile(path: string): ReportPayload {
  let text: string;
  try {
    text = readFileSync(path, 'utf-8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw new ViewInputError(`Cannot read ${path}: ${code === 'ENOENT' ? 'file not found' : (error as Error).message}`);
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new ViewInputError(`${path} is not an analytics export: it is not JSON`);
  }
  const problem = exportProblem(data);
  if (problem) {
    throw new ViewInputError(`${path} is not an analytics export: ${problem}`);
  }
  const { meta, sessions } = data as ReportPayload;
  const bySessionId = new Map<string, ReportSessionRecord>();
  for (const session of sessions) {
    bySessionId.set(session.sessionId, session);
  }
  return { meta, sessions: [...bySessionId.values()] };
}

/**
 * `YYYY-MM-DD` keeps the CLI's UTC-day meaning (`to` is the day's last ms); a timestamp with a
 * time (`2026-11-19T00:00:00+02:00`) is used exactly.
 */
export function parseViewDate(value: string, edge: 'from' | 'to'): number {
  const date = parseFilterDate(value, edge);
  if (!date) {
    throw new ViewInputError(`Invalid --${edge} date "${value}" — use YYYY-MM-DD (a UTC day) or an ISO timestamp`);
  }
  return date.getTime();
}

export interface ViewFilterOptions {
  from?: string;
  to?: string;
  last?: string;
  agent?: string;
  project?: string;
  branch?: string;
}

/** The filter flags as a {@link ViewFilter}. `--last` wins over `--from`/`--to`, as in `codemie analytics`. */
export function viewFilterFrom(options: ViewFilterOptions, now: number): ViewFilter {
  const filter: ViewFilter = {};
  if (options.from) filter.from = parseViewDate(options.from, 'from');
  if (options.to) filter.to = parseViewDate(options.to, 'to');
  if (options.last) {
    const duration = parseDuration(options.last);
    if (!duration) {
      throw new ViewInputError(`Invalid --last duration "${options.last}" — use a number and a unit, e.g. 7d, 24h, 30m`);
    }
    filter.from = now - duration;
    filter.to = now;
  } else if (filter.from !== undefined && filter.to !== undefined && filter.from > filter.to) {
    throw new ViewInputError(`--from ${options.from} is after --to ${options.to}`);
  }
  if (options.agent) filter.agent = options.agent;
  if (options.project) filter.project = options.project;
  if (options.branch) filter.branch = options.branch;
  return filter;
}
