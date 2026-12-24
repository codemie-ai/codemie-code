# Credential-less ingest connect (`proxy connect --claude-otlp --credential-less`) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One explicit command lets a caller with no CodeMie login route Claude Code's OTLP and hooks through a local daemon whose spool and forwarder send to `--ingest-url`, with login mode unchanged.

**Architecture:** A third kind (`ingest`) of the background record resolves into an ingest collection (policy, launcher, daemon, doctor, teardown), modelled on the local folder (`local.ts`, `local-policy.ts`). A new daemon mode `ingest` runs the OTLP interceptor and forwarder without SSO. The forward path takes one `Sender` per tick; the login sender is today's code, the ingest sender carries the ingest base, no identity headers and retry-on-auth-failure.

**Tech Stack:** TypeScript (ESM, `.js` imports, `@/` alias), Vitest. Tests are written test-first and run on CI, not locally. Commit per task using the repository's existing convention (Conventional Commits, ticket EPMCDME-19130). One branch, one MR; tasks are ordered commits.

**Plan-time resolutions (spec open risks):**
- *Owner-keyed keys:* with `--receiver-assigns-owner` the evidence record, verdict, policy-cache namespace and consent scope keep their shapes and use `api_identity = apiIdentity(ingestUrl)` and `owner_hash = RECEIVER_OWNER_HASH` (a fixed 64-hex constant: sha256 of a label with no `@`, so `ownerHash(email)` never equals it). Login-mode keys are untouched. Without the flag no owner exists and the existing no-owner path applies (held, nothing sent), printed in the mode line.
- *Consent:* `--consent` is stored in the ingest record; `consent-store.ts` answers a scope whose `owner_hash === RECEIVER_OWNER_HASH` from that record (synthesized `ConsentAnswer`, id from `savedAt`), never from `project-consent.json`.
- *Where `--project` writes:* the ingest record's `project` (read by `analyticsProjectOr` step 2 in `identity-fields.ts:169-190`, origin `proxy`, so `scopeViolation` skips the folder compare) plus the connect folder added to `CODEMIE_ANALYTICS_PROJECT_FILTER` via the existing `scope: 'project'` path (`claude-code-otlp.ts:404-407`). Nothing is written into the folder's `.codemie/`.

---

### Task 1: Ingest record kind and receiver owner constant

**Files:**
- Modify: `src/cli/commands/shared/analytics-collection/stored-destination.ts:17-149`
- Modify: `src/agents/core/evidence/api-identity.ts`
- Test: `src/cli/commands/shared/analytics-collection/__tests__/stored-destination.test.ts`

Test-first: yes — `writeIngestDestination` then `readBackgroundChoice` returns `{kind:'ingest', value}`; `readStoredDestination` returns `none` for it; a v3 record with userinfo/query URL, blank `ingestUrl` or `consent` not `yes|no` reads `unreadable`; writing over an unreadable file throws.

- [ ] Write the failing tests.
- [ ] Add version 3, kind `ingest`, a `BackgroundChoice` member and a writer through `replaceRecord`; add `RECEIVER_OWNER_HASH` to `api-identity.ts`.

```ts
export interface IngestDestination {
  ingestUrl: string; project?: string; consent?: 'yes' | 'no';
  receiverAssignsOwner: boolean; savedAt: number;
}
export async function writeIngestDestination(v: Omit<IngestDestination, 'savedAt'>): Promise<void>;
```

### Task 2: CLI analytics routes as one base plus a suffix map

**Files:**
- Modify: `src/providers/plugins/sso/sso.http-client.ts:34-37`
- Modify: `src/providers/plugins/sso/proxy/plugins/otlp-spool/forwarder.ts:460,522,562`
- Test: `src/providers/plugins/sso/__tests__/sso.http-client.cli-analytics-routes.test.ts`

Test-first: yes — `cliAnalyticsUrl(base, 'logs')` equals `base + CODEMIE_ENDPOINTS.CLI_ANALYTICS_LOGS`, and the same holds for every stream and `classification-policy`.

