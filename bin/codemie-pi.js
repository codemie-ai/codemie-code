#!/usr/bin/env node

/**
 * Pi Agent Entry Point
 * Direct entry point for codemie-pi command
 */

import { launchAgent } from '../dist/cli/launch-agent.js';

await launchAgent('pi', process.argv, '✗ Pi agent not found in registry');
