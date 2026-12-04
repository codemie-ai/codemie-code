# Technical Research

**Task**: cli profile local global startup
**Generated**: 2026-12-04
**Research path**: filesystem

---

## 1. Original Context

CodeMie CLI: Prompt users to choose between local and global profiles at startup

Summary: When the CodeMie CLI starts in a directory with one or more configured local profiles, notify the user and let them choose whether to use a local profile or remain on the global profile.

Description: The CLI can silently switch to a local profile when run from a folder where one is configured. Making this behavior visible and asking the user to choose helps prevent unexpected changes to the profile used for CLI commands.

Preconditions: CodeMie CLI installed; a global profile configured; the current folder has at least one configured local profile.

Scenarios: user starts CLI from a folder with local profile configured; CLI warns local profile(s) are available; offers choice to switch to a local profile or continue with global; CLI uses the selected profile.

Affected Areas: CodeMie CLI startup behavior; local and global profile selection.

Acceptance Criteria:
- When local profile(s) are available at startup, the CLI displays a warning that identifies their availability.
- The user can choose a local profile or remain on the global profile.
- The CLI uses the profile selected by the user for that run.
- If the user chooses the global profile, the CLI does not silently switch to a local profile.
- When no local profiles are available, startup behavior remains unchanged.

Repo context: Node/TS CLI (codemie-code). Relevant: ConfigLoader (src/utils/config.ts or similar), project config at .codemie/codemie-cli.config.json, guide .ai-run/guides/usage/project-config.md, agent launch path (src/agents/core), CLI entry (src/cli). Find where the local config is silently merged/selected, how profiles are chosen, non-interactive (TTY/CI) handling, and existing prompt utilities (inquirer). Do not write code.

---

## 2. Codebase Findings

### Existing Implementations

**Purpose A: select which profile a run uses (silent local selection today)**
- `src/utils/config.ts:239` `resolveLayered()` is the single merge behind `load()` (`:221`) and `loadWithSources()`. Order: defaults, global profile, local overlay, workspace identity, env/.env, CLI overrides.
- `config.ts:696` `resolveProfileName()`: explicit name (`cliOverrides.name`, from `--profile`) wins; else the local file's `activeProfile` (even if that profile exists only globally); else undefined (global `activeProfile` used in `loadGlobalConfigProfile`, `:611`). This is where a local file silently picks the profile.
- `config.ts:724` `resolveLocalProfileName()`: local overlay chosen by (1) local profile with the selected name, (2) local `activeProfile` if defined locally, (3) the only local profile, (4) selected name. Rule (3) means a lone local profile is applied even when `activeProfile` names a global-only profile.
- `config.ts:277-282` `applyProjectOnly`: when selected name differs from local name, the local profile contributes only project identity (provider/model/credentials stay global). Same-named local profile overlays all fields.
- Local profile data readers: `loadLocalConfigProfile` (`:655`), `loadLocalMultiProviderConfig` (`:873`), `listProfiles()` (`:1201`, returns `{name, active, profile, source: 'local'|'global'}`; active = local activeProfile else global), `hasLocalConfig()` (`:1570`), `isLocalProfile()` (`:577`), `getActiveProfileName()` (`:1357`, local first when local config exists).
- Launch call site: `src/agents/core/AgentCLI.ts:260-270` (`handleRun`): `findNearestConfigDir(process.cwd())` (`identity-fields.ts:360`, walks up to git root for a `.codemie`) then `ConfigLoader.load(configDir, {name: options.profile, ...}, process.cwd())`. This is the only managed-agent launch load; no pre-load check or message about local profiles exists there.

**Purpose B: tell the user something about profile/identity at launch**
- `src/agents/core/launch-identity.ts` `resolveLaunchIdentity()` (called `AgentCLI.ts:386-392`): prompts once for `unowned` global profiles, else one stderr warning. Called after config load and auth, so it runs after profile selection.
- `AgentCLI.ts:223-226` PATH shadow warning (stderr, chalk.yellow); `runProviderSettingsCheck` (`AgentCLI.ts:354`, `src/agents/plugins/claude/cloud-provider-conflict/prompt.ts`) is an existing launch-time inquirer `list` prompt with injectable `prompt` seam.
- `src/agents/plugins/claude/plugin/statusline.ts` and banner/evidence read `CODEMIE_PROFILE_NAME` (exported by launcher), so the chosen profile name is surfaced downstream.

**Purpose C: decide whether a prompt is allowed**
- `src/utils/interactive.ts`: `isNonInteractiveEnvironment()` (stdin not TTY), `canPromptForProject({task})` (no `--task`, `CODEMIE_NO_PROMPTS!=1`, stdin and stdout TTY), `canPromptUser()` (also false when `CODEMIE_AGENT` set). `AgentCLI.ts:238-248` auto-silent mode for `--task`/non-TTY, with comment "must never reach an inquirer prompt".
- Prompt library: `inquirer` ^9.2.12 (`package.json:140`). Profile picker for `codemie profile switch` exists: `promptProfileSelection('Select profile to switch to:', workingDir)` used at `src/cli/commands/profile/index.ts:382`.

