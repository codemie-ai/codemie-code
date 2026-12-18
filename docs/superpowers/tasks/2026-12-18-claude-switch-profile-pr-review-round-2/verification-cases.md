# Verification scenarios — claude-switch-profile-pr-review

8 scenarios

| ID | Title | Priority | Layer | Covers |
|---|---|---|---|---|
| claude-switch-profile-pr-review_TC_001 | Interactive switch of a chat CodeMie recorded still works | P1 | e2e_cli | AC1, AC3 |
| claude-switch-profile-pr-review_TC_002 | Stream chat CodeMie recorded switches twice | P1 | e2e_cli | AC1, AC3 |
| claude-switch-profile-pr-review_TC_003 | Unrecorded stream chat is refused and keeps running | P1 | e2e_cli | AC2 |
| claude-switch-profile-pr-review_TC_004 | Unrecorded interactive chat is refused and keeps running | P1 | e2e_cli | AC2 |
| claude-switch-profile-pr-review_TC_005 | Ctrl-C in a stream chat interrupts once and a second one shuts down | P1 | e2e_cli | AC7, AC8, AC9 |
| claude-switch-profile-pr-review_TC_006 | SIGTERM and SIGQUIT leave no stream child behind | P2 | e2e_cli | AC9 |
| claude-switch-profile-pr-review_TC_007 | Stream state directory is tightened or refused | P2 | e2e_cli | AC4, AC5, AC6 |
| claude-switch-profile-pr-review_TC_008 | switch-profile with flags and --switchable pass through to Claude | P2 | e2e_cli | AC10, AC11, AC12 |

### claude-switch-profile-pr-review_TC_001 — Interactive switch of a chat CodeMie recorded still works

**Preconditions**

- temporary HOME, CODEMIE_HOME and CLAUDE_CONFIG_DIR
- profiles point at a local stub endpoint with a fake credential
- real Claude binary

1. in tmux start codemie-claude on a provider with session hooks, send a message, type the switch command → the chat resumes under the new profile and the next request goes there

- Verification: tmux capture, stub request log, session records
- Disposition: automate — run by verification

### claude-switch-profile-pr-review_TC_002 — Stream chat CodeMie recorded switches twice

**Preconditions**

- temporary HOME, CODEMIE_HOME and CLAUDE_CONFIG_DIR
- profiles point at a local stub endpoint with a fake credential
- real Claude binary

1. switch a recorded stream chat to another profile, send a message, switch back → both switches succeed and requests follow the selected profile

- Verification: stream output, stub request log, session records
- Disposition: automate — run by verification

### claude-switch-profile-pr-review_TC_003 — Unrecorded stream chat is refused and keeps running

**Preconditions**

- temporary HOME, CODEMIE_HOME and CLAUDE_CONFIG_DIR
- profiles point at a local stub endpoint with a fake credential
- real Claude binary

1. on a provider without session hooks send a message, then switch by slash command and by switch-profile → both are refused with the no-record reason, the same Claude process answers the next message on the old profile

- Verification: stream output, process ids, stub request log
- Disposition: automate — run by verification

### claude-switch-profile-pr-review_TC_004 — Unrecorded interactive chat is refused and keeps running

**Preconditions**

- temporary HOME, CODEMIE_HOME and CLAUDE_CONFIG_DIR
- profiles point at a local stub endpoint with a fake credential
- real Claude binary

1. in tmux on a provider without session hooks send a message and type the switch command → the prompt is blocked with the no-record reason and the same Claude process answers the next message

- Verification: tmux capture, process ids, stub request log
- Disposition: automate — run by verification

### claude-switch-profile-pr-review_TC_005 — Ctrl-C in a stream chat interrupts once and a second one shuts down

**Preconditions**

- temporary HOME, CODEMIE_HOME and CLAUDE_CONFIG_DIR
- profiles point at a local stub endpoint with a fake credential
- real Claude binary

1. send one SIGINT to the launcher process group while a reply is streaming → the reply is interrupted and the session answers the next message
2. after a switch send one SIGINT while idle → the session still answers
3. send two SIGINT within 2 s → the launcher exits and no child process or socket remains

- Verification: process list, stream output
- Disposition: automate — run by verification

### claude-switch-profile-pr-review_TC_006 — SIGTERM and SIGQUIT leave no stream child behind

**Preconditions**

- temporary HOME, CODEMIE_HOME and CLAUDE_CONFIG_DIR
- profiles point at a local stub endpoint with a fake credential
- real Claude binary

1. send SIGTERM, then in a second chat SIGQUIT, to the launcher → the launcher exits, no Claude or wrapper process remains, the socket is removed

- Verification: process list, state directory
- Disposition: automate — run by verification

### claude-switch-profile-pr-review_TC_007 — Stream state directory is tightened or refused

**Preconditions**

- temporary HOME, CODEMIE_HOME and CLAUDE_CONFIG_DIR
- profiles point at a local stub endpoint with a fake credential
- real Claude binary

1. start a stream chat with an existing 0755 state directory → it becomes 0700 and the chat starts
2. start one with a 0770 directory and one with a symlink → the launch fails naming the directory and no Claude starts

- Verification: directory modes, exit code, output, process list
- Disposition: automate — run by verification

### claude-switch-profile-pr-review_TC_008 — switch-profile with flags and --switchable pass through to Claude

**Preconditions**

- temporary HOME, CODEMIE_HOME and CLAUDE_CONFIG_DIR
- profiles point at a local stub endpoint with a fake credential
- real Claude binary

1. run switch-profile --print, --switchable --help-style launches and switch-profile with no arguments → flagged forms reach Claude, the bare form shows the switch usage, no launcher error for --switchable

- Verification: exit code, output, stub request log
- Disposition: automate — run by verification

