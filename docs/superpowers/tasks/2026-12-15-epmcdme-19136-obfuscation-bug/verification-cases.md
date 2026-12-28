# Verification scenarios — obfuscation-bug

14 scenarios

| ID | Title | Priority | Layer | Covers |
|---|---|---|---|---|
| obfuscation-bug_TC_001 | Reported steps: a reduced session's native logs and traces never sit unreduced where an older CLI reads | P1 | e2e_api | AC10, PLAN-AC1 |
| obfuscation-bug_TC_002 | Native JSON telemetry that arrives before the session's hook is held where older CLIs do not read, then released reduced | P1 | e2e_api | AC10, PLAN-AC2 |
| obfuscation-bug_TC_003 | Protobuf native telemetry of a reduced or undecided session is dropped, never stored as a stream file | P1 | e2e_api | AC10, PLAN-AC2 |
| obfuscation-bug_TC_004 | Hooks decided off: native telemetry is stored as it is, at once, and held data is released as it is | P1 | e2e_api | PLAN-AC2, PLAN-AC5 |
| obfuscation-bug_TC_005 | A status rewritten by an older CLI (reduction and reductionScanned dropped) still yields reduction on | P1 | e2e_api | AC10, PLAN-AC3 |
| obfuscation-bug_TC_006 | Order is kept: held records are released before records that arrive after the decision | P2 | e2e_api | PLAN-AC2 |
| obfuscation-bug_TC_007 | A session whose decision never arrives settles at the bounded hold: reduced when reduction is on, then swept | P2 | e2e_api | PLAN-AC4 |
| obfuscation-bug_TC_008 | A session whose decision never arrives and reduction is off settles as is | P2 | e2e_api | PLAN-AC4 |
| obfuscation-bug_TC_009 | Local-folder move: held telemetry of a reduced session reaches the analytics folder reduced and nothing raw is left | P1 | e2e_api | AC10, PLAN-AC2 |
| obfuscation-bug_TC_010 | One export naming two sessions is split: each session's records follow that session's own decision | P2 | e2e_api | AC10, PLAN-AC2 |
| obfuscation-bug_TC_011 | Shared proxy spool (otlp-spool root): an older CLI's status rewrite and old-suffix reading, with project-bound hooks | P1 | e2e_cli | AC10, PLAN-AC1, PLAN-AC3 |
| obfuscation-bug_TC_012 | A held file that cannot be removed after its data was appended is emptied: duplicates never, loss never | P3 | e2e_cli | PLAN-AC2 |
| obfuscation-bug_TC_013 | Held telemetry is capped per session while undecided | P3 | e2e_cli | PLAN-AC4 |
| obfuscation-bug_TC_014 | The forwarder tick settles held telemetry of a hookless session in the shared spool | P2 | e2e_cli | PLAN-AC4 |

### obfuscation-bug_TC_001 — Reported steps: a reduced session's native logs and traces never sit unreduced where an older CLI reads

**Preconditions**

- local proxy daemon (--mode local) running on an isolated temporary CodeMie home, no upstream
- analytics sync setting admits all sessions

1. send a hook batch for a session whose hook stamped analytics_reduction → accepted (202); the reduction marker file exists beside the status
2. send native JSON logs and traces exports whose records carry command text → accepted (200)
3. read every file an older CLI would read for the session (stream files by the old suffix names) → command text is absent; records are reduced placeholders; no .held file remains

- Verification: list the spool directory by the pre-fix suffix set and grep every matching file for the command-text marker; the marker must not occur anywhere under the isolated home
- Disposition: automate — run by verification

### obfuscation-bug_TC_002 — Native JSON telemetry that arrives before the session's hook is held where older CLIs do not read, then released reduced

**Preconditions**

- local proxy daemon (--mode local) running on an isolated temporary CodeMie home, no upstream
- analytics sync setting admits all sessions

1. send a native JSON logs export with command text for a session that has no hook yet → accepted (200); only <id>.otel_logs.ndjson.held exists; no <id>.otel_logs.ndjson
2. list the session by the old suffix names and read its old-named stream files → nothing to read; the old-suffix listing holds no stream file with the command text
3. send the reduced hook batch → held file is gone; <id>.otel_logs.ndjson holds the reduced record; the command text is nowhere under the home

- Verification: directory listings before and after the hook, old-suffix reader, grep for the marker
- Disposition: automate — run by verification

### obfuscation-bug_TC_003 — Protobuf native telemetry of a reduced or undecided session is dropped, never stored as a stream file

**Preconditions**

- local proxy daemon (--mode local) running on an isolated temporary CodeMie home, no upstream
- analytics sync setting admits all sessions

1. send protobuf traces whose bytes carry the session id and command text before any hook → accepted (200); only <id>.otel_traces.bin.held exists
2. send the reduced hook batch → held protobuf is removed; no <id>.otel_traces.bin exists
3. send another protobuf export after the decision → accepted (200); nothing stored as .bin or .held

- Verification: directory listings and byte grep for the marker across the home
- Disposition: automate — run by verification

### obfuscation-bug_TC_004 — Hooks decided off: native telemetry is stored as it is, at once, and held data is released as it is

**Preconditions**

- local proxy daemon (--mode local) running on an isolated temporary CodeMie home, no upstream
- analytics sync setting admits all sessions

1. send a native JSON export before any hook → held in .held
2. send a hook batch without a reduction stamp → accepted; the held export is released to <id>.otel_logs.ndjson unchanged; no reduction marker
3. send a JSON export and a protobuf export after the hook → both are in their stream files immediately after the response, no .held, content unchanged

- Verification: compare stored bytes to sent bytes; check no marker file and that no held file exists after the responses
- Disposition: automate — run by verification

