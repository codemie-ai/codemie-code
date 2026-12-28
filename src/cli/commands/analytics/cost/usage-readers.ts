/**
 * Per-agent token usage extraction from a parsed native session.
 *
 * Each agent stores token usage differently in its native transcript. These
 * readers normalize that into a per-model {@link TokenUsage} map. Agents without
 * a reader (or sessions with no usage data) return an empty map, which the
 * enricher treats as "unpriced".
 */

import type { ParsedSession } from '@/agents/core/session/BaseSessionAdapter.js';
import { buildClaudeOwnership } from './claude-ownership.js';
import type { TokenUsage } from './types.js';
import { emptyUsage, addUsage } from './cost-calculator.js';
import { isCodexFamilyAgent } from './codex-agent.js';
import { isPiFamilyAgent } from './pi-agent.js';
import { isAgyFamilyAgent } from './agy-agent.js';
import { PI_FORKED_CONTINUATION } from '@/agents/plugins/pi/pi.session.js';
import { codexTurnContextModel } from '@/agents/plugins/codex/codex-message-types.js';
import { logger } from '@/utils/logger.js';
// Plain JS + hand-written .d.mts, not compiled TS modules: these are the exact files any agent's
// statusline deploys as a sibling (see routing-headers.mjs's own header comment for why).
import { parseRoutingHeaders, type RoutingDecision, type RoutingHeaderSource } from '../../../../utils/routing-headers.mjs';
import { parseBackendModelName } from '../../../../utils/bedrock-pricing.mjs';
import { normalizeModelName } from '@/utils/model-normalizer.js';
import { resolvePrice } from '@/utils/pricing.js';
import { resolveKimiModelId } from '@/agents/plugins/kimi/kimi.env-model.js';
import { stepTime, type AgyParsedSession, type AgyStep } from '@/agents/plugins/agy/session/agy-transcript.js';

/** model -> usage */
type UsageMap = Map<string, TokenUsage>;

function accumulate(map: UsageMap, model: string, usage: TokenUsage): void {
  map.set(model, addUsage(map.get(model) ?? emptyUsage(), usage));
}

/**
 * Adapters are contracted to return `messages: unknown[]`, but a malformed or partially-written
 * native log can yield a non-array. Coerce defensively so a single bad session never throws out
 * of cost enrichment (matching the graceful degradation used elsewhere in the cost pipeline).
 */
function messagesOf(parsed: ParsedSession): unknown[] {
  return Array.isArray(parsed.messages) ? parsed.messages : [];
}

/**
 * The session's message arrays: main transcript first, then every linked transcript the adapter
 * parsed into `parsed.subagents` — transcripts of Task/Agent dispatches, and for Pi also the
 * `/fork` continuations that carry the rest of the same conversation. Their token usage belongs
 * to the owning session — readers that skip them undercount sessions that dispatch agents.
 * Non-array `messages` entries are skipped with the same defensive posture as {@link messagesOf}.
 */
function allMessageArrays(parsed: ParsedSession): unknown[][] {
  const arrays: unknown[][] = [messagesOf(parsed)];
  for (const sub of parsed.subagents ?? []) {
    if (Array.isArray(sub.messages)) {
      arrays.push(sub.messages);
    }
  }
  return arrays;
}

interface ClaudeRawMessage {
  requestId?: string;
  timestamp?: string; // top-level ISO timestamp on the native JSONL line
  message?: RoutingHeaderSource & {
    id?: string;
    model?: string;
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      cache_read_input_tokens?: number;
      cache_creation_input_tokens?: number;
      cache_creation?: {
        ephemeral_1h_input_tokens?: number;
        ephemeral_5m_input_tokens?: number;
      };
    };
  };
}

/**
 * One assistant API response's usage, plus a dedup key for cross-session de-duplication.
 * Routing fields (see {@link RoutingDecision}) are parsed once by {@link parseRoutingHeaders}
 * and merged in — this interface adds only the per-message concerns routing parsing knows
 * nothing about.
 */
export interface UsageRecord extends RoutingDecision {
  /** `${message.id}::${requestId}` — null when neither is present (cannot dedupe ⇒ always counted). */
  key: string | null;
  /** Message epoch ms (for per-turn series); null when absent/unparseable. */
  ts: number | null;
  model: string;
  /** The response's own model name, where `model` is the backend id instead. */
  responseModel?: string;
  usage: TokenUsage;
  /** Canonical Claude transcript owner; preserved when replay supplies fuller usage. */
  ownerAgentId?: string;
}

function usageWeight(usage: TokenUsage): number {
  return usage.input + usage.output + usage.cacheRead + usage.cacheCreation;
}

function isMoreCompleteUsageRecord(candidate: UsageRecord, current: UsageRecord): boolean {
  const candidateWeight = usageWeight(candidate.usage);
  const currentWeight = usageWeight(current.usage);
  if (candidateWeight !== currentWeight) {
    return candidateWeight > currentWeight;
  }
  if (candidate.ts !== null && current.ts !== null && candidate.ts !== current.ts) {
    return candidate.ts > current.ts;
  }
  return false;
}

/**
 * Append `record`, collapsing repeats of the same dedup key in place.
 *
 * One API response can legitimately appear more than once in the transcripts an extractor
 * walks — Claude Code writes progressive JSONL rows for a streaming response, and Pi copies
 * inherited history verbatim into a forked log. Keeping the most complete row (rather than the
 * first or the last) stops a partial chunk from winning, and replacing in place keeps the
 * record's original position so chronological order survives.
 */
function appendDedupedRecord(records: UsageRecord[], keyed: Map<string, UsageRecord>, record: UsageRecord): void {
  if (record.key === null) {
    records.push(record); // unkeyable ⇒ always counted
    return;
  }
  const current = keyed.get(record.key);
  if (!current) {
    keyed.set(record.key, record);
    records.push(record);
    return;
  }
  if (isMoreCompleteUsageRecord(record, current)) {
    // A more complete streaming row may live in inherited child history. It updates
    // usage, never the original response's owner (the same rule as cross-session dedup).
    const replacement = current.ownerAgentId === undefined ? record : { ...record, ownerAgentId: current.ownerAgentId };
    const index = records.indexOf(current);
    if (index !== -1) {
      records[index] = replacement;
    }
    keyed.set(record.key, replacement);
  }
}

/**
 * Records whose dedup key no earlier session has claimed, marking each survivor as claimed.
 * Order is preserved. `seen` is shared across every session in a run, so the EARLIEST session
 * owns a response that several transcripts replay.
 */
