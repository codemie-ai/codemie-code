# Technical Research

**Task**: native-installer exec shell quoting path
**Generated**: 2026-12-24
**Research path**: filesystem

---

## 1. Original Context

CodeMie Code: native agent install reports failure when the install path contains spaces (Bug, EPMCDME-18382)

Context: src/utils/native-installer.ts verifies a native install by running `<verifyPath> --version`. A path-based command runs through a shell, and src/utils/exec.ts builds the shell string without quoting the command: `${command} ${args}`.

Problem: When the binary path contains a space (common for Windows profile folders such as C:\Users\John Doe\...), the shell splits it, and the install is reported as failed although the binary was installed. Affects Antigravity CLI (%LOCALAPPDATA%\agy\bin\agy.exe), Kimi (%USERPROFILE%\.kimi-code\bin\kimi.exe) and Claude Code (~/.local/bin/claude on macOS and Linux).

Expected: An absolute verify path is run directly, without a shell.

Affected areas: src/utils/native-installer.ts, src/utils/exec.ts, codemie install agy / kimi / claude.

Acceptance criteria:
1. codemie install agy, codemie install kimi and codemie install claude succeed when the install path contains spaces.
2. Unit tests cover a path with spaces on Windows and POSIX.

Project rules: tests run with `npx vitest run --project unit` / `--project cli` only (never `npm test`, never project `agent`). Change must be as small as the acceptance criteria allow. Do not write machine-specific paths into the document; use <repo>/….
Also check: every caller of exec() with a path-based command (not only native-installer), how install of agy/kimi/claude reaches the verification and any other step that splits a spaced path (e.g. version checks, installer script execution), and `~` expansion.

---

## 2. Codebase Findings

All paths are relative to `<repo>/`.

### Existing Implementations

**Purpose A: after a native install, confirm the binary runs and read its version.**

- `verifyInstallation` — `src/utils/native-installer.ts:198-256`. Its only caller is `installNativeAgent` (`:546`).
  - `useShell = verifyCommand.includes('/') || verifyCommand.includes('\\')` (`:216`); comment: "Use shell for path-based commands to resolve ~" (`:215`, `:219`).
  - Calls `exec(verifyCommand, ['--version'], { timeout: 5000, shell: useShell })` (`:217`). Accepts exit 0 plus `\d+\.\d+\.\d+` in stdout. 3 attempts on Windows, 2 elsewhere, backoff 1s/2s. Errors are logged at debug only.
- `installNativeAgent` — `:418-598`.
  - `commandToVerify = verifyPath || verifyCommand` (`:538`).
  - `success` depends on verification only when `verifyCommand` is set (`:577-579`).
  - On failure it warns; the POSIX hint says "Binary exists at <path> but failed to execute ... chmod +x" (`:553-554`). Existence is not checked.
- How each install reaches it:

| Agent | Call | Windows verify target | macOS/Linux verify target | On `success:false` |
|---|---|---|---|---|
| agy | `agy.plugin.ts:322-334` | `%LOCALAPPDATA%\agy\bin\agy.exe`, else `<home>\AppData\Local\...` (`:75-79`) | `<home>/.local/bin/agy` | throws |
| kimi | `kimi.plugin.ts:196-219` | `<home>\.kimi-code\bin\kimi.exe` | `<home>/.kimi-code/bin/kimi` | throws |
| claude | `claude.plugin.ts:1046-1060` | `claude` (bare name, `verifyPath` undefined, so no shell) | `<home>/.local/bin/claude` | throws |

  All three files are under `src/agents/plugins/<agent>/`. `codemie install` (`src/cli/commands/install.ts:253-259`) calls `installVersion`/`install`. `codemie update claude` reaches the same path (`src/cli/commands/update.ts:254-255`).

**Purpose B: run a binary at a known path for version or presence checks (outside the installer).** All call `exec` without `shell`, so a spaced path is passed as one argument to `spawn`.

- agy `readVersion`/`readNativeVersion` — `agy.plugin.ts:350-365`; feeds `isInstalled` and `getVersion` (`:291-298`).
- kimi `isInstalled`/`getVersion` — `kimi.plugin.ts:163,174,324,333`.
- claude `execVersionAtFullPath`/`getVersion` — `claude.plugin.ts:890-930`.
- `resolveClaudeCommand` — `src/cli/commands/mcp/index.ts:14-20`.

**Purpose C: build a shell invocation that tolerates spaces.**

- `exec` — `src/utils/exec.ts:93-109`. Only when `shell` is true and `args.length > 0`: quotes args containing space or `"` (plus cmd metacharacters on Windows); the command is concatenated unquoted. With no args, the command string goes to the shell unchanged.
- `BaseAgentAdapter.run` — `src/agents/core/BaseAgentAdapter.ts:1041,1082-1099`: quotes the command itself on Windows (space, tab, `,;=()&|<>^%[]{}`) unless it already starts with `"`. It uses `spawn`, not `exec`.
- `agy.getUpgradeCommand` — `agy.plugin.ts:278-282`: double-quotes a spaced binary path in a displayed or returned command.
- Statusline writes `node "${scriptPath}"` — `src/agents/plugins/claude/statusline-installer.ts:114`.

