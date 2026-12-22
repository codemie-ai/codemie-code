#!/usr/bin/env node

/**
 * Gemini CLI ACP Agent Entry Point
 * Direct entry point for codemie-gemini-acp command
 *
 * ACP (Agent Communication Protocol) adapter for editor integration.
 * Uses Gemini CLI's native --acp mode for stdio JSON-RPC communication.
 */

import { handoff, loadCommand } from './handoff.js';

// The active version folder runs this command when one is installed; else the code below.
if (!(await handoff('codemie-gemini-acp'))) {
  const [{ AgentCLI }, { AgentRegistry }] = await loadCommand(async () => [
    await import('../dist/agents/core/AgentCLI.js'),
    await import('../dist/agents/registry.js'),
  ]);

  const agent = AgentRegistry.getAgent('gemini-acp');
  if (!agent) {
    console.error('✗ Gemini CLI ACP agent not found in registry');
    process.exit(1);
  }

  const cli = new AgentCLI(agent);
  await cli.run(process.argv);
}
