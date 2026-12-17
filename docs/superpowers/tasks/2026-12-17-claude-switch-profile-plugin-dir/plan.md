# Terminal profile switch via temporary plugin Implementation Plan

> **For agentic workers:** Use superpowers:subagent-driven-development or superpowers:executing-plans. Steps use checkbox syntax.

**Goal:** Terminal mode exposes `/codemie-cli:switch-profile <profile>` through a temporary `--plugin-dir` plugin instead of `--add-dir`, with automated tests for the launcher, hook and fork handshake.

**Architecture:** One small names module under `bin/` is read by the launcher and the hook. `runTerminal` writes a plugin inside its `mkdtemp` dir (0700) and spawns with `--settings` and `--plugin-dir`. Tests live in `tests/integration/claude-profile-switch/` (existing `cli` project) and `src/**/__tests__/`; no vitest/tsconfig change.

**Tech Stack:** Node ESM (`bin/*.js`), TypeScript, Vitest.

**Conventions:** Do not commit; the calling flow commits. Do not run real Claude or tmux; Stage 7 owns that run. Do not touch `withExtensionPluginDir`, `prepareProfileFork` production code, `supportsTerminalSwitching`, or vitest/tsconfig. The failing test "keeps the name of a user command found in ~/.claude" is out of scope.

## Acceptance criteria

