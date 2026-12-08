import type { AgentAdapter } from '@/agents/core/types.js';
import type { DeprecationEntry } from '@/cli/deprecation.js';
import { AgentRegistry } from '@/agents/registry.js';
import { AgentNotFoundError } from '@/utils/errors.js';

/**
 * CLI-layer lookup in the registry, for the launchers and `codemie install`.
 * The agent used in place of `agent`: a retired agent (metadata.deprecation) is replaced by the
 * agent that replaces it, with the notice that says so, each named by `commandOf`; any other
 * agent stands for itself.
 */
export function resolveAgentReplacement(
  agent: AgentAdapter,
  commandOf: (agentName: string) => string,
): { adapter: AgentAdapter; notice?: DeprecationEntry } {
  const deprecation = agent.metadata.deprecation;
  if (!deprecation) return { adapter: agent };
  const adapter = AgentRegistry.getAgent(deprecation.replacedBy);
  if (!adapter) throw new AgentNotFoundError(deprecation.replacedBy);
  return {
    adapter,
    notice: {
      kind: 'deprecated',
      old: commandOf(agent.name),
      replacement: commandOf(adapter.name),
      removeOn: deprecation.removeOn,
    },
  };
}
