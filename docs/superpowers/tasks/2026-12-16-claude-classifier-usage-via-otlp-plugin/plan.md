# Safety-Check Usage in Session Analytics Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development or superpowers:executing-plans.

**Goal:** Count Claude Code auto-mode safety-check calls in the session's analytics.

**Architecture:** The existing OTLP interceptor copies recognised responses, holds usage in memory per Claude session, and appends `agent.usage.request` rows from `beforeSessionTicks` once a stamped hook line is spooled.

**Spec:** `spec.md` beside this file (read it, and `technical-analysis.md`).

## Precondition: live run (spec, "Required before plan approval")

Claude Code 2.1.281 in auto mode through an SSO session proxy with debug logging: a tool check, then `--resume` and another. It happens outside this plan's tasks.

**Status: RUN on 2026-12-17, both required checks passed, non-interactive mode only.**

| Result | Value |
|---|---|
| Date run | 2026-12-17 |
| Recognised by the rule (yes/no) | yes |
| Shape (streamed or not; two-stage or not) | not streamed; one call per tool decision seen |
| Header id == hook `session_id` in the resumed session (yes/no) | yes |

- Claude Code 2.1.281, SSO session proxy, auto mode, NON-INTERACTIVE (`cc_entrypoint=sdk-cli`, not the interactive TUI). Session `b1bcced2`, one new run and one `--resume` run, one safety-check call each, main thread.
- Recognised: yes. A system block (after the billing header block) starts "You are a security monitor for autonomous AI coding agents."; no tools in the request.
- Shape: non-streamed `application/json`; `max_tokens` 64; answer `<block>no`, `stop_reason` `stop_sequence`. Only one call per tool decision was seen (the prompt mentions a stage 2; no second call observed since nothing was blocked).
- Header `x-claude-code-session-id` (logged as `cliSessionId`) = `metadata.user_id` `session_id` = hook-event `session_id` on all 23 spooled hook lines, in both the new and the resumed run: yes.
- Observed model `claude-sonnet-4-6` (backend header `bedrock/eu.anthropic.claude-sonnet-4-6`), not `claude-sonnet-5`; first call usage: input 107, output 7, 1h cache write 36783.
- Observation: the resumed run spooled no `agent.session.start` event; other hook events were spooled.
- Not covered: helper-agent check, interactive mode, streamed or blocked (stage 2) shapes.

**Handoff:** the spec's "Required before release" checks 1-5 still apply after implementation.

## Global Constraints

- Never alter the request, its model, or the response bytes; hold or delay no chunk. Other responses are not copied.
- No new proxy plugin, `price_meta`, durable store, backend change or second identity resolution.
- Only session proxies (`config.analyticsDestination`) record; the background daemon records nothing.
- Logs carry reason, request id or session id only, never content.
- Caps: 1 MiB collected, 1 MiB decoded, 500 held records per session, 2000 overall.
- Fixtures are written fresh; copy nothing from debug logs.
- Tests: `npx vitest run --project unit <file>`; see each fail before implementing.
- Do not commit unless the user asks; then follow the repository convention.

## Known risk, not fixed here

An OTel request with no matching usage row can flip from `otel_only` to `service` when `rk.plugin` is set (backend rollups).

## Review Focus

1. Tick runs before the session has a stamped hook line: rows stay held (Task 2).
2. Periodic and final tick overlap: each row written once (Task 2).
3. Spool append fails: rows stay held for the next tick (Task 2).
4. Prompt sentence quoted in `messages` or mid-block: not recognised (Task 1).
5. Client disconnects mid-stream: nothing recorded (Task 1).

---

### Task 1: Recognise the call and read its usage

**Files:**
- Create: `src/providers/plugins/sso/proxy/plugins/decode-body.ts`
- Create: `src/providers/plugins/sso/proxy/plugins/otlp-spool/classifier-response.ts`
- Modify: `src/providers/plugins/sso/proxy/plugins/routing-header-injector.plugin.ts:342-351`
- Modify: `src/providers/plugins/sso/proxy/plugins/background-request-normalizer.plugin.ts:76-82`
- Test: `src/providers/plugins/sso/proxy/plugins/__tests__/classifier-response.test.ts`

