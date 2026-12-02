#!/usr/bin/env node

/**
 * Kimi Code ACP Agent Entry Point
 * Direct entry point for codemie-kimi-acp command
 */

import { launchAgent } from '../dist/cli/launch-agent.js';

await launchAgent('kimi-acp', process.argv, '✗ Kimi ACP agent not found in registry');
