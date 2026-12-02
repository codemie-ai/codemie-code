#!/usr/bin/env node

/**
 * Gemini CLI ACP Agent Entry Point
 * Direct entry point for codemie-gemini-acp command
 *
 * ACP (Agent Communication Protocol) adapter for editor integration.
 * Uses Gemini CLI's native --acp mode for stdio JSON-RPC communication.
 */

import { launchAgent } from '../dist/cli/launch-agent.js';

await launchAgent('gemini-acp', process.argv, '✗ Gemini CLI ACP agent not found in registry');
