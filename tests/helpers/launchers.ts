/** The launcher files of `bin/`: the file, the agent it launches through `launchAgent`, and its not-found text. */
export const LAUNCHERS = [
  ['agent-executor.js', 'codemie-code', '✗ CodeMie Native agent not found in registry'],
  ['codemie-claude.js', 'claude', '✗ Claude agent not found in registry'],
  ['codemie-claude-acp.js', 'claude-acp', '✗ Claude ACP agent not found in registry'],
  ['codemie-codex.js', 'codex', '✗ Codex agent not found in registry'],
  ['codemie-codex-acp.js', 'codex-acp', '✗ Codex ACP agent not found in registry'],
  ['codemie-copilot.js', 'copilot-cli', '✗ GitHub Copilot CLI agent not found in registry'],
  ['codemie-gemini.js', 'gemini', '✗ Gemini agent not found in registry'],
  ['codemie-gemini-acp.js', 'gemini-acp', '✗ Gemini CLI ACP agent not found in registry'],
  ['codemie-kimi.js', 'kimi', '✗ Kimi agent not found in registry'],
  ['codemie-kimi-acp.js', 'kimi-acp', '✗ Kimi ACP agent not found in registry'],
  ['codemie-opencode.js', 'opencode', '✗ OpenCode agent not found in registry'],
  ['codemie-opencode-acp.js', 'opencode-acp', '✗ OpenCode ACP agent not found in registry'],
  ['codemie-openwiki.js', 'openwiki', '✗ OpenWiki agent not found in registry'],
  ['codemie-pi.js', 'pi', '✗ Pi agent not found in registry'],
] as const;
