#!/usr/bin/env node

import { handoff, handsBack, loadCommand } from './handoff.js';

// The active version folder runs this command when one is installed; else main() below.
if (!(await handoff('codemie-claude'))) {
  try {
    // Under the hand-off, load everything before the profile switch does any work: a damaged
    // version folder is then found while the global copy can still take over.
    if (globalThis[Symbol.for('codemie.install-identity')]) await loadCommand(loadModules);
    await main();
  } catch (error) {
    if (handsBack(error)) throw error;
    // No process.exit: the log file is written asynchronously and must flush.
    process.exitCode = 1;
    try {
      const { createErrorContext, formatErrorForUser } = await import('../dist/utils/errors.js');
      const { logger } = await import('../dist/utils/logger.js');
      const { sanitizeLogArgs } = await import('../dist/utils/security.js');
      const context = createErrorContext(error);
      // logger.error stringifies non-Error values, so an object would be logged as [object Object].
      logger.error('Failed to launch codemie-claude', JSON.stringify(sanitizeLogArgs(context)[0]));
      console.error(formatErrorForUser(context));
    } catch {
      // dist/ is unavailable, for example in an unbuilt checkout.
      console.error(error instanceof Error ? error.message : String(error));
    }
  }
}

async function loadModules() {
  await import('./claude-profile-switch.js');
  await import('../dist/agents/core/AgentCLI.js');
  await import('../dist/agents/registry.js');
}

async function main() {
  const { handleClaudeProfileSwitch } = await import('./claude-profile-switch.js');
  if (await handleClaudeProfileSwitch(process.argv[1], process.argv.slice(2))) return;

  const { AgentCLI } = await import('../dist/agents/core/AgentCLI.js');
  const { AgentRegistry } = await import('../dist/agents/registry.js');
  const agent = AgentRegistry.getAgent('claude');
  if (!agent) {
    throw new Error('Claude agent not found in registry.');
  }
  await new AgentCLI(agent).run(process.argv);
}
