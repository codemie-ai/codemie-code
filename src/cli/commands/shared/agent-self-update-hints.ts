/**
 * Hints for agents that update themselves (e.g. `agy update`): `codemie update` names their own
 * updater instead of installing them through npm.
 */

import chalk from 'chalk';
import { AgentRegistry } from '../../../agents/registry.js';
import { resolveAgentUpgradeCommand } from '../../../agents/core/agent-aliases.js';
import type { AgentAdapter } from '../../../agents/core/types.js';

/** An agent with its own updater (agy update) is not updated through CodeMie: the line that names it. */
export async function selfUpdateHint(agent: AgentAdapter): Promise<string> {
  return `💡 ${agent.displayName} updates itself: run ${await resolveAgentUpgradeCommand(agent)}`;
}

/** The self-update line of each installed agent that has its own updater. */
export async function selfUpdateHintsOfInstalledAgents(): Promise<string[]> {
  const selfUpdating = AgentRegistry.getManageableAgents().filter(
    (agent) => agent.metadata.upgradeCommand && !agent.metadata.deprecation
  );
  const installed = await Promise.all(selfUpdating.map((agent) => agent.isInstalled()));
  return Promise.all(selfUpdating.filter((_, i) => installed[i]).map(selfUpdateHint));
}

/** Prints the hints, followed by a blank line when there is any. */
export function printSelfUpdateHints(hints: string[]): void {
  for (const hint of hints) {
    console.log(chalk.cyan(hint));
  }
  if (hints.length > 0) console.log();
}
