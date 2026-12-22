#!/usr/bin/env node

/**
 * Antigravity CLI ACP Agent Entry Point
 * Direct entry point for codemie-agy-acp command
 *
 * ACP (Agent Communication Protocol) adapter for editor integration.
 * Uses Antigravity CLI's native `agy acp` mode for stdio JSON-RPC communication.
 */

import { handoff, loadCommand } from './handoff.js';

// The active version folder runs this command when one is installed; else the code below.
if (!(await handoff('codemie-agy-acp'))) {
  const [{ AgentCLI }, { AgentRegistry }] = await loadCommand(async () => [
    await import('../dist/agents/core/AgentCLI.js'),
    await import('../dist/agents/registry.js'),
  ]);

  const agent = AgentRegistry.getAgent('agy-acp');
  if (!agent) {
    console.error('✗ Antigravity CLI ACP agent not found in registry');
    process.exit(1);
  }

  const cli = new AgentCLI(agent);
  await cli.run(process.argv);
}
