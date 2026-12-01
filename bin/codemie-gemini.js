#!/usr/bin/env node

/**
 * Gemini Agent Entry Point
 * Direct entry point for codemie-gemini command
 */

import { launchAgent } from '../dist/cli/launch-agent.js';

await launchAgent('gemini', process.argv, '✗ Gemini agent not found in registry');
