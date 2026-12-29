# Verification scenarios — analytics-health-contract

14 scenarios

| ID | Title | Priority | Layer | Covers |
|---|---|---|---|---|
| analytics-health-contract_TC_001 | Machine scope with nothing configured answers not collected | P1 | e2e_cli | AC1, AC5 |
| analytics-health-contract_TC_002 | JWT launch with analytics off answers mode none, not collected | P1 | e2e_cli | AC1, AC5 |
| analytics-health-contract_TC_003 | Session collection off on purpose answers not collected with its reason | P2 | e2e_cli | AC5 |
| analytics-health-contract_TC_004 | Session-proxy launch with a live proxy grades proxy ok | P1 | e2e_cli | AC1, AC2 |
| analytics-health-contract_TC_005 | Session-proxy launch with the proxy down grades proxy error | P2 | e2e_cli | AC2 |
| analytics-health-contract_TC_006 | A proxy that never answers still yields a bounded answer | P2 | e2e_cli | AC8 |
| analytics-health-contract_TC_007 | Local mode: a fresh send is ok, an older one is stale | P1 | e2e_cli | AC1, AC3 |
| analytics-health-contract_TC_008 | Local mode: skipped run warns; no run is not_run_yet before first due and stale after | P2 | e2e_cli | AC3 |
| analytics-health-contract_TC_009 | Local mode: a failed partial send is error in health, sync status and proxy doctor | P1 | e2e_cli | AC4 |
| analytics-health-contract_TC_010 | Local folder without sync settings is error not_installed | P2 | e2e_cli | AC4 |
| analytics-health-contract_TC_011 | Held: subscription session without consent is held warn with the consent command | P2 | e2e_cli | AC6 |
| analytics-health-contract_TC_012 | No secret or free text leaks into the result | P1 | e2e_cli | AC7 |
| analytics-health-contract_TC_013 | Contract documentation and help pointers | P2 | e2e_cli | AC9 |
| analytics-health-contract_TC_014 | Health without --json still prints the JSON result; an extra argument is rejected | P3 | e2e_cli |  |

### analytics-health-contract_TC_001 — Machine scope with nothing configured answers not collected

**Preconditions**

- isolated temporary HOME and CODEMIE_HOME
- locally built codemie CLI
- no CODEMIE_SESSION_ID, no connector hooks

1. run `codemie analytics health --json` → exit code 0 and one JSON document on stdout
2. read schema, scope, state, level, reason, signals → schema 1, scope machine, state not-collected, reason not_configured, level is not error, signals empty

- Verification: spec Contract shape and AC5; assert parsed JSON fields and exit code
- Disposition: automate — run by verification

### analytics-health-contract_TC_002 — JWT launch with analytics off answers mode none, not collected

**Preconditions**

- isolated temporary HOME and CODEMIE_HOME
- locally built codemie CLI
- CODEMIE_SESSION_ID set, CODEMIE_SESSION_ANALYTICS_OFF=jwt

1. run `codemie analytics health --json` → exit code 0
2. read the result → scope session, mode none, state not-collected, reason collection_disabled, level is not error, no signals

- Verification: spec Approach, launch source none; assert JSON fields
- Disposition: automate — run by verification

### analytics-health-contract_TC_003 — Session collection off on purpose answers not collected with its reason

**Preconditions**

- isolated temporary HOME and CODEMIE_HOME
- locally built codemie CLI
- CODEMIE_SESSION_ID set, CODEMIE_AGENT=claude

1. run with no Claude hooks connected → state not-collected, reason hooks_not_installed, level is not error, fix command present
2. connect the Claude hooks and exclude the current folder in the Claude analytics preferences, run again → state not-collected, reason project_excluded, level is not error
3. set Claude analytics preferences enabled false, run again → state not-collected, reason collection_disabled, level is not error

- Verification: spec AC5 and the top-level reason vocabulary; assert JSON fields per run
- Disposition: automate — run by verification

### analytics-health-contract_TC_004 — Session-proxy launch with a live proxy grades proxy ok

**Preconditions**

- isolated temporary HOME and CODEMIE_HOME
- locally built codemie CLI
- a local stub answers /health with the wrapper pid
- CODEMIE_SESSION_ANALYTICS_URL points at the stub, CODEMIE_WRAPPER_PID set

1. run `codemie analytics health --json` in the session → exit code 0, scope session, mode otel, state collected
2. read the signals → proxy signal level ok reason ok; otel-delivery signal level unknown reason unchecked; top level unknown (worst signal)

- Verification: spec Approach (session-proxy delivery is unknown/unchecked) and AC2 (unknown stays unknown)
- Disposition: automate — run by verification

### analytics-health-contract_TC_005 — Session-proxy launch with the proxy down grades proxy error

**Preconditions**

- isolated temporary HOME and CODEMIE_HOME
- locally built codemie CLI
- CODEMIE_SESSION_ANALYTICS_URL points at a closed local port

1. run `codemie analytics health --json` → exit code 0, mode otel
2. read the proxy signal → level error, reason down; top level error

