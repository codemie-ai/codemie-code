# Technical Research

**Task**: analytics prompt-reduction setup config-loader
**Generated**: 2026-12-15
**Research path**: filesystem

---

## 1. Original Context

EPMCDME-19109 (Bug). Summary: [CLI Analytics][setup] The project file written for prompt reduction breaks CLI 0.17.8 and older: codemie-claude does not start, Copilot CLI is blocked.

Precondition: File written by codemie-code main cabe67b2 (includes PR #898, feat(analytics): add opt-in prompt reduction), in a project that has no .codemie/codemie-cli.config.json yet. Read by CLI 0.17.8 with a valid global profile.

Description: `codemie setup` saves "On for this project only" as a file that holds only the `analytics` key and advises: "commit it to apply for your team". Released CLI versions reject such a file. Once committed, every teammate who has not upgraded loses the CLI in that repository.

Steps: 1) New CLI, `codemie setup`, choose "On for this project only", commit .codemie/codemie-cli.config.json — content {"analytics":{"promptReduction":true}}. 2) Machine with CLI 0.17.8 pulls repo. 3) codemie-claude --task "hello", codemie profile list, codemie doctor fail. 4) Copilot CLI hooks block. 5) Claude Code UserPromptSubmit hook fails.

Actual: codemie-claude exit 1: "Unrecognized config format at <repo>/.codemie/codemie-cli.config.json. Expected multi-provider (version 2) format." profile list / doctor exit 1. Copilot CLI prompt replaced by "CodeMie internal error..." and tool call denied. Claude Code UserPromptSubmit fails, event lost.

Expected: A project file that setup tells the team to commit does not break the CLI versions already in use.

Cause and possible fix: The 0.17.8 loader accepts a file without profiles only when it has "version": 2 (EPMCDME-18101, fixed in 0.17.6). PR #898 taught the new loader to accept an analytics-only file, but older versions cannot get that change. Writing "version": 2 into the file fixes it for 0.17.8: {"version":2,"analytics":{"promptReduction":true}}. Versions before 0.17.6 do not have the EPMCDME-18101 fix, so they are expected to fail even then. Setup and the docs should name the minimum CLI version for the team.

Impact: Best fixed before the release of EPMCDME-17748: files committed without version will stay in repositories.

---

## 2. Codebase Findings

### Existing Implementations

**Purpose A: write the project-scoped prompt-reduction flag.**
- `writeProjectReductionFlag(projectDir)` — `src/utils/analytics-reduction-setting.ts:112`, delegates to private `writeFlag(file, value)` (`:99-109`). Rules: reads the file; unreadable JSON throws `ConfigurationError`; missing file → base `{}`; result is `{ ...base, analytics: { ...analytics, promptReduction: value } }`. A missing file is written with indent `0` and no trailing newline, i.e. exactly `{"analytics":{"promptReduction":true}}` (the reported shape). An existing file keeps every key, its indentation and trailing newline. It never adds `version`. Sole production caller: `src/cli/commands/setup.ts:608` (`applyReductionChoice`, choices `project` and `projectOnly`).
- `writeGlobalReductionFlag(on)` — `analytics-reduction-setting.ts:141`, same `writeFlag` on `~/.codemie/codemie-cli.config.json` (global file; not the reported bug).
- `removeProjectReductionFlag(projectDir)` — `:122-137`. Removes `promptReduction`, and `analytics` when it becomes empty, keeping other keys. Today on a writer-created file it leaves `{}`. Called from setup's "Off" path (`turnOffReduction`, setup.ts after `:621`).
- `ConfigLoader.initProjectConfig` — `src/utils/config.ts:1428`: writes a profile into the project file, carrying over every existing key including `analytics` (output always has `version: 2`).
- `ConfigLoader.switchProfile` local branch — `config.ts:1201-1224`: when the local store is not multi-provider it writes `{version:2, activeProfile, profiles:{}, analytics?}`; but `loadLocalProfileStore` returns `undefined` for analytics-only files, so such a file goes the global branch and stays untouched.

