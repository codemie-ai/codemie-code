# Verification scenarios — EPMCDME-18529

12 scenarios

| ID | Title | Priority | Layer | Covers |
|---|---|---|---|---|
| EPMCDME-18529_TC_001 | Unknown ses_ id on codemie-code exits 1 with no help and no new session | P1 | e2e_cli | AC3 |
| EPMCDME-18529_TC_002 | Unknown banner-style id on codemie-code exits 1 with the not-found message | P1 | e2e_cli | AC3 |
| EPMCDME-18529_TC_003 | --resume with an empty value keeps its existing error | P2 | e2e_cli | AC5 |
| EPMCDME-18529_TC_004 | Banner id with several ses_ ids resolves to the one with the latest storage time | P1 | e2e_cli | AC1 |
| EPMCDME-18529_TC_005 | Banner id with single id, no storage times, and equal times resolves deterministically | P2 | e2e_cli | AC1 |
| EPMCDME-18529_TC_006 | ses_ id forms: own record, storage-only, external-resume record | P1 | e2e_cli | AC2 |
| EPMCDME-18529_TC_007 | Failure messages (b) no recorded ses_ id and (c) unreadable storage, plus other-agent record and invalid candidate | P1 | e2e_cli | AC3 |
| EPMCDME-18529_TC_008 | codemie-code launch argv for --resume ses_ is never --resume | P1 | e2e_cli | AC2 |
| EPMCDME-18529_TC_009 | opencode-acp keeps today's behaviour | P2 | e2e_cli | AC6 |
| EPMCDME-18529_TC_010 | Plain --session on codemie-code is untouched by the resolver | P2 | e2e_cli | AC6 |
| EPMCDME-18529_TC_011 | Real finished session resumes in the TUI by banner id and by ses_ id | P1 | e2e_cli | AC1, AC2 |
| EPMCDME-18529_TC_012 | codemie-opencode --resume with banner id and ses_ id | P2 | e2e_cli | AC1, AC2 |

### EPMCDME-18529_TC_001 — Unknown ses_ id on codemie-code exits 1 with no help and no new session

**Preconditions**

- dist built at HEAD
- temp fixtures only, no writes to real sessions

1. run codemie-code --profile <profile-name> --resume ses_doesNotExist999 → exit 1, message No session found for id, no OpenCode help
2. count session files before and after → unchanged

- Verification: exit code, stderr text, session file count
- Disposition: automate — runs locally without a model

### EPMCDME-18529_TC_002 — Unknown banner-style id on codemie-code exits 1 with the not-found message

**Preconditions**

- dist built at HEAD
- temp fixtures only, no writes to real sessions

1. run codemie-code --profile <profile-name> --resume 00000000-0000-0000-0000-000000000000 → exit 1, No session found for id <id>
2. repeat with --task hi → same

- Verification: exit code and stderr
- Disposition: automate — runs locally without a model

### EPMCDME-18529_TC_003 — --resume with an empty value keeps its existing error

**Preconditions**

- dist built at HEAD
- temp fixtures only, no writes to real sessions

1. run codemie-code --resume with an empty string → message --resume requires a session id

- Verification: stderr text
- Disposition: automate — runs locally without a model

### EPMCDME-18529_TC_004 — Banner id with several ses_ ids resolves to the one with the latest storage time

**Preconditions**

- dist built at HEAD
- temp fixtures only, no writes to real sessions

1. fixture record: conversationId ses_OLD listed last, ses_NEW newer in storage; resolve for codemie-code and opencode → ses_NEW chosen, owned

- Verification: resolver result from built dist with temp record and sqlite fixtures
- Disposition: automate — runs locally without a model

### EPMCDME-18529_TC_005 — Banner id with single id, no storage times, and equal times resolves deterministically

**Preconditions**

- dist built at HEAD
- temp fixtures only, no writes to real sessions

1. single candidate with storage absent → that id
2. no times → conversationId
3. equal times → conversationId

- Verification: resolver result for both agents
- Disposition: automate — runs locally without a model

### EPMCDME-18529_TC_006 — ses_ id forms: own record, storage-only, external-resume record

**Preconditions**

- dist built at HEAD
- temp fixtures only, no writes to real sessions

1. own record hit with unreadable storage → owned, id resolved
2. id only in storage → known, not owned
3. external-resume record → not owned, id resolved

- Verification: resolver result for both agents
- Disposition: automate — runs locally without a model

### EPMCDME-18529_TC_007 — Failure messages (b) no recorded ses_ id and (c) unreadable storage, plus other-agent record and invalid candidate

**Preconditions**

- dist built at HEAD
- temp fixtures only, no writes to real sessions

1. record without sync block or with invalid ses_ shape → message (b)
2. corrupt opencode.db and unknown ses_ id → message (c) naming path and reason
3. record of another agent → No session found

- Verification: failure text for both agents
- Disposition: automate — runs locally without a model

### EPMCDME-18529_TC_008 — codemie-code launch argv for --resume ses_ is never --resume

**Preconditions**

- dist built at HEAD
- temp fixtures only, no writes to real sessions

1. enrichArgs with bare --resume ses_abc → -s ses_abc
2. with --task or bare message → run --session ses_abc hello

- Verification: returned argv
- Disposition: automate — runs locally without a model

### EPMCDME-18529_TC_009 — opencode-acp keeps today's behaviour

**Preconditions**

- dist built at HEAD
- temp fixtures only, no writes to real sessions

1. call resolveResumeOwnership on opencode-acp → supported false

- Verification: returned value
- Disposition: automate — runs locally without a model

### EPMCDME-18529_TC_010 — Plain --session on codemie-code is untouched by the resolver

**Preconditions**

- dist built at HEAD
- temp fixtures only, no writes to real sessions

1. run codemie-code --session ses_unknownZZ --task hi → OpenCode's own NotFoundError, no codemie not-found message

- Verification: stderr text
- Disposition: automate — runs locally without a model

### EPMCDME-18529_TC_011 — Real finished session resumes in the TUI by banner id and by ses_ id

**Preconditions**

- dist built at HEAD
- temp fixtures only, no writes to real sessions

1. finish a codemie-code run, copy banner id, run codemie-code --profile <profile-name> --resume <banner id> → TUI opens the same OpenCode session, no help text
2. run --resume <ses_ id> and with --task hi → same session continues

- Verification: human observation of TUI and live model
- Disposition: manual-human — needs an interactive TUI and a live model session

### EPMCDME-18529_TC_012 — codemie-opencode --resume with banner id and ses_ id

**Preconditions**

- dist built at HEAD
- temp fixtures only, no writes to real sessions

1. run codemie-code-opencode --resume <banner id> → resumes the OpenCode session

- Verification: human observation
- Disposition: manual-human — OpenCode CLI is not installed on this machine

