# Claude profile switch: PR #1040 review fixes - implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development or superpowers:executing-plans.

**Goal:** close the six PR #1040 review comments and make `Test (Windows)` pass, per `spec.md`.

**Architecture:** all behaviour changes stay in `bin/`; the only `src/` change is exporting one constant. One parser classifies launch overrides for both reopen and switch; the switch hook moves into the temporary plugin.

**Tech stack:** Node ESM, Commander, Vitest (`cli` project).

**Rules:** commit per task using the repository's existing convention. Never read or write the real `~/.codemie` or `~/.claude`; set temporary `CODEMIE_HOME` and `CLAUDE_CONFIG_DIR`. Run only the affected suites: `npm run build`, then `npx vitest run --project cli tests/integration/claude-profile-switch`.

Paths below: `switch.js` = `bin/claude-profile-switch.js`, `T/` = `tests/integration/claude-profile-switch/`.

---

### Task 1: Verify plugin hooks on a real Claude

Test-first: no - external behaviour check that gates Task 2.

**Files:**
- Create: `docs/superpowers/tasks/2026-12-17-claude-switch-profile-pr-review-fixes/verification-plugin-hook.local.md`

- [ ] In a `mktemp -d` directory build the plugin exactly as Task 2 will write it (`.claude-plugin/plugin.json` named `codemie-cli`, the skill, `hooks/hooks.json` running `bin/claude-profile-hook.js`), listen on a temporary unix socket that replies `{"reason":"switched"}`, and run the real `claude` with temporary `CLAUDE_CONFIG_DIR` and `CODEMIE_HOME`, `CODEMIE_CLAUDE_SWITCH_SOCKET`, `--plugin-dir`, a second `--settings` file holding a `modelPicker` catalog, and the prompt `/codemie-cli:switch-profile b` (`-p --output-format stream-json --verbose`, dummy `ANTHROPIC_API_KEY`, `ANTHROPIC_BASE_URL=http://127.0.0.1:9`; use an interactive run if `-p` cannot show it). Pass: the socket receives the request and the prompt is blocked with `switched`. Record `claude --version`, the command and the output.
- [ ] If it fails, stop and report. The spec's fallback (marked settings file merged in `default-agent-hooks.ts`) is not designed; do not improvise it.

### Task 2: Move the switch hook into the temporary plugin

Test-first: yes - `T/launcher-terminal.test.ts`: child argv has no `--settings` and the plugin's `hooks/hooks.json` carries the `UserPromptSubmit` command with `timeout: 10`.

**Files:**
- Modify: `bin/claude-profile-switch.js:446-462`
- Test: `tests/integration/claude-profile-switch/launcher-terminal.test.ts`

- [ ] Rewrite the test at `:111-122`; have the fake entry (`:34-40`) also record `hooks/hooks.json` as `entry.plugin.hooks`. Build and run; expect failure.
- [ ] In `runTerminal`, write the same `{ hooks: { UserPromptSubmit: [...] } }` object to `join(pluginDir, 'hooks', 'hooks.json')` (create the directory), delete `settings.json` and drop `'--settings', settings` from the spawn. Build, run; expect pass.

### Task 3: One classification of launch overrides

Test-first: yes - new `T/options.test.ts`: every spelling is removed, kept options survive, the classification covers AgentCLI's config-only list, and `-mX` / `-sm v` launches are not terminal-switchable.

**Files:**
- Modify: `bin/claude-profile-switch.js:142-150,468-469`
- Modify: `src/agents/core/AgentCLI.ts:740-741`
- Test: `tests/integration/claude-profile-switch/options.test.ts`

