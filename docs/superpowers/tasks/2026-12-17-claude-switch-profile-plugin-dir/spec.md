# Spec: terminal profile switch via a temporary plugin (`--plugin-dir`)

## Problem

In terminal mode, `runTerminal` (`bin/claude-profile-switch.js:374-452`) exposes the switch command through `--add-dir <tmp>/commands` holding `.claude/skills/codemie-switch-profile/SKILL.md`. Claude shows a workspace-trust dialog for the added directory, and the user has to accept it on every launch. A temporary plugin passed with `--plugin-dir` avoids the dialog. The task reports this as verified on Claude 2.1.351, including that the `--settings` UserPromptSubmit hook still fires. That verification is not recorded in the repo (analysis section 2), so the end-to-end run below re-checks it.

## Behavior

1. `runTerminal` creates `<tmp>/plugin/` instead of `<tmp>/commands/`:
   - `.claude-plugin/plugin.json` with `name: "codemie-cli"`.
   - `skills/switch-profile/SKILL.md` with `disable-model-invocation: true`, `argument-hint: "<profile>"`, a description, and a one-line body saying switching is unavailable if the local switch hook is disabled.
   - The user types `/codemie-cli:switch-profile <profile>`. The skill only exists so Claude accepts the command. The hook still intercepts it and blocks it, as today.
2. The child is spawned with `--settings <tmp>/settings.json --plugin-dir <tmp>/plugin`. `--add-dir` is gone. The console line asking the user to accept the temporary command directory is removed. The usage text printed at start names the new command.
3. Restarts: each spawn rebuilds its args from the original `args`. The launcher's `--plugin-dir` is appended once per spawn and is never part of `withoutOptions` input. `--fork-session`, `--session-id <forkId>`, `--resume` and `--profile` behave as in commit a04fc533.
4. Coexistence with the CodeMie plugin: `withExtensionPluginDir` (`src/providers/core/default-agent-hooks.ts:35-49`) is not modified. By reading, a plugin named `codemie-cli` at another path is neither the extension dir nor named `codemie`, so the child ends up with `--plugin-dir <ext>` and `--plugin-dir <tmp>/plugin`, each once. This is pinned by a unit test. Whether Claude accepts repeated flags is covered by the end-to-end run.
5. `bin/claude-profile-hook.js` matches both `/codemie-cli:switch-profile` and the legacy `/codemie-switch-profile`, each with an optional argument. Everything else in the hook is unchanged.
6. Stream-json mode keeps `codemie-switch-profile` for its match, its advertised command and its usage text. The shared `command` constant is split into a stream-json name and a terminal name (`codemie-cli:switch-profile`, skill directory `switch-profile`). Terminal mode uses the terminal name for usage text and the skill file.
7. `docs/COMMANDS.md:649-694`: terminal text uses the new command name and drops the "accept the directory" and "may ask again" sentences. The stream-json text keeps the old name. Any other mention found by grep is updated.

## Tests

Placement: `tests/integration/claude-profile-switch/*.test.ts`, which is picked up by the existing `cli` vitest project and is linted. `bin/` files are imported or spawned as they are. No new exports and no changes to vitest config or tsconfig. The `unit` project only covers `src/**`, so `prepareProfileFork` tests go in `src/agents/plugins/claude-code-otlp/__tests__/`, following `claude-code-otlp.transitions.test.ts`.

- Launcher tests: set `CODEMIE_HOME` to a short temp dir before a dynamic import, with `vi.resetModules()` per test. A short path keeps unix socket paths under the macOS limit. Write a global config with profiles `a` and `b` so `validateProfile` passes. Reaching `runTerminal` means stubbing `process.stdin.isTTY` and `process.stdout.isTTY`. A fake `entry` script is a temp `.js` file that records argv and the fork env as JSON and exits when it receives the IPC `switch-profile` message.
  - Terminal: first spawn has `--settings` and `--plugin-dir <dir>` with a valid `codemie-cli` manifest and skill, and has no `--add-dir`. After a switch, the restart args contain `--profile b --resume <id> --fork-session --session-id <forkId>` and exactly one launcher `--plugin-dir`. The env has `CODEMIE_CLAUDE_PROFILE_FORK=<forkId>` and `CODEMIE_CLAUDE_PROFILE_SWITCH_CHILD=1`, and the fork var is cleared on a non-fork spawn.
  - Stream-json: a fake claude entry emits frames with the fork `session_id`. Outbound ids are translated back to the original id, inbound ids to the fork id, and `codemie-switch-profile` is advertised. The legacy name is still handled.
