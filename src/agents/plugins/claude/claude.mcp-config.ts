import type { AgentMCPConfig } from '../../core/types.js';

// MCP configuration paths for Claude Code
// - Local: ~/.claude.json → projects[cwd].mcpServers (project-specific, private)
// - Project: .mcp.json → mcpServers (shared with team)
// - User: ~/.claude.json → mcpServers (top-level, available across all projects)
export const CLAUDE_MCP_CONFIG: AgentMCPConfig = {
  local: {
    path: '~/.claude.json',
    jsonPath: 'projects.{cwd}.mcpServers',
  },
  project: {
    path: '.mcp.json',
    jsonPath: 'mcpServers',
  },
  user: {
    path: '~/.claude.json',
    jsonPath: 'mcpServers',
  },
};
