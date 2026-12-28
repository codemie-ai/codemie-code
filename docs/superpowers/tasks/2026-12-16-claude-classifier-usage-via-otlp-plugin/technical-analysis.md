# Technical Research

**Task**: proxy sso analytics otlp-spool hooks usage claude
**Generated**: 2026-12-16
**Research path**: filesystem

---

## 1. Original Context

Story "Count Claude Code Auto-Mode Safety-Check Spend in Session Analytics" (EPMCDME-18309), verbatim text in `docs/stories/2026-12-16-claude-classifier-usage-via-otlp-plugin/story.md`. As passed to this research:

As a delivery manager reading AI spend in CodeMie's AI Attribution tab and Control Plane's AI Attribution, I want the safety-check calls Claude Code makes in auto mode, in sessions launched through the CodeMie CLI with SSO, to count against the session, person and project that made them, so that these figures include spend that CodeMie bills today and the gap to the billed amount narrows for those sessions.

Context: In auto mode, Claude Code makes a separate billed model call for each tool decision (the safety check, or "classifier"). It reports that call in neither its telemetry nor its transcript. The CodeMie proxy that carries the traffic does see it. The per-launch proxy carries both model calls and the session's hook events, and already sends usage rows to analytics once a session has passed the consent and project check. The change extends those mechanisms; no new plugin, no backend change. Points to settle: the session id the proxy sees on a model call must match the id on hook events (not proven in code); the identifier rule for repeat deliveries differs from how the code builds it today; a new response observation would apply to every client unless restricted.

Prerequisite PR1: a captured real auto-mode session must show (a) session id on the safety-check call equals that on hook events, (b) the call matches the detection text, (c) the safety-check model (claude-sonnet-5) has a price in CLI analytics and Control Plane.

Acceptance criteria:
AC1: auto-mode CLI launch with signed-in owner: when the check allows a tool and the turn ends, analytics receives one usage record per safety-check call with the session's next delivery (also resumed sessions), carrying session project and identity, model and token counts (incl. cache reads, 5m and 1h cache writes), and a safety-check marker; reduced sessions redact it like other records.
AC2: denied tool, or turn never ending normally: record delivered on next delivery or when proxy stops; only hard kill may lose it.
AC3: compressed (gzip, br, deflate) response: usage recorded and client receives exactly the same body as today.
AC4: failed call (error status, error body, error mid-stream): nothing recorded.
AC5: untracked launch (token login, owner/consent never accepted, project excluded by filter, collection off): nothing recorded/sent, held data discarded; record discarded for no matching session is logged.
AC6: same call delivered twice counted once.
AC7: proxy never changes safety-check model; title-generation model forcing unchanged.
AC8: session with no safety-check calls: CLI sends identical data to today.
AC9: safety-check record never merged into an ordinary request or takes the telemetry record an incomplete request needs.
AC10: post-release check: token totals rise, Claude Code's reported request count unchanged, priced cost appears, record upstream message id matches billed ledger request.
AC11: CLI regression tests: recognising safety-check call (and not title-generation/ordinary), reading usage from plain/compressed/streamed, skipping failed, stamping identity/project, discarding untracked, stable identifier on duplicate delivery.
AC12: non-safety-check responses from any client (Claude Desktop, VS Code, Copilot through daemon) pass through unchanged, not held or buffered.

Out of scope: backend changes; Control Plane pricing; pre-release spend; changing auto mode or server-side safeguards; native providers, native Claude Code connected directly with OTLP option, token logins, unresolved owner, local-folder analytics daemon; Claude Code in VS Code via daemon; alerting on reworded prompt.

Decisions: fix at CLI by extending existing proxy mechanisms; verify session id and detection text on a captured session before implementation and log records dropped for lack of a matching session; unfinished turns deliver with next delivery or proxy stop; counting each safety-check call as an API call is acceptable.

---

## 2. Codebase Findings

Paths below are under `src/` unless stated. `proxy/` = `providers/plugins/sso/proxy/`, `spool/` = `providers/plugins/sso/proxy/plugins/otlp-spool/`, `cc-otlp/` = `agents/plugins/claude-code-otlp/`.

### Existing Implementations

