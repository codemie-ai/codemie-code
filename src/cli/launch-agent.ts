/**
 * The one launch of an agent: every `codemie-<agent>` entry and `codemie --task` take the agent from the registry and
 * run its CLI here.
 */
import { AgentCLI } from '../agents/core/AgentCLI.js';
import { AgentRegistry } from '../agents/registry.js';

/** What runs first in every launch, before the agent's installed check: the one-time switch notice; never throws. */
async function beforeLaunch(): Promise<void> {
  const { printSwitchNoticeOnce } = await import('./commands/shared/analytics-collection/switch-notice.js');
  await printSwitchNoticeOnce({ command: 'launch', json: false });
}

/** Runs the agent `agentName` with `argv`; an agent the registry does not hold → `notFound` on stderr, exit 1. */
export async function launchAgent(agentName: string, argv: string[], notFound: string): Promise<void> {
  const agent = AgentRegistry.getAgent(agentName);
  if (!agent) {
    console.error(notFound);
    process.exit(1);
  }
  await new AgentCLI(agent, beforeLaunch).run(argv);
}
