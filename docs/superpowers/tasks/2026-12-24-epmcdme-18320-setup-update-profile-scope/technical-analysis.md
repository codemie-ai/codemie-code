# Technical Research

**Task**: setup wizard update existing profile ConfigLoader profile scope global local save
**Generated**: 2026-12-24
**Research path**: codegraph

---

## 1. Original Context

Bug EPMCDME-18320 — `codemie setup` > "Update an existing profile" in a directory with a predefined local profile (.codemie/codemie-cli.config.json). User selects a different (global) profile and finishes configuration; changes are written to the local .codemie/codemie-cli.config.json instead of updating the selected profile in its own (global) scope; local profile is overwritten with the other profile's settings. Expected: only selected profile updated in its own scope; local config untouched; updating the local profile itself still saves locally; regression coverage.

---

## 2. Codebase Findings

### Existing Implementations

Purpose A: decide where "Update an existing profile" saves.
- `src/cli/commands/setup.ts:523` `updateStorageLocation(workingDir)` takes NO profile name. `'global'` if `hasLocalProfileStore` is false; else `'local'` if `listProfiles(workingDir)` holds any entry with `source === 'local'` (any profile, not the selected one); else `'global'`. Exported. One production caller (setup.ts:141); four test calls.
- `src/cli/commands/setup.ts:128-141` update branch: picker "Select profile to update" lists `profiles.map(p => p.name)` (names only, no scope shown), sets `profileName`, `isUpdate = true`, then calls `updateStorageLocation(process.cwd())`. The selected name is never passed.
- `src/cli/commands/setup.ts:95` the picker's list is `ConfigLoader.listProfiles()` (cwd).
- `src/utils/config.ts:1235` `listProfiles(workingDir)`: global profiles first, then each local profile; a local profile with the same name REPLACES the global entry (one entry per name, `source: 'local'`). `active` = name equals local `activeProfile` if the local file is a multi-provider config and has one, else the global `activeProfile`. A local `activeProfile` may name a global-only profile (so "active" and "source" can differ).
- `src/cli/commands/setup.ts:81-251` `runSetupWizard` → `handlePluginSetup(provider, setupSteps, profileName, isUpdate, storageLocation)` at :250. The provider is chosen by a fresh prompt (:230), not taken from the selected profile.

Purpose B: persist the profile.
- `src/cli/commands/setup.ts:258-431` `handlePluginSetup`. `storageLocation === 'local'` (:339) → `ConfigLoader.initProjectConfig(workingDir, { profileName, ...config })`. Else (:376) → `ConfigLoader.saveProfile(name, globalProfileFromSetup(provider, config))`. No check of where the named profile lives. For `isUpdate` neither branch asks to switch the active profile (:352, :380 guard on `!isUpdate`).
- `src/utils/config.ts:1428` `initProjectConfig` — the only production caller is setup.ts:341. It sets `activeProfile: profileName` (:1481), writes `profiles[profileName] = profile` (replaces a same-named local profile wholesale, :1482), merges `workspace` (tooling keys merged; identity trio via `withCarriedIdentity`), keeps all other keys of the existing file (`...existing`), and throws `ConfigurationError` when the file is not valid JSON. This is how a global profile's settings land in the local file and the local active profile changes.
- `src/utils/config.ts:1032` `saveProfile` — global only (`loadMultiProviderConfig` → `saveMultiProviderConfig` → `saveGlobalConfig` :853, atomic write). Carries identity via `withCarriedIdentity` (:1077); non-identity workspace keys go to global `workspace`. Sets `activeProfile` only when it is the first profile.
- `src/utils/config.ts:1327` `updateProfile(name, fields, workingDir)` — scope-aware partial update: local file if it is `complete` and holds the name, else global; throws `ConfigurationError` when absent from both. Touches only given fields. Callers: `src/cli/commands/claude-models.ts` (2).
- `src/utils/config.ts:1189` `switchProfile` — writes `activeProfile` to the local file when a local profile store exists, else global.
- `src/cli/commands/setup.ts:318` `ConfigLoader.saveUserEmail(email)` — always writes the global config, before and independent of the storage choice.

