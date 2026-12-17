# Technical Research

**Task**: claude profile-switch launcher plugin-dir otlp fork
**Generated**: 2026-12-17
**Research path**: filesystem

---

## 1. Original Context

In terminal mode (runTerminal in bin/claude-profile-switch.js) stop using `--add-dir <tmp>/commands` with a `.claude/skills/codemie-switch-profile/SKILL.md`, because Claude shows a workspace-trust dialog for that added directory. Instead pass a temporary plugin via `--plugin-dir <tmp>/plugin` (verified on real Claude 2.1.351: no trust dialog, the UserPromptSubmit hook from --settings still fires). The plugin must have `.claude-plugin/plugin.json` with name `codemie-cli` and one skill `skills/switch-profile/SKILL.md` (disable-model-invocation: true, argument-hint "<profile>", body: report that switching is unavailable if the local switch hook is disabled), so the command is `/codemie-cli:switch-profile <profile>`. Verified facts: plugin commands are always namespaced `/<plugin>:<name>`; bare names and unknown commands are rejected by Claude BEFORE hooks run, so the skill must exist; the prompt text the hook receives is the original, e.g. `/codemie-cli:switch-profile b`.
Required changes: (1) runTerminal creates a plugin dir instead of the commands dir, spawns with `--plugin-dir`, drops/rewords the 'accept the temporary command directory' message, keeps the --settings hook. CodeMie already injects `--plugin-dir` for its own `codemie` plugin (src/providers/core/default-agent-hooks.ts withExtensionPluginDir) — verify the two --plugin-dir flags coexist and that ordering/withoutOptions do not drop or duplicate them across restarts. (2) bin/claude-profile-hook.js must match `/codemie-cli:switch-profile` and still accept the old `/codemie-switch-profile`. (3) stream-json mode keeps its injected command name `codemie-switch-profile`. (4) Update docs/COMMANDS.md. (5) Add automated tests: the launcher (bin/claude-profile-switch.js, bin/claude-profile-hook.js) has none — cover launchEnv/fork args, runTerminal restart args with --fork-session and plugin-dir, hook matching, stream-json fork-id translation using a fake claude entry; plus unit tests for ClaudeCodeOtlpPlugin.prepareProfileFork (accepts only source=fork, id==CODEMIE_CLAUDE_PROFILE_FORK, transcript basename <id>.jsonl, parent in CODEMIE_RESUME_SESSION; writes inheritedUuids/inheritedAgentIds to parse-state; does not carry parent state). The existing test 'keeps the name of a user command found in ~/.claude' fails on clean HEAD (environmental) — ignore it.