**Purpose A: report each billed model request of a session to analytics**
- `cc-otlp/transcript/usage-request.ts:92` `parseUsageLine`, `:233` `buildUsageRequestEvent` — one `agent.usage.request` per API response, read from the transcript. Fields: `request_id`, `message_id`, `model_raw`, `model`, `speed`, `inference_geo`, `service_tier`, input/output/cache-read, `cache_creation_5m_tokens`/`1h` (aggregate remainder goes to 5m, `:127-133`), thinking, web search/fetch, `scope_kind/name`, `agent_id/type`, `stop_reason`, `is_api_error`, `git_branch`, `timestamp`. Merge key `requestId||messageId::model` (`:172`); `request_id` is `''` behind the proxy. It cannot see the safety check (not in the transcript, Section 8).
- `cc-otlp/transcript/orchestrator.ts:599-608,728-732,763` — accumulates them per session; summary `api_calls` counts only transcript requests.
- `cc-otlp/transcript/price-meta-attach.ts:44` — puts `price_meta` (CLI rates, `utils/price-meta.ts:49`) on the first usage row that introduces a model; `refreshSummaryPriceMeta` covers only `openRequests` and `priceMetaModels`.
- `agents/plugins/copilot-cli-otlp/copilot-cli-otlp.request-usage.ts:128` `toRow` — same event type from another source; `event_id` = `stableEventId(type, session, requestId)` (`:28`).
- `spool/copilot-usage-enrichment.ts:156` (registered `proxy/plugins/index.ts:62`) — existing daemon-side producer: appends usage rows to the session's `hooks` stream, using a hook event as the template for common fields; checks for duplicates against the spool. Daemon/Copilot only.
- `telemetry/runtime/cowork/cowork-events.ts:383` `stampCoworkEvent` — second daemon-side producer: builds the envelope itself (platform, entrypoint, client version, project, repo), masks, bounds, reduces; `event_id` from `buildClaudeEventId` or a natural key.
- `providers/plugins/sso/proxy/plugins/sso.session-sync.plugin.ts` — separate legacy metrics/conversation sync from transcripts; does not read model responses.

**Purpose B: observe a model call inside the proxy**
- `proxy/sso.proxy.ts:277-416` pipeline: `handleRequest` → `onRequest` → forward → `onUpstreamResponse` → `onResponseHeaders` → per chunk `onResponseChunk` → `onResponseStreamEnd` → `onResponseComplete`. Contract `proxy/plugins/types.ts:95-170`; `clients` restricts request hooks (`sso.proxy.ts:606`), absent = every client; `onProxyStart/Stop` run regardless.
- `proxy/plugins/logging.plugin.ts:137-170` — already copies every chunk of every response and passes it on unchanged, then works after completion (`setImmediate`). It does not decompress (`toString('utf-8')`).
- `proxy/plugins/routing-header-injector.plugin.ts:188-362` — only existing response-body reader that handles `br/gzip/x-gzip/deflate` (`decompressBody`, 16 MB cap) and SSE line framing. Acts only when routing headers are present; then a compressed JSON body is sent on **decompressed**, and SSE chunks may be held (returns `null`, priority 55). Compressed SSE passes untouched.
- `proxy/plugins/session-rejection.ts:46-58` — sync decode by `content-encoding`.
- `proxy/plugins/background-request-normalizer.plugin.ts:74-134` — only existing "recognise a Claude Code background call by system-prompt text" rule (`'sentence-case title'`), rewrites `model` to haiku; `systemPromptText` (`:63`) joins all system blocks. Clients `codemie-claude`, `codemie-copilot`, `claude-desktop`, `vscode-claude-code` (`:86`).

