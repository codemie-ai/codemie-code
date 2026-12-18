# Repeatable `--project` Implementation Plan

> **For agentic workers:** Use superpowers:subagent-driven-development or superpowers:executing-plans. Steps use `- [ ]`.

**Goal:** `codemie analytics --project /a --project /b` selects sessions matching ANY pattern.

**Architecture:** A commander collect function builds a `string[]` (empties dropped, `undefined` when none). The loader loops the existing `matchesProjectPattern` per pattern. One label helper feeds `meta.projectFilter`. `analytics view --project` is unchanged (spec non-goal).

**Tech Stack:** TypeScript, commander, vitest.

Commit per task using the repository's existing convention. All paths are under `src/cli/commands/analytics/`. Tests use fixtures and temp dirs only, never the real `~/.codemie` or `~/.claude`. Keep files under 500 lines, functions under 50, JSDoc on new exports. Run only `npx vitest run --project unit src/cli/commands/analytics`, plus lint, typecheck and build at the end.

---

### Task 1: Project-filter helpers and types

Test-first: yes — `collectProject` called as `(v2, collectProject(v1))` returns `['v1','v2']`; `''` is dropped; no non-empty value returns `undefined`, never `[]`; `projectFilterLabel(undefined | [])` returns `'all'`, `['/a']` returns `'/a'`, `['/a','/b']` returns `'/a, /b'`.

**Files:**
- Create: `project-filter.ts`
- Modify: `types.ts:224`, `types.ts:236`
- Test: `__tests__/project-filter.test.ts`

- [ ] Write the failing test (`it.each` tables for both helpers, as described above).
- [ ] Run `npx vitest run --project unit src/cli/commands/analytics/__tests__/project-filter.test.ts`. Expect FAIL (module missing).
- [ ] Create `project-filter.ts` with JSDoc on each export:

```ts
export function collectProject(value: string, previous?: string[]): string[] | undefined {
  const list = [...(previous ?? []), ...(value ? [value] : [])];
  return list.length > 0 ? list : undefined;
}
export function projectFilterLabel(patterns?: string[]): string {
  return patterns && patterns.length > 0 ? patterns.join(', ') : 'all';
}
```

- [ ] In `types.ts`, change `AnalyticsFilter.projectPattern` (224) and `AnalyticsOptions.project` (236) to `string[]`. Add a one-line JSDoc: any-of, empty or absent means no filter.
- [ ] Re-run the test. Expect PASS.

### Task 2: Loader any-of matching

Test-first: yes — with `new MetricsDataLoader('/nonexistent')` and `rawSession()`, two patterns select sessions from either folder, no match selects none, `['/a','/a/b']` selects a session under `/a/b` once, `[]` selects all, and the existing single-pattern cases pass with `['x']`.

**Files:**
- Modify: `data-loader.ts:354-358`
- Test: `__tests__/data-loader.test.ts:60-68` and the new tables below it

- [ ] Update the existing projectPattern table to pass arrays (one pattern per row, expectations unchanged). Add `it.each` rows for criteria 2, 3, 4 and `[]`.
- [ ] Run the data-loader test. Expect FAIL.
- [ ] In `sessionMatchesFilter`, guard with `filter.projectPattern?.length` and reject the session unless `filter.projectPattern.some(p => this.matchesProjectPattern(workingDir, p))`. Matching rules stay untouched.
- [ ] Re-run. Expect PASS.

### Task 3: OTEL source forwards the list

Test-first: yes — an OTEL source test with a two-pattern filter keeps sessions from either folder, and `projectPattern: []` keeps all. Follow the fixture style of `__tests__/otel-loader.test.ts`.

**Files:**
- Modify: `sources/otel-source.ts:35`
- Test: `__tests__/otel-source-project-filter.test.ts`

- [ ] Write the failing test, using the temp-dir or fixture setup of `otel-loader.test.ts` and no real home directories.
- [ ] Change line 35 to forward only when `opts.filter.projectPattern?.length` is truthy, so `[]` is no filter. Matching stays in `loader.sessionMatchesFilter`.
- [ ] Run the test. Expect PASS.

### Task 4: CLI option, parsing and report label

Test-first: yes — `buildCommand()` help contains `(repeatable)` on the `--project` line. Parsing `--project /a --project /b` through the real command and `parseFilterOptions` gives `filter.projectPattern` of `['/a','/b']` in order. `--project ""` gives `undefined` and label `'all'`. A multi-pattern report meta redacts to `<redacted>`.

**Files:**
- Modify: `index.ts:279`, `index.ts:404`, `index.ts:483-491`
- Test: `__tests__/analytics-project-option.test.ts`

- [ ] Write the failing test. Follow `analytics-sync-cli.test.ts:74,131` for `buildCommand()` and `helpInformation()`. Export `parseFilterOptions` from `index.ts` so the test can call it. For redaction, call the redact function on a payload meta with `projectFilter: '/a, /b'`, the same way `redact.ts:106-108` is used.
- [ ] Run the test. Expect FAIL.
- [ ] `index.ts:279`: use `.option('--project <pattern>', 'Filter by project path (basename, partial, or full path) (repeatable)', collectProject)`. Import from `./project-filter.js`. This test settles how the installed commander passes `previous`; keep it.
- [ ] `index.ts:404`: `projectFilter: projectFilterLabel(options.project)`.
- [ ] `index.ts:490-491`: `filter.projectPattern = options.project` is kept, now typed as `string[]`. Add `export` to `parseFilterOptions` with a JSDoc.
- [ ] Re-run the analytics suite. Expect PASS, including the existing view and redaction tests.

### Task 5: Docs

Test-first: no — docs only, checked by reading in review.

**Files:**
- Modify: `docs/COMMANDS.md:929`, `docs/COMMANDS.md:956`, `docs/COMMANDS.md:1044`
- Modify: `docs/ANALYTICS-REPORT.md:22`, `docs/ANALYTICS-REPORT.md:295`, `docs/ANALYTICS-REPORT.md:388`, `docs/ANALYTICS-REPORT.md:438`

- [ ] Show a repeated `--project /a --project /b` example in both files. Update their option listings to the new `(repeatable)` help text. Note that `meta.projectFilter` is the `", "`-joined list and that `analytics view --project` is single-valued.

---

## Verification (final step of the flow, not a task)

Run the analytics unit suite, then lint, typecheck and build, as given at the top.
