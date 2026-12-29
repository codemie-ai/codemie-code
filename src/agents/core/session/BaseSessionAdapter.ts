/**
 * Base Session Adapter
 *
 * Defines the contract for agent-specific session parsing.
 * Each agent (Claude, Gemini) implements this interface to parse
 * their session file format into a unified ParsedSession format.
 */

import type { SessionDiscoveryOptions, SessionDescriptor } from './discovery-types.js';
import type { Session } from './types.js';
import type { RunWindow } from '../../../providers/plugins/sso/session/processors/metrics/MetricsWriter.js';

// Re-export for convenience
export type { SessionDiscoveryOptions, SessionDescriptor };

/**
 * Agent-agnostic session representation.
 * Both metrics and conversations processors work with this unified format.
 */
export interface ParsedSession {
  // Identity
  sessionId: string;
  agentName: string;  // Display name (e.g., 'Claude Code'), not internal ID
  agentVersion?: string;

  // Session metadata
  metadata: {
    projectPath?: string;
    createdAt?: string;
    updatedAt?: string;
    repository?: string;
    branch?: string;
    gitBranch?: string;
  };

  // Raw messages (agent-specific format preserved for conversations processor)
  messages: unknown[];

  /** Times (epoch ms, ISO string or unset) of the transcript's top-level records, as parsed */
  recordTimes?: Array<number | string | undefined>;

  /** The run window the transcript was parsed for, so a processor does not resolve it again */
  runWindow?: RunWindow;

  /** The main transcript for the conversation sync — the counted lines with each duplicated `uuid` kept once: its first copy when a compaction lies between the copies, else its last copy (as `messages`). */
  conversationMessages?: unknown[];

  // Sub-agent sessions (for Task tool invocations)
  // CRITICAL: These must be discovered and parsed during parseSessionFile()
  subagents?: Array<{
    agentId: string;
    slug?: string;
    filePath: string;
    messages: unknown[];
    toolUseId?: string;   // from agent-<id>.meta.json — links to parent tool_use.id
    agentType?: string;   // from agent-<id>.meta.json — the agent type string
    parentAgentId?: string;
    spawnDepth?: number;
    requestShape?: string;
    requestNonInteractive?: boolean;
  }>;

  /** A sub-agent transcript could not be read, so `subagents` lacks it; absent = every one was read. */
  subagentsIncomplete?: boolean;

  /**
   * Provenance of this session's token usage, for agents whose transcripts cannot always
   * carry a complete rollup. Lets the cost enricher distinguish "cost is genuinely zero"
   * from "cost is unmeasurable", and the report explain which it is.
   *
   * Optional and additive — agents that always record complete usage omit it entirely.
   */
  usageMeta?: {
    /**
     * Billing units the provider itself charges in, when it reports them and they differ
     * from tokens. Currently only GitHub Copilot CLI ("premium requests"), whose bill does
     * not track token volume.
     */
    premiumRequests?: number;
    /** True when usage was reconstructed from partial data and understates actual use. */
    usagePartial?: boolean;
    /** Why this session has no usage data; absent when usage was found. */
    usageUnavailableReason?: string;
  };

  // Parsed metrics data (optional - for metrics processor)
  metrics?: {
    tools?: Record<string, number>;
    toolStatus?: Record<string, { success: number; failure: number }>;
    fileOperations?: Array<{
      type: string;
      path?: string;
      format?: string;
      language?: string;
      pattern?: string;
      linesAdded?: number;
      linesRemoved?: number;
    }>;
    // Named invocation breakdowns (skill names, agent subtypes, slash commands)
    skillInvocations?: Record<string, number>;
    agentInvocations?: Record<string, number>;
    commandInvocations?: Record<string, number>;
    // User prompts captured for this session/turn
    userPrompts?: Array<{ count: number; text: string }>;
  };
}

/**
 * Aggregated result from processing a session with multiple processors.
 * Contains results from all processors that ran.
 */
