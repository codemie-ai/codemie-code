import type { CopilotEvent, CopilotShutdownData } from '@/agents/plugins/copilot-cli/copilot-cli-event-types.js';
import { extractCopilotToolActivity, type OpenToolCall } from '@/agents/plugins/copilot-cli/copilot-cli.tool-activity.js';
import { extractSlashCommand, isSubagentPrompt } from '@/agents/plugins/copilot-cli/copilot-cli.constants.js';
import { reduceHookEvent } from '@/agents/core/hook-event-keep-list.js';
import { copilotCliConfirmedNames } from './copilot-cli-otlp.confirmed-names.js';
import { buildUsageRows, stableEventId, USAGE_REQUEST_EVENT_TYPE, type PendingMessage } from './copilot-cli-otlp.request-usage.js';
import { buildUnhookedToolEvents } from './copilot-cli-otlp.unhooked-tools.js';
import { priceMetaDiscriminator, type PriceMeta } from '@/utils/price-meta.js';
import { attachFinalPassPriceMeta } from './copilot-cli-otlp.price-meta.js';

export type { PendingMessage };

export { stableEventId, USAGE_REQUEST_EVENT_TYPE };
export const SESSION_SUMMARY_EVENT_TYPE = 'agent.session.summary';

/** Running totals a summary is built from; also what the `agentStop` cursor persists. */
export interface SummaryCounters {
  toolCalls: number;
  toolErrors: number;
  apiCalls: number;
  turns: number;
  models: Record<string, number>;
}

export interface SummaryDetails {
  tools?: Record<string, { calls: number; errors: number }>;
  filesWritten: string[];
  filesEdited: string[];
  linesAdded: number | null;
  linesRemoved: number | null;
  /** Slash commands in call order, repeats kept, no leading slash (same contract as the Claude summary). */
  commands?: string[];
}

export const EMPTY_COUNTERS: SummaryCounters = { toolCalls: 0, toolErrors: 0, apiCalls: 0, turns: 0, models: {} };

export interface SliceOptions {
  initialModel?: string;
  seedOpenCalls?: Record<string, OpenToolCall>;
  seedPendingMessages?: PendingMessage[];
  seedSawUsageRecords?: boolean;
  clientVersion?: string;
  /** No more events are coming for this session: nothing is held back. */
  isFinal?: boolean;
}

/** Counters of one slice of the transcript, plus the usage rows built from it. */
export function summarizeSlice(
  sessionId: string,
  events: CopilotEvent[],
  mode: 'full' | 'incremental',
  options: SliceOptions = {}
): {
  counters: SummaryCounters;
  details: SummaryDetails;
  rows: Record<string, unknown>[];
  partial: boolean;
  lastModel?: string;
  openCalls: Record<string, OpenToolCall>;
  pendingMessages: PendingMessage[];
  sawUsageRecords: boolean;
} {
  const { rows, partial, lastModel, pendingMessages, sawUsageRecords } = buildUsageRows(sessionId, events, mode, {
    initialModel: options.initialModel,
    pendingMessages: options.seedPendingMessages,
    priorSawUsageRecords: options.seedSawUsageRecords,
    clientVersion: options.clientVersion,
    isFinal: options.isFinal,
  });
  const activity = extractCopilotToolActivity(events, options.seedOpenCalls);
  const mainRequests = new Set<string>();
  const models: Record<string, number> = {};
  for (const row of rows) {
    if (row['scope_kind'] !== 'main') continue;
    const requestId = String(row['request_id']);
    if (mainRequests.has(requestId)) continue;
    mainRequests.add(requestId);
    const model = String(row['model']);
    models[model] = (models[model] ?? 0) + 1;
  }

  let toolCalls = 0;
  let toolErrors = 0;
  const tools: Record<string, { calls: number; errors: number }> = {};
  for (const [name, count] of Object.entries(activity.tools)) {
    const errors = activity.toolStatus[name]?.failure ?? 0;
    tools[name] = { calls: count, errors };
    toolCalls += count;
    toolErrors += errors;
  }

  const commands: string[] = [];
  let userTurns = 0;
  for (const e of events) {
    if (e.type !== 'user.message') continue;
    // A sub-agent's injected prompt is neither a user turn nor a user-typed command.
    if (isSubagentPrompt(e.data)) continue;
    userTurns++;
    const data = (e.data ?? {}) as { content?: string; transformedContent?: string };
    const command = extractSlashCommand(data.content, data.transformedContent);
    if (command) commands.push(command);
  }

  const written = new Set(activity.fileOperations.filter((o) => o.type === 'write').map((o) => o.path));
  const edited = new Set(activity.fileOperations.filter((o) => o.type === 'edit').map((o) => o.path));
  let linesAdded: number | null = null;
  let linesRemoved: number | null = null;
  const shutdown = [...events].reverse().find((e) => e.type === 'session.shutdown')?.data as CopilotShutdownData | undefined;
  if (shutdown?.codeChanges) {
    linesAdded = shutdown.codeChanges.linesAdded ?? null;
    linesRemoved = shutdown.codeChanges.linesRemoved ?? null;
    for (const path of shutdown.codeChanges.filesModified ?? []) {
      if (!written.has(path)) edited.add(path);
    }
  }

  return {
    counters: {
      toolCalls,
      toolErrors,
      apiCalls: mainRequests.size,
      turns: userTurns,
      models,
    },
    details: { tools, filesWritten: [...written], filesEdited: [...edited], linesAdded, linesRemoved, commands: [...commands] },
    rows,
    partial,
    lastModel,
    openCalls: activity.openCalls,
    pendingMessages,
    sawUsageRecords,
  };
}

