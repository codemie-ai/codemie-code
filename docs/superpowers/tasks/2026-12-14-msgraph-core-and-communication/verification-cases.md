# Verification scenarios — EPMCDME-19073

15 scenarios

| ID | Title | Priority | Layer | Covers |
|---|---|---|---|---|
| EPMCDME-19073_TC_001 | codemie msgraph --help and mail --help list groups and commands | P1 | e2e_cli | AC1 |
| EPMCDME-19073_TC_002 | graph get refuses unsafe paths with exit 1 and no request | P1 | e2e_cli | AC13, AC24 |
| EPMCDME-19073_TC_003 | me --json has stable shape, unknown --fields exits 1, graph get prints raw JSON; cache without client_id works | P2 | e2e_cli | AC3, AC9, AC10 |
| EPMCDME-19073_TC_004 | no or partial token cache with prompts disabled exits 2 not_signed_in, no request | P1 | e2e_cli | AC5, AC6 |
| EPMCDME-19073_TC_005 | token without Mail.Read exits 2 scope_not_granted naming the scope and an admin | P1 | e2e_cli | AC7 |
| EPMCDME-19073_TC_006 | unconfirmed writes print a dry run and send nothing; invalid input exits 1 before any request; --ai adds disclosure | P1 | e2e_cli | AC16, AC18, AC19 |
| EPMCDME-19073_TC_007 | mail send --yes under CODEMIE_NO_PROMPTS exits 3 with no request; draft works | P1 | e2e_cli | AC17 |
| EPMCDME-19073_TC_008 | send answered 503 is sent once and reports outcome_unknown with Sent Items hint | P1 | e2e_cli | AC21, AC26 |
| EPMCDME-19073_TC_009 | 429 retried after Retry-After, persistent 503 read retried 3 times, over-budget wait fails at once stating the wait | P2 | e2e_cli | AC20, AC27 |
| EPMCDME-19073_TC_010 | search keeps hits of the other kind when one fails, errors reported, exit 0 | P2 | e2e_cli | AC12 |
| EPMCDME-19073_TC_011 | calendar respond dry run sends nothing; --yes posts accept once | P1 | e2e_cli | AC14 |
| EPMCDME-19073_TC_012 | mail read --thread oldest first, new text only, auth verdict; --full keeps quotes | P1 | e2e_cli | AC11 |
| EPMCDME-19073_TC_013 | forged --page token exits 1 invalid_input, no request | P2 | e2e_cli | AC25 |
| EPMCDME-19073_TC_014 | non-loopback CODEMIE_MSGRAPH_TEST_GRAPH refused, token not in output or argv | P2 | e2e_cli | AC22, AC23 |
| EPMCDME-19073_TC_015 | meetings transcript names the missing scope; unmatched meeting explains external organiser | P2 | e2e_cli | AC15 |

### EPMCDME-19073_TC_001 — codemie msgraph --help and mail --help list groups and commands

**Preconditions**

- built dist/
- fake Graph on loopback
- temp HOME with fake token cache

1. run the codemie msgraph command(s) against the fake Graph → codemie msgraph --help and mail --help list groups and commands

- Verification: assert exit code, output and recorded fake-Graph requests (spec acceptance criteria AC1)
- Disposition: automate — run by verification

### EPMCDME-19073_TC_002 — graph get refuses unsafe paths with exit 1 and no request

**Preconditions**

- built dist/
- fake Graph on loopback
- temp HOME with fake token cache

1. run the codemie msgraph command(s) against the fake Graph → graph get refuses unsafe paths with exit 1 and no request

- Verification: assert exit code, output and recorded fake-Graph requests (spec acceptance criteria AC13, AC24)
- Disposition: automate — run by verification

### EPMCDME-19073_TC_003 — me --json has stable shape, unknown --fields exits 1, graph get prints raw JSON; cache without client_id works

**Preconditions**

- built dist/
- fake Graph on loopback
- temp HOME with fake token cache

1. run the codemie msgraph command(s) against the fake Graph → me --json has stable shape, unknown --fields exits 1, graph get prints raw JSON; cache without client_id works

- Verification: assert exit code, output and recorded fake-Graph requests (spec acceptance criteria AC3, AC9, AC10)
- Disposition: automate — run by verification

### EPMCDME-19073_TC_004 — no or partial token cache with prompts disabled exits 2 not_signed_in, no request

**Preconditions**

- built dist/
- fake Graph on loopback
- temp HOME with fake token cache

1. run the codemie msgraph command(s) against the fake Graph → no or partial token cache with prompts disabled exits 2 not_signed_in, no request

- Verification: assert exit code, output and recorded fake-Graph requests (spec acceptance criteria AC5, AC6)
- Disposition: automate — run by verification

### EPMCDME-19073_TC_005 — token without Mail.Read exits 2 scope_not_granted naming the scope and an admin

**Preconditions**

- built dist/
- fake Graph on loopback
- temp HOME with fake token cache

1. run the codemie msgraph command(s) against the fake Graph → token without Mail.Read exits 2 scope_not_granted naming the scope and an admin

