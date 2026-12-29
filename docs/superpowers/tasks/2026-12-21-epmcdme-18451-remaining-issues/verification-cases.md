# Verification scenarios — remaining-issues

7 scenarios

| ID | Title | Priority | Layer | Covers |
|---|---|---|---|---|
| remaining-issues_TC_001 | Reported steps: held background session names its owner in restart, status and doctor | P1 | e2e_cli | AC-1 |
| remaining-issues_TC_002 | Doctor session line and analytics status JSON carry the owner of a waiting-for-login session | P1 | e2e_cli | AC-1 |
| remaining-issues_TC_003 | Held entry records the owner, never in folder or file names | P1 | e2e_cli | AC-2 |
| remaining-issues_TC_004 | After the owner changes, the earlier owner's session names that owner and the connect command | P1 | e2e_cli | AC-2 |
| remaining-issues_TC_005 | Held entry written before the upgrade keeps the generic earlier-account wording | P2 | e2e_cli | AC-3 |
| remaining-issues_TC_006 | Following the suggested fix releases the earlier owner's held session | P2 | e2e_cli | AC-2 |
| remaining-issues_TC_007 | Copilot-held earlier-owner session suggests --copilot-otlp | P3 | e2e_cli |  |

### remaining-issues_TC_001 — Reported steps: held background session names its owner in restart, status and doctor

**Preconditions**

- isolated home with stand-in backend
- proxy connected for Claude Code analytics as u1
- signed in as u2
- a real claude-code-otlp hook run held one session

1. run codemie proxy restart → held line names u1@example.test, the 24h drop window and codemie profile login --url <environment>
2. run codemie proxy status → same owner, drop window and login command
3. run codemie proxy doctor --verbose and --json → finding names u1@example.test with the drop window; hint says sign in as u1@example.test with the same login command

- Verification: grep each command's output for the owner email, the 24h window and the single login command
- Disposition: automate — critical path of the bug

### remaining-issues_TC_002 — Doctor session line and analytics status JSON carry the owner of a waiting-for-login session

**Preconditions**

- state of TC_001

1. read the session line of codemie proxy doctor --verbose → Waiting for login line names u1@example.test, the drop window and the login command
2. run codemie proxy analytics status --json → sessions[0] has state waiting_login, owner u1@example.test and the login command

- Verification: parse the JSON session entry; grep the doctor session line
- Disposition: automate — acceptance criterion 1, JSON contract

### remaining-issues_TC_003 — Held entry records the owner, never in folder or file names

**Preconditions**

- state of TC_001

1. inspect the owner-pending entries written by the hook → each entry has owner u1@example.test; no folder or file name contains an email

- Verification: read the JSON entries and list their paths
- Disposition: automate — data source for criterion 2

### remaining-issues_TC_004 — After the owner changes, the earlier owner's session names that owner and the connect command

**Preconditions**

- state of TC_001
- codemie proxy connect --claude-otlp --yes --profile p1 run as u2

1. run codemie proxy doctor --verbose → Not sent yet line names u1@example.test, suggests codemie proxy connect --claude-otlp --profile p1 and the 24h drop window
2. run codemie proxy analytics status --json → session has state not_sent, owner u1@example.test and the connect command

- Verification: grep doctor output; parse the JSON session entry
- Disposition: automate — acceptance criterion 2

### remaining-issues_TC_005 — Held entry written before the upgrade keeps the generic earlier-account wording

**Preconditions**

- state of TC_004
- owner field removed from the held entries

1. run codemie proxy doctor --verbose and analytics status --json → line says held for an earlier account or destination; no owner field; no email named

- Verification: grep doctor output and parse the JSON session entry
- Disposition: automate — back-compat criterion

### remaining-issues_TC_006 — Following the suggested fix releases the earlier owner's held session

**Preconditions**

- state of TC_004 with owner restored

1. sign in as u1 and run codemie proxy connect --claude-otlp --yes --profile p1 → destination owner becomes u1
2. wait for the daemon's next send pass and run codemie proxy analytics status --json → the held entries are replayed: none left under owner-pending, and the session no longer shows earlier_destination or waiting_login for u1

- Verification: held entries gone and session state moved to the normal send pipeline; delivery itself is not observable with the stand-in backend (no publication contract)
- Disposition: automate — the fix must be able to work

### remaining-issues_TC_007 — Copilot-held earlier-owner session suggests --copilot-otlp

**Preconditions**

- Copilot CLI hook connected

1. hold a session with the copilot-cli-otlp hook, change owner → line suggests codemie proxy connect --copilot-otlp

- Verification: covered by session-state unit tests
- Disposition: skip — covered by unit tests; same code path as TC_004 with another flag

