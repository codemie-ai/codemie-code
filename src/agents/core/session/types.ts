/**
 * Session Infrastructure Types
 *
 * Core type definitions for session management system.
 * These types are shared across metrics, conversations, and other processors.
 */

/**
 * Base normalized message format shared across all conversation processors.
 */
export interface BaseNormalizedMessage {
  role: 'user' | 'assistant';
  content: string;
  timestamp?: string;
}

/**
 * Correlation status
 */
export type CorrelationStatus = 'pending' | 'matched' | 'failed';

/**
 * Correlation result
 */
export interface CorrelationResult {
  status: CorrelationStatus;
  agentSessionFile?: string; // Path to matched file
  agentSessionId?: string; // Extracted session ID
  detectedAt?: number; // Unix timestamp (ms)
  retryCount: number;
}

/**
 * Session status
 */
export type SessionStatus = 'active' | 'completed' | 'recovered' | 'failed';

/**
 * Session origin — whether this session is safe to ingest.
 * CODEMIE: created through CodeMie tooling (default when unset, for back-compat with
 * existing session files). EXTERNAL_RESUME: a confirmed resume of a Claude transcript
 * that was never created through CodeMie — must never be synced (metrics or conversations).
 */
export const SESSION_ORIGIN = {
  CODEMIE: 'codemie',
  EXTERNAL_RESUME: 'external-resume',
} as const;

export type SessionOrigin = (typeof SESSION_ORIGIN)[keyof typeof SESSION_ORIGIN];

/**
 * Env var carrying the resume-ownership decision from AgentCLI into the spawned agent
 * subprocess (and, transitively, into `codemie hook` invocations it shells out to).
 * Holds a SESSION_ORIGIN value; kept separate from the object above because it names
 * the channel, not an origin.
 */
export const SESSION_ORIGIN_ENV_KEY = 'CODEMIE_SESSION_ORIGIN';

/**
 * Env var carrying the agent session id this launch names (e.g. `--resume <id>`) from AgentCLI to
 * the plugin's `onSessionStart`; empty when the launch names none, so a launch inside an agent never
 * inherits its parent's value.
 */
export const RESUME_SESSION_ENV_KEY = 'CODEMIE_RESUME_SESSION_ID';

/**
 * Env var marking (`1`) a launch that continues the agent's earlier session (e.g. `--continue`) from
 * AgentCLI to the plugin's `onSessionStart`; empty otherwise, so a launch inside an agent never
 * inherits its parent's value.
 */
export const CONTINUE_SESSION_ENV_KEY = 'CODEMIE_CONTINUE_SESSION';

/**
 * Sync status (used by all processors)
 */
export type SyncStatus = 'pending' | 'syncing' | 'synced' | 'failed' | 'rejected';

/** Why a record left the delivery queue with data unsent. */
export type DropReason = 'rejected by the server' | 'retry budget exhausted' | 'retention expired' | 'local errors';

/**
 * Conversations sync state (ConversationsProcessor)
 */
export interface ConversationsSyncState {
  // Conversation identity
  conversationId?: string;

  // Incremental tracking
  lastSyncedMessageUuid?: string;
  lastSyncedHistoryIndex?: number;
  /** The highest synced `history_index` of each conversation id: a record can feed several conversations. */
  historyIndexByConversation?: Record<string, number>;

  // Remote sync state
  lastSyncAt?: number;

  // Statistics
  totalMessagesSynced?: number;
  totalSyncAttempts?: number;

  // Error tracking
  lastSyncError?: string;
}

/**
 * Metrics sync state (MetricsProcessor)
 * Re-exported from metrics/types.ts for convenience
 */
export interface MetricsSyncState {
  // Processing state (incremental tracking)
  lastProcessedLine?: number;
  lastProcessedTimestamp: number;
  processedRecordIds: string[];
  attachedUserPromptTexts?: string[];
  /** Start-of-record cutoff the claude baseline applied; lines stamped before it give a run no prompt. */
  baselineCutoffMs?: number;

  // Remote sync state
  lastSyncedRecordId?: string;
  lastSyncAt?: number;

  // Statistics
  totalDeltas: number;
  totalSynced: number;
  totalFailed: number;

  // Error tracking
  lastSyncError?: string;
}

/**
 * Hierarchical sync state (per-processor sections)
 */
export interface SyncState {
  metrics?: MetricsSyncState;
  conversations?: ConversationsSyncState;
}

export interface RuntimeCheckpoint {
  externalSessionId: string;
  transcriptPath: string;
  lastDiscoveredAt: number;
  lastSeenActivityAt?: number;
  /** See RuntimeCheckpoint.baselineCutoffMs in telemetry/runtime/checkpoints.ts. */
  baselineCutoffMs?: number;
}

/**
 * Session metadata (stored in ~/.codemie/sessions/{sessionId}.json)
 * Contains session info and sync state for all processors.
 *
 * This is the central session object used by:
 * - Hook handlers (SessionStart, Stop): Create and manage session lifecycle
 * - MetricsProcessor: Syncs metrics deltas
 * - ConversationsProcessor: Syncs conversation messages
 */
