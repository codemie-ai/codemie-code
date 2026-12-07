# Statusline Shared-Pot Project Spend Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** On shared-pot budget rows, the statusline budget segment shows whole-project spend (`budget_limit * total / 100`) instead of the member's own `current_spending`.

**Architecture:** `formatBudgetSegment` in `statusline.ts` branches on `is_shared_limit === true`, derives the project spend through a new small exported pure helper, and otherwise keeps today's behavior. `CACHE_SCHEMA` is bumped because cached rendered text changes meaning.

**Tech Stack:** TypeScript (ES modules), npm build.

**Spec:** requirements inline (EPMCDME-18370); research in `technical-analysis.md` in this directory.

Commit per task using the repository's existing convention (only if the user asks for a commit; repo policy).

## Global Constraints

- Tests are written or run only on explicit user request; none was requested, so no test tasks.
- Do not print `budget_limit` in the segment text (existing test asserts this).
- Non-shared rows (`is_shared_limit` false or absent) keep current behavior.
- Keep the change minimal; follow the exported-pure-function pattern.

## Review Focus

- Shared row with `budget_limit` missing, non-finite, or <= 0: falls back to `current_spending`.
- Shared row with `total` null or non-finite: falls back to `current_spending`.
- Shared row where `current_spending` is null but `budget_limit` and `total` are valid: derived spend is shown (accepted; `spend_unavailable` and `spend_partial` are out of scope).
- Numeric strings for `budget_limit` and `total` (the formatter already tolerates strings via `parseFloat`).
- Override row (`is_shared_limit: false`) keeps the member's own spend.

---

### Task 1: Show whole-project spend on shared-pot rows

Test-first: no — tests not requested (repo policy)

**Files:**
- Modify: `src/agents/plugins/claude/plugin/statusline.ts:44` (`CACHE_SCHEMA`) and `:138-150` (`formatBudgetSegment`)

**Interfaces:**
- Produces: `export function sharedProjectSpend(row): number | null`. It returns `budget_limit * total / 100` when `row.is_shared_limit === true`, `parseFloat(row.budget_limit)` is finite and > 0, and `parseFloat(row.total)` is finite. Otherwise it returns `null`.

- [ ] **Step 1: Add `sharedProjectSpend`** directly above `formatBudgetSegment`, with the signature and rule above. Use the raw (unrounded) `total` in the derivation.

- [ ] **Step 2: Use it in `formatBudgetSegment`.** Compute `const spend = sharedProjectSpend(row) ?? parseFloat(row.current_spending);` in place of the current line 142. Keep the NaN check, `pct`, reset, and text format unchanged, so the 2-decimal rounding comes from the existing `toFixed(2)`. Update the comment to say that on shared rows `current_spending` is the member's own spend and the project spend is derived from `total` and `budget_limit`. Do not add `budget_limit` to the text.

- [ ] **Step 3: Bump `CACHE_SCHEMA` from 3 to 4** at `statusline.ts:44`, and keep the trailing comment, noting that the rendered text changed meaning for shared rows.

- [ ] **Step 4: Verify with typecheck, lint, and build (no tests).**
  Run: `npm run build && npm run lint`
  Expected: both exit 0 with no TypeScript errors and no lint warnings (zero-warning policy).

Expected behavior for the repro row `{current_spending:11.11, budget_limit:500, total:50, budget_reset_at:"2026-12-20T00:00:00Z", is_shared_limit:true}`: the text is `$250.00 (50%) resets 12/20/2026`.

---

## Self-Review

- Spec coverage: the shared derivation, the fallbacks, non-shared behavior, no printing of `budget_limit`, the `CACHE_SCHEMA` bump, and the no-tests policy are all covered by Task 1.
- negative-constraints: honored. Task 1 does not print `budget_limit`, writes no tests, and does not touch the `spend_partial` or `spend_unavailable` handling, which is out of scope.

## Reviewer note (plan.approved)

Displayed dollar amounts must show at most 2 decimals. The existing `toFixed(2)` in `formatBudgetSegment` covers it; the derived `budget_limit * total / 100` must go through it (no raw float, e.g. 11.11*... artifacts).
