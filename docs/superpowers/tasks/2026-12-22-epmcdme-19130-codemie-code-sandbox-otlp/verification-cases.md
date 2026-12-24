# Verification scenarios — EPMCDME-19130

13 scenarios

| ID | Title | Priority | Layer | Covers |
|---|---|---|---|---|
| EPMCDME-19130_TC_001 | Credential-less connect merges settings and starts a healthy ingest daemon | P1 | e2e_cli | AC1, Settings merged into ~/.claude/settings.json, foreign keys preserved; disconnect removes them |
| EPMCDME-19130_TC_002 | Each rejected argument combination exits 1 and writes nothing | P1 | e2e_cli | AC7 |
| EPMCDME-19130_TC_003 | Hook events and three OTLP streams reach the ingest base without identity headers | P1 | e2e_cli | AC2 |
| EPMCDME-19130_TC_004 | Connect without --project prints that nothing will be sent and collects no OTEL-only session | P1 | e2e_cli | AC4 |
| EPMCDME-19130_TC_005 | --consent yes and no are stored in the ingest record without a prompt | P2 | e2e_cli | AC5 |
| EPMCDME-19130_TC_006 | --receiver-assigns-owner is reported and sends no owner stamp | P2 | e2e_cli | AC6 |
| EPMCDME-19130_TC_007 | Classification policy comes from the ingest base and no other GET is made | P2 | e2e_cli | AC8 |
| EPMCDME-19130_TC_008 | Hooks never block a prompt, accept a new native id, and revive a dead daemon from the record | P1 | e2e_cli | AC9 |
| EPMCDME-19130_TC_009 | Every auth failure (401) is retried with backoff and data resends after recovery | P1 | e2e_cli | AC11 |
| EPMCDME-19130_TC_010 | Disconnect removes CodeMie keys and hooks and keeps foreign settings | P1 | e2e_cli | Settings merged into ~/.claude/settings.json, foreign keys preserved; disconnect removes them |
| EPMCDME-19130_TC_011 | Status, doctor and analytics status report the ingest mode | P1 | e2e_cli | AC12 |
| EPMCDME-19130_TC_012 | Two homes run two daemons with separate spools and sessions stay apart per native id | P2 | e2e_cli | AC14, AC7 isolation between simultaneous sessions |
| EPMCDME-19130_TC_013 | Session in the Claude Code and claude-agent-acp sandbox image | P3 | e2e_cli |  |

### EPMCDME-19130_TC_001 — Credential-less connect merges settings and starts a healthy ingest daemon

**Preconditions**

- isolated HOME and CODEMIE_HOME under a temp dir
- local stub ingest endpoint recording requests
- settings.json holds a foreign key and a foreign hook

1. run proxy connect --claude-otlp --yes --credential-less --ingest-url <stub> --project <id> --consent yes → exit 0, no prompt, effective-mode line printed
2. read settings.json and proxy status --json → OTLP env keys and 16 hooks merged, foreign key and hook kept, daemon healthy

- Verification: spec Arguments and Runtime contract
- Disposition: automate — run by verification

### EPMCDME-19130_TC_002 — Each rejected argument combination exits 1 and writes nothing

**Preconditions**

- isolated HOME and CODEMIE_HOME under a temp dir
- local stub ingest endpoint recording requests
- empty home

1. run connect with each invalid combination (one flag missing, no --yes, --profile, other target, userinfo or query or non-http URL, bad --consent) → exit 1 with a one-line reason each
2. list files in the home → no record, no settings.json, no daemon

- Verification: spec Arguments, last bullet
- Disposition: automate — run by verification

### EPMCDME-19130_TC_003 — Hook events and three OTLP streams reach the ingest base without identity headers

**Preconditions**

- isolated HOME and CODEMIE_HOME under a temp dir
- local stub ingest endpoint recording requests
- connected folder with --project and --consent yes

1. drive SessionStart and UserPromptSubmit hooks, then POST OTLP logs, metrics and traces to the local gateway → gateway answers 200
2. read the stub's recorded requests → one acknowledged POST per /event-hooks, /logs, /metrics, /traces; no Authorization, Cookie, owner, project or session header; non-identity headers present

- Verification: spec AC2 and Runtime contract
- Disposition: automate — run by verification

### EPMCDME-19130_TC_004 — Connect without --project prints that nothing will be sent and collects no OTEL-only session

