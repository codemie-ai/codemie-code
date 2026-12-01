/**
 * Shapes for GitHub Copilot CLI local session state.
 *
 * Two sources per session directory (`~/.copilot/session-state/<uuid>/`):
 * - `workspace.yaml` — manifest; present in every session directory
 * - `events.jsonl`   — transcript; present only from the schema-bearing CLI versions
 *
 * The `events.jsonl` schema is undocumented by GitHub. Every field is therefore optional
 * and every consumer must degrade rather than throw.
 */

/** Parsed `~/.copilot/session-state/<uuid>/workspace.yaml`. */
export interface CopilotWorkspaceManifest {
  id: string;
  cwd?: string;
  gitRoot?: string;
  repository?: string;
  hostType?: string;
  branch?: string;
  name?: string;
  /** True when the user named the session (`name` is then the user's own text, not an auto-generated title). */
  userNamed?: boolean;
  /** Host application that created the session (`github/cli`, `github/autopilot` for the desktop app, `vscode-agent-host` for VS Code Chat). */
  clientName?: string;
  /** Epoch ms. */
  createdAt?: number;
  /** Epoch ms. */
  updatedAt?: number;
}

/** Raw `workspace.yaml` key shape, before camelCase normalization. */
export interface RawWorkspaceYaml {
  id?: string;
  cwd?: string;
  git_root?: string;
  repository?: string;
  host_type?: string;
  branch?: string;
  name?: string;
  user_named?: boolean;
  client_name?: string;
  created_at?: string;
  updated_at?: string;
}

/** One line of `events.jsonl`. */
export interface CopilotEvent {
  type?: string;
  data?: unknown;
  id?: string;
  parentId?: string | null;
  timestamp?: string;
  /** The sub-agent's id on every event a sub-agent produced (tool, user.message, hook.start); absent on main-agent events. */
  agentId?: string;
}

/**
 * Per-model usage buckets exactly as Copilot writes them.
 *
 * These follow the OpenAI convention: `inputTokens` is INCLUSIVE of `cacheReadTokens`,
 * and `reasoningTokens` is a subset of `outputTokens`. Copilot applies that convention to
 * every provider it proxies, including Anthropic models. Conversion into the repository's
 * Anthropic-convention `TokenUsage` happens in exactly one place — `readCopilotCli` in
 * `src/cli/commands/analytics/cost/usage-readers.ts`.
 */
export interface CopilotUsageBuckets {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
}

/** `data` of a `session.shutdown` event — the authoritative per-model usage rollup. */
export interface CopilotShutdownData {
  shutdownType?: string;
  /** GitHub's actual billing unit; does not track token volume. */
  totalPremiumRequests?: number;
  totalApiDurationMs?: number;
  codeChanges?: {
    linesAdded?: number;
    linesRemoved?: number;
    filesModified?: string[];
  };
  modelMetrics?: Record<
    string,
    {
      requests?: { count?: number; cost?: number };
      usage?: CopilotUsageBuckets;
    }
  >;
}

/** `data` of a `session.usage_record` event: one model request. */
export interface CopilotUsageRecordData {
  usage?: CopilotUsageBuckets & { model?: string; apiCallId?: string };
}

/** `data` of a `session.start` event. */
export interface CopilotSessionStartData {
  sessionId?: string;
  copilotVersion?: string;
  producer?: string;
  startTime?: string;
  context?: {
    cwd?: string;
    gitRoot?: string;
    branch?: string;
    headCommit?: string;
    repository?: string;
    hostType?: string;
  };
}

/** `data` of an `assistant.message` event — the per-turn fallback token source. */
export interface CopilotAssistantMessageData {
  messageId?: string;
  model?: string;
  turnId?: string;
  /** Present per turn; sums exactly to the shutdown rollup's `outputTokens`. */
  outputTokens?: number;
  requestId?: string;
  toolRequests?: Array<{ toolCallId?: string; name?: string; arguments?: unknown }>;
}

/**
 * `data` of a `tool.execution_start` event.
 *
 * The tool NAME and arguments live here only — `tool.execution_complete` carries neither,
 * so the two events must be paired by `toolCallId` to attribute a call to a tool.
 */
export interface CopilotToolStartData {
  toolCallId?: string;
  toolName?: string;
  turnId?: string;
  /** An object for most tools; the patch text itself for `apply_patch`. */
  arguments?: string | {
    path?: string;
    /** Present on `create`. */
    file_text?: string;
    /** Present on `edit`. */
    old_str?: string;
    new_str?: string;
  };
}

/**
 * `data` of a `tool.execution_complete` event.
 *
 * Outcome is the boolean `success` — there is no `status` string and no tool name.
 */
export interface CopilotToolCompleteData {
  toolCallId?: string;
  success?: boolean;
  error?: unknown;
  result?: unknown;
  model?: string;
  turnId?: string;
  /** On a file-writing call (`edit`, `create`, `apply_patch`): its paths (JSON-encoded lists) and lines. */
  toolTelemetry?: {
    restrictedProperties?: { filePaths?: string; addedPaths?: string; deletedPaths?: string };
    metrics?: { linesAdded?: number; linesRemoved?: number };
  };
}

/** `data` of a `skill.invoked` event — feeds the report's session-source classification. */
export interface CopilotSkillInvokedData {
  skill?: string;
  name?: string;
}
