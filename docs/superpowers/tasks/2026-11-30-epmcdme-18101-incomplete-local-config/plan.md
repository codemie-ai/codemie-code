# EPMCDME-18101 Tolerate an Incomplete Local Config — Implementation Plan

> **For agentic workers:** implement task by task; steps use `- [ ]` checkboxes.

**Goal:** A partial v2 local `.codemie/codemie-cli.config.json` (e.g. workspace-only) no longer throws; the global profile runs, the local `workspace` still applies, and saves never add `profiles`/`activeProfile` to it.

**Architecture:** One private classifier of the raw local file (`empty | complete | partial | unrecognised`) inside `ConfigLoader` (`src/utils/config.ts`), used by the loader, by one save helper that re-reads the file on disk, and by `updateProfile`. Migrations and all other writers stay untouched.

**Tech Stack:** TypeScript (ESM, `.js` imports), Vitest.

**Spec:** `docs/superpowers/tasks/2026-11-30-epmcdme-18101-incomplete-local-config/spec.md`

## Global Constraints

- Commit per task using the repository's existing convention (Conventional Commits, `EPMCDME-18101` reference). Stage explicit paths only; never stage `.codemie/codemie-cli.config.json` or `src/cli/first-time.ts`.
- Do not change `isMultiProviderConfig` (`src/env/types.ts:241`) or `src/env/__tests__/types.test.ts`.
- Do not edit migrations 004/005/007, `switchProfile`, `deleteProfile`, `initProjectConfig`, `loadMultiProviderConfig`, `saveGlobalConfig`, `listProfiles`, `getActiveProfileName`.
- Error message stays exactly `Unrecognized config format at ${localConfigPath}. Expected multi-provider (version 2) format.`
- Test fixtures: real temp dirs plus `vi.spyOn(paths, 'getCodemieHome' | 'getCodemiePath')`, as in `src/utils/__tests__/config-project-override.test.ts:18-54`; migrations read `process.cwd()`, so spy it to the project dir.

## Review Focus

- `{"version":2,"activeProfile":"","profiles":{},"workspace":{...}}` (what `codemie profile delete` writes): must load as partial, not throw. Task 1.
- A partial file whose `activeProfile` names another existing global profile: the global active profile still runs. Task 1.
- Migration 004/007 saving a spread copy of a partial file: no `profiles`/`activeProfile` key appears in the file. Task 2.
- Skills project-scope save into a missing file: still writes `activeProfile:'default', profiles:{}` (unchanged). Task 2.
- `updateProfile` beside `{"version":2,"profiles":{"x":{...}}}`: edits global `x`, local file byte-identical. Task 3.

---

### Task 1: Classify the local file and load a partial one

**Files:**
- Modify: `src/utils/config.ts:809-826` (`loadLocalMultiProviderConfig`), add private helpers beside it
- Test (create): `src/utils/__tests__/config-partial-local.test.ts`
- Test (create): `src/cli/commands/profile/__tests__/partial-local-config.test.ts`

**Interfaces — Produces:**
- `type LocalConfigKind = 'empty' | 'complete' | 'partial' | 'unrecognised'` (module-private)
- `private static classifyLocalConfig(raw: unknown): LocalConfigKind` — `empty`: plain object with zero keys (`loadJsonConfig` already maps missing file/bad JSON to `{}`); `complete`: `isMultiProviderConfig(raw)`; `partial`: non-empty object with `version === 2` that is not complete; else `unrecognised`.
- "Not set": `profiles` that is absent/null/non-object/zero keys; `activeProfile` that is absent or not a non-empty string.

Test-first: yes — loading each AC1 partial fixture through `load()`, `resolveWorkspace()` and `resolveProfileIdentity()` currently throws `ConfigurationError`.