**Installer script execution (the other step in install).** No home or binary path is interpolated into any of these.

- `buildInstallerCommand` (`native-installer.ts:119-134`): URL, validated version and allow-listed flags only; `install.cmd` is relative to cwd. Run with `shell: true`, `args: []` (`:371`, `:385`).
- PowerShell `.ps1` (kimi, and agy if its URL is `.ps1`): `shell: false` (`:347`).
- `fixWindowsExecutionPolicy`: `shell` unset (`:273`).
- What the downloaded vendor scripts do with spaced paths is outside this repository (unverified).

**`~` expansion.** No caller passes `~`: all verify paths are built with `resolveHomeDir` (`src/utils/paths.ts:350`, `path.join(homedir(), …)`), `join(homedir(), …)` or `LOCALAPPDATA`. `~` appears only in docstrings/comments (`native-installer.ts:31,194,215,219`). `exec` with no shell does not expand `~`.

### Decisions Already in the Code

- Shell is opt-in in `exec`; the default is `shell:false` "for better security" (`exec.ts:63-66, 80-86`).
- `exec(string, [], { shell: true })` is used to pass a whole shell command line: installer pipes (`native-installer.ts:371,385`) and user-authored hooks (`src/hooks/executor.ts:450-463`). In these calls `command` is not a path.
- `shell:true` with args is used for `.cmd` shims on Windows with bare command names (`src/agents/plugins/pi/pi.packages.ts:65-70`, `src/utils/npm-prefix.ts:117`, npm/npx in `processes.ts:409-656`). Every current verify path ends in a binary (`.exe` on Windows), not a `.cmd`.
- On timeout, Windows + shell kills the process tree with `taskkill`; otherwise `child.kill()` (`exec.ts:192-207`).
- `native-installer` imports `exec` from `processes.js`, a re-export of `exec.js` (`processes.ts:1036`). Tests mock at that seam.
- The reason recorded for the shell is `~` resolution (`native-installer.ts:215`); no other reason found.
- The Windows arm of agy/kimi uses `.exe` full paths; claude on Windows relies on PATH after `ensureCommandInPath` (`:494-531`).

### Task Statements Checked Against the Code

| Statement | Result |
|---|---|
| Verifies by running `<verifyPath> --version` | holds (`:538,217`); falls back to `verifyCommand` |
| Path-based command runs through a shell | holds (`:216`) |
| `exec.ts` builds `${command} ${args}` without quoting the command | holds (`exec.ts:107`; only when args exist) |
| Spaced path is reported as failed install for agy, kimi | holds by code reading (`success:false`, then throw); not reproduced by execution |
| Claude affected on macOS/Linux | holds (`claude.plugin.ts:1055`). On Windows claude uses a bare name, no shell |
| "An absolute verify path is run directly, without a shell" (expected) | not current behavior. All current verify paths are absolute except claude's bare `claude` on Windows |

Note: `claude.plugin.ts:1071-1105` has an "installed but verification failed" branch, but `success:false` throws first whenever `verifyCommand` is set, so that branch is not reached.

### Consumers of Changed Contracts

**`verifyInstallation` shell choice**: only `installNativeAgent`, used only by agy, claude and kimi (searched `installNativeAgent` across `src`, `tests`).

**`exec` command handling (if `exec.ts` is touched)**: callers that can combine `shell: true` with a path as `command`:

- `src/cli/commands/mcp/index.ts:28-43`: on Windows, the `getCommandPath('claude')` result with `shell: true` and args. A spaced path is split today (`codemie mcp` commands, not install).
- `src/cli/commands/doctor/checks/PythonCheck.ts:~78-84`: `<VIRTUAL_ENV>\Scripts\python.exe` with `shell: isWindows` and args. A spaced venv path is split today; the check then falls through to system Python.
- Shell strings passed as `command` with `args: []`: `native-installer.ts:371,385`, `executor.ts:450`.
- Bare names with shell: `pi.packages.ts:65`, `npm-prefix.ts:117`, `PythonCheck.ts:99-100`, npm/npx in `processes.ts`.

Other `exec` callers leave `shell` unset (searched `shell:|useShell` and `exec(` across `src`), so spaced paths are safe there.

### Architecture and Layers Affected

- Utils: `src/utils/native-installer.ts` (verification); `src/utils/exec.ts` (shared process primitive).
- Agent plugins (agy, kimi, claude) and CLI `install`/`update`: consumers only.

### Integration Points

