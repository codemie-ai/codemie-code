# Verification scenarios — claude-switch-profile-pr-review

6 scenarios

| ID | Title | Priority | Layer | Covers |
|---|---|---|---|---|
| claude-switch-profile-pr-review_TC_001 | Interactive switch fires the temporary plugin hook and restarts on the new profile | P1 | e2e_cli | AC4, AC3 |
| claude-switch-profile-pr-review_TC_002 | Interactive switch request the launcher refuses is answered by the hook | P2 | e2e_cli |  |
| claude-switch-profile-pr-review_TC_003 | Stream reopen with an explicit profile resumes the saved fork | P1 | e2e_cli | AC1, AC2 |
| claude-switch-profile-pr-review_TC_004 | A stream switch drops launch model overrides | P1 | e2e_cli | AC3 |
| claude-switch-profile-pr-review_TC_005 | A failed stream switch restarts the previous selection | P2 | e2e_cli | AC9 |
| claude-switch-profile-pr-review_TC_006 | Invalid saved selection stops the launch with a formatted error | P2 | e2e_cli | AC5, AC6 |

### claude-switch-profile-pr-review_TC_001 — Interactive switch fires the temporary plugin hook and restarts on the new profile

**Preconditions**

- temporary HOME, CODEMIE_HOME and CLAUDE_CONFIG_DIR
- profiles a and b point at a local stub endpoint with a fake key

1. start codemie-claude with --profile a and a model override in a real terminal → Claude starts with the codemie plugin and the switch plugin
2. send one message, then type the switch command for profile b → the hook blocks the prompt and Claude resumes the conversation under profile b
3. send another message → the request goes to profile b without the launch model override; no launcher --settings was passed

- Verification: tmux session, pane capture, stub request log, process arguments
- Disposition: automate — run by verification

### claude-switch-profile-pr-review_TC_002 — Interactive switch request the launcher refuses is answered by the hook

**Preconditions**

- temporary HOME, CODEMIE_HOME and CLAUDE_CONFIG_DIR
- profiles a and b point at a local stub endpoint with a fake key

1. type the switch command for a profile that does not exist → the prompt is blocked with a message naming the missing profile and the session keeps running

- Verification: plan: the hook response takes effect; tmux pane capture and stub request log
- Disposition: automate — run by verification

### claude-switch-profile-pr-review_TC_003 — Stream reopen with an explicit profile resumes the saved fork

**Preconditions**

- temporary HOME, CODEMIE_HOME and CLAUDE_CONFIG_DIR
- profiles a and b point at a local stub endpoint with a fake key

1. switch a stream-json chat from a to b, then close it → the selection file records b and the fork id
2. reopen with --profile a → the saved fork is resumed under a and the file is unchanged
3. reopen with only a model override → profile b applies with the model on top and the file is unchanged
4. reopen with provider-level overrides → the saved profile is not applied and the file is unchanged

- Verification: real launcher and real Claude; stub request log and selection file
- Disposition: automate — run by verification

### claude-switch-profile-pr-review_TC_004 — A stream switch drops launch model overrides

**Preconditions**

- temporary HOME, CODEMIE_HOME and CLAUDE_CONFIG_DIR
- profiles a and b point at a local stub endpoint with a fake key

1. start a stream chat with --profile a and an attached model override, then switch to b → after the switch requests use profile b and its model

- Verification: stub request log
- Disposition: automate — run by verification

### claude-switch-profile-pr-review_TC_005 — A failed stream switch restarts the previous selection

**Preconditions**

- temporary HOME, CODEMIE_HOME and CLAUDE_CONFIG_DIR
- profiles a and b point at a local stub endpoint with a fake key

1. switch to a profile whose launch fails → the switch reports failure and the next message is served with the previous profile and model

- Verification: stream output and stub request log
- Disposition: automate — run by verification

### claude-switch-profile-pr-review_TC_006 — Invalid saved selection stops the launch with a formatted error

**Preconditions**

- temporary HOME, CODEMIE_HOME and CLAUDE_CONFIG_DIR
- profiles a and b point at a local stub endpoint with a fake key

1. write plain text into the selection file and start a stream launch → exit 1, formatted error naming the file, and a log entry with context

- Verification: exit code, stderr, log file under the temporary CODEMIE_HOME
- Disposition: automate — run by verification

