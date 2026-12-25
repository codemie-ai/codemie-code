/**
 * Native session discovery for analytics.
 *
 * The metrics loader only sees sessions CodeMie tracked into ~/.codemie/sessions/.
 * Plain `claude` / `codex` usage (not via `codemie-claude` / `codemie-codex`) is never
 * tracked, so it is invisible to the report. This module discovers those native agent
 * logs directly (via SessionAdapter.discoverSessions) and synthesizes the same
 * {@link RawSessionData} shape the loader produces, so the whole downstream pipeline
 * (aggregator → formatter/report → cost) sees them too.
 *
 * Native logs already correlated to a tracked CodeMie session are skipped (deduped by
 * real path) so they are not double-counted.
 */

import { realpathSync, existsSync, readdirSync, readFileSync, openSync, readSync, closeSync } from 'node:fs';
import { basename, dirname, join, win32 } from 'node:path';
import { INTERNAL_PARSED_FAMILY, type RawSessionData } from './data-loader.js';
import type { AnalyticsFilter } from './types.js';
import type { FileOperation, MetricDelta } from '../../../agents/core/metrics/types.js';
import type { ParsedSession } from '../../../agents/core/session/BaseSessionAdapter.js';
import type { SessionDescriptor } from '../../../agents/core/session/discovery-types.js';
import { AgentRegistry } from '../../../agents/registry.js';
import { getCodemiePath } from '../../../utils/paths.js';
import { logger } from '../../../utils/logger.js';
import { stripClear } from '../../../agents/plugins/claude/session/strip-clear.js';
import { SESSION_ORIGIN } from '../../../agents/core/session/types.js';
import { isCodexFamilyAgent } from './cost/codex-agent.js';
import { isPiFamilyAgent, sessionAdapterKey } from './cost/pi-agent.js';
import { isAgyFamilyAgent } from './cost/agy-agent.js';
import { firstCodexUserText } from '../../../agents/plugins/codex/session/codex-user-prompt.js';
import { collectCodexChildThreadIds } from '../../../agents/plugins/codex/session/codex-collab-links.js';
import { codexTurnContextModel } from '@/agents/plugins/codex/codex-message-types.js';
import { firstPiUserText } from '../../../agents/plugins/pi/session/pi-user-prompt.js';
import { PI_FORKED_CONTINUATION, PI_SUBAGENT_RUN, piConversationEntries } from '../../../agents/plugins/pi/pi.session.js';
import { extractPiNamedInvocations, sumPiNamedInvocations } from '../../../agents/plugins/pi/session/pi-named-invocations.js';
import { extractPiFileOperations, type PiFileOperationContext } from '../../../agents/plugins/pi/session/pi-file-operations.js';
import {
  extractPiToolCalls,
  isPiAssistantMessage,
  isPiMessageEntry,
  isPiToolResultMessage,
  piEntryTimestamp,
  type PiEntry,
  type PiToolCall,
} from '../../../agents/plugins/pi/pi.types.js';
import { COPILOT_CLI_AGENT_NAME, COPILOT_DESKTOP_AGENT_NAME } from '../../../agents/plugins/copilot-cli/copilot-cli.constants.js';
import { stepTime, userPromptText, type AgyStep } from '../../../agents/plugins/agy/session/agy-transcript.js';
import { isAssistantMessage, type GeminiMessage } from '@/agents/plugins/gemini/session/utils/turn-detector.js';
import { extractMessageText } from '@/agents/plugins/gemini/session/utils/message-text.js';

/** Agents whose native logs we discover + synthesize. */
const NATIVE_AGENTS = ['claude', 'codex', 'copilot-cli', 'pi', 'gemini', 'agy'] as const;

/**
 * Agents CodeMie only reads analytics for and never installs, launches, or manages.
 *
 * The ownership gate below exists to stop analytics silently counting UNMANAGED runs of an
 * agent CodeMie CAN manage (EPMCDME-13367). A truly analytics-only agent has no managed
 * variant, so it can never carry an ownership marker — applying the gate would tag 100% of
 * its sessions `native-external` and drop them from the default report.
 */
function isAnalyticsOnlyAgent(agentName: string): boolean {
  try {
    return AgentRegistry.getAgent(agentName)?.metadata.analyticsOnly === true;
  } catch {
    return false;
  }
}

/** A discovered native session paired with its agent. */
export interface DiscoveredNative {
  agentName: string;
  descriptor: SessionDescriptor;
}

/** Injected boundary so synthesis/dedup logic is unit-testable without fs or the registry. */
export interface NativeLoaderDeps {
  /** Real paths of native logs already tracked by CodeMie (skip these to avoid double counting). */
  trackedLogPaths(): Set<string>;
  /** Discover native sessions for discovery-capable agents within the age window. */
  discover(maxAgeDays?: number): Promise<DiscoveredNative[]>;
  /** Parse a native log into a unified session. */
  parse(agentName: string, filePath: string, sessionId: string): Promise<ParsedSession | null>;
  /** The comparison key of a path for dedup and ownership lookups ({@link transcriptPathKey}). */
  realPath(p: string): string;
  /** Returns true when the transcript at filePath contains a codemie_session_start marker (first 10 lines). */
  hasOwnershipMarker(filePath: string): boolean;
}

/** Symlink-free form of `p`, or `p` unchanged when it cannot be resolved. On Windows the native
 * resolver is tried first: it also expands 8.3 short names (`OLEKSI~1`) the JS one leaves as is. */
function resolveRealPath(p: string, platform: NodeJS.Platform): string {
  const resolvers = platform === 'win32' ? [realpathSync.native, realpathSync] : [realpathSync];
  for (const resolve of resolvers) {
    try {
      return resolve(p);
    } catch {
      // try the next resolver, then fall back to the path as given
    }
  }
  return p;
}

