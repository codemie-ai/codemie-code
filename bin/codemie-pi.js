#!/usr/bin/env node

/**
 * Pi Agent Entry Point
 * Direct entry point for codemie-pi command
 */

import { handoff, loadCommand } from './handoff.js';

// The active version folder runs this command when one is installed; else the code below.
if (!(await handoff('codemie-pi'))) {
  const [{ AgentCLI }, { AgentRegistry }] = await loadCommand(async () => [
    await import('../dist/agents/core/AgentCLI.js'),
    await import('../dist/agents/registry.js'),
  ]);

  const agent = AgentRegistry.getAgent('pi');
  if (!agent) {
    console.error('✗ Pi agent not found in registry');
    process.exit(1);
  }

  const cli = new AgentCLI(agent);
  await cli.run(process.argv);
}