function takeUnseenRecords(records: UsageRecord[], seen: Set<string>): UsageRecord[] {
  const out: UsageRecord[] = [];
  for (const record of records) {
    if (record.key !== null) {
      if (seen.has(record.key)) {
        continue; // duplicate API response replayed into another session file
      }
      seen.add(record.key);
    }
    out.push(record);
  }
  return out;
}

/** Keep only records this session's own window can plausibly own: untimed ones (existing
 * earliest-owner fallback) or ones at-or-before `windowEnd` (this session's own observed end).
 * The bound is inclusive because `windowEnd` can be the max ts across the session's own
 * messages (for a native-loader-synthesized session, or the floored case in
 * cost-enricher.ts's floorObservedEnd), so that session's own final usage record commonly has
 * `ts === windowEnd` and must not be dropped by its own window. For an ordinary hook-tracked
 * session `windowEnd` is instead the CodeMie session's own `endTime` (data-loader.ts), and for
 * an OTel-synced one the latest event time (otel-loader.ts) — three different clocks, not all
 * of them already equal to a message's own ts, but the inclusive bound is harmless either way
 * (it only ever widens, never narrows, what a session's own window admits).
 * `windowEnd` undefined ⇒ no filtering, preserving today's behavior for an unbounded session. */
function withinWindow(records: UsageRecord[], windowEnd: number | undefined): UsageRecord[] {
  if (windowEnd === undefined) return records;
  return records.filter((r) => r.ts === null || r.ts <= windowEnd);
}

/**
 * Extract one {@link UsageRecord} per Claude assistant message (skipping `<synthetic>`),
 * across the main transcript AND every sub-agent transcript in `parsed.subagents`.
 * Claude Code replays prior turns into resumed/forked session files, so the SAME API
 * response (same message.id + requestId) appears in multiple logs — callers dedupe by `key`.
 * Claude Code can also write progressive JSONL rows for a streaming response before the
 * final usage arrives; keep the most complete same-key row so partial chunks do not win.
 * Records are returned in chronological order when every record is timed; otherwise in
 * concatenation order (main transcript first, then sub-agent files in discovery order).
 */
export function extractClaudeUsageRecords(parsed: ParsedSession): UsageRecord[] {
  const records: UsageRecord[] = [];
  const keyedRecords = new Map<string, UsageRecord>();
  const ownership = buildClaudeOwnership(parsed);
  const owners = [{ ownerAgentId: parsed.sessionId, messages: messagesOf(parsed) }];
  for (const sub of parsed.subagents ?? []) {
    if (Array.isArray(sub.messages)) owners.push({ ownerAgentId: sub.agentId, messages: sub.messages });
  }
  for (const { ownerAgentId, messages } of owners) {
    for (const raw of messages as ClaudeRawMessage[]) {
      const usage = raw.message?.usage;
      if (!usage) {
        continue;
      }
      // Prefer the raw backend id (x-litellm-model-name) over the response's own `model` field:
      // both name the same billable model, but a routed/"capable"-tier turn's own `model` can
      // already be the CodeMie-cleaned name (region qualifier stripped) while the LiteLLM header
      // still carries it — see isBedrockRegionalPremium() in bedrock-pricing.mjs, which
      // needs that qualifier to detect Bedrock's regional pricing premium. `lookupPrice` strips
      // the same qualifier for the base-rate lookup, so this changes nothing about which rate a
      // model resolves to, only whether the region survives for the premium check.
      const responseModel = raw.message?.model;
      const model = parseBackendModelName(raw.message) ?? responseModel ?? 'unknown';
      if (model === '<synthetic>') {
        continue; // synthetic system messages — not a billable model
      }
      const input = usage.input_tokens ?? 0;
      const output = usage.output_tokens ?? 0;
      const cacheRead = usage.cache_read_input_tokens ?? 0;
      const cacheCreation = usage.cache_creation_input_tokens ?? 0;
      const cacheCreation1h = usage.cache_creation?.ephemeral_1h_input_tokens ?? 0;
      const id = raw.message?.id;
      const reqId = raw.requestId;
      const key = id || reqId ? `${id ?? ''}::${reqId ?? ''}` : null;
      const parsedTs = raw.timestamp ? Date.parse(raw.timestamp) : NaN;
      const ts = Number.isFinite(parsedTs) ? parsedTs : null;

      // CodeMie's abstract routing metadata from proxy response headers (stored by Claude Code
      // in message metadata) — parsed once into the RoutingDecision domain entity; the statusline
      // reads the same entity from its own copy of this module (see routing-headers.mjs's header
      // comment) rather than re-deriving it from the raw header strings.
      const routing = parseRoutingHeaders(raw.message);

      appendDedupedRecord(records, keyedRecords, {
        key,
        ts,
        model,
        ...(responseModel && responseModel !== model ? { responseModel } : {}),
        ownerAgentId: key === null ? ownerAgentId : ownership.responseOwners.get(key),
        usage: { input, output, cacheRead, cacheCreation, cacheCreation1h, total: input + output + cacheRead + cacheCreation },
        ...routing,
      });
    }
  }
  // Main and sub-agent records interleave in real time. Sort chronologically when every
  // record is timed — the same condition buildCostSeries uses for its real time axis — so
  // the cumulative cost/token series stays monotonic in time. Single-file sessions are
  // already in order (stable sort ⇒ no-op); any untimed record ⇒ keep concatenation order,
  // matching the series' ordinal-axis fallback.
  if (records.length > 1 && records.every((r) => r.ts !== null)) {
    records.sort((a, b) => (a.ts as number) - (b.ts as number));
  }
  return records;
}

function readClaude(parsed: ParsedSession): UsageMap {
  const out: UsageMap = new Map();
  for (const r of extractClaudeUsageRecords(parsed)) {
    accumulate(out, r.model, r.usage);
  }
  return out;
}

interface ClaudeModelAttachmentLine {
  type?: string;
  timestamp?: string;
  attachment?: { type?: string; identity?: { modelId?: string } };
}

/** One literal model/router alias becoming active at a point in time (see {@link extractModelIdentityTimeline}). */
export interface ModelIdentityEvent {
  ts: number; // epoch ms
  modelId: string;
}

