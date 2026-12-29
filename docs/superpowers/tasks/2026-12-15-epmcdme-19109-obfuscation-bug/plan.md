# EPMCDME-19109: Versioned project file for prompt reduction — Implementation Plan

> **For agentic workers:** Use superpowers:subagent-driven-development or superpowers:executing-plans. Steps use `- [ ]` syntax.

**Goal:** The project file `codemie setup` tells the team to commit is readable by released CLI 0.17.6+.

**Architecture:** The project-file writer in `src/utils/analytics-reduction-setting.ts` adds `"version": 2` to analytics-only project files. The remover deletes the file when only `version` (or nothing) would remain. Setup and docs name 0.17.6 as the teammates' minimum version. The loader (`src/utils/config.ts`) is not changed: `isAnalyticsOnly` already accepts `version`.

**Tech Stack:** TypeScript (ESM), Vitest with real temp-dir fs.

**Spec:** inline requirements (no spec file). Research: `technical-analysis.md` in this folder.

Commit per task using the repository's existing convention.

## Acceptance criteria

- On a repo with no project file, "On for this project only" writes exactly `{"version":2,"analytics":{"promptReduction":true}}`.
- Turning it on for an existing analytics-only file that has no `version` adds `"version": 2`. A file that has profiles or any other key gets only the flag, byte-for-byte as before.
- Turning a project off never leaves `{"version":2}` or `{}` behind. The file is deleted when nothing but `version` would remain.
- `ConfigLoader.hasLocalProfileStore` returns false for `{"version":2,"analytics":{...}}`.
- The setup message after saving names 0.17.6 as the minimum CLI version for teammates.
- PROXY-AND-ANALYTICS.md, CONFIGURATION.md and ARCHITECTURE-CONFIGURATION.md (and COMMANDS.md where it shows the file) show the versioned shape and name 0.17.6.

## Assumptions (decided by the caller, not asked)

