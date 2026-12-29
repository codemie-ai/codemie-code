# Verification scenarios — setup-reduction-wording

7 scenarios

| ID | Title | Priority | Layer | Covers |
|---|---|---|---|---|
| setup-reduction-wording_TC_001 | Global on, project without own setting: Current line says the global setting applies | P1 | e2e_cli |  |
| setup-reduction-wording_TC_002 | Global on, project with own promptReduction true: own-setting note kept | P2 | e2e_cli |  |
| setup-reduction-wording_TC_003 | Global on, malformed project config: unreadable note shown | P2 | e2e_cli |  |
| setup-reduction-wording_TC_004 | Project root resolves to the global config: line unchanged | P2 | e2e_cli |  |
| setup-reduction-wording_TC_005 | Global off, project off: unchanged wording | P3 | e2e_cli |  |
| setup-reduction-wording_TC_006 | Global off, project on: unchanged wording | P3 | e2e_cli |  |
| setup-reduction-wording_TC_007 | Global off, project config is the global config: unchanged wording | P3 | e2e_cli |  |

### setup-reduction-wording_TC_001 — Global on, project without own setting: Current line says the global setting applies

**Preconditions**

- global config has analytics.promptReduction true
- project p1 has no analytics setting
- isolated temporary CODEMIE_HOME and project dir; stdin closed so the prompt is skipped and nothing is written

1. run the Analytics privacy step from p1 → output contains 'Current: on for all projects, including this one (p1)'
2. read the Current line → it does not contain 'this project (p1) off' and has no 'own setting' suffix

- Verification: Call runAnalyticsReductionStep from the built dist in a throwaway script and assert the printed Current line (plan wording).
- Disposition: automate — run by verification

### setup-reduction-wording_TC_002 — Global on, project with own promptReduction true: own-setting note kept

**Preconditions**

- global on
- project config has analytics.promptReduction true
- isolated temporary CODEMIE_HOME and project dir; stdin closed

1. run the step from the project → Current line ends with ', including this one (p1) · this project also has its own setting'

- Verification: Assert the printed Current line from the diff's ownSetting branch.
- Disposition: automate — run by verification

### setup-reduction-wording_TC_003 — Global on, malformed project config: unreadable note shown

**Preconditions**

- global on
- project config is invalid JSON
- isolated temporary CODEMIE_HOME and project dir; stdin closed

1. run the step from the project → Current line ends with "· this project's setting could not be read"
2. repeat with analytics.promptReduction set to a non-boolean → the same unreadable note is shown

- Verification: Assert the printed Current line for the unreadable branch (also closes advisory CR-001 of the code review).
- Disposition: automate — run by verification

### setup-reduction-wording_TC_004 — Project root resolves to the global config: line unchanged

**Preconditions**

- global on
- the project dir's .codemie/codemie-cli.config.json is the global config (CODEMIE_HOME points there)
- isolated temporary dirs; stdin closed

1. run the step from that dir → output is exactly 'Current: on for all projects' plus the 'no project setting of its own' hint, with no 'including this one'

- Verification: Assert the printed lines for the projectIsGlobal branch.
- Disposition: automate — run by verification

### setup-reduction-wording_TC_005 — Global off, project off: unchanged wording

**Preconditions**

- global config missing or promptReduction false
- project has no setting
- isolated temporary dirs; stdin closed

1. run the step from p1 → Current line is 'Current: global off · this project (p1) off'

- Verification: Assert the global-off branch is unchanged.
- Disposition: automate — run by verification

### setup-reduction-wording_TC_006 — Global off, project on: unchanged wording

**Preconditions**

- global off
- project config has analytics.promptReduction true
- isolated temporary dirs; stdin closed

1. run the step from p1 → Current line is 'Current: global off · this project (p1) on'

- Verification: Assert the global-off project-on branch is unchanged.
- Disposition: automate — run by verification

### setup-reduction-wording_TC_007 — Global off, project config is the global config: unchanged wording

**Preconditions**

- global off
- project config path equals the global config path
- isolated temporary dirs; stdin closed

1. run the step from that dir → Current line is 'Current: global off' plus the 'no project setting of its own' hint

- Verification: Assert the global-off projectIsGlobal branch is unchanged.
- Disposition: automate — run by verification