export interface Session {
  sessionId: string; // CodeMie session ID (UUID)
  agentName: string; // 'claude', 'gemini'
  provider: string; // 'ai-run-sso', etc.
  project?: string; // SSO project name (optional, only for ai-run-sso provider)
  startTime: number; // Unix timestamp (ms)
  endTime?: number; // Unix timestamp (ms)
  /** Unix ms: the start of the stretch a reopen began */
  stretchStartTime?: number;
  workingDirectory: string; // CWD where agent was launched
  /** The agent's data home for this run, absolute: for a process that does not share the run's environment. */
  agentHome?: string;
  gitBranch?: string; // Git branch at session start (optional, detected from workingDirectory)
  repository?: string; // Resolved repository identifier: owner/repo from git remote, or parent/current fallback
  model?: string; // Model the session was launched with; the last-resort model for metrics when neither a branch's deltas nor the session's history name one

  correlation: CorrelationResult;
  status: SessionStatus;
  reason?: string; // Session end reason (optional, e.g., 'clear', 'logout', 'prompt_input_exit', 'other'); on an active copilot-cli record, the exit reason its run stored on exit
  origin?: SessionOrigin; // undefined = 'codemie' (back-compat)

  // Active duration tracking (excludes idle time)
  activityStartedAt?: number; // Unix ms when current activity began (undefined = idle)
  activeDurationMs: number; // Accumulated active time in milliseconds

  // Hierarchical sync state
  sync?: SyncState;

  // Runtime state for local telemetry clients that are discovered via polling
  runtimeCheckpoint?: RuntimeCheckpoint;

  // Owner and delivery state
  /** Pid of the process that lives as long as the session (the CLI wrapper); absent on legacy records */
  ownerPid?: number;
  /** Start time (Unix ms) of the `ownerPid` process; a live pid with another start time is another process */
  ownerStartedAt?: number;
  /** CodeMie URL of the launch (`CODEMIE_URL`); only a launch against the same host delivers this record */
  codemieUrl?: string;
  /** Unix ms when the server accepted this session's end metric; set → the end metric is never sent again */
  endMetricSentAt?: number;
  /** Why no end metric applies to this session (e.g. no analytics auth configured) */
  endMetricSkipped?: string;
  /**
   * The analytics project frozen at SessionStart for the legacy /v1/metrics path (anthropic-subscription only): the
   * project the session's OTLP record is stamped with (`resolveLaunchAnalyticsProject`). The legacy consent, gate and
   * metrics use it instead of `project`; absent (an older record) → `project`. See `legacyMetricsProject`.
   */
  analyticsProject?: string;
  /**
   * `'proxy'` when `analyticsProject` is the proxy profile's analytics project (a `proxy`-origin pin): its consent is
   * the project's answer, else the all-folders entry, never a folder entry (`ConsentScope.proxyProject`). Absent → the
   * consents for the project as before.
   */
  analyticsProjectOrigin?: 'proxy';
  /** Work consent frozen at SessionStart for the legacy /v1/metrics gate (anthropic-subscription only). Hashes, no PII. */
  legacyMetricsConsent?: { ref: string; apiIdentity: string; ownerHash: string };
  /**
   * SessionStart could not read the work consent store (not "no entry"): the signed-in identity of that moment. The legacy
   * gate looks the consent up again under it at send time; an entry connected after `startTime` does not count.
   */
  legacyMetricsConsentUnresolved?: { apiIdentity: string; ownerHash: string };
  /** A final legacy-gate skip met by any legacy sender: no /v1/metrics is sent for this session and its deltas count as delivered */
  legacyMetricsWithheld?: string;
  /** The start metric was withheld by a transient legacy-gate verdict (its reason, e.g. `startup`): sent before the end metric */
  startMetricDeferred?: string;
  /** Retired: nothing reads or writes it; a record written by an older CLI may still carry it */
  deliveryAttempts?: number;
  /** Finalize failures of a stranded or legacy record that made no request (a file or transcript error), counted over the record's life */
  localFinalizeFailures?: number;
  /** Unix ms when this record left the delivery queue with data it was to send still unsent */
  droppedAt?: number;
  /** Why the record is dropped; set together with `droppedAt`. The first one wins, but the drop of the rest of a record replaces an earlier `rejected by the server` mark (a rejected line while the record stayed queued) */
  droppedReason?: DropReason;
  /** The session id a `/clear` generation was kept under before it was re-keyed to stay in the delivery queue */
  originSessionId?: string;
  /** Unix ms of the first delivery failure that was not an `ok` since the last successful attempt; the retry window runs from it. `null`: cleared by a successful attempt */
  deliveryFailingSince?: number | null;
  /** Unix ms the latest real delivery attempt began; the exit notice counts a record as queued only when it was attempted since the wrapper started */
  deliveryAttemptedAt?: number;
  /** Delivery attempts that reached the server or could not be told apart from that; counted toward the retry budget */
  deliveryRealAttempts?: number;
  /** Client type the session's metrics are sent with (e.g. 'codemie-cli', 'codemie-codex') */
  clientType?: string;
  /** The agent session id the launch named (e.g. `--session <ses_>`), selected exactly by the agent's transcript lookup */
  resumeSessionId?: string;
  /** The run was launched to continue an earlier session of the agent, so a session only updated in its window may be its own */
  continuesPriorSession?: true;
  /** The `session_id` the server accepted this run's start metric under; the run's metric deltas and its end metric carry it, the conversation keeps the native session's id */
  startMetricSessionId?: string;
}
