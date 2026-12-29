# Cowork Cost Fix (EPMCDME-19276) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `codemie analytics` counts and prices a Claude Desktop Cowork session the way CLI Analytics does.

**Architecture:** The fix stays inside the private `readClaudeSdkResult()`: it treats `modelUsage` as a running total, reads the 1-hour cache writes, and keys its map by backend model id. `cost-enricher.ts` already prices by raw key and displays the normalized name, so it does not change.

**Tech Stack:** TypeScript (ES modules, `.js` imports, no `any`), Vitest.

**Spec:** none; requirements are Jira EPMCDME-19276. Research: `technical-analysis.md` in this folder.

## Acceptance criteria

1. A Cowork session with several turns shows each turn's tokens once.
2. 1-hour and 5-minute cache writes are charged at their own prices.
3. A session served by `bedrock/eu.…` models is charged the regional price.
4. For the same Cowork session, the local report and CLI Analytics show the same cost (background requests excluded).
5. A unit test covers a file with two or more `result` lines and a 1-hour cache write.

## Global Constraints

- Do not replace `modelUsage` with a sum of the assistant lines; their output tokens can be too low. Assistant lines supply model names only.
- No change to pricing, `cost-enricher.ts` or the telemetry path. No unrelated refactoring.
- Commit per task using the repository's existing convention.

## Assumptions (chosen by the orchestrator, not confirmed by the user)

- **A. Resets.** The last `modelUsage` wins; empty or all-zero ones are skipped. A drop in any model's count, or a missing model, means the total was reset: bank the previous snapshot and start a new segment. Limits: a reset whose next total is already higher in every count is undetectable (undercount), and a resume from slightly older saved totals looks like a reset (overcount). No real sample shows either.
- **B. Names.** A key maps to the backend id of assistant lines with the same `message.model`; otherwise the plain name and price stay. The comparison ignores provider prefixes and a trailing `[1m]`, because Claude Code can put `[1m]` on the requested model but drops it from `message.model`. That `modelUsage` keys carry it is unverified.
- **C. Several backend ids for one model.** All its usage is priced under the id with the most distinct requests; the latest wins a tie.
- **D. Old files** without the ephemeral fields keep the 5-minute price.
- **E. Scope.** `claude` / `claude-acp` files with `result` lines change too, through `gatherUsageDeduped`. `readUsageByModel('claude', …)` never reads the rollup and does not change.
- **AC4** is proven by the ticket's figures only; no real `audit.jsonl` with `result` lines is available.

## Review Focus

- Last `result` is zeroed or empty after an error: earlier usage survives (Task 1).
- `/clear` mid-session: both segments are counted (Task 1).
- Only zeroed `result` lines: both gatherers fall back to assistant lines (Task 1).
- No backend header, or a `[1m]` key: plain price, or still regional (Task 2).
- Streaming repeats of one request must not outvote other requests (Task 2).

---

### Task 1: Count the running total once and keep 1-hour cache writes

**Test-first:** yes — two cumulative `result` lines return the last totals with `cacheCreation1h` 19,349, not the sum.

**Files:**
- Modify: `src/cli/commands/analytics/cost/usage-readers.ts:302-351`
- Modify: `src/cli/commands/analytics/cost/usage-readers.ts:985-988`
- Test: `src/cli/commands/analytics/cost/__tests__/usage-readers.test.ts`

**Interfaces:** Produces: `readClaudeSdkResult(parsed: ParsedSession): UsageMap | null`, signature unchanged; `null` when no `result` line has non-zero usage.

- [ ] **Step 1: Write the tests** beside the rollup tests (`:66-98`), through `readUsageByModel('claude-desktop', …)`:
  - Ticket session: lines 3,519 / 140 / 53,198 / 18,784 then 3,527 / 408 / 167,050 / 19,349, all writes in `cacheCreationEphemeral1hInputTokens` → exactly the second line, `cacheCreation1h` 19,349, `total` 190,334.
  - Mixed lifetimes: 100 writes, 60 of them 1-hour → `cacheCreation` 100, `cacheCreation1h` 60. No ephemeral fields → `cacheCreation1h` 0.
  - A trailing `modelUsage: {}` and a trailing all-zero entry → previous totals kept.
  - Resets: input 100 → 150 → 30 gives 180; model A alone, then model B alone, gives both.
  - Only an all-zero `result` plus an assistant line with usage → `gatherUsageDeduped` and `gatherDedupedUsageRecords` (fresh `seen` each) both return the assistant usage.
