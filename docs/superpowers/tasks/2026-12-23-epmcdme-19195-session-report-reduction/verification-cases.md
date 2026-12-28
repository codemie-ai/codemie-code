# Verification scenarios — session-report-reduction

6 scenarios

| ID | Title | Priority | Layer | Covers |
|---|---|---|---|---|
| session-report-reduction_TC_001 | Exit report is reduced after a managed session when the global setting is on | P1 | e2e_cli | AC1 |
| session-report-reduction_TC_002 | Exit report is reduced when only the session project turns reduction on | P1 | e2e_cli | AC2 |
| session-report-reduction_TC_003 | Exit report stays raw when reduction is off | P1 | e2e_cli | AC3 |
| session-report-reduction_TC_004 | Exit report fields match the reduced JSON export of the same session | P1 | e2e_cli | AC4 |
| session-report-reduction_TC_005 | The session project decides reduction, not the current directory | P2 | e2e_cli | AC2 |
| session-report-reduction_TC_006 | An old raw exit file is not rewritten and a re-export gives a reduced copy | P3 | e2e_cli |  |

### session-report-reduction_TC_001 — Exit report is reduced after a managed session when the global setting is on

**Preconditions**

- isolated home directories; a stand-in copilot binary; no network model calls
- prompt reduction on in the global config

1. run a managed copilot session with a free-text prompt, ticket-style branch and a named project folder, then let it exit → the automatic report file is written under the CodeMie home
2. read the session record in the file → title and branch are reduced, project is the folder name, no agentSessionFile
3. search the whole file for the raw prompt words, full project path and full branch → none of them is present: the reported leak is gone

- Verification: bug steps run through the codemie-copilot launcher
- Disposition: automate — run by verification

### session-report-reduction_TC_002 — Exit report is reduced when only the session project turns reduction on

**Preconditions**

- isolated home directories; a stand-in copilot binary; no network model calls
- prompt reduction on only in the session project config

1. run a managed session from the project folder and let it exit → the written record is reduced as with the global setting

- Verification: spec acceptance criterion 2
- Disposition: automate — run by verification

### session-report-reduction_TC_003 — Exit report stays raw when reduction is off

**Preconditions**

- isolated home directories; a stand-in copilot binary; no network model calls
- prompt reduction not set anywhere

1. run a managed session and let it exit → title holds the raw prompt, project the full path, branch the full branch, agentSessionFile is present

- Verification: spec acceptance criterion 3
- Disposition: automate — run by verification

### session-report-reduction_TC_004 — Exit report fields match the reduced JSON export of the same session

**Preconditions**

- isolated home directories; a stand-in copilot binary; no network model calls
- reports written by the earlier reduced and raw sessions

1. run the analytics JSON export for the same session without the unreduced flag, from the same settings → title, project, branch and agentSessionFile equal those in the exit file

- Verification: spec acceptance criterion 4
- Disposition: automate — run by verification

### session-report-reduction_TC_005 — The session project decides reduction, not the current directory

**Preconditions**

- isolated home directories; a stand-in copilot binary; no network model calls
- session records left by earlier runs

1. build the exit report for a reduction-on session while the current directory is an unrelated project → the file is reduced
2. build the exit report for a reduction-off session while the current directory has reduction on → the file stays raw

- Verification: spec acceptance criterion 2 and plan review focus; report function of the built package called from another directory
- Disposition: automate — run by verification

### session-report-reduction_TC_006 — An old raw exit file is not rewritten and a re-export gives a reduced copy

**Preconditions**

- isolated home directories; a stand-in copilot binary; no network model calls
- a raw exit file from a session run with reduction off

1. turn reduction on, run another session, then check the old file → the old file is byte-identical
2. re-export the old session as JSON with the documented command → the new file is reduced and the old file is unchanged

- Verification: spec non-goal on stored data and the documented remediation in the analytics report doc
- Disposition: automate — run by verification

