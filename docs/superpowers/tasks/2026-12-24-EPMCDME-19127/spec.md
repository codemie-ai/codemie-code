# EPMCDME-19127: verify the Codebase Memory UI daemon before signalling it

## Problem
The CLI treats any live process with the saved pid as the UI daemon (`src/cli/commands/codebase/daemon-manager.ts:50-57`). A state file left by a killed daemon or a reboot can point at an unrelated process: `codebase status` shows it as running, and `codebase stop` and `start` terminate it (`:155-156`).

## Design
The saved pid gets one of four verdicts, the same on macOS, Linux and Windows:

| Verdict | When | Effect |
|---|---|---|
| dead | no such process, the saved pid is not a positive integer, or `startedAt` is older than machine boot by more than the 60 s margin | state cleared, no error |
| not the UI | the command line was read and does not run the daemon script, or runs it with a `--state-file` naming another existing file | state cleared, no signal |
| the UI | the command line runs the daemon script with `--state-file` naming this state file | treated as running |
| cannot tell | the query fails, times out, is refused or returns no command line, or the `--state-file` value cannot be compared | no signal, state kept |

- The command line comes from `/proc/<pid>/cmdline` on Linux (no child process, untruncated, NUL-separated, not locale-dependent), from `ps` on macOS (untruncated output) and from the Windows process list through PowerShell (absolute System32 path, no shell). The `ps` and PowerShell queries have a timeout.
- The daemon script is matched by file name (`codebase-memory-ui-daemon.js`), not by this install's path, so a UI started by another install or Node version still counts.
- A command line "runs the daemon script" when the script name is immediately followed by `--port <digits> --state-file`, the only shape the CLI spawns. A mere mention of the script, with or without `--state-file`, is "not the UI". The interpreter (the first argument) is not checked, because `ps` does not quote spaced paths. In a command line read as one string, a closing quote may follow the name (Windows quotes spaced paths); on Linux the three arguments after the script are compared.
- The state-file value must survive spaces, quoting and non-ASCII characters in the path, and Windows path case. Only a command line that does not run the daemon script is "not the UI" on its text alone. When it runs the script and the `--state-file` text differs from this state file's path, compare the files the two paths name (same device and file id): the same file is the UI, another existing file is not this state's daemon, and a relative or unresolvable value is "cannot tell". If the output cannot be compared reliably, the verdict is "cannot tell", never "not the UI".
- The before-boot rule is applied before any query. It reuses the proxy's rule and margin (`src/cli/commands/proxy/daemon-stop-identity.ts:53-57,140-141`).
- A process that exists but may not be signalled (EPERM) is not "dead"; it goes on to the command-line check.
- The verdict applies where the status is read, so all four commands get it, and again in the stop path immediately before the signal (`:147-172`).

Behaviour on "cannot tell":
- `stop`, `start` and `ui` print a message naming the pid and the manual fix (check the process; if it is not the UI, delete the state file, whose path the message gives; if it is the UI, end it, then delete the state file) and set exit code 1. `start` and `ui` start nothing, and `ui` opens nothing.
- `status` shows `unknown` with the same guidance, not `running`.
- `stop`, including the stop inside `start`, has no error handling today (`src/cli/commands/codebase/index.ts:63-92`). Its failures are printed as a message with exit code 1, not thrown to the top level.

Start-up wait: `spawnCodebaseUi` accepts only a state whose pid is the process it has just spawned (`daemon-manager.ts:124-129`), so an old state is never returned as the new daemon.

The state file format and the daemon stay as they are, so state files already on disk are handled.

## Acceptance criteria
1. With a state whose pid belongs to a process established not to be this UI daemon, `codebase stop` and `codebase start` send it no signal, on macOS, Linux and Windows. No other process but the verified UI daemon is signalled either.
2. With a state whose pid belongs to a process established not to be this UI daemon, the state is cleared, `codebase status` shows `stopped`, and `codebase ui` starts the UI.
3. A genuine UI daemon, including one started by another install, is still stopped by `codebase stop` and replaced by `codebase start`.
4. When the identity cannot be established, no signal is sent, the state file is kept, `stop`, `start` and `ui` report the pid and the manual fix with exit code 1, and `status` shows `unknown`.
5. A dead pid is cleared without an error.
6. Starting the UI never reports success from a state written by a process other than the one just spawned.
7. Unit tests cover a reused pid and a genuine daemon for `codebase stop` and `codebase start`, and the "cannot tell" case. They also cover a genuine daemon whose `--state-file` spells this state file differently, and a state older than machine boot. They mock the OS queries and signals, covering the macOS, Linux and Windows branches.

## Non-goals
- No start-time comparison, and no change to `isOwnerAlive` or the proxy daemon's identity check. The before-boot rule compares the state with machine boot time, not with a process start time.
- No endpoint, nonce or new state field in the UI daemon.
- No change to how the daemon removes its state file or decides it is ready.
- No change to how a genuine daemon is terminated, including the fate of its `codebase-memory-mcp` child on Windows.
- No change to `codebase open`.

## Decisions
- Command-line match on all systems over start-time comparison or a daemon self-check; how to recognise the daemon — (stand-in)
- Script file name plus `--state-file` value over this install's absolute script path; what must match — (stand-in)
- `/proc/<pid>/cmdline` on Linux and untruncated `ps` on macOS over `ps` on both; how the command line is read — (stand-in), answers AR-2
- Unreadable command line counts as "cannot tell" over "not the UI"; how to treat a hidden process — (stand-in)
- A state older than machine boot is dead over querying its pid; how to treat a state from before a reboot — (stand-in), answers AR-3
- Comparing the files two `--state-file` paths name over comparing their text; how to treat another spelling of the path — (stand-in), answers AR-1
- `stop`, `start` and `ui` fail with the pid and a manual fix over warning and discarding the state; what "cannot tell" does — (stand-in)
- `status` shows `unknown` over `running (unverified)`; what status reports — (stand-in)
- State file kept over cleared on "cannot tell"; what happens to the state — (stand-in)
- Dead pid cleared silently over reporting it; how plain stale state is handled — (stand-in)
- Printed message with exit code 1 over a thrown error; how `stop` and `start` report — (stand-in)
- Start-up wait rejects other processes' states over accepting any live pid; what counts as the new daemon — (stand-in)
- `status` keeps exit code 0 for `unknown` over failing; the exit code of a read-only report
- Uncomparable output counts as "cannot tell" over "not the UI"; how to treat path encoding doubts
- EPERM goes on to the command-line check over counting as dead; how to treat a process that may not be signalled