**Purpose C: decide a session is tracked, stamp it, deliver its events**
- `agents/core/BaseAgentAdapter.ts:1270-1284,1365-1408` — SSO launch only: per-launch `analyticsKey` and `analyticsDestination {project, environmentUrl, owner}`; no owner or environment → both deleted (`:1375`); JWT → `CODEMIE_SESSION_ANALYTICS_OFF=jwt`.
- `proxy/plugins/otlp.plugin.ts:81-357` (priority 10) — intake routes `/v1/analytics/*`, tick, sweep, bounded final flush on stop (5 s, `:41`). `proxy/plugins/otlp-intake.ts:205-214,253-383` — claims the session's destination, appends to its `dest-<hash>` segment (`inSessionSegment` + `appendSpool`).
- `spool/spool-io.ts:282` `appendSpool` — binds project from event `codemie_project_name` (conflicting names seal the session) and the sticky `reduction` flag.
- `spool/completeness-gate.ts:57-79` — anything in the `hooks` stream makes a session sendable (`hooks-only-force` after a wait, or at once on final flush if ended); OTEL-only is never sent.
- `spool/tick-processor.ts:78-173,275-375` — evidence/consent/project holds and loss, then `spool/forwarder.ts:629` `forwardSession` (NDJSON hooks to `CLI_ANALYTICS_EVENT_HOOKS`, cursor per stream, at-least-once; `markSessionEnded` on `agent.session.end`).
- `spool/sweep.ts:104-140` — drained sessions are deleted after the ended/abandoned grace.
- `agents/core/OtlpAgentAdapter.ts:610-650` `buildEvent` — hook-time stamping: identity/repo fields (`:699`), agent fields, `schema_version`, `event_id`, mask, truncate, reduce. All of this needs the hook's `cwd`; the proxy core has none.
- Reduction: `OtlpAgentAdapter.ts:584-590` (decision from config dirs, sticky via `agents/core/reduced-session.ts:47,70`), `agents/core/hook-event-keep-list.ts:100` `reduceHookEvent` — numbers/booleans pass; a new string field not on the keep-list becomes `REDACTED:<FIELD>`.

Other touched code: `agents/plugins/claude/claude.plugin.ts:129-143,353-359` (sets `CLAUDE_CODE_AUTO_MODE_SERVER=0` for `ai-run-sso`, so the safety check stays a client-side billed call; `litellm` provider is not in the set), `:660-710` (per-launch `--settings` and hook marker), `cli/commands/hook.ts:1651-1665`, `proxy/plugins/header-injection.plugin.ts:150-179`.

### Decisions Already in the Code

- Two different session ids. `ProxyContext.sessionId` = `config.sessionId` = `CODEMIE_SESSION_ID`, a random UUID per launch (`BaseAgentAdapter.ts:714,1300`; `sso.proxy.ts:436`). The hook/spool `session_id` is Claude Code's own; on model requests it arrives only as header `x-claude-code-session-id` (read at `client-attribution.plugin.ts:50`, `header-injection.plugin.ts:172`).
- `event_id` convention: the backend dedup key is "day + hash(type + session + event_id), first record wins" (`cc-otlp/claude-code-otlp.event-id.ts:11`). For `agent.usage.request` Claude uses a **content hash** of the payload, so a changed row is stored again (`:56`; HMAC when reduced, `:36-41`). Copilot and Cowork use natural-key ids.
- Session-proxy sessions are always tracked (`agents/core/collection-policy.ts:35-39`, `cli/commands/shared/analytics-collection/resolve.ts`; `docs/ARCHITECTURE-PROXY.md` §6.15: "The folder exclusions, `--scope project` and `proxy analytics disable` do not apply to these sessions").
- Consent "no" deletion runs only on the background daemon; "a session proxy's sessions are kept" (`otlp.plugin.ts:286-295`). Evidence sessions can still be held for `work_consent_required` (`spool/classification.ts:111-113`) and lost past retention.
- Hooks-stream presence means "tracked" (`completeness-gate.ts` header; `ARCHITECTURE-PROXY.md` §6.14: never send untracked data without daemon-side filtering).
- Destination is taken from the proxy's own config, never from a request (`otlp-intake.ts:201-213`).
- `onProxyStop` runs in plugin priority order (`sso.proxy.ts:239-243,620`): the OTLP final flush (priority 10) finishes before any later plugin's stop hook. `onResponseComplete` runs after `downstream.end()`.
- Error paths: an upstream stream error goes to `onError` with a **new** context (new `requestId`, empty metadata, `sso.proxy.ts:719-729`), no `onResponseComplete`. A client disconnect breaks the loop and **does** call `onResponseComplete` on a partial body (`:560-563`). An SSE `error` event arrives under HTTP 200.
- Request `accept-encoding` is forwarded unchanged (only `mcp-auth.plugin.ts:671` strips it, on its own route).

### Task Statements Checked Against the Code

