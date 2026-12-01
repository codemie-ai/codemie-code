#!/usr/bin/env node

/**
 * Kimi Code Agent Entry Point
 * Direct entry point for codemie-kimi command
 */

import { launchAgent } from '../dist/cli/launch-agent.js';

await launchAgent('kimi', process.argv, '✗ Kimi agent not found in registry');