### obfuscation-bug_TC_005 — A status rewritten by an older CLI (reduction and reductionScanned dropped) still yields reduction on

**Preconditions**

- local proxy daemon (--mode local) running on an isolated temporary CodeMie home, no upstream
- analytics sync setting admits all sessions

1. send a reduced hook batch, then rewrite the .status file through an allowlist that drops reduction and reductionScanned and keeps projectScanned → status file no longer says reduction; the .reduction marker is untouched
2. send a JSON export with command text and a protobuf export → JSON stored reduced, protobuf dropped; nothing stored as is
3. read the old-suffix stream files → no command text

- Verification: simulated old CLI status rewrite, then intake and grep; a real 0.17.5-0.17.7 install is not available
- Disposition: automate — run by verification

### obfuscation-bug_TC_006 — Order is kept: held records are released before records that arrive after the decision

**Preconditions**

- local proxy daemon (--mode local) running on an isolated temporary CodeMie home, no upstream
- analytics sync setting admits all sessions

1. send a native JSON export E1 before the hook, then the reduced hook, then export E2 → accepted
2. read <id>.otel_logs.ndjson → E1 precedes E2, both reduced, each exactly once

- Verification: line order and count of the stored stream file
- Disposition: automate — run by verification

### obfuscation-bug_TC_007 — A session whose decision never arrives settles at the bounded hold: reduced when reduction is on, then swept

**Preconditions**

- local proxy daemon (--mode local) running on an isolated temporary CodeMie home, no upstream
- analytics sync setting admits all sessions
- global prompt reduction on; short held-retention, sweep and abandoned-grace intervals

1. send native JSON and protobuf exports for a session that never gets a hook → held, nothing in stream file names
2. wait past the held retention → the held JSON is released reduced (fail-closed), the held protobuf dropped; the command text never appears
3. wait past the abandoned grace → the session's files, held files and marker are all removed

- Verification: poll the spool directory at 200 ms, record every state seen, grep for the marker; final listing empty for the session
- Disposition: automate — run by verification

### obfuscation-bug_TC_008 — A session whose decision never arrives and reduction is off settles as is

**Preconditions**

- local proxy daemon (--mode local) running on an isolated temporary CodeMie home, no upstream
- analytics sync setting admits all sessions
- global prompt reduction off; short intervals

1. send a native JSON export for a session that never gets a hook → held
2. wait past the held retention → the export reaches the stream file unchanged and the held file is gone

- Verification: poll the spool directory; compare content to what was sent
- Disposition: automate — run by verification

### obfuscation-bug_TC_009 — Local-folder move: held telemetry of a reduced session reaches the analytics folder reduced and nothing raw is left

**Preconditions**

- local proxy daemon (--mode local) running on an isolated temporary CodeMie home, no upstream
- analytics sync setting admits all sessions
- short grace intervals

1. send a native JSON export before the hook, then a reduced hook and a session-end hook → accepted
2. wait for the sweep to move the session → analytics/sessions holds the session streams reduced
3. grep the whole isolated home for the command text → absent

- Verification: recursive grep of the isolated home plus listing of analytics/sessions
- Disposition: automate — run by verification

### obfuscation-bug_TC_010 — One export naming two sessions is split: each session's records follow that session's own decision

**Preconditions**

- local proxy daemon (--mode local) running on an isolated temporary CodeMie home, no upstream
- analytics sync setting admits all sessions

1. reduce-stamp session A and hook session B without a stamp, leave session C without hook → accepted
2. send one JSON export holding records of A, B and C → A stored reduced, B stored as is, C held

- Verification: inspect each session's files after the single export
- Disposition: automate — run by verification

### obfuscation-bug_TC_011 — Shared proxy spool (otlp-spool root): an older CLI's status rewrite and old-suffix reading, with project-bound hooks

**Preconditions**

- isolated CODEMIE_HOME; built spool modules driven directly on <home>/proxy/otlp-spool

1. append a project-bound reduced hook, then native JSON and protobuf telemetry → reduced / dropped; marker exists
2. rewrite the status as an older CLI does (reduction, reductionScanned dropped, projectScanned kept) and append more native telemetry → still reduced / dropped
3. list and read the spool by the old suffix names → no command text; the marker and held files are not listed as sessions

- Verification: node script importing dist spool modules with CODEMIE_HOME set to a temp dir
- Disposition: automate — run by verification

### obfuscation-bug_TC_012 — A held file that cannot be removed after its data was appended is emptied: duplicates never, loss never

**Preconditions**

- isolated CODEMIE_HOME; spool directory made unwritable for removal

1. leave held data beside a decided-off session and make the spool directory refuse removals → settle appends the held data once and cannot remove the file
2. settle again → the stream file still holds the data exactly once

- Verification: stream file content count after two settles
- Disposition: automate — run by verification

### obfuscation-bug_TC_013 — Held telemetry is capped per session while undecided

**Preconditions**

- isolated CODEMIE_HOME; built spool modules

1. hold two 17 MB exports for an undecided session → first held, second dropped (cap 32 MiB)

- Verification: return values of the spool call and the held file size
- Disposition: automate — run by verification

### obfuscation-bug_TC_014 — The forwarder tick settles held telemetry of a hookless session in the shared spool

**Preconditions**

- isolated CODEMIE_HOME; built forwarder tick driven directly with the analytics credentials marked stale, so it makes no network call

1. hold native JSON and protobuf telemetry of a hookless session and run a forwarder tick before the held-retention bound → data stays held
2. run a tick after the bound, with global reduction on and then off → on: JSON released reduced, protobuf dropped; off: released unchanged; held file gone

- Verification: drive processSessionTick from the built module with stale credentials; list the spool and compare content
- Disposition: automate — run by verification

