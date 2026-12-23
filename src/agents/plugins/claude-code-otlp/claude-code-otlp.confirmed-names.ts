import { confirmedFieldsOf, confirmedKeysOf, type ConfirmedNames } from '@/agents/core/confirmed-names.js';

/** `agent_type` is always written by Claude Code itself: the type of an agent that is running or ran. */
const RUNTIME_FIELDS: ReadonlySet<string> = new Set(['agent_type']);
const ALL_NAME_FIELDS: ReadonlySet<string> = new Set(['agent_type', 'skill_name', 'subagent_type']);

/**
 * Events sent only after the named skill or agent ran. `agent.tool.start` and `agent.tool.error` are absent: there the
 * model may have written anything as the name.
 */
const PROVEN_EVENT_TYPES: ReadonlySet<string> = new Set([
  'agent.tool.end',
  'agent.subagent.start',
  'agent.subagent.stop',
  'agent.skill.dispatch',
]);

/** The real names of one Claude Code event of the given wire `type`; `source` is the event object its builder returned. */
export function claudeConfirmedNames(type: unknown, source: object): ConfirmedNames {
  const byType = typeof type === 'string' && PROVEN_EVENT_TYPES.has(type) ? ALL_NAME_FIELDS : RUNTIME_FIELDS;
  const byBuilder = confirmedFieldsOf(source);
  return {
    fields: byBuilder ? new Set([...byType, ...byBuilder]) : byType,
    keys: confirmedKeysOf(source),
  };
}
