# Technical Research

**Task**: auto-mode classifier otlp telemetry attribution proxy
**Generated**: 2026-12-10
**Research path**: filesystem

---

## 1. Original Context

Title: Record Auto-Mode Classifier Spend in AI Attribution
Ticket: EPMCDME-18309

Context: EPMCDME-18309 reports three different AI spend figures for the same project/period. Two causes were found; this story covers Cause B only: CodeMie Insights is built from proxy billing (LiteLLM), so it counts every model call. AI Attribution is built from Claude Code's OTEL telemetry, which has no `api_request` event for the auto-mode classifier's calls (model `claude-sonnet-5`). Those calls are billed by LiteLLM but never reach AI Attribution or Control Plane.

Why the classifier calls are billed on this provider:
- `src/agents/plugins/claude/claude.plugin.ts:87`: `AUTO_MODE_SERVER_UNSUPPORTED_PROVIDERS = new Set(['ai-run-sso'])`, because the CodeMie gateway cannot carry server-side classifier review.
- `claude.plugin.ts:292-299`: for those providers codemie-code sets `CLAUDE_CODE_AUTO_MODE_SERVER=0`. The classifier then runs on the client and each verdict is a separate model call through the CodeMie proxy, billed like any other call.

Evidence so far: 149 `claude-sonnet-5` classifier calls appear in CodeMie Insights for the reported period with no matching `api_request` event. A local spool (`~/.codemie/proxy/otlp-spool`) showed 2162 `api_request` events (sonnet-5-5: 2124, haiku-5-5: 38), about 1177 classifier verdicts, 0 `api_request` events for classifier calls.

