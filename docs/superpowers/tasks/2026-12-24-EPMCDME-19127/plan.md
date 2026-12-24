# Verify the Codebase Memory UI daemon before signalling it: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Signal the saved pid only when its command line proves it is this state file's UI daemon.

**Architecture:** A new `daemon-identity.ts` turns a saved state into a verdict. `daemon-manager.ts` applies it on the status read and again before the signal. `index.ts` reports the outcomes.

**Spec:** `spec.md` beside this plan (verdict table and behaviour are binding).

## Global Constraints

- No change to the UI daemon, the state format, `src/utils/processes.ts`, the proxy, or `codebase open`. No start-time comparison.
- Tests mock the OS queries and signals. Run only `npx vitest run --project unit` and `--project cli`; never `npm test`.
- ES modules with `.js` imports. No machine paths, addresses or names in committed files.
- Commit per task: `fix(utils): <what changed> (EPMCDME-19127)`. No push.

## Review Focus

- `ps` prints a placeholder such as `(node)`: `unknown` (Task 1).
- The pid runs something that only mentions the script, with no `--state-file`: `unknown` (Task 1).
- The process exits during the query: `dead` (Task 1).
- Another command rewrites the state after it was judged: the new file is kept (Task 2).
- SIGTERM throws: `ESRCH` means not running; `EPERM` is printed, never "stopped" (Task 2).

---

### Task 1: Identity verdict

**Files:**
- Create: `src/cli/commands/codebase/daemon-identity.ts`
- Test: `src/cli/commands/codebase/__tests__/daemon-identity.test.ts`

Test-first: yes — `judgeDaemon` is missing; a live pid running `sleep 300` must give `foreign`, and the daemon's command line `daemon`.

**Interfaces (produces):**

```ts
export const DAEMON_SCRIPT = 'codebase-memory-ui-daemon.js';
export const STATE_FILE_FLAG = '--state-file';
export type DaemonVerdict = 'dead' | 'foreign' | 'daemon' | 'unknown';
export function judgeDaemon(state: { pid: number; startedAt: string }, stateFile: string): Promise<DaemonVerdict>;
export function unverifiedMessage(pid: number, stateFile: string): string;
```

- [ ] **Step 1: Write failing tests.** Set `process.platform` with `Object.defineProperty`; mock `exec` and the `/proc/` read; spy `process.kill`; use real temp files for path comparison.
  - `dead`: `ESRCH`; pid `0`; `startedAt` before boot by over 60 s (no query made); query fails and the pid is then gone.
  - `daemon`, on each of `linux`, `darwin`, `win32`: same path, including spaces and non-ASCII, quoted on Windows; a script from another install; a symlinked spelling of the state file (argv form, so no Windows symlink is needed: mock `stat` there). `EPERM` on signal 0 still queries.
  - `foreign`: command line without the script; script with `--state-file` naming another existing file.
  - `unknown`: query rejects, non-zero code, empty output, `(node)`; script with a relative, unresolvable or missing `--state-file` value.
- [ ] **Step 2:** `npx vitest run --project unit src/cli/commands/codebase`, expect FAIL.
- [ ] **Step 3: Implement**, keeping query and match as separate functions. Order:
  1. `!isProcessAlive(pid)` (from `utils/processes.js`): `dead`.
  2. `Date.parse(startedAt) < Date.now() - os.uptime() * 1000 - 60_000`: `dead` (same rule as `proxy/daemon-stop-identity.ts:140-141`).
  3. Query. `linux`: read `/proc/<pid>/cmdline`, split on NUL into argv. `darwin`: `exec('ps', ['-ww','-o','command=','-p', pid], { shell: false, timeout: 1000 })`. `win32`: PowerShell by System32 path as in `proxy/connectors/codex-desktop.ts:87-97` (UTF-8 output encoding, `shell: false`, `timeout: 10000`), running `(Get-CimInstance Win32_Process -Filter 'ProcessId = <pid>').CommandLine`.
  4. No command line (failure, empty, wholly parenthesised): `dead` if the pid is now gone, else `unknown`.
  5. Script match is by file name: an argv element, or a path segment in the string ending at a quote, space or end. No match: `foreign`.
  6. State-file value: the next argv element; in a string, everything after the flag (the CLI passes it last), trimmed, outer quotes removed. Missing: `unknown`. Equal text: `daemon`. Not absolute: `unknown`. Else `stat(..., { bigint: true })` both: same `dev` and `ino` is `daemon`, different is `foreign`, a stat error is `unknown`.

  `unverifiedMessage`: "Cannot verify that pid N is the Codebase Memory UI, so no signal was sent. Check that process: if it is not the UI, delete FILE; if it is the UI, end it, then delete FILE."
