# Verification scenarios — native-install-spaced-paths

8 scenarios

| ID | Title | Priority | Layer | Covers |
|---|---|---|---|---|
| native-install-spaced-paths_TC_001 | Antigravity CLI install succeeds with a space in the install path | P1 | e2e_cli | AC1 |
| native-install-spaced-paths_TC_002 | Kimi install succeeds with a space in the install path | P1 | e2e_cli | AC1 |
| native-install-spaced-paths_TC_003 | Claude Code install succeeds with a space in the install path | P1 | e2e_cli | AC1 |
| native-install-spaced-paths_TC_004 | Install path with shell metacharacters is run as one path | P2 | e2e_cli |  |
| native-install-spaced-paths_TC_005 | A ~ verify path still resolves through the shell | P2 | e2e_cli |  |
| native-install-spaced-paths_TC_006 | A bare command name still verifies from PATH | P2 | e2e_cli |  |
| native-install-spaced-paths_TC_007 | A binary that exits non-zero at a spaced path is still reported as failed | P2 | e2e_cli |  |
| native-install-spaced-paths_TC_008 | Install succeeds with a space in the Windows profile path | P1 | e2e_cli | AC1 |

### native-install-spaced-paths_TC_001 — Antigravity CLI install succeeds with a space in the install path

**Preconditions**

- built output at HEAD
- temporary home directory <tmp>/John Doe
- stand-in installer and stand-in binary; no network

1. make the home path contain a space → binary path contains a space
2. run the install → succeeds and reports the stand-in version 9.8.7; no install failure

- Verification: run the built agent install method that the CLI command calls; check the returned version and that the stand-in was run with --version
- Disposition: automate — run by verification

### native-install-spaced-paths_TC_002 — Kimi install succeeds with a space in the install path

**Preconditions**

- built output at HEAD
- temporary home directory <tmp>/John Doe
- stand-in installer and stand-in binary; no network

1. run the install → succeeds and reports the stand-in version 9.8.7; no install failure

- Verification: run the built agent install method that the CLI command calls; check the returned version and that the stand-in was run with --version
- Disposition: automate — run by verification

### native-install-spaced-paths_TC_003 — Claude Code install succeeds with a space in the install path

**Preconditions**

- built output at HEAD
- temporary home directory <tmp>/John Doe
- stand-in installer and stand-in binary; no network

1. run the install → succeeds and reports the stand-in version 9.8.7; no install failure

- Verification: run the built agent install method that the CLI command calls; check the returned version and that the stand-in was run with --version
- Disposition: automate — run by verification

### native-install-spaced-paths_TC_004 — Install path with shell metacharacters is run as one path

**Preconditions**

- home directory <tmp>/John (Doe) & Co
- stand-in installer and stand-in binary; no network

1. run the install → succeeds and reports the stand-in version 9.8.7; no install failure

- Verification: plan, Architecture: the path reaches spawn as one argument; run the built agent install method that the CLI command calls; check the returned version and that the stand-in was run with --version
- Disposition: automate — run by verification

### native-install-spaced-paths_TC_005 — A ~ verify path still resolves through the shell

**Preconditions**

- built output at HEAD
- temporary home directory <tmp>/John Doe
- stand-in installer and stand-in binary; no network

1. verify a ~/ path → succeeds with version 9.8.7

- Verification: plan, Review Focus: non-absolute paths keep using the shell
- Disposition: automate — run by verification

### native-install-spaced-paths_TC_006 — A bare command name still verifies from PATH

**Preconditions**

- built output at HEAD
- temporary home directory <tmp>/John Doe
- stand-in installer and stand-in binary; no network

1. verify a bare command found in a PATH directory with a space → succeeds with version 9.8.7

- Verification: plan, Review Focus: bare command names keep running without a shell
- Disposition: automate — run by verification

### native-install-spaced-paths_TC_007 — A binary that exits non-zero at a spaced path is still reported as failed

**Preconditions**

- built output at HEAD
- temporary home directory <tmp>/John Doe
- stand-in installer and stand-in binary; no network

1. install a stand-in whose version check exits 1 → the result is unsuccessful with no version

- Verification: bug description: success means the installed binary runs
- Disposition: automate — run by verification

### native-install-spaced-paths_TC_008 — Install succeeds with a space in the Windows profile path

**Preconditions**

- Windows machine with a profile folder containing a space

1. run the agy, kimi and claude installs → each succeeds

- Verification: observe the install result on Windows
- Disposition: automate — run by verification