/**
 * The key two transcript paths are compared by, in every dedup and ownership lookup here.
 *
 * Windows paths are case-insensitive, and neither realpath resolver canonicalises case reliably,
 * so an agent can record a transcript as `c:\…\C--repo\x.jsonl` (the cwd's case) while discovery
 * reads `C:\…\C--repo\x.jsonl` (the folder's case) — the same file. Compared verbatim, that one
 * file is both a tracked session and an unowned `native-external` one, so it is counted twice, or
 * dropped when it has no tracked record. On `win32` the key is therefore normalised
 * (separators, `.`/`..`) and lower-cased; elsewhere it is the realpath as is.
 */
export function transcriptPathKey(p: string, platform: NodeJS.Platform = process.platform): string {
  const resolved = resolveRealPath(p, platform);
  return platform === 'win32' ? win32.normalize(resolved).toLowerCase() : resolved;
}

function safeRealPath(p: string): string {
  return transcriptPathKey(p);
}

/** The transcript paths a record names: `agentSessionFile` and the checkpoint's `transcriptPath` (equal once the daemon re-tracks a switched transcript; a record of an earlier build keeps the old path in the first; callers collect them in a set). */
function recordTranscriptPaths(meta: {
  correlation?: { agentSessionFile?: string };
  runtimeCheckpoint?: { transcriptPath?: string };
}): string[] {
  return [meta.correlation?.agentSessionFile, meta.runtimeCheckpoint?.transcriptPath].filter(
    (path): path is string => typeof path === 'string' && path !== ''
  );
}

/** Build the set of native log paths already tracked by CodeMie (from session correlations). */
function readTrackedLogPaths(): Set<string> {
  const out = new Set<string>();
  let dir: string;
  try {
    dir = getCodemiePath('sessions');
  } catch {
    return out;
  }
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith('.json') && !f.endsWith('_metrics.json'));
  } catch {
    return out;
  }
  for (const f of files) {
    try {
      const meta = JSON.parse(readFileSync(join(dir, f), 'utf-8')) as {
        correlation?: { agentSessionFile?: string };
        runtimeCheckpoint?: { transcriptPath?: string };
      };
      for (const path of recordTranscriptPaths(meta)) {
        out.add(safeRealPath(path));
      }
    } catch {
      // skip unreadable / malformed metadata
    }
  }
  addClaudeAcpMarkedTranscripts(dir, out);
  return out;
}

/** Whether `dir` holds a session record of `id`: live, or renamed to `completed_` (also with a generation suffix). */
function hasSessionRecord(dir: string, id: string): boolean {
  if (existsSync(join(dir, `${id}.json`)) || existsSync(join(dir, `completed_${id}.json`))) return true;
  try {
    return readdirSync(dir).some((f) => f.startsWith(`completed_${id}-`) && f.endsWith('.json') && !f.endsWith('_metrics.json'));
  } catch {
    return false;
  }
}

/**
 * Adds the transcripts a claude-acp run marked as its own to the tracked set, when the run's record
 * exists. The record names only the first transcript and its metrics cover every chat of the run, so
 * the later chats must not be loaded again as `claude` sessions. Markers of other agents (pi writes
 * one per transcript too) are left alone, as is a marker whose record is gone.
 */
function addClaudeAcpMarkedTranscripts(dir: string, tracked: Set<string>): void {
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith('-codemie-marker.json'));
  } catch {
    return;
  }
  for (const f of files) {
    try {
      const marker = JSON.parse(readFileSync(join(dir, f), 'utf-8')) as {
        transcriptPath?: string;
        codemieSessionId?: string;
        codemieAgent?: string;
      };
      if (marker.codemieAgent !== 'claude-acp' || !marker.transcriptPath || !marker.codemieSessionId) continue;
      if (hasSessionRecord(dir, marker.codemieSessionId)) tracked.add(safeRealPath(marker.transcriptPath));
    } catch {
      // skip unreadable / malformed markers
    }
  }
}

/**
 * Lazy-built ownership index: union of
 *   (a) the transcript paths a correlation record names (`agentSessionFile`, `runtimeCheckpoint.transcriptPath`)
 *   (b) transcriptPath values from sidecar marker files (*-codemie-marker.json)
 * Sidecars of either naming scheme are read — `<path hash>-<codemieSessionId>-codemie-marker.json`
 * and the earlier `<transcript basename>-codemie-marker.json` — since each names its transcript inside.
 * Cached for the lifetime of the process — analytics runs are short-lived.
 */
let ownershipIndexCache: Set<string> | null = null;

function buildOwnershipIndex(): Set<string> {
  const out = new Set<string>();
  let dir: string;
  try {
    dir = getCodemiePath('sessions');
  } catch {
    return out;
  }
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith('.json'));
  } catch {
    return out;
  }
  for (const f of files) {
    try {
      if (f.endsWith('-codemie-marker.json')) {
        const marker = JSON.parse(readFileSync(join(dir, f), 'utf-8')) as {
          transcriptPath?: string;
        };
        if (marker.transcriptPath) out.add(safeRealPath(marker.transcriptPath));
      } else if (!f.endsWith('_metrics.json')) {
        const meta = JSON.parse(readFileSync(join(dir, f), 'utf-8')) as {
          correlation?: { agentSessionFile?: string };
          runtimeCheckpoint?: { transcriptPath?: string };
          origin?: string;
        };
        // A confirmed external-resume session must never re-adopt its transcript into the
        // ownership index — that would silently exclude it from `native-external` filtering
        // again, undoing the whole point of flagging it. See EPMCDME-12992.
        if (meta.origin === SESSION_ORIGIN.EXTERNAL_RESUME) continue;
        for (const path of recordTranscriptPaths(meta)) out.add(safeRealPath(path));
      }
    } catch {
      // skip unreadable / malformed files
    }
  }
  return out;
}

