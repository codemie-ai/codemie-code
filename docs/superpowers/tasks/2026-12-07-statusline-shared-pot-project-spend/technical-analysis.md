# Technical Research

**Task**: statusline budget shared-pot
**Generated**: 2026-12-07
**Research path**: filesystem

---

## 1. Original Context

Issue (EPMCDME-18370): CLI statusline shows member's own spend with the whole-project percentage for shared-pot projects (AC5).
For a project with one shared pot, the statusline budget segment prints the member's own CLI spend next to the whole-project percentage. AC5/D2 require the whole project's CLI spend against the shared pot. D4: server does not send the whole-project dollar figure; developers derive it.
Repro: shared pot limit 500, project spend 250.00, user U1's own spend 11.11, reset 2026-12-20. Expected `[qa-work] | $250.00 (50%) resets 12/20/2026 | [Sonnet]`; Actual `$11.11 (50%) ...`.
Row from GET /v1/analytics/budget_usage: {"project_name":"qa-p2-pot (cli)","current_spending":11.11,"budget_limit":500.0,"total":50.0,"budget_reset_at":"...","time_until_reset":"...","spend_unavailable":false,"spend_partial":false,"spend_missing_amount":null,"is_default":false,"is_shared_limit":true}. `total` is the percentage (shared percentage); `current_spending` is the member's spending only for shared-pot rows, so whole-project spend must be derived (budget_limit * total / 100).
Source file: src/agents/plugins/claude/plugin/statusline.ts (bundle: statusline.bundle.mjs). Investigate how the budget row is parsed/rendered, where is_shared_limit, spend_unavailable/spend_partial are handled, existing tests for the statusline budget segment, and any other consumers of current_spending.

---

## 2. Codebase Findings

### Existing Implementations

Purpose A: show the budget CodeMie charges the session, as spend, percent, reset date.
- `src/agents/plugins/claude/plugin/statusline.ts:97-105` `interface BudgetRow`: declares `project_name, current_spending, total, budget_reset_at, budget_limit, is_default?, is_shared_limit?`. It does not declare `spend_unavailable`, `spend_partial`, `spend_missing_amount` or `time_until_reset`.
- `statusline.ts:107-135` `selectBudgetRow(rows, project, userEmail)`: picks `<project> (cli)` (case-insensitive, trimmed), else the `is_default` `(cli)` row, else `<email> (cli)`. It returns the row unchanged and never reads `is_shared_limit`. A comment at `:116` says a member's fixed override arrives on the same row with `is_shared_limit: false`.
- `statusline.ts:138-150` `formatBudgetSegment(row)`: `spend = parseFloat(row.current_spending)`; NaN gives `null` (no segment). `pct = Math.round(parseFloat(row.total)) || 0`. Reset is `new Date(budget_reset_at).toLocaleDateString()`, or `?`. Text is `$${spend.toFixed(2)} (${pct}%) resets ${reset}`. It returns `{text, pct}`. It never reads `is_shared_limit`, `budget_limit`, `spend_unavailable` or `spend_partial`. Spend unavailability is detected only indirectly, through `current_spending` being null/non-numeric (test at `statusline.test.ts:96`).
- `statusline.ts:763-913` `resolveBudget()`: fetches `${baseUrl}/v1/analytics/budget_usage`, runs `selectBudgetRow` at `:899`, then `remember(formatBudgetSegment(row), null)` at `:902`. The cache file `budget-cache.json` (`:39`) stores the formatted `{text, pct}`. TTL is 60 s (`:42`). `CACHE_SCHEMA = 3` (`:44`, "bump when the cache.value shape changes"). The cache stores rendered text, so the stale `$11.11` text remains readable until the TTL expires or the schema changes.
- `statusline.ts:687-694` `buildStatusLine` renders `budget.text`, coloured by `budgetColor(budget.pct)` (`:667`).
- Bundle: `scripts/bundle-statusline.mjs` (run by `npm run build` through `bundle-statusline`) bundles `statusline.ts`. `statusline-installer.ts` deploys it. No `statusline.bundle.mjs` is tracked in git and none sits in `src/`. It is a build artifact under `dist/`.

Other consumers of `current_spending` / budget_usage rows:
- `src/agents/plugins/claude/plugin/skills/codemie-analytics/scripts/analytics-cli.js:647` (`cmdSpending`) passes the raw `/budget_usage` response through to output. It does not parse fields.
- `skills/codemie-analytics/SKILL.md:450` documents `/budget_usage` as "Per-key budget rows with % used".
- `statusline-installer.ts:28` mentions the endpoint in a comment only.
- No other TS source reads `current_spending`, `is_shared_limit`, `spend_unavailable` or `spend_partial`. The remaining hits are docs under `docs/superpowers/tasks/` and a codex fixture jsonl.