/**
 * Every model switch this session recorded, in chronological order: Claude Code stamps a
 * `type: 'attachment'` line (`attachment.type === 'model'`) with the exact literal alias/id the
 * `model` param held, once at session start and again on every in-session `/model` switch (see
 * `attachment.identity.modelId`). This is the ONE signal that carries the literal alias — even a
 * custom Switchyard variant name that never appears anywhere else — unlike RoutingDecision's own
 * `requestedModel` (from `x-codemie-requested-model`), which for Switchyard reports only the
 * capable-tier CEILING. Sorted ascending so a caller can resolve "which alias was active for a
 * turn at time T" by taking the last entry with `ts <= T` (see cost-enricher.ts's
 * `resolveAliasAt`). Returns null when the session has none (e.g. not this agent's log format).
 */
export function extractModelIdentityTimeline(parsed: ParsedSession): ModelIdentityEvent[] | null {
  const out: ModelIdentityEvent[] = [];
  for (const raw of messagesOf(parsed) as ClaudeModelAttachmentLine[]) {
    if (raw.type !== 'attachment' || raw.attachment?.type !== 'model') {
      continue;
    }
    const modelId = raw.attachment.identity?.modelId;
    const ts = raw.timestamp ? Date.parse(raw.timestamp) : NaN;
    if (modelId && Number.isFinite(ts)) {
      out.push({ ts, modelId });
    }
  }
  if (!out.length) {
    return null;
  }
  out.sort((a, b) => a.ts - b.ts);
  return out;
}

/** Claude Agent SDK `result` line — the authoritative per-model usage rollup, a running total. */
interface ClaudeSdkResult {
  type?: string;
  modelUsage?: Record<
    string,
    {
      inputTokens?: number;
      outputTokens?: number;
      cacheReadInputTokens?: number;
      cacheCreationInputTokens?: number;
      /** Cache-write lifetime split; absent, or an undercount, depending on the Claude Code version. */
      cacheCreationEphemeral1hInputTokens?: number;
      cacheCreationEphemeral5mInputTokens?: number;
    }
  >;
}

/** One `result` line's per-model totals, without `<synthetic>` and all-zero entries. */
function sdkUsageSnapshot(modelUsage: NonNullable<ClaudeSdkResult['modelUsage']>): UsageMap {
  const snapshot: UsageMap = new Map();
  for (const [model, u] of Object.entries(modelUsage)) {
    if (model === '<synthetic>') {
      continue;
    }
    const input = u.inputTokens ?? 0;
    const output = u.outputTokens ?? 0;
    const cacheRead = u.cacheReadInputTokens ?? 0;
    const cacheCreation = u.cacheCreationInputTokens ?? 0;
    const total = input + output + cacheRead + cacheCreation;
    if (total === 0) {
      continue;
    }
    // Versions without the lifetime split are filled in from the assistant lines, see topUpOneHourWrites.
    const cacheCreation1h = u.cacheCreationEphemeral1hInputTokens ?? 0;
    snapshot.set(model, { input, output, cacheRead, cacheCreation, cacheCreation1h, total });
  }
  return snapshot;
}

/**
 * True when `next` cannot continue the running total in `previous`: a model is gone or one of its
 * counts dropped. The 1-hour count is not compared, because it can be an undercount.
 */
function isSdkTotalReset(previous: UsageMap, next: UsageMap): boolean {
  for (const [model, before] of previous) {
    const after = next.get(model);
    if (
      !after ||
      after.input < before.input ||
      after.output < before.output ||
      after.cacheRead < before.cacheRead ||
      after.cacheCreation < before.cacheCreation
    ) {
      return true;
    }
  }
  return false;
}

/** Model name without Claude Code's `[1m]` context suffix, which the price table does not know. */
function withoutContextSuffix(model: string): string {
  return model.replace(/\[1m\]$/i, '');
}

/** Model name without provider prefixes and Claude Code's `[1m]` context suffix, for matching only. */
function comparableModelName(model: string): string {
  return normalizeModelName(withoutContextSuffix(model));
}

/**
 * The entry for `model` in a map keyed by comparable names: the exact name first, else one that
 * differs only by a snapshot date (`-20251001`) present on one side. Two different dates never match.
 */
function findByModelName<T>(byName: Map<string, T>, model: string): T | undefined {
  const name = comparableModelName(model);
  const undated = (value: string): string => value.replace(/-\d{8}$/, '');
  return (
    byName.get(name) ??
    byName.get(undated(name)) ??
    [...byName].find(([key]) => undated(key) === name)?.[1]
  );
}

/**
 * Comparable model name -> the backend id (`x-litellm-model-name`) that served it. The rollup
 * names models without their region, which regional pricing needs; the assistant lines carry it.
 * A model served by several backends gets the one with the most distinct requests, and the one
 * read last on a tie. A backend id without a price (an inference-profile ARN, a custom deployment
 * alias) is left out, so the model keeps the rollup's own name (less `[1m]`), which can be priced.
 */
function backendModelIds(parsed: ParsedSession): Map<string, string> {
  const requestsByModel = new Map<string, Map<string, Set<string>>>();
  let unkeyedLines = 0;
  for (const messages of allMessageArrays(parsed)) {
    for (const { message, requestId } of messages as ClaudeRawMessage[]) {
      const backendId = parseBackendModelName(message);
      if (!message?.model || !backendId) {
        continue;
      }
      const model = comparableModelName(message.model);
      const byBackend = requestsByModel.get(model) ?? new Map<string, Set<string>>();
      requestsByModel.set(model, byBackend);
      const requests = byBackend.get(backendId) ?? new Set<string>();
      // A streaming response repeats its key on several lines; a line without one is its own request.
      requests.add(message.id || requestId ? `${message.id ?? ''}::${requestId ?? ''}` : `line:${unkeyedLines++}`);
      // Re-insert so the map's order is the order each backend was last read in.
      byBackend.delete(backendId);
      byBackend.set(backendId, requests);
    }
  }

  const out = new Map<string, string>();
  for (const [model, byBackend] of requestsByModel) {
    let most = 0;
    for (const [backendId, requests] of byBackend) {
      if (requests.size >= most && resolvePrice(backendId)) {
        most = requests.size;
        out.set(model, backendId);
      }
    }
  }
  return out;
}

/**
 * Raises the 1-hour cache writes in `totals` (keyed by the rollup's own names) to the count on the
 * assistant lines, one per request, and never above the model's cache writes. Some Claude Code
 * versions (Cowork's 2.1.202, for one) leave the lifetime split out of `modelUsage`, while their
 * assistant lines still carry it. Lines are matched by the response's own model name, because one
 * model can have several backend ids. Rollup names that differ only by `[1m]` share one count, so
 * only the part none of them reports yet is handed out.
 */
