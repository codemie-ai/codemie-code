# CodeMie Plugin for Antigravity CLI

Session tracking hooks for Antigravity CLI (`agy`) runs started through `codemie-agy` and `codemie-agy-acp`.

## Installation

CodeMie copies this folder to `~/.gemini/config/plugins/codemie/` when it launches agy.
agy loads every plugin folder under `~/.gemini/config/plugins/` at startup, so no
`agy plugin install` step is needed.

## Files

- `plugin.json`: the plugin manifest (name, version, description).
- `hooks.json`: the hooks. agy reads this file from the plugin root, not from `hooks/hooks.json`.

## Hooks

| agy event | CodeMie use |
|---|---|
| `SessionStart` | Starts the CodeMie session record |
| `Stop` | Syncs metrics and conversations after each agent turn |

agy has no `SessionEnd` event. CodeMie ends the session when the launcher exits.

Timeouts in `hooks.json` are in seconds.
