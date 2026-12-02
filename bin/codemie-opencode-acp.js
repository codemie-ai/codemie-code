#!/usr/bin/env node

/**
 * OpenCode ACP Agent Entry Point
 * Direct entry point for codemie-opencode-acp command
 *
 * ACP (Agent Communication Protocol) adapter for editor integration.
 * Uses OpenCode's native `acp` subcommand for stdio JSON-RPC communication.
 */

import { launchAgent } from '../dist/cli/launch-agent.js';

await launchAgent('opencode-acp', process.argv, '✗ OpenCode ACP agent not found in registry');