| Statement | Result |
|---|---|
| Classifier call is not in the transcript | holds for the captured call (Section 8): its `msg_` id is absent from the session transcript |
| Nor in Claude Code telemetry | unverified; the session's `otel_logs` export for an auto-mode run would settle it |
| Proxy sees the call, and the same proxy gets the hooks | holds for SSO launches with an owner (`BaseAgentAdapter.ts:1365-1381`) |
| Sends usage rows once consent and project check pass | holds as a gate (`tick-processor.ts:304-327`); the rows are built by the hook process, not the proxy |
| PR1(a) session id on the call = hook id | not proven by code (ids differ by design, above); one capture shows header = body `metadata.user_id.session_id` = transcript file name (the id hooks carry). No hook line itself was inspected. Resume/subagent cases not captured |
| PR1(b) detection text | holds for the capture (CLI 2.1.345) and the installed 2.1.348 binary; a later system block, not the first |
| PR1(c) price | CLI: `claude-sonnet-5` is in `utils/litellm/model_prices.json` (source date 2026-12-11). Control Plane: unverified (outside repo) |
| Identifier rule differs from the code | holds (content hash vs natural key, above) |
| Response observation applies to every client unless restricted | holds (`types.ts:35`) |
| No new plugin | unverified as design; existing interceptors keeping `onResponseComplete` are logging only, none records usage |
| AC3 client gets the same body as today | today's behaviour is pass-through except when routing headers trigger the injector |
| AC5 project excluded by filter / collection off → nothing sent | **contradicted** for session-proxy launches: they ignore folder exclusions, scope and `analytics disable` (§6.15) |
| AC5 consent never accepted → held data discarded | partly: held, then lost after retention; the active delete is daemon-only |
| AC5 token login / unresolved owner record nothing | no `analyticsDestination` (`BaseAgentAdapter.ts:1375`); but the OTLP and other plugins still load and tick the spool root in that proxy |
| AC6 counted once | backend rule known only from a code comment; it includes the day |
| AC7 model never changed | today only `background-request-normalizer` (title text) and `claude-request-normalizer.plugin.ts:268` (resolver rewrite) assign `body.model`; the capture went upstream and came back as `claude-sonnet-5` |
| AC9 pairing with telemetry records; AC10 ledger message id | unverified, backend/ledger behaviour; response id observed is `msg_bdrk_…` |

### Consumers of Changed Contracts

- `agent.usage.request` (shared event type): producers `orchestrator.ts:732,1516`, `copilot-cli-otlp.request-usage.ts`, `copilot-cli-otlp.usage.ts`; in-repo readers `price-meta-attach.ts`, keep-list, `spool/copilot-usage-*`, `spool/analytics-folder.ts` (dedup by `event_id`). Backend consumer not in repo.
- Session `hooks` stream: read by `forwarder.ts:416` (only checks `type` for session end), `otlp-reader.ts:250` `proveHookLines` (requires matching `session_id`; `codemie_project_name`, if present, must match), `spool-io.ts` project/reduction scans, `completeness-gate.ts`, `tick-processor.ts:220`, sweep, `copilot-usage-spool.ts`.
- `ProxyInterceptor` pipeline: a new chunk hook runs in priority order; a `null` from the routing injector hides the chunk from later plugins, and its `onResponseStreamEnd` bytes bypass all chunk hooks (`types.ts:130-142`). Clients sharing the proxy: the five daemon clients (`proxy/proxy-clients.ts:13`) and every CLI launch's `clientType`.
- Summary `api_calls`/`price_meta`: derived from transcript state only; a proxy-made row is not reflected there.

### Architecture and Layers Affected

Proxy plugin layer (interceptors, OTLP intake/spool/forwarder), agent core hook pipeline (identity, project, reduction, `event_id`), Claude plugin launcher (auto-mode env, hook marker).

### Integration Points

CodeMie LLM upstream `/v1/messages?beta=true`; CodeMie analytics endpoints (`sso.http-client.ts` `CODEMIE_ENDPOINTS`); local spool and evidence records under `~/.codemie/`; bundled LiteLLM price file.

### Patterns and Conventions

`ProxyPlugin` + `createInterceptor`, registered in `proxy/plugins/index.ts` with priority; `clients` allow-list; hook errors swallowed by `runHook`; spool writes only through `appendSpool` inside `withSpoolSegment` under the session lock; `sanitizeLogArgs` for logs; ES modules with `.js` imports.

---

## 3. Documentation Findings

### Guides and Architecture Docs
- `.ai-run/guides/architecture/architecture.md`, `integration/external-integrations.md`, `testing/testing-patterns.md`, `security/security-practices.md` (names only checked except testing commands).
- `docs/ARCHITECTURE-PROXY.md` §6.14 (allowlist, OTEL-only invariant, who stamps what), §6.15 (session proxy analytics, segments).
- `docs/ARCHITECTURE-OTLP-PLUGIN.md` — adapter/dispatch contract; states `claude-code-otlp` is the only adapter (AGENTS.md lists more).