- [ ] Write the failing test.
- [ ] Export `CLI_ANALYTICS_BASE = '/v1/analytics/cli-analytics'` and `CLI_ANALYTICS_SUFFIX` (`event-hooks`, `metrics`, `logs`, `traces`, `classification-policy`). Derive the existing constants from them. The forwarder and the policy fetch build URLs from the base they already resolve (`endpoint.baseUrl + CLI_ANALYTICS_BASE`) plus the suffix map. Task 3 moves this to `sender.routeBase`.

### Task 3: Sender seam (behaviour-preserving login sender)

**Files:**
- Create: `src/providers/plugins/sso/proxy/plugins/otlp-spool/sender.ts`
- Modify: `otlp-spool/forwarder.ts:64-71,152-155,196-231,622-687`, `otlp-spool/classification.ts:40-62,161-213`, `otlp-spool/tick-processor.ts:60-70,280-290`, `otlp-spool/evidence-send.ts:125-165`, `otlp-spool/spool-walk.ts:18-53`, `plugins/otlp.plugin.ts:146-165,280-300`
- Test: `otlp-spool/__tests__/sender.test.ts`

Test-first: yes — `loginSender(creds)` gives `authHeadersFor(creds)` headers, `onAuthFailure: 'stale'`, the `ownSpoolSegment` segment and `kind: 'login'`. The existing forwarder, tick-processor and credentials-refresh suites stay green unchanged.

- [ ] Write the failing test.
- [ ] Add the type. `otlp.plugin.ts` `tick` resolves one sender per tick. `postToBackend`, `send`, `sessionPolicyState` and `resolveSessionEndpoint` take the sender instead of `SSOAuth`, and the stale marking runs only when `onAuthFailure === 'stale'`. Switch the forwarder's and the policy fetch's URL building from Task 2's resolved base to `sender.routeBase(endpoint) + CLI_ANALYTICS_SUFFIX[...]`.

```ts
export interface Sender {
  kind: 'login' | 'ingest';
  /** Analytics route base: login = resolved api base + CLI_ANALYTICS_BASE; ingest = ingestUrl. */
  routeBase(endpoint?: AnalyticsEndpoint): string;
  headers(): Record<string, string>;
  identity: { api_identity: string; owner_hash: string } | null;
  segment: string | undefined;
  onAuthFailure: 'stale' | 'retry';
  credentials?: SSOAuth;
}
```

### Task 4: Ingest sender, per-session kind, unbound sessions

**Files:**
- Modify: `otlp-spool/sender.ts`, `otlp-spool/session-destination.ts`, `otlp-spool/session-project.ts:170-188,277-297`, `otlp-spool/forwarder.ts:196-231`, `plugins/otlp.plugin.ts:280-300`
- Test: `otlp-spool/__tests__/sender.test.ts`, `otlp-spool/__tests__/forwarder.ingest.test.ts`, `otlp-spool/__tests__/session-project.test.ts`

Test-first: yes — `forwarder.ingest.test.ts` "ingest send carries no identity headers": a stubbed `fetch` gets a POST to `<ingest>/logs` that has no `Authorization`, `Cookie` or `X-CodeMie-Project` header and does have the client-type, routed-via and contract headers. The other cases are:
- A 401, 403 or 302 makes one attempt, never calls `markCredentialsStale`, and is a delivery failure with backoff.
- A session whose `.destination.json` kind is `login` is skipped by the ingest sender, and the reverse.
- An unbound session in the ingest segment is sent, not discarded as `no_project`.
- A 2xx at a wrong ingest path still acks: the plan_note test that pins this (AC13).
- No GET other than `<ingest>/classification-policy` is made.
- AC10, client side: an acknowledged ingest logs send whose cursor write is skipped resends on the next tick. The resent batch must be the identical byte range with the same hook `event_id`s, with no reshaping or re-stamping. That the backend de-duplicates it is the spec's backend precondition, not tested here.

- [ ] Write the failing tests.
- [ ] Implement:
  - `ingestSender(record)`: segment from `spoolSegment({environmentUrl: ingestUrl, owner: RECEIVER_OWNER_HASH})`; identity `{apiIdentity(ingestUrl), RECEIVER_OWNER_HASH}` when `receiverAssignsOwner`, else `null`.
  - The tick picks the ingest sender when `readBackgroundChoice()` is `ingest`, with no `forwardingLogin` and no credential refresh. An `unreadable` record sends nothing.
  - `.destination.json` records `collection: 'login' | 'ingest'`; an absent value means `login`.
  - `evaluateProjectPolicy` passes an unbound session of the ingest segment without a project.