- [ ] **Step 4:** Rerun, expect PASS. Commit.

### Task 2: Apply the verdict in the manager and commands

**Files:**
- Modify: `src/cli/commands/codebase/daemon-manager.ts:50-57,75-172`
- Modify: `src/cli/commands/codebase/index.ts:58-136`
- Modify: `CHANGELOG.md` (`[Unreleased]` / Fixed, one line)
- Modify: `docs/COMMANDS.md:63-78` (`unknown` status and the manual fix)
- Test: `src/cli/commands/codebase/__tests__/daemon-manager.test.ts`
- Test: `src/cli/commands/codebase/__tests__/index.test.ts`
- Test: `src/cli/commands/codebase/__tests__/index-identity.test.ts`

Test-first: yes — `codebase stop` on a reused pid must send no signal and clear the state (today it sends SIGTERM).

**Interfaces (produces):**

```ts
checkCodebaseUiStatus(stateFile?): Promise<
  | { status: 'stopped'; state: null }
  | { status: 'running'; state: CodebaseUiState }
  | { status: 'unknown'; state: CodebaseUiState; guidance: string }>;
stopCodebaseUi(stateFile?): Promise<'stopped' | 'not-running'>; // throws ToolExecutionError
```

- [ ] **Step 1: Write failing tests.**
  - `index-identity.test.ts` runs the real commands and manager (temp `getCodemieHome`; mocked `exec`, `spawnDetached`, `process.kill`, plugin; platform `darwin`): `stop` and `start`, each with a reused pid (no SIGTERM; `start` spawns) and a genuine daemon (one SIGTERM; `start` then spawns).
  - Same file, `unknown`: `stop`, `start`, `ui` print the pid and file path, exit code 1, no signal, spawn or browser, state kept; `status` prints `unknown`, exit code unset.
  - `daemon-manager.test.ts`: first query says daemon, second fails: `stop` throws, no SIGTERM. State replaced during the query: new file kept. `ESRCH` on SIGTERM: `not-running`. `EPERM`: throws. `spawnCodebaseUi` ignores a live state with another pid and on failure leaves that file.
  - Update the `utils/processes.js` mock to spread `importOriginal`, and `index.test.ts` mocks to the `status` shape (`stopCodebaseUi` resolves `'stopped'`).
- [ ] **Step 2:** Run as in Task 1, expect FAIL.
- [ ] **Step 3: Implement the manager.**
  - Delete `isCodebaseUiProcessAlive`; use `isProcessAlive`. Build the spawn path and args from `DAEMON_SCRIPT` and `STATE_FILE_FLAG`.
  - Private `clearIfPid(stateFile, pid)`: re-read, delete only if the file still holds `pid`. Use it everywhere the manager clears.
  - Status: `dead`/`foreign` clear and return `stopped`; `unknown` keeps the file, `guidance = unverifiedMessage(...)`.
  - Stop: re-read and judge again right before the signal. `dead`/`foreign`: clear, `not-running`. `unknown`: throw with `unverifiedMessage`. `daemon`: SIGTERM; `ESRCH` clears and returns `not-running`, other errors become `ToolExecutionError`. The 50-step wait checks `isProcessAlive` only (no queries).
  - Spawn: accept only `state.pid === pid` (and alive); both failure paths use `clearIfPid(stateFile, pid)`.
- [ ] **Step 4: Implement the commands.**
  - `unknown`: `stop`, `start`, `ui` print `✗ <guidance>` in red, set `process.exitCode = 1`, return. `status` prints `Status:  unknown` and the guidance.
  - `stop` and the stop inside `start` catch errors, print them the same way with exit code 1; `start` then spawns nothing.
  - `stop` prints "stopped" only for `'stopped'`, else "Codebase Memory UI is not running."
- [ ] **Step 5:** Rerun, expect PASS. Commit.