- [ ] **Step 1: Write failing tests** in `config-partial-local.test.ts`. Global: `activeProfile:'work'`, profiles `work` and `other` with distinct `model`. `it.each` over the six AC1 fixtures (`{"version":2}`, `{"version":2,"workspace":{"codeMieProject":"team-proj"}}`, `{"version":2,"activeProfile":"other"}`, `{"version":2,"profiles":{}}`, `{"version":2,"activeProfile":"","profiles":{},"workspace":{...}}`, `{"version":2,"profiles":{"x":{"name":"x","provider":"litellm"}}}`): `load(projectDir)` resolves with `work`'s model; `resolveWorkspace` and `resolveProfileIdentity` resolve. Workspace-only fixture: `resolveWorkspace(projectDir)` equals the local `workspace` object; `resolveProfileIdentity(projectDir)` has `isLocalProfile: false`, `profileName: 'work'`. `loadLocalMultiProviderConfig` on `{"version":2}` returns `activeProfile: ''`, `profiles: {}`. Unchanged cases: missing file and `{}` return `activeProfile:'default'`; `{"workspace":{...}}` and `{"provider":"x","baseUrl":"y"}` reject with the exact message above.
- [ ] **Step 2: Write failing command tests** in `partial-local-config.test.ts` (same fixture, workspace-only and version-only local files): `loadStatusConfig(projectDir)` resolves; `listProfiles(configDir)` contains the name returned by `getActiveProfileName(configDir)`, which is `'work'` (status must not hit "No active profile found", `profile/index.ts:144-147`). With `process.cwd` spied to the project dir, `new AIConfigCheck().run()` resolves and its `details` contain `{ status: 'info', message: 'Active Profile: work' }`.
- [ ] **Step 3: Run** `npx vitest run src/utils/__tests__/config-partial-local.test.ts src/cli/commands/profile/__tests__/partial-local-config.test.ts` — expect FAIL with `Unrecognized config format`.
- [ ] **Step 4: Implement.** Loader switches on `classifyLocalConfig`: `complete` returns raw; `empty` returns today's `{version:2, activeProfile:'default', profiles:{}}`; `partial` returns `{ ...raw, version: 2, profiles: <raw or {}>, activeProfile: <raw or ''> }` (never `'default'`); `unrecognised` throws unchanged.
- [ ] **Step 5: Run** both files plus `src/utils/__tests__/config-project-override.test.ts` and `src/telemetry/runtime/cowork/__tests__/CoworkEventProducer.test.ts` — expect PASS.

### Task 2: Save without adding placeholder keys to a partial file

**Files:**
- Modify: `src/utils/config.ts:832-837` (`saveLocalMultiProviderConfig`)
- Test: `src/utils/__tests__/config-partial-local.test.ts`

**Interfaces — Consumes:** `classifyLocalConfig`, "not set" rule (Task 1). **Produces:** `private static omitPlaceholderKeys(onDisk: unknown, config: MultiProviderConfig): Record<string, unknown>` — pure; when `classifyLocalConfig(onDisk) !== 'partial'` returns `config` as is; otherwise, for each of `profiles`/`activeProfile` whose in-memory value is still "not set", writes the on-disk value, or drops the key if absent on disk. Written so `saveGlobalConfig` can reuse it in the Non-goal 1 follow-up.

Test-first: yes — saving a loaded workspace-only file currently writes `activeProfile`/`profiles` into it (and migration `up()` throws today).

- [ ] **Step 1: Write failing tests** (raw file read back with `JSON.parse`): load+save round-trip of `{"version":2,"workspace":{...},"extra":1}` leaves exactly those keys; `{"version":2,"profiles":{}}` keeps `profiles:{}` and gains no `activeProfile`; a save that sets `profiles.p` on a loaded partial file writes `profiles` with `p`. With `process.cwd` spied: `new SkillsAssistantsTopLevelMigration().up()` and `new DecoupleProviderWorkspaceConfigMigration().up()` on a workspace-only and on a version-only file resolve, and the file has neither `profiles` nor `activeProfile` and keeps its other fields. `saveSkillsToProjectConfig(projectDir, StorageScope.LOCAL, [skill])` on a workspace-only file adds `codemieSkills` only. Unchanged: the same skills save into a missing file and into `{}` writes `activeProfile:'default', profiles:{}`; a complete file round-trips identically.
- [ ] **Step 2: Run** `npx vitest run src/utils/__tests__/config-partial-local.test.ts` — expect the new cases to FAIL.
- [ ] **Step 3: Implement.** `saveLocalMultiProviderConfig` re-reads the file via `loadJsonConfig`, passes it with `config` through `omitPlaceholderKeys`, then writes as today (`mkdir` + `fs.writeFile`, 2-space JSON).
- [ ] **Step 4: Run** the file plus `src/migrations/__tests__/` — expect PASS.

### Task 3: `updateProfile` edits local profiles only in a complete file

**Files:**
- Modify: `src/utils/config.ts:1212-1220`
- Test: `src/utils/__tests__/config-update-profile.test.ts`

**Interfaces — Consumes:** `classifyLocalConfig` (Task 1).

Test-first: yes — `updateProfile('x', {model:'m2'}, projectDir)` beside `{"version":2,"profiles":{"x":{...}}}` writes into the local file and leaves global `x` unchanged.

- [ ] **Step 1: Write the failing test** next to `:63`: global profile `x`; local partial file with `profiles.x`; after `updateProfile('x', { model: 'm2' }, projectDir)`, global `x.model === 'm2'` and the local file content equals what was written before.
- [ ] **Step 2: Run** `npx vitest run src/utils/__tests__/config-update-profile.test.ts` — expect FAIL.
- [ ] **Step 3: Implement.** Take the local branch only when `classifyLocalConfig(<raw local file via loadJsonConfig>) === 'complete'` and the profile exists; otherwise fall through to the global branch.
- [ ] **Step 4: Run** the file — expect PASS, including the existing local-profile case at `:63`.