export const realNativeDeps: NativeLoaderDeps = {
  trackedLogPaths: readTrackedLogPaths,
  async discover(maxAgeDays) {
    const found: DiscoveredNative[] = [];
    for (const agentName of NATIVE_AGENTS) {
      const adapter = AgentRegistry.getAgent(agentName)?.getSessionAdapter?.();
      if (!adapter?.discoverSessions) {
        continue;
      }
      try {
        const descriptors = await adapter.discoverSessions({ maxAgeDays });
        for (const descriptor of descriptors) {
          found.push({ agentName: descriptor.agentName ?? agentName, descriptor });
        }
      } catch (e) {
        logger.debug(`[native] discovery failed for ${agentName}:`, e);
      }
    }
    return found;
  },
  async parse(agentName, filePath, sessionId) {
    const adapter = AgentRegistry.getAgent(
      sessionAdapterKey(agentName === COPILOT_DESKTOP_AGENT_NAME ? COPILOT_CLI_AGENT_NAME : agentName)
    )?.getSessionAdapter?.();
    if (!adapter) {
      return null;
    }
    try {
      return await adapter.parseSessionFile(filePath, sessionId);
    } catch (e) {
      logger.debug(`[native] parse failed for ${sessionId}:`, e);
      return null;
    }
  },
  realPath: safeRealPath,
  hasOwnershipMarker(filePath: string): boolean {
    // CR-003: index-first check — correlation index + sidecar markers
    if (!ownershipIndexCache) ownershipIndexCache = buildOwnershipIndex();
    if (ownershipIndexCache.has(safeRealPath(filePath))) return true;

    // Bounded transcript scan: transcripts written by earlier versions carry an in-band
    // `codemie_session_start` line instead of a sidecar, recognised only within the scanned head
    // (the first 4 KB, at most 10 lines). Nothing written today adds one.
    try {
      const fd = openSync(filePath, 'r');
      const buf = Buffer.alloc(4096);
      let bytesRead: number;
      try {
        bytesRead = readSync(fd, buf, 0, 4096, 0);
      } finally {
        closeSync(fd);
      }
      return buf
        .subarray(0, bytesRead)
        .toString('utf-8')
        .split('\n')
        .slice(0, 10)
        .some((line) => {
          try {
            return (JSON.parse(line) as { type?: string }).type === 'codemie_session_start';
          } catch {
            return false;
          }
        });
    } catch {
      return false;
    }
  },
};

interface RawMessage {
  type?: string;
  timestamp?: string | number;
  cwd?: string;
  gitBranch?: string;
  message?: { role?: string; model?: string; content?: unknown };
}

/**
 * The first genuine user prompt text in a native transcript — the session's opening message.
 * Skips messages whose content is a tool_result (role 'user' but not a real prompt) and returns
 * the first string/text-block content found, so the aggregator can derive a session title.
 */
function firstUserText(messages: RawMessage[]): string | undefined {
  for (const m of messages) {
    const role = m.message?.role ?? m.type;
    if (role !== 'user') {
      continue;
    }
    const content = m.message?.content;
    if (typeof content === 'string') {
      if (content.trim()) {
        return content;
      }
      continue;
    }
    if (Array.isArray(content)) {
      const block = content.find(
        (b): b is { type: string; text: string } =>
          !!b && typeof b === 'object' && (b as { type?: string }).type === 'text' && typeof (b as { text?: unknown }).text === 'string'
      );
      if (block && block.text.trim()) {
        return block.text;
      }
    }
  }
  return undefined;
}

function toMs(ts: string | number | undefined): number | null {
  if (ts == null) {
    return null;
  }
  if (typeof ts === 'number') {
    return ts;
  }
  const n = Date.parse(ts);
  return Number.isNaN(n) ? null : n;
}

function isAssistant(m: RawMessage): boolean {
  return m.type === 'assistant' || m.message?.role === 'assistant';
}

/** Most frequent value in a list (ties → first seen), or undefined if empty. */
function modal(values: string[]): string | undefined {
  const counts = new Map<string, number>();
  let best: string | undefined;
  let bestN = 0;
  for (const v of values) {
    const n = (counts.get(v) ?? 0) + 1;
    counts.set(v, n);
    if (n > bestN) {
      bestN = n;
      best = v;
    }
  }
  return best;
}

/**
 * Codex child rollout thread IDs referenced by parent collab_agent_spawn_end events.
 * Those files are discovered separately; skip them as top-level native sessions to avoid double counting.
 */
export { collectCodexChildThreadIds } from '../../../agents/plugins/codex/session/codex-collab-links.js';

interface CodexRolloutLine {
  timestamp?: string;
  type?: string;
  payload?: {
    type?: string;
    message?: string;
    role?: string;
    content?: unknown;
  };
}

function countCodexTurns(records: CodexRolloutLine[]): number {
  const completes = records.filter((r) => r.type === 'event_msg' && r.payload?.type === 'task_complete').length;
  return Math.max(completes, 1);
}

function codexTimestamps(records: CodexRolloutLine[]): number[] {
  return records
    .map((r) => (r.timestamp ? Date.parse(r.timestamp) : NaN))
    .filter((n): n is number => Number.isFinite(n));
}

/**
 * The facts only a per-agent transcript reader can supply. Everything else about a synthesized
 * native session is identical across agents and lives in {@link buildNativeRawSession}.
 */
