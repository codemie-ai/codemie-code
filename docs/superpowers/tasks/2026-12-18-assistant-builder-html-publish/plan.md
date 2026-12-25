# Assistant builder: on-brand final report and hosted-app publishing — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The builder's finish phase builds one results-only codemie-html-report page from a CLI-extracted data file and offers to publish or update it as a CodeMie hosted app with a workspace-stored app id.

**Architecture:** A pure projection (`report/page-data.ts`) turns `loadWorkspace()` output into `BuilderResultsPage`; `codemie sdk assistants report --page-data <dir>` writes it as `builder-results.json`. Skill text wires assistant-builder → codemie-html-report (data injection) → codemie-sdk `examples/hosted-apps.md`.

**Tech Stack:** TypeScript (ESM, `.js` imports), Commander, Vitest; Markdown skills under `src/agents/plugins/claude/plugin/skills/`.

**Spec:** `docs/superpowers/tasks/2026-12-18-assistant-builder-html-publish/spec.md` (shape of `BuilderResultsPage` is in Design 1; copy it verbatim).

Commit per task using the repository's existing convention.

## Global Constraints

- `report` without `--page-data` writes the same `report.html` and `--json` output as today (AC4). Do not normalise verdicts in `workspace.ts`: that would change `--json` `still_failing` for invalid verdicts.
- `builder-results.json` carries only `BuilderResultsPage` fields; no turns, reasons, observations, tool I/O, `## Recommendations` lines.
- Phase 4 (loop) is untouched: no design-system page per round, no question to the user.
- Nothing is published without an explicit yes; html-report asks no publish question when the builder calls it.
- `analytics.md` changes only on line 3; the codemie-analytics hand-off is untouched.

## Review Focus

- An iteration with no `scenarios.json` (test_failed): page has `scenarios: []` rather than crashing — Task 1 test 3.
- `change.md` with `## Expectation changes` or `## Recommendations (not applied)` after `## Changes`: only the Changes bullets are taken — Task 1 test 5.
- A check that passed but failed on the confirmation run shows `fail` — Task 1 test 6.
- `--page-data` dir that does not exist yet is created — Task 2 test.
- Renaming the improver heading silently empties `changes` — Task 3 test.

---

### Task 1: Pure page-data projection and shared verdict normaliser

**Files:**
- Create: `src/cli/commands/sdk/assistant-builder/report/page-data.ts`
- Modify: `src/cli/commands/sdk/assistant-builder/report/compare.ts` (add export)
- Modify: `src/cli/commands/sdk/assistant-builder/report/html.ts:29-34` (use the shared normaliser, same output)
- Test: `src/cli/commands/sdk/assistant-builder/__tests__/page-data.test.ts`

**Interfaces:**
- Produces (compare.ts): `export type PageVerdict = Verdict | "not_graded"; export function normalizeVerdict(v: string | null | undefined): PageVerdict` — anything outside pass/fail/error/blocked → `"not_graded"`. `html.ts` `statusCell` calls it in place of `VERDICT_CLASSES`.
- Produces (page-data.ts): `export interface BuilderResultsPage` (spec shape); `export const CHANGES_HEADING = "## Changes"`; `export function parseChangeLines(change: string | null): string[]` (bullet lines `- …` after `CHANGES_HEADING` up to the next line starting `##`); `export function buildPageData(assistantName: string, iterations: IterationData[]): BuilderResultsPage`.
- Rules: `rounds` = `scoreRounds()` mapped to `{version, passed, total, graded}`; `best_version` = `bestVersion(rounds)`; `scenarios_version` = `best_version ?? latest.version`; scenarios/titles/check text from that iteration's `scenarios`, verdict = `normalizeVerdict(iteration.verdicts?.get(checkKey(...))?.verdict)` (confirmation already applied at load); `changes` = versions ≤ `scenarios_version` with non-empty `parseChangeLines`. Build each object by explicit field copy, never spread.

