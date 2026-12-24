# Verification scenarios — EPMCDME-18383

13 scenarios

| ID | Title | Priority | Layer | Covers |
|---|---|---|---|---|
| EPMCDME-18383_TC_001 | Named SSO profile launch refreshes skills from that profile's backend | P1 | e2e_cli | AC1 |
| EPMCDME-18383_TC_002 | JWT profile launch refreshes skills with the JWT token | P1 | e2e_cli | AC2 |
| EPMCDME-18383_TC_003 | --jwt-token wins over a profile's custom token variable | P1 | e2e_cli | AC3 |
| EPMCDME-18383_TC_004 | Without --jwt-token the custom token variable is used | P2 | e2e_cli | AC3 |
| EPMCDME-18383_TC_005 | JWT launch on a non-CodeMie provider skips the sync | P2 | e2e_cli | AC2 |
| EPMCDME-18383_TC_006 | Non-JWT launch on another provider syncs with the stored SSO login | P2 | e2e_cli | AC2 |
| EPMCDME-18383_TC_007 | Missing login leaves the launch and skill files as they were, silently | P1 | e2e_cli | AC4 |
| EPMCDME-18383_TC_008 | skills setup uses the named profile, else the active one | P1 | e2e_cli | AC5 |
| EPMCDME-18383_TC_009 | assistants setup uses the named profile, else the active one | P2 | e2e_cli | AC5 |
| EPMCDME-18383_TC_010 | proxy start syncs with the profile it runs for | P1 | e2e_cli | AC6 |
| EPMCDME-18383_TC_011 | proxy restart syncs with the profile it runs for | P2 | e2e_cli | AC6 |
| EPMCDME-18383_TC_012 | proxy connect syncs with the profile it runs for | P2 | e2e_cli | AC6 |
| EPMCDME-18383_TC_013 | Headless launch still does not sync | P3 | e2e_cli |  |

### EPMCDME-18383_TC_001 — Named SSO profile launch refreshes skills from that profile's backend

**Preconditions**

- throwaway home with fake profiles
- two local stub backends: the active profile's and the named one's
- a skill registered for Claude Code
- active profile differs from the launch profile, both signed in

1. launch Claude Code interactively (stand-in agent binary) with the named SSO profile → the skill file holds the named backend's content, fetched with the named login
2. inspect the active profile's backend → it received no skill request: the reported symptom is gone

- Verification: stub request log and skill file content
- Disposition: automate — run by verification

### EPMCDME-18383_TC_002 — JWT profile launch refreshes skills with the JWT token

**Preconditions**

- throwaway home with fake profiles
- two local stub backends: the active profile's and the named one's
- a skill registered for Claude Code
- JWT profile on a CodeMie platform provider, token in the environment

1. launch Claude Code interactively (stand-in agent binary) with the JWT profile → the skill is fetched from the profile base URL with the JWT bearer token and rewritten

- Verification: stub request log and skill file content
- Disposition: automate — run by verification

### EPMCDME-18383_TC_003 — --jwt-token wins over a profile's custom token variable

**Preconditions**

- throwaway home with fake profiles
- two local stub backends: the active profile's and the named one's
- a skill registered for Claude Code
- profile with a custom token variable holding another token

1. launch Claude Code interactively (stand-in agent binary) with --jwt-token → the skill request carries the flag's token
2. compare the saved profile → it is unchanged

- Verification: stub request log and saved profile comparison
- Disposition: automate — run by verification

### EPMCDME-18383_TC_004 — Without --jwt-token the custom token variable is used

**Preconditions**

- throwaway home with fake profiles
- two local stub backends: the active profile's and the named one's
- a skill registered for Claude Code
- profile with a custom token variable

1. launch Claude Code interactively (stand-in agent binary) without the flag → the skill request carries the custom variable's token

- Verification: stub request log
- Disposition: automate — run by verification

### EPMCDME-18383_TC_005 — JWT launch on a non-CodeMie provider skips the sync

**Preconditions**

- throwaway home with fake profiles
- two local stub backends: the active profile's and the named one's
- a skill registered for Claude Code
- LiteLLM profile

1. launch Claude Code interactively (stand-in agent binary) with --jwt-token on the LiteLLM profile → no skill request, skill file unchanged, debug line about the skip

- Verification: stub request log, skill file and debug log
- Disposition: automate — run by verification

### EPMCDME-18383_TC_006 — Non-JWT launch on another provider syncs with the stored SSO login

**Preconditions**

- throwaway home with fake profiles
- two local stub backends: the active profile's and the named one's
- a skill registered for Claude Code
- anthropic-subscription profile with a stored CodeMie login

1. launch Claude Code interactively (stand-in agent binary) with that profile → the skill is refreshed with the stored login

- Verification: stub request log and skill file content
- Disposition: automate — run by verification

### EPMCDME-18383_TC_007 — Missing login leaves the launch and skill files as they were, silently

**Preconditions**

- throwaway home with fake profiles
- two local stub backends: the active profile's and the named one's
- a skill registered for Claude Code
- named SSO profile with no stored login

1. launch Claude Code interactively (stand-in agent binary) with that profile → the agent runs and exits 0 with no prompt, spinner or sync status lines
2. inspect the skill file and both backends → file unchanged; no skill request

- Verification: terminal output, exit code, stub log, skill file
- Disposition: automate — run by verification

### EPMCDME-18383_TC_008 — skills setup uses the named profile, else the active one

**Preconditions**

- throwaway home with fake profiles
- two local stub backends: the active profile's and the named one's
- a skill registered for Claude Code

1. run skills setup non-interactively with --profile naming the other profile → requests go to the named backend only
2. run it again without --profile → requests go to the active backend only

- Verification: stub request log
- Disposition: automate — run by verification

### EPMCDME-18383_TC_009 — assistants setup uses the named profile, else the active one

**Preconditions**

- throwaway home with fake profiles
- two local stub backends: the active profile's and the named one's
- a skill registered for Claude Code

1. run assistants setup non-interactively with --profile naming the other profile → requests go to the named backend only
2. run it again without --profile → requests go to the active backend only

- Verification: stub request log
- Disposition: automate — run by verification

### EPMCDME-18383_TC_010 — proxy start syncs with the profile it runs for

**Preconditions**

- throwaway home with fake profiles
- two local stub backends: the active profile's and the named one's
- a skill registered for Claude Code

1. run proxy start with --profile naming the other profile → the skill file holds the named backend's content

- Verification: stub request log and skill file content
- Disposition: automate — run by verification

### EPMCDME-18383_TC_011 — proxy restart syncs with the profile it runs for

**Preconditions**

- throwaway home with fake profiles
- two local stub backends: the active profile's and the named one's
- a skill registered for Claude Code
- proxy running

1. run proxy restart with --profile naming the other profile → the skill file holds the named backend's content

- Verification: stub request log and skill file content
- Disposition: automate — run by verification

### EPMCDME-18383_TC_012 — proxy connect syncs with the profile it runs for

**Preconditions**

- throwaway home with fake profiles
- two local stub backends: the active profile's and the named one's
- a skill registered for Claude Code

1. run proxy connect for Codex desktop with --profile naming the other profile → the skill file holds the named backend's content

- Verification: stub request log and skill file content
- Disposition: automate — run by verification

### EPMCDME-18383_TC_013 — Headless launch still does not sync

**Preconditions**

- throwaway home with fake profiles
- two local stub backends: the active profile's and the named one's
- a skill registered for Claude Code

1. launch Claude Code with --task → no skill request and the skill file is unchanged

- Verification: stub request log; spec section Non-goals
- Disposition: automate — run by verification

