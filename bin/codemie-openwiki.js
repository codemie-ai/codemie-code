#!/usr/bin/env node

/**
 * OpenWiki Agent Entry Point
 * Direct entry point for codemie-openwiki command
 */

import { launchAgent } from '../dist/cli/launch-agent.js';

await launchAgent('openwiki', process.argv, '✗ OpenWiki agent not found in registry');
