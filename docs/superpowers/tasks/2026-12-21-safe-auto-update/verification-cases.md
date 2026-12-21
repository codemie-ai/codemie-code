# Verification scenarios — safe-auto-update

15 scenarios

| ID | Title | Priority | Layer | Covers |
|---|---|---|---|---|
| safe-auto-update_TC_001 | Due check with a newer release starts the command at once and installs in the background | P1 | e2e_cli | AC1, AC13 |
| safe-auto-update_TC_002 | After the background install finishes the next command runs on the new version | P1 | e2e_cli | AC2 |
| safe-auto-update_TC_003 | A failed npm install leaves the previous version working and the pointer untouched | P1 | e2e_cli | AC5 |
| safe-auto-update_TC_004 | A killed installer leaves the previous version working | P1 | e2e_cli | AC5, AC8 |
| safe-auto-update_TC_005 | A failed update is retried on the next command and the notice shows once per target | P1 | e2e_cli | AC6 |
| safe-auto-update_TC_006 | After 3 failed retries no more installs start until the next 24 h check | P1 | e2e_cli | AC14 |
| safe-auto-update_TC_007 | codemie doctor shows the failed update, its target version and the reason | P1 | e2e_cli | AC7 |
| safe-auto-update_TC_008 | A second automatic start while an install runs is skipped without delaying the command | P2 | e2e_cli | AC10 |
| safe-auto-update_TC_009 | A manual self-update during a background install says one is in progress, waits, then reports its result | P1 | e2e_cli | AC10, AC9 |
| safe-auto-update_TC_010 | codemie self-update installs in the foreground with progress and the next command uses it | P1 | e2e_cli | AC9 |
| safe-auto-update_TC_011 | A hook command fired during an install completes without error | P1 | e2e_cli | AC3 |
| safe-auto-update_TC_012 | codemie doctor during an install does not report CodeMie missing or broken | P2 | e2e_cli | AC4 |
| safe-auto-update_TC_013 | A hand-run global npm install drops the pointer and the global version runs | P1 | e2e_cli | AC15 |
| safe-auto-update_TC_014 | The hand-off ignores a pointer not bound to this global install | P2 | e2e_cli |  |
| safe-auto-update_TC_015 | Hooks registered at the global entry keep working after an update | P2 | e2e_cli | AC12 |

### safe-auto-update_TC_001 — Due check with a newer release starts the command at once and installs in the background

**Preconditions**

- sandbox: throwaway copy of the built package as the global install, temporary CODEMIE_HOME and HOME, fake npm on PATH (no registry, no real global install)

1. run codemie --version with the 24 h check due, fake npm reporting 99.0.0 and an install that takes 20 s → the command exits 0 within a few seconds and prints the installed version 0.17.9
2. look for the installer process and the update lock right after the command exits → a detached installer process is alive and holds the update lock

- Verification: exit code, elapsed time and stdout of the command; installer process and lock file after it exits (spec Approach: Automatic path)
- Disposition: automate — run by verification

### safe-auto-update_TC_002 — After the background install finishes the next command runs on the new version

**Preconditions**

- sandbox: throwaway copy of the built package as the global install, temporary CODEMIE_HOME and HOME, fake npm on PATH (no registry, no real global install)

1. wait for the background install of 99.0.0 to finish → versions/99.0.0 exists, versions/active.json names 99.0.0 installed over 0.17.9, no staging folder is left
2. run codemie --version through the global entry → it prints 99.0.0

- Verification: pointer file contents, version folder listing and stdout of the next command
- Disposition: automate — run by verification

### safe-auto-update_TC_003 — A failed npm install leaves the previous version working and the pointer untouched

**Preconditions**

- sandbox: throwaway copy of the built package as the global install, temporary CODEMIE_HOME and HOME, fake npm on PATH (no registry, no real global install)

1. start a background install whose npm install exits 1 → the installer exits; no version folder, no staging folder and no pointer are left
2. run codemie --version → exit 0, prints 0.17.9

- Verification: files under versions/ and stdout of the next command
- Disposition: automate — run by verification

### safe-auto-update_TC_004 — A killed installer leaves the previous version working

**Preconditions**

- sandbox: throwaway copy of the built package as the global install, temporary CODEMIE_HOME and HOME, fake npm on PATH (no registry, no real global install)

1. with 99.0.0 active, start a background install of 99.1.0 that takes 60 s and kill the installer process tree mid-install with SIGKILL → the pointer still names 99.0.0
2. run codemie --version → exit 0, prints 99.0.0 (the previous active version)

- Verification: pointer contents and stdout after the kill
- Disposition: automate — run by verification

### safe-auto-update_TC_005 — A failed update is retried on the next command and the notice shows once per target

**Preconditions**

- sandbox: throwaway copy of the built package as the global install, temporary CODEMIE_HOME and HOME, fake npm on PATH (no registry, no real global install)

1. after one failed background attempt for 99.0.0, run codemie --version → stderr shows one notice naming 99.0.0 with a hint to run codemie doctor; a new install attempt starts without asking the registry
2. after that attempt fails too, run codemie --version again → no notice is printed for 99.0.0 again

- Verification: stderr of consecutive commands and the fake npm call log
- Disposition: automate — run by verification

### safe-auto-update_TC_006 — After 3 failed retries no more installs start until the next 24 h check

