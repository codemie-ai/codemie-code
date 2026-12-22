# Technical Research

**Task**: sso proxy-watcher detached-login backoff
**Generated**: 2026-12-21
**Research path**: filesystem (repo D:\Projects\codemie-code, branch EPMCDME-19356_sso-tab-backoff = origin/main 1a2e09bb, v0.17.9)

---

## 1. Original Context

Summary: CodeMie CLI endlessly opens a new SSO sign-in browser tab every 2.5 minutes while the session is expired and nobody answers it

When the SSO session expires while the user is away, the CodeMie CLI proxy daemon keeps opening a new browser sign-in tab. It opens one about every 2.5 minutes for as long as the session stays expired. After a long idle period the user comes back to dozens of "CodeMie Authentication" / "EPAM AI/Run CodeMie" tabs. On 19 Dec the daemon opened 50 tabs in about 2 hours (20:36 to 22:40 UTC).

The tabs are opened by the proxy's own health check, not by a user action:
* The watcher in the proxy daemon deep-checks the proxy every 30 seconds by calling /v1/llm_models through the proxy.
* Once the session is expired, that call goes through the SSO session-expiry plugin, which starts a detached browser sign-in.
* The login lock only blocks a new sign-in while one is in progress (at most 150 seconds) and for 30 seconds after an attempt starts.
* When the sign-in times out unanswered ("Authentication timeout - no response received"), the next health check opens another tab.
* There is no limit on these repeats and no setting to turn the automatic browser sign-in off.

Preconditions: CodeMie CLI (@codemieai/code), SSO profile (provider ai-run-sso), https://codemie.lab.epam.com. Proxy daemon started 14 Dec (version before 0.17.8). Same code in 0.17.9 and on main at 1a2e09bb. Claude Code with CodeMie hooks (codemie hook --agent claude-code-otlp). Windows 11.

Expected Result: While nobody is at the machine, an expired session opens at most one sign-in tab. The next tab opens only when the user acts: sends a prompt, runs `codemie profile login`, or completes the open tab.

Actual: new tab every ~2.5 min, 50 tabs in 2 h; 49 ended "Authentication timeout - no response received"; each tab logged "[SSO] Opening browser for authentication" right after "[proxy-watcher] Proxy unhealthy: SSO session expired"; a prompt sent meanwhile is blocked with "Your CodeMie sign-in session has expired ...". Cycle: sign-in times out after 150 s, next health check 30 s later opens a new tab. Logs 14–18 Dec have no "Opening browser for authentication" line.

Code on main (1a2e09bb):
* src/cli/commands/proxy/watcher.ts: deep check every 30 s (intervalMs 30000). The isAwaitingLogin guard skips the check only while a failed restart holds the port, not when the running proxy gets an expired session.
* src/cli/commands/proxy/health-check.ts: the deep check calls /v1/llm_models?include_all=true through the proxy, so it passes through the session-expiry plugin.
* src/providers/plugins/sso/proxy/plugins/sso-session-expiry.plugin.ts: on an oauth2 redirect or session 401 it calls startDetachedSsoLogin. Header comment: "Without a completed sign-in the 401 is acted on again, so a user who ignored the browser tab still recovers".
* src/providers/plugins/sso/sso.detached-login.ts: LOCK_MAX_AGE_MS = 150_000 and COOLDOWN_MS = 30_000. After an unanswered attempt only the 30-second cooldown applies.
* No env var or setting turns automatic browser sign-in off.

Affected Areas: proxy daemon and watcher (watcher.ts, health-check.ts); SSO session-expiry plugin; detached SSO login and login lock (sso.detached-login.ts); Claude Code hooks (prompt-time sign-in); background requests: health checks, telemetry, OTLP.

Acceptance Criteria:
1. Given the SSO session is expired, when the proxy watcher's health check gets the expired-session response, then no browser sign-in is started and the daemon state records "SSO session expired".
2. Given a sign-in started in the background timed out or failed with no user response, when later background requests (health checks, telemetry, OTLP) hit the expired session, then no new tab opens for at least 15 minutes. The wait doubles after each further unanswered attempt, up to 1 hour.
3. Given the session is expired and the backoff from AC2 is active, when the user sends a prompt or runs `codemie profile login`, then a sign-in starts at once (or the one already in progress is reused).
4. Given the session is expired and the user is idle for 2 hours, then at most 4 sign-in tabs are opened in that time.
5. Given the user completes a sign-in, then the proxy recovers on the same port without a restart, as it does today.
6. Unit tests cover the watcher (health check starts no sign-in), the session-expiry plugin (marked health-check request gets the 401 without a sign-in) and the login lock (backoff after unanswered attempts, user-initiated sign-in not blocked).