interface NativeSessionFacts {
  cwd: string;
  branch?: string;
  startTime: number;
  endTime: number;
  turns: number;
  models: string[];
  openingPrompt?: string;
}

/** Timestamp envelope across the root transcript and every parsed descendant. */
function claudeFamilyBounds(parsed: ParsedSession, rootMessages: RawMessage[]): { startTime: number; endTime: number } | null {
  let startTime = Infinity;
  let endTime = -Infinity;
  const include = (messages: RawMessage[]): void => {
    for (const message of messages) {
      const time = toMs(message?.timestamp);
      if (time === null || !Number.isFinite(time)) continue;
      startTime = Math.min(startTime, time);
      endTime = Math.max(endTime, time);
    }
  };
  include(rootMessages);
  for (const subagent of parsed.subagents ?? []) {
    if (Array.isArray(subagent.messages)) include(subagent.messages as RawMessage[]);
  }
  return Number.isFinite(startTime) ? { startTime, endTime } : null;
}

/**
 * Assemble {@link RawSessionData} from per-agent facts.
 *
 * All per-session metrics (tools / file ops / models / named invocations) ride on a single
 * metrics-bearing delta — the aggregator sums across deltas, so one populated delta plus empty
 * placeholders is equivalent to per-turn deltas. The placeholders exist purely so the
 * aggregator's `totalTurns` (= `deltas.length`) matches the transcript's real turn count.
 */
function buildNativeRawSession(
  agentName: string,
  descriptor: SessionDescriptor,
  parsed: ParsedSession,
  facts: NativeSessionFacts
): RawSessionData {
  const { cwd, branch, startTime, endTime, turns, models, openingPrompt } = facts;

  const metricsDelta: MetricDelta = {
    recordId: `${descriptor.sessionId}-native`,
    sessionId: descriptor.sessionId,
    agentSessionId: descriptor.sessionId,
    timestamp: startTime,
    gitBranch: branch,
    tools: parsed.metrics?.tools ?? {},
    toolStatus: parsed.metrics?.toolStatus,
    fileOperations: parsed.metrics?.fileOperations as MetricDelta['fileOperations'],
    models,
    // Named invocations are extracted at parse time (e.g. claude.session.ts extractMetrics);
    // carry them through so native (untracked) sessions populate the skill/agent/command charts.
    ...(parsed.metrics?.skillInvocations && { skillInvocations: parsed.metrics.skillInvocations }),
    ...(parsed.metrics?.agentInvocations && { agentInvocations: parsed.metrics.agentInvocations }),
    ...(parsed.metrics?.commandInvocations && { commandInvocations: parsed.metrics.commandInvocations }),
    // Opening prompt → drives the session title in the report (aggregator strips command/system XML).
    ...(openingPrompt && { userPrompts: [{ count: 1, text: openingPrompt }] }),
    syncStatus: 'synced',
    syncAttempts: 0,
  };

  const deltas: MetricDelta[] = [metricsDelta];
  for (let i = 1; i < turns; i++) {
    deltas.push({
      recordId: `${descriptor.sessionId}-native-${i}`,
      sessionId: descriptor.sessionId,
      agentSessionId: descriptor.sessionId,
      timestamp: startTime,
      gitBranch: branch,
      tools: {},
      syncStatus: 'synced',
      syncAttempts: 0,
    });
  }

  return {
    sessionId: descriptor.sessionId,
    agentSessionFile: descriptor.filePath, // lets the cost enricher price native (untracked) sessions
    startEvent: {
      recordId: descriptor.sessionId,
      type: 'session_start',
      timestamp: startTime,
      codeMieSessionId: descriptor.sessionId,
      agentName,
      syncStatus: 'synced',
      data: { provider: 'native', workingDirectory: cwd, startTime },
    },
    endEvent: {
      recordId: `${descriptor.sessionId}-end`,
      type: 'session_end',
      timestamp: endTime,
      codeMieSessionId: descriptor.sessionId,
      agentName,
      syncStatus: 'synced',
      data: { endTime, duration: Math.max(0, endTime - startTime), totalTurns: turns },
    },
    deltas,
    [INTERNAL_PARSED_FAMILY]: { parsed, capturedAt: Date.now() },
  };
}

/**
 * Synthesize {@link RawSessionData} from a parsed Codex rollout (non-Claude JSONL shape). Its models
 * are the distinct `turn_context` models in first-use order, else the adapter's resolved model.
 */
export function synthesizeCodexRawSession(
  agentName: string,
  descriptor: SessionDescriptor,
  parsed: ParsedSession
): RawSessionData {
  const records = (parsed.messages ?? []) as CodexRolloutLine[];
  const timestamps = codexTimestamps(records);
  const meta = parsed.metadata as { projectPath?: string; branch?: string; model?: string } | undefined;
  // Every model the session's own rollout switched to, in first-use order (child rollouts stay out).
  const turnModels = [...new Set(records.map(codexTurnContextModel).filter((m): m is string => m !== undefined))];

  return buildNativeRawSession(agentName, descriptor, parsed, {
    cwd: meta?.projectPath ?? descriptor.projectPath ?? 'Unknown',
    branch: meta?.branch,
    startTime: timestamps.length ? Math.min(...timestamps) : descriptor.createdAt,
    endTime: timestamps.length ? Math.max(...timestamps) : descriptor.updatedAt ?? descriptor.createdAt,
    turns: countCodexTurns(records),
    models: turnModels.length ? turnModels : meta?.model ? [meta.model] : [],
    openingPrompt: firstCodexUserText(records),
  });
}

