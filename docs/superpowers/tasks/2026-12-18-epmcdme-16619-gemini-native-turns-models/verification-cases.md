# Verification scenarios — gemini-native-turns-models

10 scenarios

| ID | Title | Priority | Layer | Covers |
|---|---|---|---|---|
| gemini-native-turns-models_TC_001 | Reported steps: native Gemini chat no longer reports one turn and no models | P1 | e2e_cli | AC5, Row 2: integration discovery -> parse -> synthesize -> analytics JSON, turns 2, both models, tokens and perModelCost unchanged |
| gemini-native-turns-models_TC_002 | Explicit --include-external always reports real turns, both models and the title | P1 | e2e_cli | AC5, AC1, AC2, Row 2: integration discovery -> parse -> synthesize -> analytics JSON, turns 2, both models, tokens and perModelCost unchanged |
| gemini-native-turns-models_TC_003 | Tokens, per-model cost, times, project, branch and provider stay as they were | P1 | e2e_cli | AC6, Row 2: integration discovery -> parse -> synthesize -> analytics JSON, turns 2, both models, tokens and perModelCost unchanged |
| gemini-native-turns-models_TC_004 | The same chat as a .jsonl file gives the same turns, models and title | P1 | e2e_cli | AC1, AC2 |
| gemini-native-turns-models_TC_005 | A chat with no Gemini replies does not break the run and reports one turn | P2 | e2e_cli | AC3 |
| gemini-native-turns-models_TC_006 | Several replies from one model give one call each | P2 | e2e_cli | AC4 |
| gemini-native-turns-models_TC_007 | Both reply type spellings count, and a reply without a model adds no model | P2 | e2e_cli |  |
| gemini-native-turns-models_TC_008 | The title skips a first prompt that has no text of its own | P2 | e2e_cli |  |
| gemini-native-turns-models_TC_009 | A native Claude session next to a Gemini one is reported as before | P2 | e2e_cli | AC7 |
| gemini-native-turns-models_TC_010 | A chat whose messages carry no timestamps still reports | P3 | e2e_cli |  |

### gemini-native-turns-models_TC_001 — Reported steps: native Gemini chat no longer reports one turn and no models

**Preconditions**

- built CLI (dist) at HEAD
- temp user home, CodeMie home and Gemini home; the machine's own homes are never read

1. create the ticket's native Gemini chat (2 user messages; gemini-2.5-pro then gemini-2.5-flash replies with tokens) as a .json file under the temp Gemini home, with the ticket's fixture script → one chat file exists under tmp/<projectHash>/chats
2. run the CLI as reported: analytics --include-external --agent gemini --export json -o out.json (bare flag) → exit code 0; a deprecation notice for the bare flag is allowed
3. read out.json and the printed summary → sessions[0].turns is 2 (not 1), sessions[0].models is [gemini-2.5-pro, gemini-2.5-flash] (not empty), the printed summary says Turns: 2

- Verification: read the exported JSON and the stdout of the built CLI; expected values from the ticket's Expected section and spec AC5
- Disposition: automate — run by verification

### gemini-native-turns-models_TC_002 — Explicit --include-external always reports real turns, both models and the title

**Preconditions**

- built CLI (dist) at HEAD
- temp user home, CodeMie home and Gemini home holding the ticket's .json chat

1. run analytics --include-external always --agent gemini --export json -o out.json → exit code 0; one session
2. read sessions[0] and meta.totals in out.json → turns 2; models is [gemini-2.5-pro, gemini-2.5-flash]; title is 'QA-BUG4 first prompt'; meta.totals.turns is 2
3. read the Models table in the printed summary → gemini-2.5-pro and gemini-2.5-flash each show 1 call

- Verification: assert the exported JSON fields and the summary table of the built CLI; spec AC1, AC2 and AC5
- Disposition: automate — run by verification

### gemini-native-turns-models_TC_003 — Tokens, per-model cost, times, project, branch and provider stay as they were

**Preconditions**

- built CLI (dist) at HEAD
- temp homes holding the ticket's .json chat

1. run analytics --include-external always --agent gemini --export json -o out.json and read sessions[0] → exit code 0
2. check tokens and perModelCost → tokens input 320, output 70, cacheRead 100, total 495; perModelCost has gemini-2.5-pro (input 120, output 30, total 155) and gemini-2.5-flash (input 200, output 40, cacheRead 100, total 340)
3. check cost → costUSD is above 0 and equals the sum of the perModelCost costUSD values (the plan accepted this form over the literal 0.0006175, because the price table moves)
4. check times, project, branch and provider → startTime 1793268000000, durationMs 70000, project 'Unknown', branch 'Unknown' (not the chat file path), provider 'native-external'

- Verification: assert the exported JSON fields of the built CLI; spec AC6 with the cost form accepted at plan approval
- Disposition: automate — run by verification