**Preconditions**

- sandbox: throwaway copy of the built package as the global install, temporary CODEMIE_HOME and HOME, fake npm on PATH (no registry, no real global install)

1. let 4 attempts for 99.0.0 fail (first try and 3 retries) → update-state.json counts 4 attempts
2. run codemie --version twice more → both exit 0 on 0.17.9, no further npm install or npm view call is made, the check time is saved, and no notice is printed

- Verification: fake npm call log, update-state.json, .last-update-check and stderr
- Disposition: automate — run by verification

### safe-auto-update_TC_007 — codemie doctor shows the failed update, its target version and the reason

**Preconditions**

- sandbox: throwaway copy of the built package as the global install, temporary CODEMIE_HOME and HOME, fake npm on PATH (no registry, no real global install)

1. after a failed background update to 99.0.0, run codemie doctor → output contains the Self-update check with 'Background update to 99.0.0 failed' and the npm failure reason

- Verification: doctor stdout
- Disposition: automate — run by verification

### safe-auto-update_TC_008 — A second automatic start while an install runs is skipped without delaying the command

**Preconditions**

- sandbox: throwaway copy of the built package as the global install, temporary CODEMIE_HOME and HOME, fake npm on PATH (no registry, no real global install)

1. while a slow background install of 99.0.0 holds the lock, run codemie --version again with the check due → the command exits 0 within a few seconds and no second npm install is started

- Verification: elapsed time and fake npm install count
- Disposition: automate — run by verification

### safe-auto-update_TC_009 — A manual self-update during a background install says one is in progress, waits, then reports its result

**Preconditions**

- sandbox: throwaway copy of the built package as the global install, temporary CODEMIE_HOME and HOME, fake npm on PATH (no registry, no real global install)

1. while a background install of 99.0.0 runs, run codemie self-update → it prints that an update is already installing, waits for the background install to end, then reports 99.0.0 installed and exits 0

- Verification: self-update stdout, exit code and elapsed time against the background install duration
- Disposition: automate — run by verification

### safe-auto-update_TC_010 — codemie self-update installs in the foreground with progress and the next command uses it

**Preconditions**

- sandbox: throwaway copy of the built package as the global install, temporary CODEMIE_HOME and HOME, fake npm on PATH (no registry, no real global install)

1. run codemie self-update with fake npm offering 99.0.0 → progress lines for download, verify and activate are printed, then 99.0.0 installed; exit 0
2. run codemie --version → prints 99.0.0

- Verification: self-update stdout and the next command's stdout
- Disposition: automate — run by verification

### safe-auto-update_TC_011 — A hook command fired during an install completes without error

**Preconditions**

- sandbox: throwaway copy of the built package as the global install, temporary CODEMIE_HOME and HOME, fake npm on PATH (no registry, no real global install)

1. while a slow background install runs, invoke the global entry as a Claude Code hook (codemie hook --agent claude-code-otlp) with a SessionStart payload on stdin → it exits 0 and prints nothing to stderr

- Verification: exit code and stderr of the hook process; analytics delivery is not observed in the sandbox
- Disposition: automate — run by verification

### safe-auto-update_TC_012 — codemie doctor during an install does not report CodeMie missing or broken

**Preconditions**

- sandbox: throwaway copy of the built package as the global install, temporary CODEMIE_HOME and HOME, fake npm on PATH (no registry, no real global install)

1. while a slow background install runs, run codemie doctor → the installation and self-update checks report no missing CodeMie and no failed update

- Verification: doctor stdout during the install
- Disposition: automate — run by verification

### safe-auto-update_TC_013 — A hand-run global npm install drops the pointer and the global version runs

**Preconditions**

- sandbox: throwaway copy of the built package as the global install, temporary CODEMIE_HOME and HOME, fake npm on PATH (no registry, no real global install)

1. with 99.0.0 active, run the package's postinstall as a global npm install does (npm_config_global=true) → versions/active.json is removed
2. run codemie --version → prints the global version 0.17.9

- Verification: pointer presence and stdout
- Disposition: automate — run by verification

### safe-auto-update_TC_014 — The hand-off ignores a pointer not bound to this global install

**Preconditions**

- sandbox: throwaway copy of the built package as the global install, temporary CODEMIE_HOME and HOME, fake npm on PATH (no registry, no real global install)

1. write a pointer for 99.0.0 whose installedOver differs from the global version → codemie --version prints the global version
2. write a pointer for 99.0.0 whose globalDir is another folder → codemie --version prints the global version
3. write a pointer with an unknown schema → codemie --version prints the global version

- Verification: stdout per pointer variant (spec Approach: Hand-off conditions)
- Disposition: automate — run by verification

### safe-auto-update_TC_015 — Hooks registered at the global entry keep working after an update

**Preconditions**

- sandbox: throwaway copy of the built package as the global install, temporary CODEMIE_HOME and HOME, fake npm on PATH (no registry, no real global install)

1. with 99.0.0 active, invoke the global bin/codemie.js as a hook (codemie hook --agent claude-code-otlp) with a SessionStart payload → it exits 0 with empty stderr and runs from the 99.0.0 folder (a lease appears under versions/99.0.0/.leases while it runs or the run log names 99.0.0)

- Verification: exit code and stderr of the hook; the handed-off version
- Disposition: automate — run by verification