Purpose C: know which scope holds a profile name.
- `src/cli/commands/proxy/profile-scope.ts:8` `profileScope(name)` → `'local'` (local profile of that name via `loadLocalConfigProfile`, cwd), else `'global'`, else `undefined`. Local wins when both define it. Consumers: `recordedProfileDir`, `profileDirToRecord` (same file), proxy connect (`connect-destination.ts`), analytics-collection backend, hook wiring tests.
- `src/utils/config.ts:663` `loadLocalConfigProfile`; `:585` `isLocalProfile`; `:732` `resolveLocalProfileName` (selected name's local counterpart → local active → sole local profile → selected). `getProfile(name, workingDir)` (:1304) checks local first, then global.
- `listProfiles` `source` already answers "which scope does the picked name come from" with the same local-wins rule as `profileScope`.

Purpose D: second writer to the local project file during setup.
- `src/cli/commands/setup.ts:413` `runAnalyticsReductionStep()` runs after every profile save (any provider, any scope, update included). Choices `project` / `projectOnly` write the analytics flag into the project's `.codemie/codemie-cli.config.json` (`writeProjectReductionFlag`, :660); `keep`/`global` may add `"version": 2` to it (`versionProjectConfig`, :678-683); `off` may remove the flag and delete the project file if it becomes empty (:703-709). Independent of the profile save; user-driven prompt.

Other touched code: `src/env/types.ts` (`ProviderProfile:59`, `MultiProviderConfig:214`); `orca-plugin/codemie/src/profiles.mjs:197` has its own global-only `saveProfile` (Orca plugin, not the wizard).

### Decisions Already in the Code
- Update location is decided by "does the project hold any local profile", not by the selected profile — `setup.ts:523-527`; doc comment cites EPMCDME-17748 (analytics-only / assistants-only project files must not receive a global profile). Alternative: scope of the selected name (`profileScope`, `listProfiles().source`). Reason for ignoring the name: none found.
- A local save always activates the saved profile (`config.ts:1481`), independent of `isUpdate`. Recorded reason: none found.
- Convention: local profile of the same name wins over global (`listProfiles` override, `profileScope`, `loadLocalConfigProfile`, `getProfile`, `updateProfile`; documented in `.ai-run/guides/usage/project-config.md` resolution table lines 57-61).
- Convention: local config is an overlay, not an isolation; a local `activeProfile` may point to a global profile (guide lines 26, 50, 63).
- Data direction: setup's picker holds `{name}` only; the scope of the pick is stored in `listProfiles()` entries (`source`) and is dropped before `updateStorageLocation`.
- Convention: tests use real files in temp `CODEMIE_HOME` and project dirs.

### Task Statements Checked Against the Code
- "changes are written to the local file instead of the selected global profile" — holds: `updateStorageLocation` returns `'local'` whenever any local profile exists (setup.ts:526); `initProjectConfig` writes it (setup.ts:341).
- "local profile is overwritten with the other profile's settings" — holds in part: `initProjectConfig` adds `profiles[selectedName]` to the local file and sets local `activeProfile` to it (config.ts:1481-1482), so the local active profile becomes the global profile's name; it replaces a local profile only when the names are equal. Other local profiles and keys are kept (`...existing`, `{...profiles}`). If the local file's identity workspace differs, `workspace` is also merged (config.ts:1469-1476).
- "predefined local profile" — consistent with `hasLocalProfileStore` and `listProfiles` source; the exact on-disk shape of the reporter's file (partial vs complete) is unverified; no sample in reach.
- "updating the local profile itself still saves locally" — holds today (for every name, by accident).
- Existing test asserts the current behavior: `setup-update-location.test.ts:53-78` saves global profile `g` into a project holding `p`,`q`, expecting `activeProfile === 'g'`, profile keys `g,p,q`, global file unchanged. Contradicts the task's expected result. Its title says "saves an update of a global profile to a project config that holds profiles".
- "local config untouched" — holds only for the profile save: `runAnalyticsReductionStep` (setup.ts:413) can write to the local file afterward when the user chooses a project option (Purpose D).

### Consumers of Changed Contracts
- `updateStorageLocation(workingDir)` (setup.ts:523): one production caller (setup.ts:141); tests `setup-update-location.test.ts` :42, :49, :66, :84. No other references in `src/` or tests found by search.
- `handlePluginSetup(..., storageLocation)` (setup.ts:258): production callers setup.ts:250 and `proxy/connect-destination.ts:225` — latter passes `(SSO_PROVIDER, steps, null, false, 'global')`: a new-profile global call, never an update; `proxy/__tests__/connect-destination.test.ts` references it (3 mentions). An update-location change does not touch that path.
- `ConfigLoader.initProjectConfig` (config.ts:1428): production caller only setup.ts:341 (plus a comment in `migrations/007-...:120`); tests `setup-update-location.test.ts` (3 mentions), `config-project-override.test.ts` (21 mentions across the file).
- `ConfigLoader.saveProfile` (config.ts:1032): 5 callers in setup.ts per codegraph; tests `setup-update-location.test.ts`, `setup-identity-update.test.ts`, `config-per-profile-identity.test.ts`, `config-project-override.test.ts`.
- `ConfigLoader.listProfiles` (config.ts:1235): setup.ts :95, :353, :525, :757; `switchProfile` (:1191). Shape includes `source`.
- `profileScope` (profile-scope.ts:8): read-only; dependents in proxy connect, analytics-collection backend, hook.analytics-wiring tests, `proxy-connect-recorded-profile` integration test.
- Wizard-level function `runSetupWizard` is module-private; no test imports it (search of `*.test.ts` for `runSetupWizard` found only setup-update-location via `updateStorageLocation`).

### Architecture and Layers Affected
- CLI layer (`src/cli/commands/setup.ts`) → Utils/config (`src/utils/config.ts` `ConfigLoader`). Provider setup steps (`src/providers/plugins/*`) are upstream of save and untouched. Guide architecture: `CLI -> Registry -> Plugin`; setup talks to `ConfigLoader` directly, as elsewhere in the CLI.

### Integration Points
- Setup → `ConfigLoader.listProfiles / hasLocalProfileStore / initProjectConfig / saveProfile / switchProfile / saveUserEmail`; `profileScope` in the proxy CLI answers the same scope question; analytics reduction step writes the project/global flag files.

### Patterns and Conventions
- Static `ConfigLoader` methods; ES modules with `.js` imports; scope strings `'global' | 'local'`; `ConfigurationError` for config failures; `@/` alias.

---

## 3. Documentation Findings

### Guides and Architecture Docs
- `.ai-run/guides/usage/project-config.md` read: two levels (global `~/.codemie/`, local `.codemie/`), same `version: 2` schema; local does not isolate from global; same-named local profile overrides global fields; `activeProfile` switches stored in local config when `.codemie/` exists (line 63). Mentions `codemie setup` "choose global or local" (line 230). No text on which scope "Update an existing profile" saves to.
- `.ai-run/guides/architecture/architecture.md`, `testing/testing-patterns.md` exist; not read for this run (no layer-boundary change found).

### Architectural Decisions
- EPMCDME-17748 comment on `updateStorageLocation`; EPMCDME-15411 comment on identity in `saveProfile`; EPMCDME-18320 is this task (branch name `fix-local-profile-overwrite-on-global-profile-update`).

### Derived Conventions
- Same-named local wins; otherwise global. Update paths that need scope use the local-first lookup (`updateProfile`, `getProfile`).

---

## 4. Testing Landscape

### Existing Coverage
- `src/cli/commands/__tests__/setup-update-location.test.ts` — real temp `CODEMIE_HOME` + project; settings-only file, no file, assistants-only file, local-store save keeping other keys (:53-78), integration drop/keep on project moves (:91, :105). It calls `updateStorageLocation` and then the `ConfigLoader` save itself; it does not run `handlePluginSetup`.
- `src/cli/commands/__tests__/setup-identity-update.test.ts` — identity on update via `saveFromSetup` helper (a test-local helper that mirrors the save step).
- `src/utils/__tests__/config-update-profile.test.ts` — `updateProfile` local-first/global scope.
- `src/utils/__tests__/config-project-override.test.ts`, `config-per-profile-identity.test.ts` — layering, `initProjectConfig`, global save.
- `src/cli/commands/proxy/__tests__/connect-destination.test.ts` — references `handlePluginSetup` (global new-profile call).

### Testing Framework and Patterns
- Vitest; `@group unit`; real files in `mkdtemp` dirs with `process.env.CODEMIE_HOME` set and restored; no `ConfigLoader` mocks in the setup tests.

### Coverage Gaps
- No test for: selected profile global-only while the project holds a different local profile (the bug); selected name existing in both scopes; local file byte-unchanged after a global update with local profiles present; local activeProfile unchanged. No test drives `handlePluginSetup` or the wizard with an update.

---

## 5. Configuration and Environment

### Environment Variables
- `CODEMIE_HOME` (global config dir, via `getCodemieHome`; used by tests).

### Configuration Files
- Global `~/.codemie/codemie-cli.config.json`; local `<cwd>/.codemie/codemie-cli.config.json` (`ConfigLoader.LOCAL_CONFIG`). A project file holding only `analytics` is not a profile store (`hasLocalProfileStore`, config.ts:839).

### Feature Flags and Deployment Concerns
- None found for this path. Local files are often committed (setup.ts:702 comment), so unintended local writes reach teammates.

---

## 6. Risk Indicators

- Existing mechanism kept in place: `updateStorageLocation` decides by "any local profile", independent of the selected name (Existing Implementations, Purpose A); `setup-update-location.test.ts:53-78` encodes it.
- `initProjectConfig` always sets `activeProfile` and replaces a same-named profile; any local update through it also moves the local active profile (pre-existing, also for legitimate local updates).
- Same-name profile in both scopes: `listProfiles` shows one entry (`source: 'local'`), the picker shows the name only; a global profile shadowed by a local one cannot be chosen in the update flow. This is the existing local-wins convention.
- `runAnalyticsReductionStep` is a second, user-driven writer to the local file after every save, including updates of a global profile; "local config untouched" is not true when the user selects a project option there.
- `saveUserEmail` always writes global config regardless of storage choice.
- Update flow re-prompts for provider (setup.ts:230) and does not check that it matches the selected profile's provider; not verified whether the save path guards this.
- Speculative: a scope check must keep the EPMCDME-17748 rule (analytics-only / assistants-only local files never receive a global profile).
- Speculative: regression tests would need to drive the scope decision with the selected name; today no function exposes decision plus save outside the module-private wizard and the large `handlePluginSetup` (many prompts/spinners).
- Unverified: reporter's local file shape; behavior of a legacy (single-provider) local file with `listProfiles` (local file non-multi-provider contributes no profiles, config.ts:1259) — then `source === 'local'` never occurs and `updateStorageLocation` returns `'global'`.

---

## 7. Summary for Complexity Assessment

The defect sits in the CLI layer: `runSetupWizard` computes the save scope with `updateStorageLocation(cwd)`, which ignores the selected profile and returns `'local'` whenever the project config holds any profile. `handlePluginSetup` then calls `ConfigLoader.initProjectConfig`, which adds the profile to the local file, sets the local `activeProfile` to it, and replaces a same-named local profile. Production surface is `src/cli/commands/setup.ts` (one function and one call site) and possibly `ConfigLoader`; the information needed to pick the scope (`listProfiles().source`, `profileScope`) already exists. Callers outside setup (`connect-destination.ts`) use the global new-profile path and are not affected by the update-location decision.

No new patterns are involved. Test posture is good around the area: `setup-update-location.test.ts` uses real temp config files and is the natural place for regression cases, but one existing test (:53-78) asserts the current behavior and contradicts the expected result. No test covers the bug scenario, a name present in both scopes, or `handlePluginSetup`/wizard-level update flow.

Key risks: the contradicted existing test, the EPMCDME-17748 rule, same-name profiles in both scopes, the analytics reduction step as a separate local writer, and `activeProfile` side effect of `initProjectConfig`.

---

## 8. External References

None named by the task.
