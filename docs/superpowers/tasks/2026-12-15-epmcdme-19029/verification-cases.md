# Verification scenarios — proxy-connect-recorded-profile

13 scenarios

| ID | Title | Priority | Layer | Covers |
|---|---|---|---|---|
| proxy-connect-recorded-profile_TC_001 | Reported steps: recorded profile B, active SSO profile A, terminal, no --yes, nothing stored asks with A preselected and picking A uses A | P1 | e2e_cli | AC1 |
| proxy-connect-recorded-profile_TC_002 | List labels name each choice's role and analytics project | P2 | e2e_cli | AC1 |
| proxy-connect-recorded-profile_TC_003 | Picking the recorded profile keeps today's record branch and the hint tells how to stop the question | P1 | e2e_cli | AC1 |
| proxy-connect-recorded-profile_TC_004 | Ctrl+C in the list stops with nothing changed | P2 | e2e_cli | AC1 |
| proxy-connect-recorded-profile_TC_005 | --yes keeps the recorded profile without asking and explains it | P1 | e2e_cli | AC2 |
| proxy-connect-recorded-profile_TC_006 | No terminal keeps the recorded profile without asking | P1 | e2e_cli | AC2 |
| proxy-connect-recorded-profile_TC_007 | A stored destination keeps the recorded profile, never asks, and says analytics keep going to it | P1 | e2e_cli | AC2 |
| proxy-connect-recorded-profile_TC_008 | Non-verbose CLI run prints the source and the --profile hint on the Using profile line | P1 | e2e_cli | AC2 |
| proxy-connect-recorded-profile_TC_009 | A proxy already running on the active profile uses it with no question | P1 | e2e_cli | AC3 |
| proxy-connect-recorded-profile_TC_010 | Active profile not SSO-backed keeps today's outcome | P2 | e2e_cli | AC4 |
| proxy-connect-recorded-profile_TC_011 | Active profile equal to the record keeps today's outcome | P2 | e2e_cli | AC4 |
| proxy-connect-recorded-profile_TC_012 | No record and several SSO profiles still shows the original list (second symptom intentionally unchanged) | P2 | e2e_cli | AC4 |
| proxy-connect-recorded-profile_TC_013 | codemie setup's Claude OTLP reconnect never shows the new prompt | P2 | e2e_cli | AC5 |

### proxy-connect-recorded-profile_TC_001 — Reported steps: recorded profile B, active SSO profile A, terminal, no --yes, nothing stored asks with A preselected and picking A uses A

**Preconditions**

- isolated CODEMIE_HOME with SSO profiles profile-a (active) and profile-b
- proxy-connection.json records profile-b
- no background-destination.json
- terminal attached, prompt answered with its default

1. connect profile choice without --profile and without --yes → one list is shown, asking 'Which profile should connect use?', with two choices, profile-a preselected
2. accept the preselected answer → profile-a is used with source 'active' and no record note

- Verification: drive chooseConnectProfile from the built dist with a captured prompt; assert prompt shape and returned profile/source
- Disposition: automate — the reported bug path

### proxy-connect-recorded-profile_TC_002 — List labels name each choice's role and analytics project

**Preconditions**

- as TC_001; profile-a reports to proj-a, profile-b to proj-b

1. open the list → profile-a label says 'active profile, reports to proj-a'; profile-b label says 'last connect, reports to proj-b'; the answers stay the profile names

- Verification: inspect captured prompt choices
- Disposition: automate — user-facing wording of the new prompt

### proxy-connect-recorded-profile_TC_003 — Picking the recorded profile keeps today's record branch and the hint tells how to stop the question

**Preconditions**

- as TC_001

1. pick profile-b in the list → profile-b is used with source 'record'
2. render the Using profile hint for the result → hint names the active profile-a, 'codemie proxy connect --profile profile-a' and 'codemie profile switch profile-b'

- Verification: driver answers profile-b; check returned choice and recordedProfileHint text
- Disposition: automate — second branch of the new prompt

### proxy-connect-recorded-profile_TC_004 — Ctrl+C in the list stops with nothing changed

**Preconditions**

- as TC_001
- the prompt is closed with ExitPromptError

1. close the list → error 'No profile was chosen. Nothing was changed.'; no files in CODEMIE_HOME change

