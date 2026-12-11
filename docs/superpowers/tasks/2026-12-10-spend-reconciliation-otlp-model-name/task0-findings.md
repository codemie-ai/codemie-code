# Task 0 findings — EPMCDME-18309 Cause B

**Run**: 2026-12-11, developer machine, `codemie-claude -p … --permission-mode auto`, provider `ai-run-sso`, Claude Code 2.1.345, main model `claude-sonnet-4-6`.
Capture: `CODEMIE_DEBUG=1` → `logging.plugin.ts` request/response bodies. Raw capture deleted after extraction; daemon restarted without debug.

## (a) Live capture

Test session `c1ddb732-aef5-4472-8b4f-ec4335b1b5c8`: two Bash tool calls.

- The proxy saw **5** `/v1/messages` calls; Claude Code emitted **3** `api_request` events (`query_source: sdk`). The 2 extra calls are the auto-mode classifier, one per tool call. This confirms the Cause B mechanism directly.
- The `tool_decision` events for those tool calls say `decision: accept, source: config`. They don't identify the classifier, so telemetry can't be used to count classifier calls.

**Classifier request (both calls identical in shape):**

| Field | Classifier call | Ordinary call |
|---|---|---|
| `model` | `claude-sonnet-4-6`, **same as the main model** | `claude-sonnet-4-6` |
| `system[1]` text starts | `You are a security monitor for autonomous AI coding agents.` | `You are a Claude agent, built on Anthropic's Claude Agent SDK.` |
| `tools` | absent | 12 tools |
| `max_tokens` | 64 | 32000 |
| `stream` | absent (non-streamed JSON) | `true` |
| `stop_sequences`, `temperature` | present | absent |
| `metadata.user_id` | JSON string with `session_id` = Claude session id, `"fallback_check":1` | JSON string with `session_id` |
| header `x-claude-code-session-id` | Claude session id (`c1ddb732…`) | same |

**Detection signal**: the `system` prompt containing `You are a security monitor for autonomous AI coding agents`, together with no `tools`. **The model name is not a signal**: the classifier used the session's main model. A rule of the form "`model` in allowlist AND `model !== mainModel`" would reject every classifier call in this capture.

**Classifier response (non-streamed JSON):**

- `content[0].text`: `<block>no`, `stop_reason: stop_sequence`.
- `usage`: `input_tokens`, `output_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`, `cache_creation.{ephemeral_5m_input_tokens, ephemeral_1h_input_tokens}`, `service_tier`.
- Observed usage:

  | Call | input | output | cache write (1h) | cache read |
  |---|---|---|---|---|
  | 1st | 107 | 7 | 33,171 | 0 |
  | 2nd | 107 | 7 | 25 | 33,171 |

  The cost is dominated by caching the transcript, so per-call cost is material.
- **Backend route**: `x-litellm-model-name: bedrock/eu.anthropic.claude-sonnet-4-6` appears as a **field in the response body**, where `routing-header-injector.plugin.ts` copies it from the upstream header. It is **not** among the logged downstream response headers.

**`safeguards` / `safeguard_results`**: absent from all requests and responses, so NG3 stays closed.

## (b) Backend costing (code read, codemie-dev)

- A `usage_requests` row with no matching `api_request` becomes a `req_kind = 'transcript'` request in `_cli_requests` (`rollups.py:635–656`), which feeds `cost_daily` and `session_usage`.
- Its `model_name` is the route when `routed_predicate` holds (the route normalises to `model_raw` up to a trailing date), else `model_raw`.
- Unknown fields such as `is_classifier_call` are kept in the row's `attrs` jsonb (`otlp.py:600–623`), not dropped.
- Caveat: transcript-only rows have no OTel `cost_usd`, so they add 0 to `cost_daily.cost_usd`. AI Attribution and Control Plane price from tokens, so their figures include them. Staging confirmation by the backend owner is still required (AC6).

## (c) Session id and `cwd`

- The `x-claude-code-session-id` header equals the hooks spool's session id and every record's `session_id` (checked on `f3644192…` and `c1ddb732…`).
- All 81 hook records of a real session carry `cwd` and all 13 `TEMPLATE_FIELDS`. There was no `session.start` record in the spool.

## New finding: two processes

`codemie-claude` sends **model calls through its own in-process proxy**: a per-launch port, log context = CodeMie session id, `[CodeMieProxy] Stopped` at exit. Its **hooks and OTEL go to the shared daemon** (`ensureOtlpProxy`, `claude.plugin.ts:610`), and the daemon writes the spool under `~/.codemie/proxy/otlp-spool/dest-<hash>/`. So the classifier plugin runs in a different process from the daemon's hooks-batch handler. An in-memory cache filled by `otlp.plugin.ts`'s hooks handler (plan Tasks 2 and 6) is never visible to it.

**Superseded by #956 (ca24ac71, "report sessions through session and background proxies with stored
destinations").** This whole section's premise — hooks/OTEL go to a *shared daemon*, a different process from
the classifier plugin — no longer holds for a session-proxy launch (every `ai-run-sso` SSO launch with a resolved
owner). #956 moved `codemie-claude`'s own hooks/OTEL to that same per-launch proxy process (no daemon is started
for it at all), spooled under `<spool>/<spoolSegment(destination)>/` — a destination segment this plugin's own
process resolves and claims itself (`otlp-intake.ts`'s `inSessionSegment`, extracted as
`session-destination.ts`'s `withSessionSegment`), not a cross-process daemon spool. The daemon-based path this
section describes still exists, but only for: a JWT launch (no hooks/OTEL sent at all — `authMethod === 'jwt'`),
or an SSO launch whose owner never resolved before the proxy started (`analyticsDestination`/`analyticsKey`
deleted, `BaseAgentAdapter.ts:1372-1376`). See the fix-up applied directly to `plan.md`'s Tasks 2-6 below instead
of a further plan revision — the fix landed as code, not a new planning round, since the architecture finding came
after Stage 5 had already completed against the (now-obsolete) daemon premise.

## Plan changes required

1. **Task 1 detection**: system-prompt marker plus no `tools`, with `max_tokens` small and non-streamed as supporting checks. Remove the model-name allowlist and the `model !== mainModel` condition. Test fixtures come from the table above.
2. **Task 5 model**: read `x-litellm-model-name` from the upstream response headers in `onUpstreamResponse` (before downstream stripping), or from the body field that `routing-header-injector` injects. Not `onResponseHeaders`. `model_raw` = requested model.
3. **Tasks 2, 4 and 6, cross-process**: the plugin resolves `cwd` and template fields from the shared on-disk spool (`listHookRecords`, keyed by `x-claude-code-session-id`), with a short-lived per-process cache. Re-resolution of a deferred record is triggered from the plugin's own process (the session's next proxied request, or a bounded timer), not from the daemon's hooks handler.
4. **Write path**: two processes appending to the same `hooks.ndjson` must not interleave. Either deliver the record to the daemon's hooks endpoint (the path `codemie hook` already uses, so a single writer), or confirm that `appendSpool`'s lock is cross-process. The plan must pick one and test it.
5. **SSE handling**: optional. Classifier calls are non-streamed. Keep the buffered-JSON path primary.
