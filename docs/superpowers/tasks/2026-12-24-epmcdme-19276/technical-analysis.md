# Technical Research

**Task**: analytics cost cowork usage-readers
**Generated**: 2026-12-24T08:56:48Z
**Research path**: filesystem

---

## 1. Original Context

Jira EPMCDME-19276 (Bug): [CLI Analytics][Cowork][Cost] "codemie analytics" counts earlier turns again in Cowork sessions and shows the wrong cost

Description: For a Claude Desktop Cowork session with more than one turn, `codemie analytics` counts the tokens of earlier turns again. The error grows with each turn. Two smaller errors lower the cost and partly hide this one: the 1-hour cache write is charged at the 5-minute price, and the regional price (+10% for EU) is not applied. CLI Analytics on Preview shows the correct tokens and cost for the same session, so the local report and the tab disagree. Claude Desktop's Code tab is not affected.

Environment: CLI 0.17.9, macOS; function is the same on main at cc075715 (2026-12-18). Claude Desktop connected with `codemie proxy connect --claude-desktop`, Cowork, Sonnet 5.5.

Steps to reproduce: 1) Run `codemie proxy connect --claude-desktop`, restart Claude Desktop. 2) Start a Cowork session, send a prompt, wait; send a second prompt, wait. 3) Run `codemie analytics --last 1h --export json -o report.json` and find the session (agentName is claude-desktop, agentSessionFile ends with audit.jsonl). 4) Compare its tokens with the last `result` line of that audit.jsonl, and its cost with the same session in CLI Analytics.

Actual result (session with two turns, five requests), input/output/cache read/cache write/cost:
- Transcript (five requests): 3,527 / 408 / 167,050 / 19,349 / $0.1157585 by hand
- CLI Analytics on Preview: 3,527 / 408 / 167,050 / 19,349 / $0.1157585
- Local report: 7,046 / 548 / 220,248 / 38,133 / $0.1369293
- First turn alone: 3,519 / 140 / 53,198 / 18,784

The local report equals the transcript plus the first turn once more.
All Cowork sessions of the last 60 days vs list-price cost Claude writes in audit.jsonl: 10 with several turns (2 to 6): tokens 1.3 to 2.9 times real, cost 5% to 190% too high. 30 with one turn: tokens correct, cost 19% to 36% too low (5-minute price for 1-hour cache writes). Largest case: six turns, $2.26 in report, $0.78 according to Claude.

Expected result: Each turn is counted once (3,527 / 408 / 167,050 / 19,349 for the session above). 1-hour cache writes use the 1-hour price, and the regional price applies as it does for Claude Code sessions. The report shows $0.1157585, the same as CLI Analytics.

Cause: readClaudeSdkResult() in src/cli/commands/analytics/cost/usage-readers.ts:
1. Cowork writes one `result` line per turn, and its `modelUsage` is the running total of the session. The function adds all `result` lines together.
2. It sets cacheCreation1h: 0. The comment says modelUsage has no split by cache lifetime, but it now has cacheCreationEphemeral1hInputTokens and cacheCreationEphemeral5mInputTokens.
3. modelUsage has only the plain name `claude-sonnet-5-5`. The regional name (`bedrock/eu.anthropic.claude-sonnet-5-5`) is in `x-litellm-model-name` on the assistant lines of the same file, and is not used.

The existing unit tests have only one `result` line, so they do not catch the first error. Lines have been added together since June 2026 (9fe20cee), so not a regression from EPMCDME-17196.

Suggested fix: Take the last modelUsage instead of the sum, read both cache-write fields, and take the priced model name from the assistant lines. In 9 of the 10 multi-turn sessions the last total equals the transcript exactly. In the tenth the transcript has only the second turn, and the last total still includes both. Adding up the assistant lines of audit.jsonl is not a safe replacement: their output tokens can be too low (24 instead of 105 for the first request above).

Impact: wrong cost/token counts in `codemie analytics` for Cowork users, and report totals include them. AC3 of EPMCDME-17196 (tab shows same cost as local report) does not hold for Cowork. CLI Analytics data is not affected; nothing stored needs correcting.

