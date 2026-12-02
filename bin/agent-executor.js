#!/usr/bin/env node

/**
 * CodeMie Native (Built-in) Agent Entry Point
 * Entry point for codemie-code command (built-in agent)
 *
 * NOTE: Other agents (claude, gemini) have their own entry points
 * to avoid Windows npm wrapper detection issues.
 */

import { launchAgent } from '../dist/cli/launch-agent.js';

await launchAgent('codemie-code', process.argv, '✗ CodeMie Native agent not found in registry');
