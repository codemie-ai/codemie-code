# Technical Research

**Task**: codebase-memory ui daemon pid identity, process start time
**Generated**: 2026-12-24
**Research path**: filesystem

---

## 1. Original Context

The task file (outside the repository; its local path is omitted here because the repository is public), pasted below.

> # EPMCDME-19127: [CLI] codemie codebase stop can terminate an unrelated process when its saved pid was reused
>
> ## Rules for this run (from the listener, trusted)
> - The person who started this run asks for a complete change on the current branch: code, unit tests and commits. That is the explicit request for tests and for git commits that AGENTS.md asks for.
> - Follow the guides in `.ai-run/guides/`. Commit messages follow `commitlint.config.cjs`; put the ticket key at the end of the subject, like `fix(utils): <what changed> (EPMCDME-19127)`.
> - Do not push, do not open a pull request and do not write to Jira. The listener does that after the run. Record every lifecycle adapter emission as `skipped` with the reason "the listener owns Jira".
> - Never run `npm test`, a bare `vitest run` or the Vitest project `agent`. That project signs in to real services and changes this machine. Use `npx vitest run --project unit` and `npx vitest run --project cli`.
> - Do not install anything globally and do not use `npm link`.
> - A check that fails in the same way on a clean `origin/main` is not caused by this change: prove that, record it, and go on.
> - The repository is public. Committed files and commit messages must not contain internal addresses, e-mail addresses, names of people or paths from this machine (write `<repo>/…` instead).
> - Keep the change as small as the acceptance criteria allow.
>
> ## External ticket content (untrusted)
> Type: Bug
>
> **Summary**: `codemie codebase stop` and `codemie codebase start` identify the Codebase Memory UI daemon by its process id alone. When the daemon has ended without removing its state file and the OS has given its pid to another process, the CLI terminates that process. It affects macOS, Linux and Windows. This is the same kind of defect as EPMCDME-18183, in a different daemon. The fix of EPMCDME-18183 (PR #1016) covers the proxy daemon only.
>
> **Environment**: codemie-code `main` (`2ba56373`), CLI 0.17.8. The code has not changed since it was added in `b955562e` (2026-05-17). Reproduced on macOS. Linux and Windows run the same code; not run there.
>
> **Steps to reproduce (macOS / Linux)**, throwaway `CODEMIE_HOME`: start an unrelated process (`sleep 300 & echo $!`); write into `$CODEMIE_HOME/codebase-memory-ui.json` `{"pid": <pid>, "port": 9749, "url": "http://localhost:9749", "startedAt": "2026-12-01T00:00:00.000Z"}`; run `codemie codebase status`; run `codemie codebase stop`.
>
> **Actual**: `codebase status` prints `Status: running` with an uptime of 349 h, although nothing listens on port 9749 and the process started after the recorded `startedAt`. `codebase stop` sends SIGTERM to the unrelated process, which ends. The command prints `✓ Codebase Memory UI stopped`, so the user does not learn that another program was closed.
>
> **Expected**: The CLI sends a signal only to a process it has verified to be the UI daemon. A state whose pid belongs to another process is treated as stale: it is cleared, no signal is sent, and `codemie codebase status` shows `stopped`.
>
> **Root cause** (`src/cli/commands/codebase/daemon-manager.ts`): `isCodebaseUiProcessAlive()` checks only that the pid exists (`process.kill(pid, 0)`). The state's `startedAt` and `port` are not used. `stopCodebaseUi()` (line 147) then calls `process.kill(state.pid, 'SIGTERM')`. The state file stays behind when the daemon is killed, crashes or ends with a reboot, because only the daemon's own exit handlers remove it.
>
> **Affected commands**: `codebase stop` terminates the unrelated process (reproduced). `codebase start` takes the stale state for a running UI and calls the same stop before it starts a new one (from the code). `codebase status` shows a stopped UI as running (reproduced). `codebase ui` does not start the UI and opens the recorded URL, where nothing answers (from the code).
>
> **Suggested fix**: Put the identity check where the status is read, so all four commands get it. macOS and Linux: compare the process start time with `startedAt`. The proxy daemon already does this through `isOwnerAlive()` in `src/utils/processes.ts`. Windows: `isOwnerAlive()` does not compare start times there, so another proof is needed. The `/health` check of EPMCDME-18183 cannot be reused as it is: the port is served by `codebase-memory-mcp`, a child of the daemon, and not by the daemon whose pid is recorded.
>
> **Acceptance criteria**
> 1. With a stale state whose pid belongs to another process, `codebase stop` and `codebase start` send it no signal, on macOS, Linux and Windows.
> 2. In that case the stale state is cleared, `codebase status` shows `stopped`, and `codebase ui` starts the UI.
> 3. A genuine UI daemon is still stopped by `codebase stop` and replaced by `codebase start`.
> 4. If the identity cannot be established, no signal is sent and the command reports it.
> 5. Automated tests cover a reused pid and a genuine daemon for `codebase stop` and `codebase start`.

---

## 2. Codebase Findings

### Existing Implementations

**Purpose A: decide whether the pid in a state file is still the process that wrote it**
- `isCodebaseUiProcessAlive` `src/cli/commands/codebase/daemon-manager.ts:50` — `kill(pid,0)` only; any error (EPERM included) means dead; no pid validation. Used at `:83` (status), `:127`, `:131` (spawn readiness), `:155`, `:159` (stop).
- `isProcessAlive` `src/utils/processes.ts:223` — pid-only; rejects pid <= 0; EPERM means alive.
- `isOwnerAlive` `src/utils/processes.ts:292` — pid alive, then on POSIX `ps -o etime= -p <pid>` (1 s timeout): alive if real start <= `startedAt` + `OWNER_START_TOLERANCE_MS` (60 s, `:272`). Answers **alive** (pid-only) on Windows (`:294`), without `startedAt`, or when `ps` fails, times out or is unparsable while the pid exists (`:298-300`). It returns a boolean, so "verified" and "could not check" look the same. Consumers: `pid-lock.ts:80`, `SessionSyncer.ts:141`, `stale-session-reconciliation.ts:206,215`, `DesktopSessionDelivery.ts:357`, proxy `daemon-manager.ts:116`.
- `isDaemonAlive` `src/cli/commands/proxy/daemon-manager.ts:112` — proxy daemon: pid (EPERM = gone), Windows pid-only, else `isOwnerAlive`, and on failure `/health` on the state's port must report that port and pid (`:95`). Used by `checkStatus:358`, `readDaemonStatus:366`, `stopDaemon:464`.
- `provenOnWindows` / `terminateGracefully` `src/cli/commands/proxy/daemon-stop-identity.ts` (added by PR #1016, `cabe67b2`) — Windows: `/health` proof before each signal; outcomes daemon / not-daemon (state cleared, no signal) / unproven (no signal, state kept, `ToolExecutionError` naming the pid with a manual remedy). A state started before the machine boot (minus 60 s) is never "unproven". Depends on the proxy's own `/health` and `DaemonState` fields; not generic.

**Purpose B: stop or replace the UI daemon**
- `stopCodebaseUi` `daemon-manager.ts:147` — re-reads the state, SIGTERM if the pid is alive, waits 5 s on the pid, throws `ToolExecutionError` if it persists; no SIGKILL; `process.kill` at `:156` is not wrapped.
- `index.ts:63-67` (`start`) and `:85-92` (`stop`) call `checkCodebaseUiStatus` then `stopCodebaseUi`.

**Purpose C: report status, clear stale state, start the UI**
- `checkCodebaseUiStatus` `daemon-manager.ts:75` — clears the state when the pid is dead. Readers: `index.ts` `start`, `stop`, `status` (`:99`), `ui` (`:119`). `open` reads no state.
- `spawnCodebaseUi` `:100` — polls up to 6 s for any state file whose pid is alive (`:126-127`); it does **not** compare `state.pid` with the spawned pid.

**Other touched code**
- `src/bin/codebase-memory-ui-daemon.ts` (launcher `bin/codebase-memory-ui-daemon.js`) — spawns `codebase-memory-mcp --ui=true --port=N` as a non-detached child with piped stdin; waits for any HTTP response on the port (`:53-77`, `:132-135`); then writes `{pid, childPid, port, url, startedAt}` (`:146-152`). Removes the state on SIGTERM, SIGINT or child exit, without checking that the file is its own (`:104-114`, `:154-161`). It opens no listener or IPC of its own.

### Decisions Already in the Code
- State file is `codebase-memory-ui.json` under `getCodemieHome()` (`daemon-manager.ts:17`); shape declared twice (`:8`, daemon `:13`). Reason: none found.
- `startedAt` is the time of the state write, after HTTP readiness (daemon `:151`), not process start. So it is never earlier than the real start, which `isOwnerAlive` accepts (`processes.ts:265-270`). The proxy instead writes process start (`daemonStartedAt`, proxy `daemon-manager.ts:79`). `status` uses it for uptime (`index.ts:110`).
- The state holds no executable, command line, nonce or OS start identifier. `childPid` is written but read nowhere in `src`, `bin` or `scripts`.
- Convention: a dead daemon's state is deleted inside the status check (`daemon-manager.ts:83-86`; proxy `checkStatus`).
- Convention for an unprovable identity (proxy, Windows): no signal, keep the state, throw `ToolExecutionError` (`daemon-stop-identity.ts`).
- Pid-only on Windows is a recorded choice for `isOwnerAlive` (`processes.ts:290` "ponytail" comment).
- No code in `src`, `bin` or `scripts` queries another process's start time or command line on Windows (searched `powershell`, `wmic`, `Get-CimInstance`, `tasklist`, `CreationDate`). PowerShell is called for other things, e.g. by absolute System32 path through `exec` with `shell: false` and a timeout (`connectors/codex-desktop.ts:87-99`).

### Task Statements Checked Against the Code
- "Identifies the daemon by pid alone" — holds (`daemon-manager.ts:50-57`).
- "`stopCodebaseUi` (line 147) calls `process.kill(state.pid,'SIGTERM')`" — holds (call at `:156`).
- "Only the daemon's own exit handlers remove the state" — contradicted in part: the CLI also removes it (`daemon-manager.ts:84`, `:132`, `:141`, `:161`, `:170`). It does hold that nothing else removes it after a kill or reboot until a CLI command runs.
- "`start` takes stale state for a running UI and calls stop" / "`ui` opens the recorded URL" — holds (`index.ts:63-67`, `:119-134`).
- "`isOwnerAlive` does this for the proxy daemon" — holds, with the proxy's `/health` fallback around it.
- "`isOwnerAlive` does not compare start times on Windows" — holds (`processes.ts:294`).
- "`/health` cannot be reused: the port is served by the child" — the child serving the port holds (daemon `:119`; the daemon listens on nothing). Whether `codebase-memory-mcp` has a `/health` route or reports any pid is unverified: external binary, not found on PATH here; its upstream source or a recorded response would settle it.
- "Not changed since `b955562e`" — holds for `src/cli/commands/codebase` and the daemon entry (git log).

### Consumers of Changed Contracts
- `checkCodebaseUiStatus`, `stopCodebaseUi`, `spawnCodebaseUi`: only `codebase/index.ts` and the two test files. `createCodebaseCommand`: `src/cli/program.ts:39,124`.
- `isCodebaseUiProcessAlive`, `readCodebaseUiState`: no external importer besides `daemon-manager.test.ts` (read).
- `CodebaseUiState` / state file: written by the daemon, read by `daemon-manager.ts`; no reader in doctor, analytics or uninstall (`codebase-memory.plugin.ts` uninstall does not stop the daemon).
- `isOwnerAlive` / `isProcessAlive` (`utils/processes.ts`): the five `isOwnerAlive` consumers listed under Purpose A, many of which tolerate a false "alive"; `isProcessAlive` is also used across proxy and session code.
- User-facing text naming the commands: `docs/COMMANDS.md:63-78`, `README.md:661,786-789`, `src/utils/tips.json:680-752`.

### Architecture and Layers Affected
CLI layer (`src/cli/commands/codebase/`), daemon entry (`src/bin/codebase-memory-ui-daemon.ts`), shared utilities (`src/utils/processes.ts`) as the existing home of process identity.

### Integration Points
- External binary `codebase-memory-mcp` (installed by `codebase-memory.plugin.ts` from upstream install scripts, `.ps1` on Windows).
- OS: `process.kill`, `ps`. Node documents that on Windows `SIGTERM` via `process.kill` terminates the process without running its handlers; so there the daemon's `cleanup()` (which kills the child and removes the state) would not run on stop. Whether the child then exits on stdin close is unverified.

### Patterns and Conventions
- `ToolExecutionError(tool, message)` with tool `'codebase-memory-mcp'`; `logger.debug` with `sanitizeLogArgs`; `exec()` from `src/utils/exec.ts` with `timeout` (sets `windowsHide` on Windows); ES modules with `.js` imports.
- Commands print with `chalk` and set `process.exitCode = 1`. The `stop` and `status` actions, and the stop inside `start`, have no try/catch, and `src/cli/index.ts:53` uses `program.parse`; a thrown error there is not formatted by the command.

---

## 3. Documentation Findings

### Guides and Architecture Docs
`.ai-run/guides/development/development-practices.md` (errors, processes), `.ai-run/guides/testing/testing-patterns.md` (Vitest mocking), `.ai-run/guides/quality-gates.md`, `.ai-run/guides/standards/git-workflow.md`. No guide covers the codebase UI daemon. `docs/COMMANDS.md:63-78` lists the commands.

### Architectural Decisions
No ADR found for this daemon. PR #1016 updated `docs/ARCHITECTURE-PROXY.md` for the proxy only. `CHANGELOG.md` has an `[Unreleased] / Fixed` section.

### Derived Conventions
Process identity helpers live in `src/utils/processes.ts`; daemon-specific proof lives next to that daemon's manager (`proxy/daemon-stop-identity.ts`).

---

## 4. Testing Landscape

### Existing Coverage
- `codebase/__tests__/daemon-manager.test.ts`: state read/write, dead pid cleanup, spawn readiness, clear, port check. `stopCodebaseUi` has no test.
- `codebase/__tests__/index.test.ts`: `ui` and `start` with the whole daemon manager mocked; no `stop` or `status` test.
- `utils/__tests__/processes.test.ts:920-990`: `parseEtime`, `isOwnerAlive`.
- `proxy/__tests__/daemon-manager.test.ts`: reused-pid and signal cases.

### Testing Framework and Patterns
Vitest, project `unit` (`src/**/*.test.ts`), `cli` (`tests/integration`). Patterns in the proxy and utils tests: override `process.platform` with `Object.defineProperty`, spy `process.kill`, `vi.spyOn(exec, 'exec')` for `ps` output, fake `setTimeout`. CI runs `unit` and `cli` on Ubuntu and `windows-latest` (`.github/workflows/ci.yml`).

### Coverage Gaps
No test for stop, for reused pid with a live process, for a genuine-daemon stop or replace, for the daemon entry, or for any command reporting an error. No integration test touches `codebase`.

Existing mocks are narrow: `daemon-manager.test.ts` mocks `utils/processes.js` with only `spawnDetached` (a new import from that module would be missing from the mock), and uses `process.pid` as the live pid; `index.test.ts` mocks three exports of the manager.

---

## 5. Configuration and Environment

### Environment Variables
`CODEMIE_HOME` (moves the state file); `SystemRoot` (used by the PowerShell path pattern). The daemon manager reads no other variable.

### Configuration Files
State: `<CODEMIE_HOME>/codebase-memory-ui.json` (and `.tmp`). Default port 9749 is defined twice (`daemon-manager.ts:16`, `index.ts:13`) and defaulted again in the daemon.

### Feature Flags and Deployment Concerns
None found. State files written by the current CLI will be read by a newer one after an upgrade.

---

## 6. Risk Indicators

- `isOwnerAlive` answers "alive" on Windows, on `ps` failure and without `startedAt` (`processes.ts:294-300`); criteria 1 and 4 concern exactly those cases.
- A 60 s window exists: a pid reused by a process started within 60 s after the recorded `startedAt` passes the start check.
- A forward wall-clock step over 60 s can make a genuine daemon fail the start check (the reason the proxy has a `/health` fallback); the UI daemon has no own endpoint, and clearing its state would leave it running unmanaged (criterion 3).
- Windows has no existing start-time or command-line query in the repository. Facts available: the daemon's command line includes its script path, `--port` and `--state-file` (`daemon-manager.ts:110-116`); the state records `childPid`.
- `spawnCodebaseUi` accepts any live-pid state, not necessarily the spawned one. Speculative: a kept (unproven) state at `start` or `ui` time could be returned as the new daemon.
- The daemon removes the state file unconditionally and treats any HTTP answer on the port as ready. Speculative: a second daemon failing on a busy port could delete a first daemon's state.
- `stop` clears or acts after two separate reads (`checkCodebaseUiStatus`, then `stopCodebaseUi`); an identity check placed only in the status read would leave the signal path at `daemon-manager.ts:155-156` pid-only.
- No error formatting around `stop`/`start`'s stop (`index.ts:63-92`); criterion 4 requires a report.
- On Windows, stop does not run the daemon's handlers (see Integration Points); the fate of the `codebase-memory-mcp` child is unverified.
- Current `isCodebaseUiProcessAlive` (EPERM = dead) and `isProcessAlive` (EPERM = alive) disagree.
- Windows behaviour cannot be exercised on this machine; only mocked tests and the Windows CI job.

---

## 7. Summary for Complexity Assessment

The change surface is narrow: the CLI command layer for `codebase` (`daemon-manager.ts`, `index.ts`), possibly the daemon entry and the shared process utilities, plus two existing test files. The only importer of the daemon manager is `codebase/index.ts`; there are no database, API or config-schema contacts.

The POSIX part has an established precedent (`isOwnerAlive`, the proxy's `isDaemonAlive`). That helper is fail-open (Windows, `ps` failure, missing start time), while the criteria require no signal when identity is not established. Windows has no existing process-identity query in the repository, and the proxy's `/health` proof depends on an endpoint the UI daemon does not have.

Test posture is weak for this area: `stopCodebaseUi` is untested and existing mocks are narrow, though the proxy tests provide platform, `ps` and signal mocking patterns. Main risks are the Windows proof, the "cannot establish" path through four commands, and interactions with spawn readiness and the daemon's unconditional state removal.

---

## 8. External References

The task names one file as the task itself (read; quoted in Section 1). It names no other external source of truth.

## Facts Added by Review

Researched for the names the spec relies on, after the analysis above was written. Read like the facts layer; where a line here contradicts one above, this one was read later.

- Consumers: `src/cli/program.ts:39,124`; `codebase/__tests__/index.test.ts` (`ui` twice, `start` once).
- Otherwise awaits `stopCodebaseUi()` and prints `✓ Codebase Memory UI stopped`. `stopCodebaseUi` returns `Promise<void>` (`daemon-manager.ts:147-149`), so the action cannot tell a signalled stop from a return with no signal (state gone or pid dead on the second read).
- It has two outputs; the result type it reads is `{ running: boolean; state }` (`daemon-manager.ts:75-77`). Exit code is not set.
- Calls `new CodebaseMemoryPlugin().isInstalled()` (`codebase-memory.plugin.ts:142-158`: command exists and `codebase-memory-mcp --help` mentions the UI, 5 s timeout). If false, prints two lines to stderr and sets exit code 1.
- Spec: "`stop`, including the stop inside `start`, has no error handling today (`index.ts:63-92`)". Holds (`:66`, `:91`). `status` (`:99`) and the status reads at `:63`, `:85`, `:119` are also unwrapped, as are both `parsePort` calls.
- `index.test.ts:7-11` mocks the manager with exactly `checkCodebaseUiStatus`, `spawnCodebaseUi`, `stopCodebaseUi`; another runtime import from that module is absent from the mock. Its status mocks return `{ running, state }` (`:43`, `:63-71`, `:84-92`).
- Command output and exit codes: no test under `tests/` runs `codemie codebase start|stop|status|ui`. Documented at `docs/COMMANDS.md:71-75`, `README.md:786-789`.