### Architectural Decisions
- AGENTS.md "OTel (OTLP) Ingestion": a daemon-side producer builds the same events, gives a deterministic `event_id` "that never depends on the wall clock", and reuses the hook path's masking and limits.
- ARCHITECTURE-PROXY §6.14: "the daemon spool only stores the line"; stamping belongs to the hook process.

### Derived Conventions
Daemon-side producers take common fields from spooled hook events or an envelope and reduce via `reduceHookEvent`.

---

## 4. Testing Landscape

### Existing Coverage
- `proxy/plugins/__tests__/`: `otlp.plugin.{hooks,segments,health-status,otel-json,...}`, `otlp-intake`, `logging.plugin`, `routing-header-injector` (compression/SSE), `plugin-order`, `header-injection`, `client-attribution`.
- `proxy/__tests__/sso.proxy.{stream-end,stop,client-gate}.test.ts`.
- `spool/__tests__/` (~45 files: forwarder, gate, sweep, publication, copilot enrichment, consent).
- `cc-otlp/transcript/__tests__/{usage-request,orchestrator}.test.ts`, `claude-code-otlp.event-id.test.ts`, `agents/core/__tests__/{reduced-session,reduction-decision,OtlpAgentAdapter}.test.ts`, `BaseAgentAdapter.test.ts`.
- `tests/integration/proxy-*.test.ts` (header/body contracts, daemon lifecycle).

### Testing Framework and Patterns
Vitest, projects `unit|cli|agent` (`package.json`); dynamic-import mocking (testing-patterns.md). AGENTS.md: write/run tests only on explicit request; AC11 asks for them.

### Coverage Gaps
- No fixture of a safety-check request or response anywhere in `src/` or `tests/`; searched `security monitor`, `safeguard`, `auto_mode`.
- No test of extracting token usage from a proxied response, or of a proxy-side producer in a session proxy.

---

## 5. Configuration and Environment

### Environment Variables
`CODEMIE_SESSION_ANALYTICS_{URL,KEY,OWNER,ENV_URL,OFF,HOOKS}` (launch intake); `CODEMIE_SESSION_ID`; `CODEMIE_PROVIDER`, `CODEMIE_AUTH_METHOD`, `CODEMIE_SYNC_API_URL`, `CODEMIE_URL`; `CLAUDE_CODE_AUTO_MODE_SERVER`; `OTLP_SEND_MAX_ATTEMPTS`, `OTLP_SWEEP_INTERVAL_MINUTES`, `OTLP_ENDED_SESSION_GRACE_MINUTES`, `OTLP_ABANDONED_SESSION_GRACE_MINUTES`.

### Configuration Files
`utils/litellm/model_prices.json` (+ `.source.json`); `agents/plugins/claude/plugin/hooks/hooks.json` (marked `claude-code-otlp --source plugin` entries). Claude versions: supported 2.1.281, minimum 2.1.269 (`claude.plugin.ts:98,110`).

### Feature Flags and Deployment Concerns
Reduction setting (global or per project) applies per session. No toggle specific to this feature found. Ships with the CLI package.

---

## 6. Risk Indicators

- AC5 conflicts with existing behaviour: session-proxy launches are always tracked (§6.15). See Task Statements.
- `context.sessionId` is not the hook session id; only the `x-claude-code-session-id` header matches. One capture, main thread, no resume or subagent.
- The repo's detection precedent matches text anywhere in the joined system prompt; request bodies that merely quote the classifier prompt exist in local logs (agents working on this feature).
- The captured response is non-streaming JSON with `<severity>` output; the 2.1.348 binary also holds a two-stage `<block>` form, fast and stage-2 variants. These shapes were not captured.
- Upstream compression: `accept-encoding` is forwarded; local logs show 60 `gzip` and 1 `br` upstream values, though the captured classifier response had none.
- Speculative: a record appended to the `hooks` stream for a session with no hook events would make it look tracked to the gate and be sent; "no matching session" has no existing single test (destination record is also claimed by OTLP-only posts).
- Speculative: a record arriving after the final flush (stop hook order), after a sweep, or with no `codemie_project_name` waits for a later proxy of the same owner/environment or falls to the unbound/loss rules.
- Speculative: stamping identity/project/reduction needs hook-time facts the proxy lacks; spooled hook lines are the only in-proxy source and may already be reduced or swept.
- Speculative: a content-hash id changes if any stamped field differs between two deliveries; the backend key also includes the day.
- Backend handling of a new marker field, pairing (AC9) and ledger match (AC10) cannot be checked here.
- `price_meta` is attached only by the transcript producer; a model used only by the proxy row would have no CLI rate meta.
- Installed Claude Code (2.1.348) and the capture (2.1.345) are newer than the supported 2.1.281; detection text on 2.1.269-2.1.281 is unverified.

