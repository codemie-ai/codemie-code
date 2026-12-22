#!/usr/bin/env node

/**
 * Antigravity CLI Agent Entry Point
 * Direct entry point for codemie-agy command
 */

import { handoff, loadCommand } from './handoff.js';

// The active version folder runs this command when one is installed; else the code below.
if (!(await handoff('codemie-agy'))) {
  const [{ AgentCLI }, { AgentRegistry }] = await loadCommand(async () => [
    await import('../dist/agents/core/AgentCLI.js'),
    await import('../dist/agents/registry.js'),
  ]);

  const agent = AgentRegistry.getAgent('agy');
  if (!agent) {
    console.error('✗ Antigravity CLI agent not found in registry');
    process.exit(1);
  }

  const cli = new AgentCLI(agent);
  await cli.run(process.argv);
}
