# Verification scenarios — EPMCDME-19112

9 scenarios

| ID | Title | Priority | Layer | Covers |
|---|---|---|---|---|
| EPMCDME-19112_TC_001 | Free-text keys in skills, tools and agents become REDACTED:<FIELD> | P1 | e2e_cli | AC10 |
| EPMCDME-19112_TC_002 | Plugin-namespaced real names stay verbatim | P1 | e2e_cli | AC4 |
| EPMCDME-19112_TC_003 | Colliding free-text keys sum their counts | P2 | e2e_cli |  |
| EPMCDME-19112_TC_004 | Colliding free-text keys merge objects and concatenate arrays | P2 | e2e_cli |  |
| EPMCDME-19112_TC_005 | __proto__ and constructor keys stay own entries | P2 | e2e_cli |  |
| EPMCDME-19112_TC_006 | Free-text top-level key of tool_parameters JSON is redacted through the OTLP JSON reduction | P1 | e2e_cli | AC10 |
| EPMCDME-19112_TC_007 | Top-level free-text key of a record becomes REDACTED:KEY | P2 | e2e_cli |  |
| EPMCDME-19112_TC_008 | Identifier key length boundary and punctuation | P3 | e2e_cli |  |
| EPMCDME-19112_TC_009 | Placeholders for values under rejected keys do not embed the key | P1 | e2e_cli | AC10 |

### EPMCDME-19112_TC_001 — Free-text keys in skills, tools and agents become REDACTED:<FIELD>

**Preconditions**

- dist built at HEAD

1. reduce an agent.session.summary with a free-text key in skills, tools and agents (one upper-cased) through the built hook-event reducer → keys become REDACTED:SKILLS, REDACTED:TOOLS, REDACTED:AGENTS with counts kept, the identifier key Read is kept, and no fragment of the free text (any case) appears anywhere in the output

- Verification: node script over the dist reducers, assert on the reduced output
- Disposition: automate — run by verification

### EPMCDME-19112_TC_002 — Plugin-namespaced real names stay verbatim

**Preconditions**

- dist built at HEAD

1. reduce an agent.session.summary whose skills, tools and agents hold codemie:msgraph, superpowers:brainstorming, a/b@1.2+x, an MCP tool name and general-purpose → the three maps are returned unchanged

- Verification: node script over the dist reducers, compare maps with the input
- Disposition: automate — run by verification

### EPMCDME-19112_TC_003 — Colliding free-text keys sum their counts

**Preconditions**

- dist built at HEAD

1. reduce skills holding two different free-text keys (counts 2 and 5) and one real name → one REDACTED:SKILLS key with count 7, the real name unchanged, no key text

- Verification: node script over the dist reducers, assert on the reduced output
- Disposition: automate — run by verification

### EPMCDME-19112_TC_004 — Colliding free-text keys merge objects and concatenate arrays

**Preconditions**

- dist built at HEAD

1. reduce tools with two free-text keys holding objects and models with two free-text keys holding arrays → objects merge with numbers summed, arrays concatenate, nested free-text keys are redacted and no key text remains

- Verification: node script over the dist reducers, assert on the reduced output
- Disposition: automate — run by verification

### EPMCDME-19112_TC_005 — __proto__ and constructor keys stay own entries

**Preconditions**

- dist built at HEAD

1. reduce a JSON-parsed skills map with an own __proto__ key and a constructor key → both stay own properties of the reduced map and Object.prototype is not polluted

- Verification: node script over the dist reducers, check own properties and a clean prototype
- Disposition: automate — run by verification

### EPMCDME-19112_TC_006 — Free-text top-level key of tool_parameters JSON is redacted through the OTLP JSON reduction

**Preconditions**

- dist built at HEAD

1. reduce an OTLP JSON log record whose tool_parameters attribute holds a JSON object with a free-text key, a skill_name and prose values → the key becomes REDACTED:KEY, skill_name is kept, no key or value text remains

- Verification: node script over reduceOtlpJsonRecord, parse the inner JSON and assert
- Disposition: automate — run by verification

### EPMCDME-19112_TC_007 — Top-level free-text key of a record becomes REDACTED:KEY

**Preconditions**

- dist built at HEAD

1. reduceRecord a record with two free-text keys and a kept session_id → one REDACTED:KEY entry, session_id kept, no key text

- Verification: node script over the dist reducers, assert on the reduced output
- Disposition: automate — run by verification

### EPMCDME-19112_TC_008 — Identifier key length boundary and punctuation

**Preconditions**

- dist built at HEAD

1. reduce skills keys of 128 characters, 129 characters, a name with spaces, a Cyrillic key, a,b and an empty key → the 128-character key is kept, the other five collapse into REDACTED:SKILLS with a summed count

- Verification: node script over the dist reducers, assert on the reduced output
- Disposition: automate — run by verification

### EPMCDME-19112_TC_009 — Placeholders for values under rejected keys do not embed the key

**Preconditions**

- dist built at HEAD

1. reduce nested objects and arrays under free-text keys, a string value under a free-text key and a free-text title → no fragment of the key appears in the output and a real nested identifier key is kept

- Verification: node script over the dist reducers, search the serialised output for key fragments
- Disposition: automate — run by verification