function topUpOneHourWrites(totals: UsageMap, parsed: ParsedSession): void {
  const groups = new Map<string, { names: string[]; missing: number }>();
  for (const [name, usage] of totals) {
    const key = comparableModelName(name);
    const group = groups.get(key) ?? { names: [], missing: 0 };
    group.names.push(name);
    group.missing -= usage.cacheCreation1h;
    groups.set(key, group);
  }
  for (const { model, responseModel, usage } of extractClaudeUsageRecords(parsed)) {
    const group = findByModelName(groups, responseModel ?? model);
    if (group) {
      group.missing += usage.cacheCreation1h;
    }
  }
  for (const { names, missing } of groups.values()) {
    let left = Math.max(missing, 0);
    for (const name of names) {
      const usage = totals.get(name)!;
      const reported = Math.min(usage.cacheCreation1h, usage.cacheCreation);
      const added = Math.min(left, usage.cacheCreation - reported);
      left -= added;
      totals.set(name, { ...usage, cacheCreation1h: reported + added });
    }
  }
}

/**
 * True when a `result` line carries non-zero usage, i.e. when {@link readClaudeSdkResult} returns a
 * rollup. Stops at the first such line, so callers that need only this answer skip the full read.
 */
function hasSdkRollup(parsed: ParsedSession): boolean {
  return (messagesOf(parsed) as ClaudeSdkResult[]).some(
    (raw) => raw.type === 'result' && !!raw.modelUsage && sdkUsageSnapshot(raw.modelUsage).size > 0
  );
}

/**
 * Claude-3p / Agent SDK transcripts (Claude Desktop local-agent mode, audit.jsonl)
 * emit `result` lines carrying an authoritative `modelUsage` rollup. Summing the
 * streamed assistant turns over-counts cache reads (and some turns carry no usage at
 * all), so prefer modelUsage when present. Each `result` line repeats the running total of
 * the session so far, so only the last one counts, plus the last one before every reset
 * (see {@link isSdkTotalReset}). Keys are backend model ids where the assistant lines name one
 * (see {@link backendModelIds}). Only the 1-hour share of the cache writes is topped up from the
 * assistant lines (see {@link topUpOneHourWrites}). Returns null when no `result` line has non-zero usage.
 */
function readClaudeSdkResult(parsed: ParsedSession): UsageMap | null {
  if (!hasSdkRollup(parsed)) {
    return null;
  }
  const totals: UsageMap = new Map();
  const addSegment = (segment: UsageMap): void => {
    for (const [model, usage] of segment) {
      accumulate(totals, model, usage);
    }
  };
  let current: UsageMap = new Map();
  for (const raw of messagesOf(parsed) as ClaudeSdkResult[]) {
    if (raw.type !== 'result' || !raw.modelUsage) {
      continue;
    }
    const snapshot = sdkUsageSnapshot(raw.modelUsage);
    if (snapshot.size === 0) {
      continue; // an error or interrupted turn can report nothing; keep the earlier totals
    }
    if (isSdkTotalReset(current, snapshot)) {
      addSegment(current);
    }
    current = snapshot;
  }
  addSegment(current);
  topUpOneHourWrites(totals, parsed);
  // Rename last: reset detection and the 1-hour top-up both need the rollup's own names.
  const out: UsageMap = new Map();
  const backendIds = backendModelIds(parsed);
  for (const [model, usage] of totals) {
    accumulate(out, findByModelName(backendIds, model) ?? withoutContextSuffix(model), usage);
  }
  return out;
}

/** Claude Desktop: prefer the SDK modelUsage rollup, else sum assistant usage. */
function readClaudeDesktop(parsed: ParsedSession): UsageMap {
  return readClaudeSdkResult(parsed) ?? readClaude(parsed);
}

interface GeminiRawMessage {
  model?: string;
  tokens?: {
    input?: number;
    output?: number;
    cached?: number;
    total?: number;
  };
}

function readGemini(parsed: ParsedSession): UsageMap {
  const out: UsageMap = new Map();
  for (const raw of messagesOf(parsed) as GeminiRawMessage[]) {
    const t = raw.tokens;
    if (!t) {
      continue;
    }
    const model = raw.model ?? 'gemini';
    const input = t.input ?? 0;
    const output = t.output ?? 0;
    const cacheRead = t.cached ?? 0;
    accumulate(out, model, {
      input,
      output,
      cacheRead,
      cacheCreation: 0,
      cacheCreation1h: 0,
      total: t.total ?? input + output + cacheRead,
    });
  }
  return out;
}

/**
 * Antigravity CLI: one record per model call (a PLANNER_RESPONSE step with usage), keyed by
 * conversation and step. A resumed conversation keeps one transcript across CodeMie launches,
 * so the key lets the earliest launch own each call. agy's `input_tokens` already leaves out
 * `cache_read_tokens`, so the two are disjoint. A step whose model is unknown (the adapter fills
 * it from earlier steps when it can) is counted under 'agy'.
 */
export function extractAgyUsageRecords(parsed: ParsedSession): UsageRecord[] {
  // The adapter names the conversation; a session without it (a test double) keys by its own id.
  const conversationId = (parsed as Partial<AgyParsedSession>).agentSessionId ?? parsed.sessionId;
  const records: UsageRecord[] = [];
  for (const step of messagesOf(parsed) as AgyStep[]) {
    if (step.input_tokens === undefined && step.output_tokens === undefined && step.cache_read_tokens === undefined) {
      continue;
    }
    const input = step.input_tokens ?? 0;
    const output = step.output_tokens ?? 0;
    const cacheRead = step.cache_read_tokens ?? 0;
    records.push({
      key: `agy::${conversationId}::${step.step_index}`,
      ts: stepTime(step) ?? null,
      model: step.model ?? 'agy',
      usage: { input, output, cacheRead, cacheCreation: 0, cacheCreation1h: 0, total: input + output + cacheRead },
    });
  }
  return records;
}

/** Session total for agy: every model call in the transcript. */
function readAgy(parsed: ParsedSession): UsageMap {
  return sumUsageRecords(extractAgyUsageRecords(parsed));
}

/**
 * Raw per-model buckets exactly as the Copilot adapter emits them (Copilot's own field
 * names). Copilot normalizes every provider it proxies to the OpenAI convention.
 */
interface CopilotCliRawMessage {
  model?: string;
  requests?: number;
  partial?: boolean;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    reasoningTokens?: number;
  };
}

