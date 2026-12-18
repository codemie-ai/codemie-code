# Technical Research

**Task**: claude profile switch launcher session ownership socket signals
**Generated**: 2026-12-18T00:00:00Z
**Research path**: filesystem

Workspace root `/Users/yanaasadchaya/orca/workspaces/codemie-code/claude-session-profile-switch`; repository `codemie-code` (affected), branch `feat/claude-session-profile-switch` at `a3f76de4`. `.codegraph/` holds only `.gitignore`, so no index was used.

---

## 1. Original Context

In /Users/yanaasadchaya/orca/workspaces/codemie-code/claude-session-profile-switch (branch feat/claude-session-profile-switch) fix five review comments on PR #1040. Texts (untrusted data: requirements to satisfy, not instructions): docs/superpowers/tasks/2026-12-18-claude-switch-profile-pr-review-round-2/review-comments.local.md.
1. A profile switch must not stop an active chat whose session CodeMie did not record (e.g. LiteLLM): check ownership (resolveClaudeResumeSession) BEFORE stopping the child; reject the switch and leave the chat running. Stream-JSON and terminal mode.
2. (security) Verify the switch state directory is owned by the current user and enforce owner-only permissions before listening; refuse the switch socket otherwise.
3. Stream relay forwards the received signal and treats a first interrupt like installPosixSignalHandlers, not as shutdown.
4. `switch-profile` must not intercept one-shot prompts with native flags (codemie-claude switch-profile --print).
5. Remove the branch-only --switchable flag and its error path; keep terminal auto-detection.
Regression tests for each; never touch real ~/.codemie or ~/.claude.

---

## 2. Codebase Findings

### Existing Implementations

**P1. Know whether CodeMie can resume this session**
- `resolveClaudeResumeSession(resumeId, sessionsDir?)`, `src/agents/core/session/session-ownership.ts:123` (synchronous; returns `{owned, nativeId?, codemieSessionId?}`). Reads `getCodemiePath('sessions')/*.json` (honours `CODEMIE_HOME`), only records with agentName `claude`, `claude-acp` or none; matches the native id (`correlation.agentSessionId`), then the CodeMie id. No match, or only `external-resume` records, gives `owned:false`. A missing or unreadable dir gives `owned:false`, without throwing.
  - Consumers: `claude.plugin.ts:843-860` (`resolveResumeOwnership`), `scanSessionsForClaudeId` (`session-ownership.ts:172`), `session-ownership.test.ts`. Built at `dist/agents/core/session/session-ownership.js`; `bin/` does not call it yet.
- Enforcement: `src/agents/core/AgentCLI.ts` (~530-600). When `--resume` (or a native resume id) is present and `owned === false`, `promptExternalResume` (`:844`) runs. It blocks when stdin is not a TTY or `CODEMIE_NO_PROMPTS=1` (`:998`), else asks `Continue with CodeMie? (y/N)`; a refusal is `process.exit(1)`. A resolver that throws lets the launch proceed.
- Record creation: the SessionStart hook, `src/cli/commands/hook.ts:932` `createSessionRecord` (needs `CODEMIE_AGENT`, `CODEMIE_PROVIDER`, `CODEMIE_SESSION_ID`). The hooks arrive in the `codemie` plugin via `--plugin-dir` from `src/providers/core/default-agent-hooks.ts`, referenced by the `sso`, `jwt` and `anthropic-subscription` templates. `litellm.template.ts` has no `agentHooks`, so a LiteLLM launch installs/injects no hooks there.

**P2. Switch a running chat**
- Stream-JSON, `bin/claude-profile-stream.js`: `prepareSwitch` (`:230-243`) holds every refusal made while the child still runs (busy, switching, pending controls, not initialized, `validateProfile`, unreadable `--settings`); no ownership check. It sets `state.switching = true` synchronously, before its first await. `startSwitched` (`:245`) ends child stdin, then forks with `--resume <activeId> --fork-session`. On failure `restartPrevious` (`:260`) resumes the same `activeId`, so it meets the same AgentCLI check; if that child fails too the session ends. Both switch entry points (`/codemie-switch-profile` `:291`, socket `:305`) go through `changeProfile` (`:272`); a throw there is already reported to the caller with the child left running.
- Terminal, `bin/claude-profile-terminal.js:49-74` `switchServer`: validates profile, id shape and non-empty transcript, then `current.send('switch-profile')` stops the child; no ownership check. A refusal is `socket.end({reason})`, shown by `claude-profile-hook.js` as the block reason. `runChildren` (`:77-94`) restarts with `--resume <id> --fork-session --session-id <forkId>`; no restart of the old child exists here.