### Decisions Already in the Code
- Shared-pot rows get no special handling at display time. `selectBudgetRow` and `formatBudgetSegment` treat every row alike (`statusline.ts:107-150`). The earlier task spec (`docs/superpowers/tasks/2026-11-23-cli-statusline-shows-personal-cli-budget-instead-o/spec.md`, "API Contract") recorded: "`is_shared_limit: true` rows already contain the whole team's spend and the shared pot as their `current_spending`/`budget_limit` — shared-pot display requires no special casing". That is the reason on record for the current behaviour.
- A member's fixed override is `is_shared_limit: false` on the same `<project> (cli)` row, with the member's own limit (`statusline.ts:116-118`, test `statusline.test.ts:70-73`). The row's `is_shared_limit` flag therefore separates the shared-pot case from the override case.
- Data direction: the server sends a percentage (`total`) and a limit (`budget_limit`). For shared rows `current_spending` is the member's own spend. The whole-project dollar figure is stored nowhere in the row, and the task states it can only be derived as `budget_limit * total / 100`.
- Spend unavailability is conveyed by a null `current_spending`, which the formatter turns into "no segment". `spend_unavailable` and `spend_partial` are not consulted.
- Convention: pure exported functions (`selectBudgetRow`, `formatBudgetSegment`) are unit-tested directly. The cache holds the formatted value and is versioned by `CACHE_SCHEMA`.

### Task Statements Checked Against the Code
- "statusline budget segment prints the member's own CLI spend next to the whole-project percentage": holds. `formatBudgetSegment` prints `current_spending` and `total` unconditionally (`statusline.ts:142-148`).
- "`total` is the percentage": holds. It is used via `Math.round(parseFloat(row.total))` (`:144`).
- "`current_spending` is the member's spending only for shared-pot rows": unverified in this repository. No backend code or recorded sample is in reach beyond the issue's row. The 2026-11-23 spec says the opposite (shared rows hold team spend), and its test fixture (`statusline.test.ts:32`) uses `current_spending: 13, total: 11, budget_limit: 200`, which is not consistent with either reading (13 is 6.5%, not 11%).
- "Actual `$11.11 (50%)`": holds by reading the code. `current_spending` of 11.11 is printed with 50%.
- "D4: server does not send the whole-project dollar figure": holds for the declared `BudgetRow` shape and for the example row, which has no such field.
- "Source file ... bundle: statusline.bundle.mjs": the bundle is a build output from `scripts/bundle-statusline.mjs`, not a tracked source file.
- Existing mechanism the task keeps in place: the earlier AC5 test `statusline.test.ts:66-67` and fixture `sharedRow` at `:32` cover shared-row selection only, not formatting. The cached `{text, pct}` (schema 3) is kept in place as the consumer-facing shape.

### Consumers of Changed Contracts
- `formatBudgetSegment` is called from `resolveBudget` (`statusline.ts:902`) and from `statusline.test.ts`. The `{text, pct}` return shape is consumed by `buildStatusLine` (`:693`) and by the `budget-cache.json` cache (`:872`).
- `BudgetRow` and `selectBudgetRow` are used by `resolveBudget` and by tests.
- The budget_usage response is also consumed by `analytics-cli.js:647` (pass-through only).
- `resolveBudget` tests (`statusline.test.ts:414-773`) feed fetched rows through the whole path. They were not read in detail, and some may use `is_shared_limit` rows.

### Architecture and Layers Affected
Claude plugin statusline script only (`src/agents/plugins/claude/plugin/`): pure formatting function, the cache layer in `resolveBudget`, and the bundling script. There is no CLI, registry or provider layer involvement.

### Integration Points
`GET {baseUrl}/v1/analytics/budget_usage` (CodeMie analytics backend). Auth uses SSO cookie or JWT headers (`statusline.ts:72-93`). The `budget-cache.json` file under `HOME` (`:39`).

### Patterns and Conventions
ES modules, exported pure functions with direct Vitest tests, untyped `row` param on `formatBudgetSegment`, and `parseFloat` tolerance for numeric strings (test `:105-110`). Cache schema constant bumped when the stored shape changes (`:44`).

---

## 3. Documentation Findings

### Guides and Architecture Docs
`.ai-run/guides/` exists. Per AGENTS.md the relevant P0 guide is architecture, and the P1 guide is external-integrations. They were not needed for this narrow lookup. `src/agents/plugins/claude/plugin/README.md` exists and was not read.

