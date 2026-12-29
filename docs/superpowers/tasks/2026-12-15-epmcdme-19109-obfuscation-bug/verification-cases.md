# Verification scenarios — obfuscation-bug

11 scenarios

| ID | Title | Priority | Layer | Covers |
|---|---|---|---|---|
| obfuscation-bug_TC_001 | Reported steps: setup 'On for this project only' writes a file older CLIs accept | P1 | e2e_cli | AC-1, AC-4 |
| obfuscation-bug_TC_002 | Teammate commands read the written project file without 'Unrecognized config format' | P1 | e2e_cli | AC-1 |
| obfuscation-bug_TC_003 | Re-running setup (project on) on an unversioned analytics-only file adds version 2 | P1 | e2e_cli | AC-2 |
| obfuscation-bug_TC_004 | Keep on for all projects versions an unversioned project file and tells the user | P1 | e2e_cli | AC-2 |
| obfuscation-bug_TC_005 | Turning project reduction off deletes the versioned file instead of leaving {"version":2} | P1 | e2e_cli | AC-3 |
| obfuscation-bug_TC_006 | Off keeps a project file that also holds profiles | P2 | e2e_cli |  |
| obfuscation-bug_TC_007 | Project on for a file with profiles adds only the flag, no other change | P2 | e2e_cli |  |
| obfuscation-bug_TC_008 | Global on keeps the global file shape (no version added) | P2 | e2e_cli | AC-5 |
| obfuscation-bug_TC_009 | A project file with version 1 keeps its version | P3 | e2e_cli |  |
| obfuscation-bug_TC_010 | An analytics file with another key gets no version | P3 | e2e_cli |  |
| obfuscation-bug_TC_011 | Invalid JSON project file is not overwritten | P2 | e2e_cli |  |

### obfuscation-bug_TC_001 — Reported steps: setup 'On for this project only' writes a file older CLIs accept

**Preconditions**

- temp HOME and CODEMIE_HOME
- temp git project dir with no .codemie file
- built CLI in dist/

1. run the setup Analytics privacy step in a real terminal and pick 'On for this project only' → success message names .codemie/codemie-cli.config.json and CodeMie CLI 0.17.6 or later
2. read the project file → content is exactly {"version":2,"analytics":{"promptReduction":true}}
3. classify the file with the CLI 0.17.8 local-config rule → classified partial, not unrecognised (no 'Unrecognized config format')

- Verification: drive the real inquirer prompt through expect; compare file bytes; apply v0.17.8 classifyLocalConfig rule
- Disposition: automate — critical path of the fix

### obfuscation-bug_TC_002 — Teammate commands read the written project file without 'Unrecognized config format'

**Preconditions**

- temp HOME and CODEMIE_HOME
- temp git project dir with no .codemie file
- built CLI in dist/
- project file as written by TC_001

1. run codemie profile list and codemie doctor from the project dir → output has no 'Unrecognized config format' and the loader does not throw
2. ask ConfigLoader whether the project holds a local profile store → false

- Verification: run bin/codemie.js; call dist ConfigLoader.loadLocalMultiProviderConfig and hasLocalProfileStore
- Disposition: automate — critical path of the fix

### obfuscation-bug_TC_003 — Re-running setup (project on) on an unversioned analytics-only file adds version 2

**Preconditions**

- temp HOME and CODEMIE_HOME
- temp git project dir with no .codemie file
- built CLI in dist/
- project file {"analytics":{"promptReduction":true}}

1. run the setup step and pick the project option again → file becomes {"version":2,"analytics":{"promptReduction":true}} with version first

- Verification: stubbed prompt answer through the dist setup step; compare file bytes
- Disposition: automate — critical path of the fix

### obfuscation-bug_TC_004 — Keep on for all projects versions an unversioned project file and tells the user

**Preconditions**

- temp HOME and CODEMIE_HOME
- temp git project dir with no .codemie file
- built CLI in dist/
- global reduction on
- project file {"analytics":{"promptReduction":true}}

1. run the setup step and pick Keep → project file gains version 2; output says Added "version": 2 and names 0.17.6
2. read the global file → unchanged

- Verification: stubbed prompt answer; compare files before/after
- Disposition: automate — critical path of the fix

### obfuscation-bug_TC_005 — Turning project reduction off deletes the versioned file instead of leaving {"version":2}

**Preconditions**

- temp HOME and CODEMIE_HOME
- temp git project dir with no .codemie file
- built CLI in dist/
- project file as written by setup

1. run the setup step and pick Off → output says the file was deleted; .codemie/codemie-cli.config.json no longer exists

- Verification: stubbed prompt answer; check file existence
- Disposition: automate — critical path of the fix

### obfuscation-bug_TC_006 — Off keeps a project file that also holds profiles

**Preconditions**

- temp HOME and CODEMIE_HOME
- temp git project dir with no .codemie file
- built CLI in dist/
- project file with version 2, profiles, activeProfile and the flag

1. run the setup step and pick Off → file kept with profiles and activeProfile; analytics key removed; message says setting removed

- Verification: stubbed prompt answer; parse file after
- Disposition: automate — edge case from the diff

### obfuscation-bug_TC_007 — Project on for a file with profiles adds only the flag, no other change

**Preconditions**

- temp HOME and CODEMIE_HOME
- temp git project dir with no .codemie file
- built CLI in dist/
- project file with version 2, profiles, activeProfile, no analytics

1. run the setup step and pick the project option → only analytics.promptReduction added; other keys and indentation unchanged

- Verification: stubbed prompt answer; compare parsed file and indentation
- Disposition: automate — edge case from the diff

### obfuscation-bug_TC_008 — Global on keeps the global file shape (no version added)

**Preconditions**

- temp HOME and CODEMIE_HOME
- temp git project dir with no .codemie file
- built CLI in dist/

1. run the setup step and pick On for all projects → global file holds analytics.promptReduction true and no version key; no project file created

- Verification: stubbed prompt answer; read global file
- Disposition: automate — edge case from the diff

### obfuscation-bug_TC_009 — A project file with version 1 keeps its version

**Preconditions**

- temp HOME and CODEMIE_HOME
- temp git project dir with no .codemie file
- built CLI in dist/
- project file {"version":1,"analytics":{}}

1. run the setup step and pick the project option → version stays 1, flag added

- Verification: stubbed prompt answer; parse file after
- Disposition: automate — edge case from the diff

### obfuscation-bug_TC_010 — An analytics file with another key gets no version

**Preconditions**

- temp HOME and CODEMIE_HOME
- temp git project dir with no .codemie file
- built CLI in dist/
- project file {"workspace":"x","analytics":{}}

1. run the setup step and pick the project option → no version key; workspace kept; flag added

- Verification: stubbed prompt answer; parse file after
- Disposition: automate — edge case from the diff

### obfuscation-bug_TC_011 — Invalid JSON project file is not overwritten

**Preconditions**

- temp HOME and CODEMIE_HOME
- temp git project dir with no .codemie file
- built CLI in dist/
- project file holding invalid JSON

1. run the setup step and pick the project option → error message 'not valid JSON'; file bytes unchanged

- Verification: stubbed prompt answer; compare file bytes
- Disposition: automate — edge case from the diff