Focus: how requests are classified as background vs user (headers like X-CodeMie-Client / request origin, OTLP/telemetry/hook paths), where prompt-time sign-in is triggered in the Claude Code hook, how startDetachedSsoLogin and its lock file record attempt outcome (timeout vs success), how `codemie profile login` interacts with the lock, existing test files and helpers for these modules, and how the daemon state file records health status.

---

## 2. Codebase Findings

### Existing Implementations

**Purpose A: "Don't open a browser sign-in again too soon / while one runs" (throttle)**
- `startDetachedSsoLogin(url)` — `src/providers/plugins/sso/sso.detached-login.ts:364`. Acquires `~/.codemie/sso-login.lock` (`getLockPath`, `sso.login-lock.ts:28`), spawns `dist/bin/sso-login.js --url` detached, rewrites the lock with child pid + `startedAt` (:385). Returns `'started' | 'in-progress' | 'cooldown' | 'signed-in-recently' | 'failed'` (:21). Takes only a URL: no caller identity, no reason.
- `blockingOutcome` — `:165-192`. Rules: `succeededAt` set → `signed-in-recently` for 30 s after success, same URL only (:170-182); otherwise `in-progress` while `age < 150 s` AND child pid alive (:185); else `cooldown` while `age < 30 s` from **`startedAt`** (:188); else lock is replaced. `failedAt`/`error` are **not** read by this decision.
- Constants `LOCK_MAX_AGE_MS = 150_000`, `COOLDOWN_MS = 30_000` (:23-24). No attempt counter, no backoff, no per-caller policy anywhere in the lock.
- Consumers of `startDetachedSsoLogin` (all): `sso-session-expiry.plugin.ts:240` (proxy, any rejected upstream response), `src/bin/proxy-daemon.ts:214` (`promptSignIn`, awaiting-login listener), `sso.auth-gate.ts:174` (prompt-time gate, used by hooks). All share one lock file across processes.
- Separate loop guard in the plugin: in-memory `rejected401` (`sso-session-expiry.plugin.ts:180, 259-270`) passes a repeated 401 through only within 120 s (`LOOP_GUARD_WINDOW_MS`, :83) after a **completed** sign-in that returned the same credential; a redirect clears it (:194). Does nothing after an unanswered attempt.
- Separate, unrelated lock for MCP auth: `~/.codemie/mcp-auth.lock` (docs/AUTHENTICATION.md:340).

**Purpose B: "Record how a sign-in attempt ended" (timeout vs success)**
- Child `src/bin/sso-login.ts`: `LOGIN_TIMEOUT_MS = 120_000` (:12) → `CodeMieSSO.authenticate({quiet:true})`; on failure `releaseLoginLockOnFailure(error)` (:30) stamps `failedAt` + `error` (`sso.detached-login.ts:289-299`); on success `releaseLoginLockOnSuccess()` stamps `succeededAt` (:263-282). Owner-pid only.
- Timeout text `'Authentication timeout - no response received'` — `sso.auth.ts:399`; `[SSO] Opening browser for authentication` logged at `sso.auth.ts:92` (same code path for detached child and `profile login`).
- `LoginLock` shape — `sso.login-lock.ts:7-26`: `pid, startedAt, url?, succeededAt?, lastSucceededAt?, lastSucceededUrl?, failedAt?, error?`. `readLock` (:32-51) drops unknown fields, so any new field must be added there. A replacing lock carries only the last success (`carriedFields`, :71); failure history is lost on replacement.
- Readers of outcome: `waitForDetachedSsoLogin` (:305-332, hooks), `getLastSignInAt` (`sso.login-lock.ts:84`, used by plugin loop guard and auth gate).

