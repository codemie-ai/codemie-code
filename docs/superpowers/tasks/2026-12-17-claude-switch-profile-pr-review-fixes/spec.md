# Claude profile switch: PR #1040 review fixes

## Goal

Close the six open review comments on PR #1040 (`review-comments.local.md`) and make `Test (Windows)` pass, with the smallest change per finding. Line references are to `bin/claude-profile-switch.js` unless stated.

## Behaviour

### 1. Reopening a stream-JSON chat (`:172-248`, `:364`)

The saved fork is always resumed, whichever profile applies, so later turns are kept. What the new launch names decides the profile:

| New launch has | Launch options | Saved profile |
|---|---|---|
| `--profile` | passed as given | ignored |
| `--provider`, `--base-url`, `--api-key` or `--jwt-token`, no `--profile` | passed as given | not prepended |
| model override only (`--model`, `-m`) | passed as given | prepended; the model applies on top |
| none of these | passed as given | prepended |

Every spelling counts (see 2). An explicit choice lasts for that launch only: `changeProfile` stays the only writer of the selection. A failed switch restarts with the selection that was running, including its launch options.

### 2. Switching profiles (`:197-200`, `:468-471`)

A switch removes the launch's `--profile`, `--provider`, `--base-url`, `--api-key`, `--jwt-token`, `--model` and `-m`, in every spelling AgentCLI accepts: `--x v`, `--x=v`, `-m v`, `-mX`, and `-m` clustered after `-s` (`-smX`, and `-sm v`, which Commander reads as `-s` plus `-m v`). For a cluster, `-m` and its value are removed and `-s` is kept. Everything else is kept, including `--timeout`, `--reasoning-effort` and Claude's own session and transport options. Tokens after `--` are not treated as options.

The terminal switching gate (`:392-394`) keeps today's matching: teaching the shared helper these attached and clustered spellings must not widen which launches get terminal switching.

The option definitions in `src/agents/core/AgentCLI.ts:104-122` and `:741` are the source of truth. `AgentCLI.ts` exports the config-only list, now local to a private method, as a constant (export only, no precedence change). A drift test compares the launcher's removed/kept classification against it and fails when an option is unclassified.

### 3. Switch hook and `--settings` (`:446-462`)

The `UserPromptSubmit` hook moves into the temporary plugin already loaded with `--plugin-dir`, as its `hooks/hooks.json`, with the same command and timeout. The launcher passes no `--settings`, so the provider's model catalog and a user's settings are untouched on every provider. Update the terminal test that asserts `--settings`; it must assert its absence and the plugin's hook.

**Required verification:** run a real Claude binary with a temporary `CLAUDE_CONFIG_DIR` and `CODEMIE_HOME` and show that the plugin hook fires and its response takes effect.

**Fallback, only if that run shows plugin hooks do not work:** keep a launcher-owned settings file, mark it so it can be told apart from a user's `--settings`, and merge it into the provider's settings file in `src/providers/core/default-agent-hooks.ts`. User values keep precedence, and the hook must still reach Claude on providers without that merge.

### 4. Saved selection format (`:175-179`)

Only JSON `{profile, sessionId}` is accepted: `profile` a non-empty string with no leading `-` or control characters, `sessionId` a UUID. A missing file means no selection. Any other content stops the launch with an error naming the file, even when the launch names a profile, because the fork is unknown. Profile existence is not checked on load. Remove the plain-text branch and its test.

### 5. Launcher errors (`bin/codemie-claude.js:18-22`)

Follow `handleSetupError` (`src/cli/commands/shared/helpers.ts:153-158`): `createErrorContext`, `logger.error` with sanitized values, `formatErrorForUser`. Exit code stays 1.

### 6. Rollback and reopen documentation (`docs/COMMANDS.md:649-702`)

Document that before rolling back, a stream-JSON user reads `$CODEMIE_HOME/claude-profile-switch/<original-uuid>.profile` (default `~/.codemie`) for `profile` and `sessionId`, then resumes with `codemie-claude --profile <profile> --resume <sessionId>` plus their usual stream options. The file survives rollback. Verify with temporary directories that AgentCLI's resume-ownership check accepts the fork id; if it prompts or refuses, document what the user will see and how to proceed.