### Task 5: Daemon mode `ingest`

**Files:**
- Modify: `src/bin/proxy-daemon.ts:60-145`, `src/cli/commands/proxy/daemon-manager.ts` (`DaemonState.mode`)
- Create: `src/cli/commands/proxy/ingest-daemon.ts` (start/restart/ensure, modelled on `local-daemon.ts`)
- Modify mode readers: `local-daemon.ts:44`, `local-replacement.ts:65`, `otlp-cold-start.ts:146-150`, `cold-start-target.ts:56`, `connect-consent.ts:73`, `recorded-profile-choice.ts:153`, `restart.ts:274`, `start.ts:109`, `doctor/compose.ts:175`, `connect-orchestrator.ts:639-660` (`ensureDaemon` replaces a live ingest daemon)
- Test: `src/bin/__tests__/proxy-daemon.test.ts`, `src/cli/commands/proxy/__tests__/ingest-daemon.test.ts`

Test-first: yes — `proxy-daemon.test.ts` "starts in ingest mode without SSO": `--mode ingest` with no `--target-url` and no stored login starts and keeps the gateway key, OTLP interceptor and no-upstream plugins enabled. It writes `mode: 'ingest'` to the state file and does not exit with the `--target-url` error. The other cases are:
- `adoptLiveDaemon` never adopts an ingest daemon or seeds `proxy-connection.json`.
- `ensureIngestOtlpProxy` restarts a dead ingest daemon from the record.
- AC14: two `CODEMIE_HOME` values give two ingest daemons with distinct state files and distinct spool roots (`getCodemiePath('proxy','otlp-spool')`).

- [ ] Write the failing tests.
- [ ] Implement. `ingestProxyConfig()` has no provider or sync URL. The forwarder reads its sender from the record (Task 4).

### Task 6: Ingest collection and hook policy

**Files:**
- Create: `src/cli/commands/shared/analytics-collection/ingest.ts`, `src/cli/commands/shared/analytics-collection/ingest-policy.ts`
- Modify: `analytics-collection/resolve.ts:15-17,25-29`, `analytics-collection/types.ts` (`kind` adds `'ingest'`), `src/cli/commands/proxy/disconnect-orchestrator.ts`
- Test: `analytics-collection/__tests__/ingest-policy.test.ts`, `analytics-collection/__tests__/resolve.test.ts`, `src/cli/commands/proxy/__tests__/disconnect-orchestrator.test.ts`

Test-first: yes — `ingest-policy.test.ts` "admit continues an unrecorded session id": `IngestPolicy.admit` returns `'continue'` for a session id with no evidence record and never calls the adapter's gate callback (no `resume_unknown`). It returns `'stop'` when the record has no `project`. The other cases are:
- `authorize` returns allowed, so `UserPromptSubmit` never runs `ensureProxyAuth` or blocks.
- `onBatchNotTaken` is `'pass'`, so a down daemon exits 0.
- `backgroundCollection()` returns `kind: 'ingest'` for the v3 record.
- Disconnect after an ingest connect leaves no CodeMie env keys or hook entries in `settings.json`, stops the daemon and removes the record (plan_note).

- [ ] Write the failing tests.
- [ ] Implement `IngestPolicy`:
  - `alwaysTracked` is false, so the allowlist and the enabled/excluded preferences apply.
  - `evidenceInputs` returns `undefined` in this task; Task 7 makes it return the inputs.
- [ ] Implement the collection:
  - `launcher = ensureIngestOtlpProxy`.
  - `statusLines` and `doctorSections` print the ingest URL, the project or "none: nothing will be sent", the consent and the owner mode.
  - `teardown` calls `removeClaudeCodeOtlpConfig`, stops the ingest daemon and removes the record.
- [ ] Make `disconnect-orchestrator.ts` call the ingest teardown when the record is `ingest`.

### Task 7: Evidence stamp, project and consent without a login