- Verification: assert exit code, output and recorded fake-Graph requests (spec acceptance criteria AC7)
- Disposition: automate — run by verification

### EPMCDME-19073_TC_006 — unconfirmed writes print a dry run and send nothing; invalid input exits 1 before any request; --ai adds disclosure

**Preconditions**

- built dist/
- fake Graph on loopback
- temp HOME with fake token cache

1. run the codemie msgraph command(s) against the fake Graph → unconfirmed writes print a dry run and send nothing; invalid input exits 1 before any request; --ai adds disclosure

- Verification: assert exit code, output and recorded fake-Graph requests (spec acceptance criteria AC16, AC18, AC19)
- Disposition: automate — run by verification

### EPMCDME-19073_TC_007 — mail send --yes under CODEMIE_NO_PROMPTS exits 3 with no request; draft works

**Preconditions**

- built dist/
- fake Graph on loopback
- temp HOME with fake token cache

1. run the codemie msgraph command(s) against the fake Graph → mail send --yes under CODEMIE_NO_PROMPTS exits 3 with no request; draft works

- Verification: assert exit code, output and recorded fake-Graph requests (spec acceptance criteria AC17)
- Disposition: automate — run by verification

### EPMCDME-19073_TC_008 — send answered 503 is sent once and reports outcome_unknown with Sent Items hint

**Preconditions**

- built dist/
- fake Graph on loopback
- temp HOME with fake token cache

1. run the codemie msgraph command(s) against the fake Graph → send answered 503 is sent once and reports outcome_unknown with Sent Items hint

- Verification: assert exit code, output and recorded fake-Graph requests (spec acceptance criteria AC21, AC26)
- Disposition: automate — run by verification

### EPMCDME-19073_TC_009 — 429 retried after Retry-After, persistent 503 read retried 3 times, over-budget wait fails at once stating the wait

**Preconditions**

- built dist/
- fake Graph on loopback
- temp HOME with fake token cache

1. run the codemie msgraph command(s) against the fake Graph → 429 retried after Retry-After, persistent 503 read retried 3 times, over-budget wait fails at once stating the wait

- Verification: assert exit code, output and recorded fake-Graph requests (spec acceptance criteria AC20, AC27)
- Disposition: automate — run by verification

### EPMCDME-19073_TC_010 — search keeps hits of the other kind when one fails, errors reported, exit 0

**Preconditions**

- built dist/
- fake Graph on loopback
- temp HOME with fake token cache

1. run the codemie msgraph command(s) against the fake Graph → search keeps hits of the other kind when one fails, errors reported, exit 0

- Verification: assert exit code, output and recorded fake-Graph requests (spec acceptance criteria AC12)
- Disposition: automate — run by verification

### EPMCDME-19073_TC_011 — calendar respond dry run sends nothing; --yes posts accept once

**Preconditions**

- built dist/
- fake Graph on loopback
- temp HOME with fake token cache

1. run the codemie msgraph command(s) against the fake Graph → calendar respond dry run sends nothing; --yes posts accept once

- Verification: assert exit code, output and recorded fake-Graph requests (spec acceptance criteria AC14)
- Disposition: automate — run by verification

### EPMCDME-19073_TC_012 — mail read --thread oldest first, new text only, auth verdict; --full keeps quotes

**Preconditions**

- built dist/
- fake Graph on loopback
- temp HOME with fake token cache

1. run the codemie msgraph command(s) against the fake Graph → mail read --thread oldest first, new text only, auth verdict; --full keeps quotes

- Verification: assert exit code, output and recorded fake-Graph requests (spec acceptance criteria AC11)
- Disposition: automate — run by verification

### EPMCDME-19073_TC_013 — forged --page token exits 1 invalid_input, no request

**Preconditions**

- built dist/
- fake Graph on loopback
- temp HOME with fake token cache

1. run the codemie msgraph command(s) against the fake Graph → forged --page token exits 1 invalid_input, no request

- Verification: assert exit code, output and recorded fake-Graph requests (spec acceptance criteria AC25)
- Disposition: automate — run by verification

### EPMCDME-19073_TC_014 — non-loopback CODEMIE_MSGRAPH_TEST_GRAPH refused, token not in output or argv

**Preconditions**

- built dist/
- fake Graph on loopback
- temp HOME with fake token cache

1. run the codemie msgraph command(s) against the fake Graph → non-loopback CODEMIE_MSGRAPH_TEST_GRAPH refused, token not in output or argv

- Verification: assert exit code, output and recorded fake-Graph requests (spec acceptance criteria AC22, AC23)
- Disposition: automate — run by verification

### EPMCDME-19073_TC_015 — meetings transcript names the missing scope; unmatched meeting explains external organiser

**Preconditions**

- built dist/
- fake Graph on loopback
- temp HOME with fake token cache

1. run the codemie msgraph command(s) against the fake Graph → meetings transcript names the missing scope; unmatched meeting explains external organiser

- Verification: assert exit code, output and recorded fake-Graph requests (spec acceptance criteria AC15)
- Disposition: automate — run by verification