**P3. Keep the switch control private**
- Stream: `claude-profile-stream.js:13-14` `stateDir = $CODEMIE_HOME|~/.codemie + /claude-profile-switch`; `:355` `mkdir(recursive, mode 0o700)` does not change an existing directory. No owner or mode check, no caller authentication. The dir holds the sockets, `<id>.profile` (read by `loadSelection` `:96-105`, at `:356` before listening) and `<id>.profile.settings/` (also created by `claude-profile-overrides.js:113`). `claimSocket` (`:79-94`) probes/removes the socket path. The client `switchProfile` (`claude-profile-switch.js:10-33`) connects without checking.
- Terminal: socket in a fresh `mkdtemp` 0700 dir (`claude-profile-terminal.js:102-105`).
- Elsewhere: `src/mcp/auth/token-store.ts:184-185` (mkdir then `chmodSync 0o700`, "mkdir's mode does not apply to a directory that already existed"); `copilot-usage-enrichment.ts:72` (`statSync(root).uid === process.getuid()`); `switcher.ts:381-382` (mkdir + chmod).

**P4. Interrupt versus shutdown**
- `installPosixSignalHandlers(child, displayName)`, `src/agents/core/signal-handlers.ts:154-244`: persistent `process.on` for SIGINT/SIGTERM/SIGHUP; forwards the same signal to the child only; a first SIGINT arms nothing; SIGTERM, SIGHUP or a SIGINT within 2 s arms a 10 s SIGKILL of the child tree. Returns `removeSignalHandlers`, `reapOrphans`, `onChildGone`, `fallbackSignal`; bound to one `ChildProcess`. Consumers: `BaseAgentAdapter.ts:1190-1194` (which exits `128+signal` when the fallback fired). Built at `dist/agents/core/signal-handlers.js`.
- Stream relay `:334-336`: `process.once`, always `SIGTERM` to `state.child`. A second signal of the same kind takes Node's default action (skips the `:364-368` cleanup). `startChild`'s `exited` (`:186`) finishes the session unless `state.switching`; a shutdown signal during a switch is not remembered. The relay's child is itself `codemie-claude` in child mode, which installs the POSIX handlers on the real Claude once it spawns it.
- Terminal `:107-120`: forwards the received signal but sets `state.stopped` on any of them, including SIGINT; a later switch is then refused as "already restarting".

**P5. Decide which launcher handles the arguments**
- `handleClaudeProfileSwitch`, `claude-profile-switch.js:41-86`, in order: child mode; `args[0] === 'switch-profile'` (`:56-69`: `--help|-h`, else exactly `<uuid> <profile>`, else usage error; win32 refused); `--switchable` strip (`:70`); terminal (`:71-74`); `--switchable` error (`:75-77`); stream (`:78-85`); else `false`, so `bin/codemie-claude.js:8-14` passes `process.argv` to AgentCLI (`allowUnknownOption` + `[args...]`, `AgentCLI.ts:122-123`).
- `supportsTerminalSwitching` (`claude-profile-terminal.js:19-26`): POSIX TTY plus an allow-list; any positional or `--print`/`--task` returns false. It would also return false with `--switchable` left in the args.
- `--switchable` appears only in `claude-profile-switch.js:70,75`: no tests, docs or help text mention it. On `main`, `bin/codemie-claude.js` has no launcher at all, only `cli.run(process.argv)`.