- [ ] **Step 2: Run** `npx vitest run --project unit src/cli/commands/analytics/cost/__tests__/usage-readers.test.ts`. Expected: the ticket session, mixed lifetimes, 100 → 150 → 30 and all-zero-only cases fail. The others already pass and guard the change.
- [ ] **Step 3: Implement.** Add optional `cacheCreationEphemeral1hInputTokens` and `cacheCreationEphemeral5mInputTokens` to `ClaudeSdkResult`. For each `result` line build a snapshot map without `<synthetic>` and all-zero entries, and skip it when empty. If any model in the previous snapshot is missing or has a lower input, output, cache-read or cache-write count, `accumulate` the previous snapshot into the output. `accumulate` the last snapshot at the end. Do not compare the 1-hour count: it can be an undercount.
- [ ] **Step 4: Correct the comments** at `:316-321`, `:343-344` and `:985-988`: the rollup is a running total, not a sum, and carries the 1-hour split in newer files.
- [ ] **Step 5: Run** the Step 2 command. Expected: all pass.

### Task 2: Price the rollup under the backend model id

**Test-first:** yes — the ticket session with `bedrock/eu.anthropic.claude-sonnet-5-5` on its assistant lines costs $0.1157585 in `enrichCosts`.

**Files:**
- Modify: `src/cli/commands/analytics/cost/usage-readers.ts:302-351`
- Modify: `docs/COMMANDS.md:1018-1019`
- Modify: `CHANGELOG.md:7-9`
- Test: `src/cli/commands/analytics/cost/__tests__/usage-readers.test.ts`
- Test: `src/cli/commands/analytics/cost/__tests__/cost-enricher.test.ts`

**Interfaces:** Consumes Task 1's reader. Produces: private `backendModelIds(parsed: ParsedSession): Map<string, string>`, comparable model name → backend id.

- [ ] **Step 1: Write failing tests.** The header `x-litellm-model-name` sits inside the line's `message`.
  - `cost-enricher.test.ts`, beside `:73`, agent `claude-desktop`: ticket session → `costUSD` close to 0.1157585 (7 digits), tokens 3,527 / 408 / 167,050 / 19,349, one `perModel` row named `claude-sonnet-5-5`, no `costSeries`.
  - `usage-readers.test.ts`: the map key is the `bedrock/eu.…` id, also for a `claude-sonnet-5-5[1m]` key; without a header or a matching model the original key stays.
  - Two requests on `eu` and one on `us`, the `us` one repeated on three lines with the same `message.id` and `requestId` → `eu`. One request each, `us` last → `us`.
- [ ] **Step 2: Run** `npx vitest run --project unit src/cli/commands/analytics/cost/__tests__`. Expected: the regional cases fail.
- [ ] **Step 3: Implement `backendModelIds`.** Walk `allMessageArrays(parsed)`; for lines with both `message.model` and `parseBackendModelName(message)`, collect distinct `id::requestId` keys per backend id (a line with neither counts as its own request) and choose per Assumption C. The comparable name is `normalizeModelName` (`@/utils/model-normalizer.js`) after removing a trailing `[1m]`, applied to both sides. Rename keys only when adding a finished segment to the output, so reset detection still compares original keys and two keys with one backend id add up.
- [ ] **Step 4: Check the three callers.** `readClaudeDesktop` and `gatherUsageDeduped` return the renamed map; `gatherDedupedUsageRecords` still returns `[]` for a rollup, so no per-turn output can show another name. No edits expected.
- [ ] **Step 5: Document.** `COMMANDS.md`: the rollup is a running total, read once and priced under the backend model that served the session. `CHANGELOG.md`, `[Unreleased]` / Fixed: one entry covering the repeated turns, the 1-hour price and the regional price.
- [ ] **Step 6: Run** the Step 2 command. Expected: all pass, including the shared-file CR-002 test.

## Negative constraints

- "Do not replace modelUsage with a sum of the assistant lines": honored by both tasks. Task 1 takes counts from `modelUsage`; Task 2 takes only names from assistant lines. The fallback for files with no usable rollup already exists.
- "No unrelated refactoring": both tasks stay in the reader, its tests and two documentation lines.