- [ ] In `AgentCLI.ts` move the `configOnlyOptions` array to module scope as `export const CONFIG_ONLY_OPTIONS` (export only, no behaviour change).
- [ ] Write the test (no `dist/` needed, runs on every platform). Table cases: `--x v` and `--x=v` for `--profile --provider --base-url --api-key --jwt-token --model`; `-m v`, `-mX`, `-smX` (leaves `-s`), `-sm v` (leaves `-s`); kept: `--timeout 5`, `--reasoning-effort high`, `--session-id <uuid>`, `--input-format stream-json`; everything after `--` untouched. Drift case: `Object.values(SWITCH_REMOVED_OPTIONS)` plus `SWITCH_KEPT_OPTIONS` contains every `CONFIG_ONLY_OPTIONS` entry, with no overlap. Gate case: with TTY stubbed, `handleClaudeProfileSwitch` returns `false` for `['-mfoo']` and `['-sm', 'x']`.
- [ ] Add to `switch.js`; leave `withoutOptions` and `supportsTerminalSwitching` unchanged so the gate keeps today's matching:

```js
export const SWITCH_REMOVED_OPTIONS = {
  '--profile': 'profile', '--provider': 'provider', '--base-url': 'baseUrl',
  '--api-key': 'apiKey', '--jwt-token': 'jwtToken', '--model': 'model', '-m': 'model',
};
export const SWITCH_KEPT_OPTIONS = ['timeout', 'silent', 'status', 'reasoningEffort', 'analyticsReport'];
// returns { rest: string[], named: Set<string> } (named holds the values above)
export function splitOverrides(args) {}
```

  Rules: stop at `--` (copy the remainder); exact flag consumes the next token; `--x=v` consumes itself; `/^-(s*)m(.*)$/s` means `model`, keeps `-` + the `s` run when non-empty, and consumes the next token when the attached value is empty.
- [ ] In `runTerminal`, build restart options as `withoutOptions(splitOverrides(args).rest, ['--session-id', '--resume', '-r'])` plus the existing `-c`/`--continue` filter. Build, run `options.test.ts` and `launcher-terminal.test.ts`; expect pass.

### Task 4: Accept only the JSON selection

Test-first: yes - `T/launcher-stream-restart.test.ts`: plain text, bad JSON, empty file, missing or malformed `profile` / `sessionId` each reject with an error naming the file, also when `--profile` is passed, and spawn no child.

**Files:**
- Modify: `bin/claude-profile-switch.js:175-179`
- Test: `tests/integration/claude-profile-switch/launcher-stream-restart.test.ts:149-160`

- [ ] Delete the legacy test; add an `it.each` for the cases above (give `lifetime` an `extraArgs: string[] = []` parameter appended to `args`). Run; expect failure.
- [ ] When `saved !== undefined`, require `frame(saved)` to have a non-empty string `profile` without leading `-` or control characters (same predicate as `:69`; extract it) and a UUID `sessionId`; otherwise throw `'Invalid saved profile selection: ' + paths.profile`. Do this before `claimSocket`. No profile-existence check. Build, run; expect pass.

### Task 5: Reopen precedence, switch stripping and failed-switch restart

Test-first: yes - `T/launcher-stream-restart.test.ts`: reopen rows, post-switch argv and failed-switch argv as listed below.

**Files:**
- Modify: `bin/claude-profile-switch.js:195-203,286-322,364`
- Test: `tests/integration/claude-profile-switch/launcher-stream-restart.test.ts`

- [ ] Tests, all with a saved `{profile: 'b', sessionId: fork}`:
  - explicit `--profile a`: resumes `fork`, no `--profile b`, selection file byte-identical (AC1);
  - `--model v`, `--model=v`, `-m v`, `-mX`, `-smX`, `-sm v`: `--profile b` prepended and the override kept;
  - `--provider`, `--base-url`, `--api-key`, `--jwt-token` (both forms): no `--profile b`;
  - after a successful switch from a launch carrying every removed option (including `-sm v`, where `-s` stays): none reaches the child, `--timeout` does (AC3);
  - failed switch after a row-1 reopen, after a row-3 reopen, and after an earlier successful switch (add profile `c`): the restarted child's profile/provider/endpoint/credential/model args equal the previous child's (AC9). Force the failure in `FAKE_ENTRY`: answer the replayed `initialize` with `subtype: 'error'` when `--profile` equals `process.env.TEST_FAIL_PROFILE`;
  - `apply_flag_settings` carrying `settings.model` and `settings.env` sent before a switch is replayed to the new profile without those two keys, and unchanged on a failed-switch restart.