/** A Pi v3 session-log line, narrowed to the fields native synthesis reads. */
interface PiSessionLine {
  type?: string;
  /** Entry identity, stable across the verbatim copies a `/fork` inherits. */
  id?: string;
  /** ISO timestamp on the entry envelope. */
  timestamp?: string;
  message?: {
    role?: string;
    model?: string;
    responseModel?: string;
    /** Epoch ms. */
    timestamp?: number;
  };
}

/**
 * Turns in a Pi transcript = user prompts.
 *
 * Pi gives tool results their own `toolResult` role, so a `user` message is always a real prompt
 * and never a tool round-trip — which makes prompt count the honest analogue of Codex's
 * `task_complete` count. Counting assistant messages instead (what the Claude path does, because
 * Claude has no such separation) would report ~170 "turns" for a dozen-prompt session.
 */
function countPiTurns(lines: PiSessionLine[]): number {
  const prompts = lines.filter((l) => l.type === 'message' && l.message?.role === 'user').length;
  return Math.max(prompts, 1);
}

/**
 * Per-tool call counts and outcomes. A call is counted when its `toolResult` arrives, so a call
 * still running (or cut off) when the transcript ends is not reported — the same rule the
 * managed path's metrics processor applies.
 */
function piToolStats(lines: readonly unknown[]): Pick<NonNullable<ParsedSession['metrics']>, 'tools' | 'toolStatus'> {
  const callNames = new Map<string, string>();
  const tools: Record<string, number> = {};
  const toolStatus: Record<string, { success: number; failure: number }> = {};
  for (const raw of lines) {
    const entry = raw as PiEntry;
    if (!isPiMessageEntry(entry)) continue;
    const message = entry.message;
    if (isPiAssistantMessage(message)) {
      for (const call of extractPiToolCalls(message)) callNames.set(call.id, call.name);
    } else if (isPiToolResultMessage(message)) {
      const name = callNames.get(message.toolCallId);
      if (!name) continue;
      callNames.delete(message.toolCallId);
      tools[name] = (tools[name] ?? 0) + 1;
      const status = (toolStatus[name] ??= { success: 0, failure: 0 });
      if (message.isError === true) status.failure++;
      else status.success++;
    }
  }
  return { tools, toolStatus };
}

/**
 * File operations of successful tool calls. Mirrors {@link piToolStats}: a call counts when its
 * matching, non-error `toolResult` arrives, so the result `details` (resolved paths, diffs) are
 * available to the extractor.
 */
function piFileOperations(entries: readonly unknown[], context: PiFileOperationContext): FileOperation[] {
  const calls = new Map<string, PiToolCall>();
  const operations: FileOperation[] = [];
  for (const raw of entries) {
    const entry = raw as PiEntry;
    if (!isPiMessageEntry(entry)) continue;
    const message = entry.message;
    if (isPiAssistantMessage(message)) {
      for (const call of extractPiToolCalls(message)) calls.set(call.id, call);
    } else if (isPiToolResultMessage(message)) {
      const call = calls.get(message.toolCallId);
      if (!call) continue;
      calls.delete(message.toolCallId);
      if (message.isError === true) continue;
      operations.push(...extractPiFileOperations(call.name, call.arguments, message.details, context));
    }
  }
  return operations;
}

/**
 * Synthesize {@link RawSessionData} from a parsed Pi session (v3 JSONL — neither Claude- nor
 * Codex-shaped: entries are `{type, id, parentId, timestamp, message}` envelopes).
 *
 * Only UNMANAGED `pi` runs reach here. A CodeMie-launched run writes an ownership sidecar for
 * every transcript it produced (pi.plugin.ts `correlateRunToSession`), so `hasOwnershipMarker`
 * classifies those as managed before this synthesis is ever consulted for the provider tag.
 *
 * NO GIT BRANCH. Pi's v3 header records `id`, `timestamp`, `cwd` and `parentSession` — no VCS
 * state — and no entry carries one either, so unlike Codex (`session_meta.git.branch`) and Claude
 * (per-message `gitBranch`) there is nothing truthful to report. Native Pi sessions therefore
 * bucket under "Unknown" and `codemie analytics --branch <x>` filters all of them out. Reading
 * the cwd's CURRENT branch would be a fabrication: it would stamp today's branch on a session
 * recorded weeks ago. (`metadata.gitBranch` IS populated on the managed path, where
 * `processSession` overlays the branch captured while the run was live.)
 */
export function synthesizePiRawSession(
  agentName: string,
  descriptor: SessionDescriptor,
  parsed: ParsedSession
): RawSessionData {
  const lines = piConversationEntries(parsed) as PiSessionLine[];
  const timestamps = lines.map(piEntryTimestamp).filter((n): n is number => n !== null);
  const meta = parsed.metadata as { projectPath?: string } | undefined;

  const models = lines
    .filter((l) => l.type === 'message' && l.message?.role === 'assistant')
    .map((l) => l.message?.responseModel ?? l.message?.model)
    .filter((m): m is string => !!m);

  // The Pi adapter attaches no metrics today, so derive them from the fork-deduplicated lines —
  // otherwise every native Pi session reports zero tools, skills and agents. Anything the
  // adapter does supply wins. Child transcripts (omp sub-agent runs) contribute file operations
  // and skill/agent names; turns, tools, timestamps and models stay parent-only.
  const children = (parsed.subagents ?? [])
    .filter((s) => s.agentType === PI_SUBAGENT_RUN && Array.isArray(s.messages))
    .map((s) => s.messages as unknown[]);
  const fileOpContext: PiFileOperationContext = {
    cwd: meta?.projectPath ?? descriptor.projectPath,
    sessionDir: dirname(descriptor.filePath),
  };
  const fileOperations = [lines, ...children].flatMap((entries) => piFileOperations(entries, fileOpContext));
  const { skillInvocations, agentInvocations } = sumPiNamedInvocations(
    [lines, ...children].map(extractPiNamedInvocations)
  );
  const withMetrics: ParsedSession = {
    ...parsed,
    metrics: {
      ...piToolStats(lines),
      ...(fileOperations.length > 0 && { fileOperations }),
      ...(Object.keys(skillInvocations).length > 0 && { skillInvocations }),
      ...(Object.keys(agentInvocations).length > 0 && { agentInvocations }),
      ...parsed.metrics,
    },
  };

  return buildNativeRawSession(agentName, descriptor, withMetrics, {
    // The adapter reads cwd from the transcript's own session header, which is authoritative:
    // `--session <path>` can run Pi under a directory other than the one it was launched from.
    cwd: meta?.projectPath ?? descriptor.projectPath ?? 'Unknown',
    startTime: timestamps.length ? Math.min(...timestamps) : descriptor.createdAt,
    endTime: timestamps.length ? Math.max(...timestamps) : descriptor.updatedAt ?? descriptor.createdAt,
    turns: countPiTurns(lines),
    models,
    openingPrompt: firstPiUserText(lines),
  });
}