1. A new project file is created as `{"version":2,"analytics":{"promptReduction":true}}`.
2. Merge adds `version: 2` only when the existing file is analytics-only (keys ⊆ {`analytics`}). Every other file keeps its existing content.
3. The remover deletes the file when the remaining keys are a subset of {`version`}.
4. The minimum CLI version is 0.17.6 (git: aadb6452/#932 first in v0.17.6). ≤0.17.5 stays incompatible.
5. The global file (`writeGlobalReductionFlag`) is out of scope and keeps its current shape. Its test at `analytics-reduction-setting.test.ts:189` must stay green.

## Review Focus

- A file with `version: 2` + `profiles` + `analytics`: the remover must keep it (it is not leftover-only). The existing test at `:225-233` covers this.
- A file with `analytics.other` plus the flag: off keeps `{analytics:{other}}` and does not delete the file (existing test `:235-242`).
- A file with a non-2 `version` (e.g. `1`) and analytics only: the writer does not touch `version`. Add a test in Task 1.
- An unreadable file: both writer and remover still refuse (existing tests).

---

### Task 1: Writer adds `version: 2` to analytics-only project files

**Files:**
- Modify: `src/utils/analytics-reduction-setting.ts:97-114` (`writeFlag`, `writeProjectReductionFlag`)
- Test: `src/utils/__tests__/analytics-reduction-setting.test.ts:139-179`

Test-first: yes — "writes only the flag into an empty repo" expects `'{"version":2,"analytics":{"promptReduction":true}}'` and fails on today's unversioned output.

- [ ] Update tests. `:143` expects `{"version":2,"analytics":{"promptReduction":true}}`. `:170` ("keeps other analytics keys", input `{"analytics":{"other":1}}`) expects `{ version: 2, analytics: { other: 1, promptReduction: true } }`. Add these tests:
  - `{"analytics":{"promptReduction":false}}` → `{version:2, analytics:{promptReduction:true}}`, with `version` as the first key: assert the raw string starts with `{"version":2`.
  - `{"version":1,"analytics":{}}` → `version` stays `1`.
  - `{"workspace":"x","analytics":{}}` → no `version` added.
  - The existing profiles test (`:146-164`) stays unchanged.
- [ ] Run `npx vitest run src/utils/__tests__/analytics-reduction-setting.test.ts`. Expect the updated tests to FAIL.
- [ ] Give `writeFlag(file, value, options?: { versionAnalyticsOnly?: boolean })` an option. Only `writeProjectReductionFlag` passes `true`. When the option is set and the base (missing file → `{}`) has no `version` key and every key is `analytics`, build `next` as `{ version: 2, ...base, analytics: {...} }` so `version` comes first. Keep indent and trailing-newline handling as is. Update the JSDoc on `writeFlag` and `writeProjectReductionFlag` to say why: released 0.17.6–0.17.8 accept a profile-less file only with `version: 2`.
- [ ] Re-run the same command. Expect PASS, including `writeGlobalReductionFlag` (`:189`).

### Task 2: Remover leaves no version-only file; profile-store check

**Files:**
- Modify: `src/utils/analytics-reduction-setting.ts:116-136` (`removeProjectReductionFlag`)
- Test: `src/utils/__tests__/analytics-reduction-setting.test.ts:225-249`, `src/utils/__tests__/config-project-override.test.ts:138-160`

Test-first: yes — "deletes the project file when only version would remain" (input `{"version":2,"analytics":{"promptReduction":true}}`, expects the file to be gone) fails because today `{"version":2}` is left behind.

- [ ] Add tests in the remover `describe`:
  - Versioned writer output → after removal `fs.access(file)` rejects (file gone).
  - `{"analytics":{"promptReduction":true}}` → file gone.
  - `{"version":2,"workspace":"x","analytics":{"promptReduction":true}}` → `{version:2, workspace:'x'}` kept.
  - Round trip `writeProjectReductionFlag` then `removeProjectReductionFlag` on an empty project → no file.
- [ ] In `config-project-override.test.ts`, next to `:154`, add an assertion that `hasLocalProfileStore` is false for the exact writer output. Then call `removeProjectReductionFlag` and assert `hasLocalConfig(workingDir)` is false. If `:154` already uses the versioned shape, keep only the round-trip assertion.
- [ ] Run both test files. Expect the new remover tests to FAIL.
- [ ] Implement: after computing `next`, if every key of `next` is `version`, `await fs.unlink(file)` (the module already imports `promises as fs` from `fs`) instead of writing. Treat `ENOENT` as success. Update the JSDoc. Leave `isAnalyticsOnly`/`hasLocalProfileStore` in `config.ts` unchanged.
- [ ] Re-run both files. Expect PASS.

### Task 3: Setup message and docs name the 0.17.6 minimum

**Files:**
- Modify: `src/cli/commands/setup.ts:618`
- Modify: `docs/PROXY-AND-ANALYTICS.md:155-165`, `docs/CONFIGURATION.md:313-330`, `docs/ARCHITECTURE-CONFIGURATION.md:19-26`, `docs/COMMANDS.md:32` (only if it shows the file shape or the commit advice)
- Test: `src/cli/commands/__tests__/setup-reduction.test.ts`

Test-first: yes — a "project" choice test asserts the captured `out` (console spy at `:28`) contains `0.17.6`. It fails today.

- [ ] Add the assertion to an existing project-scope test in `setup-reduction.test.ts`. Run it and expect FAIL.
- [ ] Change `setup.ts:618` to: `'  Saved in .codemie/codemie-cli.config.json (commit it to apply for your team; teammates need CodeMie CLI 0.17.6 or later)'`. Run the test and expect PASS.
- [ ] Docs:
  - Change every example to `{"version": 2, "analytics": {"promptReduction": true}}`.
  - Rewrite `CONFIGURATION.md:328` and `ARCHITECTURE-CONFIGURATION.md:26` to say setup writes `version` + `analytics` only, removes the file when "Off" would leave nothing else, and that an analytics-only file without `version` (written by unreleased builds) is still read.
  - Add a prose note modelled on `docs/ANALYTICS-SYNC.md:347`: CLI 0.17.6–0.17.8 read the versioned file, and 0.17.5 or earlier reject any project file without profiles.

## Negative-constraint pass

- "Must not change an existing file that already has profiles/other content" → Task 1 (version added only when every key is `analytics`; profiles test `:146` unchanged; `workspace` test).
- "Must not leave a bare `{"version":2}`" → Task 2 (unlink when only `version` remains).
- "An analytics-only versioned file must NOT count as a local profile store" → Task 2 assertion. No task changes `isAnalyticsOnly`.
- "Does not break CLI versions already in use (0.17.6+)" → Tasks 1–3. No task adds a loader rule that older CLIs would need.
- Global file untouched (assumption 5) → Task 1 option scoped to the project writer.