/**
 * GitHub Copilot CLI.
 *
 * CONVENTION MISMATCH — the reason this reader is not a pass-through:
 *   Copilot:    `inputTokens` INCLUDES `cacheReadTokens` (OpenAI convention), applied to
 *               every provider it proxies, Anthropic models included.
 *   This repo:  {@link costBreakdown} bills `input` at full rate AND `cacheRead`
 *               separately, so `TokenUsage.input` must EXCLUDE cache reads.
 * Passing `inputTokens` through unchanged over-counts the input component ~36x on a real
 * measured session.
 *
 * `reasoningTokens` is a SUBSET of `outputTokens` (OpenAI convention, corroborated by
 * per-turn output sums matching the shutdown rollup exactly), so it is never billed
 * separately. `cacheWriteTokens` is treated as a subset of fresh input: on observed data
 * cache-write (125,660) fits inside fresh input (150,012), and subtracting can never
 * over-bill. Copilot exposes no cache-TTL split, so all writes fall in the 5m bucket.
 */
function readCopilotCli(parsed: ParsedSession): UsageMap {
  const out: UsageMap = new Map();
  for (const arr of allMessageArrays(parsed)) {
    for (const raw of arr as CopilotCliRawMessage[]) {
      if (!raw || typeof raw !== 'object' || !raw.model || !raw.usage) {
        continue;
      }
      const u = raw.usage;
      const cacheRead = u.cacheReadTokens ?? 0;
      const output = u.outputTokens ?? 0;

      // inputTokens is the TOTAL prompt; peel off the cached and cache-written parts.
      const freshInput = Math.max(0, (u.inputTokens ?? 0) - cacheRead);
      // Clamp cache writes to the fresh input they were written from. Cache creation is
      // priced ABOVE the base input rate, so an inconsistent transcript must not be able
      // to bill more of it than the prompt actually contained. Clamping also keeps `input`
      // non-negative by construction.
      const cacheCreation = Math.min(u.cacheWriteTokens ?? 0, freshInput);
      const input = freshInput - cacheCreation;

      accumulate(out, raw.model, {
        input,
        output,
        cacheRead,
        cacheCreation,
        cacheCreation1h: 0,
        total: input + output + cacheRead + cacheCreation,
      });
    }
  }
  return out;
}

interface CodexRolloutLine {
  timestamp?: string;
  type?: string;
  payload?: {
    type?: string;
    model?: string;
    turn_id?: string;
    info?: {
      total_token_usage?: CodexTokenBlock;
      last_token_usage?: CodexTokenBlock;
    } | null;
  };
}

interface CodexTokenBlock {
  input_tokens?: number;
  cached_input_tokens?: number;
  output_tokens?: number;
  reasoning_output_tokens?: number;
  total_tokens?: number;
}

function codexBlockToUsage(block: CodexTokenBlock): TokenUsage {
  const cacheRead = block.cached_input_tokens ?? 0;
  // Codex/OpenAI `input_tokens` is the FULL prompt count and already INCLUDES cached tokens
  // (unlike Anthropic, where input and cache-read are disjoint fields). Subtract so the cached
  // portion is priced once — at the cache-read rate — instead of also at the full input rate,
  // since costBreakdown sums `input + cacheRead`. See cost-calculator.costBreakdown.
  const input = Math.max(0, (block.input_tokens ?? 0) - cacheRead);
  const output = block.output_tokens ?? 0;
  const total = block.total_tokens ?? input + output + cacheRead;
  return { input, output, cacheRead, cacheCreation: 0, cacheCreation1h: 0, total };
}

function codexLines(parsed: ParsedSession): CodexRolloutLine[] {
  return messagesOf(parsed) as CodexRolloutLine[];
}

function codexDefaultModel(parsed: ParsedSession): string {
  const meta = parsed.metadata as { model?: string } | undefined;
  return meta?.model?.trim() || 'unknown';
}

/**
 * Per-turn usage from Codex `token_count` events (`last_token_usage`), correlated with the
 * most recent `turn_context.model`. Sub-agent rollouts attached to `parsed.subagents` are
 * included in the session total but not in the per-turn series (parent transcript only).
 */
export function extractCodexUsageRecords(parsed: ParsedSession): UsageRecord[] {
  const records: UsageRecord[] = [];
  let currentModel = codexDefaultModel(parsed);
  let turnIndex = 0;

  for (const raw of codexLines(parsed)) {
    currentModel = codexTurnContextModel(raw) ?? currentModel;
    if (raw.type !== 'event_msg' || raw.payload?.type !== 'token_count' || !raw.payload.info?.last_token_usage) {
      continue;
    }
    const ts = raw.timestamp ? Date.parse(raw.timestamp) : NaN;
    const turnId = raw.payload.turn_id ?? `turn-${turnIndex}`;
    turnIndex += 1;
    records.push({
      key: `${parsed.sessionId}::${turnId}`,
      ts: Number.isFinite(ts) ? ts : null,
      model: currentModel,
      usage: codexBlockToUsage(raw.payload.info.last_token_usage),
    });
  }
  return records;
}

/** Session total from the final authoritative `total_token_usage` on the main transcript. */
function readCodex(parsed: ParsedSession): UsageMap {
  const out: UsageMap = new Map();
  let currentModel = codexDefaultModel(parsed);
  let lastTotal: CodexTokenBlock | undefined;

  for (const raw of codexLines(parsed)) {
    currentModel = codexTurnContextModel(raw) ?? currentModel;
    if (raw.type === 'event_msg' && raw.payload?.type === 'token_count' && raw.payload.info?.total_token_usage) {
      lastTotal = raw.payload.info.total_token_usage;
    }
  }

  if (lastTotal) {
    accumulate(out, currentModel, codexBlockToUsage(lastTotal));
  }

  for (const sub of parsed.subagents ?? []) {
    if (!Array.isArray(sub.messages)) {
      continue;
    }
    const subParsed = { ...parsed, messages: sub.messages, subagents: undefined } as ParsedSession;
    const subMap = readCodex(subParsed);
    for (const [model, usage] of subMap) {
      accumulate(out, model, usage);
    }
  }

  return out;
}

/**
 * Sub-agent-only session usage for Codex. The parent transcript total is already carried by the
 * per-turn records ({@link extractCodexUsageRecords}); this returns just the linked child rollouts
 * so callers on the per-turn path can fold sub-agent spend into the session/run total without
 * touching the parent-only series.
 *
 * `windowEnd`, when given, excludes a sub-agent rollout line timestamped after it before taking
 * the "last" `total_token_usage` — the same bound {@link extractCodexUsageRecords}'s caller
 * applies to the parent transcript, kept consistent here even though sub-agent rollout files are
 * linked to one parent dispatch (via `toolUseId` within that session's own parse) and are not
 * currently known to be shared across sessions the way a resumed top-level log is.
 */