- [ ] Hold the running selection as an argument list, computed once:

```js
const named = splitOverrides(args).named;
const explicit = ['profile', 'provider', 'baseUrl', 'apiKey', 'jwtToken'].some((key) => named.has(key));
let running = profile && !explicit ? ['--profile', profile, ...args] : args;
```

  `start(launchArgs, resume, forkId)` has no profile logic: it only strips `--session-id --resume -r` when resuming and appends the resume/fork flags. `changeProfile` starts `['--profile', next, ...splitOverrides(args).rest]` and assigns it to `running` only after the selection file is renamed; the catch restarts `running`. First spawn: `start(running, activeId !== id)`. `changeProfile` stays the only writer of the file.
- [ ] `restoreSettings` takes a flag, set only for the new-profile child, that omits `model` and `env` from a replayed request's `request.settings`. Build, run both stream suites; expect pass.

### Task 6: Formatted and logged launcher errors

Test-first: yes - new `T/launcher-errors.test.ts`: `node bin/codemie-claude.js switch-profile` with a temp `CODEMIE_HOME` exits 1, prints the formatted error with the usage text, and the message appears in a file under `<CODEMIE_HOME>/logs`.

**Files:**
- Modify: `bin/codemie-claude.js:17-22`
- Test: `tests/integration/claude-profile-switch/launcher-errors.test.ts`

- [ ] Write the test (`describe.skipIf(!built || process.platform === 'win32')`); run; expect failure.
- [ ] Follow `handleSetupError` (`src/cli/commands/shared/helpers.ts:153-158`), importing dynamically inside the catch from `../dist/utils/{errors,logger,security}.js`: `createErrorContext(error)`, `logger.error('Failed to launch codemie-claude', sanitizeLogArgs(context)[0])`, `console.error(formatErrorForUser(context))`, `process.exitCode = 1` (no `process.exit`). Build, run; expect pass.

### Task 7: Skip launcher and hook suites on Windows

Test-first: no - platform gating; only Windows CI exercises it.

**Files:**
- Modify: `tests/integration/claude-profile-switch/launcher-stream.test.ts:46`
- Modify: `tests/integration/claude-profile-switch/launcher-stream-restart.test.ts:44`
- Modify: `tests/integration/claude-profile-switch/launcher-terminal.test.ts:52`
- Modify: `tests/integration/claude-profile-switch/hook.test.ts:23-57`

- [ ] Add `|| process.platform === 'win32'` to the three `skipIf` conditions. In `hook.test.ts` move the top-level `beforeAll`/`afterAll` inside `describe.skipIf(process.platform === 'win32')('claude-profile-hook', ...)`; `claude-profile-commands` stays unskipped. Run the directory; expect pass.

### Task 8: Document switching, reopen and rollback

Test-first: no - documentation.

**Files:**
- Modify: `docs/COMMANDS.md:649-702`

- [ ] Verify with temporary `CODEMIE_HOME` / `CLAUDE_CONFIG_DIR` whether AgentCLI's resume-ownership check (`AgentCLI.ts:537`) accepts a fork id; if it prompts or blocks, document what the user sees and how to proceed.
- [ ] Update `:659-670` (the plugin now carries the hook; record the Task 1 result and Claude version). Replace `:695-696` with the spec's reopen table and state: the saved fork is always resumed; a plain reopen sends turns made under an explicit profile to the last switched one; a client passing a key or token on every launch must pass `--profile` with it.
- [ ] Add rollback steps: before rolling back, read `$CODEMIE_HOME/claude-profile-switch/<original-uuid>.profile` (default `~/.codemie`) for `profile` and `sessionId`, then run `codemie-claude --profile <profile> --resume <sessionId>` with the usual stream options. The file survives rollback and is the only pointer to the fork: deleting it (for example to clear an invalid-selection error) loses the fork id.
