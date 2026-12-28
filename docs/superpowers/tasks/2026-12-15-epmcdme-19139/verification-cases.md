# Verification scenarios — worktree-reduction

11 scenarios

| ID | Title | Priority | Layer | Covers |
|---|---|---|---|---|
| worktree-reduction_TC_001 | Nested worktree follows main checkout reduction setting (reported steps) | P1 | e2e_cli | AC1 |
| worktree-reduction_TC_002 | Sibling worktree follows main checkout reduction setting | P1 | e2e_cli | AC1 |
| worktree-reduction_TC_003 | Subfolder of a nested worktree is reduced too | P2 | e2e_cli |  |
| worktree-reduction_TC_004 | Main checkout without a project config keeps worktrees off | P1 | e2e_cli | AC1 |
| worktree-reduction_TC_005 | Main checkout config with reduction explicitly off keeps worktrees off | P2 | e2e_cli |  |
| worktree-reduction_TC_006 | Plain repository without a worktree is unchanged | P1 | e2e_cli |  |
| worktree-reduction_TC_007 | Unreadable main checkout config fails closed in a worktree | P2 | e2e_cli |  |
| worktree-reduction_TC_008 | Non-git directory stays fail-safe | P2 | e2e_cli |  |
| worktree-reduction_TC_009 | Git failure leaves a worktree exactly as before the fix | P1 | e2e_cli |  |
| worktree-reduction_TC_010 | codemie setup reduction step in a worktree reports the main checkout setting | P1 | e2e_cli | AC2 |
| worktree-reduction_TC_011 | codemie setup in a worktree whose main checkout is off says so | P2 | e2e_cli | AC2 |

### worktree-reduction_TC_001 — Nested worktree follows main checkout reduction setting (reported steps)

**Preconditions**

- isolated HOME and CODEMIE_HOME in a temp dir
- git repo whose .gitignore lists .codemie/
- main checkout project config has analytics.promptReduction true, uncommitted

1. add a nested linked worktree under .claude/worktrees/feat; confirm .codemie is absent in it → worktree has no project config of its own
2. evaluate the hook reduction decision from the main checkout and from the nested worktree → both resolve reduction on

- Verification: node probe against dist: findAllConfigDirs + isReductionOn with the hook inputs (cwd and CLAUDE_PROJECT_DIR)
- Disposition: automate — run by verification

### worktree-reduction_TC_002 — Sibling worktree follows main checkout reduction setting

**Preconditions**

- isolated HOME and CODEMIE_HOME in a temp dir
- git repo whose .gitignore lists .codemie/
- main checkout project config has reduction on

1. add a sibling linked worktree next to the repo → sibling has no project config
2. evaluate the reduction decision from the sibling worktree → reduction on

- Verification: node probe against dist
- Disposition: automate — run by verification

### worktree-reduction_TC_003 — Subfolder of a nested worktree is reduced too

**Preconditions**

- isolated HOME and CODEMIE_HOME in a temp dir
- git repo whose .gitignore lists .codemie/
- main checkout project config has reduction on

1. evaluate the reduction decision from a subfolder of the nested worktree → reduction on

- Verification: node probe against dist
- Disposition: automate — run by verification

### worktree-reduction_TC_004 — Main checkout without a project config keeps worktrees off

**Preconditions**

- isolated HOME with no global config
- main checkout has no .codemie directory

1. create nested and sibling worktrees → worktrees created
2. evaluate the reduction decision from main, nested and sibling → all three off; no extra config dir appended

- Verification: node probe against dist
- Disposition: automate — run by verification

### worktree-reduction_TC_005 — Main checkout config with reduction explicitly off keeps worktrees off

**Preconditions**

- isolated HOME and CODEMIE_HOME in a temp dir
- git repo whose .gitignore lists .codemie/
- main checkout project config has analytics.promptReduction false

1. evaluate the reduction decision from nested and sibling → both off

- Verification: node probe against dist
- Disposition: automate — run by verification

### worktree-reduction_TC_006 — Plain repository without a worktree is unchanged

**Preconditions**

- isolated HOME
- plain git repo with no linked worktree

1. with the project config on, evaluate from root and a subfolder → on, config dirs hold only the repo
2. with the project config off or absent, evaluate → off
3. resolve the main checkout of a plain repo and of a submodule checkout → undefined for both

- Verification: node probe against dist; config dirs list compared with the repo root
- Disposition: automate — run by verification

### worktree-reduction_TC_007 — Unreadable main checkout config fails closed in a worktree

**Preconditions**

- isolated HOME and CODEMIE_HOME in a temp dir
- git repo whose .gitignore lists .codemie/
- main checkout project config is malformed JSON

1. evaluate the reduction decision from the nested worktree → reduction on (unreadable counts as on), no throw

- Verification: node probe against dist
- Disposition: automate — run by verification

### worktree-reduction_TC_008 — Non-git directory stays fail-safe

**Preconditions**

- isolated HOME
- directory outside any git repository

1. evaluate with no config → off, no throw
2. evaluate with a project config on in the directory → on, no throw
3. resolve the main checkout of the directory → undefined

- Verification: node probe against dist
- Disposition: automate — run by verification

### worktree-reduction_TC_009 — Git failure leaves a worktree exactly as before the fix

**Preconditions**

- isolated HOME and CODEMIE_HOME in a temp dir
- git repo whose .gitignore lists .codemie/
- main checkout project config has reduction on

1. run the probe in the nested worktree with a PATH holding no git → no throw, off (as before the fix), no main checkout dir
2. break the worktree gitdir pointer (point .git at a missing directory) and run the probe → no throw, off

- Verification: node probe against dist; main checkout resolver returns undefined
- Disposition: automate — run by verification

### worktree-reduction_TC_010 — codemie setup reduction step in a worktree reports the main checkout setting

**Preconditions**

- isolated HOME and CODEMIE_HOME in a temp dir
- git repo whose .gitignore lists .codemie/
- main checkout project config has reduction on, global config absent

1. run the setup reduction step in the nested worktree → Current line ends with "main checkout on" and the "already hidden here through the main checkout" note
2. run it in the sibling worktree → same note
3. run it in the main checkout → no "main checkout" wording

- Verification: dist runAnalyticsReductionStep with closed stdin, stdout captured
- Disposition: automate — run by verification

### worktree-reduction_TC_011 — codemie setup in a worktree whose main checkout is off says so

**Preconditions**

- isolated HOME and CODEMIE_HOME in a temp dir
- git repo whose .gitignore lists .codemie/
- main checkout project config has reduction off

1. run the setup reduction step in the nested worktree → "main checkout off" shown, no "already hidden" note

- Verification: dist runAnalyticsReductionStep
- Disposition: automate — run by verification