**Interfaces (produces):**

```ts
decodeBody(encoding: string, body: Buffer, maxOutputLength: number): Promise<Buffer>
isSafetyCheckBody(body: Record<string, unknown>): boolean
interface SafetyCheckUsage { messageId: string; model: string; stopReason: string; usage: Record<string, unknown>; backendModel?: string }
parseSafetyCheckResponse(body: Buffer, contentType: string): SafetyCheckUsage | { rejected: 'failed' | 'no_message_id' }
```

`model` is the body's model. `backendModel` is left unset by the parser; Task 3 fills it from the response header.

- [ ] **Step 1: Failing tests**
  - Recognised: any `system` block (or string `system`) *starts with* `You are a security monitor for autonomous AI coding agents.` and `tools` is absent or empty. Use a fixture whose first block is a billing header.
  - Not recognised: sentence mid-block or only in `messages`; non-empty `tools`; title-generation and ordinary bodies.
  - JSON `type: message` and SSE (`message_start`, `message_delta`, `message_stop`) give the same usage, including the `cache_creation` 5m/1h split.
  - `failed`: error body, SSE `error` event, truncated JSON, SSE without `message_stop`. Missing id: `no_message_id`.
  - `decodeBody`: `gzip`, `x-gzip`, `br`, `deflate` and plain round-trip; output over the limit rejects.
  - Normalizer leaves `model` unchanged for a safety-check body that also contains `sentence-case title` (AC7).