(Full AC1-AC6, Decisions D1/D2, Out-of-scope NG1-NG5 and Open Questions Q1/Q2 are in `story.md` at this run_dir; see the orchestrator's task_context for the verbatim prompt text, which mirrors story.md.)

---

## 2. Codebase Findings

### Existing Implementations

**Purpose: record token usage for a model call Claude Code made, for cost/analytics attribution.**
- `agent.usage.request` events — the *only* existing mechanism. Built entirely by parsing Claude Code's own transcript JSONL files, never by observing the live HTTP request/response the proxy forwards:
  - `src/agents/plugins/claude-code-otlp/transcript/usage-request.ts:73` `parseUsageLine()` — reads one transcript JSONL line, requires a `message.usage` block and a `requestId`/`message.id`; returns `null` for any line without those (a classifier verdict is never written to the transcript at all, so it produces no candidate line — not merely a mismatched one).
  - `usage-request.ts:233` `buildUsageRequestEvent()` — the event payload (session id, request/message id, model, token counts, scope).
  - Consumers deriving these records: `src/agents/plugins/claude-code-otlp/transcript/orchestrator.ts:545` `deriveMainEvents()` (main transcript), `:1254` (subagent pass) — invoked from `Stop`/`PreCompact`/`StopFailure`/`SessionEnd`/`SubagentStop` hook handlers in `claude-code-otlp.plugin.ts`.
  - Backend dedup key: `claude-code-otlp.event-id.ts:52`, a content hash of the payload (so a re-sent/grown record merges, but nothing here ties an event to a proxy-observed HTTP exchange).
  - Distance from the purpose for classifier calls: zero coverage — the classifier's HTTP call never produces a transcript row, so this path cannot see it at all, by construction, independent of any model-name normalization question (confirms the task's Cause-B premise without needing D1's exclusion).
- A second, unrelated "classifier" concept already has its own usage/cost tracking: the CodeMie Switchyard/LiteLLM **router**'s model-tier classifier (a Haiku hop that decides which model tier serves a turn — not Claude Code's own auto-mode permission classifier).
  - `src/providers/plugins/sso/proxy/plugins/routing-header-injector.plugin.ts:1-225` — reads `x-codemie-routing-*`/`x-litellm-*` response **headers** from the upstream router and merges them into the response **body** (JSON: buffer + merge; SSE: `onResponseChunk` rewrite of the `message_start` event), so the value survives into the transcript next to `usage`.
  - `src/utils/routing-headers.mjs:37-82` — `x-codemie-routing-classifier-cost-usd` header is parsed into `classifierCostUSD`.
  - Consumers: `src/cli/commands/analytics/cost/cost-enricher.ts:702-721` (`classifierCostUSD` accumulated into session cost), `src/cli/commands/analytics/cost/types.ts:172-176`, `src/agents/plugins/claude/plugin/statusline.ts:543-564` (adds the hop's cost to the displayed turn cost).
  - Relevance: this is the one place in the codebase where a non-generation "hop" cost is already carried from a proxy-observed response into analytics — but via response **headers the gateway itself reports**, not via the proxy independently reading a response body's `usage` block and emitting its own record. It answers AC1's "has something like this been done before" with a precedent pattern, not a reusable implementation (the gateway already knows about and reports this hop; LiteLLM does not report the auto-mode classifier's calls this way — they arrive as ordinary, unmarked `/v1/messages` requests).

**Purpose: tell apart a classifier request from a normal Claude Code request, at the proxy.**
- None found. Searched every proxy plugin for a model-name allowlist, system-prompt marker, dedicated header, or distinct path used to classify request *intent* (as opposed to request *capability*, which `claude-request-normalizer.plugin.ts` does per-model):
  - `src/providers/plugins/sso/proxy/plugins/claude-request-normalizer.plugin.ts:36-77` `MODEL_CAPABILITY_TABLE` matches on model name, but only to normalize thinking/effort/sampling params per model family — it has no notion of "classifier traffic" and does not skip or tag classifier-model requests differently.
  - `src/providers/plugins/sso/proxy/sso.proxy.ts:424-449` `buildContext()` — the only per-request classification the proxy does today is a single `isSessionSyncEndpoint` URL check in `logging.plugin.ts:55`; no plugin inspects `body.system`, `body.model`, or any header to distinguish request purpose.
  - What *is* available to a new plugin, as a precedent: `logging.plugin.ts:57-72` already parses the full request body JSON on every request (`onRequest`), and `routing-header-injector.plugin.ts:194-207` already buffers and reads the full upstream response JSON body (`onUpstreamResponse` + `tools.readBody`/`tools.fromBuffer`) for non-streaming responses, with an SSE path via `onResponseChunk` for streaming ones. Both the request body (model, system prompt, messages) and the response body (`usage.input_tokens`/`output_tokens`/cache tokens, `model`) are therefore structurally readable at the proxy for any request, including a classifier one — nothing already does it for this purpose.

**Purpose: enable/disable Claude Code's server-side auto-mode classifier review per provider.**
- `claude.plugin.ts:73-87` `AUTO_MODE_SERVER_UNSUPPORTED_PROVIDERS = new Set(['ai-run-sso'])` — the recorded reason (comment, lines 76-80): the CodeMie backend → LiteLLM's `/v1/messages` drops the `safeguards` request field before LiteLLM v1.99.3, and never returns `safeguard_results` from `bedrock_converse` deployments on any version.
- `claude.plugin.ts:291-300` — for a provider in that set, `env.CLAUDE_CODE_AUTO_MODE_SERVER = '0'` is forced (only if the user hasn't already set it). This is the entire mechanism; it is a single `beforeRun` env assignment, gated only on `CODEMIE_PROVIDER`.
- No other file references `AUTO_MODE_SERVER_UNSUPPORTED_PROVIDERS` or `CLAUDE_CODE_AUTO_MODE_SERVER` (confirmed by a repo-wide grep) — no existing hook, marker, or correlation keys a classifier call back to this setting anywhere downstream (proxy or OTLP pipeline).

**Other touched code**
- `src/agents/plugins/claude-code-otlp/claude-code-otlp.plugin.ts` — the adapter whose `evaluate()` dispatch and `OtlpAgentAdapter` base flow (`src/agents/core/OtlpAgentAdapter.ts`) a classifier-usage event would have to join if routed through the existing hook-based pipeline (see Decisions below for why that path does not fit).
- `src/providers/plugins/sso/proxy/plugins/otlp.plugin.ts:210-230` — the daemon's HTTP surface that already accepts hook/OTLP batches (`/v1/analytics/hooks`, `/v1/analytics/otlp/v1/{logs,metrics,traces}`); any proxy-sourced classifier record would need its own write path into the same spool, since it originates in the SSO proxy process, not in a `codemie hook` CLI invocation.

### Decisions Already in the Code

- **Analytics usage events are transcript-derived, never network-derived.** Every `agent.usage.request` event is built by scanning Claude Code's own transcript file (`usage-request.ts`, `orchestrator.ts`); the proxy that forwards the HTTP traffic (`sso.proxy.ts`) plays no part in building it today. A classifier-usage record would need the opposite data source (the proxy's own view of the request/response), which nothing in the current pipeline does — this is the "data needed in a direction it was not stored for" case: usage has always been read back out of a file Claude Code writes, not captured in flight.
- **Plugins gate on provider/client type by throwing in `createInterceptor`.** Convention shown in `claude-request-normalizer.plugin.ts:198-204` (`ALLOWED_AGENTS` check) and generally in `registry.ts:49-58` (a thrown "disabled"/"not available" message is logged at info, not error, and the plugin is simply skipped). A new plugin scoped to `ai-run-sso` + auto-mode traffic would follow this same convention.
- **Response-body enrichment already has two precedents and two different shapes.** (1) `routing-header-injector.plugin.ts` copies gateway-reported header metadata into the body for both JSON and SSE responses — buffered JSON via `tools.readBody`/`fromBuffer`, streamed SSE via a line-by-line chunk rewrite with the original bytes preserved on no match. (2) `claude-request-normalizer.plugin.ts` parses and rewrites the *request* JSON body (`onRequest`) per model capability. No existing plugin reads a response body to *emit a new telemetry record* (as opposed to decorating the body) — this would be new.
- **The OTLP spool/forwarder pipeline is explicitly agent-agnostic and fed only via `codemie hook --agent <name>` → `OtlpAgentAdapter.processOtlpEvent` → `forwardOtlpEventsToSpool`** (`docs/ARCHITECTURE-OTLP-PLUGIN.md` §2-3). It has no existing entry point for an event built inside the long-lived proxy daemon process itself (as opposed to the short-lived `codemie hook` CLI process). A proxy-plugin-sourced classifier record would either need a new daemon-internal path into the same spool file format (`OtlpHookSpoolData`), or would need to be re-expressed as a hook invocation — neither exists today.
- **Backend event-type support for non-`api_request` usage is unconfirmed from this repository.** The CLI's own contract doc (`docs/ARCHITECTURE-OTLP-PLUGIN.md` §1,§3.4) describes `agent.usage.request` as the backend's dedup/merge target by content hash; nothing in this repo shows whether the backend accepts a usage record tagged "classifier" differently from one tagged as an ordinary turn. This matches the story's own Q1.

### Task Statements Checked Against the Code

- "`claude.plugin.ts:87`: `AUTO_MODE_SERVER_UNSUPPORTED_PROVIDERS = new Set(['ai-run-sso'])`" — **holds**, `claude.plugin.ts:87`.
- "`claude.plugin.ts:292-299`: for those providers codemie-code sets `CLAUDE_CODE_AUTO_MODE_SERVER=0`" — **holds**, `claude.plugin.ts:295-299` (exact lines 295-299 in the current file; the surrounding comment block starts at 291).
- "AI Attribution is built from Claude Code's OTEL telemetry, which has no `api_request` event for the auto-mode classifier's calls" — **holds**, confirmed structurally: `usage-request.ts:73-98` requires a transcript line with `message.usage`, and a classifier verdict (a client-side-only HTTP exchange Claude Code makes without writing a transcript entry for it) produces no such line, so `agent.usage.request` cannot be derived for it by any existing code path — independent of model-name normalization (NG4/D1, correctly excluded by the story).
- "the proxy forwards every request header except `host`/`connection`" (quoted in `claude.plugin.ts:62`, referenced by the task's "headers" investigation item) — **holds**, `sso.proxy.ts:429-435` `buildContext()` strips only `host` and `connection`.
- "the CodeMie gateway cannot carry server-side classifier review ... drops `safeguards` before v1.99.3 ... never returns `safeguard_results` from `bedrock_converse` deployments" — **unverified** from this repository: this is a LiteLLM/backend-gateway behavior outside this codebase; nothing here confirms or contradicts the version/behavior claim (it is recorded only as a comment in `claude.plugin.ts:76-80`, itself presumably sourced from the linked Anthropic doc `https://code.claude.com/docs/en/auto-mode-classifier-billing`, which this research did not fetch). What would settle it: a captured request/response pair showing `safeguards` present in the request but absent from what LiteLLM forwards, and/or a `bedrock_converse` response without `safeguard_results`.
- AC2's three options (record in codemie-code / attribute in backend / document) and AC3/AC4's "proxy emits exactly one usage record... no double-counting" — these are proposed approaches for the spec to choose between, not claims about current state; see "Decisions Already in the Code" above for what each option would have to build on (none of the three has existing infrastructure fully in place; "record in codemie-code" has the most proxy-side precedent per the findings above).
- "the measured classifier cost for session `ad6fe8b5-03bf-4257-bdb4-ee74d4320a2c` vs the $2.55 gap" — **unverified** from this repository: this is captured production data (LiteLLM billing, Insights, AI Attribution), not something derivable from source code. What would settle it: the actual LiteLLM billing export and the backend's AI Attribution record for that session id.
- AC5's "Sessions with auto mode off, and providers outside `AUTO_MODE_SERVER_UNSUPPORTED_PROVIDERS`, produce the same telemetry as before" — this **keeps an existing mechanism in place**: the `beforeRun` env-setting logic at `claude.plugin.ts:295-299` only fires `if (!env.CLAUDE_CODE_AUTO_MODE_SERVER && AUTO_MODE_SERVER_UNSUPPORTED_PROVIDERS.has(provider))`; every other provider and every session with the var already set is untouched today, and nothing found in this research changes that gate — any fix under AC2/AC3 must be additive to it, not a replacement, to honor AC5. Consumer of this gate: solely Claude Code's own process env at spawn time (no other code reads `AUTO_MODE_SERVER_UNSUPPORTED_PROVIDERS` or `CLAUDE_CODE_AUTO_MODE_SERVER`, per the repo-wide grep in Existing Implementations above).

### Consumers of Changed Contracts

- **`agent.usage.request` event shape** (`usage-request.ts:233-261`) — if the spec extends this shape with a classifier marker rather than inventing a new event type, every known consumer must still get what it expects from unmarked (non-classifier) records: `orchestrator.ts` (builder/merger), the backend dedup/analytics pipeline (external, not in this repo), and `src/cli/commands/analytics/cost/usage-readers.ts` (the CLI's own local cost-reporting parser, named in `usage-request.ts`'s own doc comment as reading "the same per-API-response usage shape"). None of these were found to reject or ignore an unknown extra field in current code, but none was found to special-case one either — a new field's effect on them is unverified until exercised.
- **`AUTO_MODE_SERVER_UNSUPPORTED_PROVIDERS` / `CLAUDE_CODE_AUTO_MODE_SERVER`** — searched repo-wide; the only consumer is the `beforeRun` hook itself (`claude.plugin.ts:295-299`), which only sets the child process env Claude Code's own binary reads. No test, no other plugin, and no OTLP/proxy code currently reads either symbol — so a spec that adds a gate elsewhere (e.g., a proxy plugin keyed on the same provider set) is introducing a new consumer, not adjusting an existing one.
- **Proxy plugin registry / `ProxyInterceptor` interface** (`src/providers/plugins/sso/proxy/plugins/types.ts`, `registry.ts`) — any new plugin recording classifier usage becomes a new consumer of `onRequest`/`onUpstreamResponse`/`onResponseChunk` and of `PluginContext` (`config.clientType`, `config.provider`, `credentials`). Existing consumers of these hooks (`logging.plugin.ts`, `routing-header-injector.plugin.ts`, `claude-request-normalizer.plugin.ts`, etc.) run independently per their own `priority`; a new plugin reading the same request/response bodies these already read would need its own `priority` slot and does not share state with them (each interceptor is a fresh instance per `createInterceptor` call — no shared body-parse cache was found).

### Architecture and Layers Affected

- **Provider/proxy layer** (`src/providers/plugins/sso/proxy/`): the SSO local proxy (`sso.proxy.ts`), its plugin pipeline (`plugins/`), specifically any new plugin distinguishing and recording classifier traffic.
- **Agent/OTLP ingestion layer** (`src/agents/plugins/claude-code-otlp/`, `src/agents/core/OtlpAgentAdapter.ts`): only relevant if AC2's "record in codemie-code" routes the new record through the existing hook/spool pipeline rather than a direct daemon-side write.
- **Agent plugin lifecycle** (`src/agents/plugins/claude/claude.plugin.ts`): the existing `beforeRun` env-setting for `AUTO_MODE_SERVER_UNSUPPORTED_PROVIDERS`/`CLAUDE_CODE_AUTO_MODE_SERVER`, which any fix must leave intact per AC5 (NG3 explicitly forbids changing it unless AC1 shows the gateway supports server review).
- **Spool/forwarder transport** (`src/providers/plugins/sso/proxy/plugins/otlp-spool/`, `otlp.plugin.ts`): the shared, already agent-agnostic sink any new record would need to reach, under whichever write path the spec picks.

### Integration Points

- **Internal**: proxy plugin pipeline ordering (`registry.ts` priority sort), `PluginContext` (credentials, provider, clientType), `CredentialRefresher` for any model-catalog or credential lookups a new plugin needs (pattern in `claude-request-normalizer.plugin.ts`).
- **External**: LiteLLM via the CodeMie backend gateway (the upstream the proxy forwards to; its handling of `safeguards`/`safeguard_results` is outside this repo — see "unverified" above), and the CodeMie analytics backend (consumer of whatever is forwarded via `otlp-spool/forwarder.ts`).

### Patterns and Conventions

- Proxy plugins are classes implementing `ProxyPlugin` (`id`, `name`, `version`, `priority`, `createInterceptor`) registered via `src/providers/plugins/sso/proxy/plugins/index.ts`, each returning a `ProxyInterceptor` with the hooks it needs (`onRequest`, `onUpstreamResponse`, `onResponseChunk`, etc.) — see `types.ts`.
- Provider/model gating: `createInterceptor` throws an `Error` containing "disabled" to be skipped gracefully by the registry (`claude-request-normalizer.plugin.ts:200-202`).
- Buffered vs. streaming response handling: `tools.readBody`/`tools.fromBuffer` for JSON, a line-aware chunk rewrite for SSE (`routing-header-injector.plugin.ts:114-158`) — the reusable template for anything that needs to read a model response's `usage` block regardless of streaming mode.
- OTLP event construction/dedup convention (if routed through the hook pipeline): one `ForwardDecision` per event name, no `switch`, `buildEventId` supplies a deterministic id for backend dedup (`docs/ARCHITECTURE-OTLP-PLUGIN.md` §3, §6).

---

## 3. Documentation Findings

### Guides and Architecture Docs
- `docs/ARCHITECTURE-OTLP-PLUGIN.md` — the authoritative, very detailed description of the `OtlpAgentAdapter` hook-event pipeline (adapter → spool → forwarder → backend), including the project gate, evidence contract, and dedup-by-`event_id` rules. Does not mention classifier traffic or any proxy-originated event source.
- `.ai-run/guides/architecture/architecture.md`, `.ai-run/guides/integration/external-integrations.md` — general plugin-based architecture guides (not read in full here beyond the Guide Map in `AGENTS.md`; neither name is listed as covering auto-mode classifier billing specifically).
- No `.ai-run/guides/integration/cli-analytics-events.md` or similarly named analytics-event-contract guide was found in `.ai-run/guides/` by this search — `docs/ARCHITECTURE-OTLP-PLUGIN.md` references such a guide ("see `.ai-run/guides/integration/cli-analytics-events.md`, 'Project gate'") but the file was not located under `.ai-run/guides/` in this repository snapshot.

### Architectural Decisions
- `claude.plugin.ts:56-87` documents, as inline comments, the recorded reasoning for both `TOOL_SEARCH_VERIFIED_PROVIDERS` and `AUTO_MODE_SERVER_UNSUPPORTED_PROVIDERS` — these read as de facto ADRs embedded in the source rather than separate ADR files.
- `docs/ARCHITECTURE-OTLP-PLUGIN.md` is a living architecture doc with explicit "Open PR seams" (§7.7) noting unmerged, in-flight related work (evidence/classification, project-gate PRs) that a new classifier-usage event would need to coexist with if it goes through this pipeline.

### Derived Conventions
- New proxy plugins follow the file-naming convention `<concern>.plugin.ts` under `src/providers/plugins/sso/proxy/plugins/`, each with its own `__tests__/<concern>.plugin.test.ts`.
- New OTLP-adapter events follow the "one handler, one `if` branch in `evaluate()`" dispatch rule (`docs/ARCHITECTURE-OTLP-PLUGIN.md` §3.2, §4).

---

## 4. Testing Landscape

### Existing Coverage
- `src/agents/plugins/claude/__tests__/claude.plugin.tool-search.test.ts` — the closest existing pattern for testing a `beforeRun` provider-gated env assignment: calls `ClaudePluginMetadata.lifecycle.beforeRun(env)` directly with varying `CODEMIE_PROVIDER` and asserts resulting env vars, with `fs`/`fs/promises` mocked.
- No test file targets `AUTO_MODE_SERVER_UNSUPPORTED_PROVIDERS` / `CLAUDE_CODE_AUTO_MODE_SERVER` specifically — `claude.plugin.auto-update.test.ts` is a false positive (covers the binary auto-updater, not auto-mode).
- Proxy plugin tests: `src/providers/plugins/sso/proxy/plugins/__tests__/claude-request-normalizer.plugin.test.ts`, `routing-header-injector.plugin.test.ts` — the closest existing patterns for testing a plugin that reads/rewrites request or response bodies (JSON and SSE cases both covered in `routing-header-injector.plugin.test.ts`).
- OTLP adapter tests: `src/agents/plugins/claude-code-otlp/__tests__/claude-code-otlp.plugin.test.ts`, `claude-code-otlp.event-id.test.ts`, `claude-code-otlp.allowlist.test.ts` — patterns for testing `evaluate()` dispatch, dedup key construction, and allowlist gating, relevant if the spec routes classifier events through this pipeline.

### Coverage Gaps
- The `AUTO_MODE_SERVER_UNSUPPORTED_PROVIDERS`/`CLAUDE_CODE_AUTO_MODE_SERVER` branch itself (AC5's non-regression target) has zero existing automated test coverage today — a gap independent of this story, but one AC5 explicitly asks to close.
- No existing test anywhere exercises a proxy plugin reading a response's `usage` block to produce an analytics event (as opposed to decorating headers into the body) — this would be new testing surface regardless of which AC2 option is chosen, if "record in codemie-code" is picked.
- No existing test correlates a proxy-observed request with an OTLP/transcript-derived event (consistent with "no existing de-dup/correlation logic" finding below).

### Testing Framework and Patterns
- Vitest (`vitest.config.ts`, projects: `unit`, `cli`, `agent` per `package.json` scripts). Mocking via `vi.mock()`, dynamic imports used where mocks must apply before module load (project convention per `AGENTS.md`/`.ai-run/guides/testing/testing-patterns.md`, not re-read in full here since the concrete test files above already show the pattern in use).

---

## 5. Configuration and Environment

### Environment Variables
- `CODEMIE_PROVIDER` — read by `claude.plugin.ts:276,297` to gate both `TOOL_SEARCH_VERIFIED_PROVIDERS` and `AUTO_MODE_SERVER_UNSUPPORTED_PROVIDERS`; this is the signal any new proxy-side classifier detection would also key off of, mirroring the existing convention.
- `CLAUDE_CODE_AUTO_MODE_SERVER` — set to `'0'` by `claude.plugin.ts:299` unless already set by the user/environment; '1' opts back into server-side review.
- `ANTHROPIC_BASE_URL` — always points at the local SSO proxy for `ai-run-sso` (per `claude.plugin.ts:337-339`'s comment); relevant to confirming that 100% of classifier traffic for this provider necessarily transits the local proxy (no bypass path).

### Configuration Files
- No dedicated config file governs auto-mode or classifier billing; the behavior is entirely in-code (`claude.plugin.ts` constants) and env-var driven at process spawn.

### Feature Flags and Deployment Concerns
- No feature flag exists for this behavior today; `AUTO_MODE_SERVER_UNSUPPORTED_PROVIDERS` is a hardcoded `Set`, changed only by editing source (comment at `claude.plugin.ts:83`: "Remove a provider from this set once its gateway does").
- Any new proxy plugin would run inside the existing local proxy daemon process (`src/providers/plugins/sso/proxy/sso.proxy.ts`), which is already long-lived across a session and already the deployment unit for every other proxy plugin — no new deployment surface is implied structurally.

---

## 6. Risk Indicators

- **No existing mechanism distinguishes classifier traffic from ordinary traffic anywhere in the codebase** (proxy, OTLP adapter, or Claude plugin) — any AC2 "record in codemie-code" implementation starts from zero on request classification, with only a system-prompt/model/body-shape heuristic to go on, none of it currently captured or tested (see Existing Implementations, "tell apart a classifier request").
- **Two unrelated concepts share the word "classifier"** in this codebase: the router/Switchyard model-tier classifier (`classifierCostUSD`, header-injected, already billed/tracked) and Claude Code's own client-side auto-mode permission classifier (this story's subject, untracked). A spec or reviewer skimming `classifierCostUSD` code could mistake it for already solving this story — it does not (see Existing Implementations, second purpose block).
- **The OTLP spool/forwarder pipeline has no entry point from inside the proxy daemon process** — only from short-lived `codemie hook` CLI invocations (`docs/ARCHITECTURE-OTLP-PLUGIN.md` §2). "Record in codemie-code" therefore needs either a new daemon-internal spool-write path or a scheme to emit a synthetic hook event, neither of which exists; this is a structural gap, not just missing glue code.
- **Zero test coverage of the `AUTO_MODE_SERVER_UNSUPPORTED_PROVIDERS`/`CLAUDE_CODE_AUTO_MODE_SERVER` branch today** — AC5's non-regression tests have no existing baseline test to extend; they must be written from scratch (pattern available in `claude.plugin.tool-search.test.ts`).
- **Backend support for a non-`api_request` usage event type is unconfirmed from this repository** (story's own Q1) — committing to AC2 "record in codemie-code" and AC3/AC4 without backend confirmation risks building a CLI-side marker the backend cannot yet dedupe/price correctly.
- **The `safeguards`/`safeguard_results` gateway-support claim (AC1's "can server review be enabled for `ai-run-sso`") is unverified from this repository** — it depends on LiteLLM version and `bedrock_converse` behavior outside this codebase; the spec needs either a live capture or the linked Anthropic doc, not source-code confirmation, to close this AC1 sub-item.
- **The $2.55/session-level cost comparison in AC1 is production data, not derivable from source** — this research could not confirm or refute the magnitude; it is a measurement task for the spec phase, not a code-research gap.

---

## 7. Summary for Complexity Assessment

The investigation touches three layers: the Claude agent plugin's `beforeRun` lifecycle hook (`claude.plugin.ts`, one well-isolated, well-commented constant/branch with zero current test coverage), the SSO local proxy's plugin pipeline (`src/providers/plugins/sso/proxy/plugins/`, ~20 existing plugins with clear precedents for reading request/response JSON bodies in both buffered and streaming form, but none that currently classify request *intent* or emit a new analytics record from a response body), and, conditionally, the OTLP hook/spool/forwarder pipeline (`src/agents/plugins/claude-code-otlp/`, `otlp.plugin.ts`, `otlp-spool/`) — a large, heavily-documented, already agent-agnostic system with no existing entry point from inside the long-lived proxy daemon process itself.

Technical novelty is concentrated in one question the spec, not this research, must answer: how to reliably tell a classifier `/v1/messages` call apart from an ordinary one using only what the proxy already sees (model name, system prompt, body shape) — nothing in the current codebase does this today, and no test exercises it. A second real novelty is the write path: if AC2 picks "record in codemie-code," the proxy daemon needs a new way to reach the spool/backend that doesn't go through the existing hook-CLI entry point, since that pipeline is architected for short-lived `codemie hook` invocations, not the daemon process. The alternative AC2 options (backend attribution, or documentation-only) avoid both novelties entirely but move the work (and the test/implementation surface) outside this repository.

Test coverage posture is mixed: strong precedent exists for testing `beforeRun` env-gating (`claude.plugin.tool-search.test.ts`) and for testing proxy plugins that read/rewrite bodies (`routing-header-injector.plugin.test.ts`, `claude-request-normalizer.plugin.test.ts`), but zero coverage exists today for the specific branch this story's AC5 must protect, and zero coverage exists for the "read a response's usage block to emit a telemetry record" behavior this story's AC3/AC4 would introduce if "record in codemie-code" is chosen. The main risk is building a CLI-side solution without backend confirmation that it has a place to land (Q1) — a risk this research surfaces but cannot resolve from source code alone.

---

## 8. External References

- `story.md` at this run_dir (`docs/superpowers/tasks/2026-12-10-spend-reconciliation-otlp-model-name/story.md`) — read in full; its AC1-AC6, Decisions D1/D2, Out-of-Scope NG1-NG5 and Open Questions Q1/Q2 are the basis for the "Task Statements Checked Against the Code" section above. Resolved and read.
- Parent story referenced in `story.md`'s frontmatter (`../../../../control-plane/docs/superpowers/tasks/2026-12-10-spend-reconciliation-attribution-fixes/story.md`) — this path is **outside the current repository root** (`codemie-code`); it resolves to a sibling `control-plane` checkout this research environment does not have access to. Not read. It covers Cause A (Control Plane vs. AI Attribution pricing), explicitly out of scope for this story (NG1), so its absence does not affect this analysis.
- `https://code.claude.com/docs/en/auto-mode-classifier-billing` (cited in `claude.plugin.ts:85`) — an external URL, not fetched by this filesystem research. It is the likely source for the `safeguards`/`safeguard_results` gateway-compatibility claims marked "unverified" above.

## Facts Added by Review

Researched for the names the spec relies on, after the analysis above was written. Read like the facts layer; where a line here contradicts one above, this one was read later.

- Type: `ProxyContext.sessionId: string` (`src/providers/plugins/sso/proxy/proxy-types.ts:54`), required, not optional.
- Populated once per proxy context build from `this.config.sessionId || 'unknown'` — `src/providers/plugins/sso/proxy/sso.proxy.ts:439` and `:687` (two build sites, same expression). `config.sessionId` is the CLI/agent launch's own session id (`ProxyConfig.sessionId?: string`, `proxy-types.ts:24`), set once at proxy startup, not derived per-request from a header or the request body. Every request handled by that proxy process therefore carries the same `sessionId` value, literally the string `'unknown'` if the launch never set one.
- Consumers reading it today: `header-injection.plugin.ts:71,138-169` (writes it into `X-CodeMie-Session-ID`/`x-litellm-session-id` request headers via `buildAttributionHeaders`), `logging.plugin.ts` (confirmed present as a consumer by grep; not detailed further here — out of this top-up's named-symbol list).
- Both are plain string fields on the hook-event object, not separately typed exports; they are set together, always to the same value (the verified login email), at `owner-pending-replay.ts:119`:
- Relevance to the task: these two fields are the precedent the spec cites (`spec.md:11`, "already used to stamp `user_email`/`developer_name` onto replayed hook events — `owner-pending-replay.ts:119`") for "the daemon already holds verified JWT identity independent of hook/transcript data." That mechanism exists, but only on the owner-pending-replay path, not inside `copilot-usage-enrichment.ts` — a new classifier-usage plugin wanting JWT-verified identity would need to call the same primitives `owner-pending-replay.ts` uses (`resolveEmailFromCredentials`, credentials from its own `PluginContext`), not inherit it for free from `copilot-usage-enrichment.ts`'s pattern.
- Entry points: `scheduleCopilotUsageEnrichment(agentName, events)` (`:119-137`) — the only exported trigger, called from `otlp.plugin.ts:324` right after a hook batch from `copilot-cli-otlp` is accepted (fire-and-forget, in-process, not a new HTTP endpoint). It filters to `agentName === COPILOT_CLI_OTLP_AGENT` and `event.type === SESSION_END_TYPE` (`'agent.session.end'`), dedupes in-memory via the `scheduled` Set keyed `${sessionId}|${timestamp}`.
- Confirms the spec's claim (`spec.md:21`) that "the spool pipeline has no daemon-internal entry point" (the prior `technical-analysis.md`'s conclusion, §Decisions, "no entry point from inside the proxy daemon process") is incorrect: `scheduleCopilotUsageEnrichment`/`enrichSessionUsage` is exactly such an entry point, running inside `otlp.plugin.ts`'s request handler for the hooks-batch endpoint (itself running in the long-lived daemon process), and it calls `appendSpool` as a plain imported function — not through any hook-CLI or HTTP round-trip.
- `appendSpool(sessionId, stream, data, projectNames?, carriedSince?)` (`:279-359`), signature confirmed exactly as the spec cites (`spec.md:21`, `spool-io.ts:279`): `(sessionId: string, stream: SpoolStream, data: string | Buffer, projectNames?: string[], carriedSince?: number) => Promise<boolean>`.
- For `stream === 'hooks'` with `projectNames` supplied: also runs project-policy bookkeeping (legacy project scan, `decideProject`/`applyProjectDecision`, carried-age tracking for `carriedSince`) before writing bytes — this is the path `owner-pending-replay.ts:121` and `otlp.plugin.ts` (ordinary hook batches) use.
- For other calls (including `copilot-usage-enrichment.ts:102-104`, which passes no `projectNames`): skips the project-policy block and just appends bytes, then ensures a `SessionStatus` exists (creating one if absent) — i.e., calling `appendSpool` without `projectNames` is a valid, lighter-weight mode already exercised by shipped code, not a hypothetical shortcut.
- Returns `false` only in the `carriedSince`-tracking branch when the write is refused (too many open "carried" age segments, or the pending range is not the carried head) — callers must check this and keep the data for retry (`copilot-usage-enrichment.ts` does not pass `carriedSince`, so for it `appendSpool` always returns `true` once the lock section runs without throwing; `owner-pending-replay.ts:122` does check the boolean since it does pass `carriedSince` via... actually it does not pass `carriedSince` either — re-check: `owner-pending-replay.ts:121` calls `appendSpool(entry.session_id, 'hooks', ..., events.flatMap(...), entry.first_at)` — `entry.first_at` is the 5th arg, i.e. `carriedSince`, so it *does* use that branch and does check the returned boolean, `:122`).
- Consumers of `appendSpool`: `owner-pending-replay.ts:121`, `copilot-usage-enrichment.ts:102`, and `otlp.plugin.ts:315` (per the prior `technical-analysis.md`'s citation) for ordinary hook batches — three call sites total found in this repo by the earlier research plus this top-up; no others.
- `src/providers/plugins/sso/proxy/plugins/otlp-spool/copilot-usage-enrichment.ts:58-65`:
- What it checks: it re-reads the session's own already-spooled hook records (via `listHookRecords(sessionId)`, from `otlp-spool/copilot-usage-spool.js`, not itself read in this top-up) and looks for an existing `agent.usage.request` record timestamped at or after the current enrichment attempt's `notBeforeMs` (the triggering `sessionEnd`'s timestamp). This is a **self-check against the same record type the function itself produces**, not a cross-check against `api_request` or any other event — confirming the spec's framing (`spec.md:23`) that this dedup is "self-referential," suited to calls that never have a paired `api_request` by construction.
- Test coverage of this exact function: `copilot-usage-enrichment.test.ts:172-178` ("does not emit twice"), `:198-208` (resumed session's later shutdown is not treated as a duplicate of the earlier one — confirms `notBeforeMs` comparison, not blanket per-session dedup).
- `appendSpool` already supports being called with no `projectNames` argument (a lighter-weight, non-project-policy append) — shown in production use by `copilot-usage-enrichment.ts:102-104`, not merely a theoretical allowed call shape. A new classifier-usage plugin can follow either calling convention (with or without `projectNames`) depending on whether it needs project-policy bookkeeping for its records.
- "the daemon already holds verified JWT identity independent of hook/transcript data — already used to stamp `user_email`/`developer_name` onto replayed hook events (`owner-pending-replay.ts:119`)" — **holds**, exact line and fields confirmed (`owner-pending-replay.ts:119`).
- "Every proxy plugin already receives `context.sessionId` ... on `onRequest`" — **holds**: `ProxyContext.sessionId` is a required field (`proxy-types.ts:54`) passed to every interceptor's `onRequest(context: ProxyContext)`, populated once per proxy launch (`sso.proxy.ts:439,687`).
- "`appendSpool(sessionId, 'hooks', <ndjson>, projectNames?)` (`spool-io.ts:279`)" — **holds**, exact signature and line confirmed.
- "it runs inside the long-lived proxy daemon (not a short-lived `codemie hook` CLI process)" (of `copilot-usage-enrichment.ts`) — **holds**: triggered from `otlp.plugin.ts:324` inside the hooks-batch request handler, itself part of the daemon's HTTP surface (`sso.proxy.ts`/`otlp.plugin.ts`), with no CLI subprocess spawned.
- **`appendSpool`'s call surface**: three existing call sites (`owner-pending-replay.ts:121`, `copilot-usage-enrichment.ts:102`, `otlp.plugin.ts:315`). A new classifier-usage plugin becomes a fourth; none of the existing three would be affected by adding a new caller, since each call only appends its own bytes under its own session lock — no shared in-memory state between callers was found beyond the per-session lock itself.
- **`agent.usage.request` NDJSON records in the hooks spool**: read by `otlp-spool/forwarder.ts` (per the parent `technical-analysis.md`) and, for local dedup, by `alreadyEnriched`'s own `listHookRecords` scan and by `owner-pending-replay.ts`'s `createOrRead`/`recordKey` evidence-record flow (unrelated purpose — session-scope evidence, not usage dedup). A new classifier-marked `agent.usage.request` record (e.g., carrying `is_classifier_call: true`, per `spec.md:45`) would be read by the *same* `alreadyEnriched`-style scan if a future dedup check filters on `type === 'agent.usage.request'` without also checking the marker — i.e., `alreadyEnriched`'s current filter (`type` + `timestamp` only) would treat a classifier-usage record as satisfying "already enriched" for *any* usage-request purpose sharing its session, if reused unmodified for a different producer. This is a real sharp edge for whoever writes the new plugin's own dedup check, not an existing bug (`copilot-usage-enrichment.ts`'s own `alreadyEnriched` is scoped to the Copilot-CLI producer context only, since `scheduleCopilotUsageEnrichment` only fires for `COPILOT_CLI_OTLP_AGENT` batches).
