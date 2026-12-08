# Technical Research

**Task**: analytics otlp-spool policy-cache refreshPolicy
**Generated**: 2026-12-03
**Research path**: codegraph

---

## 1. Original Context

Jira EPMCDME-18121, Bug, verbatim:

[CLI Analytics] False "analytics backend is not ready for this client" notice when the proxy daemon starts with several sessions to deliver

Precondition: CodeMie CLI main 5920c9cc (as merged into codemie-code PR #877 at 095469b0), checked 2026-11-30. Proxy connected for Claude Code (claude-code-otlp), signed in, backend advertises publication contract 1. No policy cache yet for the namespace (evidence/.policy.json absent), no proxy daemon running, undelivered data of two or more sessions. Seen in CI on Windows (test tests/integration/hook-proxy-start-failure.test.ts), intermittent. Reproduced on macOS with a Node script calling the built refreshPolicy. Not reproduced with a real Claude Code session.

Description: When the proxy daemon starts, it ticks every session with pending data concurrently, and on a cold cache each tick fetches the classification policy. refreshPolicy takes `now` before the request and, after saving, reads the cache back with that same `now`. If another tick saved the file in between, its fetchedAt is later than this `now`, the age comes out negative, and the policy is treated as not usable: the call returns policy null although the capability is evidence and contract 1 is advertised. The session tick then gets no publication mode, holds the session as publication_contract_unavailable and, since the capability is known, writes the hold_contract_unavailable notice. The next hook of the session shows it to the user. The next tick finds a usable policy and the data is delivered, so the notice is false.

Repro script (built module): 300 iterations, two concurrent refreshPolicy calls on the same identity with a fetchImpl returning {organizations:[], version:'v1', publication_contracts:['1']} after a random 0-20ms delay; counts results with !policy && capability==='evidence'. Result on macOS: 2 of 600 refreshes returned {"policy":null,"capability":"evidence","usable":false,"publicationContracts":"1","refreshDue":true}.

Expected: A concurrent refresh never reports a policy it has just fetched, or one another tick fetched, as not usable. No "not ready for this client" notice while the backend advertises the contract.

Root cause (per reporter):
- src/providers/plugins/sso/proxy/plugins/otlp-spool/policy-cache.ts refreshPolicy(): `now` is taken before probe(), and the final `return getPolicyState(id, { now, ... })` re-reads the file, which a concurrent refresh may have replaced with a later fetchedAt. getPolicyState() requires now - fetchedAt >= 0, so the policy is not usable.
- src/providers/plugins/sso/proxy/plugins/otlp.plugin.ts runTick(): sessions are ticked concurrently, each tick calls tickPolicyState() -> sessionPolicyState() -> refreshPolicy() on a cold cache.
- src/providers/plugins/sso/proxy/plugins/otlp-spool/publication-mode.ts publicationMode(): with state.policy null there is no mode, so tick-processor.ts holds publication_contract_unavailable and writes hold_contract_unavailable because the capability is not unknown.
- Possible fix: read the cache back with the current time (input.now ?? Date.now()) instead of the time taken before the request.

Impact: a user whose daemon starts with data of several sessions waiting can be told analytics is paused for a session whose data is in fact delivered. tests/integration/hook-proxy-start-failure.test.ts (PR #877) fails intermittently in CI.

Notes: the repo is freshly on upstream main (aa7cc977), branch EPMCDME-18121_false-analytics-not-ready-notice. Verify the reporter's root cause against the current code (it may have changed since 5920c9cc), check other callers of getPolicyState/refreshPolicy and other negative-age or clock-skew paths, and the existing tests for policy-cache.

---

## 2. Codebase Findings

### Existing Implementations

Purpose A: classification policy and backend capability cache per namespace.
- `src/providers/plugins/sso/proxy/plugins/otlp-spool/policy-cache.ts` (209 lines). One `<sha256>.policy.json` per namespace in `evidenceDir()`; never throws.
  - `refreshPolicy` :175 - `now = input.now ?? Date.now()` at :176, taken before `load` and `probe`. Returns early via `getPolicyState(now)` on backoff (:180) or legacy re-probe wait (:181-183). Otherwise `probe` (:185, network up to 10 s), builds `next` stamped with that same `now` (`fetchedAt: now` :191, `probedAt/backoffUntil` :193/:200), `atomicReplace` (:204), then `return getPolicyState(id, { now, needContract })` (:208) - reporter's mechanism is present as described.
  - `getPolicyState` :124 - `usable = policy && fetchedAt !== undefined && now - fetchedAt >= 0 && now - fetchedAt < POLICY_USABLE_MS` (:128). Negative age => `policy: null`, `fetchedAt` undefined, but `capability` and `publicationContracts` still returned (:131), `refreshDue: true` unless in backoff.
  - `inBackoff` uses `now < backoffUntil` (:129); `legacyWait` uses `now - probedAt` (:130) - a later-written `probedAt`/`backoffUntil` seen with an older `now` also makes the state look in-backoff / waiting.
  - No in-process or cross-process single-flight: concurrent refreshes each probe and each write; last writer wins (`atomicReplace`).
  - Rules: usable window 24 h (`POLICY_USABLE_MS`), backoff 5 min, legacy re-probe 1 h; a policy lacking contract with `needContract` gets `backoffUntil = now + BACKOFF_MS` (:190-191); an `unknown` outcome keeps previous evidence capability/policy/fetchedAt and sets backoff (:196-201), so a late failed probe overwrites a concurrent successful file with the older/absent state.
- `src/providers/plugins/sso/proxy/plugins/otlp-spool/classification.ts:42` `sessionPolicyState(ns, baseUrl, credentials, force, reprobe, needContract)` - reads `getPolicyState(ns, {needContract})` with `Date.now()` (:50); returns it when usable/not refresh-due, else `refreshPolicy(...)` (:58). On a cold cache all concurrent callers see `refreshDue: true` and all refresh.
- `.../otlp-spool/tick-processor.ts:51` `tickPolicyState` -> `sessionPolicyState` (:63); called once per session from `processLockedTick` (:238) BEFORE `withSessionLock`; `needContract` true when the record has `funding_route`.
- `src/providers/plugins/sso/proxy/plugins/otlp.plugin.ts:199-225` `tick()`: `Promise.all(sessionIds.map(processSessionTick))` - the concurrency. `onProxyStart` :107 fires `runTick('startup')` unawaited; `runTick` :140 only serializes whole ticks (`ticking` flag), not sessions.
- `tick-processor.ts:74-160` `applySessionEvidenceLocked(.., policy)`: `contractAdvertised: policy ? advertisesContract(policy) : false` (:107) - note `advertisesContract` reads `publicationContracts`, which survives the negative-age case, so `evaluateSessionEvidence` still sees the contract advertised. The hold arises at :124-126: `publicationMode(key, record, policy, result)` returns null (see below) -> `holdOrLose('publication_contract_unavailable')`. Notice at :135-138: `authoritative = !!policy && policy.capability !== 'unknown'` -> `hold_contract_unavailable` (else `hold_state_unknown`); written only when `!heldSince` (first hold).
- `.../otlp-spool/publication-mode.ts:19` `publicationMode`: for `negotiate_publication` records, first selection requires `state.policy && advertisesContract(state)` for 'contract' (:33); `state.policy` is null in the negative-age case -> falls to legacy/evidence branch needing `safeFallback`, else null (:36). For non-negotiate records `available('contract')` = `advertisesContract(state)` only (:29) - does NOT need `state.policy`. So the false hold is on the `negotiate_publication` first-selection path.
- Notice text: `src/agents/plugins/claude-code-otlp/claude-code-otlp.notice.ts:21` ("the analytics backend is not ready for this client yet; data is held and will be retried."); reason set `HOLD_ONLY` :34; stop-reason list `src/agents/core/evidence/stop-marker.ts:19`.
- Other producers of the same hold/notice: `forwarder.ts:125,228,243` (HTTP 422 `publication_contract_unavailable` -> `hold_contract_unavailable`), `session-project.ts:117` (`contractAdvertised === false`).
- Consumers/readers of the hold: `delivery-summary.ts:16` (`CLASSIFICATION_STALL_REASONS`).

Other touched code: none beyond the above.

### Decisions Already in the Code
- Injectable `now` through `PolicyOpts`/`RefreshInput` (policy-cache.ts:59, :72); tests rely on it (fixed `T0 = 1_800_000_000_000` in `__tests__/policy-cache.test.ts:13`, which is later than 2026-12-03 wall clock; roughly 2027-01-15). Reason: deterministic tests; none recorded.
- Negative age is deliberately "not usable" (`now - fetchedAt >= 0`, :128): guards against clock skew/future-dated files. No recorded reason.
- One timestamp per refresh used for both the written record and the readback (:176, :191, :208). No recorded reason.
- Hold on `publication_contract_unavailable` is deliberately transient/self-healing ("the hold itself may recover", tick-processor.ts:134); notice is one-shot on first hold (`!heldSince`).
- Per-session locking is taken after the policy fetch (tick-processor.ts:48-49, :238-240), "so a slow backend never blocks spool appends" - policy refresh is intentionally outside any lock.
- Direction of reading: `fetchedAt` is stored as the pre-request wall time of the writer; the readback needs "the state as of the end of my refresh".

### Task Statements Checked Against the Code
- "refreshPolicy takes now before the request and, after saving, reads the cache back with that same now": holds (policy-cache.ts:176, :208).
- "If another tick saved the file in between, its fetchedAt is later than this now ... negative age ... not usable": holds (:128). Also note a later `backoffUntil`/`probedAt` has the same family of effect (:129-130).
- "getPolicyState() requires now - fetchedAt >= 0": holds (:128).
- "runTick(): sessions are ticked concurrently": holds, but at `otlp.plugin.ts` `tick()` :215 (`runTick` :140 is the serializer; per-session concurrency is in `tick`).
- "tickPolicyState() -> sessionPolicyState() -> refreshPolicy()": holds (tick-processor.ts:63, classification.ts:58).
- "publicationMode(): with state.policy null there is no mode": partly holds - true for `negotiate_publication` records on first selection (publication-mode.ts:33-36) and for the fallback modes; for records without `negotiate_publication`, `available('contract')` depends only on `publicationContracts` (:29, :25).
- "writes hold_contract_unavailable because the capability is not unknown": holds (tick-processor.ts:137-138).
- "Possible fix: read the cache back with input.now ?? Date.now()": `input.now ?? Date.now()` evaluates to the same injected `now` when a caller injects one (tests do, T0 fixed), so that expression alone leaves the fixed-`now` test path unchanged; with a fresh `Date.now()` and tests that inject a `now` in the future/past, behaviour differs. Keeps mechanism in place: the negative-age rule (:128) and the stateless re-read in `getPolicyState`, consumers listed below.
- "Not reproduced with a real Claude Code session" / CI test `tests/integration/hook-proxy-start-failure.test.ts`: unverified - file not present in this checkout (Glob and Grep for `hook-proxy-start-failure` and `start-failure` found nothing in the repo; only PR #877 reference). Need PR #877 branch or its merge commit 095469b0 to read it.
- "Seen on main 5920c9cc; verify against current code": current main aa7cc977 policy-cache.ts is unchanged in the described lines.

### Consumers of Changed Contracts
Contract: `getPolicyState`/`refreshPolicy` result (`PolicyState`) and the `now` semantics of `PolicyOpts`.
- `classification.ts:50` `getPolicyState(ns, { needContract })` - uses wall clock.
- `classification.ts:58` `refreshPolicy` - sole production caller of `refreshPolicy` (others: tests `organization-encoding.test.ts`, `policy-cache.test.ts`, `tick-processor.test.ts`).
- `evidence-send.ts:144` `getPolicyState(ns, { needContract: true })` fallback when `state` undefined, passed to `publicationMode`.
- `src/cli/commands/proxy/delivery-health.ts:88` `getPolicyState({...identity, profile})` - read-only status display.
- `policy-cache.ts:180,182,208` internal calls.
- `PolicyState` consumers: `publication-mode.ts` (`advertisesContract`, `state.policy`, `state.capability`), `tick-processor.ts:105-138`, `classifySession` (classification.ts:73, via `policy ?? {...}`), `session-project.ts:117` through `contractAdvertised`.
- Other `refreshPolicy` call sites in the explore callers list: `cachePolicy`, `run` (tests/helpers), and `reclassify`/`exchange`/`evidenceContext` in `sessionPolicyState` users - all go through `sessionPolicyState`.

### Architecture and Layers Affected
- Provider plugin layer: SSO proxy plugin `otlp-spool` (policy cache, tick processor, classification, publication mode, forwarder); agent plugin `claude-code-otlp` (notice text only).
- Evidence core: `src/agents/core/evidence/` (`classify.ts` Policy, `record-store.ts` `atomicReplace`/`evidenceDir`, `stop-marker.ts`).

### Integration Points
- Analytics backend `GET /v1/analytics/cli-analytics/classification-policy` (policy-cache.ts:19).
- Filesystem: `<evidenceDir>/<namespaceKey>.policy.json`, written with `atomicReplace`; read with plain `readFile`.
- Proxy daemon `onProxyStart` -> `runTick('startup')` and interval ticks.

### Patterns and Conventions
- Never-throw cache; logs without credentials (`logger.debug`, no org names).
- ES modules, `.js` extension imports, `@/` alias.
- Unit tests inject `now` and `fetchImpl`; temp `CODEMIE_HOME`.

---

## 3. Documentation Findings

### Guides and Architecture Docs
`.ai-run/guides/` exists (architecture, development-practices, testing-patterns, quality-gates, etc.); none read in depth, none specific to policy cache. `docs/ARCHITECTURE-OTLP-PLUGIN.md` and `docs/ARCHITECTURE-PROXY.md` are referenced by AGENTS.md (not read).

### Architectural Decisions
Inline comments only: policy-cache.ts header (:10-17); tick-processor.ts:48-49, :134-137.

### Derived Conventions
Hold/notice reasons are first-hold-only and self-healing; policy fetch is outside the session lock.

---

## 4. Testing Landscape

### Existing Coverage
- `src/providers/plugins/sso/proxy/plugins/otlp-spool/__tests__/policy-cache.test.ts` - sequential tests with injected `now` (T0-based): usability window, backoff, legacy re-probe, identity mismatch, needContract backoff. No concurrent-refresh test; no test with `now` earlier than a stored `fetchedAt`.
- `__tests__/organization-encoding.test.ts`, `__tests__/tick-processor.test.ts`, `__tests__/publication-mode.test.ts`, `__tests__/copilot-session-end-delivery.test.ts`, `__tests__/producer-attribution.test.ts` - consumers.
- `tests/integration/hook-proxy-start-failure.test.ts`: not found in this checkout (see Section 2).

### Testing Framework and Patterns
Vitest; temp dir via `CODEMIE_HOME`; dynamic-import mocking per `.ai-run/guides/testing/testing-patterns.md`. AGENTS.md: write/run tests only on explicit user request.

### Coverage Gaps
- Concurrent `refreshPolicy` on a cold cache (no coverage).
- Readback age with a file written by a concurrent refresh (negative age) - none.
- Concurrent refresh where the second probe ends `unknown` after the first wrote `evidence` - none.

---

## 5. Configuration and Environment

### Environment Variables
- `CODEMIE_HOME` - evidence dir root (tests).
- Held-retention and send/sweep intervals via `heldRetentionMs()`, `sendIntervalMs()`, `sweepIntervalMs()` (values not read).

### Configuration Files
- `<evidenceDir>/<sha256>.policy.json` - the cache (schema 1).

### Feature Flags and Deployment Concerns
None found for the policy cache. Constants hard-coded: `POLICY_USABLE_MS` 24 h, `BACKOFF_MS` 5 min, `LEGACY_REPROBE_MS` 1 h, `TIMEOUT_MS` 10 s.

---

## 6. Risk Indicators

- Reporter's mechanism confirmed in current main (policy-cache.ts:176, :191, :208, :128); no guard on concurrent refresh.
- Same family of effect: `backoffUntil`/`probedAt` written by a concurrent refresh with a later `now` (policy-cache.ts:129-130), and last-writer-wins `atomicReplace` where an `unknown` outcome (:196-201) can overwrite a concurrent successful `evidence` file; these are not in the ticket's scope but share the readback.
- Other paths with negative-age sensitivity: every `getPolicyState` with a `now` older than the stored `fetchedAt`, including real clock skew/step backwards (:128 has no tolerance); `sessionPolicyState` itself uses `Date.now()` so is only exposed when a file is future-dated.
- Existing mechanism kept in place by the ticket's proposed fix: the negative-age rule at :128 and the readback through `getPolicyState` (consumers: tick-processor.ts:105-138, publication-mode.ts, evidence-send.ts:144, delivery-health.ts:88).
- Speculative: a fix that substitutes a fresh `Date.now()` for an injected `now` changes the behaviour of existing tests that inject a fixed `T0` later than wall clock (policy-cache.test.ts:13); a fix limited to the non-injected case leaves them unchanged.
- The tick still gets a false hold at the point where `publicationMode` depends on `state.policy` (publication-mode.ts:33), only for `negotiate_publication` records; first-hold notice is one-shot (`!heldSince`, tick-processor.ts:135), so one false occurrence is visible to the user even though the next tick delivers.
- CI test `tests/integration/hook-proxy-start-failure.test.ts` not in this checkout; reproduction/regression anchor unavailable locally.
- Windows-specific timing (`atomicReplace` rename, filesystem timestamps) not examined.

---

## 7. Summary for Complexity Assessment

The defect is localized to the policy cache (`policy-cache.ts`, ~3 lines around :176/:208) and surfaces through the tick processor and publication-mode selection (`tick-processor.ts`, `publication-mode.ts`), plus the user notice (`claude-code-otlp.notice.ts`). The only production caller of `refreshPolicy` is `sessionPolicyState`, reached concurrently from `otlp.plugin.ts` `tick()` via `Promise.all` per session. The reporter's root cause matches the current code exactly.

No novelty: no new patterns, config or schema are evident in what exists. The cache is shared by the tick processor, evidence send and the `delivery-health` CLI view; consumers read `PolicyState` and `now`-semantics matter to injected-`now` tests. Test coverage of the cache is sequential and clock-injected; there is no concurrent-refresh or negative-age test, and the named integration test is not in this checkout.

Key risks: last-writer-wins and unlocked concurrent probes mean related inconsistencies (backoff/probedAt visibility, an `unknown` outcome overwriting a good policy) exist beyond the single `fetchedAt` readback; the integration test file could not be inspected.

---

## 8. External References

None named by the task as a file path. Referenced but not resolvable in this checkout: `tests/integration/hook-proxy-start-failure.test.ts` (PR #877, commit 095469b0 / 5920c9cc) - not found (Glob/Grep). Repro script is quoted in Section 1 (not a file).
