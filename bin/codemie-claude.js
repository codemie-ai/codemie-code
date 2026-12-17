#!/usr/bin/env node

import { handleClaudeProfileSwitch } from './claude-profile-switch.js';

async function main() {
  if (await handleClaudeProfileSwitch(process.argv[1], process.argv.slice(2))) return;

  const { AgentCLI } = await import('../dist/agents/core/AgentCLI.js');
  const { AgentRegistry } = await import('../dist/agents/registry.js');
  const agent = AgentRegistry.getAgent('claude');
  if (!agent) {
    throw new Error('Claude agent not found in registry.');
  }
  await new AgentCLI(agent).run(process.argv);
}

try {
  await main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
