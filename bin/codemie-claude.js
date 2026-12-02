#!/usr/bin/env node

/**
 * Claude Code Agent Entry Point
 * Direct entry point for codemie-claude command
 */

import { launchAgent } from '../dist/cli/launch-agent.js';

await launchAgent('claude', process.argv, '✗ Claude agent not found in registry');
