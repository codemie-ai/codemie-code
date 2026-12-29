// src/agents/plugins/codex/codex-message-types.ts
/**
 * TypeScript types for Codex rollout JSONL records.
 *
 * Codex writes rollout files at:
 *   ~/.codex/sessions/YYYY/MM/DD/rollout-{ISO8601}-{uuid}.jsonl
 *
 * Each line is a JSON object (CodexRolloutRecord) with a `type` discriminator.
 *
 * Confirmed from codex-cli 0.79.0 rollout file inspection.
 *
 * References:
 * - https://github.com/openai/codex/blob/main/codex-rs/docs/cli-reference.md
 * - https://github.com/openai/codex/blob/main/codex-rs/docs/configuration.md
 */

import { ConfigurationError } from '../../../utils/errors.js';

/** Top-level wrapper for every JSONL line in a rollout file */
export interface CodexRolloutRecord {
  /** ISO 8601 time the line was written (absent on older rollouts) */
  timestamp?: string;
  type: 'session_meta' | 'turn_context' | 'response_item' | 'event_msg';
  payload: CodexSessionMeta | CodexTurnContext | CodexResponseItem | CodexEventMsg;
}

/** session_meta record — appears once per rollout file */
export interface CodexSessionMeta {
  id: string;               // UUID (also embedded in filename)
  timestamp: string;        // ISO 8601 wall-clock time of session start
  cwd: string;
  originator?: string;
  cli_version?: string;
  model_provider?: string;  // Fallback model identifier (provider name, not full model ID)
  git?: {
    commit_hash?: string;
    branch?: string;
    repository_url?: string;
  };
}

/** turn_context record — may appear multiple times; last value wins for model extraction */
export interface CodexTurnContext {
  cwd: string;
  turn_id?: string;
  approval_policy?: string;
  sandbox_policy?: string;
  model?: string;           // Actual model string passed to the API (primary model source)
  summary?: string;
}

/**
 * response_item record — discriminated union on payload.type.
 * Relevant sub-types: function_call, function_call_output, message, reasoning.
 */
export interface CodexResponseItem {
  type: string;             // 'function_call' | 'function_call_output' | 'message' | 'reasoning' | 'ghost_snapshot'
  name?: string;            // function_call: tool name
  arguments?: string;       // function_call: JSON-encoded args string
  call_id?: string;         // function_call + function_call_output: shared correlation ID
  output?: string;          // function_call_output: tool output
}

/**
 * The `message` sub-type of a response_item record — carries user/assistant
 * content including text, images, and documents. Not modelled in CodexResponseItem
 * because that interface focuses on function-call shapes.
 */
export interface CodexResponseItemMessage {
  type: 'message';
  role: 'user' | 'assistant';
  content: CodexContentBlock[];
}

/** A single content block within CodexResponseItemMessage.content. */
export interface CodexContentBlock {
  type: 'input_text' | 'input_image' | 'input_file' | string;
  text?: string;
  /** Data URI: `"data:<mime>;base64,<b64>"` — present on input_image blocks. */
  image_url?: string;
}

/** event_msg record — user messages, token metering, task lifecycle, collaboration */
export interface CodexEventMsg {
  type:
    | 'user_message'
    | 'token_count'
    | 'task_started'
    | 'task_complete'
    | 'agent_message'
    | 'collab_agent_spawn_end'
    | 'collab_waiting_end'
    | string;
  message?: string;
  turn_id?: string;
  call_id?: string;
  new_thread_id?: string;
  new_agent_role?: string;
  new_agent_nickname?: string;
  info?: {
    total_token_usage?: CodexTokenUsageBlock;
    last_token_usage?: CodexTokenUsageBlock;
    model_context_window?: number;
  } | null;
  agent_statuses?: Array<{ thread_id?: string; agent_role?: string }>;
  /** Populated on user_message — base64 data URIs; typically empty (data lives in response_item). */
  images?: string[];
  /** Populated on user_message — temp file paths on disk for attached images. */
  local_images?: string[];
  text_elements?: Array<{
    byte_range?: { start: number; end: number };
    placeholder?: string;
  }>;
}

export interface CodexTokenUsageBlock {
  input_tokens?: number;
  cached_input_tokens?: number;
  output_tokens?: number;
  reasoning_output_tokens?: number;
  total_tokens?: number;
}

/**
 * Extended ParsedSession metadata specific to the Codex plugin.
 * Consumed only within the codex plugin boundary.
 */
export interface CodexSessionMetadata {
  projectPath?: string;
  createdAt?: string;        // ISO 8601 from session_meta.timestamp
  repository?: string;
  branch?: string;
  codexSessionId: string;   // UUID from session_meta.id (unique per rollout file)
  rolloutPath?: string;      // Absolute path of the parsed rollout file
  model?: string;            // Resolved model string (turn_context.model or session_meta.model_provider)
  cliVersion?: string;
}

/**
 * Type guard: asserts metadata is CodexSessionMetadata.
 * Throws if required field codexSessionId is missing.
 */
export function validateCodexMetadata(metadata: unknown): asserts metadata is CodexSessionMetadata {
  if (
    typeof metadata !== 'object' ||
    metadata === null ||
    typeof (metadata as CodexSessionMetadata).codexSessionId !== 'string'
  ) {
    throw new ConfigurationError('Invalid Codex session metadata: codexSessionId is required');
  }
}

/**
 * Type guard: returns true if metadata has a valid codexSessionId field.
 */
export function hasCodexMetadata(metadata: unknown): metadata is CodexSessionMetadata {
  return (
    typeof metadata === 'object' &&
    metadata !== null &&
    typeof (metadata as CodexSessionMetadata).codexSessionId === 'string'
  );
}

/**
 * The model a rollout record names when it is a `turn_context`: its `payload.model` trimmed, or
 * undefined when that is not a non-empty string (a malformed record is skipped, never thrown on).
 */
export function codexTurnContextModel(record: unknown): string | undefined {
  if (typeof record !== 'object' || record === null) return undefined;
  const { type, payload } = record as { type?: unknown; payload?: { model?: unknown } | null };
  if (type !== 'turn_context') return undefined;
  const model = payload?.model;
  return typeof model === 'string' && model.trim() ? model.trim() : undefined;
}