Research focus for the tests: where/how bin/*.js can be tested in this repo (vitest config include patterns, whether bin is imported by any test, how dist is used by validateProfile imports `../dist/...`, how existing tests construct ClaudeCodeOtlpPlugin and drive transitionGate/SessionStart with fake env/home, parse-state helpers and their test isolation). Note the launcher's validateProfile imports `../dist/utils/config.js` and findNearestConfigDir from dist — flag how a test can satisfy that (CODEMIE_HOME config file) or what is needed.

---

## 2. Codebase Findings

### Existing Implementations

Purpose A: offer a `/…switch-profile <profile>` slash command in an interactive Claude terminal session.
- `bin/claude-profile-switch.js:16-20` `command` object (name `codemie-switch-profile`, argumentHint, description); used by terminal mode (usage text, SKILL.md) and stream-json mode (`:29` match, `:202`/`:208` advertised command, `:309` usage, `:43` result `local_command`).
- `bin/claude-profile-switch.js:374-452` `runTerminal`: mkdtemp `cm-*` dir; `skills = <dir>/commands`; writes `<skills>/.claude/skills/codemie-switch-profile/SKILL.md` (frontmatter description, argument-hint, disable-model-invocation: true; one-line body) (`:377-416`); writes `<dir>/settings.json` with UserPromptSubmit hook `node claude-profile-hook.js` timeout 10 (`:417-422`); prints "accept the temporary command directory" (`:425`); spawns `[entry, ...options, '--settings', settings, '--add-dir', skills]` with stdio `inherit` + `ipc` and env `{...launchEnv(forkId), CODEMIE_CLAUDE_SWITCH_SOCKET}` (`:433-436`); loops on restart.
- `bin/claude-profile-hook.js:6` regex `^\/codemie-switch-profile(?:\s+([\s\S]*))?$` against `event.prompt`; on match connects to `CODEMIE_CLAUDE_SWITCH_SOCKET`, sends `{profile,id,transcript}`, prints `{decision:'block',reason}`. Top-level script (reads stdin at import, no exports) — not importable for unit testing; must be run as a child process with stdin JSON.
- Consumers of `command.name`: only inside `bin/claude-profile-switch.js` (grep: no other file in src/tests/bin references it). `docs/COMMANDS.md:659-676,666,691` documents the old dir/command.
- Stream-json mode `runSwitchable` (`:149-362`): translates fork id back to original via `message.session_id` rewrite (`:213-216`, outbound) and `activeId`→ inbound rewrite (`:236-239`); injects `command` into `initialize` response `commands` and `system/init` `slash_commands`; handles `/codemie-switch-profile` from stdin user messages (`commandArgument`, `:22-30`). Restart args built in `start()` (`:172-180`).
- Entry: `bin/codemie-claude.js:3-6` calls `handleClaudeProfileSwitch(process.argv[1], argv.slice(2))`, else falls through to AgentCLI.

Purpose B: restart with a forked native session, keep analytics from counting inherited history.
- Launcher: `launchEnv(forkId)` (`bin/claude-profile-switch.js:112-117`) clears then sets `CODEMIE_CLAUDE_PROFILE_FORK`, sets `CODEMIE_CLAUDE_PROFILE_SWITCH_CHILD=1`. Terminal restart (`:439-442`): `withoutOptions(args, ['--profile','--model','-m','--session-id','--resume','-r'])`, drops `-c/--continue`, appends `--profile <p> --resume <id> --fork-session --session-id <forkId>`. Plugin/settings flags are added at spawn (`:433`), not stored in `options`, so they are re-added exactly once per spawn.
- Child side: `handleClaudeProfileSwitch` (`:454-468`) with child env var: deletes it, listens for IPC `'switch-profile'` -> SIGTERM with `CODEMIE_CLAUDE_SWITCHING=1`, returns false (proceeds to AgentCLI).
- Plugin: `src/agents/plugins/claude-code-otlp/claude-code-otlp.plugin.ts:243-263` `private prepareProfileFork(input)`; called from `transitionGate` `:280-282` (SessionStart only), sets `this.preparedFork = input` (`:270`), consumed by `freshStart` `:265-268`. Rules: `source==='fork'`; `session_id === process.env.CODEMIE_CLAUDE_PROFILE_FORK`; `CODEMIE_SESSION_ID` set; `CODEMIE_AGENT==='claude'`; `isExternalOrigin(null)` false (env `SESSION_ORIGIN_ENV_KEY` != EXTERNAL_RESUME, `session-origin-audit.ts:22-27`); parent = `process.env.CODEMIE_RESUME_SESSION_ID` (`session/types.ts:55`) is a UUID, id is UUID, id != parent; `basename(transcript_path) === id + '.jsonl'`. Then `readInherited(<dir of transcript>/<parent>.jsonl)` (`transcript/continuation.ts:191`, returns `{uuids, agentIds}`; empty uuids -> false). Under `withParseStateLock(id)`: if state has `sessionStartedAt` or `mainOffset` -> false; else sets `inheritedUuids`, `inheritedAgentIds`, `inheritedResolved=true`, `saveParseState`. Parent's parse-state is never read.
- Parse-state: `transcript/parse-state.ts:145` file `getCodemiePath('analytics','state',<id>.json)`; `loadParseState` (never throws), `saveParseState`, `withParseStateLock` (`:216`, pid-lock); fields `inheritedUuids/inheritedAgentIds/inheritedResolved` (`:~85-92`).
- Prior fork-related tests: none found for `prepareProfileFork` / `CODEMIE_CLAUDE_PROFILE_FORK` (grep across src, tests, bin).

Purpose C: pass the CodeMie `codemie` plugin to Claude.
- `src/providers/core/default-agent-hooks.ts:35-49` `withExtensionPluginDir`: no-op without `CODEMIE_CLAUDE_EXTENSION_DIR`; skips scanning after `--`; considers it "already passed" only if some `--plugin-dir`/`--plugin-dir=` value resolves to the extension dir OR its `.claude-plugin/plugin.json` has `name === 'codemie'` (`:20-28`); otherwise prepends `['--plugin-dir', dir, ...args]`. Called from claude `enrichArgs` (`:136-138`). Env var set in `beforeRun` (`:119`).
- Tests: `src/providers/core/__tests__/providers-core.test.ts:460-507` (prepend, user plugin kept, dedupe by path/name, trailing slash, `--` boundary).
- Other `.claude-plugin` readers: `src/plugins/core/manifest-parser.ts`, `plugin-resolver.ts`; `BaseExtensionInstaller.ts` (installs `codemie`).

Other touched code: `docs/COMMANDS.md:649-694` section "Switching Profiles in an Active Claude Session" (terminal text at 659-661 and 669-671 "Claude may ask to add the command directory again"; stream-json text 682-694).

### Decisions Already in the Code
- Hook-based interception (UserPromptSubmit via `--settings`) rather than a real skill body: skill exists only so Claude accepts the command; the hook blocks it with `decision: block` (`claude-profile-hook.js:24`, comment `:1`). No recorded alternative.
- Fork-per-switch (`--fork-session --session-id <new uuid>`), with `CODEMIE_CLAUDE_PROFILE_FORK` as the handshake between launcher and plugin (recorded in comments `claude-profile-switch.js:110-111`, `plugin.ts:239-242`).
- Launcher re-spawns `process.argv[1]` (`codemie-claude.js`) as the child; the child runs full AgentCLI, so the claude `enrichArgs` runs on the launcher's args, including `--plugin-dir <tmp>/plugin` and `--settings <dir>/settings.json`.
- `enrichArgs` with `CODEMIE_CLAUDE_MODEL_PICKER_SETTINGS` set and a `--settings` flag present: `withLaunchTelemetrySettings` (`default-agent-hooks.ts:74-99`) merges the launcher's settings (hooks) into the per-launch file and rewrites the flag value to it. Existing behaviour that the `--settings` hook already depends on; not changed by the task.
- `AgentCLI` uses `.allowUnknownOption()` (`AgentCLI.ts:119`), so `--plugin-dir` (like `--add-dir` before) passes through as-is.
- Convention for env isolation in tests: `CODEMIE_HOME` temp dir + `vi.resetModules()` + dynamic import (transitions test).
- Data direction: `withoutOptions` is applied to original `args` (each restart rebuilds from `args`, not the previous `options`), so no accumulation.

### Task Statements Checked Against the Code
- "runTerminal spawns with `--add-dir <tmp>/commands`, SKILL.md under `.claude/skills/codemie-switch-profile`": holds (`:377-378,433`).
- "CodeMie already injects `--plugin-dir` for its own `codemie` plugin": holds (`default-agent-hooks.ts:35-49,138`).
- "the two `--plugin-dir` flags coexist": by code, the dedupe test is path match or manifest `name==='codemie'`; a manifest named `codemie-cli` and a different path match neither, so the extension is still prepended and the launcher's flag is kept (`--plugin-dir <ext> ... --plugin-dir <tmp>/plugin`). Holds by reading; the two-flag case with a differently named plugin is not covered by an existing test (`providers-core.test.ts:485,494` cover `/other` + extension). Claude's acceptance of repeated flags: unverified (outside repo; real Claude run would settle).
- "ordering/withoutOptions do not drop or duplicate across restarts": withoutOptions flag list (`:439`) does not include `--plugin-dir`, so a user-supplied `--plugin-dir` survives restarts; the launcher's own is appended at each spawn only (`:433`) — holds. Note `supportsTerminalSwitching` (`:365-372`) rejects any arg outside `--continue/-c/--status/--no-analytics-report` after stripping value options, so a user `--plugin-dir` would disable terminal switching entirely (`--plugin-dir` is not in `values`, its value would be a positional).
- "bin/claude-profile-hook.js matches `/codemie-switch-profile`": holds (`:6`); needs the `codemie-cli:switch-profile` alternative.
- "stream-json mode keeps its command name": holds; stream mode uses `command.name` for match and advertisement (`:29,:202,:208`); terminal mode also uses `command.name` for the usage text (`:394`), the SKILL.md directory (`:378`), and the console message (`:425`), so a shared constant would need splitting.
- "Verified on real Claude 2.1.351 …": unverified (outside this repository, no recorded sample found); would need a real Claude run.
- "launcher has no tests": holds (grep `claude-profile`, `bin/` in src/tests: no test imports it).
- "'keeps the name of a user command found in ~/.claude' fails on clean HEAD": not examined (instruction: ignore).

### Consumers of Changed Contracts
- `command.name` / `/codemie-switch-profile` string: `bin/claude-profile-switch.js` (lines above), `bin/claude-profile-hook.js:6`, `docs/COMMANDS.md:666`. Also searched `src`, `tests`, `docs`, `README.md`: no other hit. `src/agents/plugins/claude-code-otlp/known-commands.ts` / `command-fields` are command-name classifiers for analytics; I did not find a reference to `codemie-switch-profile` there (grep), so the new `codemie-cli:switch-profile` name flows through as an unknown/plugin command name; whether analytics treats `/codemie-cli:*` specially was not traced.
- `--add-dir` flag: only `bin/claude-profile-switch.js:433` in src/bin/docs.
- Hook prompt contract: `event.prompt` string, `event.session_id`, `event.transcript_path` -> socket `{profile,id,transcript}` consumed by `runTerminal` server (`:393`).
- `CODEMIE_CLAUDE_PROFILE_FORK`: set by `launchEnv` (`:112-117`), read by `plugin.ts:247` only.
- `--plugin-dir` list: consumed by Claude; `withExtensionPluginDir` scans all `--plugin-dir` values (`:41-46`) and calls `isCodeMiePlugin` (reads manifest) on the launcher's dir: with the new plugin it must be readable JSON or it simply returns false.

### Architecture and Layers Affected
- Launcher layer (`bin/*.js`, plain ESM JS, no TS, excluded from coverage `vitest.config.ts` `exclude: bin/`), docs, provider hook layer (`default-agent-hooks.ts`, read-only to the task) and the claude-code-otlp agent plugin (test only).

### Integration Points
- `bin/claude-profile-switch.js` -> `../dist/utils/config.js` (`ConfigLoader.getProfile`, `config.ts:1304`) and `../dist/agents/core/event-fields/identity-fields.js` (`findNearestConfigDir`, `identity-fields.ts:363`), dynamic imports in `validateProfile` (`:69-70`); both files exist in the current `dist/`. `dist` is gitignored (`git check-ignore dist` -> dist).
- Claude (external process) via `entry` script; IPC channel; unix socket `<tmp>/switch`; stream-json stdio.

### Patterns and Conventions
- Tests are TypeScript only; hook-side plugin tests mock identity/gate modules, use `vi.resetModules()` and dynamic import, access private methods via cast (`transitions.test.ts:50-52`), close logger in afterEach before `rmSync`.
- Temp dirs via `mkdtempSync(join(tmpdir(), '...'))`.

---

## 3. Documentation Findings

### Guides and Architecture Docs
- `.ai-run/guides/` absent at repo root listing? Checked: `ls .ai-run/guides` printed `architecture development integration project.md quality-gates.md security standards testing usage` (exists; guides not read in depth, `testing/` is the relevant subdirectory). `tests/README.md` exists. `docs/COMMANDS.md:649-694` is the only doc for this feature.

### Architectural Decisions
- No ADR found; inline comments at `claude-profile-switch.js:110-111`, `plugin.ts:239-242`, `claude-profile-hook.js:1`.

### Derived Conventions
- Docs describe behaviour user-facing, English only (recent commit "Use English throughout repository READMEs").

---

## 4. Testing Landscape

### Existing Coverage
- `vitest.config.ts` projects: `unit` includes only `src/**/*.test.ts|spec.ts` (setup `tests/setup/clean-env.ts`, env `CODEMIE_HOME=<tmp>/codemie-test-home-<pid>`, `NODE_ENV=test`); `cli` includes `tests/integration/**/*.test.ts` except `agent-*.test.ts`; `agent` includes `tests/integration/agent-*.test.ts` (requires network/auth, global build setup `tests/setup/agent-build-setup.ts`). `npm test` runs all three; `test:coverage` runs unit only.
- No test imports `bin/claude-profile-*.js` (grep over src, tests). Some `tests/integration` tests spawn `bin/codemie*.js` through helpers (`tests/helpers/cli-runner.ts`, `isolated-cli.ts`), which rely on `dist/` being built.
- `ClaudeCodeOtlpPlugin` tests: `src/agents/plugins/claude-code-otlp/__tests__/` (13 files). Files touching SessionStart/`transitionGate`: `claude-code-otlp.transitions.test.ts`, `claude-code-otlp.disable-matrix.test.ts`, `claude-evidence-inputs.test.ts`, `claude-code-otlp.plugin.test.ts`. `transitions.test.ts:1-90` is the template: `vi.mock` of `@/agents/core/evidence/hook-identity.js` (`currentEvidenceIdentity`), `../claude-code-otlp.gate.js`, sso auth gate, hook-auth-profile, hook-credentials, cold-start-target, `identity-fields` (`resolveProjectAtCwd`), preferences; `setup()` does dynamic import + `new ClaudeCodeOtlpPlugin()` and calls `transitionGate` via cast; `CODEMIE_HOME` -> `mkdtempSync`, restored in afterEach.
- Parse-state: `transcript/__tests__/parse-state.test.ts` (sets `CODEMIE_HOME` to a temp dir; `@/utils/exec.js` mocked to avoid `ps`), `orchestrator.test.ts` (uses `inheritedUuids`), `continuation` tests under `transcript/__tests__/`. Because `getCodemiePath` reads `CODEMIE_HOME` at call time (`paths.ts:415`), a test sets the env and then `loadParseState(id)` reads `<home>/analytics/state/<id>.json`.

### Testing Framework and Patterns
- Vitest (globals true, node env), `isolate: true`. `clean-env.ts` deletes inherited `CODEMIE_*`, `ANTHROPIC_*`, `CLAUDE_CODE_*`, `OPENAI_*`, `AWS_*` per worker except keys listed in `VITEST_PRESERVE_ENV` (`NODE_ENV, FORCE_COLOR, CODEMIE_HOME`); tests that need `CODEMIE_RESUME_SESSION_ID`, `CODEMIE_SESSION_ID`, `CODEMIE_AGENT`, `CODEMIE_CLAUDE_PROFILE_FORK` must set and restore them. `tests/helpers/home-redirect.ts` (`redirectHomeDir`) redirects `HOME`/`USERPROFILE`.
- Nothing in the repo tests a `bin/*.js` module in-process. Facts the launcher tests would rest on:
  - `bin/claude-profile-switch.js` computes `codemieHome`/`stateDir` at import from `process.env.CODEMIE_HOME` (`:11-12`), so the env must be set before (dynamic) import, with `vi.resetModules()` per test.
  - Only `handleClaudeProfileSwitch` is exported; `launchEnv`, `withoutOptions`, `runTerminal`, `runSwitchable`, `commandArgument` are module-private. `runTerminal` is reachable only through `handleClaudeProfileSwitch` when `process.stdin.isTTY && process.stdout.isTTY` and platform != win32 and args are limited (`:365-372`); `runSwitchable` when args include `--session-id`/`--resume` UUID, `--input-format stream-json`, `--output-format stream-json`, no `--fork-session`.
  - Both modes spawn `process.execPath [entry, ...args]` (`spawn` at `:120`, `:433`), so `entry` can be a fake script (e.g. temp `.js` that prints argv/env as JSON, emits stream-json frames) with no real Claude; `entry` is a parameter. Terminal mode needs the `ipc` channel on the child to send `switch-profile`; the fake child must set `process.env[childMode]`-aware behaviour: child env has `CODEMIE_CLAUDE_PROFILE_SWITCH_CHILD=1` and `CODEMIE_CLAUDE_SWITCH_SOCKET`; a fake entry can connect to the socket directly (or send via the launcher socket, which expects `{id, profile, transcript}`, transcript a non-empty file, id a UUID) and exit when it receives `'switch-profile'` over IPC.
  - Stream-json mode: `switchProfile` helper path (`codemie-claude switch-profile <uuid> <profile>`) connects to `<CODEMIE_HOME>/claude-profile-switch/<uuid>`.
  - A test faking a TTY has to stub `process.stdin.isTTY`/`process.stdout.isTTY` (properties are settable) or spawn the launcher as a child process under a pty (`tests/helpers/pty-session.ts`, `zsh-pty.ts`, `claude-tui.ts` exist). Unix socket paths are limited to ~104 chars on macOS: `<tmpdir>/cm-xxxxxx/switch` is fine; `<CODEMIE_HOME>/claude-profile-switch/<uuid>` with a long tmp `CODEMIE_HOME` may exceed it (the default test home is `os.tmpdir()/codemie-test-home-<pid>`; on macOS tmpdir is already ~49 chars, plus `/claude-profile-switch/` 23 + uuid 36 = ~108 > 104). Flag for stream-json tests: use a short `CODEMIE_HOME` (e.g. `/tmp/cm-xx`).
  - Where to put such a test: the `unit` project only picks `src/**`; `bin` tests would need either a file under `src/` (e.g. importing `../../bin/claude-profile-switch.js` as relative JS from TS; tsc `include`/`rootDir` impact not checked) or under `tests/integration/*.test.ts` (project `cli`, not `agent-*`). `eslint` lints `{src,tests}/**/*.ts` only; `vitest.config.ts` coverage excludes `bin/`.
- `validateProfile` satisfaction (`:65-75`): it rejects names that are empty, start with `-` or contain control chars before any import. Then `ConfigLoader.getProfile(name, workspace)` with `workspace = findNearestConfigDir(process.cwd())`: local `<dir>/.codemie/codemie-cli.config.json` first (multi-provider shape `isMultiProviderConfig`: `version===2`, `profiles`, `activeProfile`), else global `<CODEMIE_HOME>/codemie-cli.config.json` (`config.ts:195`, global dir = `getCodemieHome()` = `CODEMIE_HOME`). So a test can write `{ "version": 2, "activeProfile": "a", "profiles": { "a": {...}, "b": {...} } }` into `$CODEMIE_HOME/codemie-cli.config.json` and set `CODEMIE_HOME` before launching; profile objects' required fields not checked by `getProfile` itself (only returns the entry); `loadMultiProviderConfig` details (migration/validation) were not traced. This requires `dist/` to exist (built by `npm run build`; `dist` is gitignored, present now; CI must build before tests; `tests/setup/agent-build-setup.ts` builds only for the `agent` project). Dist modules are separate instances from `src` (no `@` alias in bin), and `dist` reads `CODEMIE_HOME` at call time. Alternative: `vi.mock` cannot reach `../dist/...` dynamic imports from a bin file only if the mock path is resolved the same; not verified.

### Coverage Gaps
- `bin/claude-profile-switch.js`, `bin/claude-profile-hook.js`: no tests.
- `ClaudeCodeOtlpPlugin.prepareProfileFork`/fork handshake: no tests (no hit for `PROFILE_FORK` in any test).
- `withExtensionPluginDir` with a second differently named `--plugin-dir`: not covered (only `/other` path cases).

---

## 5. Configuration and Environment

### Environment Variables
- `CODEMIE_HOME` — launcher state dir (`claude-profile-switch/<uuid>`, `.profile`) and test home.
- `CODEMIE_CLAUDE_PROFILE_SWITCH_CHILD` — marks the spawned child (`claude-profile-switch.js:13`).
- `CODEMIE_CLAUDE_SWITCH_SOCKET` — terminal mode socket, read by hook and child (`:435,:457`, `hook.js:9`).
- `CODEMIE_CLAUDE_SWITCHING` — set in child on IPC `switch-profile` before SIGTERM (`:461`); readers not traced here.
- `CODEMIE_CLAUDE_PROFILE_FORK` — fork id for the plugin (`:112-117`, `plugin.ts:247`).
- `CODEMIE_RESUME_SESSION_ID` (`RESUME_SESSION_ENV_KEY`), `CODEMIE_SESSION_ID`, `CODEMIE_AGENT`, session-origin env (`SESSION_ORIGIN_ENV_KEY`) — read by `prepareProfileFork`.
- `CODEMIE_CLAUDE_EXTENSION_DIR` — the `codemie` plugin dir (`default-agent-hooks.ts:119,138`); `CODEMIE_CLAUDE_MODEL_PICKER_SETTINGS` — per-launch settings file.

### Configuration Files
- `<CODEMIE_HOME>/codemie-cli.config.json` global; `<dir>/.codemie/codemie-cli.config.json` local (`config.ts:195,200`). `vitest.config.ts` sets `CODEMIE_HOME` per run (`codemie-test-home-<pid>`).
- Temp artifacts of the launcher: `<tmpdir>/cm-*/{switch,settings.json,commands/...}` removed in `finally` (`:445-451`).

### Feature Flags and Deployment Concerns
- `--switchable` flag forces switchable mode (`:483-490`); no env flag. `package.json` `files` includes `bin` and `dist` so the launcher ships in the package. No CI manifests inspected.

---

## 6. Risk Indicators

- `bin/*.js` is untested and has no test project include; `bin/claude-profile-hook.js` runs at import (not importable); `launchEnv`, `withoutOptions`, `runTerminal` unexported. Speculative: tests need either child-process execution through `handleClaudeProfileSwitch` with a fake `entry`, or new exports.
- Launcher tests depend on built `dist/` for `validateProfile` (gitignored; `unit`/`cli` projects have no build setup, only `agent` does). See Section 4.
- macOS unix-socket path length (~104) for stream-json state socket under a long `CODEMIE_HOME` (Section 4).
- TTY gate in `supportsTerminalSwitching` makes `runTerminal` hard to reach in vitest without stubbing `isTTY` or a pty.
- Two `--plugin-dir` flags: existing dedupe by manifest name `codemie` / path should leave both, but is uncovered for this case, and Claude's handling of repeated flags is unverified. The `--settings` hook also passes through `withLaunchTelemetrySettings` rewriting when `CODEMIE_CLAUDE_MODEL_PICKER_SETTINGS` is set (`default-agent-hooks.ts:162-168`).
- A user-supplied `--plugin-dir` currently disables terminal switching (`supportsTerminalSwitching` rejects unknown args); keeps existing behaviour in place.
- `command.name` is shared by terminal and stream-json modes; terminal mode needs a different slash name (`codemie-cli:switch-profile`) and skill directory (`switch-profile`) while stream-json keeps `codemie-switch-profile`; the hook must accept both and the docs describe both.
- `prepareProfileFork` is private and depends on many env vars, `isExternalOrigin`, `readInherited` (parent transcript JSONL reading) and the pid lock; tests need `CODEMIE_HOME` and env restore because `clean-env.ts` strips other `CODEMIE_*` vars. Analytics classification of the new `/codemie-cli:switch-profile` name was not traced.
- Reproduced claim "environmental failure of 'keeps the name of a user command found in ~/.claude'" not checked.

---

## 7. Summary for Complexity Assessment

The change touches the launcher layer (one function, `runTerminal`, plus the hook regex, in two plain-JS files under `bin/`), one doc section in `docs/COMMANDS.md`, and adds tests. Source change surface is small (about 2 bin files, 1 doc); the larger part is new test code for code that has none: launcher tests (terminal and stream-json, via a fake `entry` child), hook tests (stdin JSON in, stdout out), and a unit test for the private `ClaudeCodeOtlpPlugin.prepareProfileFork` in the otlp plugin test directory, following the `transitions.test.ts` template (mocked identity/gate modules, temp `CODEMIE_HOME`, parse-state read back through `loadParseState`).

Technical novelty is low in production code (existing patterns, no new deps) and moderate in tests: no existing test imports a `bin/` module, the vitest `unit` project only includes `src/**`, `cli` includes `tests/integration/**`, the launcher dynamically imports from the gitignored `dist/`, needs a TTY for terminal mode, and uses unix sockets whose path length matters on macOS. The `dist` dependency of `validateProfile` can be met with a global config file `<CODEMIE_HOME>/codemie-cli.config.json` (version 2, `profiles`, `activeProfile`) plus a built `dist`.

Key risks: the unverified Claude-side behaviour (no-trust-dialog, repeated `--plugin-dir`), the coexistence with `withExtensionPluginDir` (reads fine by code, uncovered by tests), test-harness decisions for bin code, and build-before-test coupling.

---

## 8. External References

None named by the task (the Claude 2.1.351 verification is stated as a fact in task_context; no file or URL given; unverified here).