**Preconditions**

- isolated HOME and CODEMIE_HOME under a temp dir
- local stub ingest endpoint recording requests

1. connect without --project → exit 0, mode line states project none: nothing will be sent
2. post OTLP for a session in that folder and wait several send ticks → session held, nothing reaches the stub

- Verification: spec AC4
- Disposition: automate — run by verification

### EPMCDME-19130_TC_005 — --consent yes and no are stored in the ingest record without a prompt

**Preconditions**

- isolated HOME and CODEMIE_HOME under a temp dir
- local stub ingest endpoint recording requests

1. connect with --consent yes, then with --consent no → no prompt, mode line shows the answer, record holds it

- Verification: spec AC5
- Disposition: automate — run by verification

### EPMCDME-19130_TC_006 — --receiver-assigns-owner is reported and sends no owner stamp

**Preconditions**

- isolated HOME and CODEMIE_HOME under a temp dir
- local stub ingest endpoint recording requests

1. connect with --receiver-assigns-owner → mode line shows receiver assigns the owner
2. inspect the sent requests → no owner header

- Verification: spec AC6
- Disposition: automate — run by verification

### EPMCDME-19130_TC_007 — Classification policy comes from the ingest base and no other GET is made

**Preconditions**

- isolated HOME and CODEMIE_HOME under a temp dir
- local stub ingest endpoint recording requests

1. send a tracked session and read the stub requests → GET /classification-policy on the ingest base is the only GET

- Verification: spec AC8
- Disposition: automate — run by verification

### EPMCDME-19130_TC_008 — Hooks never block a prompt, accept a new native id, and revive a dead daemon from the record

**Preconditions**

- isolated HOME and CODEMIE_HOME under a temp dir
- local stub ingest endpoint recording requests
- connected folder

1. stop the daemon, run a UserPromptSubmit hook with a native id never seen → hook exits 0, no block output
2. check the health endpoint → daemon is running again from the stored record

- Verification: spec Runtime contract, Hooks
- Disposition: automate — run by verification

### EPMCDME-19130_TC_009 — Every auth failure (401) is retried with backoff and data resends after recovery

**Preconditions**

- isolated HOME and CODEMIE_HOME under a temp dir
- local stub ingest endpoint recording requests
- stub can switch to answering 401

1. switch the stub to 401, send a session, wait several ticks → repeated attempts at tick spacing, daemon healthy, session not stopped
2. switch the stub back to 200 → each stream delivered once

- Verification: spec Response handling
- Disposition: automate — run by verification

### EPMCDME-19130_TC_010 — Disconnect removes CodeMie keys and hooks and keeps foreign settings

**Preconditions**

- isolated HOME and CODEMIE_HOME under a temp dir
- local stub ingest endpoint recording requests
- connected ingest mode

1. run proxy disconnect --claude-otlp → exit 0
2. read settings.json and the home → no CodeMie env keys or hooks, foreign key and hook kept, ingest record and daemon gone

- Verification: spec Runtime contract, Settings
- Disposition: automate — run by verification

### EPMCDME-19130_TC_011 — Status, doctor and analytics status report the ingest mode

**Preconditions**

- isolated HOME and CODEMIE_HOME under a temp dir
- local stub ingest endpoint recording requests
- connected ingest mode

1. run proxy status, proxy doctor, proxy analytics status → each reports the ingest destination, not a missing one

- Verification: spec One mode, one record, one sender
- Disposition: automate — run by verification

### EPMCDME-19130_TC_012 — Two homes run two daemons with separate spools and sessions stay apart per native id

**Preconditions**

- isolated HOME and CODEMIE_HOME under a temp dir
- local stub ingest endpoint recording requests
- a second home

1. connect in both homes and send sessions with different native ids → two healthy daemons on different ports
2. list each spool → spool under each CODEMIE_HOME, one file set per native id

- Verification: spec AC14
- Disposition: automate — run by verification

### EPMCDME-19130_TC_013 — Session in the Claude Code and claude-agent-acp sandbox image

**Preconditions**

- sandbox image with Claude Code and claude-agent-acp

1. start a real minion session after connect → Claude settings env and hooks are honoured and OTLP is sent

- Verification: spec Open risks and verification; cannot run on this machine
- Disposition: automate — run by verification