### gemini-native-turns-models_TC_004 — The same chat as a .jsonl file gives the same turns, models and title

**Preconditions**

- built CLI (dist) at HEAD
- temp homes holding the ticket's chat written as .jsonl: a header line, then one line per message

1. run analytics --include-external always --agent gemini --export json -o out.json → exit code 0; one session
2. read sessions[0] in out.json → turns 2; models is [gemini-2.5-pro, gemini-2.5-flash]; title is 'QA-BUG4 first prompt'; tokens total 495

- Verification: assert the exported JSON fields; the JSONL chat is rebuilt by the adapter into the same parsed shape (spec Behavior)
- Disposition: automate — run by verification

### gemini-native-turns-models_TC_005 — A chat with no Gemini replies does not break the run and reports one turn

**Preconditions**

- built CLI (dist) at HEAD
- temp homes holding two chats: one with a user message and no gemini message, one with messages: []

1. run analytics --include-external always --agent gemini --export json -o out.json → exit code 0; no stack trace or unhandled error in stderr
2. read the session built from the user-only chat → turns 1; models is []; title is that user prompt
3. read the session built from the messages: [] chat, if the report lists one → turns 1 and models []

- Verification: assert exit code, stderr and the exported JSON of the built CLI; spec AC3 and the floor of 1 turn
- Disposition: automate — run by verification

### gemini-native-turns-models_TC_006 — Several replies from one model give one call each

**Preconditions**

- built CLI (dist) at HEAD
- temp homes holding a chat with one user prompt and three gemini replies, all gemini-2.5-pro, each with tokens (tool round trips)

1. run analytics --include-external always --agent gemini --export json -o out.json → exit code 0; one session
2. read sessions[0].turns, sessions[0].models and the Models table in the printed summary → turns 3; models is [gemini-2.5-pro]; the table shows gemini-2.5-pro with 3 calls

- Verification: assert the exported JSON and the calls column of the summary table; spec AC4 and the risk note that one prompt can draw several replies
- Disposition: automate — run by verification

### gemini-native-turns-models_TC_007 — Both reply type spellings count, and a reply without a model adds no model

**Preconditions**

- built CLI (dist) at HEAD
- temp homes holding a chat with: user, gemini reply with model gemini-2.5-pro, assistant-type reply with model gemini-2.5-flash, gemini reply with no model field

1. run analytics --include-external always --agent gemini --export json -o out.json → exit code 0; one session
2. read sessions[0].turns and sessions[0].models → turns 3 (all three replies count); models is [gemini-2.5-pro, gemini-2.5-flash] with no empty or placeholder entry for the reply without a model

- Verification: assert the exported JSON; spec Behavior (turns from type gemini or assistant; a message without model adds no entry)
- Disposition: automate — run by verification

### gemini-native-turns-models_TC_008 — The title skips a first prompt that has no text of its own

**Preconditions**

- built CLI (dist) at HEAD
- temp homes holding a chat whose first user message is only a session_context block, whose second user message has array content with the text 'real prompt text', followed by one gemini reply

1. run analytics --include-external always --agent gemini --export json -o out.json → exit code 0; one session
2. read sessions[0].title → title is 'real prompt text' (the first user message that yields text, with the session_context block not used as the title)

- Verification: assert the exported JSON; spec Behavior (title is the first user message that yields non-empty text)
- Disposition: automate — run by verification

### gemini-native-turns-models_TC_009 — A native Claude session next to a Gemini one is reported as before

**Preconditions**

- built CLI (dist) at HEAD
- temp homes holding the ticket's Gemini chat and one native Claude session with a user prompt and two assistant replies of claude-sonnet-4-6

1. run analytics --include-external always --export json -o out.json (no --agent filter) → exit code 0; two sessions, one per agent
2. read the Claude session → turns 2 (one per assistant message); models is [claude-sonnet-4-6]; title is the Claude prompt
3. read the Gemini session → turns 2 and models [gemini-2.5-pro, gemini-2.5-flash]: the Gemini branch does not change the Claude result

- Verification: assert the exported JSON for both agents; spec AC7 (Claude output unchanged). Codex, Pi and Agy are covered by their existing unit tests in the unit gate
- Disposition: automate — run by verification

### gemini-native-turns-models_TC_010 — A chat whose messages carry no timestamps still reports

**Preconditions**

- built CLI (dist) at HEAD
- temp homes holding a chat with the header startTime and lastUpdated, and messages that have no timestamp field (2 user, 2 gemini with models and tokens)

1. run analytics --include-external always --agent gemini --export json -o out.json → exit code 0; one session
2. read sessions[0] → turns 2 and both models; startTime is a positive finite number and durationMs a finite number of 0 or more (descriptor times as the fallback; spec Times)

- Verification: assert the exported JSON; spec Behavior (times come from message timestamps with descriptor times as fallback)
- Disposition: automate — run by verification