**Files:**
- Modify: `src/agents/core/evidence/stamp.ts:204-256`, `src/agents/core/evidence/consent-store.ts:166-200` (answer lookup), `src/agents/core/event-fields/identity-fields.ts:169-207`, `src/agents/core/evidence/hook-identity.ts:15-25`, `src/cli/commands/shared/analytics-collection/ingest-policy.ts`
- Test: `src/agents/core/evidence/__tests__/stamp.test.ts`, `src/agents/core/evidence/__tests__/consent-store.test.ts`, `src/agents/core/__tests__/session-project-pin.test.ts`, `src/cli/commands/shared/analytics-collection/__tests__/ingest-policy.test.ts`

Test-first: yes — `stamp.test.ts` "stamps with the ingest identity": with no stored login and `ingestIdentity` in the inputs, `stampEvidence` returns `ok`, writes a record keyed `recordKey(apiIdentity(ingestUrl), RECEIVER_OWNER_HASH, sid)` and never calls `resolveHookCredentials`. The other cases are:
- `consentStatus` and `resolveConsent` for that owner hash read the ingest record's `consent`.
- `resolveAnalyticsProject` returns the ingest record's `project` with origin `proxy`.
- `IngestPolicy.evidenceInputs` returns inputs with `ingestIdentity` only when `receiverAssignsOwner` is set, else `undefined`.
- Login-keyed records and answers are unchanged (the existing suites stay green).

- [ ] Write the failing tests.
- [ ] Implement:
  - `EvidenceInputs` gains `ingestIdentity`, and `stampEvidence` uses it in place of credentials.
  - `IngestPolicy.evidenceInputs` returns the built inputs with `ingestIdentity` when `receiverAssignsOwner`, else `undefined`.
  - `proxyAnalyticsProject` reads an `ingest` choice.
  - `consent-store` synthesizes the answer from the record for `RECEIVER_OWNER_HASH`.
  - Funding-route classification stays untouched (AC1, AC8).

### Task 8: Connect arguments, validation, effective mode, health exit

**Files:**
- Modify: `src/cli/commands/proxy/index.ts:364-405`, `src/cli/commands/proxy/connect-orchestrator.ts:1184-1460`, `src/cli/commands/proxy/claude-code-otlp-flow.ts:47-64`
- Create: `src/cli/commands/proxy/ingest-connect.ts` (validation, mode line, health probe)
- Test: `src/cli/commands/proxy/__tests__/ingest-connect.test.ts`

Test-first: yes — `ingest-connect.test.ts` "rejects before writing": for each rejected combination, connect exits 1 and neither `settings.json` nor the background record exists afterwards. The combinations are one flag of the pair alone, a dependent flag without both, no `--yes`, `--profile`, another target, a URL with userinfo or query, and a non-http(s) URL. The other cases are:
- A valid call never calls `verifySsoCredentials`, `resolveConnectProfile` or any prompt.
- It writes the record, merges the settings (`scope: 'project'` only with `--project`) and starts the ingest daemon.
- It exits 0 only when `GET <state.url>/health` answers, and exits 1 with one reason line otherwise.
- It prints the mode line.
- A later plain connect replaces the ingest record.

- [ ] Write the failing tests.
- [ ] Add the options to `index.ts`. In `connectTargets`, branch to `runIngestConnect` before the scope, profile and SSO steps, with `--consent` recorded in the record in place of the prompt. Remove `proxy-connection.json` on an ingest connect, so no login connection lingers.

---

**Negative-constraint pass**

| Constraint | Where it is honoured |
|---|---|
| No sandbox-specific mode, name or env var, and no env switch or fallback | T8 (arguments only). T1/T5 use generic names (`ingest`). |
| No change to the backend contract | T2 keeps the paths. T4 adds no new route. |
| No change to local launch, Copilot connectors or login-mode behaviour | T3 is behaviour-preserving. T5 and T6 add branches only. T7 leaves login keys alone. |
| No fallback to a stored login | T4: the ingest sender never reads credentials. |
| No tolerant parsing | T1: an invalid v3 record is unreadable. |
| No silently skipped local check | T6: `alwaysTracked` is false. T8: each check is replaced only by its own flag. |
| No new flush command and no new spool bound | None is added. |
| No runtime-repo changes | Every task stays in codemie-code. |
| No identity headers, and no GET other than the classification policy | T4 tests. |
