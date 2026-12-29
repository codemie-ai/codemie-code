# Spec: native Gemini sessions report real turns, models and title (EPMCDME-16619)

## Problem

`codemie analytics --include-external` loads native (not CodeMie-launched) Gemini CLI chats, but `synthesizeRawSession` (`src/cli/commands/analytics/native-loader.ts:700-727`) has no Gemini branch. Gemini falls into the Claude-shaped fallback, which counts only `type:'assistant'` messages and reads `message.model` and `message.content`. Gemini writes `type:'gemini'` with a top-level `model` and top-level `content`. The report shows `turns: 1`, `models: []` and `title ""` whatever the real session holds. Tokens and `perModelCost` are already correct, because `cost/usage-readers.ts:358-389` reads the same fields. The managed Gemini path already counts per response (`gemini.metrics-processor.ts:134`); native must match it.

## Behavior

Add `synthesizeGeminiRawSession(agentName, descriptor, parsed): RawSessionData`, exported like `synthesizeAgyRawSession` (`native-loader.ts:671`). `synthesizeRawSession` dispatches to it when `agentName === 'gemini'`, before the Claude fallback. It builds its result through the shared `buildNativeRawSession`, which stays unchanged.

- **Turns**: number of messages with `type` `gemini` or `assistant`, with a floor of 1 (same floor as Codex, Pi, Agy and the fallback).
- **Models**: one entry per such message that has a top-level `model`, in message order, duplicates kept. A message without `model` adds no entry. The report's `models` name list is the distinct names.
- **Title**: the text of the first `user` message that yields non-empty text from `extractMessageText` (`agents/plugins/gemini/session/utils/message-text.ts:24`, the helper the managed path uses). Passed as `openingPrompt`. No such message gives an empty title.
- **Times**: start and end come from message `timestamp` values, with descriptor times as fallback. This gives the same `startTime` and `durationMs` as today.
- **cwd**: `descriptor.projectPath ?? 'Unknown'`. Do not use `parsed.metadata.projectPath`: for Gemini it is the session file path (`gemini.session-adapter.ts:359`). Project and branch stay `Unknown`.
- **Types**: export `GeminiMessage` from `gemini.session-adapter.ts:45` (type only) and use it to narrow `parsed.messages`. Do not add a new declaration.
- JSON and JSONL chats reach the loader as the same parsed shape, because the adapter rebuilds JSONL (`gemini.session-adapter.ts:252-345`). No adapter logic changes.

## Acceptance criteria

1. For the ticket fixture (2 user messages; `gemini-2.5-pro` then `gemini-2.5-flash` responses), the synthesized session has turns = 2 and models = [`gemini-2.5-pro`, `gemini-2.5-flash`], for both JSON and JSONL chat files.
2. The title of that session is `QA-BUG4 first prompt`.
3. A parsed session with 0 gemini messages (including `messages: []`) does not throw. It gives turns = 1 and models = []. With a user message present, the title is that prompt.
4. Several responses from one model give one models entry each, so the aggregator's per-model `calls` equal the response count.
5. Through `analytics --include-external always --agent gemini --export json` over the fixture: `sessions[0].turns` = 2, `models` has both models, `title` = `QA-BUG4 first prompt`, and `meta.totals.turns` = 2.
6. In the same run these stay as today: tokens 320 / 70 / 100 (total 495), both `perModelCost` entries, `costUSD` 0.0006175, `startTime` 1793268000000, `durationMs` 70000, project and branch `Unknown`, provider `native-external`.
7. Claude, Codex, Pi and Agy output is unchanged: their existing tests (`native-loader.test.ts`, `native-loader-pi.test.ts`, `native-family-bounds.test.ts`) pass without edits.

## Tests (in scope; user confirmed)

- **Unit**: new `src/cli/commands/analytics/__tests__/native-loader-gemini.test.ts`, structured like `native-loader-pi.test.ts`. It writes the fixture as a `.json` chat file and as an equivalent `.jsonl` chat file in a temp `GEMINI_HOME`, parses both with the real adapter `parseSessionFile`, then calls `synthesizeRawSession('gemini', …)`. It covers AC1-AC4. Each test carries `// @case <slug>_TC_001`. Tests name no ticket id (`.ai-run/guides/testing/strategy.md:49-50`).
- **Integration**: new `tests/integration/analytics-gemini-native.test.ts`. The name has no `agent-` prefix, so it runs in the `cli` project against the built `dist`. It seeds a temp HOME with the ticket fixture and runs `runIsolatedCli` (`tests/helpers/isolated-cli.ts`). It passes `GEMINI_HOME` explicitly inside the temp HOME, because the helper does not strip `GEMINI_*`. It parses the exported JSON and covers AC5-AC6.

## Non-goals

- No change to `buildNativeRawSession`, `aggregator.ts`, `report/payload-builder.ts` or `cost/usage-readers.ts`.
- No 0-turn reporting for empty sessions.
- No project path or branch for native Gemini (no hash-to-path source, `gemini.session-adapter.ts:241`).
- No `gemini-acp` support and no Gemini family helper. `NATIVE_AGENTS` and the cost readers only know `gemini`.
- No merging of the four separate Gemini message declarations (adapter, metrics processor, turn-detector, usage-readers).
- No change to Gemini deprecation handling or to the Gemini adapter's parsing.
- No fix to the `docs/superpowers/specs/2026-08-05-gemini-analytics-design.md:27` claim that the Claude path handles Gemini.

## Decisions

- A 0-response session reports turns 1 (existing floor, no shared-builder change) over turns 0 (`isTurn:false` on the metrics delta) — user
- Native Gemini title is filled from the first user prompt over leaving it empty — user
- Turns are counted per `gemini`/`assistant` response over per user prompt (the ticket and the managed path count responses; Pi, Agy and `turn-detector.ts` count prompts)
- Models are one entry per response over a distinct list (matches the managed path's per-model `calls`; the report name list is the same either way)
- A response without `model` adds no models entry over a placeholder name (the cost side labels it `gemini`, but the report should not show a made-up model)
- The adapter's `GeminiMessage` is exported and reused over a fifth local declaration
- Dispatch is on the exact name `gemini` over a family helper like `isAgyFamilyAgent` (only one name is native; the cost readers match the same exact name)
- Unit tests go in a new `native-loader-gemini.test.ts` over `native-loader.test.ts` (which the ticket names): the Pi precedent is a standalone file, and this one needs real temp-file parsing, which that file's top-level `paths` mock does not suit
- The integration test uses the explicit `--include-external always` over the bare flag (the bare form is deprecated and prints a notice before mapping to `always`)
- The 0-response test asserts no throw, turns 1 and models [] over asserting a title (the title comes from a prompt, not from a response)

## Risks left standing

- One prompt with tool calls can produce several `gemini` messages, so turns can exceed the prompt count. This is the same as the managed path.
- The upstream gemini-cli ConversationRecord schema is unverified; the adapter and `tests/integration/metrics/fixtures/gemini/*.json` agree with the ticket.
- The integration test needs a built `dist`; the `cli` project already assumes it.
- Native Gemini turns, models and titles change in every consumer of the payload (JSON/HTML export, `analytics sync` report and OTLP builders).