export function addCounters(a: SummaryCounters, b: SummaryCounters): SummaryCounters {
  const models = { ...a.models };
  for (const [model, count] of Object.entries(b.models)) models[model] = (models[model] ?? 0) + count;
  return {
    toolCalls: a.toolCalls + b.toolCalls,
    toolErrors: a.toolErrors + b.toolErrors,
    apiCalls: a.apiCalls + b.apiCalls,
    turns: a.turns + b.turns,
    models,
  };
}

export function mergeDetails(a: SummaryDetails, b: SummaryDetails): SummaryDetails {
  const tools: Record<string, { calls: number; errors: number }> = { ...(a.tools ?? {}) };
  for (const [name, t] of Object.entries(b.tools ?? {})) {
    const prior = tools[name] ?? { calls: 0, errors: 0 };
    tools[name] = { calls: prior.calls + t.calls, errors: prior.errors + t.errors };
  }
  const written = new Set([...a.filesWritten, ...b.filesWritten]);
  const edited = new Set([...a.filesEdited, ...b.filesEdited].filter((p) => !written.has(p)));
  return {
    tools,
    filesWritten: [...written],
    filesEdited: [...edited],
    linesAdded: b.linesAdded ?? a.linesAdded,
    linesRemoved: b.linesRemoved ?? a.linesRemoved,
    commands: [...(a.commands ?? []), ...(b.commands ?? [])],
  };
}

export function buildSessionSummaryEvent(input: {
  sessionId: string;
  phase: 'incremental' | 'final';
  counters: SummaryCounters;
  details: SummaryDetails;
  startedAt: string;
  endedAt: string;
  usagePartial: boolean;
  /** Omitted (and the legacy id kept) when null or absent. */
  priceMeta?: PriceMeta | null;
}): Record<string, unknown> {
  const { sessionId, phase, counters, details, startedAt, endedAt, priceMeta } = input;
  // A summary re-sent with a changed meta must be stored again, so the meta joins its id.
  const idKey = priceMeta ? `${phase}:${endedAt}:${priceMetaDiscriminator(priceMeta)}` : `${phase}:${endedAt}`;
  const diff = startedAt && endedAt ? Date.parse(endedAt) - Date.parse(startedAt) : NaN;
  const ranked = Object.entries(counters.models).sort((a, b) => b[1] - a[1]).map(([model]) => model);
  const filesChanged = new Set([...details.filesWritten, ...details.filesEdited]);
  return {
    type: SESSION_SUMMARY_EVENT_TYPE,
    session_id: sessionId,
    timestamp: endedAt || undefined,
    event_id: stableEventId(SESSION_SUMMARY_EVENT_TYPE, sessionId, idKey),
    is_final: phase === 'final',
    started_at: startedAt,
    ended_at: endedAt || null,
    duration_ms: Number.isFinite(diff) && diff >= 0 ? diff : null,
    api_calls: counters.apiCalls,
    tool_calls: counters.toolCalls,
    tool_errors: counters.toolErrors,
    tool_results: counters.toolCalls,
    ...(details.tools ? { tools: details.tools } : {}),
    commands: details.commands ?? [],
    primary_command: details.commands?.[0] ?? '',
    turns: counters.turns,
    models: ranked,
    primary_model: ranked[0] ?? '',
    lines_added: details.linesAdded,
    lines_removed: details.linesRemoved,
    files_changed: filesChanged.size,
    files_written: details.filesWritten.length,
    files_edited: details.filesEdited.length,
    usage_partial: input.usagePartial,
    ...(priceMeta ? { price_meta: priceMeta } : {}),
  };
}

