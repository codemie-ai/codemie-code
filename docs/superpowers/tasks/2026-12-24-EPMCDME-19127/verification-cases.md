# Verification scenarios — codebase-ui-daemon

11 scenarios

| ID | Title | Priority | Layer | Covers |
|---|---|---|---|---|
| codebase-ui-daemon_TC_001 | Reported steps: stale state on a reused pid is shown as stopped and stop signals nothing | P1 | e2e_cli | AC1, AC2 |
| codebase-ui-daemon_TC_002 | codebase start replaces a stale state without signalling the unrelated process | P1 | e2e_cli | AC1, AC6 |
| codebase-ui-daemon_TC_003 | codebase ui starts the UI when the state is stale | P1 | e2e_cli | AC2 |
| codebase-ui-daemon_TC_004 | A dead pid is cleared without an error | P2 | e2e_cli | AC5 |
| codebase-ui-daemon_TC_005 | No state file: status and stop report not running | P3 | e2e_cli |  |
| codebase-ui-daemon_TC_006 | An invalid saved pid is treated as dead | P2 | e2e_cli |  |
| codebase-ui-daemon_TC_007 | Start does not report success from a state written by another process | P2 | e2e_cli | AC6 |
| codebase-ui-daemon_TC_008 | A genuine UI daemon is stopped by codebase stop | P1 | e2e_cli | AC3 |
| codebase-ui-daemon_TC_009 | A genuine UI daemon is replaced by codebase start | P1 | e2e_cli | AC3 |
| codebase-ui-daemon_TC_010 | A pid reused after boot by an unrelated command is not signalled | P1 | e2e_cli | AC1, AC2 |
| codebase-ui-daemon_TC_011 | When identity cannot be established nothing is signalled and the command says so | P1 | e2e_cli | AC4 |

### codebase-ui-daemon_TC_001 — Reported steps: stale state on a reused pid is shown as stopped and stop signals nothing

**Preconditions**

- throwaway CODEMIE_HOME with a UI state file
- an unrelated sleeping process owns the saved pid
- startedAt 2026-12-01, older than machine boot

1. run codebase status → exit 0, Status: stopped, state file removed, unrelated process alive
2. write the same state again and run codebase stop → exit 0, reports not running, state file removed, unrelated process alive

- Verification: spec verdict dead (older than boot); exit code, output, state file and process liveness
- Disposition: automate — run by verification

### codebase-ui-daemon_TC_002 — codebase start replaces a stale state without signalling the unrelated process

**Preconditions**

- throwaway CODEMIE_HOME with a UI state file
- pre-boot stale state on a live unrelated pid
- stand-in codebase-memory-mcp on PATH

1. run codebase start → exit 0, reports the UI running, unrelated process alive, state holds a new pid

- Verification: spec verdict dead; output, state file and process liveness
- Disposition: automate — run by verification

### codebase-ui-daemon_TC_003 — codebase ui starts the UI when the state is stale

**Preconditions**

- throwaway CODEMIE_HOME with a UI state file
- pre-boot stale state on a live unrelated pid
- stand-in codebase-memory-mcp and browser opener on PATH

1. run codebase ui → exit 0, starts the UI, opens its URL, unrelated process alive

- Verification: output, stand-in opener log, state file and process liveness
- Disposition: automate — run by verification

### codebase-ui-daemon_TC_004 — A dead pid is cleared without an error

**Preconditions**

- throwaway CODEMIE_HOME with a UI state file
- saved pid belongs to a process that has exited

1. run codebase status → exit 0, Status: stopped, state file removed
2. write the state again and run codebase stop → exit 0, reports not running, state file removed

- Verification: exit code, output and state file
- Disposition: automate — run by verification

### codebase-ui-daemon_TC_005 — No state file: status and stop report not running

**Preconditions**

- empty throwaway CODEMIE_HOME

1. run codebase status and codebase stop → both exit 0, stopped and not running

- Verification: exit code and output
- Disposition: automate — run by verification

### codebase-ui-daemon_TC_006 — An invalid saved pid is treated as dead

**Preconditions**

- throwaway CODEMIE_HOME with a UI state file
- saved pid is 0 or -1

1. run codebase status for each value → exit 0, Status: stopped, state file removed

- Verification: spec verdict table, dead; exit code, output and state file
- Disposition: automate — run by verification

### codebase-ui-daemon_TC_007 — Start does not report success from a state written by another process

**Preconditions**

- empty throwaway CODEMIE_HOME
- stand-in codebase-memory-mcp writes a state naming an unrelated pid and never listens

1. run codebase start → exit 1, failure message, no running message, unrelated process alive

- Verification: exit code, output and process liveness
- Disposition: automate — run by verification

### codebase-ui-daemon_TC_008 — A genuine UI daemon is stopped by codebase stop

**Preconditions**

- UI started by codebase start

1. run codebase stop → exit 0, reports stopped, daemon exits

- Verification: not run here: needs a process command-line query; output and process liveness
- Disposition: automate — run by verification

### codebase-ui-daemon_TC_009 — A genuine UI daemon is replaced by codebase start

**Preconditions**

- UI started by codebase start

1. run codebase start again → old daemon exits, new daemon is reported running

- Verification: not run here: needs a process command-line query; output and process liveness
- Disposition: automate — run by verification

### codebase-ui-daemon_TC_010 — A pid reused after boot by an unrelated command is not signalled

**Preconditions**

- throwaway CODEMIE_HOME with a UI state file
- live unrelated pid, startedAt after machine boot

1. run codebase status, stop and start → state cleared, stopped, unrelated process alive

- Verification: not run here: needs a process command-line query; output and process liveness
- Disposition: automate — run by verification

### codebase-ui-daemon_TC_011 — When identity cannot be established nothing is signalled and the command says so

**Preconditions**

- throwaway CODEMIE_HOME with a UI state file
- live pid with startedAt after boot whose command line cannot be read or compared

1. run codebase status, stop, start and ui → status unknown; the others exit 1 with pid and manual fix; state kept

- Verification: not run here: needs a process command-line query; exit code, output and state file
- Disposition: automate — run by verification