/**
 * Synthesize {@link RawSessionData} from a parsed agy transcript: steps, not Claude-shaped messages.
 * A turn per USER_INPUT, the models the replies name, and the first prompt as the title. The
 * transcript names no project or branch.
 */
export function synthesizeAgyRawSession(
  agentName: string,
  descriptor: SessionDescriptor,
  parsed: ParsedSession
): RawSessionData {
  const steps = (parsed.messages ?? []) as AgyStep[];
  const times = steps.map(stepTime).filter((time): time is number => time !== undefined);
  const prompts = steps.filter((step) => step.type === 'USER_INPUT');
  const replyModels = steps.flatMap((step) => (step.type === 'PLANNER_RESPONSE' && step.model ? [step.model] : []));

  return buildNativeRawSession(agentName, descriptor, parsed, {
    cwd: descriptor.projectPath ?? 'Unknown',
    startTime: times[0] ?? descriptor.createdAt,
    endTime: times.at(-1) ?? descriptor.updatedAt ?? descriptor.createdAt,
    turns: Math.max(prompts.length, 1),
    models: [...new Set(replyModels)],
    openingPrompt: prompts[0] ? (userPromptText(prompts[0]) ?? undefined) : undefined,
  });
}

/**
 * The first user prompt with text of its own, as the session title. A prompt that is empty or only
 * a `<session_context>` block carries none, so the next one is used.
 */
function firstGeminiPrompt(messages: GeminiMessage[]): string | undefined {
  for (const message of messages) {
    if (message.type !== 'user') continue;
    const text = extractMessageText(message.content);
    if (text) return text;
  }
  return undefined;
}

/**
 * Synthesize {@link RawSessionData} from a parsed Gemini chat (a ConversationRecord: `user` and
 * `gemini` messages, each reply carrying its own top-level `model`).
 *
 * A turn per reply, not per prompt: one prompt draws a reply for every tool round trip, and the
 * tokens and cost are attributed per reply, so the turn and model counts match them. The times
 * are the earliest and latest message, because a `.json` chat keeps the order it was written in.
 *
 * The cwd is the descriptor's, never `parsed.metadata.projectPath`: the Gemini adapter fills that
 * with the chat FILE's path. Gemini records no project path and no branch.
 */
export function synthesizeGeminiRawSession(
  agentName: string,
  descriptor: SessionDescriptor,
  parsed: ParsedSession
): RawSessionData {
  const messages = (parsed.messages ?? []) as GeminiMessage[];
  const responses = messages.filter(isAssistantMessage);
  const bounds = claudeFamilyBounds(parsed, messages);

  return buildNativeRawSession(agentName, descriptor, parsed, {
    cwd: descriptor.projectPath ?? 'Unknown',
    startTime: bounds?.startTime ?? descriptor.createdAt,
    endTime: bounds?.endTime ?? descriptor.updatedAt ?? descriptor.createdAt,
    turns: Math.max(responses.length, 1),
    models: responses.flatMap((m) => (m.model ? [m.model] : [])),
    openingPrompt: firstGeminiPrompt(messages),
  });
}

/**
 * Synthesize a {@link RawSessionData} from a parsed native session, dispatching to the reader
 * that understands the agent's log shape. An agent in {@link NATIVE_AGENTS} with no branch of its
 * own gets the Claude-shaped path below: turns map to assistant messages, since Claude
 * interleaves tool results into `user` messages and so has no prompt count to key on.
 * `copilot-cli` relies on that by contract (its records are Claude-shaped); Gemini used to land
 * here by mistake, which reported every native Gemini chat as one turn with no models.
 *
 * A post-/clear file starts with the /clear sentinel as its first user message; stripClear strips
 * it so it is never mistaken for the session's opening prompt.
 */
export function synthesizeRawSession(
  agentName: string,
  descriptor: SessionDescriptor,
  parsed: ParsedSession
): RawSessionData {
  if (isCodexFamilyAgent(agentName)) {
    return synthesizeCodexRawSession(agentName, descriptor, parsed);
  }
  if (isPiFamilyAgent(agentName)) {
    return synthesizePiRawSession(agentName, descriptor, parsed);
  }
  if (isAgyFamilyAgent(agentName)) {
    return synthesizeAgyRawSession(agentName, descriptor, parsed);
  }
  if (agentName === 'gemini') {
    return synthesizeGeminiRawSession(agentName, descriptor, parsed);
  }
  const messages = stripClear((parsed.messages ?? []) as RawMessage[]) as RawMessage[];
  const assistantMsgs = messages.filter(isAssistant);
  const familyBounds = claudeFamilyBounds(parsed, messages);

  return buildNativeRawSession(agentName, descriptor, parsed, {
    cwd: messages.find((m) => m.cwd)?.cwd ?? descriptor.projectPath ?? 'Unknown',
    branch: modal(messages.map((m) => m.gitBranch).filter((b): b is string => !!b)),
    startTime: familyBounds?.startTime ?? descriptor.createdAt,
    endTime: familyBounds?.endTime ?? descriptor.updatedAt ?? descriptor.createdAt,
    turns: Math.max(assistantMsgs.length, 1),
    models: assistantMsgs.map((m) => m.message?.model).filter((m): m is string => !!m),
    openingPrompt: firstUserText(messages),
  });
}