---

## 7. Summary for Complexity Assessment

The area spans the proxy plugin pipeline (response observation), the OTLP intake/spool/forwarder, and the hook pipeline's stamping, reduction and `event_id` rules, plus their tests. Delivery, gating, segmentation and retry already exist and are shared with all hook events; event type `agent.usage.request` and two daemon-side producers already exist. Nothing today reads token usage from a proxied response, and nothing in a session proxy produces events of its own.

Novelty: first usage record derived from wire traffic in a launch proxy, correlated to a hook session through a request header, over responses that may be compressed or streamed, without changing what the client receives. Test coverage of the surrounding spool and proxy is strong; there is no classifier fixture and no response-usage test.

Key risks: AC5 contradicts the always-tracked session-proxy rule; stamping data lives in the hook process, not the proxy; idempotency and pairing depend on backend behaviour not in this repo; detection rests on prompt text of an external tool (confirmed on one captured call).

---

## 8. External References

- **Captured auto-mode safety-check call** (not named by the task; found for PR1): `~/.codemie/logs/debug-2026-12-11.log`, request at line 199503 (08:42:02Z), `requestId 4acbc902-eb75-440b-b886-00cadd8ab77b`. Only one classifier request body found in the logs of 12-11..16. It contains real session content: not copied into the repo; a log may be rotated away.
  - Request: `POST /v1/messages?beta=true`, client `codemie-claude`; `model: claude-sonnet-5`, `max_tokens: 64`, `thinking: {type: disabled}`, no `tools`, `stop_sequences` or `stream` key; `system[0]` = `x-anthropic-billing-header: cc_version=2.1.345.0a0; cc_entrypoint=sdk-cli;`, next block starts `You are a security monitor for autonomous AI coding agents.\n\n## Context`.
  - Ids: header `x-claude-code-session-id` = `metadata.user_id.session_id` = `f9cb2b46-f66f-4ccc-88fa-656388ff678b` = transcript `~/.claude/projects/-Users-alex95-Documents-work-codemie-code/<id>.jsonl` (`permissionMode: auto`); CodeMie session id was `b1868df5-…`.
  - Response: 200, `application/json`, 646 bytes, not streamed; `id msg_bdrk_…`, `model claude-sonnet-5`, `stop_reason end_turn`, text `<severity>2</severity>`; usage `input_tokens 214`, `cache_creation_input_tokens 116` (`ephemeral_1h 116`, `5m 0`), `cache_read_input_tokens 55316`, `output_tokens 11`.
- **Claude Code binary** `~/.local/share/claude/versions/2.1.348`: detection sentence present (UTF-16LE); strings `xml_s1`, `xml_s2`, `<transcript>`, `Blocked by fast classifier`.
- **Control Plane price, backend dedup/pairing, spend ledger**: outside this repository; unresolved.
- Earlier documents about this task were not opened. While scanning debug logs for captures, a short line quoting an earlier design of the detection rule appeared in search output (12-15/12-16 logs); it was not used.

## Facts Added by Review

Researched for the names the spec relies on, after the analysis above was written. Read like the facts layer; where a line here contradicts one above, this one was read later.

- Hook batch write (`plugins/otlp-intake.ts:253-383`): one session per batch, events without `session_id` dropped, mixed ids rejected; each event becomes an `OtlpHookSpoolData` line appended with `appendSpool(sessionId, 'hooks', ...)`, with `skipHooksWrite` / `afterHooksWrite` lifecycle callbacks. The spool key is the hook event's `session_id`.
- `sso.proxy.ts:240-245` awaits every `onProxyStop`, one after another in priority order, before the server closes.
- `sso.proxy.ts:306-327`: a `handleRequest` returning `true` skips the whole forward pipeline for that request.
- Plugin order is by priority (`plugins/registry.ts:66-80`).
- "The CLI already runs a per-launch proxy that carries both the model calls and the session's hook events" (story) - holds for SSO launches: `src/agents/core/BaseAgentAdapter.ts:1270-1287` sets the per-launch key and destination only then.