**Purpose D: other consumers of "active/local profile" (same decision path, outside the launcher)**
- `ConfigLoader.load()` without launch: `src/cli/commands/models.ts:76`, `test-metrics.ts:77`, `sdk-client.ts:45`, `assistants/chat/index.ts:78`, `assistants/setup/index.ts:91,246`, `doctor/checks/AIConfigCheck.ts:37`, `JWTAuthCheck.ts:20`, `profile/auth.ts:64`, `install.ts:24`, `claude-models.ts:44-53`.
- Proxy commands: `proxy/start.ts:51`, `restart.ts:41,124`, `connect-orchestrator.ts:427`, `connect-destination.ts:115-137,185`, `otlp-cold-start.ts:115`.
- Hooks/daemon: `hook-auth-profile.ts:72`, `event-fields/identity-fields.ts:309-313` (honours `CODEMIE_PROFILE_NAME` exported by a managed launch), `copilot-cli.launch-env.ts:14`.

### Decisions Already in the Code
- Local `activeProfile` implicitly selects the profile for everything in that directory (`config.ts:696`); recorded in `.ai-run/guides/usage/project-config.md` "Profile Resolution". Alternative (ask) none found; no reason recorded.
- Explicit `--profile` beats everything (`config.ts:700`, guide). Convention: an explicit choice is an `options.profile` -> `cliOverrides.name`.
- Local config walks up to git worktree root only (`identity-fields.ts:360`); `configDir` may differ from `process.cwd()`.
- Convention for launch prompts: gate with `canPromptForProject({task})`, inquirer `list`, injectable prompt dep, non-prompting path writes a single stderr warning and continues (`launch-identity.ts`, `cloud-provider-conflict`).
- Selection is not persisted by launch: `switchProfile` (`config.ts:1157`) is the only writer of `activeProfile` and is a separate command.
- Same-named local profile overlays global field by field, so "global profile" and "local profile" are not exclusive; they are layers (`config.ts:268-282`). Picking by name alone does not separate them: `--profile <name>` with a same-named local profile still applies the local overlay (guide table last row).
- Env vars `CODEMIE_PROFILE_NAME` are output-only for banner/hooks (`project-config.md`), never input to `load()` except hook path `identity-fields.ts:308`.

### Task Statements Checked Against the Code
- "The CLI can silently switch to a local profile": holds (`config.ts:696,724`; no log/prompt in `AgentCLI.ts:260-270`).
- "Remain on the global profile ... CLI does not silently switch": keeps `resolveProfileName` local-activeProfile rule in place; consumers listed under Purpose D all rely on it. Also `resolveLocalProfileName` rule 3 applies a lone local profile regardless of `activeProfile`.
- "Choose a local profile": holds as a concept; local profile list obtainable via `listProfiles()` / `loadLocalMultiProviderConfig()`. A local profile with no global counterpart vs. one overlaying a global one both exist (guide scenarios table).
- "Remain on global" is not a single existing state: the global active profile name is `loadMultiProviderConfig().activeProfile`; whether an overlay with the same name is also skipped is not defined by any existing code (contradiction risk, see Section 6).
- "Startup" / "CLI starts": ambiguous in code. Managed agents start in `AgentCLI.handleRun`; `codemie` subcommands (profile, models, doctor, proxy) each call `ConfigLoader` themselves; no single startup hook found in `src/cli/index.ts` for profile choice. Unverified which of these the requester means.
- "Non-interactive" behaviour: not stated in the task; the code convention is warn-once and continue (see Decisions).

### Consumers of Changed Contracts
- `ConfigLoader.load()` / `resolveProfileName` / `resolveLocalProfileName` / `getActiveProfileName`: callers listed under Purpose D; all currently assume local `activeProfile` implicitly wins. Any change inside `ConfigLoader` reaches them all; a change in `AgentCLI.handleRun` reaches only managed-agent launches (and agent shortcuts `codemie-<agent>` via `AgentCLI`).
- `options.profile` / `cliOverrides.name`: read at `AgentCLI.ts:263`; downstream `CODEMIE_PROFILE_NAME` export read by hooks (`identity-fields.ts:308`), statusline, banner.
- `launch-identity.ts` (`resolveLaunchIdentity`) takes the loaded `config` and `configDir`; it runs after load, so it sees whichever profile was selected.
- Test seams: `AgentCLI-project-seam.test.ts`, `AgentCLI-bedrock-gate.test.ts`, `AgentCLI-silent-flag.test.ts`, `launch-identity.test.ts` mock the launch path.

### Architecture and Layers Affected
- CLI/agent launch layer (`src/agents/core/AgentCLI.ts`), config/utility layer (`src/utils/config.ts`, `src/utils/interactive.ts`), possibly shared prompts (`src/cli/commands/shared/prompts`, `profile/index.ts` `promptProfileSelection`). Plugin and provider layers are downstream only.