- Hook tests: spawn `bin/claude-profile-hook.js` as a child with stdin JSON and a listening unix socket. Matching cases are the new name, the legacy name, and each with and without an argument. Non-matching cases are other prompts and `/codemie-cli:other`.
- `withExtensionPluginDir` test: add a case to `providers-core.test.ts` with a `codemie-cli`-named plugin at a different path, expecting both flags once.
- `prepareProfileFork` tests: accepted case writes `inheritedUuids`, `inheritedAgentIds` and `inheritedResolved` into the fork's parse-state, and does not read or copy the parent's state. Rejected cases: `source` is not `fork`, id differs from `CODEMIE_CLAUDE_PROFILE_FORK`, transcript basename is not `<id>.jsonl`, parent is missing from `CODEMIE_RESUME_SESSION_ID`, and the fork's state already has `sessionStartedAt` or `mainOffset`. Env vars are set and restored per test because `clean-env.ts` strips `CODEMIE_*`.
- Launcher tests need a built `dist/` (`validateProfile` imports it). The run command is `npm run build` followed by vitest.
- The failing test "keeps the name of a user command found in ~/.claude" is out of scope.

## Acceptance criteria

1. Terminal mode spawns with `--settings` and `--plugin-dir <tmp>/plugin`, with no `--add-dir`, and prints no directory-acceptance message.
2. The plugin has `.claude-plugin/plugin.json` named `codemie-cli` and one skill at `skills/switch-profile/SKILL.md` with `disable-model-invocation: true` and `argument-hint: "<profile>"`. The SKILL.md body says switching is unavailable when the local switch hook is disabled.
3. `/codemie-cli:switch-profile <p>` triggers a switch. `/codemie-switch-profile <p>` is still accepted by the hook.
4. After any number of restarts there is exactly one launcher `--plugin-dir` and one extension `--plugin-dir`, and neither is dropped. Fork args are unchanged.
5. Stream-json mode still uses `codemie-switch-profile`, and its fork-id translation works.
6. `docs/COMMANDS.md` documents the new terminal command, with no directory-acceptance step. A grep finds no terminal-mode mention of `--add-dir`, the old terminal command name or the directory-acceptance step anywhere in the repo, outside the stream-json text and the hook's legacy-name match.
7. After `npm run build`, `tsc`, `eslint` and the vitest `unit` and `cli` projects pass, with only the environmental test "keeps the name of a user command found in ~/.claude" excepted. The `agent` project is excluded because it needs network and auth.
8. End-to-end on real Claude in tmux is a gate for the two premises it settles: both `--plugin-dir` flags load (the `codemie` extension plugin and `codemie-cli`), and the hook blocks the plugin-skill prompt, with no trust dialog. Run it with `CODEMIE_CLAUDE_MODEL_PICKER_SETTINGS` set, because `--settings` is then rewritten. Record the Claude version tested and the observed result in the results, and name that version in `docs/COMMANDS.md`. If the run cannot be made, the spec is done only with these premises (two `--plugin-dir` flags, no trust dialog, hook firing) listed as unverified and the Claude version tested named.

## Non-goals

- No change to the fork logic from commit a04fc533 or to `prepareProfileFork` production code.
- No change to `withExtensionPluginDir` or the `codemie` plugin.
- No change to stream-json command naming.
- A bare `/switch-profile` alias is not provided, because Claude rejects it before the hooks run.
- A user-supplied `--plugin-dir` still disables terminal switching, since `supportsTerminalSwitching` is unchanged.
- No fix for the environmental failing test, and no vitest or tsconfig changes.
- The analytics classification of the `/codemie-cli:*` name is not traced or changed.

## Decisions

- Separate terminal and stream-json command names over a single shared constant: the terminal needs a namespaced name and the stream-json mode must keep its own.
- Hook accepts both names over only the new one: the old name is kept for compatibility, as the task states.
- Tests under `tests/integration/claude-profile-switch/` over exporting helpers from `bin/` or placing them under `src/`: least invasive, no config changes.
- Launcher tests drive the real launcher with a fake `entry` and stubbed `isTTY` over a pty: faster and deterministic, and the pty is left to the end-to-end run.
- Tests depend on a built `dist/` over mocking the `dist` imports: matches what the launcher does at runtime, with the cost that `npm run build` must run first.
- `withExtensionPluginDir` stays unmodified, with a regression test added: reading the code shows the two flags already coexist.

## Open risks

- Claude's acceptance of repeated `--plugin-dir` flags, the no-trust-dialog claim and hook firing for plugin-skill prompts rest on the task's statement. Only the end-to-end run (AC 8) settles them. If Claude does not load the plugin, the command fails silently with no fallback.
- The launcher tests fail without a built `dist/`, and the `cli` project has no build step.
- Stubbing `isTTY` in-process may be fragile. Fall back to a child process under the existing pty helper if so.