- [ ] **Step 1: Write failing tests** (build `IterationData` fixtures like `it2()` in `__tests__/report.test.ts:7`):
  1. allowlist: `Object.keys(page)` equals the seven spec keys; each scenario has only `id,title,checks`, each check only `id,text,verdict`; `JSON.stringify(page)` does not contain the fixture's answer text, a grading reason, an observation, a tool-call input, or a Recommendations line (AC3).
  2. rollback: v1 2/2 pass, v2 1/2 with `change.md` "## Changes\n- narrowed scope — targets a/b" → `best_version 1`, `scenarios_version 1`, checks from v1 all `pass`, `changes` has no `version: 2` (AC13).
  3. test_failed: single v1 with `verdicts: null` → `best_version null`, `scenarios_version 1`, every check `not_graded`; with `scenarios: null` → `scenarios: []`.
  4. grader verdict `"maybe"` → `not_graded`; `normalizeVerdict("blocked") === "blocked"`.
  5. `parseChangeLines("## Changes\n- a\n## Recommendations (not applied)\n- r")` → `["- a"]`; `## Expectation changes` before/after does not leak.
  6. check `pass` in grading, `fail` in `confirm` → `fail`.
- [ ] **Step 2:** `npx vitest run src/cli/commands/sdk/assistant-builder/__tests__/page-data.test.ts` → FAIL (module not found).
- [ ] **Step 3:** Implement per Interfaces; refactor `html.ts` `statusCell`.
- [ ] **Step 4:** Run the new test and `__tests__/report.test.ts` → PASS (html output unchanged).

Test-first: yes — page-data.test.ts fails because `buildPageData`/`normalizeVerdict` do not exist; it pins the allowlist, rollback version, test_failed and unknown-verdict rules.

### Task 2: `--page-data <dir>` option on `assistants report`

**Files:**
- Modify: `src/cli/commands/sdk/assistant-builder/commands.ts:232-264`
- Test: `src/cli/commands/sdk/assistant-builder/__tests__/commands.test.ts`

**Interfaces:**
- Consumes: `buildPageData` (Task 1).
- Produces: `report <ws> --name <n> --page-data <dir>` → `mkdir(dir, {recursive:true})`, writes `<dir>/builder-results.json` (`JSON.stringify(page, null, 2)`). Everything else in the action runs exactly as today. Update the command description to mention the option.

- [ ] **Step 1: Failing test** (pattern of `commands.test.ts:5-22`, real action, temp workspace via `mkdtemp` with `iterations/v1/{scenarios.json,grading.json}`): run `report <ws> --name X` and record `report.html` bytes; run again with `--page-data <ws>/final-report/data` (dir absent) → `builder-results.json` exists and parses with `assistant_name === "X"`, `report.html` bytes identical; first run created no `final-report` dir (AC4).
- [ ] **Step 2:** Run → FAIL (unknown option).
- [ ] **Step 3:** Add the option and write.
- [ ] **Step 4:** Run → PASS.

Test-first: yes — commands.test.ts fails with "unknown option '--page-data'" and pins that report.html is unchanged with or without it.

### Task 3: Authoring rules for page text (improver and Phase 1)

**Files:**
- Modify: `src/agents/plugins/claude/plugin/skills/codemie-assistant-builder/agents/improver.md:25-40`
- Modify: `src/agents/plugins/claude/plugin/skills/codemie-assistant-builder/SKILL.md:73-86`
- Test: `src/agents/plugins/claude/__tests__/assistant-builder-skill.test.ts` (new)

- [ ] **Step 1: Failing test:** read improver.md; assert it has a line equal to `CHANGES_HEADING` (import from `@/cli/commands/sdk/assistant-builder/report/page-data.js`) and contains the phrase "read by the CLI" (ownership note).
- [ ] **Step 2:** Run → FAIL on the ownership phrase.
- [ ] **Step 3:** improver.md Output: state this block owns the `change.md` format and `## Changes` is read by the CLI for the published page; each Changes line describes the prompt edit in the improver's own words and names check ids, and never quotes assistant answers, tool input or output, past-chat text or fixture values (AC2a). SKILL.md Phase 1 step 6: titles and check `text` describe behaviour; fixture values and replayed messages go only in `turns`, because titles and checks appear on the shareable page (AC2b).
- [ ] **Step 4:** Run → PASS.

