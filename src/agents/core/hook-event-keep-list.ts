/**
 * Keep-list of the hook event schema (EPMCDME-17748). Daemon-safe leaf module, declared beside the
 * hook event built by `OtlpAgentAdapter.buildEvent` and by the daemon-side producers of the same event.
 *
 * Only these string fields leave a reduced event as written. Numbers and booleans always pass; every
 * other field, including one added later, becomes `REDACTED:<FIELD>`. `tool_input`, `tool_response`,
 * `description` and `error` are deliberately absent. `git_branch` and `branch_dominant` are cut by `reduceBranch`
 * before the record reducer runs.
 *
 * `tool_use_id`, `prompt_id`, `agent_id` and `fork_agent_id` are opaque runtime ids: they carry no user content and
 * are needed to pair tool start/end and subagent events. `codemie_cli_version` is the client version
 * envelope identifier. Identity fields (`user_email`, `developer_name`, `identity_source`) and
 * `file_path` stay redacted.
 */
import { reduceBranch, reduceRecord, type KeepList } from './analytics-reduction.js';

export const HOOK_EVENT_KEEP_LIST: KeepList = {
  keep: new Set<string>([
    // Envelope identifiers
    'session_id',
    'event_id',
    'timestamp',
    'schema_version',
    'platform',
    'client_version',
    'codemie_project_name',
    'entrypoint',
    'story_marker',
    'prompt_source',
    'analytics_reduction',
    'codemie_cli_version',
    // Opaque runtime ids (tool start/end and subagent pairing)
    'tool_use_id',
    'prompt_id',
    'agent_id',
    'fork_agent_id',
    // Event, tool, command, skill and agent type names, MCP names
    'type',
    'hook_event_name',
    'tool_name',
    'command_name',
    'skill_name',
    'subagent_type',
    'agent_type',
    'agent_name',
    'mcp_server_name',
    'mcp_tool_name',
    // Model usage: model names and fixed enums of `agent.usage.request`. Needed to price a request;
    // a redacted model makes the dashboard report a partial estimate for the whole session.
    'request_id',
    'message_id',
    'model',
    'model_raw',
    'speed',
    'inference_geo',
    'service_tier',
    'stop_reason',
    'scope_kind',
    'scope_name',
    // The CLI's per-token model rates (`price_meta`) and a subagent's per-model token totals (`usage`): numbers and
    // model names only, which the backend reads as an object and an array of objects to price and total them.
    'price_meta',
    'usage',
    // Session summary: timestamps, model names, and name lists/maps of tools, skills, agents and commands
    // (a kept container keeps scalars and identifier-like strings only). `title`, `compactions` and
    // `branch_counts` stay redacted; `branch_dominant` is cut like `git_branch`.
    'started_at',
    'ended_at',
    'models',
    'primary_model',
    'tools',
    'skills',
    'agents',
    'commands',
    'primary_command',
    'client_versions',
    // Reduced prompt
    'prompt_body',
    // Ticket attribution
    'story_id',
    'story_source',
    'ticket_mentions',
    // Factory floor: the floor's snapshot (`floor`: repository name, start token, per-kind counts, MR/PR CLI
    // states), a decision's work kind, outcome and start, and the CLI states. Names, enums and counts only, read
    // and validated by `resolveFloorFields`; a kept container still keeps identifier-like strings alone. A hook's
    // own input never sets them: `stripFloorFields` drops these names when the Claude Code input is parsed.
    'floor',
    'floor_kind',
    'floor_outcome',
    'floor_start',
    'floor_cli',
    // Repository name, git remote, reduced branch
    'cwd',
    'repo_remote',
    'git_branch',
    'branch_dominant',
  ]),
};

/** The branch fields the keep-list keeps on the promise that they were already cut to their ticket keys. */
const BRANCH_FIELDS = ['git_branch', 'branch_dominant'] as const;

/**
 * Reduce one hook-shaped event: cut `git_branch` and `branch_dominant` first (the keep-list keeps them on the promise
 * that they were already cut), then apply the keep-list. Every producer of a reduced hook event goes through this, so
 * a caller that only learned "reduced" from a session binding still never sends the full branch. Cutting twice
 * is harmless.
 */
export function reduceHookEvent<T extends Record<string, unknown>>(event: T): T {
  const cut: Record<string, unknown> = { ...event };
  for (const field of BRANCH_FIELDS) {
    const branch = cut[field];
    if (typeof branch === 'string') cut[field] = reduceBranch(branch);
  }
  return reduceRecord(cut, HOOK_EVENT_KEEP_LIST) as T;
}