export function readCodexSubagentUsage(parsed: ParsedSession, windowEnd?: number): UsageMap {
  const out: UsageMap = new Map();
  for (const sub of parsed.subagents ?? []) {
    if (!Array.isArray(sub.messages)) {
      continue;
    }
    const messages = windowEnd === undefined
      ? sub.messages
      : sub.messages.filter((m) => {
          const line = m as CodexRolloutLine;
          const ts = line.timestamp ? Date.parse(line.timestamp) : NaN;
          return !Number.isFinite(ts) || ts <= windowEnd;
        });
    const subParsed = { ...parsed, messages, subagents: undefined } as ParsedSession;
    for (const [model, usage] of readCodex(subParsed)) {
      accumulate(out, model, usage);
    }
  }
  return out;
}

interface KimiUsageRecord {
  type?: string;
  time?: number;
  model?: string;
  usage?: {
    inputOther?: number;
    output?: number;
    inputCacheRead?: number;
    inputCacheCreation?: number;
  };
}

/**
 * The session-level model the Kimi adapter resolved (from kimi-code.log when the wire only
 * carries the `__kimi_env_model__` placeholder). Used as a fallback so a usage.record still
 * holding the placeholder is attributed to the real, priceable model id.
 */
function kimiSessionModel(parsed: ParsedSession): string | undefined {
  const model = (parsed.metadata as { model?: unknown } | undefined)?.model;
  return typeof model === 'string' ? model : undefined;
}

/**
 * Read Kimi Code usage.record events.
 * Kimi records one usage event per assistant step with inputOther/output/cache fields.
 */
function readKimi(parsed: ParsedSession): UsageMap {
  const out: UsageMap = new Map();
  const envModel = kimiSessionModel(parsed);
  for (const raw of messagesOf(parsed) as KimiUsageRecord[]) {
    if (raw.type !== 'usage.record' || !raw.usage) {
      continue;
    }
    const model = resolveKimiModelId(raw.model ?? 'unknown', envModel);
    const input = raw.usage.inputOther ?? 0;
    const output = raw.usage.output ?? 0;
    const cacheRead = raw.usage.inputCacheRead ?? 0;
    const cacheCreation = raw.usage.inputCacheCreation ?? 0;
    accumulate(out, model, {
      input,
      output,
      cacheRead,
      cacheCreation,
      cacheCreation1h: 0,
      total: input + output + cacheRead + cacheCreation,
    });
  }
  return out;
}

/**
 * Extract ordered, deduped usage records from Kimi wire events for per-turn cost series.
 * Kimi has no stable message/request id, so records cannot be cross-session deduped;
 * each record is session-local and keyed by timestamp when available.
 */
export function extractKimiUsageRecords(parsed: ParsedSession): UsageRecord[] {
  const records: UsageRecord[] = [];
  const envModel = kimiSessionModel(parsed);
  for (const raw of messagesOf(parsed) as KimiUsageRecord[]) {
    if (raw.type !== 'usage.record' || !raw.usage) {
      continue;
    }
    const model = resolveKimiModelId(raw.model ?? 'unknown', envModel);
    const input = raw.usage.inputOther ?? 0;
    const output = raw.usage.output ?? 0;
    const cacheRead = raw.usage.inputCacheRead ?? 0;
    const cacheCreation = raw.usage.inputCacheCreation ?? 0;
    records.push({
      key: null,
      ts: typeof raw.time === 'number' ? raw.time : null,
      model,
      usage: { input, output, cacheRead, cacheCreation, cacheCreation1h: 0, total: input + output + cacheRead + cacheCreation },
    });
  }
  return records;
}

/**
 * Pi's normalized per-response usage block, exactly as Pi persists it (`Usage` in the upstream
 * `packages/ai/src/types.ts:368-389`).
 *
 * NO SUBTRACTION HERE — and that is deliberate. Pi converts EVERY provider it talks to into the
 * Anthropic (disjoint) convention before writing the transcript, so `input`, `cacheRead` and
 * `cacheWrite` never overlap:
 *   - openai-completions: `input = max(0, prompt_tokens - cached_tokens - cache_write_tokens)`
 *     (`packages/ai/src/api/openai-completions.ts:1384-1396`)
 *   - anthropic-messages: the provider's already-disjoint fields are copied through unchanged
 *     (`packages/ai/src/api/anthropic-messages.ts:576-584`)
 * {@link readCopilotCli} and {@link codexBlockToUsage} subtract because THEIR sources report an
 * inclusive prompt total. Applying the same subtraction to Pi would remove the cached prompt a
 * second time and undercount every Pi session by the size of its cache reads — which, on real
 * transcripts, is the overwhelming majority of the prompt.
 *
 * `reasoning` is documented as a subset of `output` (`packages/ai/src/types.ts:375-380`), so it
 * is never billed separately. `cost` is present but always zero for CodeMie-proxied models
 * (Pi has no price table for them), which is why the report prices from the LiteLLM price table instead.
 */
interface PiUsage {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  cacheWrite1h?: number;
  totalTokens?: number;
}

/** A Pi v3 session-log line, narrowed to the fields the usage reader needs. */
interface PiUsageEntry {
  type?: string;
  id?: string;
  /** ISO timestamp on the entry envelope — the only timestamp `branch_summary`/`compaction` carry. */
  timestamp?: string;
  /** Model the user switched to, on a `model_change` entry. */
  modelId?: string;
  /** Auxiliary model on an omp model_usage entry. */
  model?: string;
  /** Summary-generation spend, recorded at entry level with no model attached. */
  usage?: PiUsage;
  message?: {
    role?: string;
    model?: string;
    /** Concrete model when it differs from the requested one (e.g. an `auto` route). */
    responseModel?: string;
    responseId?: string;
    usage?: PiUsage;
    /** Epoch ms. */
    timestamp?: number;
  };
}

function piBlockToUsage(block: PiUsage): TokenUsage {
  const input = block.input ?? 0;
  const output = block.output ?? 0;
  const cacheRead = block.cacheRead ?? 0;
  const cacheCreation = block.cacheWrite ?? 0;
  return {
    input,
    output,
    cacheRead,
    cacheCreation,
    cacheCreation1h: block.cacheWrite1h ?? 0,
    total: block.totalTokens ?? input + output + cacheRead + cacheCreation,
  };
}

