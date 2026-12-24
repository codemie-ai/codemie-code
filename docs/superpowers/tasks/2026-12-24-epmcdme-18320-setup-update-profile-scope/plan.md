# EPMCDME-18320 Update save scope follows selected profile - Plan

**Goal:** `codemie setup` > "Update an existing profile" saves to the scope where the picked profile lives, not "local whenever any local profile exists".

**Architecture:** CLI layer only. `updateStorageLocation` in `src/cli/commands/setup.ts` takes the selected name and reads `ConfigLoader.listProfiles(workingDir)` `source` (local wins, same rule as `profileScope`). One scope lookup, no new wrapper, no production refactor for testability, no `ConfigLoader` change.

**Conventions:** Commit per task using the repository's existing convention. Vitest, real temp `CODEMIE_HOME` and project dirs (existing patterns in `setup-update-location.test.ts`), `.js` import extensions.

**Scope notes:**
- Tests cover the profile-save path only, not `runAnalyticsReductionStep` (NG1, D3). Its project writes and version stamping are out of scope.
- Wiring: tests call `updateStorageLocation(project, name)` and cannot prove `setup.ts:141` passes the selected name. Mitigation: the `profileName` parameter is required (no default), so `npm run typecheck` fails if any caller omits it, and the one call site is checked in code review. Residual risk: a call passing a wrong variable. Driving the interactive update branch is not planned (no existing pattern verified for it).
- NG2 / AR-2: a profile name present in both scopes is intentionally left with no picker cue (picker lists names only, local wins). No follow-up ticket id exists yet. Open item for the requester: show scope in the picker, or name the owning ticket.
- Out of scope, unverified: the provider re-prompt (`setup.ts` ~:230) is not checked against the selected profile's provider.
- Note: `saveUserEmail` always writes the global config, regardless of save scope. Not changed here.

## Task 1: Scope the update save by the selected profile

**Test-first:** yes - `updateStorageLocation(project, 'g')` returns `'global'` when the project holds only other local profiles `p`,`q` and `g` is global-only (old code returns `'local'`).

**Files:**
- Modify: `src/cli/commands/setup.ts:141`
- Modify: `src/cli/commands/setup.ts:518-527`
- Test: `src/cli/commands/__tests__/setup-update-location.test.ts`

- [ ] **Step 1: Tests.** In `setup-update-location.test.ts`:
  - Pass the profile name as second arg to the existing calls at :42, :50, :84 (`'g'`); expectations stay `'global'`.
  - EPMCDME-17748, explicit: analytics-only local file (:38) and assistants-only local file (:80, `profiles: {}`) each give `'global'`, the project file is byte-identical after `saveProfile`, and global `g.model` is `m2`. Neither file ever receives a global profile.
  - Replace the test at :53-78 with: project holds `p`,`q` (+ assistants, skills, workspace, analytics keys), global holds `g`. `updateStorageLocation(project, 'g')` is `'global'`; run `ConfigLoader.saveProfile('g', ...m2)`; project file byte-identical to before; global `g.model` is `m2` (AC1, AC2).
  - Add: same project, `updateStorageLocation(project, 'p')` is `'local'`; run `initProjectConfig` for `p`; `q`, `codemieAssistants`, `codemieSkills`, `analytics` kept; global file byte-identical (AC3, AC4).
  - Add (NG3): after that local update of `p`, local `activeProfile` is `'p'`, pinning current `initProjectConfig` behaviour.
  - Add (AC5): local file `version: 2`, `activeProfile`, `profiles: {}`, no other keys: `'global'`, file unchanged after a global save.
  - Add (legacy single-provider local file, e.g. `{ provider: 'openai', model: 'x' }`, no `version`/`profiles`): `listProfiles` yields no local entry (`isMultiProviderConfig` false), expect `'global'`; file unchanged after save.
  - Add (partial local files; `listProfiles` at `config.ts:1259` needs `version === 2`, truthy `profiles` and `activeProfile`): `version: 2` + `profiles: { p }` without `activeProfile` yields no local entries, expect `'global'`; `version: 2` + `activeProfile` without `profiles` (loaded as `profiles: {}`, `config.ts:825`) expect `'global'`. Assert what `listProfiles` actually returns; adjust the expectation if the observed value differs.
  - Add: name `g` in both scopes -> `'local'` (documents existing local-wins, NG2).
  - Run: `npx vitest run src/cli/commands/__tests__/setup-update-location.test.ts`. Expect the new global-with-local-profiles case to fail before Step 2.

- [ ] **Step 2: Fix.** Change `updateStorageLocation(workingDir, profileName)` at `setup.ts:523-527` (name required): keep the `hasLocalProfileStore` guard returning `'global'`; then return `'local'` only when `listProfiles(workingDir)` has an entry with `name === profileName` and `source === 'local'`, else `'global'`. Update the doc comment: scope follows the selected profile; keep the EPMCDME-17748 sentence. At `setup.ts:141` pass `profileName` (`updateStorageLocation(process.cwd(), profileName)`).

- [ ] **Step 3: Verify.** Re-run the test file from Step 1; all pass. Run `npm run typecheck`.

## Negative-constraint pass

- EPMCDME-17748 (analytics-only / assistants-only local file never gets a global profile): Task 1 keeps the `hasLocalProfileStore` guard; explicit tests for both file shapes.
- NG1 (analytics reduction step): untouched, no task edits `runAnalyticsReductionStep`; tests do not cover it (stated above).
- NG2 (same name in both scopes, picker scope display): picker unchanged; local-wins kept; both-scopes test only documents it; no follow-up ticket id yet (open item for requester).
- NG3 (active-profile behaviour of a local update): `initProjectConfig` untouched; pinned by a test.
- NG4 (new-profile flow, proxy connect): `handlePluginSetup` and `connect-destination.ts` untouched; only the update branch call changes.
- negative-constraints honored: no task violates any.
