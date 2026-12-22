#!/usr/bin/env node

/**
 * CodeMie Native (Built-in) Agent Entry Point
 * Entry point for codemie-code command (built-in agent)
 *
 * NOTE: Other agents (claude, gemini) have their own entry points
 * to avoid Windows npm wrapper detection issues.
 */

import { handoff, loadCommand } from './handoff.js';

// The active version folder runs this command when one is installed; else the code below.
if (!(await handoff('codemie-code'))) {
  const [{ AgentCLI }, { AgentRegistry }] = await loadCommand(async () => [
    await import('../dist/agents/core/AgentCLI.js'),
    await import('../dist/agents/registry.js'),
  ]);

  // Load built-in agent (codemie-code)
  const agent = AgentRegistry.getAgent('codemie-code');

  if (!agent) {
    console.error('✗ CodeMie Native agent not found in registry');
    process.exit(1);
  }

  // Create and run CLI
  const cli = new AgentCLI(agent);
  await cli.run(process.argv);
}