/**
 * Identity and project fields the hook-time adapter already resolved on the session's own
 * `agent.session.end` event. Reused verbatim so deferred events carry the same user, project,
 * repo and branch as the lifecycle events, without the daemon resolving anything itself.
 */
export const TEMPLATE_FIELDS = [
  'user_email', 'developer_name', 'identity_source', 'codemie_project_name', 'codemie_cli_version',
  'git_branch', 'repo_remote', 'story_id', 'story_source', 'platform', 'client_version', 'entrypoint', 'cwd', 'schema_version',
] as const;

export interface DeferredUsageOptions {
  /** The transcript is only a tail of the session. */
  truncated?: boolean;
  /**
   * The transcript has no `session.shutdown` yet: emit the usage rows only. A final summary built
   * without a shutdown would carry an empty `ended_at` — a different `event_id` than the one the
   * real, later enrichment produces — so both would be stored and double-count.
   */
  withoutSummary?: boolean;
  /**
   * Reduce every built event (EPMCDME-17748). Defaults to the template's own `analytics_reduction: true`, the
   * hook-time decision of the session.
   */
  reduced?: boolean;
  /**
   * The session state's `priceMetaModels`: the models the stop pass already sent `price_meta` for. When
   * given, a model of the final slice outside it gets its rates (on its first row and on the final
   * summary); nothing is attached when it is absent or every model is covered.
   */
  coveredModels?: readonly string[];
}

/**
 * Wire-ready deferred events (every usage row + the final summary) for one finished session, built from scratch.
 * `sessionEnd` has already fired, so no request is in flight and nothing is held back.
 */
export function buildDeferredUsageEvents(
  template: Record<string, unknown>,
  events: CopilotEvent[],
  fallbackClientVersion = '',
  options: DeferredUsageOptions = {}
): Record<string, unknown>[] {
  const { truncated = false, withoutSummary = false, coveredModels } = options;
  const reduced = options.reduced ?? template['analytics_reduction'] === true;
  const sessionId = String(template['session_id'] ?? '');
  const common: Record<string, unknown> = {};
  for (const key of TEMPLATE_FIELDS) {
    if (template[key] !== undefined) common[key] = template[key];
  }
  if (!common['client_version'] && fallbackClientVersion) common['client_version'] = fallbackClientVersion;

  const slice = summarizeSlice(sessionId, events, 'full', { isFinal: true });
  const finalPriceMeta = coveredModels === undefined
    ? null
    : attachFinalPassPriceMeta(slice.rows, coveredModels, Object.keys(slice.counters.models));
  const start = events.find((e) => e.type === 'session.start')?.data as { startTime?: string } | undefined;
  const lastShutdown = [...events].reverse().find((e) => e.type === 'session.shutdown');
  const endedAt = lastShutdown?.timestamp ?? '';
  // A tail-only transcript would yield a final summary that understates the incremental totals, so omit it.
  const outgoing: Record<string, unknown>[] = [...slice.rows];
  if (!truncated) outgoing.push(...buildUnhookedToolEvents(sessionId, events, { reduced }));
  if (!truncated && !withoutSummary) {
    outgoing.push(buildSessionSummaryEvent({
      sessionId,
      phase: 'final',
      counters: slice.counters,
      details: slice.details,
      startedAt: start?.startTime ?? events[0]?.timestamp ?? endedAt,
      endedAt,
      usagePartial: slice.partial,
      priceMeta: finalPriceMeta,
    }));
  }

  const merged = outgoing.map((event) => ({ ...common, ...event }));
  return reduced
    ? merged.map((event) => reduceHookEvent({ ...event, analytics_reduction: true }, copilotCliConfirmedNames((event as Record<string, unknown>)['type'])))
    : merged;
}