- [ ] Terminal mode spawns with `--settings` and `--plugin-dir <tmp>/plugin`, no `--add-dir`, and prints no directory-acceptance message.
- [ ] The plugin has `.claude-plugin/plugin.json` named `codemie-cli` and one skill `skills/switch-profile/SKILL.md` (`disable-model-invocation: true`, `argument-hint: "<profile>"`, body says switching is unavailable when the local switch hook is disabled).
- [ ] The hook matches `/codemie-cli:switch-profile [arg]` and still accepts `/codemie-switch-profile [arg]`; other prompts pass through.
- [ ] After any number of restarts there is exactly one launcher `--plugin-dir` and one extension `--plugin-dir`; fork args unchanged.
- [ ] Stream-json mode still uses `codemie-switch-profile`; fork-id translation works.
- [ ] `docs/COMMANDS.md` documents the new terminal command with no directory-acceptance step, names the Claude version tested and lists unverified premises. No terminal-mode mention of `--add-dir` or the old terminal command remains in the repo (outside stream-json text and the hook's legacy match).
- [ ] After `npm run build`, `tsc`, `eslint` and vitest `unit` and `cli` projects pass (except the environmental test above).

## Negative-constraint pass

- No change to fork logic or `prepareProfileFork` production code: Tasks touch only tests there (Task 5).
- No change to `withExtensionPluginDir` / `codemie` plugin: Task 4 adds a test only.
- No change to stream-json command naming: Task 2 keeps `codemie-switch-profile`; Task 3 pins it.
- No bare `/switch-profile` alias: Task 1/2 add none.
- `supportsTerminalSwitching` unchanged: not in any task.
- No vitest/tsconfig change: tests use existing include patterns.
- No `--add-dir`, no plugin outside the `mkdtemp` dir: Task 2.
- Plan arch-review notes applied: shared names module (Task 1), plugin stays in 0700 mkdtemp dir (Task 2), dist-missing skip (Task 2/3). Note 4 (a one-line notice when `supportsTerminalSwitching` rejects the arguments) is deferred, because the spec non-goal keeps `supportsTerminalSwitching` unchanged and a user `--plugin-dir` disabling terminal switching stays as is.

## Task 1: Shared command names and hook matching

**Test-first:** yes — `hook.test.ts` "matches /codemie-cli:switch-profile with and without argument" fails because the hook only matches the old name.

**Files:**
- Create: `bin/claude-profile-commands.js`
- Modify: `bin/claude-profile-hook.js:6`
- Modify: `bin/claude-profile-switch.js:16-20`
- Test: `tests/integration/claude-profile-switch/hook.test.ts`

- [ ] Create `bin/claude-profile-commands.js` exporting `STREAM_COMMAND_NAME = 'codemie-switch-profile'`, `TERMINAL_PLUGIN_NAME = 'codemie-cli'`, `TERMINAL_SKILL_NAME = 'switch-profile'`, `TERMINAL_COMMAND_NAME = \`${TERMINAL_PLUGIN_NAME}:${TERMINAL_SKILL_NAME}\``, and `switchPromptPattern()` returning a regex matching `^\/(?:codemie-cli:switch-profile|codemie-switch-profile)(?:\s+([\s\S]*))?$` built from those constants.
- [ ] In `claude-profile-hook.js:6` replace the literal regex with `switchPromptPattern()` imported from the module. The rest of the hook (socket send, block reply) is unchanged. Keep a comment that the legacy name is a defensive match, not a supported terminal path.
- [ ] Write the test: spawn `node bin/claude-profile-hook.js` with stdin JSON `{prompt, session_id, transcript_path}` and `CODEMIE_CLAUDE_SWITCH_SOCKET` pointing to a unix socket listener in a short `mkdtemp` dir (under `/tmp`, not a long path). Cases: `/codemie-cli:switch-profile b`, `/codemie-cli:switch-profile`, `/codemie-switch-profile b`, `/codemie-switch-profile` each deliver `{profile,id,transcript}` to the socket and print `decision: block`; `hello`, `/codemie-cli:other b` deliver nothing and print no block.
- [ ] Add a test that imports `bin/claude-profile-commands.js` and asserts `switchPromptPattern()` matches `'/' + TERMINAL_COMMAND_NAME` and `'/' + STREAM_COMMAND_NAME` (the pattern is anchored on a leading slash, the constants carry none).
- [ ] In `claude-profile-switch.js:16-20` build the `command` constant from the module: keep a stream-json `command` using `STREAM_COMMAND_NAME` for the stream paths (`:29`, `:202`, `:208`, `:309`, `:43`) with unchanged behaviour. Terminal usage and skill naming switch in Task 2.
- [ ] Run `npx vitest run --project cli tests/integration/claude-profile-switch/hook.test.ts`. Expected: PASS.

## Task 2: runTerminal creates a temporary plugin

**Test-first:** yes — `launcher-terminal.test.ts` "spawns with --settings and --plugin-dir and no --add-dir" fails because the launcher still passes `--add-dir`.

**Files:**
- Modify: `bin/claude-profile-switch.js:374-452`
- Test: `tests/integration/claude-profile-switch/launcher-terminal.test.ts`

- [ ] In `runTerminal` (`:377-416`) replace the `commands` dir with `<dir>/plugin` created inside the existing `mkdtemp` dir (never elsewhere, because the 0700 dir is what makes skipping the trust dialog safe). Write `.claude-plugin/plugin.json` (`{"name":"codemie-cli", ...}`, with description and version) and `skills/switch-profile/SKILL.md` with frontmatter `description`, `argument-hint: "<profile>"`, `disable-model-invocation: true`, and a one-line body: switching is unavailable if the local switch hook is disabled. Use the names module constants.
- [ ] Keep the `:394` edit: that text is a socket error reply, not stdout, so it names `/${TERMINAL_COMMAND_NAME} <profile>` as the usage. At `:425` replace the "accept the temporary command directory" message with the start-time console line `To switch profiles, type /${TERMINAL_COMMAND_NAME} <profile>`; this is the only start-time line that names the command, and it carries no directory-acceptance wording.
- [ ] Spawn args (`:433`) become `[entry, ...options, '--settings', settings, '--plugin-dir', pluginDir]`. Leave `withoutOptions` lists (`:439`) and restart arg building unchanged; the launcher flag is added per spawn only.
- [ ] Test harness: set `CODEMIE_HOME` to a short `mkdtemp` under `/tmp`, write `<home>/codemie-cli.config.json` (`version: 2`, `activeProfile: 'a'`, profiles `a`, `b`) and `vi.resetModules()`, then dynamically import the launcher. Stub `process.stdin.isTTY` and `process.stdout.isTTY` to true, restore after. `describe.skipIf(!existsSync('dist/utils/config.js'))` with a logged message "run npm run build first". Fake `entry`: temp `.js` that appends `{argv, env: fork vars}` as a JSON line to a record file, copies the plugin dir contents into the record on its first run, and counts runs by the JSON lines in the record file. On runs 1 and 2 it connects to `CODEMIE_CLAUDE_SWITCH_SOCKET`, sends `{id, profile:'b', transcript}` (a real temp transcript file, a UUID id) and then exits on the IPC `switch-profile` message. On run 3 it exits 0 without sending, so the launcher loop ends cleanly.
- [ ] Assertions (first spawn): has `--settings`, has `--plugin-dir <dir>` where `plugin.json` name is `codemie-cli` and SKILL.md has the three frontmatter facts and the body sentence; no `--add-dir`; captured stdout contains `To switch profiles, type /codemie-cli:switch-profile` and no "accept"; `CODEMIE_CLAUDE_PROFILE_FORK` unset on the non-fork spawn. (After the first switch, run 2): args contain `--profile b --resume <id> --fork-session --session-id <forkId>`, exactly one `--plugin-dir`, and env has `CODEMIE_CLAUDE_PROFILE_FORK=<forkId>` and `CODEMIE_CLAUDE_PROFILE_SWITCH_CHILD=1`. (After the second switch, run 3): there is still exactly one `--plugin-dir`, and the launcher resolves after run 3 exits.
- [ ] If stubbing `isTTY` in-process proves unworkable, run the launcher as a child under `tests/helpers/pty-session.ts` instead; keep the same assertions.
- [ ] Run `npm run build && npx vitest run --project cli tests/integration/claude-profile-switch/launcher-terminal.test.ts`. Expected: PASS.

## Task 3: Stream-json launcher tests

**Test-first:** no — characterization tests pinning existing behaviour (stream-json naming and fork-id translation); production code is unchanged.

**Files:**
- Test: `tests/integration/claude-profile-switch/launcher-stream.test.ts`

- [ ] One step: drive `handleClaudeProfileSwitch` with args containing `--input-format stream-json --output-format stream-json --session-id <uuid>` and a fake claude entry that emits an `initialize` response and `system/init` frames with the fork `session_id` and reads stdin frames to a record file. Use a short `CODEMIE_HOME` (`/tmp/cm-xx`; macOS socket path limit) and the same config and dist-skip as Task 2. Assert: `codemie-switch-profile` is advertised in `commands` and `slash_commands`; outbound `session_id` is translated back to the original id after a switch and inbound ids are translated to the fork id; a user message `/codemie-switch-profile b` is handled as a switch (the legacy name still works here); `codemie-cli:switch-profile` is not advertised.

## Task 4: Extension plugin coexistence regression test

**Test-first:** no — characterization test, `withExtensionPluginDir` is unchanged and already satisfies it.

**Files:**
- Test: `src/providers/core/__tests__/providers-core.test.ts:460-507`

- [ ] One step: following the neighbouring dedupe tests, add a case where `--plugin-dir <tmp>/plugin` points to a temp dir with a `.claude-plugin/plugin.json` named `codemie-cli`, with `CODEMIE_CLAUDE_EXTENSION_DIR` set to another dir. Assert the result contains `--plugin-dir <ext>` once and `--plugin-dir <tmp>/plugin` once, and the user plugin is still present.

## Task 5: prepareProfileFork unit tests

**Test-first:** no — tests for existing production code (a04fc533); the code is not changed.

**Files:**
- Test: `src/agents/plugins/claude-code-otlp/__tests__/claude-code-otlp.profile-fork.test.ts`

- [ ] One step: copy the mock/setup scaffold from `claude-code-otlp.transitions.test.ts:1-90`; `CODEMIE_HOME` temp dir; set and restore `CODEMIE_SESSION_ID`, `CODEMIE_AGENT=claude`, `CODEMIE_RESUME_SESSION_ID=<parent>`, `CODEMIE_CLAUDE_PROFILE_FORK=<id>` per test. Write a parent transcript `<parent>.jsonl` with message uuids next to `<id>.jsonl`. Call `transitionGate` with a SessionStart input via the private cast. Accepted: `loadParseState(id)` has `inheritedUuids`, `inheritedAgentIds`, `inheritedResolved === true`, and the parent's parse-state file is not read (seed it with a distinctive field and assert it is not copied). Rejected (no inherited fields saved): `source !== 'fork'`; id differs from the fork env; transcript basename not `<id>.jsonl`; parent not in `CODEMIE_RESUME_SESSION_ID`; fork state already has `sessionStartedAt`, and separately `mainOffset`.
- [ ] Run `npx vitest run --project unit src/agents/plugins/claude-code-otlp/__tests__/claude-code-otlp.profile-fork.test.ts src/providers/core/__tests__/providers-core.test.ts`. Expected: PASS apart from the known environmental test.

## Task 6: Docs

**Test-first:** no — documentation only.

**Files:**
- Modify: `docs/COMMANDS.md:649-694`

- [ ] One step: terminal text uses `/codemie-cli:switch-profile <profile>`, drops the "accept the directory" and "may ask again" sentences (`:659-661`, `:669-671`). Add a short note: the temporary plugin `codemie-cli` is loaded with `--plugin-dir` and is separate from the installed `codemie` plugin (merging the skill into `codemie` was the rejected alternative). Name the Claude version tested as 2.1.351 as reported by the requester and state that two `--plugin-dir` flags, no trust dialog and hook firing are unverified until the end-to-end run; Stage 7 updates this line with the observed result. Keep the stream-json text (`:682-694`) with `codemie-switch-profile`. Then grep the repo (`--add-dir`, `codemie-switch-profile`, "command directory") and fix any other terminal-mode mention.
- [ ] Run `npm run build`, `npx tsc --noEmit`, `npx eslint tests src`, then `npx vitest run --project unit --project cli`. Expected: green except the known environmental test.