export interface AggregatedResult {
  /** True if all processors succeeded */
  success: boolean;
  /** Results from each processor by name */
  processors: Record<string, {
    success: boolean;
    message?: string;
    recordsProcessed?: number;
  }>;
  /** Total records processed across all processors */
  totalRecords: number;
  /** Names of failed processors */
  failedProcessors: string[];
  /**
   * Time (epoch ms) of the last timed transcript record the parse read, before the context's
   * `recordsBeforeMs` when set; undefined when no record carries a time.
   */
  lastRecordAt?: number;
}

/**
 * The latest of `times` (epoch ms or ISO strings) earlier than `beforeMs`; undefined when none.
 * An unset or unparsable time does not count.
 */
export function latestRecordTime(
  times: Iterable<number | string | undefined> | undefined,
  beforeMs?: number
): number | undefined {
  let latest: number | undefined;
  for (const time of times ?? []) {
    const ms = typeof time === 'number' ? time : typeof time === 'string' ? Date.parse(time) : Number.NaN;
    if (!Number.isFinite(ms) || ms <= 0) continue;
    if (beforeMs !== undefined && ms >= beforeMs) continue;
    if (latest === undefined || ms > latest) latest = ms;
  }
  return latest;
}

/** A run's slice of a shared transcript: [`startTime`, `upperBound`), no upper bound when absent. */
export interface RunBounds {
  startTime: number;
  upperBound?: number;
}

/**
 * Base interface for session adapters.
 * Each agent implements this to provide agent-specific parsing logic.
 */
export interface SessionAdapter {
  /** Agent name (e.g., 'claude', 'gemini') */
  readonly agentName: string;

  /**
   * Discover sessions in agent's storage (optional).
   *
   * Scans agent-specific session storage and returns descriptors
   * for sessions matching the filter criteria.
   *
   * Default behavior:
   * - Returns sessions from last 30 days
   * - Sorted by createdAt descending (newest first)
   * - No cwd filter (all projects)
   *
   * @param options - Discovery options with filtering
   * @returns Session descriptors sorted by createdAt (newest first)
   *
   * @example
   * // Get sessions for current project from last 7 days
   * const sessions = await adapter.discoverSessions({
   *   cwd: process.cwd(),
   *   maxAgeDays: 7,
   *   limit: 10
   * });
   */
  discoverSessions?(options?: SessionDiscoveryOptions): Promise<SessionDescriptor[]>;

  /**
   * Parse session file to unified format.
   * @param filePath - Absolute path to session file
   * @param sessionId - CodeMie session ID (already correlated)
   * @param agentSessionId - The agent's own session ID, when known. Only needed
   *   by adapters whose storage holds many sessions in one file (e.g. OpenCode's
   *   SQLite database) and which therefore must disambiguate. Adapters reading a
   *   one-session-per-file transcript ignore it.
   * @param run - The run's own slice of the transcript. Only an adapter whose one transcript
   *   is shared by every run that resumed it (Copilot) scopes its usage and session-level
   *   counters to it; the others ignore it.
   * @returns Parsed session in agent-agnostic format
   */
  parseSessionFile(
    filePath: string,
    sessionId: string,
    agentSessionId?: string,
    run?: RunBounds
  ): Promise<ParsedSession>;

  /**
   * Register a processor to run during session processing.
   * Processors are sorted by priority (lower runs first).
   * @param processor - Processor to register
   */
  registerProcessor(processor: import('./BaseProcessor.js').SessionProcessor): void;

  /**
   * Process session file with all registered processors.
   * Reads file once, passes ParsedSession to all processors.
   *
   * @param filePath - Path to agent session file
   * @param sessionId - CodeMie session ID
   * @param context - Processing context (for processors that need API access)
   * @returns Aggregated results from all processors
   */
  processSession(
    filePath: string,
    sessionId: string,
    context: import('./BaseProcessor.js').ProcessingContext
  ): Promise<AggregatedResult>;

  /**
   * Find the transcript(s) of a CodeMie session record that names none (`correlation.agentSessionFile`
   * empty), read-only. Empty when none was found; an implementation may throw when it could not conclude.
   * `stranded` marks a record whose owner is gone (reconcile), so its run has no end of its own to read.
   */
  locateTranscript?(record: Session, options?: { stranded?: boolean }): Promise<string[]>;
}
