#!/usr/bin/env node

/**
 * Claude Code ACP Agent Entry Point
 * Direct entry point for codemie-claude-acp command
 *
 * ACP (Agent Communication Protocol) adapter for editor integration.
 * Uses @agentclientprotocol/claude-agent-acp for stdio JSON-RPC communication.
 */

import { launchAgent } from '../dist/cli/launch-agent.js';

await launchAgent('claude-acp', process.argv, '✗ Claude ACP agent not found in registry');