**Purpose C: "Tell background traffic from user traffic"**
- Gateway key client naming: `clientOfGatewayKey` — `proxy-clients.ts:24`; `Bearer <key>` = shared key (daemon default client, `defaultClientOf` :38), `Bearer <key>.<client>` names one of `PROXY_CLIENTS` (:14). `gateway-key.plugin.ts:51-78` sets `ctx.agentName`/`metadata.gatewayKeyClient` and **strips** `Authorization`.
- Health check sends only `Authorization: Bearer <gatewayKey>` (`health-check.ts:128`) — indistinguishable from a Claude Desktop/default-client request. No health-check/background marker header exists (searched `x-codemie-*` headers: Client, Project, Session-Id, Branch, CLI, etc.; none for origin).
- Only existing background exemption: awaiting-login listener skips sign-in for `/v1/analytics/` paths (`awaiting-login-listener.ts:43, 100-105`).
- OTLP/hooks intake (`/v1/analytics/hooks`, `/v1/analytics/otlp/v1/*`) is answered locally by `otlp.plugin.ts:330-357` `handleRequest` → never reaches `onUpstreamResponse`, so never reaches the expiry plugin. Claude Desktop model discovery answered locally by `desktop-models.plugin.ts:119` (returns 502 on failure, no sign-in). Metrics/OTLP forwarders write the auth marker (`analytics-auth-marker.ts:107`) but start no sign-in.
- Proxy forwards every incoming header upstream except `host`/`connection` (`sso.proxy.ts:424-431`).
- Background-request-normalizer (`background-request-normalizer.plugin.ts`) is model rewriting for Claude Code title-gen; unrelated to auth.

**Purpose D: "User-initiated sign-in"**
- Prompt-time: `hook.ts:680-735` `enforceAnalyticsAuthGate` → `ensureCodeMieSsoAuthOrWait` for `AUTH_WAIT_AGENTS = {claude, gemini}` (:678) else `ensureCodeMieSsoAuth`; Claude Code OTLP plugin `claude-code-otlp.plugin.ts:795-810` `ensureProxyAuth` → `ensureCodeMieSsoAuthOrWait`; copilot-chat-otlp `:244`, copilot-cli-otlp `:495` → `ensureCodeMieSsoAuth`. Gate (`sso.auth-gate.ts:128-186`) calls `startDetachedSsoLogin` when no credentials or marker applies; waits only on `started`/`in-progress` (:200). On `cooldown` the hook shows "previous sign-in attempt did not complete. Run `codemie profile login`" (`sso.detached-login.ts:434-435`).
- `codemie profile login` — `src/cli/commands/profile/auth.ts:63-101`: calls `CodeMieSSO.authenticate` in-process; **never reads or writes `sso-login.lock`**; on success clears the analytics marker (`sso.auth.ts:116-120`).

**Purpose E: "Daemon records health in its state file"**
- `persistState` (`proxy-daemon.ts:158-169`, serialised, tmp+rename). Watcher `onGiveUp` → `{health:'unhealthy', healthReason}` (:441-443); `onHealthy` → `health:'ok'` + `lastHealthyAt` (:434-440). Watcher calls `onGiveUp` once per unauthorized streak (`watcher.ts:114-118`).
- Readers of `health`/`healthReason`: `proxy/doctor/compose.ts:148-169`, `analytics/health/compose.ts:128`, `daemon-stop-identity.ts:156` (prefix list `NO_LISTENER_REASONS`, `health-reasons.ts:14`), `daemon-manager.ts:53` type.

### Decisions Already in the Code

