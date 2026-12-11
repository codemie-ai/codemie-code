# Auto-Mode Classifier Spend Attribution (Cause B) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Record `ai-run-sso`'s billed-but-untracked Claude Code auto-mode classifier calls as `agent.usage.request` analytics events, so AI Attribution stops undercounting spend CodeMie Insights already bills.

**Architecture:** Task 0 was executed against live traffic (findings: `task0-findings.md`, read in full before touching Tasks 1-6) and passed — AC3-AC5 proceed, with three corrections to the original design:

1. **Detection is by system-prompt content, not model name.** The classifier runs on the session's own main model, so a model-name rule can never tell the two apart.
2. **The new plugin runs inside Claude Code's own per-launch proxy process — a different OS process from the shared daemon** that owns the hooks spool and its hooks-batch handler (`otlp.plugin.ts`). An in-memory cache the daemon populates is invisible to the plugin. `cwd`/template-field resolution instead reads the shared on-disk hooks spool directly from the plugin's own process (`listHookRecords`), backed by a short-lived per-process cache, never fed by the daemon.
3. **The finished classifier usage record is delivered to the daemon over its existing hooks-ingestion HTTP endpoint** (`forwardOtlpEventsToSpool`, `src/agents/plugins/utils.ts:17` — the same path `codemie hook` CLI invocations already use), never written to the spool file directly from the plugin's own process. This avoids an unsynchronized cross-process write to the same `<session>.hooks.ndjson` file; the only process that ever appends bytes to that file is the daemon, exactly as before.

A new SSO proxy plugin (`claude-classifier-usage.plugin.ts`) detects a classifier call on `onRequest` via the system-prompt signal, reads the response's resolved model (`x-litellm-model-name`, read in `onUpstreamResponse`) and usage (`onUpstreamResponse`/`onResponseChunk`; SSE: latest value per field, never summed), resolves `cwd`/identity/project template fields from the on-disk spool with the per-process cache, checks the existing Claude analytics consent gate fresh on every request, defers (never fails closed immediately) when `cwd` isn't yet resolvable — retried on the session's own next proxied request — and, if tracked, fire-and-forget finalizes the record from an `onResponseComplete`-style hook, delivering it via `forwardOtlpEventsToSpool`. Detection, session-field resolution, event building/dedup and the pending queue are each a separate, independently testable module; the plugin file only wires them to the proxy's interceptor hooks.

**Tech Stack:** TypeScript, Vitest, existing SSO proxy plugin pipeline (`src/providers/plugins/sso/proxy/plugins/`), existing OTLP spool (`otlp-spool/`).

