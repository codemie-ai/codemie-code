# Verification scenarios — claude-switch-profile-plugin-dir

4 scenarios

| ID | Title | Priority | Layer | Covers |
|---|---|---|---|---|
| claude-switch-profile-plugin-dir_TC_001 | Terminal mode shows no plugin trust dialog and loads both plugins | P1 | e2e_cli | AC8 |
| claude-switch-profile-plugin-dir_TC_002 | Terminal switch command is blocked by hook and Claude restarts with a new session id | P1 | e2e_cli | AC8 |
| claude-switch-profile-plugin-dir_TC_003 | Context is preserved after terminal switch | P1 | e2e_cli | AC8 |
| claude-switch-profile-plugin-dir_TC_004 | Stream-json /codemie-switch-profile switches profile and keeps stream session id and context | P2 | e2e_cli | AC8 |

### claude-switch-profile-plugin-dir_TC_001 — Terminal mode shows no plugin trust dialog and loads both plugins

**Preconditions**

- codemie-claude built; two existing profiles; real Claude Code in a tmux TTY

1. start codemie-claude in a fresh cwd and accept the cwd trust prompt → only the cwd trust dialog appears
2. type /codemie → /codemie: commands listed

- Verification: observe terminal pane / stream output
- Disposition: automate — AC 8 end-to-end proof

### claude-switch-profile-plugin-dir_TC_002 — Terminal switch command is blocked by hook and Claude restarts with a new session id

**Preconditions**

- codemie-claude built; two existing profiles; real Claude Code in a tmux TTY

1. type /codemie-cli:switch-profile <profile> after one turn → prompt blocked by hook, Claude relaunched with --resume --fork-session --session-id new

- Verification: observe terminal pane / stream output
- Disposition: automate — AC 8 end-to-end proof

### claude-switch-profile-plugin-dir_TC_003 — Context is preserved after terminal switch

**Preconditions**

- codemie-claude built; two existing profiles; real Claude Code in a tmux TTY

1. ask for the remembered word → word is recalled

- Verification: observe terminal pane / stream output
- Disposition: automate — AC 8 end-to-end proof

### claude-switch-profile-plugin-dir_TC_004 — Stream-json /codemie-switch-profile switches profile and keeps stream session id and context

**Preconditions**

- codemie-claude built; two existing profiles; real Claude Code in a tmux TTY

1. send initialize, a turn, the switch command, then a recall question → switch confirmed, session_id stable, word recalled

- Verification: observe terminal pane / stream output
- Disposition: automate — AC 8 end-to-end proof