/**
 * Number of days from a filter's fromDate to now (for the discovery window).
 *
 * When fromDate is absent (no lower bound requested — whether or not sessionId is set), this
 * stays at 3650 ("effectively all time") rather than deferring to each adapter's own ~30-day
 * default (CR-003): a sessionId-scoped request still needs discover() to find the target file
 * regardless of its age — the memory-safety fix is the parse-time `scoped` short-circuit in
 * loadNativeSessions, not a narrower discovery window — and an unscoped/broad report must keep
 * its pre-existing "all native history" default rather than silently losing anything older
 * than ~30 days.
 */
function windowDays(filter?: AnalyticsFilter): number {
  if (filter?.fromDate) {
    const days = Math.ceil((Date.now() - filter.fromDate.getTime()) / 86_400_000);
    return Math.max(days + 1, 1);
  }
  return 3650; // no lower bound requested → effectively "all"
}

/** A discovered Pi transcript, parsed once, with the fork source its own header names. */
interface PiTranscript {
  descriptor: SessionDescriptor;
  /** Symlink-resolved path — the identity every dedup in this module keys on. */
  realPath: string;
  parsed: ParsedSession | null;
  /** Real path of the transcript this one forked from; set only when that source is also discovered. */
  parentRealPath?: string;
}

/** Parse every discovered Pi transcript once and resolve the fork source each header names. */
async function readPiTranscripts(discovered: DiscoveredNative[], deps: NativeLoaderDeps): Promise<PiTranscript[]> {
  const piDiscoveredPaths = new Set(
    discovered.filter((d) => isPiFamilyAgent(d.agentName)).map((d) => deps.realPath(d.descriptor.filePath))
  );

  const transcripts: PiTranscript[] = [];
  for (const { agentName, descriptor } of discovered) {
    if (!isPiFamilyAgent(agentName)) {
      continue;
    }
    const parsed = await deps.parse(agentName, descriptor.filePath, descriptor.sessionId);
    const parentSession = (parsed?.metadata as { parentSession?: string } | undefined)?.parentSession;
    const parentRealPath = parentSession ? deps.realPath(parentSession) : undefined;
    transcripts.push({
      descriptor,
      realPath: deps.realPath(descriptor.filePath),
      parsed,
      ...(parentRealPath && piDiscoveredPaths.has(parentRealPath) && { parentRealPath }),
    });
  }
  return transcripts;
}

/**
 * The continuations to leave out of the listing, because the adapter already folded each one
 * into the transcript it grew out of.
 *
 * A `/fork` continuation is not a new conversation, it is the same one carried into a new file:
 * it replays the prior conversation VERBATIM and names its source in the header's
 * `parentSession`. Emitting it separately reports one conversation as a dozen sessions — on a
 * real corpus, 12 files for 2 conversations, with every derived per-session metric wrong by the
 * same factor.
 *
 * Folding and suppression happen HERE, together, in one pass, because they must agree exactly:
 * a file suppressed but not folded loses its spend outright, and one folded but not suppressed
 * has it billed twice. An earlier design folded in the session adapter and suppressed here, and
 * the two disagreed in both directions — including for a cross-directory fork
 * (`SessionManager.forkFrom(sourcePath, targetCwd)`, reached by `pi --fork <global-id>`), which
 * was suppressed while nothing folded it. Doing both from one decision makes that class of
 * mismatch unrepresentable.
 *
 * This is also why the adapter must NOT fold: `codemie pi --fork` is a second MANAGED run with a
 * CodeMie session of its own, and folding there moved its whole spend onto the run it forked
 * from. Only the analytics layer knows which sessions are actually being reported.
 *
 * The source must still be in the listing. A fork whose source fell outside the discovery
 * window has nobody to be counted inside, and dropping it would delete its spend from the report.
 */
function foldPiForkFamilies(transcripts: PiTranscript[]): Set<string> {
  const byRealPath = new Map(transcripts.map((t) => [t.realPath, t]));
  const suppressed = new Set<string>();

  /** The oldest ancestor still in the listing, so a fork of a fork folds into one session. */
  const rootOf = (start: PiTranscript): PiTranscript => {
    let current = start;
    const seen = new Set<string>([current.realPath]);
    for (;;) {
      const parent = current.parentRealPath ? byRealPath.get(current.parentRealPath) : undefined;
      if (!parent?.parsed || seen.has(parent.realPath)) {
        return current; // no parent in the listing, or a cyclic parentSession chain
      }
      seen.add(parent.realPath);
      current = parent;
    }
  };

  for (const transcript of transcripts) {
    if (!transcript.parsed || !transcript.parentRealPath) {
      continue;
    }
    const root = rootOf(transcript);
    if (root === transcript || !root.parsed) {
      continue; // its source is not in the listing — report it on its own or its spend is lost
    }
    root.parsed.subagents = [
      ...(root.parsed.subagents ?? []),
      {
        agentId: basename(transcript.realPath, '.jsonl'),
        filePath: transcript.realPath,
        agentType: PI_FORKED_CONTINUATION,
        messages: transcript.parsed.messages ?? [],
      },
    ];
    suppressed.add(transcript.realPath);
  }
  return suppressed;
}