**Spec:** `docs/superpowers/tasks/2026-12-10-spend-reconciliation-otlp-model-name/spec.md` (read alongside this plan). **Findings:** `docs/superpowers/tasks/2026-12-10-spend-reconciliation-otlp-model-name/task0-findings.md` (Task 0's real-traffic results, cited throughout Tasks 1-6).

**Commit per task using the repository's existing convention.**

## Global Constraints

- Session key for the `cwd` lookup and the emitted record is the per-request `x-claude-code-session-id` header value (`header-injection.plugin.ts:150`) — never `context.sessionId` (`sso.proxy.ts:439`, the proxy's own launch id). The classifier request's `metadata.user_id` JSON also carries the same `session_id` as a backup correlation source if this header is ever absent (task0-findings.md (c)) — documented, not wired, since the header is confirmed reliable.
- `evaluateClaudeAnalyticsGate(cwd)` (`claude-code-otlp.gate.ts:24`) is evaluated fresh at emission time, never cached — only the on-disk hook-record lookup feeding `cwd`/template fields is cached (Task 2), and only for a short, per-process TTL, not the gate call itself.
- `cwd`/template-field resolution reads the shared on-disk hooks spool directly from the plugin's own process (`listHookRecords`, Task 2), backed by a short-lived per-process cache — never from an in-memory cache fed by the daemon's hooks-batch handler. The plugin and the daemon are different OS processes; a cache the daemon populates is never visible to the plugin (task0-findings.md, "two processes").
- A pending entry whose `cwd` never resolves is retried on the session's own next proxied request (Task 5's `onRequest`, for any request in that session, not only classifier ones) and dropped (fail-closed) once the on-disk spool shows the session's `agent.session.end` record, or once it has been pending longer than Task 4's bounded max-wait — never retried via the daemon.
- Dedup filters on `is_classifier_call === true` plus a per-call id — never bare `type === 'agent.usage.request'` (would wrongly match an ordinary unmarked record sharing the session).
- The finished record is delivered via `forwardOtlpEventsToSpool([event], CLAUDE_CODE_OTLP_AGENT_NAME)` (`src/agents/plugins/utils.ts:17`) — the same daemon-HTTP path `codemie hook` CLI invocations already use — **never** via a direct `appendSpool` call from this plugin's own process. That process is not the daemon; an unsynchronized write from two processes onto the same `<session>.hooks.ndjson` file must never happen (task0-findings.md, "two processes" / "write path").
- The whole finalize step — building the record and delivering it to the daemon — is fire-and-forget (`void finalizeClassifierUsage(...).catch(...)`), triggered from an `onResponseComplete`-style hook, never awaited before (or delaying) the upstream response reaching the client.
- The emitted record's `model` is the response's `x-litellm-model-name` header, read in `onUpstreamResponse` **before** any downstream header stripping — never in `onRequest`, and never via a separate `onResponseHeaders`-style hook (task0-findings.md: the header was not among the logged downstream response headers in the real capture; a body-field fallback, the same field `routing-header-injector.plugin.ts` injects, applies once the JSON body is buffered). `model_raw` is the originally-requested model from the request body, matching the existing `model`/`model_raw` distinction in `usage-request.ts:105,239-240`.
- SSE usage fields are read as the latest value seen per field across chunks, never accumulated/summed — usage deltas in Claude's SSE stream are cumulative snapshots, not increments to add.
- A classifier call whose stream is cut off or errors before usage is complete emits no record and leaves no leftover per-request or per-session pending state.
- No change to `AUTO_MODE_SERVER_UNSUPPORTED_PROVIDERS`'s membership or to `CLAUDE_CODE_AUTO_MODE_SERVER`'s default (NG3) — only new test coverage of the existing branch.
- No backfill of pre-fix classifier spend (NG2), no OTLP-fallback date-tag model-name normalization (NG4), no UI changes (NG5).
- The provider gate imports `AUTO_MODE_SERVER_UNSUPPORTED_PROVIDERS` from a shared module both `claude.plugin.ts` and the new proxy plugin can import without a cycle — never from `claude.plugin.ts` directly (traced cycle in the prior round; already satisfied, this part is **done and committed** — see Task 5, Step 1) — and never a re-hardcoded `'ai-run-sso'` literal.

## Review Focus

- An SSE classifier call whose stream errors out before `message_stop` — must not emit a record with partial/zero usage, must not leak per-request state in `context.metadata`, and must not call `holdPendingClassifierUsage` with an incomplete event.
- Two SSE chunks each carrying a full `usage` snapshot with different values — the finalized record must reflect the later chunk's values, never the sum of both.
- A request with no `x-claude-code-session-id` header, or one that fails `isSafeSessionId` — detection/emission must be skipped entirely, never spool under an unsafe or empty key.
- Two concurrent classifier calls in the same session (same `sessionId`, different `requestId`) — pending-queue and dedup keys must be `(sessionId, requestId)`, never collapse to one entry per session.
- A provider added to `AUTO_MODE_SERVER_UNSUPPORTED_PROVIDERS` later, other than `ai-run-sso` — the plugin must pick it up with no code change (it imports the set from the shared module), and AC5's non-regression test must keep passing for providers never in the set.
- A reviewer finding this plugin's module imports or calls `appendSpool` (`spool-io.ts`) directly, instead of going through `forwardOtlpEventsToSpool`, is a correctness bug (single-writer safety, task0-findings.md) — not a style preference.
- A classifier call that is the very first proxied request of a session, before any hook record has ever been spooled (confirmed possible in a real session — zero records, including no `session.start`, at the outset) — must defer via `holdPendingClassifierUsage`, never throw or silently drop, and must resolve once a later hook record for that session appears on disk.
- The per-process hook-record cache and pending queue are in-memory only, scoped to the per-launch proxy process's own lifetime — a `listHookRecords` call that returns empty or throws (spool file not yet created) must never throw out of the request path either way.
- A session whose configured main model is itself the same model the classifier uses — an ordinary call on that model must never be misclassified as a classifier call (detection reads the system prompt, never the model name, so this is true by construction — verify the implementation never adds a model comparison back in).

---

### Task 0: Pre-implementation verification gate — executed, findings recorded

**Status: complete.** Run against live traffic by the user (`task0-findings.md`, read in full); findings summarized here for citation by Tasks 1-6. No code in this task; Steps below record the outcome rather than describing further work.

**Test-first: no — this was a live-traffic capture and operational confirmation, not code; there is nothing to TDD.**

- [ ] **Step 1: (a) signal — resolved.** The reliable classifier marker is the `system[1]` text starting `You are a security monitor for autonomous AI coding agents.`, paired with an absent `tools` field (non-streamed, small `max_tokens` are consistent supporting details in the capture, not required separately). **Model name is not a signal**: the classifier used the session's own main model in both captured calls — a `model`-based rule would reject every real classifier call. Confirmed against one classifier and one ordinary sample from the same session; no false positive on the ordinary sample. `safeguards`/`safeguard_results` were absent from all requests/responses captured — NG3 stays closed, no revisit triggered.
- [ ] **Step 2: (b) backend costing — downgraded from blocking to code-read-confirmed.** `codemie-dev`'s `rollups.py:635-656` turns an unpaired `usage_requests` row into `req_kind = 'transcript'`, which feeds `cost_daily`/`session_usage`; `otlp.py:600-623` keeps unknown fields including `is_classifier_call` in the row's `attrs` jsonb, unmodified. The mechanism and the marker are confirmed by code read — proceed to Tasks 1-6 on this basis. Live staging confirmation that a real classifier row lands in `cost_daily` remains an **AC6-time step** (Task 8), not a pre-implementation blocker. Caveat for AC6: transcript-only rows carry no OTel `cost_usd`, so they add $0 to `cost_daily.cost_usd` specifically — AI Attribution and Control Plane price from tokens, so *their* figures do include the classifier spend (see Task 8).
- [ ] **Step 3: (c) session id and `cwd` — confirmed, with a structural correction.** The `x-claude-code-session-id` header equals the hooks spool's own session key (checked on two real sessions) — Task 2/5's session-key design is unchanged. But a real session's spool had **zero** records (not even `session.start`) at points where classifier traffic can occur, and separately, all 81 records of a completed session carried `cwd` despite there being no `session.start` record at all by the time it was inspected. **New structural finding, not anticipated by the original design:** `codemie-claude` routes model calls through its *own per-launch proxy process*, while hooks/OTEL telemetry goes to a *separate, shared daemon process* (`ensureOtlpProxy`, `claude.plugin.ts:610`) that owns the on-disk spool and its hooks-batch handler. The classifier-detecting plugin therefore runs in a different process from that handler — an in-memory cache the daemon populates can never be read by the plugin. Tasks 2, 4 and 6 are revised accordingly below: the plugin reads the shared on-disk spool directly from its own process, with a short per-process cache, and re-resolution of a deferred record is triggered from the plugin's own process (its session's next proxied request), never from the daemon.
- [ ] **Step 4: Outcome — continue to Tasks 1-6.** No stop condition triggered; the document-only fallback is not taken. Task 1's detection changes to system-prompt-based (no model-name rule). Tasks 2/4/6 change to an on-disk, per-process read instead of a daemon-fed in-memory cache. Task 5's write path changes to daemon-HTTP delivery (`forwardOtlpEventsToSpool`) instead of a direct `appendSpool` call, resolving the single-writer concern.
- [ ] **Step 5: Commit** this plan revision and a short note (already present in Tasks 1, 2, 4, 5, 6 below) of the confirmed signal/fields/process topology where each task cites it. No capture code ships (none was added to the repository; the capture was manual, against a running daemon, per `task0-findings.md`'s header).

### Task 1: Classifier detection unit (MOD-2) — revised: system-prompt signal, no model-name rule

**Files:**
- Create: `src/providers/plugins/sso/proxy/plugins/claude-classifier-usage.detection.ts`
- Test: `src/providers/plugins/sso/proxy/plugins/__tests__/claude-classifier-usage.detection.test.ts`

**Interfaces:**
- Produces: `isClassifierRequest(requestBody: Record<string, unknown>): boolean`

**Test-first: yes — `task0-findings.md`'s captured classifier sample (`system[1].text` starting with the security-monitor marker, no `tools` field) is `true`; its captured ordinary sample (`system[1].text` starting "You are a Claude agent, built on Anthropic's Claude Agent SDK.", `tools` present) is `false`; a third, ordinary-shaped sample that happens to use the exact model id the classifier used in the capture (the classifier always runs on the session's own main model, per the finding) is also `false` — proving the detector never needs `model` to tell the two apart.**

- [ ] **Step 1: Write the failing tests** using `task0-findings.md`'s exact captured shapes: the classifier sample → `true`; the ordinary sample → `false`; an ordinary-shaped body whose `model` field equals the classifier sample's `model` (same model id, different body shape — no `tools`-vs-`system` difference changed) → `false`, demonstrating the detector is driven entirely by body shape, never by `model`.
- [ ] **Step 2: Run the tests, confirm they fail** with "not defined".
- [ ] **Step 3: Implement `isClassifierRequest`** as: `requestBody.system` (an array) contains an element whose `text` starts with the marker constant `'You are a security monitor for autonomous AI coding agents.'` (named constant, comment citing EPMCDME-18309 and `task0-findings.md` (a)) **and** `requestBody.tools` is absent or an empty array (the corroborating signal the capture found paired with the marker in both samples). This function never reads `model` or `mainModel`.
- [ ] **Step 4: Run the tests, confirm they pass.**
- [ ] **Step 5: Commit.**

### Task 2: Session hook-record resolution — on-disk read, per-process cache (revised: no longer daemon-fed)

**Files:**
- Create: `src/providers/plugins/sso/proxy/plugins/claude-classifier-usage.cwd.ts`
- Test: `src/providers/plugins/sso/proxy/plugins/__tests__/claude-classifier-usage.cwd.test.ts`

Supersedes the prior design (an in-memory cache fed by the daemon's hooks-batch handler) — `task0-findings.md`'s "two processes" finding established that this plugin and that handler run in different OS processes, so such a cache is never visible to the plugin. This module instead reads the shared on-disk hooks spool directly, from the plugin's own process, via `listHookRecords`, with a short-lived per-process cache solely to avoid re-reading disk on every request for the same session.

**Interfaces:**
- Consumes: `listHookRecords(sessionId: string): Promise<Record<string, unknown>[]>` (`otlp-spool/copilot-usage-spool.ts:6`)
- Produces:
  - `mergeHookRecordFields(events: Record<string, unknown>[]): Record<string, unknown>` — pure. Folds `events` in order into one record: a non-empty string `cwd` field overwrites the result's `cwd`; a non-empty string `new_cwd` field overwrites that same `cwd` field instead (both write the one field — last event carrying either key wins, never merged/averaged/kept-if-older). Independently, merges any `TEMPLATE_FIELDS` (`copilot-cli-otlp.usage.ts:96-99`, exported) key the event carries, last-write-wins. All other fields ignored — this is not a general hook-record store.
  - `resolveSessionHookFields(sessionId: string): Promise<Record<string, unknown> | undefined>` — this process's short-lived cached merge for `sessionId` if still fresh (`CACHE_TTL_MS`, e.g. 2000ms); on a cache miss or stale entry, calls `listHookRecords(sessionId)`, merges via `mergeHookRecordFields`, caches the result (even `undefined` for an empty spool, so a cold session isn't re-hit every request within the TTL window), and returns it.
  - `resolveSessionCwd(sessionId: string): Promise<string | undefined>` — `(await resolveSessionHookFields(sessionId))?.cwd` if it's a non-empty string, else `undefined`.
  - `invalidateSessionHookFieldsCache(sessionId: string): void` — drops this process's cached entry for `sessionId` so the next call forces a fresh disk read; used by Task 4's re-resolution trigger instead of waiting out the TTL.
- Note (documentation only — no implementation required): the classifier request's `metadata.user_id` JSON string also carries the session's `session_id`, available as a backup correlation source if `x-claude-code-session-id` is ever absent (`task0-findings.md` (c)). Not wired here since the header is confirmed reliable.

**Test-first: yes — `mergeHookRecordFields`: a later event's `new_cwd` wins over an earlier event's `cwd`; `TEMPLATE_FIELDS` keys merge last-write-wins; unrelated sessions never affect each other. `resolveSessionHookFields`/`resolveSessionCwd` (mocked `listHookRecords`): an empty array resolves `undefined`, and a second call within the TTL does not call `listHookRecords` again (cache hit); after `invalidateSessionHookFieldsCache`, the next call does call it again even within the TTL window; once the mock is updated to return a record carrying `cwd` and the cache is invalidated, resolution picks up the new value.**

- [ ] **Step 1: Write the failing tests** — pure-merge cases as above, plus: mock `listHookRecords` to return `[]` → `resolveSessionCwd('s1')` → `undefined`; call again immediately → `listHookRecords` called exactly once (cache hit). Call `invalidateSessionHookFieldsCache('s1')`, call again → `listHookRecords` called a second time. Update the mock to return `[{cwd: '/a'}]`, invalidate, call again → `resolveSessionCwd('s1')` → `/a`.
- [ ] **Step 2: Run the tests, confirm they fail.**
- [ ] **Step 3: Implement** over a module-level `Map<string, { fields: Record<string, unknown> | undefined; cachedAt: number }>`; `resolveSessionHookFields` returns a cached entry only while `Date.now() - cachedAt < CACHE_TTL_MS`, else re-reads via `listHookRecords` and re-caches (including re-caching `undefined`).
- [ ] **Step 4: Run the tests, confirm they pass.**
- [ ] **Step 5: Commit.**

### Task 3: Classifier usage event builder + self-referential dedup

**Files:**
- Create: `src/providers/plugins/sso/proxy/plugins/claude-classifier-usage.record.ts`
- Test: `src/providers/plugins/sso/proxy/plugins/__tests__/claude-classifier-usage.record.test.ts`

**Backend alignment (task0-findings.md (b), no interface change):** `model`/`model_raw` on the built event must stay, respectively, the upstream route value and the originally-requested model — already the design below. Confirmed against `codemie-dev`'s `rollups.py`: `model_name` resolves to the route when it normalises to `model_raw` (via `routed_predicate`), else falls back to `model_raw` directly. This is a confirmation, not a change — Task 3's existing `model`/`model_raw` split already satisfies it; recorded here so the two fields are not renamed or collapsed later.

**Interfaces:**
- Consumes: `buildUsageRequestEvent(sessionId, req): Record<string, unknown>` (`transcript/usage-request.ts:233`, already exported); `stableEventId(type, sessionId, discriminator): string` (`copilot-cli-otlp.usage.ts:87`, already exported); `TEMPLATE_FIELDS` (`copilot-cli-otlp.usage.ts:96-99`, already exported); `listHookRecords` (`otlp-spool/copilot-usage-spool.ts:6`); `resolveEmailFromCredentials(credentials): string` (`identity-resolver.ts:39`, already exported)
- Produces:
  - `buildClassifierUsageEvent(input: { sessionId: string; requestId: string; model: string; modelRaw: string; usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheCreation5mTokens: number; cacheCreation1hTokens: number }; stopReason: string; isApiError: boolean; timestamp: string; templateFields: Record<string, unknown> | undefined; fallbackEmail: string }): Record<string, unknown>`
  - `isClassifierUsageRecorded(sessionId: string, requestId: string): Promise<boolean>`

**Test-first: yes — when `templateFields` carries `user_email`/`developer_name`/`identity_source`, those win over `fallbackEmail`; when it does not (or `templateFields` is `undefined`), `fallbackEmail` fills `user_email`/`developer_name` and `identity_source` is `'jwt'`; `model`/`model_raw` on the output equal `input.model`/`input.modelRaw` respectively, never swapped; a session whose only `agent.usage.request` record is an ordinary, unmarked one must make `isClassifierUsageRecorded` return `false` for any `requestId` (AR-5).**

- [ ] **Step 1: Write the failing tests** — `buildClassifierUsageEvent({..., templateFields: {user_email: 'a@b.com', developer_name: 'a@b.com', identity_source: 'jwt', codemie_project_name: 'p', git_branch: 'main', cwd: '/x', schema_version: 2}, fallbackEmail: 'fallback@b.com', ...})` → output's `user_email`/`developer_name`/`identity_source`/`codemie_project_name`/`git_branch`/`cwd`/`schema_version` equal the `templateFields` copies, not `fallbackEmail`. Same call with `templateFields: undefined` → `user_email`/`developer_name` equal `fallbackEmail`, `identity_source: 'jwt'`. `model: 'litellm-backend-id'`, `modelRaw: 'claude-sonnet-5'` → output `model: 'litellm-backend-id'`, `model_raw: 'claude-sonnet-5'`. `is_classifier_call: true` and a deterministic `event_id` (same input twice → same id; a different `requestId` → a different one) always set. `isClassifierUsageRecorded` (mock `listHookRecords`): a session whose records include `{type: 'agent.usage.request', is_classifier_call: true, request_id: 'req_1'}` → `true` for `requestId: 'req_1'`, `false` for `requestId: 'req_2'`; a session whose only `agent.usage.request` record is an ordinary, unmarked one (no `is_classifier_call`) → `false` (the AR-5 case).
- [ ] **Step 2: Run the tests, confirm they fail.**
- [ ] **Step 3: Implement `buildClassifierUsageEvent`** — assemble an `OpenUsageRequest`-shaped object (`transcript/parse-state.ts:17`): `requestId`/`messageId: input.requestId`, `model: input.model`, `modelRaw: input.modelRaw`, `cacheReadTokens`/`cacheCreation5mTokens`/`cacheCreation1hTokens`/`inputTokens`/`outputTokens` from `input.usage`, `stopReason`/`isApiError` passed through, `timestamp: input.timestamp`; neutral defaults for the rest (`speed: ''`, `inferenceGeo: ''`, `serviceTier: ''`, `thinkingTokens: null`, `webSearchRequests: 0`, `webFetchRequests: 0`, `scopeKind: 'main'`, `scopeName: ''`, `agentId: ''`, `agentType: ''`, `gitBranch: ''`). Call `buildUsageRequestEvent(sessionId, that)`. For each key in `TEMPLATE_FIELDS` present in `input.templateFields`, overwrite that key on the result. If none of `user_email`/`developer_name`/`identity_source` came from `templateFields`, set `user_email`/`developer_name: input.fallbackEmail`, `identity_source: 'jwt'` (the `owner-pending-replay.ts:119` precedent, used only as the fallback). Spread `is_classifier_call: true` and `event_id: stableEventId('agent.usage.request', input.sessionId, input.requestId)`.
- [ ] **Step 4: Implement `isClassifierUsageRecorded`** — `listHookRecords(sessionId)`, `.some()` a record where `r.type === 'agent.usage.request' && r.is_classifier_call === true && r.request_id === requestId`.
- [ ] **Step 5: Run the tests, confirm they pass.**
- [ ] **Step 6: Commit.**

### Task 4: Pending-`cwd` queue — revised: re-resolution from the plugin's own process

**Files:**
- Create: `src/providers/plugins/sso/proxy/plugins/claude-classifier-usage.pending.ts`
- Test: `src/providers/plugins/sso/proxy/plugins/__tests__/claude-classifier-usage.pending.test.ts`

In-memory only (the plugin's own per-launch proxy process; if it exits, the whole session is over anyway — the accepted, named risk in spec.md's Open Risks; not persisted to disk).

Supersedes the prior design (re-resolution triggered from the daemon's hooks-batch handler) — that handler runs in a different process and can never see this module's state (`task0-findings.md`, "two processes"). Re-resolution is instead triggered **from the plugin's own process**: on the session's own next proxied request (wired in Task 5), which re-reads the on-disk spool fresh via Task 2. There is no timer in this process either — a bounded wall-clock age, checked whenever a resolution attempt runs, is what eventually gives up if no record ever appears.

**Interfaces:**
- Consumes: `resolveSessionHookFields`, `resolveSessionCwd`, `invalidateSessionHookFieldsCache` (Task 2); `evaluateClaudeAnalyticsGate` (`claude-code-otlp.gate.ts:24`); `isClassifierUsageRecorded`/`buildClassifierUsageEvent` (Task 3); `forwardOtlpEventsToSpool` (`src/agents/plugins/utils.ts:17`); `CLAUDE_CODE_OTLP_AGENT_NAME` (`claude-code-otlp.constants.ts:2`)
- Produces:
  - `holdPendingClassifierUsage(sessionId: string, requestId: string, event: Record<string, unknown>): void` — stores `{ event, heldAt: Date.now() }` keyed by `` `${sessionId}:${requestId}` ``.
  - `hasPendingClassifierUsage(sessionId: string): boolean` — cheap existence check (no disk I/O) so Task 5's `onRequest` only triggers a resolution attempt when there is actually something pending for the session.
  - `resolvePendingClassifierUsageForSession(sessionId: string): Promise<void>` — for every pending entry of this session: `invalidateSessionHookFieldsCache(sessionId)`, then `await resolveSessionHookFields(sessionId)` fresh. If the fetched records include a `type === 'agent.session.end'` record for this session, or the entry's `heldAt` is older than `PENDING_MAX_AGE_MS`, drop it (fail-closed, no record), regardless of whether `cwd` resolved. Else, read `cwd` from the fresh fields: if still absent, leave the entry queued (no action). If present, evaluate the gate fresh; if tracked and not already recorded (`isClassifierUsageRecorded`), call `forwardOtlpEventsToSpool([event], CLAUDE_CODE_OTLP_AGENT_NAME)` and remove the entry; if untracked, drop it (no record).
  - `expirePendingClassifierUsageAtSessionEnd(sessionId: string): void` — drops every pending entry for this session immediately (fail-closed, no record); exported for direct use/testing, in addition to the session-end detection folded into `resolvePendingClassifierUsageForSession` above.

**Test-first: yes — holding an entry while `resolveSessionHookFields` still reports no `cwd` (empty spool) leaves it pending with no `forwardOtlpEventsToSpool` call; the concrete "empty spool at first call, a hook record appears before the next call" case — the same entry resolved once the mock is updated to report a `cwd` and the gate reports tracked — produces exactly one `forwardOtlpEventsToSpool` call and removes the entry; a `tracked: false` gate result drops the entry without a call; an `agent.session.end` record for the session drops a still-unresolved entry without a call; an entry older than `PENDING_MAX_AGE_MS` with no session-end record is dropped without a call; two entries under different `requestId`s for the same session are resolved/expired independently.**

- [ ] **Step 1: Write the failing tests** — hold an entry, mock `resolveSessionHookFields` → `undefined`, call `resolvePendingClassifierUsageForSession` → entry still pending, no `forwardOtlpEventsToSpool` call. Update the mock to return `{ cwd: '/a' }` and the gate to report `tracked: true`, call again → exactly one `forwardOtlpEventsToSpool` call with `[event]`/`CLAUDE_CODE_OTLP_AGENT_NAME`, entry removed; a further call makes no further call. Same setup but the gate reports `tracked: false` → entry dropped, `forwardOtlpEventsToSpool` never called. Mock returns records including `{ type: 'agent.session.end', session_id: sessionId }` with `cwd` still absent → entry dropped, no call. An entry whose `heldAt` is simulated as older than `PENDING_MAX_AGE_MS` (mock `Date.now`), `cwd` still absent, no session-end record → dropped, no call. `expirePendingClassifierUsageAtSessionEnd` on a session with two pending entries → both removed, no call for either. Two entries under different `requestId`s for the same session → each resolved/expired independently.
- [ ] **Step 2: Run the tests, confirm they fail.**
- [ ] **Step 3: Implement** the four functions over a module-level `Map<string, { event: Record<string, unknown>; heldAt: number }>` keyed `` `${sessionId}:${requestId}` ``; `forwardOtlpEventsToSpool` calls are awaited inside `resolvePendingClassifierUsageForSession` itself (that function is always invoked fire-and-forget by its caller, per the Global Constraints' fire-and-forget rule — it does not need to re-wrap internally).
- [ ] **Step 4: Run the tests, confirm they pass.**
- [ ] **Step 5: Commit.**

### Task 5: The `claude-classifier-usage` proxy plugin — revised: on-disk resolution, daemon-HTTP delivery

**Files:**
- Create: `src/agents/plugins/claude/claude-auto-mode-providers.ts` — the single, dependency-light module exporting `AUTO_MODE_SERVER_UNSUPPORTED_PROVIDERS`, with no import of anything under `cli/commands/proxy` or `providers/`. **Done and committed (fd02b62f) — do not re-touch this file or the step below.**
- Modify: `src/agents/plugins/claude/claude.plugin.ts:87` — remove the local `const AUTO_MODE_SERVER_UNSUPPORTED_PROVIDERS = ...` and import it from `claude-auto-mode-providers.ts` instead; no behavior change (AR-4). **Done and committed (fd02b62f) — do not re-touch.**
- Create: `src/providers/plugins/sso/proxy/plugins/claude-classifier-usage.plugin.ts`
- Test: `src/providers/plugins/sso/proxy/plugins/__tests__/claude-classifier-usage.plugin.test.ts`

**Interfaces:**
- Consumes: `isClassifierRequest` (Task 1); `resolveSessionHookFields`/`resolveSessionCwd` (Task 2); `buildClassifierUsageEvent`/`isClassifierUsageRecorded` (Task 3); `holdPendingClassifierUsage`/`hasPendingClassifierUsage`/`resolvePendingClassifierUsageForSession` (Task 4); `AUTO_MODE_SERVER_UNSUPPORTED_PROVIDERS` (from `claude-auto-mode-providers.ts`, already created); `ProxyPlugin`/`ProxyInterceptor`/`PluginContext`/`UpstreamResponseTools` (`types.ts`); `isSafeSessionId` (`agents/core/session-id.js`); `forwardOtlpEventsToSpool` (`src/agents/plugins/utils.ts:17`); `CLAUDE_CODE_OTLP_AGENT_NAME` (`claude-code-otlp.constants.ts:2`); `evaluateClaudeAnalyticsGate` (`claude-code-otlp.gate.ts:24`); `resolveEmailFromCredentials` (`identity-resolver.ts:39`)
- Produces: `export class ClaudeClassifierUsagePlugin implements ProxyPlugin` (`priority = 56`)

**Test-first: yes — a classifier request/response pair (buffered and SSE) must produce exactly one `forwardOtlpEventsToSpool` call carrying `is_classifier_call: true`, `model` equal to the response's `x-litellm-model-name` header and `model_raw` equal to the originally-requested model, and must never call `appendSpool` directly; an ordinary request must produce no call; an SSE stream whose `message_start` chunk sets a full usage snapshot and whose later `message_delta` chunk carries only a subset of fields must finalize with that subset overwritten and every other field kept from `message_start`, never summed and never wiped out; a stream that errors before usage is complete must produce no call and leave no dangling `context.metadata`/pending-queue entry; a request in a session with a pending entry must trigger `resolvePendingClassifierUsageForSession` even when that request itself is not a classifier call.**

- [ ] **Step 1: Write the failing tests** against a constructed interceptor (pattern: `claude-request-normalizer.plugin.test.ts`/`routing-header-injector.plugin.test.ts`) — (a) `createInterceptor` with `config.provider` not in `AUTO_MODE_SERVER_UNSUPPORTED_PROVIDERS` throws `"disabled"` (skip convention). (b) A request body shaped like the classifier sample (Task 1), header `x-claude-code-session-id: 's1'`, a response carrying header `x-litellm-model-name: 'litellm-backend-id'` and a buffered JSON body with `usage`, with `resolveSessionCwd`/gate mocked tracked, `isClassifierUsageRecorded` mocked `false` → exactly one `forwardOtlpEventsToSpool` call (fired from `onResponseComplete`, after the response is already sent) with `[event]`, `CLAUDE_CODE_OTLP_AGENT_NAME`, event has `is_classifier_call: true`, `model: 'litellm-backend-id'`, `model_raw` equal to the requested model — and `appendSpool` is never imported or called by this module. (c) An ordinary-shaped request body → no `forwardOtlpEventsToSpool` call at all, response passed through unchanged. (d) Classifier request, SSE response with a `message_start` chunk carrying a full `usage` snapshot (`input_tokens: 100`, `cache_read_input_tokens: 5`, `cache_creation_input_tokens: 3`, `output_tokens: 10`) followed by a `message_delta` chunk carrying only `usage: { output_tokens: 25 }` → the finalized record's `output_tokens` is `25`, while `input_tokens`/`cache_read_input_tokens`/`cache_creation_input_tokens` remain `100`/`5`/`3` from `message_start` — the partial `message_delta` usage object must never zero out or drop fields it doesn't carry. (e) Classifier request with no `x-claude-code-session-id` header, or one failing `isSafeSessionId` → no detection, no call. (f) SSE response that errors/ends before any `message_stop`-equivalent completion signal → no `forwardOtlpEventsToSpool` call, no `holdPendingClassifierUsage` call. (g) `resolveSessionCwd` mocked to report no `cwd` yet → `holdPendingClassifierUsage` called (spy), no immediate `forwardOtlpEventsToSpool` call. (h) `isClassifierUsageRecorded` mocked `true` for the call's `requestId` → no `forwardOtlpEventsToSpool` call (idempotency). (i) `hasPendingClassifierUsage` mocked `true` for a session, and an unrelated (non-classifier) request arrives for that same session → `onRequest` fire-and-forget calls `resolvePendingClassifierUsageForSession(sessionId)` (spy) — the "next proxied request" re-resolution trigger now living entirely inside this plugin.
- [ ] **Step 2: Run the tests, confirm they fail.**
- [ ] **Step 3: Implement `createInterceptor`** — throw `new Error('claude-classifier-usage disabled: provider not in AUTO_MODE_SERVER_UNSUPPORTED_PROVIDERS')` unless `AUTO_MODE_SERVER_UNSUPPORTED_PROVIDERS.has(context.config.provider ?? '')`.
- [ ] **Step 4: Implement `onRequest`** — parse the JSON body (if `content-type` is `application/json`); set `context.metadata.isClassifierCall = isClassifierRequest(parsedBody)` and, if true, stash `context.metadata.classifierRequestId = context.requestId` and `context.metadata.classifierModelRaw = parsedBody.model`. Independently of that: read the session id header; if `hasPendingClassifierUsage(sessionId)`, fire-and-forget `void resolvePendingClassifierUsageForSession(sessionId).catch((err) => logger.debug(...))` — this runs for *every* request in a session that has a pending entry, not only classifier requests, since this is the only re-resolution trigger left after removing the daemon-side wiring (Task 4/6).
- [ ] **Step 5: Implement `onUpstreamResponse`** — if `!context.metadata.isClassifierCall`, return `response` unchanged. Else first read `context.metadata.classifierModel = response.headers?.['x-litellm-model-name'] ?? context.metadata.classifierModelRaw` — read here, before any downstream header stripping, never in a separate hook (task0-findings.md). For a non-SSE `content-type`: `tools.readBody(response)`, parse JSON, and if the header was absent, fall back to the equivalent field on this parsed body (the field `routing-header-injector.plugin.ts` already injects); stash `usage`/`stop_reason`/`is_api_error`-equivalent fields onto `context.metadata.classifierUsage`, mark `context.metadata.classifierUsageComplete = true`, then `tools.fromBuffer(response, body)` (body unmodified — this plugin never rewrites traffic). For SSE, return `response` unchanged (the header read above already ran) and defer usage extraction to `onResponseChunk`.
- [ ] **Step 6: Implement `onResponseChunk`** — if `!context.metadata.isClassifierCall`, return `chunk` unchanged. Parse `data: ` lines (pattern: `routing-header-injector.plugin.ts:114-158`'s line-splitting, without rewriting bytes): on each `message_start`/`message_delta` event carrying a `usage` object, merge that event's fields into `context.metadata.classifierUsage` **per field** — each field the event explicitly carries overwrites the corresponding accumulated field; a field it does not carry is left untouched (Anthropic's `message_delta` typically carries only `output_tokens`); never replace the whole object wholesale, never sum. On `message_stop`, set `context.metadata.classifierUsageComplete = true`. Always return `chunk` unchanged.
- [ ] **Step 7: Implement `onResponseComplete`** — if `!context.metadata.isClassifierCall` or `!context.metadata.classifierUsageComplete`, return without calling anything. Otherwise fire-and-forget: `void finalizeClassifierUsage(context).catch((err) => logger.debug(...))` — never awaited.
- [ ] **Step 8: Implement `finalizeClassifierUsage(context)`** — read the session id from `context.headers['x-claude-code-session-id']`; if missing or `!isSafeSessionId(sessionId)`, return. If `await isClassifierUsageRecorded(sessionId, context.metadata.classifierRequestId)`, return. Build the event via `buildClassifierUsageEvent` using `context.metadata.classifierModel`/`classifierModelRaw`/`classifierUsage`, `context.requestId`, `templateFields: await resolveSessionHookFields(sessionId)`, `fallbackEmail: resolveEmailFromCredentials(context.credentials ?? null)`, `new Date().toISOString()`. `const cwd = await resolveSessionCwd(sessionId)`: if `undefined`, `holdPendingClassifierUsage(sessionId, context.requestId, event)` and return. Otherwise `const decision = await evaluateClaudeAnalyticsGate(cwd)`; if `!decision.tracked`, return (no record). Else `await forwardOtlpEventsToSpool([event], CLAUDE_CODE_OTLP_AGENT_NAME)` (never `appendSpool`).
- [ ] **Step 9: Run the tests, confirm they pass.**
- [ ] **Step 10: Commit.**

### Task 6: Registration (STR-3) — revised: registration only, no daemon-side wiring

**Files:**
- Modify: `src/providers/plugins/sso/proxy/plugins/index.ts` — import and `registry.register(new ClaudeClassifierUsagePlugin())`.
- Test: a registration assertion (fold into the existing `plugins/index.ts` test suite, or a small dedicated test) that `ClaudeClassifierUsagePlugin` is registered with `priority: 56`.

**Removed from this task (was present in the prior round of this plan):** the modification to `otlp.plugin.ts`'s hooks-batch handler that fed Task 2's cache and triggered Task 4's re-resolution/expiry from the daemon process. `task0-findings.md`'s "two processes" finding established that handler runs in the daemon, a different process from this plugin, so it could never see this plugin's in-memory state — that wiring would have been dead code. The re-resolution trigger now lives entirely inside the plugin's own process (Task 5, Step 4's `onRequest`, and Task 4's own pending-queue module); nothing in `otlp.plugin.ts` changes for this story.

**Interfaces:** none new — this task only registers the class Task 5 already built.

**Test-first: yes — a registry-construction test that `ClaudeClassifierUsagePlugin` is present with `priority: 56`, positioned after `RoutingHeaderInjectorPlugin` (55) and before `SSOSessionSyncPlugin` (100).**

- [ ] **Step 1: Write the failing test.**
- [ ] **Step 2: Run the test, confirm it fails.**
- [ ] **Step 3: Register the plugin** in `index.ts` with `priority = 56` (comment: "after RoutingHeaderInjectorPlugin at 55 — reads the full upstream response body/usage the same way; before SSOSessionSyncPlugin at 100").
- [ ] **Step 4: Run the test, confirm it passes.**
- [ ] **Step 5: Commit.**

### Task 7: AC5 non-regression tests for the auto-mode env gate

**Done and committed (d43b3e87). Not touched by this revision — content unchanged below for reference only.**

**Files:**
- Create: `src/agents/plugins/claude/__tests__/claude.plugin.auto-mode.test.ts` (pattern: `claude.plugin.tool-search.test.ts`)

This branch (`claude.plugin.ts:291-299`) has zero existing coverage; these are new characterization tests pinning current, unchanged behavior — not a fix.

**Test-first: yes — new tests asserting `CLAUDE_CODE_AUTO_MODE_SERVER` is forced to `'0'` for `ai-run-sso` only, and never overridden once already set; they are expected to pass immediately against unchanged code (characterization, not a bugfix).**

- [ ] **Step 1: Write the tests, which are expected to pass immediately against unchanged code** (characterization of an existing branch, not a bugfix) — call `ClaudePluginMetadata.lifecycle.beforeRun(env)` directly: `CODEMIE_PROVIDER: 'ai-run-sso'`, no `CLAUDE_CODE_AUTO_MODE_SERVER` set → result has `CLAUDE_CODE_AUTO_MODE_SERVER: '0'`. `CODEMIE_PROVIDER: 'litellm'` (not in the set) → `CLAUDE_CODE_AUTO_MODE_SERVER` left untouched (`undefined`). `CODEMIE_PROVIDER: 'ai-run-sso'` with `CLAUDE_CODE_AUTO_MODE_SERVER: '1'` already set by the caller → left at `'1'`, not overwritten.
- [ ] **Step 2: Run the tests** and confirm they pass on the first run — a pass here is this task's success condition, not a signal to go fix something.
- [ ] **Step 3: Commit.**

### Task 8: AC4/AC6 verification runbook (not a code task) — revised: AC6 cost_usd caveat added

**This task is a verification/documentation checklist against live production data and a live ticket, not application code — it cannot be written test-first and is not implemented as a failing-test TDD task.** It exists so AC4 and AC6 have an explicit place in the plan instead of being left out as "operational."

**Files:**
- Create: `docs/superpowers/tasks/2026-12-10-spend-reconciliation-otlp-model-name/ac4-ac6-verification.md` — a runbook, not code.

**Test-first: no — AC4 and AC6 are measurements against live billing data and a live ticket comment; there is no repo-local failing test that expresses "the real session's cost matches within 5%" or "the backend ingested a real row."**

- [ ] **Step 1: Write the runbook** covering: **AC4** — once the mechanism (Tasks 0-7) ships, pick a real session with classifier traffic, recompute its classifier spend from the proxy's own extracted token counts and pricing, and compare against that session's LiteLLM-billed classifier cost; record the percentage difference and confirm it is within 5% (this validates the proxy's own extraction/arithmetic only, not backend ingestion). **AC6** — after deployment, coordinate with the codemie-dev/backend owner to confirm at least one real session's new `is_classifier_call`-marked record reached `cost_daily` (the same check Task 0(b) already did by code read; now against live traffic); if confirmed before the EPMCDME-18309 comment is written, state the confirmed figure; if not yet confirmed (e.g. billing-cycle delay), state the fix as shipped with the expected remaining gap framed as a projection pending confirmation next cycle, per spec.md's AC6. **The runbook must state explicitly, in the comment language itself, that transcript-only rows (an unpaired classifier row) carry no OTel `cost_usd` and so add $0 to `cost_daily.cost_usd` — the "source cost" total — while AI Attribution and Control Plane price from tokens and so their reported figures do include the classifier spend** (`task0-findings.md` (b)); the comment must never claim `cost_daily`'s own total reflects the fix, only AI Attribution's and Control Plane's.
- [ ] **Step 2: Execute the runbook's AC4 step** against a real post-deployment session and record the result in the runbook file.
- [ ] **Step 3: Execute the runbook's AC6 step** (coordinate with the backend owner) and post the EPMCDME-18309 ticket comment per the runbook's confirmed-or-projected framing, including the `cost_usd`-vs-token-priced distinction above.
- [ ] **Step 4: Commit** the completed runbook (no application code changes in this task).

---

## Self-Review

**Spec coverage:** Task 0 — executed against live traffic; findings recorded and cited by Tasks 1-6, no stop condition triggered. AC3 (detection, usage extraction, marker, idempotency, consent/`cwd` gating, deferred emission) — Tasks 1-6, revised for the system-prompt signal and the two-process topology. AC5 (non-regression) — Task 7 (done). AC4 (cost recomputation within 5%) and AC6 (post-deployment backend confirmation + ticket comment, now with the `cost_usd`-vs-token-priced caveat) — Task 8. The `is_classifier_call` marker and `claude-code-otlp` agent tagging — Task 3/5. Decisions on session-key, fresh gate evaluation, `cwd`-from-any-record-type, deferred-not-skipped emission, dedup scoped to the marker — Global Constraints plus Tasks 2-4.

**Negative constraints:** NG1 (Control Plane pricing) — no task touches anything outside this repo. NG2 (no backfill) — no task reads or replays pre-fix sessions. NG3 (auto-mode gate stays as-is) — Task 7 only adds tests (done); no task edits `claude.plugin.ts:291-299`'s logic; `safeguards`/`safeguard_results` were confirmed absent in Task 0(a)'s real capture, so no revisit is triggered. NG4 (no OTLP fallback date-tag normalization) — untouched; Task 1's detection module no longer references `model` at all, so there is no date-tag surface to normalize in the first place. NG5 (no UI changes) — none planned. "No double-counting" (AC3) — Task 3's dedup is scoped to `is_classifier_call` plus `request_id`, never bare event type (AR-5). "Never call the gate with an unknown `cwd`" — Task 4/5's deferred-not-immediate emission. "Never accumulate SSE usage fields across chunks" — Task 5 Step 6, dedicated test (Step 1(d)). "Never emit on a broken/interrupted stream, and never leave dangling state" — Task 5 Step 7's `classifierUsageComplete` guard, dedicated test (Step 1(f)). "Never cache the consent gate check itself" — Task 2/4 cache only the on-disk hook-record lookup, with a short TTL; Task 4/5 call `evaluateClaudeAnalyticsGate` fresh every time. "Never write to the hooks spool file from this plugin's own process" (single-writer safety, the central Task-0 finding) — Task 5 delivers only via `forwardOtlpEventsToSpool` to the daemon's existing HTTP endpoint, never `appendSpool`; dedicated test (Step 1(b), (j) in the test list) and a Review Focus item calling out a direct `appendSpool` call as a correctness bug. "Never rely on an in-memory cache the daemon populates" — Task 2 reads the on-disk spool directly from the plugin's own process; Task 6 removes the now-dead `otlp.plugin.ts` wiring from the prior round entirely. "Never prefer JWT email over an available hook-record identity" — Task 3's `fallbackEmail` is used only when `templateFields` carries none of `user_email`/`developer_name`/`identity_source`. "Never re-hardcode the provider set" (AR-4) — Task 5 imports it from the shared module (done, committed). "Never pass a bare string to `appendSpool`'s `projectNames`" (AR-3, prior round) — moot: this plugin no longer calls `appendSpool` at all; the daemon's own existing hooks-ingestion handler (reached via `forwardOtlpEventsToSpool`) applies its normal, single, already-correct project-policy handling to the delivered record, the same as any other hook batch.

---

## Fix-up Addendum (post-#956, applied directly as code, no new planning round)

`main` moved 149 commits ahead of this plan's approval, including #956 ("report sessions through session and
background proxies with stored destinations"). That PR made this plan's Tasks 2-6 premise — hooks/OTEL go through
a *shared daemon*, a different process from this plugin — obsolete for the common case: a session-proxy launch
(every `ai-run-sso` SSO launch whose owner resolved before the proxy started) now runs its own hooks/OTEL inside
the *same* per-launch proxy process this plugin already lives in, spooled under
`<spool>/<spoolSegment(destination)>/`, and starts no daemon at all. See `task0-findings.md`'s "Superseded by
#956" note for the detailed premise correction.

Fixed directly on the branch (see commit history, not a plan revision — the architecture finding came after Stage
5 had already completed against the daemon premise, and the fix is a narrow, mechanical correction of the
delivery/read path, not a new design):

1. **Reads** (Tasks 2, 3): `resolveSessionHookFields`/`resolveSessionCwd`/`isClassifierUsageRecorded` now take an
   optional session-proxy `destination` and read through `withSessionSegment` (extracted from
   `OtlpIntake.inSessionSegment` into `session-destination.ts`, reused rather than duplicated) — the session's own
   segment when the launch carries one, the spool root otherwise (unchanged for a background/pre-#956 launch).
2. **Delivery** (Task 5): a session-proxy launch (`ProxyConfig.analyticsDestination` + `analyticsKey` both
   present) forwards straight to this same proxy's own intake (`forwardOtlpEventsToSpool`'s `destination`/`intake`
   options, which already supported this — the daemon is never read or started for it) instead of the old
   no-opts call, which silently fell back to reading daemon state and found none.
3. **Gate** (Task 4/5): a session-proxy launch calls `evaluateClaudeAnalyticsGate` with `SessionProxyPolicy`
   (`@/agents/core/collection-policy.js`) so its `alwaysTracked()` answers before `cwd` is ever touched — the
   classifier spend is tracked exactly when this same proxy's own main usage write already is, unconditionally.
   No pending-hold on an unresolved `cwd` for this path; the background path (no session-proxy destination) keeps
   the original cwd-gated, pending-hold behavior unchanged.
4. **JWT launch** (`authMethod === 'jwt'`, Behaviour 9 in #956's own plan.md numbering): no hooks/OTEL are sent for
   this launch at all (`TELEMETRY_OFF_ENV`) — `finalizeClassifierUsage` now returns immediately, before any cwd
   lookup, idempotency check, or event build.
5. **Tests**: a non-mocked spool test (`claude-classifier-usage.session-proxy-spool.test.ts`, real files in a temp
   spool root) proves a classifier record forwarded under a session-proxy destination lands in the same segment
   and the same session file as hooks the real intake write path put there, and that `SessionProxyPolicy` tracks a
   cwd an exclusion gate would otherwise reject; the mocked plugin test suite covers the three-way wiring
   (session-proxy / JWT / background) end to end.

**AC6 follow-up, unresolved by this fix-up:** #980 ("price CLI usage from LiteLLM and send `price_meta`") landed
after this plan's Task 0 findings and attaches `price_meta` to the *first* `agent.usage.request` of a normal
transcript-processing pass (`price-meta-attach.ts`) so the backend can price a session without relying on OTel's
own `cost_usd`. This classifier plugin's event is built and forwarded standalone, outside that pass, so it still
carries no `price_meta` and no `cost_usd` — Task 0(b)'s "transcript-only rows add $0 to `cost_daily.cost_usd`"
finding is unchanged by #980 for this specific record. Whether the backend's post-#980 pipeline now expects
`price_meta` as the normal path for every `agent.usage.request` (in which case a classifier row with neither
`price_meta` nor `cost_usd` may need a second look) or still falls back to token-based pricing for an unpriced row
exactly as Task 0(b) described is unconfirmed from this repo. Add this question to the AC6 backend-owner
coordination in `ac4-ac6-verification.md` before the ticket comment is finalized.