Acceptance criteria:
1. A Cowork session with several turns shows each turn's tokens once.
2. 1-hour and 5-minute cache writes are charged at their own prices.
3. A session served by bedrock/eu.… models is charged the regional price.
4. For the same Cowork session, the local report and CLI Analytics show the same cost (background requests excluded).
5. A unit test covers a file with two or more `result` lines and a 1-hour cache write.

Related: EPMCDME-17196.

---

## 2. Codebase Findings

### Existing Implementations

**Purpose A: count a Cowork session's tokens once**
- `readClaudeSdkResult` (`src/cli/commands/analytics/cost/usage-readers.ts:322`): the local report's reader. Rules: takes lines with `type: 'result'` and a `modelUsage`; skips `<synthetic>`; sums every line per plain model key; returns `null` when no line yields a model. No unit is kept per line, so nothing marks a total as cumulative.
- `extractClaudeUsageRecords` (`usage-readers.ts:189`): per-response reader for Claude transcripts. Dedupes by `message.id::requestId`, keeps the most complete row, includes `parsed.subagents`. Cowork uses it only when no rollup exists or the rollup is not allowed.
- `CoworkEventProducer` + the transcript orchestrator (`src/telemetry/runtime/cowork/CoworkEventProducer.ts`): feeds the CLI Analytics tab. It reads the inner transcript `<session dir>/.claude/projects/session/<cliSessionId>.jsonl` and its subagent files, not `audit.jsonl` (only the file's name is checked, `:203`). Usage comes per request from `parseUsageLine` (`src/agents/plugins/claude-code-otlp/transcript/usage-request.ts`), keyed by request id. It never reads `modelUsage` and does not repeat the summing.
- `readCodex` (`usage-readers.ts:563`): sibling reader with a cumulative source; keeps only the last `total_token_usage`.

**Purpose B: charge cache writes by lifetime**
- `costBreakdown` (`src/utils/cost-calculator.ts:87`): bills `min(cacheCreation1h, cacheCreation)` at the 1-hour rate and the rest at the 5-minute rate.
- Claude Code reader (`usage-readers.ts:218`) fills `cacheCreation1h` from `usage.cache_creation.ephemeral_1h_input_tokens`, default 0. The rollup reader hardcodes 0 (`:345`).

**Purpose C: charge the regional price**
- `parseBackendModelName(message)` (`src/utils/bedrock-pricing.mjs`): returns `message['x-litellm-model-name']` or `null`. Used by `usage-readers.ts:210`, `usage-request.ts:105` and `src/agents/plugins/claude/plugin/statusline-cost.ts:345`.
- `resolvePrice(rawModel)` (`src/utils/pricing.ts:166`): takes the raw id. Checked against the current build: `bedrock/eu.anthropic.claude-sonnet-5-5` resolves to the EU row (input 2.2, 1-hour write 4.4 per 1M); `claude-sonnet-5-5` to the plain row (2 and 4).
- `price_meta` (`transcript/price-meta-attach.ts`) resolves by the same backend id for the tab. It is outbound only; the local report does not read it.

### Decisions Already in the Code
- **Rollup preferred over assistant lines** (`usage-readers.ts:316-321`). Alternative: sum assistant lines. Recorded reason: summing over-counts cache reads and some turns carry no usage.
- **Rollup refused for a shared file** (`cost-enricher.ts:653`, CR-002): when two sessions share one log, `allowRollup` is false and per-message records are used. Reason: the rollup is a whole-file aggregate.
- **A rollup session has no per-turn data**: `gatherDedupedUsageRecords` returns `[]` (`usage-readers.ts:1044`), so `costSeries`, `modelTimeline`, classifier cost and dispatch allocations stay absent (`claude-dispatch-allocation.ts:80`).
- **The usage map key is the price id**: `priceUsage` (`cost-enricher.ts:319-330`) prices with the raw key and displays `normalizeModelName(key)`. Convention: keep the region-qualified id as the key. Both sonnet ids above display as `claude-sonnet-5-5`.
- **Missing lifetime split falls to the 5-minute rate**: same rule in `costBreakdown`, `usage-request.ts:107-117` and the rollup comment.
- **Data stored in another form**: `modelUsage` is keyed by plain model with no region; the region is per assistant message. Two regions under one plain name are therefore not split by the rollup.
- **`modelUsage` semantics**, from the schema text inside the installed Claude Code 2.1.358 binary (not this repository): "Cumulative across turns ... read the latest result rather than summing across results". It also says crash and startup-error results "may carry zeroed usage", a resumed or forked session "continues from the totals its transcript saved, when it has them", and "a mid-session /clear resets the running total". Whether the version Cowork bundles behaves the same is unverified.

### Task Statements Checked Against the Code
- "The function adds all `result` lines together": **holds** (`usage-readers.ts:325-348`).
- "`modelUsage` is the running total": **holds** per the 2.1.358 schema text; no recorded sample is in the repository.
- "It sets `cacheCreation1h: 0`; the comment says there is no split": **holds** (`:343-345`). The two ephemeral fields exist in the 2.1.358 schema. It adds that they can sum to less than `cacheCreationInputTokens`, and are absent or an undercount for sessions run partly on older versions.
- "The regional name is on the assistant lines and is not used": the "not used" part **holds**; its presence in `audit.jsonl` is **unverified** (no fixture or local sample). The parser would keep it: `ClaudeSessionAdapter` only drops lines (non-message copies, repeated `uuid`s) and does not strip fields.
- "Take the last `modelUsage`": **holds** for a file with one continuous total. The schema text names two exceptions, `/clear` and zeroed error results. The ticket's tenth session shows a total surviving a transcript that lost its first turn.
- "Existing tests have only one `result` line": **contradicted in part**. The reader tests do; `cost-enricher.test.ts:600` (CR-002) has two, but in a shared file where the rollup is refused, so it does not exercise the sum.
- "Same since 9fe20cee (June 2026)": **holds** (2026-06-09, same loop). The file is unchanged since cc075715; that commit is dated 2026-12-17, not 12-18.
- "Local report $0.1369293, expected $0.1157585": **holds**. Recomputed from the bundled prices: the sum at plain 5-minute rates gives 0.1369293; the last total with every cache write at the EU 1-hour rate gives 0.1157585.
- "Code tab is not affected": **holds**. Those transcripts have no `result` line, so they take the per-message path.
- AC4 "same cost (background requests excluded)": **unverified**. The schema text says `modelUsage` includes internal calls such as compaction and, where billed, the permission classifier. The tab reads transcript requests.

### Consumers of Changed Contracts
`readClaudeSdkResult` is private to its file, with three callers:
- `readClaudeDesktop` (`:355`) via `readUsageByModel`: used by tests only; no production caller found.
- `gatherUsageDeduped` (`:989`): the production path, called at `cost-enricher.ts:674`. It covers `claude` and `claude-acp` as well as `claude-desktop`, and also uses the result for the shared-file warning.
- `gatherDedupedUsageRecords` (`:1044`): uses only whether a rollup exists. It must agree with `gatherUsageDeduped`, or a session is counted by neither or by the wrong path.

Downstream of the map: `priceUsage` builds `perModel`, session tokens and cost; `report/payload-builder.ts:168` exposes `perModelCost`; `view/summary.ts:218` and `view/view-command.ts:189` group by display name. They expect display names and get them from `priceUsage`, whichever raw key is used. Two raw keys with one display name give two `perModel` rows, as already happens for Claude Code sessions.

No other code reads `modelUsage` (searched `src`, `bin`, `scripts`, `tests`). `bin/claude-profile-stream.js:46` writes a `result` with `modelUsage: {}` to stdout.

### Architecture and Layers Affected
- CLI analytics layer: `src/cli/commands/analytics/cost/usage-readers.ts`.
- Utils (pricing, cost formula, header parsing): used as is by the paths above.

### Integration Points
- Cowork sessions reach the report through CodeMie session records written by `DesktopTelemetryRuntime`, not native discovery (`NATIVE_AGENTS` in `native-loader.ts:52` has no `claude-desktop`). A resumed session reopens its own record (`retrackSession`), so one `audit.jsonl` normally has one record and the rollup is allowed.
- `cost-enricher.ts` parses `audit.jsonl` with `ClaudeSessionAdapter` directly. The `_audit_timestamp` backfill in `claude-desktop.parser.ts` is not applied there.

### Patterns and Conventions
- Readers return `Map<rawModel, TokenUsage>`, use `accumulate`, tolerate missing fields with `?? 0`, and read messages through `messagesOf`.

---

## 3. Documentation Findings

### Guides and Architecture Docs
- `docs/ARCHITECTURE-PROXY.md` section 6.12: the two Cowork paths and the inner transcript.
- `docs/ANALYTICS-REPORT.md:186-213`: price resolution order and the cost formula.
- `docs/COMMANDS.md:1018`: says `audit.jsonl` "carries an authoritative per-model usage rollup"; it does not say how several lines combine.
- `.ai-run/guides/testing/testing-patterns.md`: Vitest conventions.

### Architectural Decisions
No ADR covers the rollup; the recorded reasons are the code comments cited in Section 2.

### Derived Conventions
- `CHANGELOG.md` has an `[Unreleased]` / `### Fixed` section where recent analytics fixes are listed.

---

## 4. Testing Landscape

### Existing Coverage
- `cost/__tests__/usage-readers.test.ts:66-97`: two rollup tests, one `result` line each, neither with ephemeral fields or a backend name. `:341` covers the 1-hour split for Claude Code only.
- `cost/__tests__/cost-enricher.test.ts:73` (one-line rollup is priced) and `:600` (shared-file refusal).
- `src/utils/__tests__/pricing.test.ts:300-321`: regional Bedrock ids. `cost-calculator.test.ts`: the formula.

### Testing Framework and Patterns
- Vitest; readers are tested with inline message objects cast `as never`, the enricher through injected `EnricherDeps`.
- The Cowork fixture `src/telemetry/runtime/cowork/__tests__/fixtures/cowork-session/audit.jsonl` holds one `system` line and no `result`.

### Coverage Gaps
- No test for several `result` lines in an unshared file, the two ephemeral fields, a backend name with a rollup, several models or regions, a falling total, or an empty or zeroed last `result`.

---

## 5. Configuration and Environment

### Environment Variables
None affect this reader.

### Configuration Files
- `src/utils/litellm/model_prices.json`: bundled prices; has plain, `eu.`, `us.`, `global.` and other rows for Sonnet 5.5, each with a 1-hour rate.

### Feature Flags and Deployment Concerns
None found.

---

## 6. Risk Indicators

- **Total can fall within one file.** Per the schema text, `/clear` resets it and an error result can be zeroed or empty. The last line alone would then lose earlier usage. No sample shows whether this happens in Cowork files.
- **Plain-to-regional name join.** `modelUsage` keys can be aliases or provider ids, per the schema text, so a key may not equal `message.model` on the assistant lines. An unmatched key keeps today's plain price.
- **One plain model, several regions.** The rollup cannot be split exactly; assistant-line output counts are known to be too low.
- **Old files.** Without the ephemeral fields, cache writes stay at the 5-minute price; without `x-litellm-model-name`, the plain price applies. Both match the Claude Code fallback.
- **AC4 may differ on internal calls** (compaction, classifier) that `modelUsage` counts and the transcript may not.
- **Shared reader.** The change also applies to `claude` and `claude-acp` files that contain `result` lines.
- **No real sample to test against.** The only `audit.jsonl` on this machine has a single `user` line.
- Speculative: a fixture built from the ticket's figures needs the first turn's line (3,519 / 140 / 53,198 / 18,784) and the cumulative line; the ticket gives both.

---

## 7. Summary for Complexity Assessment

The defect sits in one private function, `readClaudeSdkResult` in `src/cli/commands/analytics/cost/usage-readers.ts`, in the CLI analytics layer. Its three callers are in the same file and the only production consumer is `cost-enricher.ts`. The formula, price table and header parser already support 1-hour writes and regional ids, and Claude Code sessions use them today. The CLI Analytics path reads another file per request and does not share the defect.

The three causes in the ticket are confirmed in code, and both the wrong and the expected cost reproduce from the bundled prices. The schema text in the installed Claude Code says to read the latest `modelUsage` and not to sum. The open points are data shape: totals that reset or end in a zeroed result, model keys that do not match the assistant lines, and one model served from several regions.

Test coverage of this reader is thin: two single-line cases and one shared-file case. The harness is in place and needs no new setup. No migration, configuration or stored data is involved.

---

## 8. External References

None named by the task. The Claude Code schema text quoted in Section 2 was read from `/Users/alex95/.local/share/claude/versions/2.1.358`.
