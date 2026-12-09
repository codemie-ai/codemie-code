#!/usr/bin/env node

/**
 * Antigravity CLI Agent Entry Point
 * Direct entry point for codemie-agy command
 */

import { AgentCLI } from '../dist/agents/core/AgentCLI.js';
import { AgentRegistry } from '../dist/agents/registry.js';

const agent = AgentRegistry.getAgent('agy');
if (!agent) {
  console.error('✗ Antigravity CLI agent not found in registry');
  process.exit(1);
}

const cli = new AgentCLI(agent);
await cli.run(process.argv);
