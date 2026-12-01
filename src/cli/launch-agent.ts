/**
 * The one launch of an agent: every `codemie-<agent>` entry and `codemie --task` take the agent from the registry and
 * run its CLI here, with the refusal of a machine whose collection mode does not allow a launch.
 */
import { AgentCLI } from '../agents/core/AgentCLI.js';
import { AgentRegistry } from '../agents/registry.js';
import { logger } from '../utils/logger.js';
import { sanitizeLogArgs } from '../utils/security.js';

/**
 * Ends the process with the refusal when this machine's collection mode does not allow a launch; returns otherwise.
 * Never throws: a guard that cannot be loaded refuses nothing.
 */
export async function refuseLaunchOnLocalMachine(): Promise<void> {
  let guard: typeof import('./commands/shared/analytics-collection/guard.js');
  try {
    guard = await import('./commands/shared/analytics-collection/guard.js');
  } catch (error) {
    logger.debug(
      '[launch] the launch check not loaded; nothing refused',
      ...sanitizeLogArgs({ err: error instanceof Error ? error.message : String(error) })
    );
    return;
  }
  await guard.exitIfRefused('launch');
}

/** Runs the agent `agentName` with `argv`; an agent the registry does not hold → `notFound` on stderr, exit 1. */
export async function launchAgent(agentName: string, argv: string[], notFound: string): Promise<void> {
  const agent = AgentRegistry.getAgent(agentName);
  if (!agent) {
    console.error(notFound);
    process.exit(1);
  }
  await new AgentCLI(agent, refuseLaunchOnLocalMachine).run(argv);
}