**Purpose B: read/accept a project file without profiles.**
- Current loader: `ConfigLoader.loadLocalMultiProviderConfig` `config.ts:910-928` + `classifyLocalConfig` `:930-937`: `{}` → empty; multi-provider → complete; `version === 2` → partial; else `isAnalyticsOnly(raw)` (`config.ts:97-101`, keys only `analytics` object + optional `version`) → partial; otherwise throws `Unrecognized config format ... Expected multi-provider (version 2) format.` (`:926`).
- `hasLocalProfileStore` / `loadLocalProfileStore` — `config.ts:839-847`: false when missing or `isAnalyticsOnly`. Callers: `setup.ts:85`, `setup.ts:509` (`updateStorageLocation`), `profile/index.ts:87,141,370,419`, `AgentCLI.ts:291`.
- `hasLocalConfig`/`hasProjectConfig` — `config.ts:1589-1603`: true whenever the file exists (used by `identity-fields.ts:367,390`).
- Flag reader `readReductionFlag` — `analytics-reduction-setting.ts:45-57`: reads only `analytics.promptReduction`; ignores `version`.

**Purpose C: tell the user to commit / name compatible versions.**
- `setup.ts:618`: `'  Saved in .codemie/codemie-cli.config.json (commit it to apply for your team)'`. No version mention anywhere in setup.
- Docs: `docs/PROXY-AND-ANALYTICS.md:161` ("commit it to apply it to your team…force-added"); `docs/CONFIGURATION.md:313-330` (example JSON `{"analytics":{"promptReduction":true}}` without `version`; line 328 "A project file may hold only this key (no profiles); `codemie setup` writes it that way"); `docs/ARCHITECTURE-CONFIGURATION.md:19-26` (rule "A project file may hold only `analytics`"); `docs/COMMANDS.md:32`. None names a minimum CLI version. Precedent for naming older-version behavior: `docs/ANALYTICS-SYNC.md:347` ("Earlier CLI versions on the same machine… 0.17.6… 0.17.5 or earlier").

### Decisions Already in the Code

