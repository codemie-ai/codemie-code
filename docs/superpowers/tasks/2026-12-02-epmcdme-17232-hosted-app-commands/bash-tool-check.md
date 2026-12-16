# Bash-tool check (spec, Assumptions; plan Task 8; Ruling R4) — 2026-12-02, Claude Code subagent, macOS

Script `$TMPDIR/bashcheck/trap.sh <secs> <log>`: prints `[ -t 0 ]`/`[ -t 1 ]`, traps INT/TERM/HUP (each appends `SIG<name> at <epoch>` to `<log>` and echoes it), prints `tick` every 5 s, sleeps 1 s at a time (`sleep 1 & wait $!`).

| Run | Command | Result |
|---|---|---|
| 1 default limit | `bash trap.sh 150 default.log`, no `timeout` | After 120 s the tool returned the output so far (ticks 0..115) and said "did not complete within its 120s timeout and was moved to the background". No signal: trap log empty; the script ran on to `finished` at 150 s, exit 0. |
| 2 explicit limit | `bash trap.sh 30 short.log`, `timeout: 10000` | Same at 10 s: output so far returned, moved to background, no signal, finished at 30 s, exit 0. |
| 3 maximum | `true`, `timeout: 700000` | Accepted with no error or warning (the command returns at once, so a silent cap is not observable). The tool's own schema documents "max 600000 for a foreground command". |
| 4 stop | `bash trap.sh 60 stop.log`, `run_in_background`, then `TaskStop` | SIGTERM delivered (trap fired), output marked `[killed]`. The tool says a background command "is terminated when you give your final response". |
| 5 Esc | — | Not measured (needs a human). |

Findings:
- default limit: 120 s; maximum: 600 s (documented; 700000 ms is not rejected).
- Signal on timeout: none. The command is moved to the background and keeps running; it gets SIGTERM only when stopped (TaskStop) or when the agent's turn ends.
- Output so far: returned in the tool result at the limit; the rest goes to the task's output file.
- stdin is not a TTY (stdout neither).
- Consequence for the spec's premise: a deploy past the tool's limit is not killed at the limit, so with `--timeout` below the limit deploy ends on its own; a killed deploy (SIGTERM) comes from a stop or the turn ending.

max_seconds: 600