Test-first: yes — assistant-builder-skill.test.ts fails until improver.md names the `## Changes` heading as read by the CLI.

### Task 4: html-report builder reference and publish-skip

**Files:**
- Create: `src/agents/plugins/claude/plugin/skills/codemie-html-report/references/assistant-builder.md`
- Modify: `src/agents/plugins/claude/plugin/skills/codemie-html-report/references/analytics.md:3`
- Modify: `src/agents/plugins/claude/plugin/skills/codemie-html-report/SKILL.md:64` (table row), `:224-230` (Step 5)

- [ ] **Step 1:** New reference holds only: placeholder `/*__DATA:builder-results__*/`; data folder `<ws>/final-report/data` (field list = the file itself, named by the caller; the reference names no fields); the builder owns publishing, so skip Step 5; rendering rule (AC14): every string from `builder-results.json` is written with `textContent` or created text nodes, never `innerHTML`, `insertAdjacentHTML` or markup built from strings, and only numbers and the five verdict values may select classes; for placeholder rules and script order, see `analytics.md`. analytics.md line 3 → "Read this when a calling skill's reference sends you here, or when codemie-analytics invoked this one." Add the SKILL.md table row "codemie-assistant-builder invoked this one". Step 5 gets: "Skip the question when the calling skill says it owns publishing."

Test-first: no — markdown-only skill text with no executable behaviour.

### Task 5: Builder finish phase builds the page

**Files:**
- Modify: `src/agents/plugins/claude/plugin/skills/codemie-assistant-builder/SKILL.md:28-35` (workspace listing), `:143-154` (Phase 5)

- [ ] **Step 1:** Workspace listing adds `<ws>/final-report/` (`data/builder-results.json`, `assistant-report.src.html`, `assistant-report.html`) and `<ws>/hosted-app.json { app_id, link, name, project }`. Phase 5, after the rollback and final `report --json`: delete `final-report/assistant-report.src.html` and `assistant-report.html`; run `report <ws> --name "<name>" --page-data <ws>/final-report/data`; add a "Hand off to codemie-html-report" step in the style of `codemie-analytics/SKILL.md:319-333`: schema source = `builder-results.json`, read `references/assistant-builder.md`, write the source fresh to `final-report/assistant-report.src.html`, inject, build once with `--hosted` into `assistant-report.html`, builder owns publishing; exit 2 ("Not ready for hosting" or findings) is fixed in the source and rebuilt, only exit 1 is a failed build; never read results, grading or the built page. Chat report names both pages, labelling `report.html` "local diagnostic page with full transcripts, not for sharing". On build failure: say so, keep `report.html`, no publish offer (AC10).

Test-first: no — skill workflow text; behaviour is verified by later flow stages.

### Task 6: Publish question and app identity

**Files:**
- Modify: `src/agents/plugins/claude/plugin/skills/codemie-assistant-builder/SKILL.md:153-154` (Phase 5 step 3 and a new step 4), `:168-177` (Rules)

- [ ] **Step 1:** Next-step questions first; "give feedback" defers the offer to the end of the next run. Otherwise one publish question stating the page shows scenario titles, check text and change lines, with the local page path (AC2c): no stored app → "publish as a CodeMie hosted app?"; stored → `hosted-apps get <app_id>`; if found and `manage` → "Update the published report at <link>?", else report it and offer a new app (AC9). On yes follow codemie-sdk `examples/hosted-apps.md`: new app from step 2 with `list --scope mine --search "<name>"` before creating, then step 3; stored app with `--app <id>` from step 4; its confirmations follow. Write `hosted-app.json` from the deploy `--json` result (or its stderr `app_id` line if backgrounded) as soon as an app id exists, replacing the old file only once the new app exists; fill `link` once known (AC7). After the activation yes: report the link; a new app stays private until shared in CodeMie. Declines: first question → not published, page kept (AC11); later confirmation incl. activation → new results not live, name any app/version created (AC11a). Failure → state it and its reason, keep the page, claim no link (AC12). Rules: never publish without a yes; never share or delete hosted apps.

Test-first: no — skill workflow text with no executable behaviour.