### Architectural Decisions
No ADR. Prior task folders record the shared-pot assumption (see Section 2): `docs/superpowers/tasks/2026-11-23-cli-statusline-shows-personal-cli-budget-instead-o/{spec,plan,technical-analysis}.md`, plus `2026-07-11-consolidate-statusline` and `2026-09-30-statusline-spend-long-branch`.

### Derived Conventions
See Section 2, Patterns and Conventions.

---

## 4. Testing Landscape

### Existing Coverage
`src/agents/plugins/claude/plugin/__tests__/statusline.test.ts`:
- `selectBudgetRow` (`:27-80`), including shared-row cases `:66-78`.
- `formatBudgetSegment` (`:82-115`): normal row, null row, null spend with `spend_unavailable: true`, junk spend, numeric strings, null `total`.
- `buildStatusLine` budget rendering (`:278+`).
- `resolveBudget` (`:414-773`).

`statusline-url-contract.test.ts` is in the same directory.

### Testing Framework and Patterns
Vitest. Pure functions are called directly with literal row objects. `resolveBudget` takes injectable dependencies (fetch, filesystem).

### Coverage Gaps
- No `formatBudgetSegment` test passes `is_shared_limit: true`.
- No test sets `spend_partial` or `spend_missing_amount`.
- No test checks that the budget segment output stays consistent between a shared row and a non-shared row with a `budget_limit`.
- The existing test `formats current spend ... never budget_limit` (`:83-90`) asserts that `budget_limit` (999) does not appear in the text. A shared-row derivation reads `budget_limit` but need not print it.

---

## 5. Configuration and Environment

### Environment Variables
Profile and project come from the CodeMie launch environment and config. `resolveBudget` reads them at `statusline.ts:763-860`. None are specific to this change.

### Configuration Files
`budget-cache.json` (60 s TTL, schema 3). Build: `scripts/bundle-statusline.mjs`, `package.json:scripts.build` and `bundle-statusline`.

### Feature Flags and Deployment Concerns
No flags. The statusline ships as a bundled single file that `statusline-installer.ts` deploys, so installed copies update only after reinstall or upgrade.

---

## 6. Risk Indicators

- The `current_spending` semantics for `is_shared_limit: true` rows conflict between the issue (member-only) and the 2026-11-23 spec (whole-team). The repo has no sample or backend code to settle it (see Section 2, Task Statements).
- The existing `sharedRow` fixture (`statusline.test.ts:32`, 13 / 11% / limit 200) does not match either semantics, so it is unreliable as a contract reference.
- `BudgetRow` does not declare `spend_unavailable`, `spend_partial` or `spend_missing_amount`. Today the formatter reacts only to a null/NaN `current_spending`. `spend_partial: true` has no current handling at all.
- Derived spend depends on `budget_limit` and `total` being numeric. `formatBudgetSegment` already tolerates numeric strings and null `total` (treated as 0%). `budget_limit` is currently read nowhere in `formatBudgetSegment`. Missing or non-numeric `budget_limit` on a shared row has no existing handling.
- `total` is rounded for display (`Math.round`), while the issue's derivation uses the raw value. The server's `total` precision is not shown by any sample in the repo.
- Speculative: the cache stores rendered text, so a changed text for the same row could stay stale for up to 60 s. A cached entry written by an older version has the same `CACHE_SCHEMA`, unless the shape changes.
- Speculative: the installed bundle is not refreshed by a source change alone. Users need the rebuilt artifact.
- The shared-pot semantics remain in place for the `is_shared_limit: false` override row (same row name, own limit), so the branching key matters (`statusline.ts:116-118`).

---

## 7. Summary for Complexity Assessment

The budget path is confined to one source file, `src/agents/plugins/claude/plugin/statusline.ts`. The pure function `formatBudgetSegment` (`:138-150`) renders `current_spending`, `total` and `budget_reset_at`, and ignores `is_shared_limit`, `budget_limit`, `spend_unavailable` and `spend_partial`. The rendered `{text, pct}` is cached in `budget-cache.json` (`CACHE_SCHEMA = 3`) and displayed by `buildStatusLine`. The only other consumer of the endpoint (`analytics-cli.js`) passes rows through untouched. The bundle is a build artifact generated from this file.

There is no technical novelty: this is an existing pure function with direct unit tests (`statusline.test.ts:82-115`) and a clear pattern. The testing posture is good for the function but has gaps for shared rows (no `is_shared_limit: true` formatting test, no `spend_partial` test). The existing shared fixture has numbers that match neither semantics.

The main risk is a semantic conflict about what `current_spending` means on shared rows. The issue says member-only. An earlier recorded spec said whole-team, and nothing in the repo confirms either. The partial/unavailable flags are largely unhandled today. The change surface is small (one source file and its test file), with the cache and bundle as secondary concerns.

---

## 8. External References

None named by the task.
