#!/usr/bin/env node

/**
 * Codex Agent Entry Point
 * Direct entry point for codemie-codex command
 */

import { launchAgent } from '../dist/cli/launch-agent.js';

await launchAgent('codex', process.argv, '✗ Codex agent not found in registry');
