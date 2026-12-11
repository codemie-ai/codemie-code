# Technical Research

**Task**: profile local global startup AgentCLI ConfigLoader (rework EPMCDME-18028)
**Generated**: 2026-12-09
**Research path**: filesystem

---

## 1. Original Context

Rework EPMCDME-18028 on branch feat/EPMCDME-18028-profile-choice-at-startup (draft PR #983). The first implementation does not match the ticket.

ORIGINAL TICKET
Summary: When the CodeMie CLI starts in a directory with one or more configured local profiles, notify the user and let them choose whether to use a local profile or remain on the global profile.
Description: The CLI can silently switch to a local profile when run from a folder where one is configured. Making this behavior visible and asking the user to choose helps prevent unexpected changes to the profile used for CLI commands.
Preconditions: CodeMie CLI is installed. A global profile is configured. The current folder has at least one configured local profile.
Scenarios of Use: The user starts the CLI from a folder with a local profile configured. The CLI warns that local profile(s) are available. The CLI offers the user a choice to switch to a local profile or continue using the global profile. The CLI uses the profile selected by the user.
Affected Areas: CodeMie CLI startup behavior; local and global profile selection.
Acceptance Criteria: (1) When local profile(s) are available at startup, the CLI displays a warning that identifies their availability. (2) The user can choose a local profile or remain on the global profile. (3) The CLI uses the profile selected by the user for that run. (4) If the user chooses the global profile, the CLI does not silently switch to a local profile. (5) When no local profiles are available, startup behavior remains unchanged.

WHAT WENT WRONG: the first iteration built a different flow. It offers a global profile INSTEAD of the local one (offerGlobalProfileInsteadOfLocal in src/agents/core/global-profile-offer.ts, called from src/agents/core/AgentCLI.ts around line 278; CODEMIE_IGNORE_LOCAL_CONFIG env and an ignoreLocalConfig option in src/utils/config.ts ConfigLoader.load; a shared profile selection list in src/cli/commands/profile/selection.ts refactored out of src/cli/commands/profile/index.ts; tests under src/agents/core/__tests__ and src/utils/__tests__). The branch diff vs upstream/main (merge-base b03248087a8e91405ce1d126d47c99dc6fb10228) is the first-iteration work (~33 files; ignore docs/superpowers/** artifacts).

GOAL: reread the requirements, identify exactly where the current implementation deviates from the ticket, and say what is needed to refactor to the specified business logic while removing unnecessary logic/abstractions from the first iteration and keeping it simple. Research needed: (a) how config is currently resolved at startup (global ~/.codemie config vs nearest/local .codemie config; where "silent switch to local" happens; what "local profile" means in code, how local profiles are listed, whether a local config can hold several profiles); (b) which commands/entry points run at startup (agent launchers via AgentCLI.handleRun, `codemie` main CLI, others) and where the warning/choice should live; (c) the non-interactive guards (canPromptForProject, CODEMIE_AGENT, CODEMIE_NO_PROMPTS, --profile, task mode) and what must stay; (d) what in the first-iteration diff should be reverted vs kept; (e) which existing tests cover each piece. Do not modify source files; only write technical-analysis.md.

---

## 2. Codebase Findings

### Existing Implementations

Purpose A: know the repository has local profile(s) before a launch uses one.
- `src/utils/config.ts:1242` `ConfigLoader.listProfiles(workingDir)` - merged global + local list, each row `{name, active, profile, source:'local'|'global'}`; a same-named local profile replaces the global row (`source:'local'`). Reads local via `loadLocalJsonConfig`. Consumers: `src/cli/commands/profile/*` (list/switch/status). Already lists several local profiles.
- `src/utils/config.ts:611` `getLocalProfileInUse(workingDir, profileName?)` (first iteration, new) - returns ONE name: the local profile the loader would overlay, else undefined. Single consumer: `global-profile-offer.ts:54`; `isLocalProfile` (config.ts:620) now delegates to it (other `isLocalProfile` callers unchanged).
- Rules of "in use" (`resolveLocalProfileName`, config.ts:765): same-named local profile as selected; else local `activeProfile` if defined locally; else the sole local profile; else selected name. So a local file with 2+ profiles and no/global-only `activeProfile` yields no "in use" profile although local profiles are available.
- A local file can hold several profiles: v2 `profiles` map (`loadLocalMultiProviderConfig`, config.ts:914; `isMultiProviderConfig`). Legacy single-provider local files count as profile `default` (config.ts:718).

Purpose B: the silent switch to local (the behavior the ticket targets).
- `ConfigLoader.resolveLayered` (config.ts:247): global profile loaded as base (`loadGlobalConfigProfile`), then `loadLocalConfigProfile(workingDir, localProfileName)` overlaid field by field; `resolveProfileName` (config.ts:737) takes local `activeProfile` as the selected name when `--profile` is absent. Documented in `.ai-run/guides/usage/project-config.md` (rules table lines ~36-63).
- Separately, local `workspace` (project id, integration) and project `.env` are layered via `applyWorkspaceLayers` / `loadDotenv` independent of profile choice.
- Config dir: AgentCLI uses `findNearestConfigDir(process.cwd())` (`identity-fields.ts:365`, nearest `.codemie` up to git root); `.env` stays in cwd.

Purpose C: ask the user / pick a profile in a terminal.
- `src/cli/commands/profile/index.ts` `codemie profile switch` - interactive list with `[Local]`/`[Global]` tags; first iteration moved the renderer and keypress loop into `src/cli/commands/profile/selection.ts` (new, 124 lines; `promptProfileRow` returns the row, `promptProfileSelectionCustom` returns the name; index.ts re-exports `renderProfileSelectionUI`). Net refactor only; no behavior change to `switch`.
- `src/agents/core/global-profile-offer.ts` (new, 94 lines) `offerGlobalProfileInsteadOfLocal`: warns/prompts only when a local profile is in use; rows = local-in-use (preselected) + all global profiles; returns a GLOBAL name or undefined (undefined = keep local). Non-prompting path writes a stderr warning; esc/ctrl-c exits 130.
- Existing prompt gates elsewhere in the launch: `runProviderSettingsCheck` (`AgentCLI.ts:~379`, `canPromptForProject({task}) && !options.silent`), `resolveLaunchIdentity` (`AgentCLI.ts:~414`, `canPromptForProject({task})`).

Purpose D: the launch uses the chosen profile for that run.
- `AgentCLI.handleRun` (`AgentCLI.ts:~272-296`): `ConfigLoader.load(configDir, {name: options.profile ...}, process.cwd())`. `options.profile` is the only existing per-run selection; the first iteration feeds the pick into `name` and additionally passes `ignoreLocalConfig`.
- Child/hook processes reload config by profile name: `CODEMIE_PROFILE_NAME` exported (`AgentCLI.ts:~481`); `loadHookConfig` (`identity-fields.ts:~300-318`) uses it; `hook-auth-profile.ts:72` and `OtlpAgentAdapter` reload via `ConfigLoader.load(configDir[, {name}])`. First iteration added `CODEMIE_IGNORE_LOCAL_CONFIG` to carry "ignore local" into those.

Other touched code (not named above): `src/agents/core/launch-identity.ts` (+`ignoreLocalConfig` option), `src/utils/project-binding.ts` (+`IGNORE_LOCAL_CONFIG_ENV`, `isLocalConfigIgnored`), `.ai-run/guides/usage/project-config.md` (+21 lines section "Launch-time choice between a local and a global profile").

### Decisions Already in the Code
- Local config overlays global by design ("does not isolate", project-config.md:26); no prior way to disable it for a run. `--profile X` with a differently named local profile already drops the local profile layer (`applyProjectOnly`, config.ts:~294) but keeps the local workspace project overlay.
- Convention for per-run profile choice: `--profile` -> `cliOverrides.name` -> load; nothing persisted. `codemie profile switch` persists `activeProfile` (local if `.codemie` exists, global otherwise).
- Convention for interactive gating: `canPromptForProject({task})` (`interactive.ts:23`: false for task, `CODEMIE_NO_PROMPTS=1`, non-TTY stdin/stdout); `canPromptUser()` (`interactive.ts:~35`) additionally false for `CODEMIE_AGENT`. Non-TTY/task also auto-enable silent mode (`AgentCLI.ts:252`).
- Launcher-only placement: only agent launchers run `findNearestConfigDir` + a local-aware `ConfigLoader.load` with a TTY choice; no recorded ADR for a launch-time profile chooser (none found in docs/ or guides).

### Task Statements Checked Against the Code
- "CLI can silently switch to a local profile": holds - overlay via local `activeProfile`/sole local profile/same-name (config.ts:765-795).
- "one or more configured local profiles ... at least one": partly contradicted by first iteration - `getLocalProfileInUse` returns undefined for a local file with several profiles and no usable `activeProfile`, so no warning there (config.ts:611-617; test `config-partial-local.test.ts` "returns undefined when the local file has profiles but no activeProfile").
- "choose a local profile or remain on the global profile": contradicted by first iteration - the list offers only the single in-use local profile plus global ones, default cursor on local (`global-profile-offer.ts:80-91`).
- "If global chosen, no silent switch to local": first iteration achieves it by ignoring the whole local file (profile, activeProfile, workspace project, project `.env`) - broader than the statement; the narrower mechanism already in code is `--profile <global name>`, which drops the local profile layer but keeps local workspace/`.env`.
- "When no local profiles, behavior unchanged": holds for the first iteration (returns undefined when none in use) but note the non-prompt path now prints a stderr warning for any local-in-use launch.
- "A global profile is configured" (precondition): first iteration handles absence with a warning-only branch (`global-profile-offer.ts:70-75`).
- "CLI startup" scope: unverified for non-launcher commands - see Integration Points.

### Consumers of Changed Contracts
- `ConfigLoader.load` 4th param `loadOptions` (config.ts:228): callers passing it: `AgentCLI.ts:~296`, `identity-fields.ts:317-318`. ~30 other non-test callers unchanged (e.g. `copilot-cli.launch-env.ts:14`, `profile/index.ts:34`, `hook-auth-profile.ts:72`, `proxy/*`, `assistants/*`, `skills/*`, `models.ts`, `doctor/*`).
- `identity-fields.ts` `ConfigLoader.load` call now always has an explicit 3rd/4th arg (`configDir`, `undefined`): forced edits to 3 assertions in `OtlpAgentAdapter.test.ts:488,518,567`.
- `ConfigLoader.resolveProfileIdentity(…, ignoreLocalConfig)` and `isLocalProfile(…, ignoreLocalConfig)`: callers `launch-identity.ts:90`, `identity-resolver`/others unchanged by default.
- `loadHookConfig` consumers (Claude/Copilot/Copilot-CLI OTLP hooks) read `CODEMIE_IGNORE_LOCAL_CONFIG` only when `launched` is truthy.
- `promptProfileSelectionCustom` / `renderProfileSelectionUI`: consumers `profile/index.ts:12,51` plus any tests importing the re-export.
- Not covered: `copilot-cli.launch-env.ts:14` loads config without the pick (the copilot-cli plugin builds its own env from `ConfigLoader.load`), so a pick made in AgentCLI is not visible there.

### Architecture and Layers Affected
CLI/agent-launcher layer (`AgentCLI.handleRun`), utils/config layer (`ConfigLoader`), CLI profile UI (`src/cli/commands/profile/`), telemetry hook identity (`identity-fields.ts`, `launch-identity.ts`).

### Integration Points
- Entry points: all `bin/codemie-<agent>.js` and `codemie <agent>` shortcut commands go through `AgentCLI.handleRun` (single call site of the launch `ConfigLoader.load`). `src/cli/index.ts` (main `codemie`) has no `ConfigLoader` use; subcommands load config individually and are separate surfaces (`profile`, `proxy`, `assistants`, `skills`, `models`, `doctor`).
- Local profile writer/reader: `ConfigLoader.saveLocalMultiProviderConfig`, `hasLocalConfig`.
- `CODEMIE_AGENT` is read only in the first-iteration AgentCLI line (`canPrompt: ... && !process.env.CODEMIE_AGENT`) at startup; elsewhere in launch flow it is not part of `canPromptForProject`.

### Patterns and Conventions
ES modules with `.js` imports and `@/` alias, dynamic imports inside `handleRun`, `logger`/stderr via chalk for warnings, `inquirer`-free custom raw-mode lists for profile selection, `ConfigLoader` static methods, output-only env vars (`CODEMIE_PROFILE_NAME`, `CODEMIE_PROJECT_BINDING`).

---

## 3. Documentation Findings

### Guides and Architecture Docs
- `.ai-run/guides/usage/project-config.md` covers resolution rules (lines 26-63) and, on this branch, the added chooser section (line 67+). `.ai-run/guides/architecture/architecture.md` (layers). `docs/ARCHITECTURE-PROXY.md` for hook/proxy launch.

### Architectural Decisions
None recorded for a launch-time local/global chooser. First-iteration decisions are in `docs/superpowers/tasks/*/{spec,plan,decisions.jsonl}` (ignored per task).

### Derived Conventions
Per-run, non-persisted selection via `cliOverrides.name`; prompts gated by `canPromptForProject`; warnings to stderr.

---

## 4. Testing Landscape

### Existing Coverage (first-iteration tests)
- `src/agents/core/__tests__/global-profile-offer.test.ts` (111 lines, 6 tests) - covers the offer module (whole file tied to it).
- `src/agents/core/__tests__/AgentCLI-project-seam.test.ts` - new `describe('choosing a global profile instead of the repository local one')` (lines 102-210): load with ignoreLocalConfig + env export, no offer with `--profile`, `canPrompt` matrix (task, CODEMIE_AGENT, CODEMIE_NO_PROMPTS, no TTY), unchanged path; the first `describe` (line 48, project export) pre-exists.
- `src/utils/__tests__/config-project-override.test.ts` `describe('ignoreLocalConfig')` (line 837-880, ~45 lines); `config-partial-local.test.ts` (+34, `getLocalProfileInUse` cases; file pre-exists).
- `src/agents/core/__tests__/launch-identity.test.ts` (+40) and `src/agents/core/event-fields/__tests__/identity-profile.test.ts` (+22) - ignore flag in identity/hook loading.
- `src/utils/__tests__/project-binding.test.ts` (+9 `isLocalConfigIgnored`).
- `OtlpAgentAdapter.test.ts` - 3 assertions edited only because of the extra `load` args.
- Pre-existing, retained by any rework: `config-project-override.test.ts` layering/priority tests (lines 249-880), `config-partial-local.test.ts`, other `AgentCLI-*.test.ts` files (resume, silent-flag, model-source, bedrock-gate). No pre-existing tests for `profile/selection.ts` rendering located beyond `profile` command tests under `src/cli/commands/__tests__` / `profile/__tests__`.

### Testing Framework and Patterns
Vitest; dynamic-import mocking after `vi.mock`; AgentCLI tests stub `ConfigLoader`, adapter and `canPromptForProject` inputs via TTY/env toggles.

### Coverage Gaps
No test for a local file with several profiles and no usable `activeProfile` triggering a warning/choice; none for "choose a local profile" among several; copilot-cli launch path (`copilot-cli.launch-env.ts`) untested for the choice.

---

## 5. Configuration and Environment

### Environment Variables
`CODEMIE_NO_PROMPTS` (interactive.ts), `CODEMIE_AGENT` (canPromptUser, first-iteration AgentCLI line), `CODEMIE_PROFILE_NAME` (exported by launcher; read by hooks), `CODEMIE_IGNORE_LOCAL_CONFIG` (new, first iteration; read via `isLocalConfigIgnored`; exported as `'1'`/`''` at `AgentCLI.ts:~485`).

### Configuration Files
`~/.codemie/codemie-cli.config.json` (global), `<nearest>/.codemie/codemie-cli.config.json` (local, same v2 schema; `profiles`, `activeProfile`, `workspace`), project `.env`. The working tree has an unrelated modified `.codemie/codemie-cli.config.json` in this checkout.

### Feature Flags and Deployment Concerns
None found.

---

## 6. Risk Indicators

- Existing mechanism kept in place: local overlay in `resolveLayered`/`resolveLocalProfileName` and local `activeProfile` selection still decide the default profile (Existing Implementations B); the ticket's "no silent switch" statement sits on top of it.
- "Available" vs "in use" mismatch: first-iteration detection (`getLocalProfileInUse`) returns one name or nothing; `listProfiles` already enumerates all local profiles (config.ts:1242).
- The first iteration widened "ignore local" to workspace project and project `.env` plus an env var carried to hook processes (`identity-fields.ts`, `launch-identity.ts`, `project-binding.ts`); that surface exists only because the choice is implemented as ignoring the file.
- Speculative: a chosen local profile must reach hook processes too; today they reload by `CODEMIE_PROFILE_NAME` alone, so a name-based pick may need verification against local-name collisions with a global profile of the same name (same-named local overlays global).
- Speculative: copilot-cli plugin launch env loads config separately (`copilot-cli.launch-env.ts:14`) and may not see the choice.
- Behavior at startup for non-prompt launches: first iteration prints a stderr warning in task/CI/agent-launched runs; stderr is read by programmatic consumers (silent-mode comment `AgentCLI.ts:241-250`).
- Guide edit and a `selection.ts` extraction are unrelated to behavior; reverting needs `profile/index.ts` re-export (`index.ts:51`) restored.
- No tests for several-local-profiles case.

---

## 7. Summary for Complexity Assessment

The ticket's flow lives in one place: `AgentCLI.handleRun` just before the launch `ConfigLoader.load` (`AgentCLI.ts:~272-296`), the only launcher call site, using `findNearestConfigDir`, `ConfigLoader.listProfiles` (already lists all local and global profiles with `[Local]/[Global]` source) and the existing `profile switch` list UI. Resolution today: global profile is the base, the local `.codemie` file overlays it (same-name, local `activeProfile`, sole local profile) and local `workspace`/`.env` are layered separately; this overlay is the "silent switch".

The first iteration deviates in four ways: (1) it triggers only when exactly one local profile is "in use" (`getLocalProfileInUse`), not when one or more local profiles are available; (2) the list is "local in use + all globals" and returns only a global pick or nothing, so the user cannot choose among several local profiles and the question is framed as "global instead of local"; (3) choosing global is implemented as ignoring the entire local file (profile, activeProfile, workspace project, project `.env`) via `ignoreLocalConfig`, `CODEMIE_IGNORE_LOCAL_CONFIG`, `isLocalConfigIgnored`, and extra plumbing in `launch-identity.ts`, `identity-fields.ts`, `resolveProfileIdentity`, `isLocalProfile`; (4) it adds a non-prompt warning path and a global-less warning branch. Roughly 17 source/test files and ~740 lines changed, plus doc edits.

Test posture: Vitest coverage of the first iteration is dense (offer, AgentCLI seam, config option, identity), most of which is tied to code that a rework would drop or rewrite; pre-existing layering tests remain valid. Key risks: hook-process reload by profile name, copilot-cli's separate load, and stderr output in non-interactive runs.

### Candidates by file (facts for the spec; no weighing)
- Tied only to the "ignore local" mechanism: `IGNORE_LOCAL_CONFIG_ENV`/`isLocalConfigIgnored` (project-binding.ts + test), `LocalConfigLoadOptions` and `ignoreLocal` branches in config.ts, identity-fields.ts hunk, launch-identity.ts hunk, `resolveProfileIdentity`/`isLocalProfile` extra parameter, their tests (config-project-override `ignoreLocalConfig`, launch-identity +40, identity-profile +22, OtlpAgentAdapter 3 assertions).
- Tied to the offer shape: `global-profile-offer.ts` + test, AgentCLI hunk + seam tests, `getLocalProfileInUse` + `config-partial-local` cases, guide section.
- Reusable as-is: `listProfiles`, `promptProfileRow`/`selection.ts` (shared list UI), `canPromptForProject`, `findNearestConfigDir`.
- Not part of the ticket: `selection.ts` refactor is a prerequisite only if the launcher reuses the list.

---

## 8. External References

None named by the task.
