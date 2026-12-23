# Verification scenarios — proxy-connect-ctrl-c-profile-list

5 scenarios

| ID | Title | Priority | Layer | Covers |
|---|---|---|---|---|
| proxy-connect-ctrl-c-profile-list_TC_001 | Reported steps: Ctrl+C at the connect profile list prints the message instead of exiting silently | P1 | e2e_cli | AC-1, AC-2 |
| proxy-connect-ctrl-c-profile-list_TC_002 | Ctrl+C at the list leaves the connection record and an existing Claude Code client config unchanged | P1 | e2e_cli | AC-2 |
| proxy-connect-ctrl-c-profile-list_TC_003 | Ctrl+C at the plain SSO profile list (no connection record) also prints the message | P1 | e2e_cli | AC-1, AC-4 |
| proxy-connect-ctrl-c-profile-list_TC_004 | Ctrl+C after moving the selection still chooses nothing | P2 | e2e_cli | AC-1 |
| proxy-connect-ctrl-c-profile-list_TC_005 | Answering the list still proceeds and the process exits on its own after the prompt-scoped listener is removed | P2 | e2e_cli | AC-3 |

### proxy-connect-ctrl-c-profile-list_TC_001 — Reported steps: Ctrl+C at the connect profile list prints the message instead of exiting silently

**Preconditions**

- isolated CODEMIE_HOME and HOME
- SSO profiles work (active) and prod, both pointing at an unroutable loopback address
- no stored SSO login
- proxy-connection.json records prod
- no saved background destination

1. run codemie proxy connect --claude-otlp in a terminal → the list 'Which profile should connect use?' appears
2. press Ctrl+C → 'No profile was chosen. Nothing was changed.' is printed and the process exits with code 1
3. compare files → proxy-connection.json is byte-identical, no background-destination.json, no proxy-daemon.json, HOME outside .codemie unchanged

- Verification: terminal output, exit code and a before/after snapshot of CODEMIE_HOME and HOME
- Disposition: automate — terminal flow driven through a pseudo-terminal against the built CLI

### proxy-connect-ctrl-c-profile-list_TC_002 — Ctrl+C at the list leaves the connection record and an existing Claude Code client config unchanged

**Preconditions**

- isolated CODEMIE_HOME and HOME
- SSO profiles work (active) and prod, both pointing at an unroutable loopback address
- no stored SSO login
- proxy-connection.json records prod
- no saved background destination (a saved destination keeps the recorded profile without showing the list)
- a pre-existing ~/.claude/settings.json

1. run codemie proxy connect --claude-otlp in a terminal and wait for the list → the list appears
2. press Ctrl+C → the message is printed, exit code 1
3. compare files → proxy-connection.json and ~/.claude/settings.json are byte-identical; no background-destination.json or proxy-daemon.json is created; HOME is otherwise unchanged

- Verification: byte comparison of the client config and record before and after, plus a HOME snapshot
- Disposition: automate — terminal flow driven through a pseudo-terminal against the built CLI

### proxy-connect-ctrl-c-profile-list_TC_003 — Ctrl+C at the plain SSO profile list (no connection record) also prints the message

**Preconditions**

- isolated CODEMIE_HOME and HOME
- SSO profiles work (active) and prod, both pointing at an unroutable loopback address
- no stored SSO login
- no proxy-connection.json
- no saved destination

1. run codemie proxy connect --claude-otlp in a terminal → the background-sessions profile list appears
2. press Ctrl+C → 'No profile was chosen. Nothing was changed.' is printed, exit code 1, no files created in CODEMIE_HOME other than logs

- Verification: terminal output, exit code and CODEMIE_HOME snapshot
- Disposition: automate — terminal flow driven through a pseudo-terminal against the built CLI

### proxy-connect-ctrl-c-profile-list_TC_004 — Ctrl+C after moving the selection still chooses nothing

**Preconditions**

- isolated CODEMIE_HOME and HOME
- SSO profiles work (active) and prod, both pointing at an unroutable loopback address
- no stored SSO login
- proxy-connection.json records prod

1. run codemie proxy connect --claude-desktop in a terminal and wait for the list → the list appears
2. press Down to select prod, then Ctrl+C → the message is printed, exit code 1, the record is unchanged

- Verification: terminal output and exit code
- Disposition: automate — terminal flow driven through a pseudo-terminal against the built CLI

### proxy-connect-ctrl-c-profile-list_TC_005 — Answering the list still proceeds and the process exits on its own after the prompt-scoped listener is removed

**Preconditions**

- isolated CODEMIE_HOME and HOME
- SSO profiles work (active) and prod, both pointing at an unroutable loopback address
- no stored SSO login
- proxy-connection.json records prod

1. run codemie proxy connect --claude-otlp in a terminal and wait for the list → the list appears
2. press Enter → connect uses work and stops at the SSO check ('No active CodeMie session for profile 'work'')
3. wait for exit → the process exits with code 1 within 10 s (the keep-alive does not hold it open) and no 'No profile was chosen' line is printed

- Verification: terminal output, exit code and elapsed time to exit
- Disposition: automate — terminal flow driven through a pseudo-terminal against the built CLI