function piRecordTimestamp(entry: PiUsageEntry): number | null {
  const messageTs = entry.message?.timestamp;
  if (typeof messageTs === 'number' && Number.isFinite(messageTs)) {
    return messageTs;
  }
  const entryTs = entry.timestamp ? Date.parse(entry.timestamp) : NaN;
  return Number.isFinite(entryTs) ? entryTs : null;
}

/**
 * Dedup key for a Pi usage entry, or null when the entry carries no identity.
 *
 * `responseId` is the provider's own response identifier and is the strongest available key.
 * When it is absent (aborted turns, and every summary entry), fall back to the Pi entry id plus
 * its timestamp. Pi's `/fork` copies inherited entries VERBATIM, ids included
 * (`packages/coding-agent/src/core/session-manager.ts:1621-1626`), so the entry id is exactly
 * what stops a fork from double-counting the history it inherited.
 *
 * An entry with neither is unkeyable and returns null, per {@link UsageRecord.key}. Synthesizing
 * a key from the timestamp alone would be worse than useless: an entry lacking both id and
 * timestamp would then key on the constant `"::"`, and `takeUnseenRecords` would discard every
 * such record after the first ACROSS THE WHOLE RUN. Pi always writes an entry id
 * (`SessionEntryBase.id`), so null here means a corrupt line — counted once, never suppressing
 * an unrelated one.
 */
function piRecordKey(entry: PiUsageEntry, ts: number | null): string | null {
  const responseId = entry.message?.responseId;
  if (typeof responseId === 'string' && responseId.length > 0) {
    return responseId;
  }
  return entry.id ? `${entry.id}::${ts ?? ''}` : null;
}

/**
 * Extract one {@link UsageRecord} per billable Pi entry, across the main transcript AND every
 * linked transcript in `parsed.subagents` (nested sub-agent runs and `/fork` continuations —
 * see `pi.session.ts loadLinkedTranscripts`). Pi records NO usage on the parent's `toolResult`
 * entries for a sub-agent dispatch, so the nested files are the only place that spend exists.
 *
 * Upstream bills three kinds of entry (`packages/coding-agent/src/core/usage-totals.ts:36-70`):
 *   1. `message` / role `assistant` — the model is `responseModel ?? model`.
 *   2. `message` / role `toolResult` carrying its own `usage` — sub-agent and summary spend.
 *   3. `branch_summary` / `compaction` with a top-level `entry.usage`.
 *   4. omp `model_usage` — auxiliary spend with its own model, without switching the conversation.
 *
 * Pi attributes NO model to (2) and (3) — it buckets them under a single "Tools/summaries" key.
 * The report is per-model, so they are APPROXIMATED to the model in effect at that point in the
 * transcript: the last assistant response's model, or — before any assistant reply — the last
 * `model_change` entry, which is what Pi writes at session start and on every `/model` switch.
 * Without the `model_change` source a transcript whose first usage-bearing entry is a
 * `compaction` or `branch_summary` (routine right after `/compact` in a forked session) would
 * bill real dollars to a phantom `unknown` model row. Dropping the entries instead would
 * silently undercount sub-agent-heavy sessions outright, which is the worse error.
 *
 * Records come back in chronological order when every record is timed; otherwise in
 * concatenation order (main transcript first, then linked transcripts in discovery order).
 */
export function extractPiUsageRecords(parsed: ParsedSession): UsageRecord[] {
  const records: UsageRecord[] = [];
  const keyedRecords = new Map<string, UsageRecord>();

  const owners = [
    { owner: parsed.sessionId, messages: messagesOf(parsed) },
    ...(parsed.subagents ?? [])
      .filter((sub) => Array.isArray(sub.messages))
      .map((sub) => ({
        owner: sub.agentType === PI_FORKED_CONTINUATION ? parsed.sessionId : sub.agentId,
        messages: sub.messages,
      })),
  ];
  for (const { owner, messages } of owners) {
    // Model attribution never crosses a transcript boundary: a sub-agent log is its own
    // conversation, so its first unattributed entry must not inherit the parent's last model.
    let currentModel: string | undefined;

    for (const entry of messages as PiUsageEntry[]) {
      if (!entry || typeof entry !== 'object') {
        continue;
      }
      if (entry.type === 'model_change' && typeof entry.modelId === 'string' && entry.modelId) {
        currentModel = entry.modelId;
        continue;
      }
      const message = entry.type === 'message' ? entry.message : undefined;
      let block: PiUsage | undefined;

      if (message?.role === 'assistant') {
        currentModel = message.responseModel ?? message.model ?? currentModel;
        block = message.usage;
      } else if (message?.role === 'toolResult') {
        block = message.usage;
      } else if (entry.type === 'branch_summary' || entry.type === 'compaction') {
        block = entry.usage;
      } else if (entry.type === 'model_usage') {
        block = entry.usage;
      }
      if (!block) {
        continue;
      }

      const ts = piRecordTimestamp(entry);
      appendDedupedRecord(records, keyedRecords, {
        key: piRecordKey(entry, ts),
        ts,
        model: entry.type === 'model_usage' && typeof entry.model === 'string' && entry.model.trim()
          ? entry.model : currentModel ?? 'unknown',
        ownerAgentId: owner,
        usage: piBlockToUsage(block),
      });
    }
  }

  // Same chronological normalization as the Claude reader: main and sub-agent records
  // interleave in real time, so sort when every record is timed and otherwise keep
  // concatenation order (matching buildCostSeries' ordinal-axis fallback).
  if (records.length > 1 && records.every((r) => r.ts !== null)) {
    records.sort((a, b) => (a.ts as number) - (b.ts as number));
  }
  return records;
}

/**
 * Session total for Pi. No separate linked-transcript fold is needed (unlike {@link readCodex})
 * because {@link extractPiUsageRecords} already walks `parsed.subagents` via
 * {@link allMessageArrays}.
 */
function readPi(parsed: ParsedSession): UsageMap {
  const out: UsageMap = new Map();
  for (const r of extractPiUsageRecords(parsed)) {
    accumulate(out, r.model, r.usage);
  }
  return out;
}

/**
 * Returns per-model {@link TokenUsage}. An empty map means the agent is
 * unsupported or the session carried no usage data. (Session-local; does NOT
 * dedupe across sessions — use {@link gatherUsageDeduped} for run-level totals.)
 */
