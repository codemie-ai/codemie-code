import type { ConfirmedNames } from '@/agents/core/confirmed-names.js';

/** `agent_type` is always written by Copilot itself: the type of an agent that is running or ran. */
const RUNTIME_FIELDS: ReadonlySet<string> = new Set(['agent_type']);
const TOOL_END_FIELDS: ReadonlySet<string> = new Set(['agent_type', 'skill_name']);

/**
 * The real names of one Copilot CLI event of the given wire `type`. `agent.tool.end` is sent for successful calls only (a
 * failed or denied one is `agent.tool.error`), so its skill exists; before the result the model may have written anything.
 */
export function copilotCliConfirmedNames(type: unknown): ConfirmedNames {
  return { fields: type === 'agent.tool.end' ? TOOL_END_FIELDS : RUNTIME_FIELDS };
}