- Verification: driver throws ExitPromptError from the prompt; compare CODEMIE_HOME listing before/after
- Disposition: automate — cancel path

### proxy-connect-recorded-profile_TC_005 — --yes keeps the recorded profile without asking and explains it

**Preconditions**

- as TC_001 but with --yes

1. choose the profile with yes: true in a terminal → no prompt; profile-b with source 'record' and a note naming profile-a
2. render the hint → hint names the existing proxy connection, profile-a and 'codemie proxy connect --profile profile-a'; no 'profile switch' advice

- Verification: driver with prompt spy; assert no call
- Disposition: automate — non-interactive keep path

### proxy-connect-recorded-profile_TC_006 — No terminal keeps the recorded profile without asking

**Preconditions**

- as TC_001 but stdin is not a TTY

1. choose the profile with yes: false → no prompt and no error; profile-b with source 'record' and a note naming profile-a

- Verification: driver with stdin.isTTY false
- Disposition: automate — CI / piped path

### proxy-connect-recorded-profile_TC_007 — A stored destination keeps the recorded profile, never asks, and says analytics keep going to it

**Preconditions**

- as TC_001 plus a valid background-destination.json
- terminal attached

1. choose the profile → no prompt; profile-b with source 'record'; note has destinationStored
2. render the hint → hint adds 'Background analytics still go to the saved destination.'

- Verification: driver with prompt spy
- Disposition: automate — AC12 must hold

### proxy-connect-recorded-profile_TC_008 — Non-verbose CLI run prints the source and the --profile hint on the Using profile line

**Preconditions**

- isolated CODEMIE_HOME and HOME; profile URLs point at closed local ports; no SSO login stored

1. run 'codemie proxy connect --claude-otlp --yes' from the built bin without --verbose → output has 'Using profile: profile-b (from the existing proxy connection; the active profile is "profile-a". To use it: codemie proxy connect --profile profile-a)'
2. let it reach the credential check → it stops with 'No active CodeMie session' before any daemon is started

- Verification: real CLI run, capture stdout/stderr and exit code
- Disposition: automate — the user-visible fix of 'no hint why'

### proxy-connect-recorded-profile_TC_009 — A proxy already running on the active profile uses it with no question

**Preconditions**

- as TC_001 plus proxy-daemon.json naming profile-a with the pid of a live process this run owns

1. choose the profile in a terminal without --yes → no prompt; profile-a with source 'active'

- Verification: driver with prompt spy; state file pid = a sleep process started by the run
- Disposition: automate — AC3

### proxy-connect-recorded-profile_TC_010 — Active profile not SSO-backed keeps today's outcome

**Preconditions**

- active profile is a litellm profile; record names profile-b; terminal

1. choose the profile → no prompt; profile-b with source 'record' and no note

- Verification: driver with prompt spy
- Disposition: automate — unchanged-logic constraint

### proxy-connect-recorded-profile_TC_011 — Active profile equal to the record keeps today's outcome

**Preconditions**

- active profile-b; record names profile-b; terminal

1. choose the profile → no prompt; profile-b with source 'record' and no note

- Verification: driver with prompt spy
- Disposition: automate — unchanged-logic constraint

### proxy-connect-recorded-profile_TC_012 — No record and several SSO profiles still shows the original list (second symptom intentionally unchanged)

**Preconditions**

- no proxy-connection.json, nothing stored, profile-a active, profile-b present

1. choose the profile in a terminal → list asks 'Which profile should background sessions be reported with?' with plain names, profile-a preselected
2. choose the profile without a terminal → error 'Several SSO-backed profiles can report background analytics: profile-a, profile-b.'

- Verification: driver with captured prompt, then non-TTY
- Disposition: automate — approved decision: list kept

### proxy-connect-recorded-profile_TC_013 — codemie setup's Claude OTLP reconnect never shows the new prompt

**Preconditions**

- as TC_001, terminal attached; the option setup passes (keepRecordedProfile)

1. choose the profile with keepRecordedProfile: true → no prompt; profile-b with source 'record' and a note naming profile-a

- Verification: driver with prompt spy; the full setup wizard needs an SSO login and is not run
- Disposition: automate — AC5