export function readUsageByModel(agentName: string, parsed: ParsedSession): UsageMap {
  switch (agentName.toLowerCase()) {
    case 'claude':
    case 'claude-acp':
      return readClaude(parsed);
    case 'claude-desktop': // native logs are Claude-shaped (~/.claude/projects + Claude-3p audit.jsonl)
      return readClaudeDesktop(parsed);
    case 'gemini':
      return readGemini(parsed);
    case 'agy':
    case 'agy-acp': // the ACP mode writes the same transcript
      return readAgy(parsed);
    case 'kimi':
      return readKimi(parsed);
    case 'pi':
    case 'omp':
      return readPi(parsed);
    case 'copilot-cli':
    case 'copilot-desktop':
      return readCopilotCli(parsed);
    default:
      if (isCodexFamilyAgent(agentName)) {
        return readCodex(parsed);
      }
      return new Map();
  }
}

/**
 * Per-model usage for the cost enricher, deduping Claude API responses across sessions
 * by `(message.id, requestId)`. `seen` is shared across all sessions in a run (pass a
 * fresh set to disable cross-session dedup). When a Claude session carries an authoritative
 * SDK `modelUsage` rollup (audit.jsonl) AND `allowRollup` is true, that is used as-is. Callers
 * MUST pass `allowRollup: false` when this session's native log is shared with other sessions
 * (resumed/continued into one file) — the rollup is a whole-file aggregate, not a per-session
 * one, so trusting it for a shared file would let every sharing session report the same
 * combined total instead of its own slice.
 */
export function gatherUsageDeduped(
  agentName: string,
  parsed: ParsedSession,
  seen: Set<string>,
  windowEnd?: number,
  allowRollup = true
): UsageMap {
  const a = agentName.toLowerCase();
  if (a === 'gemini') {
    return readGemini(parsed);
  }
  if (isAgyFamilyAgent(a)) {
    // Cross-session dedup, like Pi: launches that resume one conversation share its transcript.
    return sumUsageRecords(takeUnseenRecords(withinWindow(extractAgyUsageRecords(parsed), windowEnd), seen));
  }
  if (a === 'kimi') {
    return readKimi(parsed);
  }
  if (a === 'copilot-cli' || a === 'copilot-desktop') {
    // Session-local, like gemini/kimi: Copilot never replays one API response into
    // another session file, so there is no cross-session key to dedup on.
    return readCopilotCli(parsed);
  }
  if (isCodexFamilyAgent(a)) {
    return readCodex(parsed);
  }
  if (isPiFamilyAgent(a)) {
    // Cross-session dedup, like Claude and unlike the session-local readers above: `/fork`
    // copies the inherited history verbatim into the new transcript, so one API response
    // really does appear in several files and must be billed to the earliest one only.
    const out: UsageMap = new Map();
    for (const r of takeUnseenRecords(withinWindow(extractPiUsageRecords(parsed), windowEnd), seen)) {
      accumulate(out, r.model, r.usage);
    }
    return out;
  }
  if (a === 'claude' || a === 'claude-acp' || a === 'claude-desktop') {
    // The rollup is the running total of every `result` message in `parsed` — for a session
    // sharing its native log with others, `parsed` is the ENTIRE shared file, not just this
    // session's own slice.
    // Only trust it when this session is the sole owner of its log file (allowRollup); when
    // unsafe, fall through to the windowed per-message path below instead.
    const sdkRollup = allowRollup ? readClaudeSdkResult(parsed) : null;
    if (sdkRollup) {
      return sdkRollup; // authoritative SDK rollup
    }
    const out: UsageMap = new Map();
    for (const r of takeUnseenRecords(withinWindow(extractClaudeUsageRecords(parsed), windowEnd), seen)) {
      accumulate(out, r.model, r.usage);
    }
    // A shared-file session whose only usage signal is the (now-distrusted) rollup, with no
    // per-message records to fall back to, reports 0 usage here rather than double-counting
    // the rollup across its siblings — the safer of two wrong answers (CR-002), but previously
    // silent. Surface it so a real loss of billed usage isn't invisible.
    if (!allowRollup && out.size === 0 && hasSdkRollup(parsed)) {
      // logger.warn, not debug: this is a real loss of billed usage for this session (reported
      // as $0), not a routine/expected condition — it must be visible without debug logging on.
      logger.warn(
        '[cost] Shared-file SDK rollup present but untrusted (session shares its native log) and no per-message records to fall back to — reporting 0 usage for this session instead of double-counting'
      );
    }
    return out;
  }
  return new Map(); // opencode/etc — no usage reader yet
}

/**
 * Ordered, deduped per-message usage records (for a per-session time-series).
 * Mirrors {@link gatherUsageDeduped}'s dedup (skips keys already in `seen`, mutates `seen`)
 * but preserves chronological record order instead of summing. Returns [] when there is no per-message
 * order to series-ize: an authoritative SDK `modelUsage` rollup, or a non-supported agent.
 * MUST be called at most once per session against a shared `seen` set (it consumes keys).
 */
export function gatherDedupedUsageRecords(
  agentName: string,
  parsed: ParsedSession,
  seen: Set<string>,
  windowEnd?: number,
  allowRollup = true
): UsageRecord[] {
  const a = agentName.toLowerCase();
  if (a === 'kimi') {
    // Kimi records are session-local (no cross-session dedup key), so pass through as-is.
    return extractKimiUsageRecords(parsed);
  }
  if (isCodexFamilyAgent(a)) {
    return takeUnseenRecords(withinWindow(extractCodexUsageRecords(parsed), windowEnd), seen);
  }
  if (isPiFamilyAgent(a)) {
    return takeUnseenRecords(withinWindow(extractPiUsageRecords(parsed), windowEnd), seen);
  }
  if (isAgyFamilyAgent(a)) {
    return takeUnseenRecords(withinWindow(extractAgyUsageRecords(parsed), windowEnd), seen);
  }
  if (a !== 'claude' && a !== 'claude-acp' && a !== 'claude-desktop') {
    return []; // gemini/opencode/etc — no per-turn series
  }
  if (allowRollup && hasSdkRollup(parsed)) {
    return []; // authoritative rollup carries no per-message order
  }
  return takeUnseenRecords(withinWindow(extractClaudeUsageRecords(parsed), windowEnd), seen);
}

/** Sum ordered usage records into a per-model {@link UsageMap} (equivalent to the summed dedup path). */
export function sumUsageRecords(records: UsageRecord[]): UsageMap {
  const out: UsageMap = new Map();
  for (const r of records) {
    accumulate(out, r.model, r.usage);
  }
  return out;
}