- Verification: spec proxy vocabulary; gradeLiveness from doctor
- Disposition: automate — run by verification

### analytics-health-contract_TC_006 — A proxy that never answers still yields a bounded answer

**Preconditions**

- isolated temporary HOME and CODEMIE_HOME
- locally built codemie CLI
- CODEMIE_SESSION_ANALYTICS_URL points at a local server that accepts and never responds

1. run `codemie analytics health --json` and time it → answers within about 8 s, exit code 0, no stack trace on stderr or stdout
2. read the proxy signal → level unknown reason timeout, or level error reason down from the bounded shallow check

- Verification: spec AC8; wall-clock and stderr checks
- Disposition: automate — run by verification

### analytics-health-contract_TC_007 — Local mode: a fresh send is ok, an older one is stale

**Preconditions**

- isolated temporary HOME and CODEMIE_HOME
- locally built codemie CLI
- Claude hooks connected
- background destination is the local folder
- sync settings with a webhook and a git target

1. write a run log: webhook sent 2 h ago, git sent 30 h ago; run health at machine scope → mode local, state collected
2. read the local-sync signals → webhook target ok reason ok; git target warn reason stale

- Verification: spec AC3 (24 h + 1 h grace)
- Disposition: automate — run by verification

### analytics-health-contract_TC_008 — Local mode: skipped run warns; no run is not_run_yet before first due and stale after

**Preconditions**

- isolated temporary HOME and CODEMIE_HOME
- locally built codemie CLI
- Claude hooks connected
- local folder
- sync settings with webhook and git

1. run log: webhook last run skipped, git no run; settings file written now → webhook warn skipped; git unknown not_run_yet
2. set the settings file mtime 3 days back, run again → git warn stale

- Verification: spec AC3
- Disposition: automate — run by verification

### analytics-health-contract_TC_009 — Local mode: a failed partial send is error in health, sync status and proxy doctor

**Preconditions**

- isolated temporary HOME and CODEMIE_HOME
- locally built codemie CLI
- Claude hooks connected
- local folder
- sync settings with a webhook target

1. run log: webhook `fail export ... (sent ...)`; run health → webhook local-sync level error reason failed; top level error
2. run `codemie analytics sync status` → Webhook health line reads error (failed)
3. run `codemie proxy doctor` → the webhook delivery row is graded as an error

- Verification: spec AC4 (same level per target in doctor and sync status)
- Disposition: automate — run by verification

### analytics-health-contract_TC_010 — Local folder without sync settings is error not_installed

**Preconditions**

- isolated temporary HOME and CODEMIE_HOME
- locally built codemie CLI
- Claude hooks connected
- background destination is the local folder
- no sync settings file

1. run `codemie analytics health --json` → mode local; a local-sync signal level error reason not_installed with a fix command; top level error

- Verification: spec AC4 (parent D12)
- Disposition: automate — run by verification

### analytics-health-contract_TC_011 — Held: subscription session without consent is held warn with the consent command

**Preconditions**

- isolated temporary HOME and CODEMIE_HOME
- locally built codemie CLI
- session-proxy launch with owner and environment URL set, a local stub answering /health
- the session's evidence record is billed to a personal subscription and no work consent is stored for the folder

1. run `codemie analytics health --json` → state held, reason work_consent_required, level warn or worse, fix command is a literal codemie consent command, signals of mode otel listed

- Verification: spec AC6 and Contract shape (held)
- Disposition: automate — run by verification

### analytics-health-contract_TC_012 — No secret or free text leaks into the result

**Preconditions**

- isolated temporary HOME and CODEMIE_HOME
- locally built codemie CLI
- sentinel values in the webhook URL, git remote userinfo, CODEMIE_SESSION_ANALYTICS_KEY and owner

1. run the health command in the local-mode and session-proxy fixtures → no sentinel value appears in stdout or stderr
2. check every reason, level, signal and target value → each is in the closed vocabulary; fix commands start with `codemie `

- Verification: spec AC7; grep outputs for sentinels
- Disposition: automate — run by verification

### analytics-health-contract_TC_013 — Contract documentation and help pointers

**Preconditions**

- repository checkout
- locally built codemie CLI

1. open the docs contract page and the two linking docs → a contract document under docs/ states schema, vocabulary and the evolution rules; PROXY-AND-ANALYTICS.md and ANALYTICS-SYNC.md link it
2. run `--help` of proxy status, proxy analytics status and proxy doctor → each help text points to the contract

- Verification: spec AC9; read docs and help output
- Disposition: automate — run by verification

### analytics-health-contract_TC_014 — Health without --json still prints the JSON result; an extra argument is rejected

**Preconditions**

- isolated temporary HOME and CODEMIE_HOME already migrated by a previous codemie run
- locally built codemie CLI

1. run `codemie analytics health` without flags → exit code 0 and the same JSON shape
2. run `codemie analytics health extra` → non-zero exit with a usage error, no stack trace

- Verification: diff: command.ts option `--json` is the only output format and allowExcessArguments(false)
- Disposition: automate — run by verification

