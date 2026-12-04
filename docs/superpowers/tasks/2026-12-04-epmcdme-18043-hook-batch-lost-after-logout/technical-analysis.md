# Technical Research

**Task**: analytics otlp hook proxy-daemon awaiting-login spool (EPMCDME-18043)
**Generated**: 2026-12-04
**Research path**: filesystem

---

## 1. Original Context

The verbatim requirements are the Jira bug EPMCDME-18043 in `docs/superpowers/tasks/2026-12-04-epmcdme-18043-hook-batch-lost-after-logout/ticket.md`. Summary of that ticket:

> [CLI Analytics][auth gate] After codemie profile logout, the prompt that waits for the browser sign-in is never collected, nor the session's SessionStart: the signed-out proxy daemon answers the hook spool with 401.
>
> Root cause (ticket):
> * src/bin/proxy-daemon.ts bringUp(): with no SSO credentials the daemon binds the port with the awaiting-login listener (src/cli/commands/proxy/awaiting-login-listener.ts), which answers 401 to every request, until the watcher swaps the proxy in.
> * src/agents/plugins/utils.ts forwardOtlpEventsToSpool: the 401 makes it return false.
> * src/agents/core/OtlpAgentAdapter.ts deliver(): an undelivered batch goes to the owner-pending queue only when holdsUntilDelivered() is true, and claude-code-otlp.plugin.ts returns true only for a fresh SessionStart (#897). A UserPromptSubmit batch does not need spool acceptance, so it is dropped.
> * The SessionStart hook ran with no owner, so it has no record and nothing it could hold.
>
> Expected: the prompt that waited for the sign-in, and the session's SessionStart, are collected once the daemon has the login; the session is complete in analytics (first prompt, prompt count, start).
> Related: EPMCDME-18345, EPMCDME-18347. Ticket written against CLI main 771e766d (2026-11-27); HEAD is 26 commits newer (2bb5ebbc).
> Reproduced with `tests/integration/analytics-auth-gate-after-logout.test.ts` (PR #877).

---

## 2. Codebase Findings

### Existing Implementations

Purpose A: a hook batch that the signed-out daemon refuses is not lost.
- Daemon holds port without login: `src/bin/proxy-daemon.ts:152` `bringUp()` catches `AuthenticationError` (sso only), logs "Holding the port until credentials are available" (`:161`), starts `startAwaitingLoginListener` (`:162`). `/health` answers 200 with `analytics.credentials: 'stale'`; every other request 401, `/v1/analytics/*` included, with no sign-in prompt for analytics paths (`src/cli/commands/proxy/awaiting-login-listener.ts:81-105`). The listener is checked only after the gateway key (`:96`), so a request with a wrong key gets 401 "Invalid API key".
- Daemon swap-in: `ProxyWatcher` 30 s interval (`proxy-daemon.ts:302`). While awaiting login, each tick calls only `recoverAfterSignIn()` (`src/cli/commands/proxy/watcher.ts:88`), which calls `onUnauthorized`. That calls `credentialsAvailable()` (`proxy-daemon.ts:180`) and then `restartProxy()` (`:201`). So the 401 window lasts up to one watcher interval (about 27 s in the ticket).
- Sender: `src/agents/plugins/utils.ts:63` `forwardOtlpEventsToSpool` POSTs to `<daemon>/v1/analytics/hooks`. It returns `response.ok`. Only when `opts.undelivered` is passed, and the destination reads daemon state (`readsDaemonState`, `src/agents/core/destination-source.ts`), does it set `undelivered.value = true` for no daemon state, ECONNREFUSED, or a 401 (`utils.ts:80-117`). The comment at `:108` already names "a daemon still awaiting its login" as a 401 case, so the sender already tells an awaiting-login 401 apart from a spool failure.
- Hold on undelivered: `src/agents/core/OtlpAgentAdapter.ts:254` `deliver()`. It sets `hold = batch.stamped && this.holdsUntilDelivered(hookInput)` (`:261`). Only then does it pass `undelivered` in the options (`:263`). It sends, retries once if `decision.retryOnce` (`:272`), and if `hold && !maybeReceived` calls `holdUndelivered()` (`:273`, `:456`). `holdUndelivered` writes `enqueuePendingOwner({... undelivered: true, events})` (`src/agents/core/evidence/owner-pending.ts:36`) keyed by the stamping login's fingerprint. Without `hold`, `undelivered` is never passed and the batch is dropped silently (`accepted=false`, `finalize(false)`).
- `holdsUntilDelivered` default is `false` (`OtlpAgentAdapter.ts:488`). The only override is `claude-code-otlp.plugin.ts:296`: `SessionStart` with `source` `startup` or `clear`. The same predicate sets `recoverWithoutDaemon: true` in the evidence inputs (`claude-code-otlp.plugin.ts:156`). `stamp.ts:213` passes it as `recordedProfile`, so only that hook resolves a login from the recorded profile when daemon state is absent. `OtlpAgentAdapter.ts:320` carries the stamping login's credentials into event identity for that hook only.
- Replay: `src/providers/plugins/sso/proxy/plugins/otlp-spool/owner-pending-replay.ts` (`processPendingOwner`, wired in `otlp.plugin.ts:22`). The daemon, once running, appends held entries to the spool. Entries expire after `heldRetentionMs()` (24 h) with reason `daemon_undelivered_expired` (`:20`, `:62`).
- Docs: `docs/ARCHITECTURE-OTLP-PLUGIN.md:179` describes the opt-in, "Certainly did not take" (no state, refused, 401 before spool), the limit for timeout, reset and 5xx, and replay "once, behind bytes a later hook already put in the spool".

Purpose B: a SessionStart with no login is not lost (hold for the destination).
- `src/agents/core/evidence/stamp.ts:204` `stampEvidence`. With no usable login it returns `{ok:false, reason:'no_credentials', ...await pendingForDestination(...)}` (`:217-218`). `pendingForDestination`/`holdBinding` (`:121`, `:138`) return a hold binding when:
  - the destination is a session proxy with environment and owner;
  - the destination is `background` and a stored destination exists, with environment and owner (`:147`);
  - no destination resolved and no connection record exists (`NO_DESTINATION_HOLD`, `:149-150`).
  They return nothing for a `none` destination, or for a background destination built from the recorded profile (no stored destination).
- `OtlpAgentAdapter.ts:289-296`: with `stamp.pending` and a daemon-state destination, `holdForOwner()` (`:424`) enqueues the built events to owner-pending (`pendingStored`, "owner not resolved yet ... held for this login"). Without `pending`, the code falls through to "evidence record unavailable (no_credentials); event not enqueued" (`:307`), which is the log line in the ticket.
- Stored destination: `src/cli/commands/shared/analytics-collection/stored-destination.ts` (written only by `proxy connect`, file `~/.codemie/background-destination.json`, never cleared by anything read here). `backgroundDestination()` (`destination.ts:80`) returns it by value regardless of login. Replay for a destination-bound or no-destination entry: `owner-pending-replay.ts`; `spool-walk.ts:54` `noDestinationReplay`.

Purpose C: the prompt waits for the sign-in.
- `claude-code-otlp.plugin.ts:731` `ensureProxyAuth` and `:749` `onUserPromptSubmit` call `ensureCodeMieSsoAuthOrWait` (`src/providers/plugins/sso/sso.auth-gate.ts`) through `policy.authorize`. The wait is capped by the installed prompt hook timeout minus headroom. The generic hook path has `enforceAnalyticsAuthGate` (`src/cli/commands/hook.ts:672`) with `AUTH_WAIT_AGENTS = {claude, gemini}`; it is not used for `claude-code-otlp`, which takes the `analyticsAgent` branch (`hook.ts:1731`).
- Order inside `processWithPolicy` (`OtlpAgentAdapter.ts:182-230`): `ensureOtlpProxy` (daemon start) -> `evaluate` (includes the wait for the sign-in) -> `prepareForward` (stamp, now with a login, so the record is created by the prompt hook) -> `deliver`. The daemon was started at SessionStart and the sign-in completes after it, so the prompt's `deliver()` falls inside the watcher window.

Other touched code: `src/agents/core/types.ts:795-815` (`OtlpAdapterDeps`, `forwardOtlpEventsToSpool` options type); `src/agents/core/OtlpAgentAdapter.ts:542` `requiresSpoolAcceptance` (default false; only the Copilot adapters override it, `copilot-chat-otlp.plugin.ts:132`, `copilot-cli-otlp.plugin.ts:253`).

### Decisions Already in the Code

- Hold scope is opt-in per hook through `holdsUntilDelivered` and the default is none (`OtlpAgentAdapter.ts:484-490`, comment "Events of this hook whose loss would lose the whole session (its start) ... Other events keep commit-after-send"). The alternative (hold any undelivered batch) is not implemented. Recorded reason: #897 / EPMCDME-17854, `docs/ARCHITECTURE-OTLP-PLUGIN.md:179`.
- A batch is held only when every attempt was "certainly not taken" (`deliver` doc, `:248-253`). A timeout, a reset or any other non-2xx leaves `maybeReceived=true` and nothing is held. Reason in the docs: the daemon may already have spooled it, and replay would duplicate or reorder it. Replay is "once, behind bytes a later hook already put in the spool", so order is not preserved.
- A hold needs a stamped record (`batch.stamped`, `:261`). A hook with no record has no `fp` or `fields` to bind to; the no-record case is handled separately by `holdForOwner` via `pendingForDestination`.
- The awaiting-login listener refuses analytics paths with 401 and does not accept them. `utils.ts:108` and the OTLP doc treat that 401 as "did not take". The daemon-side spool endpoint is not reachable without the real proxy. The daemon has no on-disk intake while awaiting login. Alternative: none found in code; this is how a held batch reaches the daemon after the login (owner-pending queue on disk, replayed by `processPendingOwner`).
- Data direction: held entries are bound to a credential fingerprint (`fp`) for `holdUndelivered`, and to a destination segment (`spoolSegment`) for `holdForOwner`. `holdUndelivered` uses the stamping login's fp with `undelivered: true` and `api_identity`; replay matches `entry.fp !== fp || entry.api_identity !== api` (`owner-pending-replay.ts:94-98`), so a login with a different fingerprint does not replay it (an entry is left to expire).
- Convention: hook-time events are built once with hook-time facts and the same event ids before hold or send (`prepareForward`, `:323-335`). Identity fields are rewritten at replay.
- Convention for new behaviour in this area: `docs/ARCHITECTURE-OTLP-PLUGIN.md` defines the adapter dispatch contract; the repo guides require `@/` imports, `.js` extensions, `logger`, no `any`.

### Task Statements Checked Against the Code

Each ticket claim, checked at HEAD 2bb5ebbc:

- Claim 1 (daemon binds port with the awaiting-login listener, 401 to every request): **holds**. `proxy-daemon.ts:152-171`, `awaiting-login-listener.ts:92-105`. Detail the ticket omits: `/health` answers 200 with `analytics.credentials: 'stale'`; the wrong gateway key gets "Invalid API key"; swap-in is on the watcher tick (30 s) via `recoverAfterSignIn`, not on a login signal.
- Claim 2 (the 401 makes forwardOtlpEventsToSpool return false): **holds**. `utils.ts:106-111`. Added: it also sets `undelivered.value` for that 401, but only when `deliver()` passed the option (hold opt-in).
- Claim 3 (deliver() holds only when holdsUntilDelivered(); claude-code-otlp returns true only for a fresh SessionStart; UserPromptSubmit is dropped): **holds**. `OtlpAgentAdapter.ts:261-273`, `claude-code-otlp.plugin.ts:296-299` (`source` `startup` or `clear`, not `resume` or `compact`). "Does not need spool acceptance" holds: `requiresSpoolAcceptance` is false for Claude, so the failed forward only logs at debug and `finalize(false)` runs.
- Claim 4 (SessionStart ran with no owner: no record, nothing to hold): **differs at HEAD**. The ticket's 771e766d predates #956 (ca24ac71, stored destination, 4 commits before HEAD). At HEAD `stamp.ts:217-218` returns `no_credentials` with `pending` when a stored destination (written by `proxy connect`) names an environment and owner, and `OtlpAgentAdapter.ts:294` then holds the events through `holdForOwner` ("held for this login", `pendingStored`). The "evidence record unavailable (no_credentials); event not enqueued" line appears only when no `pending` is returned: no stored destination and a connection record exists (recorded-profile destination, `stamp.ts:147-149`), a `none` destination, or a `pendingForDestination` failure. The ticket's scenario (proxy connected, home in the 771e766d shape) is that case. Unverified for HEAD: whether `proxy connect --claude-otlp` at HEAD always writes the stored destination, and whether the no-login SessionStart's `resolveDestination()` returns it. `backgroundDestination` (`destination.ts:80-87`) says so for a stored one, but no run was made.
- Claim 5 (first prompt: the record is created by the prompt hook): **holds by the code**. The stamp runs after the wait (`OtlpAgentAdapter.ts:194` before `:214`) and the login then exists; the SessionStart hook has no `owner` at its stamp.
- Claim 6 (no daemon-side retry or hold for the prompt batch; no spool or pending files for prompt 1): **holds**. Without `hold`, `undelivered` is not even passed (`:263`); no queue write.
- Claim 7 (impact: other hooks, tool hooks and a quick second prompt in the same window, are lost the same way; "not run"): **holds by the code**. Every non-SessionStart hook uses the default `holdsUntilDelivered()===false`; this includes `UserPromptSubmit`, `PreToolUse`/`PostToolUse` and `Stop`. Exception: a handler with a cursor and `finalize(accepted)` (e.g. the Stop path at `claude-code-otlp.plugin.ts:725`) does not commit on `accepted=false`, so the next hook re-derives its events (`OtlpAdapterDeps` comment, `OtlpAgentAdapter.ts:201-205`). Not verified here which of Claude's events use `finalize`.
- Claim 8 ("`tests/integration/analytics-auth-gate-after-logout.test.ts`", PR #877): **contradicted for this branch**. No such file in `tests/integration/` (only `analytics-auth-gate.test.ts`, 215 lines, UserPromptSubmit generic gate with exit codes 0 and 2; it does not run the daemon). No hit for "after-logout" in `src` or `tests`. The only unit coverage of the hold is under Existing Coverage (section 4).
- Claim 9 ("the first prompt waits for the sign-in and does not block"): **holds**. `claude-code-otlp.plugin.ts:749-775` (`ok` -> forward). A sign-in that does not complete within `waitMs` blocks the prompt (`promptAuthBlock`).
- Related tickets EPMCDME-18345 and EPMCDME-18347: **unverified** (Jira only; not in this repository). Nothing in the repository names them.

### Consumers of Changed Contracts

Contracts the fix would likely touch (named by the ticket's root cause):
- `holdsUntilDelivered(input)` (protected, `OtlpAgentAdapter.ts:488`). Overrides: only `claude-code-otlp.plugin.ts:296`. Other `OtlpAgentAdapter` subclasses (copilot-chat-otlp, copilot-cli-otlp, and the other registered adapters) inherit `false`. Also read at `OtlpAgentAdapter.ts:261`, `:298` (project-unresolved start hold) and `claude-code-otlp.plugin.ts:156` (`recoverWithoutDaemon`). Widening it changes all three effects at once; the second is the unresolved-start hold (`holdUnresolvedStart`, `markOwnerlessSessionStart`), the third the recorded-profile login and event identity.
- `forwardOtlpEventsToSpool` `undelivered` option and its 401 semantics (`utils.ts:63-122`). Consumers: `OtlpAgentAdapter.ts:217-267`; `hook.ts:1737-1740` wraps it for session proxy intake; the type is in `types.ts:800`. Tests: `src/agents/plugins/__tests__/otlp-forward.test.ts`.
- Owner-pending entry shape `undelivered?: true` (`owner-pending.ts:36`): written by `holdUndelivered`; read by `owner-pending-replay.ts` (expiry reason `:20`, `:62`), `consent-refusal.ts`, `session-lines.ts` (`proxy analytics` display), `otlp-intake.ts:223` (session-proxy hold). Kept as is unless the entry shape changes.
- `AwaitingLoginListener` 401 for `/v1/analytics/` (`awaiting-login-listener.ts:102`) and the watcher swap-in (`watcher.ts:88`, `proxy-daemon.ts:317`): consumers are the proxy daemon, `src/cli/commands/proxy/doctor/compose.ts` and `sso-session-expiry.plugin.ts` (all mention awaiting login). The listener's `analytics.credentials: 'stale'` health body is read by the daemon health check. None found other callers.
- Ticket statement "Only the session's later prompts are collected": unaffected by contract change; analytics side (`completeness-gate.ts`, `delivery-state.ts`) not read.

### Architecture and Layers Affected

- CLI hook command (`src/cli/commands/hook.ts`, `resolveCollection` in `src/cli/commands/shared/analytics-collection/`) -> agent plugin (`claude-code-otlp.plugin.ts`) -> core adapter (`OtlpAgentAdapter.ts`) -> evidence (`src/agents/core/evidence/stamp.ts`, `owner-pending.ts`) -> sender (`src/agents/plugins/utils.ts`) -> background daemon (`src/bin/proxy-daemon.ts`, `awaiting-login-listener.ts`, `watcher.ts`) -> SSO proxy OTLP plugin and spool (`src/providers/plugins/sso/proxy/plugins/otlp.plugin.ts`, `otlp-spool/*`).

### Integration Points

- Hook process <-> daemon over HTTP (`/v1/analytics/hooks`, gateway key from daemon state `~/.codemie`); hook process -> owner-pending directory (`pendingOwnerDir()`) -> daemon replay (`processPendingOwner` tick in `otlp.plugin.ts`).
- SSO credentials: `resolveHookCredentials` (`src/agents/core/hook-credentials.js`, with `recordedProfile`), `resolveSSOAuth` in `proxy-daemon.ts:183`.
- No external services other than the CodeMie analytics backend (not touched by the hook).

### Patterns and Conventions

- `OtlpAgentAdapter` template method (`evaluate` per event, `holdsUntilDelivered`, `requiresSpoolAcceptance`, `recordGate`, `onHookError` overrides); commit-after-send with `finalize(accepted)`.
- Single send call site, `ForwardDecision`-returning handler per native event (`AGENTS.md`, OTel section; `docs/ARCHITECTURE-OTLP-PLUGIN.md`).
- Atomic temp-file-and-rename queue writes (`owner-pending.ts`).

---

## 3. Documentation Findings

### Guides and Architecture Docs
- `.ai-run/guides/architecture/architecture.md`, `.../development/development-practices.md`, `.../integration/external-integrations.md` were not re-read in depth (AGENTS.md summarises them: `@/` imports, `.js` extensions, `logger.debug`, specific error classes, `getCodemiePath()`).
- `docs/ARCHITECTURE-OTLP-PLUGIN.md:179` (the hold and its 401 definition; quoted above) and `docs/ARCHITECTURE-PROXY.md` (daemon, §6.15 stored destinations); both would need updating if behaviour changes (the OTLP doc's "for a hook that opts in" sentence).

### Architectural Decisions
- #897 (EPMCDME-17854): a fresh start is held when the daemon is certainly not reached (`OtlpAgentAdapter.ts:248-253`, `:484-487`).
- #956 (ca24ac71): stored background destination; login-less hold bound to a destination (`stamp.ts:111-151`).
- No ADR files read; the decisions are in doc comments and the OTLP doc.

### Derived Conventions
- Hold decisions live in the core adapter, per-event opt-in in the plugin; replay is daemon-side only; event ids are stable between hold and replay, so the backend dedups.

---

## 4. Testing Landscape

### Existing Coverage
- `src/agents/core/__tests__/OtlpAgentAdapter.test.ts` and `src/agents/plugins/__tests__/otlp-forward.test.ts` mention `holdsUntilDelivered` and `undelivered`; `otlp-spool/__tests__/owner-pending-retention.test.ts`, `evidence-lifecycle.test.ts`, `sweep.test.ts` and `otlp.plugin.segments.test.ts` cover held entries on the daemon side.
- `tests/integration/analytics-auth-gate.test.ts`: generic UserPromptSubmit gate only (exit 0 and 2, marker file), no daemon, no OTLP hold.
- Not found on this branch: `tests/integration/analytics-auth-gate-after-logout.test.ts` (searched `tests/` and `src/`).

### Testing Framework and Patterns
- Vitest; dynamic-import mocking after setup (`.ai-run/guides/testing/testing-patterns.md`, via AGENTS.md). The ticket's reproduction ran a real daemon in an isolated CodeMie home with a mock backend.
- Task instructions: no tests are to be written or run.

### Coverage Gaps
- No test for the awaiting-login daemon window with a non-SessionStart hook; none found for the stored-destination SessionStart hold with a signed-out daemon (grep of the test names was not exhaustive).

---

## 5. Configuration and Environment

### Environment Variables
- `CODEMIE_DEBUG` (logging); `CODEMIE_SESSION_ANALYTICS_*` and `CODEMIE_SYNC_API_URL` feed the session-proxy destination (`destination.ts:57-70`). Retention window from `heldRetentionMs()` (`otlp-spool/spool-config.ts:48`, 24 h).

### Configuration Files
- `~/.codemie/background-destination.json` (stored destination), proxy daemon state (`readState()`, with `gatewayKey`, `health`), Claude `settings.json` hooks with a prompt timeout (`readPromptHookTimeoutSeconds`, bounds the wait); `.codemie/codemie-cli.config.json` (profiles, locally modified in the working tree).

### Feature Flags and Deployment Concerns
- None found for this path. The watcher interval (30 s) and `maxRestartAttempts: 3` are constants in `proxy-daemon.ts:303`.

---

## 6. Risk Indicators

- Ticket Root cause bullet 4 (SessionStart "no record, nothing to hold") is outdated at HEAD for homes with a stored destination (see Section 2, claim 4); a fix scoped to the 771e766d reading could duplicate the `holdForOwner` path.
- The 401 hold applies to the batch via `holdsUntilDelivered`, which also gates `recoverWithoutDaemon` and the unresolved-start hold (`OtlpAgentAdapter.ts:298`, `claude-code-otlp.plugin.ts:156`): one predicate drives three behaviours.
- A held undelivered batch replays "behind bytes a later hook already put in the spool": a held first prompt is out of order with prompt 2 (`docs/ARCHITECTURE-OTLP-PLUGIN.md:179`). The ticket's expectation that the session shows "first prompt, prompt count and start" depends on how the backend orders and assigns the first prompt and start time (backend not in this repository, unverified).
- The entry is bound to `fp` plus `api_identity` (`owner-pending-replay.ts:94-98`); a held prompt written by a login that differs from the daemon's later login would not replay and would expire after 24 h.
- Speculative: a hold for a hook with a stamped record and a 401 rests on the same "certainly not taken" rule, so it excludes timeouts: a sign-in landing mid-send would leave the batch lost in the same way.
- Speculative: the `holdUndelivered` queue write for each hook in the window multiplies on-disk entries (tool hooks fire often); the queue has a size cap (`enqueuePendingOwner` returns false when "queue full", `OtlpAgentAdapter.ts:476`), so a long window could exceed it.
- Missing coverage: the named integration test is not in this branch; the reproduction harness (mock backend, held sign-in lock) is not on disk here.
- The working tree has local modifications (`.codemie/codemie-cli.config.json`, `bin/codemie-*-acp.js`) unrelated to the task; the run dir `docs/superpowers/tasks/2026-12-04-...` is untracked.
- Existing mechanism kept in place by a task statement: the ticket's expected result says "collected once the daemon has the login", which keeps the daemon-side replay (`processPendingOwner`) and the owner-pending queue as the delivery path; consumers listed under Consumers of Changed Contracts.

---

## 7. Summary for Complexity Assessment

The defect sits across four layers: the Claude OTLP plugin (`holdsUntilDelivered`), the core adapter (`OtlpAgentAdapter.deliver`/`holdUndelivered`), the sender (`utils.ts`) and, indirectly, the daemon (awaiting-login listener, watcher, owner-pending replay). The needed machinery already exists in the code: the 401 is classified as "undelivered" by the sender, `holdUndelivered` writes it to the owner-pending queue, and the daemon replays it. What is missing is that only a fresh SessionStart opts in, so the file change surface for the prompt part looks small (the predicate and the code around `deliver`). The SessionStart part is partly done at HEAD through the stored destination (#956); whether it is done in the ticket's scenario is unverified.

Novelty is low: the hold pattern, replay, retention and docs exist. The risk is in side effects: the predicate is shared by three behaviours, replay order, event identity of held events, queue volume for hooks that fire often, and the `fp`/`api_identity` match at replay. Coverage: unit tests around adapter holding and spool retention exist; the named after-logout integration test is absent from this branch, and no test runs a real awaiting-login daemon with a hook other than a SessionStart.

Docs: `docs/ARCHITECTURE-OTLP-PLUGIN.md:179` states the contract and would change with the behaviour; the ticket's root cause needs a correction for claim 4 before it is used as a spec input.

---

## 8. External References

- `ticket.md` (the run dir): resolved, read in full; its facts are quoted in Section 1 and checked in Section 2.
- Jira EPMCDME-18043, EPMCDME-18345, EPMCDME-18347 and PR #877/#896/#897: not reachable from the filesystem; only the commits #897 (`a3de11ce`) and #956 (`ca24ac71`) are in the git log. `771e766d` resolved and is an ancestor of HEAD (26 commits older).

## Facts Added by Review

Researched for the names the spec relies on, after the analysis above was written. Read like the facts layer; where a line here contradicts one above, this one was read later.

- `BACKGROUND_CONNECTORS` (`:68`) is built from `ANALYTICS_AGGREGATES` members (`analytics-clients.ts:55-80`). `--claude-otlp` has members `claudeDesktop`, `vscodeClaudeCode`, `claudeCodeOtlp` (`analytics-clients.ts:60`). So `--claude-otlp` is a background connector. `hasBackgroundConnector(targets)` (`:71`) is true for it. VS Code BYOK, Codex Desktop and oh-my-pi are not (`:62-67`).
- `resolveConnectProfile(hasBackgroundConnector(activeTargets), opts)` at `connect-orchestrator.ts:1200`. For a background connector it calls `chooseConnectProfile` (`:212-249`), which returns the profile plus the `stored` value (or `null`). An unreadable stored file throws `ConfigurationError` naming the file, before any side effect (`:213-219`).
- `confirmConnectDestination(resolved, opts)` at `connect-orchestrator.ts:1248`, only when `'stored' in resolved` (background connector). Its decline return (`null`) aborts connect (`:1249`).
- No stored destination: `changed: true`. Same destination (`sameDestination`) with a different `loginUrl`: `changed` and `replaced`. A different destination: `--yes` prints one line; interactive asks "Replace the background destination?"; non-interactive without `--yes` throws. `replaced` makes connect restart the daemon (`connect-orchestrator.ts:1311`).
- Save path (`destinationSaver`, `connect-destination.ts:443`): returns a function that writes `connect.destination` once, only when `changed`, via `writeStoredDestination` (`stored-destination.ts:72-90`). A failed write becomes a failed `Background destination` result, not a throw (`:449-452`). Call sites in `connect-orchestrator.ts`:
- What the file holds (`stored-destination.ts:18-25, 86`): `{version:1, project, environmentUrl, owner, loginUrl, savedAt}`, mode 0700 directory, atomic replace under a pid lock, refuses to overwrite an unreadable file. No credentials. Path `getCodemiePath('background-destination.json')` (`:32-34`).
- Hook side, destination: `OtlpAgentAdapter.ts:173-174` resolves `deps.resolveDestination` (`hook.ts:1737`, `collection.destination()`, `backend.ts:13`) to `backgroundDestination()` (`destination.ts:80-109`). A readable stored destination answers by value: `{project, environmentUrl, owner, source:'background'}` (`:84-87`). An unreadable one returns `null`. None stored with a connection record builds it from the recorded profile. None stored and no record returns `null`.
- Hook side, credentials: `stampEvidence` (`stamp.ts:204-261`) calls `resolveHookCredentials({recordedProfile, destination})` (`hook-credentials.ts:45-61`). For a background or null destination (`readsDaemonState`, `destination-source.ts`) it reads the stored destination first: unreadable gives `null`; stored gives `credentialsOfStoredDestination` (`:64-67`), which is the login at `stored.loginUrl` via `usableLoginFor` (`destination-login.ts`). `usableLoginFor` needs the same API identity as `environmentUrl` and a verified email equal to the stored `owner`. Signed out gives no login, so `null`.
- No login: `stamp.ts:217-219` returns `{ok:false, reason:'no_credentials', ...pendingForDestination(...)}` (`:121-135`). `holdBinding` (`:138-151`) with a `source:'background'` destination returns `bound(destination)`, `{fp: spoolSegment(d), environmentUrl}`, only when `readStoredDestination()` is `stored` and the destination has environment and owner (`:143-147`). It returns `null` (no `pending`) when the destination came from the recorded profile with nothing stored (`:147`). With no destination resolved: no hold when stored is `none` and a connection record exists (`:149`); otherwise `NO_DESTINATION_HOLD` (`:150`).
- Adapter side: `prepareForward` (`OtlpAgentAdapter.ts:287-296`). `stamp.pending` on a background destination goes to `holdForOwner` (`:424-448`) and enqueues in the owner-pending queue (`enqueuePendingOwner`) bound to `pending.fp`; on success it logs the warn "owner not resolved yet ... held for this login" and returns `{events: [], pendingStored: true}`. This branch is not conditioned on `holdsUntilDelivered`: it holds any hook that has `evidenceInputs` and a `pending`, not only a SessionStart. The session-proxy branch (`:289`) uses `ownerPendingBatch` instead.
- Pinned by existing tests: `src/agents/core/evidence/__tests__/stamp.test.ts:167-201` (stored + no login gives the pending hold bound to the destination; connection record and none stored gives `{ok:false, reason:'no_credentials'}` with no `pending`; neither gives `NO_DESTINATION_HOLD`).
- `ensureOtlpProxy` (`otlp-cold-start.ts:186-190`) refuses to start the daemon when the stored record is unreadable.
- `handleLogout` (`src/cli/commands/profile/auth.ts:103-120`) only calls `clearSSOAuth(url)`. No code under `src/` other than `stored-destination.ts` names `background-destination.json`; grep for unlink, rm, remove or delete of the stored destination found none. The file survives `codemie profile logout`.
- Stored destination answers by value, whatever profile, daemon or folder say now (`destination.ts:72-79`, `hook-credentials.ts:27-30`). Reason recorded in those comments; the alternative (read daemon state or profile) is kept only when nothing is stored.
- An unreadable stored file never falls back and is never overwritten (`stored-destination.ts:9-14, 82-84`; `destination.ts:83`; `hook-credentials.ts:51`; `daemon-analytics.ts:46-49`; `otlp-cold-start.ts:187`).
- Hold binding is the destination's spool segment (environment + owner hash), not a login fingerprint (`stamp.ts:111-120`, `destination.ts:126-129`). Retention 24 h (`stamp.ts:115`, `connect-destination.ts:355`).
- A home with a connection record and no stored destination is deliberately not held (`stamp.ts:117-119, 147-149`).
- `proxy connect` is the only writer and the write happens after a target is wired (`connect-orchestrator.ts:1333-1335`, `connect-destination.ts:1-5`).
- Spec: "with a stored background destination (written by `proxy connect`, `connect-destination.ts:449`) ... `stampEvidence` returns `no_credentials` with `pending` and `holdForOwner` holds the events for the destination's owner (`stamp.ts:121-151`, `OtlpAgentAdapter.ts:294`)": **holds**. `:449` is the `writeStoredDestination` call inside `destinationSaver`; `stamp.ts:217-219, 138-151`; `OtlpAgentAdapter.ts:294` is the `holdForOwner` branch.
- Spec open risk: "whether a no-login SessionStart resolves it": **holds** from the code path above (`backgroundDestination` returns the stored value with `source:'background'`; `stamp.test.ts:167-176`). Not exercised end to end here.
- Spec: "holds ... homes with only a connection record and no stored destination are not held": **holds** (`stamp.ts:147-149`; `stamp.test.ts:188-201`).
- Spec: hold is for the SessionStart only through `holdsUntilDelivered`: **partly contradicted for the no-login branch**: the no-login `holdForOwner` branch (`OtlpAgentAdapter.ts:294`) is not gated by `holdsUntilDelivered`. It applies to any hook whose stamp returns `pending`. (`holdsUntilDelivered` gates only the unresolved-start hold at `:298` and the delivery-failure hold the spec cites at `:261`.) Recorded as a fact, no verdict.
- `resolveConnectProfile`, `confirmConnectDestination`, `destinationSaver`, `hasBackgroundConnector`, `PROFILE_SOURCE_LABELS`, types `ConnectDestination`, `DestinationValue`: `connect-orchestrator.ts:115-121` (uses at `:1200, 1225, 1248, 1335`).
- `listSsoProfileNames`: `analytics-project-report.ts:31,157`.
- `confirmReplace`: `confirm-action.ts:7,31`.
- Hook: `destination.ts:82` (`backgroundDestination`), `hook-credentials.ts:50`, `stamp.ts:145`, `identity-fields.ts:170` (pinned-project binding), `otlp-cold-start.ts:187`.
- Daemon: `daemon-analytics.ts:43` (sync URLs), `spool-walk.ts:44,64` (`forwardingLogin`, `noDestinationReplay`), `tick-processor.ts:245` (`applyStoredDestinationRefusals`), `cowork-attribution.ts:41`.
- CLI: `session-lines.ts:171`, `analytics-project-report.ts:82`, `analytics-resend-command.ts:89`, `connect-consent.ts:72`, `analytics-consent-command.ts:71,147,175` (via `backgroundDestination`).