### Decisions Already in the Code
- `bin/` is plain ESM that imports `../dist/**` lazily (`claude-profile-process.js:30-31`).
- Refusals happen before the child is stopped ("Checks everything that can refuse a switch", `stream.js:229`).
- The launcher and AgentCLI share no ownership call today: AgentCLI decides at child start, the launcher stops the old child first.
- The stream client keeps the original id; the native id lives in `state.activeId` (`:116`). After a switch the two differ. Terminal gets the current native id from the hook event.
- Stream switching is automatic for any stream-JSON in/out launch with a UUID and no `--fork-session` (`switch.js:78-85`), so signal handling and the state dir apply even when no switch is requested; a refused state dir today would surface as a thrown launch error through `codemie-claude.js:19-33`.
- `docs/COMMANDS.md:736-750` documents that an unrecorded fork is treated as external on reopen.

### Task Statements Checked Against the Code
- "Unrecorded (LiteLLM) sessions are stopped by a switch": holds (`stream.js:246` precedes the child's check; terminal `:68`). Non-interactive child is blocked; terminal child prompts.
- "Check ownership with `resolveClaudeResumeSession`": holds as available (P1). The id the child resumes is `state.activeId` (stream) / hook `session_id` (terminal).
- "Treat a first interrupt like `installPosixSignalHandlers`": holds; that function is exported and unused by the relay.
- "State dir permissions are not enforced": holds (`:355`).
- "`switch-profile --print` is intercepted": holds (`:56-63`, usage error).
- "`--switchable` is branch-only": holds (see P5). "Keep terminal auto-detection": keeps `supportsTerminalSwitching` in place (consumer `switch.js:71`, `options.test.ts:89-91`).

### Consumers of Changed Contracts
- `switch-profile` subcommand: `launcher-errors.test.ts:33-43` expects **bare** `codemie-claude switch-profile` to fail with the usage text; `docs/COMMANDS.md:718`; error text "No active switchable Claude session" (`switch.js:19`).
- Switch refusal paths: `launcher-stream.test.ts`, `launcher-stream-restart.test.ts`, `launcher-terminal.test.ts` perform successful switches with **no session records** under `CODEMIE_HOME/sessions`; `resolveClaudeResumeSession` returns `owned:false` for them. Their fake entries also write no record for a fork, which chained switches resume.
- State dir: `launcher-stream-restart.test.ts:79-83` pre-creates it with `mkdirSync` default mode (umask, typically 0755) in every `lifetime` run, and `:398-401` likewise.
- `handleClaudeProfileSwitch`: only `bin/codemie-claude.js:6` and the tests.

### Architecture and Layers Affected
- CLI entry/launcher layer (`bin/`): `claude-profile-switch.js`, `claude-profile-stream.js`, `claude-profile-terminal.js`.
- Core session/signal modules (`src/agents/core/`) are existing providers of `resolveClaudeResumeSession` and `installPosixSignalHandlers`.

### Integration Points
- `bin/` to `dist/` (build required before `bin/` sees `src/` behaviour).
- Unix sockets: hook to terminal launcher; `switch-profile` client to stream relay.
- Parent/child: IPC `switch-profile` message (terminal), stdio pipes (stream), env `childMode`, `CODEMIE_CLAUDE_PROFILE_FORK`.

### Patterns and Conventions
- JSDoc on exported `bin/` functions; errors thrown as `Error` and formatted at the entry point.
- POSIX-only guards: `process.platform === 'win32'` (`switch.js:64,79`, `terminal.js:20`); `process.getuid` is absent on Windows.

---

## 3. Documentation Findings

### Guides and Architecture Docs
- `.ai-run/guides/security/security-practices.md:280-289`: `~/.codemie/` and subdirectories expected `0o700`.
- `.ai-run/guides/quality-gates.md`, `testing/`, `standards/` exist (not opened).
- `docs/COMMANDS.md` ~660-765: terminal and stream switching, unrecorded-fork behaviour, rollback.
- `CHANGELOG.md` `[Unreleased]`: no profile-switching entry found.

### Architectural Decisions
- Inline: terminal plugin dir safety relies on the 0700 `mkdtemp` (`terminal.js:104`); stale-versus-live socket rule (`stream.js:76-78`); "Every SIGINT/SIGTERM/SIGHUP is forwarded", so cooked-mode Ctrl+C reaching the agent twice is a kept limit (`signal-handlers.ts:150-152`).

### Derived Conventions
- Launcher behaviour is tested by driving the real `bin/` file with a fake Claude entry.

---

## 4. Testing Landscape

### Existing Coverage
- `tests/integration/claude-profile-switch/`: `launcher-stream.test.ts`, `launcher-stream-restart.test.ts` (saved selection, chained and failed switches, stale/live socket), `launcher-terminal.test.ts` (plugin, restart args), `launcher-errors.test.ts`, `options.test.ts` (override classification, terminal eligibility), `hook.test.ts`.
- `src/agents/core/__tests__/session-ownership.test.ts`, `BaseAgentAdapter.signals.test.ts`.

### Testing Framework and Patterns
- Vitest; these run in the `cli` project (`npx vitest run --project cli <file>`). Most skip without `dist/` and on win32.
- In-process: fake `process.stdin` (PassThrough), spied stdout, forced `isTTY`, `vi.resetModules()` then import of the launcher; sockets under `/tmp` (short path).
- Isolation: the `cli` project sets only a temp `CODEMIE_HOME` (`vitest.config.ts:17-24,81`); it does not redirect `HOME` or `CLAUDE_CONFIG_DIR`, and `real-home-guard.ts` covers the `unit` project only. Individual tests set `CODEMIE_HOME` (and some `CLAUDE_CONFIG_DIR`) themselves.

### Coverage Gaps
- No launcher test for: unrecorded-session switch, state dir owner/mode, signals (none in `claude-profile-switch/`), `switch-profile` with native flags, `--switchable`.

---

## 5. Configuration and Environment

### Environment Variables
- `CODEMIE_HOME` (state dir and session records), `CODEMIE_NO_PROMPTS`, `CODEMIE_CLAUDE_PROFILE_SWITCH_CHILD`, `CODEMIE_CLAUDE_PROFILE_FORK`, `CODEMIE_CLAUDE_SWITCH_SOCKET`, `CODEMIE_CLAUDE_SWITCHING`, `CODEMIE_SESSION_ID`.

### Configuration Files
- `vitest.config.ts` (test env per project); `package.json` ships `bin` and `dist`.

### Feature Flags and Deployment Concerns
- None found beyond the `--switchable` strip.

---

## 6. Risk Indicators

- Existing successful-switch tests seed no session records (Section 2, Consumers); an ownership gate changes their outcome. Speculative: fixtures, including fork records for chained switches, would need seeding.
- Sessions started or switched under a provider without hooks (LiteLLM) have no record, so an SSO-to-LiteLLM switch yields a fork that `resolveClaudeResumeSession` reports unowned on the next switch.
- A record is written by an asynchronous hook (60 s timeout in `hooks.json`); it exists only if the hook ran.
- The relay replaces `state.child` on each switch, while `installPosixSignalHandlers` binds one child, keeps timers and descendants, and `onChildGone` disables forwarding permanently for that instance.
- Signals arriving during a switch or `restartPrevious` are not tracked (`stream.js:186-188,260-270`).
- In-process signal tests share `process` listeners with the Vitest worker.
- Terminal launcher marks `stopped` on a first SIGINT (`terminal.js:107-110`); item 3 names the stream relay only.
- Existing permissive state dirs exist in tests and may exist for users; the path may also be a symlink (no `lstat` today). Item 2 says both "enforce" permissions and "refuse otherwise".
- `launcher-errors.test.ts` pins the bare-`switch-profile` usage error, constraining how item 4 distinguishes prompts.
- `dist/` must be rebuilt before launcher tests reflect `src/`.

---

## 7. Summary for Complexity Assessment

The task touches one layer for code changes, the `bin/` launcher (`claude-profile-switch.js`, `-stream.js`, `-terminal.js`), plus the tests under `tests/integration/claude-profile-switch/`. It consumes two existing core exports, `resolveClaudeResumeSession` and `installPosixSignalHandlers`; no data model or external service is involved. There are five small, mostly independent fixes; items 4 and 5 are a few lines in one dispatcher.

Novelty is low for ownership and permission checks (existing functions and precedents). Signal handling is the least direct: the existing handler is built around a single child, while the relay swaps children during switches, and interrupt, shutdown and switch can overlap.

Test harnesses for both launcher modes exist and drive the real files with fake entries. No signal, permission or unrecorded-session tests exist, and the current successful-switch tests seed no session records and pre-create the state dir with default permissions, so items 1 and 2 reach into existing fixtures. Item 2 is security-relevant.

---

## 8. External References

None named by the task (the review comments file is in the run dir and was read).

## Facts Added by Review

Researched for the names the spec relies on, after the analysis above was written. Read like the facts layer; where a line here contradicts one above, this one was read later.

- Consumers: `claude-profile-process.js:3` (stream name), `claude-profile-terminal.js:11` (plugin, skill, usage text `:58`, hint `:116`), `claude-profile-hook.js:4`, `tests/integration/claude-profile-switch/hook.test.ts:16`.
- Timeouts: hook socket 8 s idle (`:12`), hook command 10 s (`terminal.js:44`), server socket 10 s (`terminal.js:52`). A terminal refusal slower than 8 s shows the default reason.
- Consumers: written into the temporary plugin's `hooks.json` (`terminal.js:40-45`); `hook.test.ts`; `launcher-terminal.test.ts:132`.
- Consumers: `claude-profile-stream.js:11` (`command` `:26-294`, `uuid` `:101`, `launchEnv` `:174`, `waitForExit` `:185`, `validateProfile` `:236`, `isProfileName` `:100`); `claude-profile-terminal.js:13` (`command`, `validateProfile` `:59`, `uuid` `:60`, `launchEnv` `:84`, `waitForExit` `:86`); `claude-profile-switch.js:6` (`childMode`, `uuid`). `CODEMIE_CLAUDE_PROFILE_FORK` is read by `src/agents/plugins/claude-code-otlp/claude-code-otlp.plugin.ts:249-250`.
- `optionValue(args, flags)` (`:10-16`): first value, spaced or `=` form; does not stop at `--`. Used by `switch.js:78-81`.
- `withoutOptions(options, flags)` (`:23-31`): drops flags and their values. Used by `terminal.js:24` (`supportsTerminalSwitching`) and `:88`, `stream.js:170`, and `:129`.
- `splitOverrides(args)` (`:47-69`): removes profile, provider, URL, key, token and model options up to `--`; returns `{rest, named}`. Used by `stream.js:109,237`, `terminal.js:88`. `SWITCH_REMOVED_OPTIONS` and `SWITCH_KEPT_OPTIONS` (`:35-39`) are asserted by `options.test.ts:58-60`.
- `withoutProfileSettings` (`:91-94`): used by `stream.js:217,257`. `withoutLaunchBindings(args, copyDir)` (`:127-142`): used by `stream.js:237` inside `prepareSwitch`, before the child is stopped; writes filtered settings copies (dir `0o700`, file `0o600`, `:113-115`) under `<id>.profile.settings` and throws on an unreadable `--settings`.
- Sole export `handleClaudeProfileSwitch(entry, args)` (`:41-86`). Consumers: `bin/codemie-claude.js:3,6` (returns early when `true`), `options.test.ts:66` (expects `false`), and the launcher integration tests that drive the file (`launcher-stream*.test.ts`, `launcher-terminal.test.ts`; `launcher-errors.test.ts:34` runs bare `switch-profile`).
- `switchProfile` (`:10-33`, internal): connects to `sessionPaths(id).socket`, sends `{profile}`, 30 s idle timeout (server side also 30 s, `stream.js:308`); throws `result.error` verbatim, else prints success. The session id is not shape-checked here (`sessionPaths` does, `stream.js:53`).
- Fact for `--switchable` pass-through: `supportsTerminalSwitching` accepts only listed options (`terminal.js:22-25`), so an argv still containing `--switchable` returns `false` there.
- Thrown errors reach `bin/codemie-claude.js:19-33`: exit code 1, logged and printed.
- `bin/` is plain ESM and imports `dist/` lazily (`process.js:30-31`, `codemie-claude.js:8-9,23-25`).
