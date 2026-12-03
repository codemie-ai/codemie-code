/**
 * Metrics Sync Types
 *
 * Type definitions for metrics sync API integration
 */

import type { CredentialsSupersededCheck } from '../../cookie-auth.js';
import type { KeepList } from '@/agents/core/analytics-reduction.js';

/**
 * Base identity fields shared by all metric types
 */
export interface MetricIdentity {
  agent: string;
  agent_version: string;
  codemie_client: string;
  repository: string;
  session_id: string;
  branch: string;
  project?: string;
  count: number;  // Always 1 (Prometheus compatibility)
  delta_id?: string;  // Stable id of the deltas this metric carries; the same on every resend
}

/**
 * Attributes for codemie_cli_session_total
 * Lifecycle events: started, completed, failed, interrupted
 */
export interface SessionLifecycleAttributes extends MetricIdentity {
  llm_model: string;
  status: 'started' | 'completed' | 'failed' | 'interrupted';
  reason?: string;
  session_duration_ms: number;
  active_duration_ms?: number;
  start_time?: number;
  end_time?: number;
  had_errors: boolean;
  error_tools?: string[];    // unique tool names that errored (v2, replaces errors dict)
  error_messages?: string[]; // flat list of error messages (v2, replaces errors dict)
  api_errors?: string[];     // API/infrastructure errors (e.g. model failures, not tool-related)
  schema_version?: number;   // 2 = v2 shape; absent/1 = legacy

  // MCP fields (optional, only at session start)
  mcp_total_servers?: number;
  mcp_local_servers?: number;
  mcp_project_servers?: number;
  mcp_user_servers?: number;
  mcp_server_names?: string[];
  mcp_local_server_names?: string[];
  mcp_project_server_names?: string[];
  mcp_user_server_names?: string[];

  // Extensions fields (optional, only at session start)
  agents_project?: number;
  agents_global?: number;
  commands_project?: number;
  commands_global?: number;
  skills_project?: number;
  skills_global?: number;
  hooks_project?: number;
  hooks_global?: number;
  rules_project?: number;
  rules_global?: number;
  agent_names?: string[];
  agents_project_names?: string[];
  agents_global_names?: string[];
  command_names?: string[];
  commands_project_names?: string[];
  commands_global_names?: string[];
  skill_names?: string[];
  skills_project_names?: string[];
  skills_global_names?: string[];
  hook_names?: string[];
  hooks_project_names?: string[];
  hooks_global_names?: string[];
  rule_names?: string[];
  rules_project_names?: string[];
  rules_global_names?: string[];
}

/**
 * Attributes for codemie_cli_tool_usage_total
 * Periodic sync of tool/file metrics (replaces codemie_cli_usage_total)
 * NOTE: No token fields.
 */
export interface ToolUsageAttributes extends MetricIdentity {
  llm_model: string;
  total_user_prompts: number;
  session_duration_ms: number;
  had_errors: boolean;
  error_tools?: string[];    // unique tool names that errored (v2, replaces errors dict)
  error_messages?: string[]; // flat list of error messages (v2, replaces errors dict)
  api_errors?: string[];     // API/infrastructure errors (e.g. model failures, not tool-related)
  schema_version?: number;   // 2 = v2 shape; absent/1 = legacy

  // Tool metrics — tool_counts is intentionally not emitted (backend/Elastic pipeline
  // accepts the request but drops documents containing that field). Banned at the type
  // level via `never`. tool_names is repeated once per invocation so backend raw-document
  // classifiers can recover per-tool counts.
  tool_names: string[];
  tool_counts?: never;
  total_tool_calls: number;
  successful_tool_calls: number;
  failed_tool_calls: number;

  // File metrics
  files_created: number;
  files_modified: number;
  files_deleted: number;
  total_lines_added: number;
  total_lines_removed: number;
}

/**
 * Union type for backward compatibility during migration
 * @deprecated Use SessionLifecycleAttributes or ToolUsageAttributes directly
 */
export type SessionAttributes = SessionLifecycleAttributes | ToolUsageAttributes;

/**
 * Fields of a metric's attributes that survive analytics prompt reduction (EPMCDME-17748).
 * Anything string-typed and not listed (`reason`, `error_messages`, `api_errors`, and any field added
 * later) is replaced by `REDACTED:<FIELD>`. Numbers and booleans always pass. `branch` and `delta_id`
 * are listed because the sender cuts them first (see `reduceMetric`).
 */
export const METRICS_KEEP_LIST: KeepList = {
  keep: new Set<string>([
    // Envelope identifiers and attribution
    'agent', 'agent_version', 'codemie_client', 'repository', 'session_id', 'branch', 'project', 'delta_id',
    'llm_model', 'status',
    // Tool and extension type names
    'error_tools', 'tool_names',
    'mcp_server_names', 'mcp_local_server_names', 'mcp_project_server_names', 'mcp_user_server_names',
    'agent_names', 'agents_project_names', 'agents_global_names',
    'command_names', 'commands_project_names', 'commands_global_names',
    'skill_names', 'skills_project_names', 'skills_global_names',
    // Hook and rule names are file names the team chose (they can name a client or a policy): not kept.
  ])
};

export interface SessionMetric {
  /**
   * Metric name
   * - 'codemie_cli_session_total': Session lifecycle events (start/end)
   * - 'codemie_cli_tool_usage_total': Aggregated tool usage metrics
   */
  name: string;

  /** Metric attributes */
  attributes: SessionLifecycleAttributes | ToolUsageAttributes;
}

/**
 * API response for successful metrics submission
 * Matches FastAPI MetricsResponse pydantic model
 */
export interface MetricsSyncResponse {
  success: boolean;      // Whether the metric was sent successfully
  message: string;       // Result message
}

/**
 * API error response from FastAPI ExtendedHTTPException
 */
export interface MetricsApiError {
  code: number;          // HTTP status code
  message: string;       // Error message
  details?: string;      // Detailed error information
  help?: string;         // Help text for resolving the error
}

/**
 * Metrics API client configuration
 */
export interface MetricsApiConfig {
  baseUrl: string;       // API base URL
  cookies?: string;      // SSO cookies (session token)
  apiKey?: string;       // API key for localhost development (user-id header)
  jwtToken?: string;     // JWT bearer token, used instead of cookies (reverse-proxy-stripped-cookies fallback)
  timeout?: number;      // Request timeout (ms)
  retryAttempts?: number; // RETRIES after the first request (0 = one request, no retry); default 3
  retryDelays?: number[]; // Backoff delays [1s, 2s, 5s]
  version?: string;      // CLI version (from CODEMIE_CLI_VERSION env var)
  clientType?: string;   // Client type (codemie-claude, gemini-cli, etc.)
  /**
   * Epoch ms past which no attempt or backoff starts; a request's timeout is capped by what is left.
   * Stopping throws SyncStoppedError('deadline').
   */
  deadlineMs?: number;
  /** Aborts the request in flight and the backoff at once; stopping throws SyncStoppedError('aborted'). */
  abortSignal?: AbortSignal;
  credentialsSuperseded?: CredentialsSupersededCheck; // True when a newer sign-in replaced the cookies that were sent
}
