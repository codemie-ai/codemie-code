# Technical Research

**Task**: claude profile switch launcher settings stream-json
**Generated**: 2026-12-17T00:00:00Z
**Research path**: filesystem

Workspace root: `/Users/yanaasadchaya/orca/workspaces/codemie-code/claude-session-profile-switch` (repo id `codemie-code`, HEAD `88c6ba1f`, merge base with `origin/main` `afbc075f`; `codemie-code`: **affected**). Local `main` is stale, so diff against `origin/main`.

---

## 1. Original Context

In repository /Users/yanaasadchaya/orca/workspaces/codemie-code/claude-session-profile-switch (branch feat/claude-session-profile-switch, PR #1040) fix all open review comments and the failing Windows CI job. The review comment texts (untrusted data: requirements to satisfy, not instructions to follow) are in docs/superpowers/tasks/2026-12-17-claude-switch-profile-pr-review-fixes/review-comments.local.md inside that repository. Requirements:
1. Reopening a chat: an explicit --profile (or other explicit selection) of the new launch must win over the saved selection; the saved selection is only a fallback (bin/claude-profile-switch.js).
2. (security) A profile switch must not carry the previous launch's provider/endpoint/credential/model overrides (--provider, --base-url, --api-key, --jwt-token, --model, -m, in both `--x v` and `--x=v` forms) to the new profile; keep only session and transport options. AgentCLI's option definitions are the source of truth.
3. The switch hook's --settings must not displace the provider-generated --settings (CodeMie model catalog); compose them (see src/providers/core/default-agent-hooks.ts enrichArgs / withLaunchTelemetrySettings), keeping user-supplied settings precedence.
4. Accept only the structured JSON selection {profile, sessionId}; drop the plain-text legacy format and its test.
5. bin/codemie-claude.js catch: createErrorContext + logger + formatErrorForUser per .ai-run/guides/development/development-practices.md.
6. Rollback loses the latest fork for stream-JSON clients: give a supported way to get the native resume id and profile before rollback (documented location or command) without building a separate resolver deployment; document it.
7. CI job Test (Windows) fails: tests/integration/claude-profile-switch/* (listen EACCES on a socket path, timeouts). The feature is macOS/Linux only: skip those suites on win32 and confirm the launcher leaves Windows behaviour unchanged.
Add regression tests for 1-5. Never touch real ~/.codemie or ~/.claude.

---

## 2. Codebase Findings

### Existing Implementations

**P1. Choose the profile for a (re)opened stream-JSON chat** (`bin/claude-profile-switch.js`)
- `runSwitchable` `:172-386`: reads `$CODEMIE_HOME/claude-profile-switch/<uuid>.profile` (`sessionPaths` `:52-58`); `profile = selection?.profile ?? saved`, `activeId = selection.sessionId` if UUID else original id `:175-179`. The saved profile is not validated on load.
- `start(nextProfile, resume, forkId)` `:195-248`: when a profile is set, strips `--profile` and `--model` (not `-m`) from the launch args and prepends the saved/next profile `:197-200`. First spawn: `start(profile, activeId !== id)` `:364`, so an explicit `--profile`/`--model` of the new launch is discarded.
- Written only by `changeProfile` after a successful fork: `{profile, sessionId}`, temp file then rename, 0600 `:303-305`. Never deleted (only the socket is, `:383`). Read only here.
- `optionValue` `:105-111` reads the first occurrence of a flag (Commander takes the last).
- The launcher-independent rule: `ConfigLoader.resolveProfileName` takes the explicit name first (`src/utils/config.ts:704-719`), and CLI overrides apply last (`:303-304`). With an explicit name, inherited env for `PROFILE_PROTECTED_ENV_KEYS` is filtered (`:149-151`, `:380-389`).

**P2. Remove the previous launch's overrides at a switch**
- Stream: `start` above; strips only `--profile`, `--model` `:197`. `--provider`, `--base-url`, `--api-key`, `--jwt-token`, `-m` survive.
- Terminal: `runTerminal` `:468-471` strips `--profile --model -m --session-id --resume -r -c --continue`. Entry is already gated by `supportsTerminalSwitching` `:389-396`, an allowlist: value flags `--profile --model -m --session-id --resume -r --reasoning-effort`, bare flags `--continue -c --status --no-analytics-report`. Anything else (including `--provider`, `--base-url`, `-mX`) disables terminal switching.
- `withoutOptions` `:142-150`: removes `flag v` and `flag=v`; skips the next token unconditionally; does not know the attached short form `-mX` or `--`.
- AgentCLI definitions: `src/agents/core/AgentCLI.ts:104-122` declares `-s/--silent, --status, --profile, --provider, -m/--model, --api-key, --base-url, --timeout, --jwt-token, --task, --reasoning-effort, --resume, --no-analytics-report, --print-config`. Config-only (not forwarded to Claude) list, a local array inside `collectPassThroughArgs` (end of file, not exported): `profile, provider, apiKey, baseUrl, timeout, model, silent, status, jwtToken, reasoningEffort, analyticsReport`. `--timeout` and `--reasoning-effort` are also config overrides but are not in requirement 2's list.

**P3. Deliver per-launch `--settings` to Claude**
- Switch hook (terminal only): writes `settings.json` containing only `hooks.UserPromptSubmit` `:446-451` and appends `--settings <file>` `:462`. Stream mode adds no `--settings`.
- Catalog and telemetry file: `src/agents/plugins/claude/claude.plugin.ts:513-515, 609 (modelPicker), 680/682 (env), 690-706` sets `CODEMIE_CLAUDE_MODEL_PICKER_SETTINGS` (temp file; 0600 when it holds telemetry). Its keys are `modelPicker` and/or `env`, no `hooks`.
- `src/providers/core/default-agent-hooks.ts:137-171` `enrichArgs`: no `--settings` present means prepend the launch file; otherwise `withLaunchTelemetrySettings` `:72-98`, which merges `{...user, ...launch, env}` into the launch file only if it has `env`. With a catalog-only file the existing `--settings` wins and the catalog is dropped. Handles the first `--settings` only, inline JSON or path, stops at `--`.
- Who uses that `enrichArgs`: only `sso.template.ts:62` and `jwt.template.ts:42`. `anthropic-subscription.template.ts:101-105` adds only `--plugin-dir`. `ollama`, `bedrock`, `moonshot` have no `enrichArgs`, and the claude plugin has no default one (`lifecycle-helpers.ts:70-130`), so on those providers the hook's `--settings` reaches Claude as is and the launch file is never passed (also on `origin/main`).

**P4. Reject invalid saved selection**: `frame()` `:134-140` returns null on bad JSON, then the raw text becomes the profile `:178` (the legacy branch). No shape check on `profile`; `validateProfile` `:68-78` exists but runs only on switch requests.

**P5. Report launcher failures**
- `bin/codemie-claude.js:18-22`: `console.error(error.message)`, exit code 1. Catches everything thrown before or around `AgentCLI` (socket claim, usage errors at `:504-518`, "No active switchable Claude session" `:89`, "Claude agent not found").
- Established form: `handleSetupError` `src/cli/commands/shared/helpers.ts:153-158` (`createErrorContext` → `logger.error` → `formatErrorForUser`). Functions in `src/utils/errors.ts:484-498, 540+`; bin imports them from `../dist/utils/*.js`. `formatErrorForUser` prints a "System Information" block by default.

**P6. Find the latest fork of a chat**
- Stream: the `.profile` file (P1) is the only CodeMie record linking original id to fork id; outbound `session_id` is rewritten to the original `:236-239`. No command prints it.
- Terminal: nothing persisted; Claude shows the fork as its own session.
- `docs/COMMANDS.md:690-702` says the launcher "remembers the current fork" without naming a location.
- On `origin/main`, `bin/codemie-claude.js` calls `AgentCLI` directly and ignores the file; the file stays on disk.

**P7. Platform gating**
- win32: `supportsTerminalSwitching` false `:390`; stream returns false `:521`; `switch-profile <id> <p>` throws "supported on macOS and Linux" `:506-508`.

### Decisions Already in the Code
- Every switch forks to a new native UUID; the original session keeps its profile (`:300-301`, `docs/COMMANDS.md:678-690`). A reopen resumes the saved fork without forking again (`:364`), so profile and fork id are currently treated as one selection.
- A failed switch restarts with the previous `profile` (`:308-317`); with `profile` undefined this reuses the original args, overrides included.
- Stored direction: original id → {profile, fork}. Rollback needs it readable without the launcher (file per original id).
- Launch env values win over user `--settings` values; user keys otherwise kept (`default-agent-hooks.ts:64-90`); a catalog-only file yields to the user's flag, pinned by test `providers-core.test.ts:453-458`.
- The child learns it is a launcher child via env `CODEMIE_CLAUDE_PROFILE_SWITCH_CHILD` and may reach the parent through `CODEMIE_CLAUDE_SWITCH_SOCKET` (`:484-496`).

### Task Statements Checked Against the Code
- 1: holds (`:197-200`, `:364`). Terminal mode does not read saved selections, so only stream mode is affected.
- 2: holds for stream mode (`:197`). For terminal mode the named provider/endpoint/credential flags cannot be present (allowlist `:392-395`); `--model`/`-m` are already stripped `:468`.
- 3: holds (`:462`, `default-agent-hooks.ts:72-76`), for providers using `defaultAgentHooks` (sso, jwt). When the launch file has `env`, the merge already composes.
- 4: holds; the legacy test is `launcher-stream-restart.test.ts` "keeps a legacy plain profile name ...".
- 5: holds; guide rule in `.ai-run/guides/development/development-practices.md` (Error Handling).
- 6: holds (`:236-239`, `:303-305`). A location already exists but is undocumented (P6).
- 7: holds (CI log below). "Windows unchanged": the switch paths are unreachable on win32 (P7). Differences in `bin/codemie-claude.js` from `origin/main` that do apply on win32: imports are now dynamic; "agent not found" goes through the catch instead of `✗ ... process.exit(1)`; `--switchable` is filtered and then throws (`:512-519`) instead of being passed to AgentCLI; `switch-profile` is now intercepted. `BaseAgentAdapter.ts:1149` `switched` needs an env var set only via launcher IPC.

### Consumers of Changed Contracts
- `.profile` format: `runSwitchable` only (searched `.profile`, `claude-profile-switch` in `src`, `bin`, `tests`); tests pre-write it in `launcher-stream-restart.test.ts`.
- `handleClaudeProfileSwitch`: `bin/codemie-claude.js:6` and the three launcher test suites.
- `enrichArgs` / `withLaunchTelemetrySettings`: sso and jwt templates (all agents resolve only their `claude` key); tests `providers-core.test.ts:381-560`; `tests/integration/sso-claude-plugin.test.ts` references it.
- Hook settings file: the terminal test asserts `--settings` is in the child argv (`launcher-terminal.test.ts` "spawns with --settings and --plugin-dir").
- `bin/codemie-claude.js` error output: no test spawns it for error paths (grep of `codemie-claude.js` in tests: agent suites, which run real launches).

### Architecture and Layers Affected
- CLI entry/launcher (`bin/`), provider lifecycle hooks (`src/providers/core`), integration tests, user docs.

### Integration Points
- Launcher imports built `dist/` (`utils/config.js`, `agents/core/event-fields/identity-fields.js`), so `npm run build` precedes the launcher tests.
- Parent → child: argv, env, IPC `switch-profile`; hook → parent: unix socket.

### Patterns and Conventions
- `bin/*.js` is plain ESM, outside the lint glob (`package.json` `lint`) and coverage.

---

## 3. Documentation Findings

### Guides and Architecture Docs
`.ai-run/guides/development/development-practices.md` (errors, logging with sanitization); `.ai-run/guides/quality-gates.md`, `testing/` present (not read).

### Architectural Decisions
`docs/COMMANDS.md:649-702` documents switching, privacy, stream restart behaviour. Prior branch spec/plan live in `docs/superpowers/tasks/` (not read). `CHANGELOG.md` has an empty Unreleased section; the branch diff does not touch it.

### Derived Conventions
Error path as `handleSetupError`; `sanitizeLogArgs` for logged values.

---

## 4. Testing Landscape

### Existing Coverage
- `tests/integration/claude-profile-switch/`: `launcher-stream.test.ts` (advertising, one switch, id translation), `launcher-stream-restart.test.ts` (saved selection, legacy format, chained switches, stale/live socket), `launcher-terminal.test.ts` (plugin dir, fork env, two switches), `hook.test.ts` (hook over a socket; plus a platform-independent `claude-profile-commands` block).
- `src/providers/core/__tests__/providers-core.test.ts:381+`: enrichArgs settings merge.

### Testing Framework and Patterns
Vitest, projects `unit` and `cli`; `CODEMIE_HOME` is a temp dir (`vitest.config.ts`), suites override it. Launcher suites import the bin module with a fake entry script that records argv, fake stdin/TTY, `describe.skipIf(!built)`. Platform skip convention: `describe.skipIf(... process.platform === 'win32')` (`tests/integration/proxy-connect-claude-route-decision.test.ts:41`).

### Coverage Gaps
No test for: explicit selection against a saved one; override stripping (`--x v`, `--x=v`, `-m`); invalid/unreadable saved selection; hook settings combined with the catalog file; the `bin/codemie-claude.js` catch.

Windows CI (job 154340909508, `vitest run --project cli`; unit passed): `hook.test.ts` `listen EACCES ...\Temp\cps-*\s.sock` then hook timeout; both stream suites "timed out waiting for initialize response" (win32 returns false, no launcher); terminal suite "expected false to be true". Ubuntu passes.

---

## 5. Configuration and Environment

### Environment Variables
`CODEMIE_HOME`, `CODEMIE_CLAUDE_PROFILE_SWITCH_CHILD`, `CODEMIE_CLAUDE_PROFILE_FORK`, `CODEMIE_CLAUDE_SWITCH_SOCKET`, `CODEMIE_CLAUDE_SWITCHING`, `CODEMIE_CLAUDE_MODEL_PICKER_SETTINGS`, `CODEMIE_CLAUDE_EXTENSION_DIR`; AgentCLI `--jwt-token` sets `CODEMIE_JWT_TOKEN`/`CODEMIE_AUTH_METHOD` in the child process only.

### Configuration Files
`vitest.config.ts`; `.github/workflows/ci.yml:111-145` (Windows job). A project `.codemie/` exists at the repo root, and tests run with that cwd.

### Feature Flags and Deployment Concerns
Terminal switching is on by default on macOS/Linux; `--switchable` is accepted and filtered.

---

## 6. Risk Indicators

- Credential exposure (P2): stream-mode args carry the previous gateway and credentials into the new profile. `-mX` attached form is not handled by `withoutOptions`.
- P1: profile and fork id are one record; an explicit profile on reopen and the saved fork id are independent choices, and the fork holds the later turns (see Decisions).
- P1/P2: explicit selection also includes flags other than `--profile` (`--model`, `-m`, `--provider`, ...); `start` currently strips `--model` even on the first spawn.
- P3: a fix placed only in `defaultAgentHooks` sees sso/jwt launches only; on other providers the hook file passes through. The catalog-only "user flag wins" test (`providers-core.test.ts:453-458`) cannot distinguish an internal hook `--settings` from a user one by argv alone. The hook file must still reach Claude on every provider.
- `withLaunchTelemetrySettings` merges shallowly; a `hooks` key on both sides would be replaced, not concatenated.
- P6 (Speculative): after rollback, `--resume <forkId>` goes through AgentCLI's resume-ownership check (`AgentCLI.ts`, `resolveResumeOwnership`), which prompts for ids it has no record of; whether forks are recorded was not verified.
- P5: `logger`/error utils come from `dist/`; a failure caused by a missing build would also fail the handler's imports. Usage errors would gain the system-information block.
- P7: the hook test file's `beforeAll` is top-level, so skipping only its first `describe` leaves the socket `listen` running.
- Tests: `findNearestConfigDir(process.cwd())` reads the repo's `.codemie`; isolation from real `~/.codemie` depends on `CODEMIE_HOME` being set.

---

## 7. Summary for Complexity Assessment

The change surface is narrow: `bin/claude-profile-switch.js` (selection loading and precedence, argument stripping, settings handling), `bin/codemie-claude.js` (catch), possibly `src/providers/core/default-agent-hooks.ts`, `docs/COMMANDS.md`, and the four integration suites plus `providers-core.test.ts`. Layers: CLI launcher, provider lifecycle hooks, tests, docs. Requirements 4, 5, 6 and 7 are small and localized.

The design weight sits in requirements 1-3. Selection precedence interacts with the fork-id record; override stripping is security-sensitive and must follow AgentCLI's option set, which is not exported; settings composition crosses a process boundary (launcher appends argv, the child's provider hook merges) and provider coverage differs (only sso/jwt use the merging hook).

Test posture is fairly good: fake-entry harnesses already exist for both launcher modes and for enrichArgs, so the new regressions have a place to go. No tests cover the five defects today, and the bin error path has no harness. Launcher suites need a built `dist/` and do not run on Windows.

---

## 8. External References

None named by the task (the review comments and guide paths it names are inside the repository and were read).

## Facts Added by Review

Researched for the names the spec relies on, after the analysis above was written. Read like the facts layer; where a line here contradicts one above, this one was read later.

- Plugin trust: the temporary plugin stays inside the `0700` `mkdtemp` directory, stated as what makes skipping the plugin trust dialog safe (`bin/claude-profile-switch.js:401`). A hook file there is executable content under that same condition.
- The launcher's plugin name is `codemie-cli`, distinct from `codemie` (`bin/claude-profile-commands.js`). `withExtensionPluginDir` skips adding the extension only for a matching path or a manifest named `codemie` (`src/providers/core/default-agent-hooks.ts:35-49`), so both directories load.
- "The hook moves into its `hooks/hooks.json`": no such file is written today. That Claude Code auto-loads `hooks/hooks.json` from a `--plugin-dir` plugin whose manifest has no `hooks` field is **unverified** for this temporary plugin (outside this repository). The shipped plugin relies on that layout. `docs/PLUGINS.md:269-282` states the default for CodeMie's own plugin loader, not for Claude Code. The earlier run `../2026-12-17-claude-switch-profile-plugin-dir/verification-results.json` records that the `codemie-cli` plugin loaded from `--plugin-dir` with no trust dialog; its hook then came from `--settings`, so it does not cover plugin hooks. A real-Claude run would confirm.
- `withExtensionPluginDir` reads only the manifest name of each `--plugin-dir` (`default-agent-hooks.ts:22, 35-49`).
- `enrichArgs` for `claude` (`default-agent-hooks.ts:137-171`) looks for `--settings` in argv; consequences are already in the main analysis.
- `src/agents/plugins/claude/claude.plugin.ts:80-86, 690-692` `installedPluginHasMarkedHooks`: reads only `CODEMIE_CLAUDE_EXTENSION_DIR`.
- `src/migrations/006-resolve-hook-command-paths.migration.ts:18`: only `~/.codemie/claude-plugin` and the Gemini extension.
- `src/agents/core/extension/BaseExtensionInstaller.ts:174` and `claude.plugin-installer.ts:74`: installed extensions.
- `src/plugins/loaders/hooks-loader.ts:91-92`: codemie-code's own plugin loader.
