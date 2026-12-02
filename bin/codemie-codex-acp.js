#!/usr/bin/env node

/**
 * Codex ACP Agent Entry Point
 * Direct entry point for codemie-codex-acp command
 *
 * ACP (Agent Communication Protocol) adapter for editor integration.
 * Uses @agentclientprotocol/codex-acp for stdio JSON-RPC communication.
 */

import { launchAgent } from '../dist/cli/launch-agent.js';

await launchAgent('codex-acp', process.argv, '✗ Codex ACP agent not found in registry');