### Integration Points
- inquirer (`list` prompt), chalk (warnings), `logger`, `findNearestConfigDir` (git worktree walk), `CODEMIE_NO_PROMPTS`, TTY checks.

### Patterns and Conventions
- ES modules with `.js` imports, `@/` alias, injectable prompt deps for testing, stderr for warnings, one-shot warn-and-continue when prompting is impossible, `sanitizeDisplayText` for printing config-derived strings (`project-binding.ts`).

---

## 3. Documentation Findings

### Guides and Architecture Docs
- `.ai-run/guides/usage/project-config.md` - config priority, profile resolution, scenario table (documents silent local selection). `docs/ARCHITECTURE-CONFIGURATION.md`, `docs/CONFIGURATION.md` exist (not read in depth).

### Architectural Decisions
- No ADR on local-vs-global prompting found. Guide states `activeProfile` switches are stored locally when `.codemie/` exists.

### Derived Conventions
- Launch prompts follow `canPromptForProject` gating; see Section 2.

---

## 4. Testing Landscape

### Existing Coverage
- Config: `src/utils/__tests__/config-project-override.test.ts`, `config-partial-local.test.ts`, `config-per-profile-identity.test.ts`, `config-update-profile.test.ts`; `src/cli/commands/profile/__tests__/partial-local-config.test.ts`.
- Launch: `src/agents/core/__tests__/AgentCLI-*.test.ts`, `launch-identity.test.ts`; integration in `tests/integration/agent-*.test.ts`.

### Testing Framework and Patterns
- Vitest; dynamic-import mocking; injectable prompt deps (`SwitchPromptDeps`, `LaunchIdentityDeps`). Tests only on explicit request per AGENTS.md.

### Coverage Gaps
- No test for a launch-time local-vs-global choice (feature does not exist).

---

## 5. Configuration and Environment

### Environment Variables
- `CODEMIE_NO_PROMPTS=1` (suppresses prompts), `CODEMIE_AGENT` (blocks `canPromptUser`), `CODEMIE_PROFILE_NAME` (output-only export), `CODEMIE_DEBUG`.

### Configuration Files
- Global `~/.codemie/codemie-cli.config.json`, local `.codemie/codemie-cli.config.json` (version 2, `activeProfile`, `profiles`). The repo's own local file currently defines a single profile `epm-cdme` with `activeProfile: "default"` (a name not defined locally), which exercises `resolveLocalProfileName` rule 3.

### Feature Flags and Deployment Concerns
- None found for profile selection.

---

## 6. Risk Indicators

- Speculative: "global profile" is a layer, not an exclusive state: a same-named local profile overlays global (`config.ts:268-282`), and `applyProjectOnly` still supplies local project identity for differently named ones; honouring "do not silently switch" may touch these merge rules, not just the launcher.
- Speculative: a choice made only in `AgentCLI.handleRun` leaves ~25 other `ConfigLoader.load` callers (Purpose D) and hooks resolving the local profile implicitly.
- Keeps an existing mechanism in place: implicit local `activeProfile` selection (`config.ts:696`) with many consumers (Consumers section).
- Non-interactive paths (`--task`, non-TTY, `CODEMIE_NO_PROMPTS`, `CODEMIE_AGENT`) are unspecified by the task; existing convention is warn-and-continue.
- Ambiguity of "startup" (managed-agent launch vs any command) and of "local profiles available" (which counts: any profile in nearest `.codemie`, including those with partial config, lone-profile rule 3).
- `configDir` may be an ancestor of cwd; the prompt location semantics follow `findNearestConfigDir`.
- Per-run choice is not persisted; relationship to `switchProfile`/local `activeProfile` unspecified.
- Guide `project-config.md` documents current behaviour and would become stale.

---

## 7. Summary for Complexity Assessment

The silent selection lives in `ConfigLoader.resolveProfileName` / `resolveLocalProfileName` (`src/utils/config.ts:696,724`), invoked for managed agent launches from `AgentCLI.handleRun` (`AgentCLI.ts:260-270`). Layers: agent launch/CLI, config utility, and the interactive-utility helpers. Reusable pieces already exist: `listProfiles()` with local/global source, `promptProfileSelection`, inquirer list prompts with test seams, and `canPromptForProject` gating. No existing launch-time choice between local and global exists.

Novelty is moderate: the prompt itself follows established patterns, but "remain on global" has no existing representation because local profiles are merged as layers, and about 25 other `ConfigLoader.load` callers share the implicit rule. Test coverage of config merge and launch seams is solid and tests exist to extend; none for this behaviour.

Key risks: scope of "startup", merge semantics of "global" with same-named overlays, non-interactive handling, and documentation drift.

---

## 8. External References

None named by the task. (Guide `.ai-run/guides/usage/project-config.md` was named as repo context and read; facts cited in Section 2.)
