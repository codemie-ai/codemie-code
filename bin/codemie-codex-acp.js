#!/usr/bin/env node

/**
 * Codex ACP Agent Entry Point
 * Direct entry point for codemie-codex-acp command
 *
 * ACP (Agent Communication Protocol) adapter for editor integration.
 * Uses @agentclientprotocol/codex-acp for stdio JSON-RPC communication.
 */

import { handoff, loadCommand } from './handoff.js';

// The active version folder runs this command when one is installed; else the code below.
if (!(await handoff('codemie-codex-acp'))) {
  const [{ AgentCLI }, { AgentRegistry }] = await loadCommand(async () => [
    await import('../dist/agents/core/AgentCLI.js'),
    await import('../dist/agents/registry.js'),
  ]);

  const agent = AgentRegistry.getAgent('codex-acp');
  if (!agent) {
    console.error('✗ Codex ACP agent not found in registry');
    process.exit(1);
  }

  const cli = new AgentCLI(agent);
  await cli.run(process.argv);
}