- Writer creates the minimal file (no `version`) — `analytics-reduction-setting.ts:105`; alternative: seed `{version:2}`; reason recorded: none found beyond tests pinning the exact string.
- Turning a project off removes the key, never writes `false` (comment `:116-121`) — so a committed file never forces off for the team.
- **Released loader behaviour (verified in git):** v0.17.8 `classifyLocalConfig` = `isMultiProviderConfig → complete; raw.version === 2 ? 'partial' : 'unrecognised'` (`git show v0.17.8:src/utils/config.ts` ~line 897-901). Added by `aadb6452 fix(config): accept a local config without profiles or activeProfile (#932)`, first tag containing it v0.17.6 (tags v0.17.6/7/8). v0.17.5 `loadLocalMultiProviderConfig` accepts only multi-provider or `{}`, else throws (`git show v0.17.5:src/utils/config.ts:850-866`). So `{"version":2,"analytics":{...}}` is accepted by 0.17.6–0.17.8; rejected by ≤0.17.5. Note the git commit message does not carry the key EPMCDME-18101 (`git log --grep=18101` empty); identification by content.
- v0.17.8 has no `isAnalyticsOnly`/`hasLocalProfileStore`: its setup uses `hasLocalConfig` (file exists) — `git show v0.17.8:src/cli/commands/setup.ts:70,88,124` — "Update an existing profile" picks `storageLocation = 'local'` whenever the file exists; it prints "Local configuration detected".
- `package.json` version is still `0.17.8`: prompt reduction (#898, 17f77413) is unreleased.

### Task Statements Checked Against the Code

- "setup saves … a file that holds only the `analytics` key" — holds (`writeFlag`, missing-file branch; test asserts exact string).
- "0.17.8 loader accepts a file without profiles only when it has version 2" — holds (v0.17.8 `classifyLocalConfig`).
- "fixed in 0.17.6" — holds (aadb6452 first in v0.17.6).
- "Writing version 2 fixes it for 0.17.8" — holds for `loadLocalMultiProviderConfig`; the current loader also accepts it (`isAnalyticsOnly` allows `version`; tested `config-project-override.test.ts:138-160`).
- "Versions before 0.17.6 … expected to fail even then" — holds (v0.17.5 code).
- "PR #898 taught the new loader to accept an analytics-only file" — holds (`config.ts:935-936`).
- Copilot/Claude hook failure in 0.17.8 — unverified here (hook code of 0.17.8 not traced); the error string matches v0.17.8 `config.ts:893`.
- Fix keeps existing-file merge in `writeFlag` in place: an existing file without `version` that already is not multi-provider is outside the reported precondition — unverified how common.

### Consumers of Changed Contracts

Shared contract: the on-disk shape of a writer-created project file.
- `src/utils/__tests__/analytics-reduction-setting.test.ts:140-143` asserts `toBe('{"analytics":{"promptReduction":true}}')`.
- `src/cli/commands/__tests__/setup-reduction.test.ts` mocks the writer (no shape assertions); `setup-update-location.test.ts` covers `updateStorageLocation`.
- Readers: current `classifyLocalConfig`, `isAnalyticsOnly`, `hasLocalProfileStore`, `readReductionFlag`, `omitPlaceholderKeys` (`config.ts:950+`, keeps partial files partial) — all accept `version: 2`.
- `removeProjectReductionFlag`: on a `{version:2, analytics:{promptReduction:true}}` file it would leave `{"version":2}` (not `{}`). Current `isAnalyticsOnly({version:2})` is false (analytics required) → `hasLocalProfileStore` returns true for it; `classifyLocalConfig` → partial. v0.17.5 would throw on `{"version":2}`; v0.17.6+ accept it.
- Docs listed in Purpose C.

### Architecture and Layers Affected

- CLI layer: `src/cli/commands/setup.ts` (analytics privacy step, message at `:618`).
- Utils/config layer: `src/utils/analytics-reduction-setting.ts`, `src/utils/config.ts` (ConfigLoader).
- Docs: `docs/PROXY-AND-ANALYTICS.md`, `docs/CONFIGURATION.md`, `docs/ARCHITECTURE-CONFIGURATION.md`, `docs/COMMANDS.md`.

### Integration Points

- Writer is reached only from setup; readers are ConfigLoader (every agent launch, `profile`, `doctor`, hooks via `codemie hook`) and `isReductionOn` (hooks, proxy, metrics).
- `addOptedInProject` (`analytics-reduction-setting.ts:166`) — home list, unaffected by file shape.

### Patterns and Conventions

- Atomic writes via `writeFileAtomic`; `ConfigurationError` for unreadable files; never overwrite unparseable JSON.
- Local config schema is `version: 2` (`.ai-run/guides/usage/project-config.md:26`).

---

## 3. Documentation Findings

### Guides and Architecture Docs
- `.ai-run/guides/usage/project-config.md` — states both files use `version: 2`; no analytics mention.
- `docs/ARCHITECTURE-CONFIGURATION.md:19-26`, `docs/CONFIGURATION.md:313-338`, `docs/PROXY-AND-ANALYTICS.md:155-165`.

### Architectural Decisions
- EPMCDME-17748 task docs: `docs/superpowers/tasks/2026-11-24-epmcdme-17748-prompt-reduction/` (story AC1 "can be committed and apply to every developer").
- #932 task docs committed with aadb6452 (spec/plan/technical-analysis under `docs/superpowers/tasks/`).

### Derived Conventions
- Older-CLI compatibility notes are written as prose bullets naming versions (`docs/ANALYTICS-SYNC.md:347`).

---

## 4. Testing Landscape

### Existing Coverage
- `src/utils/__tests__/analytics-reduction-setting.test.ts` — writer/remover/reader, exact-string assertions (`:140-190`).
- `src/utils/__tests__/config-project-override.test.ts:82-177` — analytics-only file with and without `version` (load, switchProfile, deleteProfile, hasLocalProfileStore, reject other content).
- `src/utils/__tests__/config-partial-local.test.ts` — version-2 partial files (#932).
- `src/cli/commands/__tests__/setup-reduction.test.ts`, `setup-update-location.test.ts`.

### Testing Framework and Patterns
Vitest; temp dirs with real fs; setup tests mock `inquirer.prompt` and the reduction module.

### Coverage Gaps
- No test asserts compatibility with the released loader shape (version 2 present) for writer output.
- No test for `removeProjectReductionFlag` on a file containing `version` only besides analytics; no test of `hasLocalProfileStore` on `{"version":2}`.
- No test on the setup message text at `setup.ts:618`.

---

## 5. Configuration and Environment

### Environment Variables
None specific; `CODEMIE_HOME` affects global path via `getCodemiePath`.

### Configuration Files
- `<project>/.codemie/codemie-cli.config.json` (project, committable); `~/.codemie/codemie-cli.config.json` (global); `~/.codemie/analytics-reduction-projects.json` (opted-in list).

### Feature Flags and Deployment Concerns
- Feature unreleased (`package.json` 0.17.8); files already written by main builds without `version` stay in repos (current loader still accepts them).

---

## 6. Risk Indicators

- Exact-string test `analytics-reduction-setting.test.ts:143` pins the current file shape.
- Speculative: adding `version` only on file creation leaves existing non-v2 files written by main builds (`{"analytics":…}`) unchanged; a re-run of setup on such a file would not add it unless the merge path does.
- Speculative: `removeProjectReductionFlag` on a versioned file leaves `{"version":2}`, which current `hasLocalProfileStore` counts as a profile store (affects `setup.ts:85,509`, `profile/index.ts`), and which ≤0.17.5 rejects.
- Released 0.17.6–0.17.8 treat any existing project file as local config in `setup` "Update" (`storageLocation='local'`) and print "Local configuration detected"; a versioned analytics-only file can receive a profile from an old CLI's setup (behaviour of old versions, not fixable here).
- ≤0.17.5 rejects any non-empty non-multi-provider project file; no in-repo mechanism names a minimum CLI version (setup message `setup.ts:618`, docs `PROXY-AND-ANALYTICS.md:161`, `CONFIGURATION.md:322-328` show the unversioned shape).
- `docs/ARCHITECTURE-CONFIGURATION.md:26` and `CONFIGURATION.md:328` describe the analytics-only shape as the writer's output.
- Hook failure paths of 0.17.8 (Copilot, Claude UserPromptSubmit) not traced; assumed to go through the same loader throw.

---

## 7. Summary for Complexity Assessment

The bug sits in one writer: `writeFlag` in `src/utils/analytics-reduction-setting.ts` creates a missing project file as `{"analytics":{"promptReduction":true}}`, invoked only from `codemie setup`'s Analytics privacy step (`setup.ts:608`), which then prints "commit it to apply for your team" (`setup.ts:618`). Git history confirms the released loaders: v0.17.6–0.17.8 (commit aadb6452, #932) accept a profile-less project file only when `version === 2`; v0.17.5 accepts only full multi-provider or `{}`. The current loader already accepts the versioned analytics-only shape (`isAnalyticsOnly` allows `version`), with tests.

Change surface is small and local: the writer (and possibly the remover's leftover `{"version":2}`), one setup message, and four docs (`PROXY-AND-ANALYTICS.md`, `CONFIGURATION.md`, `ARCHITECTURE-CONFIGURATION.md`, possibly `COMMANDS.md`). No new patterns, no external integrations, no migrations. The feature is unreleased (package.json 0.17.8).

Tests are good around the area (Vitest, real temp fs) but one test pins the exact unversioned string, and none covers the remover on a versioned file or `hasLocalProfileStore` on `{"version":2}`. Main risk factors: the leftover `{"version":2}` after "Off", files already committed by main builds without `version`, and ≤0.17.5 remaining incompatible regardless.

---

## 8. External References

None named by the task as a file/URL source. Referenced version behaviour was verified in-repo via git: tags `v0.17.5`, `v0.17.6`, `v0.17.8`; commit `aadb6452` (#932) introduces the `version === 2` → partial rule (EPMCDME-18101 key is not in the commit message); commit `17f77413` (#898) introduces the writer and `isAnalyticsOnly`.
