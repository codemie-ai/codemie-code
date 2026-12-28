# Verification scenarios — setup-update-profile-scope

6 scenarios

| ID | Title | Priority | Layer | Covers |
|---|---|---|---|---|
| setup-update-profile-scope_TC_001 | Updating a global profile leaves the project's local config unchanged | P1 | e2e_cli | AC1, AC2 |
| setup-update-profile-scope_TC_002 | Updating the local profile saves locally and leaves global config unchanged | P1 | e2e_cli | AC3 |
| setup-update-profile-scope_TC_003 | Updating one of several local profiles keeps the others and unrelated keys | P1 | e2e_cli | AC4 |
| setup-update-profile-scope_TC_004 | Local file with no profiles never receives a global profile | P2 | e2e_cli | AC5 |
| setup-update-profile-scope_TC_005 | Same name in both scopes resolves to local | P2 | e2e_cli |  |
| setup-update-profile-scope_TC_006 | Setup command still loads and exposes its options from the built CLI | P3 | e2e_cli |  |

### setup-update-profile-scope_TC_001 — Updating a global profile leaves the project's local config unchanged

**Preconditions**

- isolated HOME and temp project dir with fabricated profiles
- built dist used
- global profile g; local profiles p and q with assistants, workspace and analytics keys

1. resolve the save location for g from the project dir → global
2. save the updated g → g is updated in the global config
3. compare the local file with its pre-update bytes → identical

- Verification: byte-compare local file, read global profile model
- Disposition: automate — runs the built CLI code against fabricated config in an isolated HOME

### setup-update-profile-scope_TC_002 — Updating the local profile saves locally and leaves global config unchanged

**Preconditions**

- isolated HOME and temp project dir with fabricated profiles
- built dist used
- local profiles p and q; global profile g

1. resolve the save location for p → local
2. save the updated p to the project config → p updated locally
3. compare the global file with its pre-update bytes → identical

- Verification: byte-compare global file, read local profile model
- Disposition: automate — runs the built CLI code against fabricated config in an isolated HOME

### setup-update-profile-scope_TC_003 — Updating one of several local profiles keeps the others and unrelated keys

**Preconditions**

- isolated HOME and temp project dir with fabricated profiles
- built dist used
- local profiles p and q plus assistants, skills, analytics keys

1. update p through the project save → q still present, assistants, skills and analytics unchanged

- Verification: compare keys of local file before and after
- Disposition: automate — runs the built CLI code against fabricated config in an isolated HOME

### setup-update-profile-scope_TC_004 — Local file with no profiles never receives a global profile

**Preconditions**

- isolated HOME and temp project dir with fabricated profiles
- built dist used
- local file holds only analytics and assistants; global profile g

1. resolve the save location for g → global
2. save the updated g → local file bytes identical, no profiles key gains an entry

- Verification: byte-compare local file
- Disposition: automate — runs the built CLI code against fabricated config in an isolated HOME

### setup-update-profile-scope_TC_005 — Same name in both scopes resolves to local

**Preconditions**

- isolated HOME and temp project dir with fabricated profiles
- built dist used
- profile g exists in both scopes

1. resolve the save location for g → local

- Verification: compare returned location
- Disposition: automate — runs the built CLI code against fabricated config in an isolated HOME

### setup-update-profile-scope_TC_006 — Setup command still loads and exposes its options from the built CLI

**Preconditions**

- built dist used
- isolated HOME

1. run the CLI setup command with --help → exit code 0 and usage printed

- Verification: exit code and output
- Disposition: automate — runs the built CLI code against fabricated config in an isolated HOME