- `native-installer` → `processes.js` (`exec`), `windows-path.js` (`ensureCommandInPath`), `errors`, `logger`, `security`.
- External: vendor installer scripts and installed binaries. Node `child_process.spawn`.

### Patterns and Conventions

- Use `exec()` from `src/utils/exec.ts` for process spawning (`.ai-run/guides/development/development-practices.md:157`).
- ES modules with `.js` import extensions; `path` is already imported in `native-installer.ts:6`.
- `native-installer.ts` detects the platform from `process.platform`; `exec.ts` and `processes.ts` use `os.platform()`.

---

## 3. Documentation Findings

### Guides and Architecture Docs

- `.ai-run/guides/development/development-practices.md` (process execution), `.ai-run/guides/testing/testing-patterns.md` (Vitest, dynamic-import mocking), `.ai-run/guides/security/security-practices.md`.
- No mention of `verifyPath`/`installNativeAgent` found in `openwiki/`, `.ai-run/guides/`, `README.md` or `docs/ARCHITECTURE-PROXY.md`.

### Architectural Decisions

No ADR found. History: the verification-affects-success rule came in `107ddd89` (the same commit introduced the "Use shell for path-based commands" comment).

### Derived Conventions

See "Decisions Already in the Code".

---

## 4. Testing Landscape

### Existing Coverage

- `src/utils/__tests__/native-installer.test.ts`: command building, PowerShell path, failure messages, `install.cmd` cleanup.
- `src/utils/__tests__/exec.test.ts`: timeouts, stdin, `unsetEnv`; real spawns of `process.execPath`.
- `src/utils/__tests__/exec-timeout.test.ts:28-37`: Windows shell timeout with `taskkill`.
- Plugin tests for agy and kimi mock `native-installer.js`; `src/cli/commands/mcp/__tests__/index.test.ts` asserts the `shell` value passed to `exec`.

### Testing Framework and Patterns

Vitest 4. Projects `unit` (`src/**/*.test.ts`) and `cli` (`tests/integration/**`). `native-installer.test.ts` mocks `../processes.js`, `../windows-path.js`, `../logger.js`, `fs/promises` and overrides `process.platform`. CI runs `unit` and `cli` on Ubuntu and on `windows-latest` (`.github/workflows/ci.yml:115-151`).

### Coverage Gaps

- `verifyInstallation` and the post-install verification branch of `installNativeAgent` have no tests (no existing case passes `verifyCommand`/`verifyPath`).
- No test of `exec` with a spaced command path, with or without shell.
- Failing verification sleeps with real timers (1s, then 2s on Windows) unless faked.

---

## 5. Configuration and Environment

### Environment Variables

`LOCALAPPDATA` (agy Windows path), `KIMI_VERSION` (pinned Kimi version for the `.ps1` installer), `VIRTUAL_ENV` (PythonCheck). Home directory comes from `os.homedir()`.

### Configuration Files

`vitest.config.ts` (project split and client-home isolation). Installer URLs are in plugin metadata.

### Feature Flags and Deployment Concerns

None found for this area.

---

## 6. Risk Indicators

- `exec.ts` is shared: its `command` argument is a full shell line for installers and user hooks (`native-installer.ts:371`, `executor.ts:450`), and a path or name elsewhere. The two uses are not distinguished by type.
- `mcp/index.ts:34` and `PythonCheck.ts:83` split spaced paths on Windows through the same `exec` behavior; neither is part of the install acceptance criteria.
- The verification branch has no unit tests.
- `success` is keyed on `verifyCommand` while the target may be `verifyPath` (`native-installer.ts:538,577`).
- Claude on Windows verifies by PATH lookup; a failure there is a different cause from shell splitting.
- Behavior of vendor installer scripts with spaced profile paths is unverified; a real install on a spaced profile would settle it.

---

## 7. Summary for Complexity Assessment

The defect is in one utility: `verifyInstallation` in `src/utils/native-installer.ts` turns on a shell for any command containing a slash or backslash, and `exec` (`src/utils/exec.ts`) concatenates the command unquoted. The shell's recorded purpose (`~` expansion) is not exercised by any caller, since all verify paths are already absolute. Three agent plugins (agy, kimi, claude) consume the path through `installNativeAgent`; they and the `install`/`update` commands are consumers only. Other version checks run without a shell, and installer script execution interpolates no local path.

There is no new technology or pattern. The file surface for the acceptance criteria is small: one source file and its test file. `exec.ts` is a shared primitive with many callers, including ones that pass whole shell command lines, so its contract has wider reach than the installer. Two other callers (`codemie mcp` on Windows, doctor's venv Python check) have the same splitting behavior outside the install flow.

Test posture: `native-installer.ts` has a unit test file with established mocks and platform override, but nothing covers verification. CI runs unit tests on both Linux and Windows. No configuration, data or migration concerns were found.

---

## 8. External References

None named by the task.