/**
 * Discover native (untracked) sessions and return them as RawSessionData, ready to merge
 * with the tracked sessions from {@link MetricsDataLoader}. Sessions whose native log is
 * already tracked by CodeMie are skipped (deduped by real path).
 *
 * `opts.includeExternal: false` says the caller drops `native-external` sessions, so a
 * Claude-family log without an ownership marker is skipped before it is parsed. Undefined keeps
 * every session, as before.
 *
 * `opts.keep` is the caller's own filter: a session it rejects is dropped as soon as it is
 * synthesized and tagged, so its parsed log is not held until the caller filters the list.
 */
export async function loadNativeSessions(
  filter?: AnalyticsFilter,
  deps: NativeLoaderDeps = realNativeDeps,
  opts: { includeExternal?: boolean; keep?: (session: RawSessionData) => boolean } = {}
): Promise<RawSessionData[]> {
  const tracked = deps.trackedLogPaths();
  const discovered = await deps.discover(windowDays(filter));
  // A session-scoped request needs exactly one file's content, never the rest of the window —
  // narrow here, before any parse (including the per-family passes below), so report generation
  // for one session never pays the memory cost of the full discovery window.
  const scoped = filter?.sessionId
    ? discovered.filter(({ descriptor }) => descriptor.sessionId === filter.sessionId)
    : discovered;

  // Parse each Codex session ONCE (cached for reuse below) and collect the child thread IDs each
  // parent references via spawn/wait collaboration events, so those sub-agent rollouts are not
  // double-counted as standalone sessions (they are counted inside their parent — see
  // readCodexSubagentUsage in the cost enricher).
  const codexParsed = new Map<string, ParsedSession | null>();
  const codexChildThreads = new Set<string>();
  for (const { agentName, descriptor } of scoped) {
    if (!isCodexFamilyAgent(agentName)) {
      continue;
    }
    const parsed = await deps.parse('codex', descriptor.filePath, descriptor.sessionId);
    codexParsed.set(descriptor.filePath, parsed);
    if (parsed?.messages) {
      for (const id of collectCodexChildThreadIds(parsed.messages)) {
        codexChildThreads.add(id);
      }
    }
  }

  // Same shape for Pi, one level up: parse each transcript ONCE, then drop the `/fork`
  // continuations the adapter already folded into the transcript they grew out of.
  // Fold over the FULL discovery window — never just `scoped` — so a fork's data still reaches
  // its root when the request targets the root's sessionId. But only pay that cost when the
  // request actually concerns a Pi session (or lists broadly, filter unset): parsing every
  // discovered Pi transcript to serve a Claude/Codex-scoped report would reintroduce the same
  // unbounded-parse OOM risk this ticket exists to fix, just shifted onto Pi volume.
  const needsPiFamily =
    !filter?.sessionId || scoped.some(({ agentName }) => isPiFamilyAgent(agentName));
  const piTranscripts = needsPiFamily ? await readPiTranscripts(discovered, deps) : [];
  const piByRealPath = new Map(piTranscripts.map((t) => [t.realPath, t]));
  const piForkedChildren = foldPiForkFamilies(piTranscripts);

  const out: RawSessionData[] = [];
  for (const { agentName, descriptor } of scoped) {
    if (isCodexFamilyAgent(agentName) && codexChildThreads.has(descriptor.sessionId)) {
      continue; // linked sub-agent rollout — already counted inside its parent
    }
    if (
      !filter?.sessionId &&
      isPiFamilyAgent(agentName) &&
      piForkedChildren.has(deps.realPath(descriptor.filePath))
    ) {
      continue; // forked continuation — already counted inside the transcript it grew out of
      // (only when listing broadly; a request scoped to this exact sessionId wants ITS data,
      // not to be silently absorbed into the root it would otherwise fold into)
    }
    if (tracked.has(deps.realPath(descriptor.filePath))) {
      continue; // already tracked by CodeMie — avoid double counting
    }
    let parsed: ParsedSession | null;
    if (isCodexFamilyAgent(agentName)) {
      parsed = codexParsed.get(descriptor.filePath) ?? null;
    } else if (isPiFamilyAgent(agentName)) {
      parsed = piByRealPath.get(deps.realPath(descriptor.filePath))?.parsed ?? null;
    } else if (
      opts.includeExternal === false &&
      !isAnalyticsOnlyAgent(agentName) &&
      !deps.hasOwnershipMarker(descriptor.filePath)
    ) {
      // Would be tagged 'native-external' below and dropped by the caller: never parse it.
      continue;
    } else {
      parsed = await deps.parse(agentName, descriptor.filePath, descriptor.sessionId);
    }
    if (!parsed) {
      continue;
    }
    const raw = synthesizeRawSession(agentName, descriptor, parsed);
    if (raw.startEvent && !deps.hasOwnershipMarker(descriptor.filePath)) {
      // Truly analytics-only agents can never carry an ownership marker, so tagging them
      // 'native-external' would drop 100% of their sessions from the default report. They
      // still are not CodeMie-managed, so they get their own tag rather than the plain
      // 'native' that means "CodeMie launched this". Managed agents, including Copilot CLI,
      // remain 'native-external' when their transcript lacks CodeMie ownership.
      raw.startEvent.data.provider = isAnalyticsOnlyAgent(agentName)
        ? 'native-unmanaged'
        : 'native-external';
    }
    if (opts.keep && !opts.keep(raw)) continue;
    out.push(raw);
  }
  return out;
}