- [ ] **Step 2: Implement.** Move `decompressBody` into `decode-body.ts`, keeping `x-gzip` decoded as gzip (the injector's `DECODABLE_ENCODINGS`, line 59); the injector passes its existing 16 MB limit. An empty or `identity` encoding returns the input; an unknown one rejects. The title-gen rule returns false when `isSafetyCheckBody(body)`.
- [ ] **Step 3: Run** the new test plus the `routing-header-injector` tests; all pass.

Test-first: yes — `classifier-response.test.ts` fails because the modules do not exist.

### Task 2: Hold usage and write the rows

**Files:**
- Create: `src/providers/plugins/sso/proxy/plugins/otlp-spool/classifier-usage.ts`
- Modify: `src/agents/plugins/claude-code-otlp/claude-code-otlp.event-id.ts`
- Modify: `src/providers/plugins/sso/proxy/plugins/otlp-spool/owner-pending-replay.ts`
- Test: `src/providers/plugins/sso/proxy/plugins/__tests__/classifier-usage.test.ts`

**Interfaces:**
- Consumes: `SafetyCheckUsage`.
- Produces:

```ts
buildClassifierEventId(sessionId: string, messageId: string): string // agent.usage.request:<session>:classifier:<message>
hasHeldOwnerBatch(sessionId: string): Promise<boolean>
createClassifierUsageStore(options: { ownSegment: () => string | undefined }): ClassifierUsageStore
interface ClassifierUsageStore {
  hold(sessionId: string, usage: SafetyCheckUsage, observedAt: string): void;
  track(work: Promise<void>): void;
  flush(sessionIds: readonly string[]): Promise<void>;
  settle(): Promise<void>; // tracked work and running flushes
  discard(): Promise<void>; // at stop: log and drop what is left
}
```

- [ ] **Step 1: Failing tests** against a temporary spool.
  - No write outside `withSpoolSegment(ownSegment)`, at the spool root, or for ids not held.
  - No write until a hook line with `schema_version` and `platform` is spooled; then one row in that segment.
  - Row: `is_classifier_call: true`, upstream `message_id`, token fields, `stop_reason` (`end_turn` when empty), `agent_id: ''`, `timestamp` = `observedAt`, every `TEMPLATE_FIELDS` value from the newest stamped line.
  - With `backendModel`, the row's `model` is that value and `model_raw` the body's model; without it, both are the body's model.
  - Reduced session (line stamp or status): row is reduced, keeping `event_id`, `message_id`, marker and counts.
  - Same message twice gives one `event_id`, independent of time.
  - Overlapping flushes write once; a failed append keeps the rows.
  - Caps drop and log.
  - `discard` logs `hook_events_held`, `no_hook_events`, `write_failed` (an append threw) or otherwise `no_forwarding_login`.
- [ ] **Step 2: Implement.**
  - Row: serialise `{timestamp, message: {id, model, stop_reason, usage, 'x-litellm-model-name': backendModel}}` through `parseUsageLine(line, 'main', '', '', '')`, then `buildUsageRequestEvent`; reuse both, as they own the cache-tier split and model resolution.
  - Common fields: the shared `TEMPLATE_FIELDS` import; lines from `listHookRecords`.
  - Reduction and append: follow `flushDeferredUsage` in `copilot-usage-enrichment.ts:127-144`, with `agentName: 'claude-code-otlp'`.
  - Take rows out of memory before the async append; put them back if it throws.
  - `discard` reads the spool inside `withSpoolSegment(ownSegment())`.
- [ ] **Step 3: Run** the test; it passes.

Test-first: yes — `classifier-usage.test.ts` fails because the store does not exist.

### Task 3: Wire into the OTLP interceptor

**Files:**
- Modify: `src/providers/plugins/sso/proxy/plugins/otlp.plugin.ts:81-215`
- Modify: `docs/ARCHITECTURE-PROXY.md` (§6.15)
- Test: `src/providers/plugins/sso/proxy/plugins/__tests__/otlp.plugin.classifier.test.ts`

**Interfaces:** consumes Tasks 1 and 2.

- [ ] **Step 1: Failing tests**, driving the interceptor hooks (setup as in `otlp.plugin.segments.test.ts`).
  - Plain, gzip and streamed responses each yield one row after the next tick, and one arrives on the final tick of `onProxyStop`; chunks are returned identical.
  - With an `x-litellm-model-name` response header, JSON and SSE rows both carry it as `model`, and `model_raw` comes from the body.
  - Nothing recorded: daemon config, no `analyticsDestination` (token login, unresolved owner), non-2xx, partial body, missing or unsafe session header (logs reason and request id), ordinary request.
  - A session with no safety checks spools byte-identical data.
  - Copilot's `beforeSessionTicks` still receives exactly one argument, on root and segment calls; `skipAppend` result is unchanged.
  - Stop without a forwarding login discards and logs.
- [ ] **Step 2: Implement.**
  - When `config.analyticsDestination` is set, the constructor creates the store (`ownSegment: () => this.segment`) and composes it with the injected lifecycle: base `beforeSessionTicks(ids)` then `flush(ids)`; `skipAppend` and `afterBatchAccepted` delegate; `pendingWork` awaits base and `settle()`.
  - `onRequest`: `POST` with path `/v1/messages`; check the body buffer contains the sentence before `JSON.parse`; then `isSafetyCheckBody` and `isSafeSessionId(headers['x-claude-code-session-id'])`; mark `context.metadata`.
  - `onResponseChunk`: for marked requests copy the chunk up to the cap; always return the same chunk. Do not add a plugin `clients` list (it would block hook intake).
  - `onResponseComplete`: 2xx only; decode using `metadata.headers` (the routing injector may have removed `content-encoding`), parse, set `backendModel` from `metadata.headers['x-litellm-model-name']`, `hold` with the current ISO time; wrap in `track`. Never throw. The header is needed because the routing injector (priority 55) adds it to SSE after this interceptor (priority 10) has copied the chunk.
  - `onProxyStop`: call `discard()` after the bounded final flush.
  - §6.15: two or three sentences on proxy-recorded safety-check rows and when they are lost.
- [ ] **Step 3: Run** the new test and all `otlp.plugin.*` tests; all pass.

Test-first: yes — `otlp.plugin.classifier.test.ts` finds no classifier row after a tick.
