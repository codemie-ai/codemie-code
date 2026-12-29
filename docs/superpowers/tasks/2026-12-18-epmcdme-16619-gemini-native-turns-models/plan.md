# Native Gemini turns, models and title Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Native Gemini chats loaded by `codemie analytics --include-external` report real turns, models and title.

**Architecture:** Add `synthesizeGeminiRawSession` beside `synthesizeAgyRawSession` in `native-loader.ts`, dispatched on the exact name `gemini` before the Claude fallback, built through the unchanged `buildNativeRawSession`. Reuses `turn-detector.ts`'s `GeminiMessage` and `isAssistantMessage` (arch-review plan note; replaces the spec's "export the adapter's `GeminiMessage`", so the adapter stays untouched), `claudeFamilyBounds` for times (min/max, not Agy's first/last) and `extractMessageText` for the title.

**Tech Stack:** TypeScript (ES modules), Vitest (`unit` and `cli` projects).

**Spec:** `docs/superpowers/tasks/2026-12-18-epmcdme-16619-gemini-native-turns-models/spec.md`

Commit per task using the repository's existing convention.

## Global Constraints

- `.js` import extensions, `@/` alias, no `any`, explicit return types on exports.
- Turns = `gemini`/`assistant` message count, floor 1. Models = one entry per such message with a top-level `model`, duplicates kept. Title = first `user` message with non-null `extractMessageText`. cwd = `descriptor.projectPath ?? 'Unknown'` (never `parsed.metadata.projectPath`, the chat file path); no branch.
- Unchanged: `buildNativeRawSession`, `aggregator.ts`, `report/payload-builder.ts`, `cost/usage-readers.ts`, the Gemini adapter, all existing tests. No `gemini-acp`, no family helper, no 0-turn reporting.
- Each new test carries `// @case gemini_native_<topic>_TC_00N` and names no ticket id.

## Review Focus

- Tool-using session, many responses per prompt: turns = response count (Task 1, recorded fixture: 3 prompts, 11 responses).
- Response without `model`: no models entry (Task 1).
- Unsorted JSON chat: start/end are min/max timestamp (Task 1).
- Prompt-only session: title is the prompt, turns 1 (Task 2).
- First user message with no extractable text: next user message is the title (Task 2).

negative-constraints: all spec Non-goals honored (no builder/aggregator/payload/cost/adapter edit; exact-name dispatch; floor 1; cwd rule pinned by a Task 1 test). The false design-doc claim is corrected in the dispatch doc comment, not in that doc.

---

### Task 1: Gemini branch: dispatch, turns, models, times

**Files:**
- Modify: `src/agents/plugins/gemini/session/utils/turn-detector.ts:61` (export `isAssistantMessage`)
- Modify: `src/cli/commands/analytics/native-loader.ts:47` (imports), `:689` (new function), `:691-713` (doc comment, dispatch)
- Create: `src/cli/commands/analytics/__tests__/native-loader-gemini.test.ts`

**Interfaces:**
- Produces: `export function synthesizeGeminiRawSession(agentName: string, descriptor: SessionDescriptor, parsed: ParsedSession): RawSessionData`; `export function isAssistantMessage(msg: GeminiMessage): boolean`.

- [ ] **Step 1: Write the failing tests.** Layout like `native-loader-pi.test.ts`: a `descriptor` const without `projectPath`; a temp dir per test holds chat files; `parseChat(file)` runs the real `new GeminiSessionAdapter(GeminiPluginMetadata).parseSessionFile`; each test then calls `synthesizeRawSession('gemini', descriptor, parsed)`. The ticket fixture (`ticket.local.md:51-58`) is built once and written as `.json` and as `.jsonl` (header line, then one line per message). Tests:
  - `it.each(['json','jsonl'])` ticket fixture: `deltas` length 2, `endEvent.data.totalTurns` 2, `deltas[0].models` `['gemini-2.5-pro','gemini-2.5-flash']`.
  - 1 user, two `gemini` of `gemini-2.5-pro`, one `assistant` without `model`: `totalTurns` 3, models `['gemini-2.5-pro','gemini-2.5-pro']`.
  - `tests/integration/metrics/fixtures/gemini/session-2025-12-01T21-45-5b959dae.json` (path via `new URL('../../../../../tests/...', import.meta.url)`): `totalTurns` 11, models length 11.
  - `messages: []` and user-only: no throw, `deltas` length 1, `totalTurns` 1, models `[]`.
  - JSON chat with first-listed message not earliest and last-listed not latest: `startEvent.data.startTime` = min, `endEvent.data.endTime` = max, `workingDirectory` `'Unknown'`.
- [ ] **Step 2: Run to verify failure.** `npx vitest run --project unit src/cli/commands/analytics/__tests__/native-loader-gemini.test.ts`. Expected: FAIL (turns 1, models `[]`).
- [ ] **Step 3: Implement.** Export the predicate; add the function below; dispatch `if (agentName === 'gemini')` after the Agy branch; rewrite the `synthesizeRawSession` doc comment (`:691-699`): an agent in `NATIVE_AGENTS` without its own branch gets the Claude shape, `copilot-cli` relies on that by contract (Claude-shaped records), Gemini did so by mistake. Import `isAssistantMessage`, `type GeminiMessage` from `@/agents/plugins/gemini/session/utils/turn-detector.js`. Pass `messages` to `claudeFamilyBounds`; cast `as RawMessage[]` only if the compiler rejects it.

```ts
export function synthesizeGeminiRawSession(agentName: string, descriptor: SessionDescriptor, parsed: ParsedSession): RawSessionData {
  const messages = (parsed.messages ?? []) as GeminiMessage[];
  const responses = messages.filter(isAssistantMessage);
  const bounds = claudeFamilyBounds(parsed, messages);
  return buildNativeRawSession(agentName, descriptor, parsed, {
    cwd: descriptor.projectPath ?? 'Unknown',
    startTime: bounds?.startTime ?? descriptor.createdAt,
    endTime: bounds?.endTime ?? descriptor.updatedAt ?? descriptor.createdAt,
    turns: Math.max(responses.length, 1),
    models: responses.flatMap((m) => (m.model ? [m.model] : [])),
  });
}
```

- [ ] **Step 4: Run to verify pass.** Same command, then `npx vitest run --project unit src/cli/commands/analytics/__tests__/native-loader.test.ts src/cli/commands/analytics/__tests__/native-loader-pi.test.ts src/cli/commands/analytics/__tests__/native-family-bounds.test.ts` (unedited). Expected: PASS.

**Test-first: yes — `synthesizeRawSession('gemini', …)` over the ticket fixture (JSON and JSONL) gives turns 1 and models `[]` today; expected turns 2 and both models.**

### Task 2: Title from the first user prompt

**Files:**
- Modify: `src/cli/commands/analytics/native-loader.ts` (`synthesizeGeminiRawSession` facts; new private `firstGeminiPrompt`; import `extractMessageText` from `@/agents/plugins/gemini/session/utils/message-text.js`)
- Test: `src/cli/commands/analytics/__tests__/native-loader-gemini.test.ts`

**Interfaces:**
- Consumes: Task 1's `synthesizeGeminiRawSession`, and the test file's `parseChat` and fixture helpers.
- Produces: `function firstGeminiPrompt(messages: GeminiMessage[]): string | undefined` (module-private).

- [ ] **Step 1: Write the failing tests** (assert `deltas[0].userPrompts`):
  - ticket fixture, `.json` and `.jsonl`: `[{ count: 1, text: 'QA-BUG4 first prompt' }]`.
  - one `user` message, no responses: `totalTurns` 1, models `[]`, `userPrompts` is that prompt.
  - user messages in order: empty content; only a `<session_context>` block; array content `[{ text: 'a' }, { text: 'b' }]`: text `'a\nb'`.
  - no `user` message: `userPrompts` `undefined`.
- [ ] **Step 2: Run to verify failure.** Same unit command. Expected: FAIL (`userPrompts` undefined).
- [ ] **Step 3: Implement `firstGeminiPrompt`:** first `user` message whose `extractMessageText(content)` is non-null, else `undefined`; pass it as `openingPrompt`.
- [ ] **Step 4: Run to verify pass.** Same command. Expected: PASS.

**Test-first: yes — a native Gemini session with a user prompt has `userPrompts` undefined today; expected the prompt text.**

### Task 3: Integration test over the ticket fixture

**Files:**
- Create: `tests/integration/analytics-gemini-native.test.ts`

**Interfaces:**
- Consumes: `runIsolatedCli`, `realDir`, `expectExit` (`tests/helpers/isolated-cli.ts`); `ReportPayload` (`src/cli/commands/analytics/report/types.ts`); Tasks 1-2 in the built `dist`.

- [ ] **Step 1: Write the test.** No `agent-` prefix, so it runs in the `cli` project. Follow `tests/integration/analytics-sync-local-folder.test.ts`: `beforeAll` throws when `dist/cli/index.js` is missing, `realDir` sandbox with `codemie-home`, `user-home`, `project`, removed in `afterAll`, 60 s timeout. Write the ticket fixture to `<user-home>/.gemini/tmp/qahash<...>/chats/session-2026-10-29T10-00-qa000001.json`. Run `runIsolatedCli({ codemieHome, userHome }, ['analytics','--include-external','always','--agent','gemini','--export','json','-o', outFile], { cwd: project, env: { GEMINI_HOME: <user-home>/.gemini }, timeoutMs: 45_000 })` (the helper does not strip `GEMINI_*`); `expectExit(result, 0)`; parse `outFile` as `ReportPayload`. Assert one session with: `turns` 2; `models` length 2 containing both models; `title` `'QA-BUG4 first prompt'`; `provider` `'native-external'`; `project` and `branch` `'Unknown'`; `startTime` 1793268000000; `durationMs` 70000; `tokens` input 320, output 70, cacheRead 100, total 495; per-model `perModelCost[].tokens` exact (pro 120/30/0/155, flash 200/40/100/340); `costUSD` above 0 and `toBeCloseTo` the sum of `perModelCost[].costUSD` (not the literal 0.0006175, which breaks at a price refresh). Also `meta.totals.turns` 2.
- [ ] **Step 2: Build and run.** `npm run build`, then `npx vitest run --project cli tests/integration/analytics-gemini-native.test.ts`. Expected: PASS.

**Test-first: no — test-only task guarding discovery-to-report wiring; passes on arrival because Tasks 1-2 land first (a pre-fix build reports turns 1, models `[]`, title `""`).**