Also document the reopen table from 1, replacing the statement at `:695-696` that the same UUID "continues the latest copy with its profile". Say that a later plain reopen sends the turns made under an explicit profile to the last switched one, and that a client passing a key or token on every launch must pass `--profile` with it.

### 7. Windows CI

Skip the `tests/integration/claude-profile-switch/` launcher and hook suites on win32, including the top-level setup in `hook.test.ts`. Its platform-independent `claude-profile-commands` block keeps running.

## Acceptance criteria

- AC1. Each row of the table in 1 holds on reopen and resumes the saved fork; the selection file is unchanged by the reopen. A test covers reopen with an explicit `--profile`: the saved fork is resumed, the saved profile is not prepended and the file is unchanged.
- AC2. Regression tests cover a model override on top of the saved profile in each spelling (`--model v`, `--model=v`, `-m v`, `-mX`, `-smX`, `-sm v`), and each provider, endpoint, key and token override suppressing the saved profile.
- AC3. After a switch, no removed option from 2 reaches the child, in any listed spelling including `-sm v` (where `-s` stays); kept options do. Tested, including the drift check against the exported list, and that `-mX` and `-sm v` launches still do not get terminal switching.
- AC4. The terminal child gets no launcher `--settings`, the plugin carries the hook, and the real-Claude verification in 3 is recorded (or the fallback is implemented and tested).
- AC5. Invalid selections (plain text, bad JSON, missing or malformed field) fail with the file named; a test covers this.
- AC6. A launcher failure prints the formatted error, is logged with context and exits 1; a test covers this.
- AC7. `docs/COMMANDS.md` describes the rollback steps, the reopen table, and that a plain reopen sends turns made under an explicit profile to the last switched one.
- AC8. `Test (Windows)` passes; Ubuntu tests stay green.
- AC9. After a failed switch, the restarted child has the same profile, provider, endpoint, credential and model arguments as before the attempt. Tested after a row-1 reopen, after a row-3 reopen and after an earlier successful switch.

No test or verification reads or writes the real `~/.codemie` or `~/.claude`.

## Non-goals

- No rollback resolver, export command or separate deployment.
- No Windows support for switching, and no change to Windows launch behaviour.
- No change to AgentCLI or ConfigLoader option precedence.
- No persistence of an explicit `--profile`, and no profile saving in terminal mode.
- No widening of which launches get terminal switching.

## Decisions

- On reopen, a model override applies on top of the saved profile, while a provider, base-url, api-key or jwt-token override means the saved profile is not prepended, over any override replacing it. (What runs when a reopen names overrides but no profile?) — automated stand-in
- A later reopen uses the last profile chosen with the switch command, over remembering an explicit `--profile`; `changeProfile` stays the only writer. — automated stand-in
- The switch hook moves into the temporary plugin, over merging settings files in the provider hook. (How to stop displacing provider settings?) — automated stand-in
- Merge into the provider settings file with a launcher-owned marker only if plugin hooks do not run on a real Claude. — automated stand-in
- Resume the saved fork under an explicit selection, over forking again on reopen.
- Remove a named set of options, checked against AgentCLI, over keeping an allowlist of Claude options.
- Export AgentCLI's config-only list for the drift test, over restating it in the test.
- Keep `--timeout` and `--reasoning-effort` across a switch, over removing them.
- Stop on an invalid saved selection, over ignoring it.
- Document the existing selection file, over adding an export command.

## Risks

- Plugin hook behaviour depends on the Claude version used.
- A client that always sends a model may name one the saved profile's provider lacks; the request fails visibly.
- An explicit or default profile can receive the shared fork history, and a later plain reopen sends it to the last switched profile; no runtime message says so.
- On win32, `bin/codemie-claude.js` already differs from main for `--switchable`, `switch-profile` and the "agent not found" message; left as is.
