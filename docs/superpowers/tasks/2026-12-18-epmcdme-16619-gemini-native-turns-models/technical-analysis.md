# Technical Research

**Task**: analytics native-loader gemini session
**Generated**: 2026-12-18
**Research path**: codegraph

---

## 1. Original Context

Read all the details and attachments from https://jiraeu.epam.com/browse/EPMCDME-16619 and implement the task.
The full verbatim ticket (description, acceptance criteria, regression-test table, fixture script mk-gemini-fixture.sh, observed JSON output) is saved at /home/taras_spashchenko/EPAM/codemie-ai/codemie-code/docs/superpowers/tasks/2026-12-18-epmcdme-16619-gemini-native-turns-models/ticket.local.md — read it first.
Short form: `codemie analytics --include-external --agent gemini` reports turns=1 and models=[] for native Gemini CLI sessions (~/.gemini/tmp/<hash>/chats/session-*.json, ConversationRecord format, messages of type 'user' / 'gemini' with top-level `model` and `tokens`) because src/cli/commands/analytics/native-loader.ts synthesizeRawSession has branches for Codex/Pi/Agy but Gemini falls through to the Claude-shaped path (isAssistant matches only type==='assistant' or message.role==='assistant'). Required fix: a Gemini branch counting type==='gemini' messages as assistant turns and reading models from the top-level `model`, reusing the Gemini session adapter schema; 0-response session handled (turns floor 1 vs 0 is an open decision); Claude/Codex/Pi unchanged; unit tests in native-loader tests for Gemini JSON and JSONL formats; integration test over the fixture expecting turns=2, both models, tokens 320/70/100 and unchanged perModelCost. Also check: JSONL chat format support in the Gemini adapter, whether title/other fields are wrongly empty, how Agy/Pi/Codex branches are structured (pattern to follow), existing tests in src/cli/commands/analytics/__tests__/ (native-loader.test.ts, native-loader-pi.test.ts) and any integration-test conventions/helpers for isolated HOME, and whether Gemini deprecation (gemini replaced by agy) affects this path.

---

## 2. Codebase Findings

### Existing Implementations

**Purpose A - report the number of responses (turns) of a native Gemini session**
- Claude-shaped fallback, the path Gemini takes today: `src/cli/commands/analytics/native-loader.ts:714-726`. `turns = Math.max(assistantMsgs.length, 1)` (:723); `isAssistant` = `m.type==='assistant' || m.message?.role==='assistant'` (:332-334). Gemini responses are `type:'gemini'`, so none match; the floor gives 1.
- Per-agent branches, dispatched at `native-loader.ts:705-713` by family helpers (`isCodexFamilyAgent` `cost/codex-agent.ts`, `isPiFamilyAgent` `cost/pi-agent.ts:12`, `isAgyFamilyAgent` `cost/agy-agent.ts:7`). No Gemini helper or branch exists.
  - Codex `:494-514`: turns = `task_complete` events (:369-372, floor 1); models = distinct `turn_context` models, else `metadata.model`.
  - Pi `:614-664`: turns = user prompts (:540-543, floor 1); models = one per assistant message, duplicates kept (`native-loader-pi.test.ts:84-87` asserts duplicates).
  - Agy `:671-689`: turns = `USER_INPUT` steps (floor 1); models = distinct `Set`; title from first prompt via `userPromptText`; cwd `descriptor.projectPath ?? 'Unknown'`.
  - Each branch builds a small `NativeSessionFacts` ({cwd, branch?, startTime, endTime, turns, models, openingPrompt?}, :384-392) and calls `buildNativeRawSession` (:421-488). All branches are exported functions.
- `buildNativeRawSession`: one metrics delta carries tools/models/userPrompts; `turns-1` empty placeholder deltas follow (:450-462); `endEvent.data.totalTurns = turns` (:483). `deltas` always holds at least the first delta, whatever `turns` is.
- Report `turns` = `countTurns(deltas)` = deltas with `isTurn !== false` (`aggregator.ts:25-27, 420`). A session with zero deltas is dropped from the report unless in `keepSessionIds` (`aggregator.ts:48-50`).
- Managed (CodeMie-launched) Gemini path, the stated consistency target: `gemini.metrics-processor.ts:126-213` emits one delta per `type:'gemini'` or `'assistant'` message (recordId = message id, `models=[msg.model]` when present, tool stats per message, previous user prompt text attached). A session with no such message yields zero deltas (:81-84).

