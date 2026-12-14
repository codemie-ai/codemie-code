# Verification scenarios — EPMCDME-16953

5 scenarios

| ID | Title | Priority | Layer | Covers |
|---|---|---|---|---|
| EPMCDME-16953_TC_001 | opencode and opencode-acp env contract with base URL, inline config | P1 | e2e_cli |  |
| EPMCDME-16953_TC_002 | opencode and opencode-acp without base URL keep hooks and depth | P1 | e2e_cli |  |
| EPMCDME-16953_TC_003 | codemie-code env contract with and without base URL | P1 | e2e_cli |  |
| EPMCDME-16953_TC_004 | Over 32 KiB config goes to OPENCODE_CONFIG file for all three agents | P1 | e2e_cli |  |
| EPMCDME-16953_TC_005 | User profile hooks are merged for all three agents | P2 | e2e_cli |  |

### EPMCDME-16953_TC_001 — opencode and opencode-acp env contract with base URL, inline config

**Preconditions**

- built dist, sandboxed HOME/CODEMIE_HOME/XDG

1. run beforeRun with base URL and model → config inline, hooks and share-disable env set, no XDG redirect

- Verification: inspect env keys and OPENCODE_CONFIG_CONTENT
- Disposition: automate — run by verification

### EPMCDME-16953_TC_002 — opencode and opencode-acp without base URL keep hooks and depth

**Preconditions**

- built dist, sandboxed HOME/CODEMIE_HOME/XDG

1. run beforeRun without base URL → only experimental in config, OPENCODE_HOOKS and transcript env set

- Verification: inspect env
- Disposition: automate — run by verification

### EPMCDME-16953_TC_003 — codemie-code env contract with and without base URL

**Preconditions**

- built dist, sandboxed HOME/CODEMIE_HOME/XDG

1. run beforeRun → XDG_CONFIG_HOME always, XDG_DATA_HOME and hooks only with base URL, proxy-handled API key

- Verification: inspect env keys
- Disposition: automate — run by verification

### EPMCDME-16953_TC_004 — Over 32 KiB config goes to OPENCODE_CONFIG file for all three agents

**Preconditions**

- built dist, sandboxed HOME/CODEMIE_HOME/XDG

1. run beforeRun with 40 KiB model id → file channel holds providers, inline holds experimental depth

- Verification: read temp file keys
- Disposition: automate — run by verification

### EPMCDME-16953_TC_005 — User profile hooks are merged for all three agents

**Preconditions**

- built dist, sandboxed HOME/CODEMIE_HOME/XDG

1. run beforeRun with profile hooks → user Stop hook present in OPENCODE_HOOKS

- Verification: inspect OPENCODE_HOOKS
- Disposition: automate — run by verification