- Proxy acts on server rejection alone, no local-expiry confirmation (plugin header :11-18, live repro 2026-10-16).
- A failed/unanswered attempt is deliberately retried: "Without a completed sign-in the 401 is acted on again, so a user who ignored the browser tab still recovers" (plugin :35-37). Cooldown semantics on failure are "unchanged" by `releaseLoginLockOnFailure` (`sso.detached-login.ts:286-287`).
- Post-success lock is stamped, not removed, to damp bursts (PR #655, :253-262).
- Watcher skips the deep check only while `awaitingLogin` is set (`watcher.ts:91-94`, `proxy-daemon.ts:451`); `awaitingLogin` is set whenever `proxy.start()` throws `AuthenticationError` for an SSO daemon — initial start or restart (`proxy-daemon.ts:225-245`). Recovery from awaiting mode = `credentialsAvailable()` → `restartProxy()` (:445-449).
- Health check classifies 401/403 and HTML 200 as `unauthorized` (`health-check.ts:131-158`); the expiry plugin turns a redirect into a 401, so the watcher sees a 401.
- Lock is one cross-process file; in-process decisions serialised per path (`serialiseLockDecision`, :200-219). Convention for lock writes: `writeLockAtomically` (tmp + `renameWithRetry`, :132-140).
- Convention for request origin: client named by gateway key suffix (`proxy-clients.ts:1-5`); background analytics recognised by path prefix (`awaiting-login-listener.ts:100`).
- Settings via `CODEMIE_*` env read with `getConfigValue` (hook.ts) or `process.env`; no auto-sign-in toggle exists (searched `NO_BROWSER|AUTO_LOGIN|autoLogin|DISABLE_.*LOGIN`).

### Task Statements Checked Against the Code

- "deep-checks every 30 seconds via /v1/llm_models through the proxy" — holds (`watcher.ts:58`, `proxy-daemon.ts:431`, `health-check.ts:127`).
- "goes through the session-expiry plugin, which starts a detached sign-in" — holds (`sso-session-expiry.plugin.ts:218-240`).
- "isAwaitingLogin skips only while a failed restart holds the port" — partly contradicted: it is set whenever the real proxy could not start for lack of SSO credentials, at initial start too (`proxy-daemon.ts:231-243`). The core point holds: not set when a running proxy sees an expired session.
- "lock blocks … at most 150 s and 30 s after an attempt starts" — holds (`sso.detached-login.ts:185-188`); `in-progress` also requires the child pid to be alive.
- "sign-in times out after 150 s" — contradicted: child timeout is 120 s (`sso-login.ts:12`); 150 s is `LOCK_MAX_AGE_MS` and the hook wait `SSO_LOGIN_WAIT_MS` (:35). Since cooldown counts from `startedAt`, after a 120 s timeout the 30 s cooldown has already elapsed: the next tick replaces the lock at once. Consistent with the observed ~2.5 min cycle (120 s + up to 30 s tick).
- "no limit on repeats, no setting to turn off" — holds (no counter in `LoginLock`; no env toggle found).
- AC1 "daemon state records 'SSO session expired'" — the current reason already contains that text (`health-check.ts:136`), recorded once per streak (`watcher.ts:115-118`).
- AC2 "background requests (health checks, telemetry, OTLP)" — OTLP/hooks intake never reaches the plugin (handled locally, `otlp.plugin.ts:330`); daemon-side sign-in starters are only the plugin and `promptSignIn`. Telemetry forwarders mark the auth invalid without starting a sign-in.
- AC3 "`codemie profile login` starts at once" — keeps in place: `profile login` bypasses the lock today (`profile/auth.ts:77`); prompt-time gate goes through the same lock as background callers (`sso.auth-gate.ts:174`).
- AC5 "recovers on the same port without restart, as today" — holds for a running proxy: credentials re-read via `CredentialRefresher` and superseded-credential replay (`sso-session-expiry.plugin.ts:196-216`); awaiting mode recovers via in-process `restartProxy` on the pinned port.
- "Logs 14–18 Dec have no Opening browser line", "daemon started before 0.17.8" — unverified (user logs outside repo).
- Header comment quote — holds verbatim (plugin :35-37).

### Consumers of Changed Contracts

- `startDetachedSsoLogin` / `DetachedLoginOutcome` (if signature or outcomes change): plugin :240, `proxy-daemon.ts:214`, `sso.auth-gate.ts:174`; `describeLogin` switch (`sso.detached-login.ts:421-447`, compile-time exhaustive `never`), `sessionExpiredMessage` (plugin :91, also used by `proxy-daemon.ts:218`), gate wait condition (`sso.auth-gate.ts:200`).
- `LoginLock` / `readLock` (if fields added): `blockingOutcome`, `sameLock` (:143-148, compares pid/startedAt/succeededAt/failedAt), `lastSignInOf`/`carriedFields`, `getLastSignInAt`, `waitForDetachedSsoLogin`, `discardAttempt` (:339-356, writes `startedAt: 0`). Older CLI versions (hooks of another install) read the same file.
- `checkProxyHealth` deep path (if a marker header is added): watcher :96, `doctor/compose.ts:231` (deep), `connect-orchestrator.ts:662` (deep); `analytics-command.ts:232` is shallow. Doctor and connect deep checks also trigger the plugin's sign-in today.
- `WatcherCallbacks` (`watcher.ts:17-32`): only `proxy-daemon.ts:341-352` (local) and `:430-453`.
- `healthReason` text: readers listed in Purpose E; `NO_LISTENER_REASONS` prefix matching.

### Architecture and Layers Affected

- CLI daemon layer: `src/bin/proxy-daemon.ts`, `src/cli/commands/proxy/watcher.ts`, `health-check.ts`, `awaiting-login-listener.ts`.
- Proxy plugin layer: `sso-session-expiry.plugin.ts` (priority 11), `gateway-key.plugin.ts`, `sso.proxy.ts` pipeline (`handleRequest` → `onRequest` → upstream → `onUpstreamResponse` :664-670).
- SSO provider layer: `sso.detached-login.ts`, `sso.login-lock.ts`, `src/bin/sso-login.ts`, `sso.auth-gate.ts`.
- Hook layer: `src/cli/commands/hook.ts`, `claude-code-otlp.plugin.ts`, copilot otlp plugins.

### Integration Points

- Shared files under `~/.codemie`: `sso-login.lock`, analytics-auth-status marker (`utils/analytics-auth-status.ts:51`), daemon state file (`--state-file`).
- Upstream oauth2-proxy (302/303 to `/oauth2/start`) and backend "Authentication failed" 401 (`session-rejection.ts`).
- Session proxies (non-daemon) also load the plugin: `BaseAgentAdapter.ts:1385`.

### Patterns and Conventions

- Plugin = `ProxyPlugin` + `createInterceptor` returning a `ProxyInterceptor` (`plugins/types.ts`), registered via `plugins/index.ts`/`registry.ts`; `interceptor.clients` restricts by `agentName` (`sso.proxy.ts:607`).
- Never-throw contracts on detached-login and health-check functions; owner-pid checks on lock updates.

---

## 3. Documentation Findings

### Guides and Architecture Docs
- `.ai-run/guides/testing/testing-patterns.md` (vitest, co-located `__tests__`, `vi.mock` at module level), `.ai-run/guides/architecture/architecture.md`, `development/development-practices.md`.
- `docs/ARCHITECTURE-PROXY.md:1017` (watcher self-healing, state `health`/`healthReason`), `:573` (store login sent upstream so server rejection drives the plugin's re-login); `docs/AUTHENTICATION.md` (no section on detached sign-in throttling).

### Architectural Decisions
- PR #624 (lock race), PR #655 (post-success stamp, cooldown), PR #661 (hook baseUrl), EPMCDME-16568 (post-success message) — cited in code comments. CHANGELOG.md:350: "When the SSO login expires, the proxy keeps its port, answers 401 and opens a browser sign-in instead of stopping".

### Derived Conventions
- Throttle state lives in the shared lock file, not in memory, so hooks and daemon agree.

---

## 4. Testing Landscape

### Existing Coverage
- `src/cli/commands/proxy/__tests__/watcher.test.ts` (227 lines; mocks `../health-check.js`, fake timers; unauthorized-once and awaiting-login skip cases).
- `src/cli/commands/proxy/__tests__/health-check.test.ts` (fetch stubbed; 401/403/HTML cases).
- `src/providers/plugins/sso/__tests__/sso.detached-login.test.ts` (820 lines; real temp dir via mocked `@/utils/paths.js`, mocked `isProcessAlive`/`spawnDetached`, `utimes`; cooldown/in-progress/stale/contention/failure stamp/wait).
- `src/providers/plugins/sso/proxy/plugins/__tests__/sso-session-expiry.plugin.test.ts` (916 lines; mocks detached-login and marker).
- `src/providers/plugins/sso/__tests__/sso.auth-gate*.test.ts` (4 files; `.lock` uses real lock under temp `CODEMIE_HOME`).
- `src/cli/commands/proxy/__tests__/awaiting-login-listener.test.ts`, `src/bin/__tests__/proxy-daemon.test.ts` (462 lines; mocks detached-login, listener, fs).
- Integration: `tests/integration/proxy-daemon-lifecycle.test.ts`, `sso-proxy-replay.test.ts`.

### Testing Framework and Patterns
- Vitest projects `unit`, `cli`, `agent` (`package.json` `test`); `vi.useFakeTimers`, `vi.mocked`, temp dirs via `mkdtemp`.

### Coverage Gaps
- No test of repeated unanswered attempts over time (only single cooldown window); no test distinguishing caller origin at the lock; `src/bin/sso-login.ts` has no unit test; `profile/auth.ts` login has `__tests__/auth.test.ts` but nothing about the lock.

---

## 5. Configuration and Environment

### Environment Variables
- `CODEMIE_HOME` (lock/state location, used by tests); hook inputs `CODEMIE_PROVIDER`, `CODEMIE_URL`, `CODEMIE_SYNC_API_URL`, `CODEMIE_TARGET_API_URL`, `CODEMIE_API_KEY`, `CODEMIE_AGENT` (`hook.ts:682-704`). None governs automatic sign-in.

### Configuration Files
- Daemon state JSON (`--state-file`), `~/.codemie/sso-login.lock`.

### Feature Flags and Deployment Concerns
- None for this area. Watcher interval/attempts hard-coded at `proxy-daemon.ts:431`.

---

## 6. Risk Indicators

- One lock file is shared by background callers (plugin, daemon listener) and the prompt-time gate; a backoff kept only in the lock also affects prompts unless the caller is told apart (`sso.auth-gate.ts:174`) — see Task Statements, AC3.
- The health-check request carries nothing that distinguishes it from a client request; `Authorization` is stripped by `gateway-key.plugin.ts:71-72` and other headers are forwarded upstream (`sso.proxy.ts:424-431`).
- Doctor and connect also run deep checks (`doctor/compose.ts:231`, `connect-orchestrator.ts:662`) and today trigger a sign-in through the plugin.
- `failedAt` is ignored by `blockingOutcome`, and history is not carried on lock replacement (`carriedFields`); `sameLock` compares a fixed field set.
- Older CLI installs (hooks, other daemons) read/replace the same lock with the current rules.
- `describeLogin` is exhaustive over `DetachedLoginOutcome`; its `cooldown` text already sends the user to `codemie profile login`.
- Existing mechanism kept in place: the plugin's intentional "acted on again" retry (plugin :35-37) and in-memory loop guard — see Existing Implementations, Purpose A.
- Speculative: the watcher's `onGiveUp` already records the expected text; AC1 may need no state-format change.

---

## 7. Summary for Complexity Assessment

The tab storm comes from three cooperating pieces: the daemon watcher's 30 s deep check (`watcher.ts`, `health-check.ts`), the session-expiry interceptor that starts a detached sign-in on every rejected upstream response (`sso-session-expiry.plugin.ts:240`), and the shared login lock whose only throttle after a failed attempt is a 30 s cooldown counted from `startedAt` (`sso.detached-login.ts:188`). The child sign-in times out at 120 s (`sso-login.ts:12`), so the cooldown has already elapsed and the next tick opens a new tab. The lock records `failedAt`/`error` but no decision reads them and no attempt history survives replacement. Touched layers: CLI daemon/watcher, proxy plugin pipeline, SSO provider lock/detached login, and (for AC3) the hook-side auth gate; roughly 4–6 source files plus their tests.

Nothing in the request pipeline today marks a request as background vs user: the health check uses the plain shared gateway key, which the gateway-key plugin strips. The only origin rules are the gateway-key client suffix and the `/v1/analytics/` path exemption in the awaiting-login listener. OTLP/hooks intake never reaches the expiry plugin. `codemie profile login` bypasses the lock entirely; prompt-time sign-in goes through the same lock as background callers. Daemon state already records "SSO session expired — …" once per unauthorized streak.

Test posture is strong: dedicated unit suites exist for watcher, health-check, detached-login (real temp-dir lock with mocked process helpers), session-expiry plugin, auth gate (incl. real-lock variant), awaiting-login listener and proxy-daemon. Gaps: no multi-attempt-over-time lock tests, no caller-origin tests, no `sso-login.ts` test. Key risks: shared cross-process/cross-version lock file semantics, deep-check consumers beyond the watcher (doctor, connect), and the plugin's documented intent to retry after an ignored tab.

---

## 8. External References

None named by the task.