**Purpose B - report the models used**
- Claude fallback `:724`: `m.message?.model` per assistant message; Gemini carries `model` at message top level (`gemini.session-adapter.ts:45-61`), so the list is empty.
- Aggregator turns `delta.models` into `ModelStats` (`aggregator.ts:229-246`): one `calls` count per entry, normalised by `normalizeModelName` (:234), sorted by calls desc (stable). Report `sessions[].models` = the distinct names (`report/payload-builder.ts:162`). Duplicates in the per-delta list change `calls`/`percentage`, not the name list.
- Cost side already reads the same field: `cost/usage-readers.ts:358-389` (`readGemini`): any message with `tokens` is priced under top-level `model` (fallback label `'gemini'` when absent), `total = t.total ?? input+output+cacheRead`. Dispatch is exact-name `'gemini'` at :917 and :956; `gatherDedupedUsageRecords` returns `[]` for gemini (:1041-1042).

**Purpose C - session title / opening prompt (the "other fields" check)**
- Title = first usable `delta.userPrompts[].text` (`aggregator.ts:415, 790-815`); empty string when none. Native synthesis fills `userPrompts` from `openingPrompt` (`native-loader.ts:445`).
- Claude fallback `firstUserText` (:295-319) reads `m.message.content`. Gemini keeps user text at top level `content` (`string | Array<{text?}>`), so the title is empty (ticket observed `title ""`).
- Existing Gemini text helper: `agents/plugins/gemini/session/utils/message-text.ts:24` `extractMessageText(content)` (strips `<session_context>` blocks, returns `null` when empty), also `:48` `extractRawMessageText`. Used by `gemini.metrics-processor.ts:129` for the managed user prompt and by the conversations processor.
- Project/branch: `descriptor.projectPath` is always `undefined` (`gemini.session-adapter.ts:241`, "no reverse mapping from hash to project path"); no branch field in the record. `parsed.metadata.projectPath` is the session FILE path, not a project (`gemini.session-adapter.ts:359, 374`). Claude fallback therefore yields `project 'Unknown'`, `branch 'Unknown'` (matches the ticket's observed output). Start/end/duration are correct today: `claudeFamilyBounds` (:395-411) reads `message.timestamp` ISO strings, which Gemini messages carry. `stripClear` (strip-clear.ts:13) is a no-op on Gemini (looks at `message.content`).

**Purpose D - read both chat file formats (.json and .jsonl)**
- Adapter handles both: discovery filters `.json|.jsonl`, excluding names containing `-marker` (`gemini.session-adapter.ts:173-175`); descriptor reads header/`$set` lines for jsonl (:198-220); `parseSessionFile` (:252-345) rebuilds JSONL: header keys, `$set` updates, per-line messages of type `user|gemini|assistant|info` upserted by `id` with field merge, sorted by timestamp then insertion index. Result `ParsedSession` has the same shape for both formats (`messages: GeminiMessage[]`, `agentSessionId`, `metadata`, `metrics`). The loader therefore sees identical `parsed.messages` for JSON and JSONL.
- Zero-message file: adapter returns `messages: []` with empty metrics (:352-370).
- Message schema sources, none shared: `gemini.session-adapter.ts:45` (`GeminiMessage`, not exported; `type 'user'|'gemini'|'assistant'`), `gemini.metrics-processor.ts:24` (private, `'user'|'gemini'`), `session/utils/turn-detector.ts:11` (exported `GeminiMessage`, adds `'error'|'info'|'warning'`; `detectTurns` starts a turn at each `user` message), `cost/usage-readers.ts:358` (`GeminiRawMessage`).

**Purpose E - zero-response session (open decision "floor 1 vs 0")**
- Today: no `gemini` messages -> `turns` 1 (floor, :723). Existing Gemini cases pass `messages: []` and assert only sessionId, `agentSessionFile`, provider tag, dedup (`native-loader.test.ts:839-910`).
- Facts relevant to the choice: see "Purpose A" bullets on `buildNativeRawSession` (always >= 1 delta; `totalTurns` only changes the end event) and `aggregator.ts:48-50` (zero-delta sessions are dropped). Codex, Pi and Agy all floor at 1.

**Other touched code**
- `native-loader.ts:50` `NATIVE_AGENTS` includes `'gemini'`, not `'gemini-acp'`; `realNativeDeps.discover` (:214-231) passes `maxAgeDays` = `windowDays(filter)` = 3650 without `--from` (:740-746); `realNativeDeps.parse` (:232-245) calls the registry agent's `getSessionAdapter().parseSessionFile`.
- `loadNativeSessions` (:859-955): ownership gate - an unowned gemini log is tagged `native-external` (:941-949; `isAnalyticsOnlyAgent('gemini')` is false); `--include-external` keeps them (`sources/sessions-source.ts:20-25`).
- CLI: `--include-external [policy]` (`analytics/index.ts:87-95`); the bare form used in the ticket is deprecated, prints a notice and maps to `always` (:37-42, 57-62); policies `windows|always|never` (:50).

### Decisions Already in the Code
- Per-agent synthesis: each non-Claude transcript shape gets its own `synthesize<Agent>RawSession` exported from `native-loader.ts`, dispatched by a `cost/<agent>-agent.ts` family helper; the Claude shape is the documented fallback (`native-loader.ts:691-699`). Alternative taken for Gemini so far: fallthrough. Recorded reason: `docs/superpowers/specs/2026-08-05-gemini-analytics-design.md:27` says the Claude path "handles non-Codex agents without changes" (observed behaviour contradicts it).
- Turn semantics differ by agent and are commented where chosen: Pi counts prompts because tool results have their own role (`native-loader.ts:532-539`); the fallback counts assistant messages "since Claude interleaves tool results into user messages" (:693-696). Managed Gemini counts gemini/assistant messages (`gemini.metrics-processor.ts:134`).
- Models list shape differs: Pi/Claude keep one entry per assistant message; Codex/Agy use a distinct set. No recorded reason for either.
- Opening prompt supplied per branch via an agent-specific helper (`firstCodexUserText`, `firstPiUserText`, `userPromptText`); for Gemini the equivalent is `extractMessageText`, which the managed path already uses.
- Pattern traps: Codex and Pi branches take cwd from `parsed.metadata.projectPath`; for Gemini that field holds the file path (see Purpose C).
- Gemini deprecation (stored where, read how): `gemini.plugin.ts:30-48` sets `deprecation: { replacedBy: 'agy', removeOn: '2027-06-30' }`. Its readers are launcher/install/uninstall/update/doctor only (`AgentCLI.ts:55`, `install.ts:140`, `uninstall.ts:91`, `update.ts:165,190,309`, `doctor/checks/AgentsCheck.ts:127`, `shared/agent-replacement.ts:12`). Nothing under `src/cli/commands/analytics/` reads `deprecation`; `NATIVE_AGENTS` and discovery still use the `gemini` registry entry.
- Test-writing conventions: no ticket references in new tests; each generated test carries `// @case <slug>_TC_001` (`.ai-run/guides/testing/strategy.md:49-50`).

### Task Statements Checked Against the Code
- "NATIVE_AGENTS includes gemini; branches exist for Codex-family, Pi, Agy; Gemini falls through" - holds (`native-loader.ts:50, 705-713`).
- "isAssistant matches only type 'assistant' / message.role; Gemini is type 'gemini' with top-level model" - holds (:332-334; `gemini.session-adapter.ts:45-61`).
- "turns = Math.max(assistantMsgs.length,1) -> 1; models -> []" - holds (:723-724).
- "Tokens and perModelCost are correct today" - holds by code reading (`usage-readers.ts:368-389, 917, 956`), not executed here.
- "title empty / no title" (triage comment) - holds (:295-319 reads `message.content`).
- "native-loader.test.ts has Claude-shaped cases only ... No Gemini native case exists" - contradicted in part: Gemini cases exist at `native-loader.test.ts:839-910` (ownership gate, `messages: []`, no turns/models assertion), and Codex (:712-802) and Agy (:804-837) cases exist in the same file.
- "Consistent with CodeMie-managed Gemini sessions" - holds in direction: the managed path emits one delta per gemini/assistant message (`gemini.metrics-processor.ts:134-208`).
- "0-response record gives turns 1 (current floor) or 0" - keeps the floor in place in `native-loader.ts:723` and the always-one-delta behaviour in `buildNativeRawSession:450` (consumers: `aggregator.ts:25,420`, `aggregator.ts:48-50`).
- "Introduced: Gemini native discovery 28c2b70d (#467)" - unverified (git history not read).
- "Control Plane refinement (needs login, NOT read)" and the live Jira page - unverified (outside this repository; only `ticket.local.md` was read).
- "Upstream gemini-cli ConversationRecord (`chatRecordingTypes.ts`)" - unverified: no `@google/gemini-cli` in `node_modules`; adapter and `tests/integration/metrics/fixtures/gemini/*.json` agree with the ticket's schema (`type`, top-level `model`, `tokens.{input,output,cached,thoughts,tool,total}`).
- "Claude/Codex/Pi assertions must stay unchanged" - holds as current state: `native-loader.test.ts:54-145, 712-837`, `native-loader-pi.test.ts`, `native-family-bounds.test.ts`.

### Consumers of Changed Contracts
Contract: the `RawSessionData` that `synthesizeRawSession('gemini', ...)` returns (turn deltas, `deltas[0].models`, `deltas[0].userPrompts`, `endEvent.data.totalTurns`), and the exported `synthesizeRawSession` dispatch.
- `native-loader.ts:940` `loadNativeSessions` (only production caller of `synthesizeRawSession`); callers of `loadNativeSessions`: `sources/sessions-source.ts:20` (-> `analytics/index.ts`, `report/session-report.ts`, `sync/run-sync.ts`), `view/__tests__/view-command.test.ts`.
- Aggregator reads turns/models/title from the deltas: `aggregator.ts:229-246, 415, 420`; roll-ups to branch/project/root `totalTurns` and model stats (:631, 671, 701); report payload `turns`/`models`/`title` (`report/payload-builder.ts:143-162`); JSON/HTML exports and `analytics sync` report/OTLP builders consume the same payload, so their Gemini native turns, models and titles change with it.
- Cost enrichment keys off `raw.agentSessionFile` and `INTERNAL_PARSED_FAMILY` (`native-loader.ts:466, 486`), not the turn/model fields; `cost-enricher.ts:655-661` uses `gatherDedupedUsageRecords`/`readGemini` on the parsed log.
- Test consumers of the dispatch: `native-loader.test.ts`, `native-loader-pi.test.ts`, `native-family-bounds.test.ts` (calls `synthesizeRawSession` twice).
- Searched for other readers of `deprecation`, `gemini`, `NATIVE_AGENTS` under `src/cli/commands/analytics/`: only `agent-labels.ts:20-21`, `index.ts:280` (help text), `report/client/app.js:22,36` (colours/labels) - no turn/model dependence.

### Architecture and Layers Affected
- CLI layer: `src/cli/commands/analytics/` (`native-loader.ts` synthesis and dispatch, `aggregator.ts`, `report/payload-builder.ts`, `cost/usage-readers.ts` read-only).
- Agent layer, read-only reuse: `src/agents/plugins/gemini/gemini.session-adapter.ts` (parse), `gemini/session/utils/message-text.ts`, `gemini/gemini.paths.ts`.
- The analytics module already imports agent-plugin helpers for Codex/Pi/Agy/Copilot (`native-loader.ts:25-47`); mostly relative paths, one `@/` import (:32).

### Integration Points
- Discovery -> parse -> synthesize -> aggregate -> enrich cost -> payload: `realNativeDeps.discover/parse` (:214-245) -> `loadNativeSessions` (:859) -> `SessionsSource` -> `AnalyticsAggregator` -> cost enricher -> `payload-builder`.
- Registry: `AgentRegistry.getAgent('gemini').getSessionAdapter()` (:217, :233).

### Patterns and Conventions
- ES modules, `.js` import extensions, `@/` alias preferred, explicit return types on exports, no `any` (`AGENTS.md`).
- Branch skeleton to mirror: narrow `parsed.messages` to a local line interface, compute times/turns/models/prompt, return `buildNativeRawSession(agentName, descriptor, parsed, facts)`; family-agent helper file under `cost/` for dispatch.

---

## 3. Documentation Findings

### Guides and Architecture Docs
- `.ai-run/guides/architecture/architecture.md` (5-layer, CLI -> registry -> plugin), `testing/testing-patterns.md`, `testing/strategy.md`, `quality-gates.md` (lint zero-warning, typecheck, unit/cli tiers).
- `docs/ANALYTICS-REPORT.md:472` lists the `sessions[]` fields (`title`, `models`, `turns`); `:318, 335` list gemini as a native / `native-external` source.
- `docs/superpowers/specs/2026-08-05-gemini-analytics-design.md` and `plans/2026-08-05-gemini-analytics-fix.md`: the discovery work that introduced Gemini to `NATIVE_AGENTS`.

### Architectural Decisions
- Native synthesis dispatch and fallback documented in the doc comment at `native-loader.ts:691-699`; Gemini design note at `specs/2026-08-05-gemini-analytics-design.md:27` (see Decisions).

### Derived Conventions
- Turn definition is per transcript shape; floor of 1 in Codex, Pi, Agy and the fallback.

---

## 4. Testing Landscape

### Existing Coverage
- Unit, `src/cli/commands/analytics/__tests__/native-loader.test.ts`: Claude-shaped synthesis (:54-145), loader DI cases (:162-330), Codex (:712-802), Agy (:804-837, builder `agySession(messages)` returning `as never`, asserts `deltas` length, `models`, `userPrompts`, start/end timestamps, and a no-prompt fallback case), Gemini ownership gate (:839-910, `messages: []`). File-top `vi.mock('../../../../utils/paths.js')` redirects `getCodemiePath('sessions')` (:18-27).
- `native-loader-pi.test.ts`: standalone file with a header comment, `entry/userEntry/assistantEntry/piParsed` builders, direct import of `synthesizePiRawSession`.
- Adapter: `gemini/__tests__/gemini.session-adapter.test.ts:24-100` (JSONL discovery, JSONL stream parse, message-id dedup merge, legacy `.json`), uses real temp dir via `process.env.GEMINI_HOME` (:14-22); `gemini.discovery.test.ts`.
- Cost: `cost/__tests__/usage-readers.test.ts:26-54` (Gemini tokens by model).
- Fixtures: `tests/integration/metrics/fixtures/gemini/` (`session-2025-12-01T21-45-5b959dae.json` real session with `type:'gemini'`, `model`, `tokens`, `thoughts`; `session-2026-01-16T11-01-file-ops-37b7abef.json`; `timestamp-mismatch-session.json`; `logs.json`). No Gemini JSONL fixture file exists.
- Ticket fixture facts (`ticket.local.md`): session `33333333-0000-4000-8000-000000000001`; user 10:00:00 and 10:00:40, gemini-2.5-pro at 10:00:20 (input 120, output 30, cached 0, total 155), gemini-2.5-flash at 10:01:10 (input 200, output 40, cached 100, total 340); observed today: turns 1, models [], tokens 320/70/100 (total 495), durationMs 70000, startTime 1793268000000, costUSD 0.0006175, title "", project/branch "Unknown". Fixture start is 2026-10-29, over 30 days before today; found only because the loader passes a 3650-day window.
- No test found (grep over `src/` and `tests/`) that runs `analytics --include-external` end to end over native fixtures.

### Testing Framework and Patterns
- Vitest (strategy.md: 4.1.5). Projects (`vitest.config.ts`): `unit` = `src/**/*.test.ts` (setup `tests/setup/clean-env.ts`, global `real-home-guard`, home-family env pointed at temp); `cli` = `tests/integration/**/*.test.ts` except `agent-*.test.ts` (30 s timeout, shells the built CLI); `agent` = `tests/integration/agent-*.test.ts` (live SSO network, local only).
- Isolated-HOME helpers: `tests/helpers/isolated-cli.ts` `runIsolatedCli({codemieHome,userHome}, args, {cwd})` spawns `./bin/codemie.js` (needs built `dist`), strips `CODEMIE_/CLAUDE_/ANTHROPIC_/OTEL_` env keys only (not `GEMINI_*`), sets `HOME`, `USERPROFILE`, `CODEMIE_HOME`; `realDir`, `expectExit`, `snapshotDir`. `tests/helpers/home-redirect.ts` `redirectHomeDir(dir)` sets `HOME` and `USERPROFILE`, returns a restore function. `tests/integration/agent-analytics-report-shape.test.ts:59-134` is the closest analytics precedent (mkdtemp home, seed files, `spawnSync` of `bin/codemie.js analytics --export json -o <file>`, parse `ReportPayload` from `report/types.ts`); its `agent-` prefix puts it in the `agent` project.
- Dynamic-import-after-spy rule for mocks (`testing-patterns.md:70-94`).

### Coverage Gaps
- No assertion on Gemini turns, models, title, or the 0-response case at synthesis level.
- No native-loader-level test over a real `.jsonl` Gemini file; no Gemini fixture in JSONL form.
- No end-to-end test of native Gemini through `analytics --include-external`.

---

## 5. Configuration and Environment

### Environment Variables
- `GEMINI_HOME` overrides `~/.gemini` (`gemini.paths.ts:12-18`); otherwise `os.homedir()` (`HOME`, `USERPROFILE` on Windows; `utils/paths.ts:350`).
- `CODEMIE_HOME` (tracked sessions and ownership index via `getCodemiePath('sessions')`, `native-loader.ts:132-176`); `CODEMIE_DEBUG=true` for `logger.debug`.

### Configuration Files
- Chat files `~/.gemini/tmp/<projectHash>/chats/session-*.json|jsonl`; `src/agents/plugins/gemini/gemini.plugin.ts` metadata (`dataPaths.home '.gemini'`, deprecation block).

### Feature Flags and Deployment Concerns
- None found for this path. Gemini removal date `2027-06-30` (`gemini.plugin.ts:31`).
- `package.json` shows an uncommitted modification at task start (not inspected).

---

## 6. Risk Indicators

- Turn definition: a response count (managed path, ticket) differs from the prompt count used by Pi, Agy and the Gemini turn-detector (`turn-detector.ts:96-125`); the gemini message count per prompt is not bounded by the code read.
- 0-response floor: `buildNativeRawSession` always emits one delta, so report `turns` cannot become 0 through the `turns` argument alone (`native-loader.ts:450`; `aggregator.ts:25,48-50`). The ticket leaves 1 vs 0 to the team.
- Existing mechanism kept: the Claude fallback and its `isAssistant`/`firstUserText` helpers stay as the path for Claude and any unlisted agent (`native-loader.ts:714-726`); consumers listed under Consumers of Changed Contracts.
- Title and project: the Claude fallback leaves the Gemini title empty; `metadata.projectPath` is a file path - copying the Codex/Pi `meta?.projectPath` pattern would put a file path in `workingDirectory`.
- Models: aggregator `calls`/percentages depend on whether the per-delta list is deduplicated; Pi/Claude and Codex/Agy differ; messages with tokens but no `model` are priced under label `'gemini'` yet add no model name.
- Dispatch coverage: only exact name `'gemini'` is handled in `usage-readers.ts:917,956`; `gemini-acp` is registered (`gemini-acp.plugin.ts:20`) but not in `NATIVE_AGENTS`. A family helper like Agy's is the existing pattern but no Gemini one exists.
- Schema drift: four separate Gemini message declarations (adapter, metrics processor, turn-detector, usage-readers); the adapter's is not exported.
- JSONL: adapter merges by `id` and handles `$set`; other upstream control lines are unverified and would be ignored.
- Test placement: an integration test named `agent-*` runs in the `agent` project (network/SSO); other names run in `cli`, which needs a built `dist` and does not scrub `GEMINI_HOME` from the child env. Bare `--include-external` prints a deprecation notice.
- Process: `AGENTS.md` rule 2 ("tests only on explicit request") versus the ticket's acceptance criteria requiring unit and integration tests.
- No guide documents native-synthesis conventions; Gemini upstream (`gemini-cli`) schema unverified.
- Speculative: touching `buildNativeRawSession` to allow 0 turns would affect Codex, Pi, Agy and Claude fallback sessions as well.

---

## 7. Summary for Complexity Assessment

The change sits in the CLI analytics layer: one new Gemini synthesis path in `native-loader.ts` (plus a dispatch entry, possibly a Gemini family helper beside `cost/agy-agent.ts`), reusing existing agent-layer helpers (`extractMessageText`, the Gemini adapter's parsed output). The pattern is established three times (Codex, Pi, Agy) and downstream consumers (aggregator, payload builder, cost enricher) take the `RawSessionData` shape unchanged. File change surface is small: `native-loader.ts` and test files; adapter and aggregator already do what is needed.

Technical novelty is low; the open points are semantic: what a turn is for Gemini (response count per the ticket and the managed path), whether models are listed per message or distinct, how to treat 0 responses given `buildNativeRawSession` always emits a delta, and whether to also fill the title. JSON and JSONL arrive as the same parsed shape, so the format difference lives in the adapter, which is already covered by its own tests.

Test posture: no existing synthesis-level Gemini assertions (only an ownership-gate suite with empty messages), no JSONL Gemini fixture, and no end-to-end analytics test over native fixtures. Established helpers exist for isolated HOME (`runIsolatedCli`, `redirectHomeDir`, `GEMINI_HOME`) and a closest precedent in `agent-analytics-report-shape.test.ts`. Main risks: the 0-response decision, `projectPath` holding a file path, model-list shape effects on report model stats, and the policy tension on writing tests.

---

## 8. External References

- `/home/taras_spashchenko/EPAM/codemie-ai/codemie-code/docs/superpowers/tasks/2026-12-18-epmcdme-16619-gemini-native-turns-models/ticket.local.md` - resolved, read. Facts the task needs: fixture script path `$HOME/.gemini/tmp/qahash<...>/chats/session-2026-10-29T10-00-qa000001.json` (JSON object with `sessionId`, `projectHash`, `startTime`, `lastUpdated`, `messages`); expected `turns=2`, models `gemini-2.5-pro`, `gemini-2.5-flash`; tokens 320/70/100; `perModelCost` unchanged (pro: 120/30/0, total 155, costUSD 0.00045; flash: 200/40/100, total 340, costUSD 0.0001675; total costUSD 0.0006175); command `analytics --include-external --agent gemini --export json -o out.json`; regression table rows 1 (unit, `synthesizeRawSession('gemini', ...)`, JSON and JSONL) and 2 (integration, isolated HOME).
- https://jiraeu.epam.com/browse/EPMCDME-16619 - not fetched here; the local copy above is the verbatim record.
- Control Plane refinement URL (`https://codemie.lab.epam.com/apps/169b4578-.../view#view=refine&key=EPMCDME-16619`) - unresolved (needs login; ticket marks it NOT read).

## Facts Added by Review

Researched for the names the spec relies on, after the analysis above was written. Read like the facts layer; where a line here contradicts one above, this one was read later.

- `synthesizeAgyRawSession` - `src/cli/commands/analytics/native-loader.ts:671-689`, `export function`. Imports `stepTime`, `userPromptText`, `type AgyStep` from `agents/plugins/agy/session/agy-transcript.ts` (import `native-loader.ts:47`).
- Reads: `parsed.messages` cast `as AgyStep[]` (:676, no runtime check); `times` = `stepTime` of each step (`agy-transcript.ts:149`: `Date.parse(created_at)`, `undefined` on NaN); `prompts` = steps of type `USER_INPUT`; reply models = `model` of `PLANNER_RESPONSE` steps that have one.
- Facts passed to `buildNativeRawSession` (:681-688): `cwd` `descriptor.projectPath ?? 'Unknown'`; `startTime` `times[0] ?? descriptor.createdAt`; `endTime` `times.at(-1) ?? descriptor.updatedAt ?? descriptor.createdAt`; `turns` `Math.max(prompts.length, 1)`; `models` distinct via `Set`; `openingPrompt` `userPromptText(prompts[0]) ?? undefined` (`agy-transcript.ts:158`: text inside `<USER_REQUEST>`, trimmed, `null` when empty). No `branch`. `parsed` goes through unchanged.
- Rules: first and last array element give start and end (not min/max); other branches differ (Codex `:508-509`, Pi `:658-659` use min/max). Agy steps are ordered by `step_index` upstream (`readAgyTranscript`, `agy-transcript.ts:145`).
- Today on the Gemini path: not reached. Dispatch `native-loader.ts:705-713` is Codex (:705), Pi (:708), Agy (:711, `isAgyFamilyAgent`), then the Claude fallback (:714). `isAgyFamilyAgent` (`cost/agy-agent.ts:7`) is true only for lowercase `agy` / `agy-acp`; a `gemini` name fails all three and reaches :714.
- Dependents: one production caller, `synthesizeRawSession` :712. No file in `src/` or `tests/` imports it by name. Covered only through `synthesizeRawSession('agy', ...)` at `native-loader.test.ts:812, 829` (builder `agySession(messages)` returns an inline literal `as never`, no adapter parse): case 1 asserts `deltas` length 2, `models` `['gw-a','gw-b']`, `userPrompts` `[{count:1,text:'add tests'}]`, start/end from step times; case 2 (steps without prompts/times) asserts one delta, `models` `[]`, `userPrompts` undefined, start 1000, end 2000. `native-family-bounds.test.ts:16,25` call it with `'claude'` and `native-loader-pi.test.ts:237` with `'pi'`: they reach `synthesizeRawSession` but not the Agy branch.
- `isAgyFamilyAgent` other readers: `cost/cost-enricher.ts:232`, `cost/usage-readers.ts:959, 1038` (cost side, no turn/model use). `NATIVE_AGENTS` (:50) holds `agy`, not `agy-acp`, while the dispatch accepts both.
- `session-2025-12-01T21-45-5b959dae.json` - ConversationRecord object: `sessionId` `5b959dae-8655-4cd1-b10f-720b8c336ea2`, `projectHash` `fb8e...960c`, `startTime` 2025-12-01T21:45:34.362Z, `lastUpdated` 21:50:10.837Z. 14 messages: 3 `user` (`content` plain string: "hi", "Explain what this is", "Make a copy of lead_memory.txt ..." at :342), 11 `gemini`, every `gemini` message `model: "gemini-3-pro-image-preview"` with `tokens {input,output,cached,thoughts,tool,total}`; some carry `content: ""` plus `toolCalls`; `thoughts` is an array of `{subject, description, timestamp}` objects (adapter declares `thoughts?: string[]`, `gemini.session-adapter.ts:51`).
- Consumer: `tests/integration/session/gemini-conversation-processing.test.ts:28` (`SESSION_FILE`; path passed straight to the Gemini adapter `processSession`, `dryRun: true`, hard-coded `agentSessionId` :49, :116, :152). Asserts conversation records (turn = User + Assistant, `messageCount` 2, tool thoughts, history indices). Managed path only.
- Consumer: `tests/integration/session/gemini-metrics-processor.test.ts:32`; session record `startTime: 0` (:114), `agentSessionId` :53, :120. Asserts file operations: 3 `write` ops on `hello.md` with `linesAdded` `[1,4,6]` (:161, :174), reads, tool status, user prompts. Managed path only.
- Consumers: none found. The other `logs.json` hits are `*.otel_logs.jsonl` names in unrelated OTLP tests/docs. `src/agents/plugins/gemini/` has no code reference to a `logs` file; Gemini discovery reads only `<hash>/chats/*.json|jsonl` (`gemini.session-adapter.ts:170-175`).
- If it were placed in a `chats/` dir: `readDescriptor` returns `null` for a file without `startTime` unless `includeTimestampless` is set (`gemini.session-adapter.ts:229-231`); `realNativeDeps.discover` passes only `{maxAgeDays}` (`native-loader.ts:222`), and the only caller that sets `includeTimestampless` for Gemini is `gemini.discovery.test.ts:159`. `parseSessionFile` called directly on it parses 2 messages. Cost reader `readGemini` (`cost/usage-readers.ts:368-389`) would price `msg-1` under label `'gemini'` with `total = 150` (no `total` field).
- Where the files are announced: `docs/superpowers/specs/2026-08-05-gemini-analytics-design.md:123` says the `native-loader.test.ts` Gemini cases use "existing fixture files from `tests/integration/metrics/fixtures/gemini/`". The Gemini cases at `native-loader.test.ts:839-910` use an inline `messages: []` object and reference no fixture. `plans/2026-08-05-gemini-analytics-fix.md` has no fixture mention. The ticket (`ticket.local.md`) names none of the five files.
- Agy branch choices (alternatives are the Codex/Pi/fallback branches in the main analysis): turns per prompt, models distinct, start/end from first/last element, `cwd` from `descriptor.projectPath` only, opening prompt through an agent-specific text helper; recorded reason: none found beyond the doc comment `native-loader.ts:666-670` ("A turn per USER_INPUT ... The transcript names no project or branch").
- Message order the loader would see: JSON chat files keep file order (`gemini.session-adapter.ts:347-348`); rebuilt JSONL is sorted by timestamp then insertion index (:327-333). The three session-shaped fixtures are in ascending timestamp order as written (as far as read).
- "exported like `synthesizeAgyRawSession` (`native-loader.ts:671`)" - holds (`export function`, :671).
- "Uses existing fixture files from `tests/integration/metrics/fixtures/gemini/`" (2026-08-05 design doc) - contradicted by `native-loader.test.ts:839-910` and by the absence of any `src/` reference.
- "Claude, Codex, Pi and Agy output is unchanged: existing tests (`native-loader.test.ts`, `native-loader-pi.test.ts`, `native-family-bounds.test.ts`) pass without edits" - holds as current state; the Agy assertions live only in `native-loader.test.ts:804-837`, the other two files do not exercise Agy.
