#!/usr/bin/env node

/**
 * OpenCode Agent Entry Point
 * Direct entry point for codemie-opencode command
 */

import { launchAgent } from '../dist/cli/launch-agent.js';

await launchAgent('opencode', process.argv, '✗ OpenCode agent not found in registry');
