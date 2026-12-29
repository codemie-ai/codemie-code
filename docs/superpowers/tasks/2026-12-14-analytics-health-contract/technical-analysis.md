# Technical Research

**Task**: analytics delivery-health doctor sync consent
**Generated**: 2026-12-14
**Research path**: codegraph
**Workspace**: `/Users/Nikita_Levyankov/repos/codemie-ai/codemie-code` · repo `codemie-code` (branch `feat/analytics-health-contract`) · impact: **affected** (all mechanisms below live here)

---

## 1. Original Context

Verbatim requirements: `docs/superpowers/tasks/2026-12-14-analytics-health-contract/story.md` (Approved). Caller summary, verbatim:

> codemie-code exposes one fast, versioned, secret-free machine-readable analytics-health result for a codemie-managed session: schema version; the collection mode codemie resolved (OTEL, local, not collected); per signal (proxy liveness, OTEL delivery, local sync per target) a level ok/warn/error/unknown, a reason word and the fix command; not-collected (disabled, project excluded, hooks not installed, nothing configured) and held (personal-subscription session without project consent, warn) states. Local sync graded by the last run per target and its age against the schedule; a failed run and a missing/removed/refused job are error, and `codemie doctor` / `analytics sync status` grade the same. Bounded time, unknown for what it cannot check, never leaks the gateway key, webhook URL, credentials or an unredacted git remote. Consumer: the sdlc-factory-floor band (another repository) maps level to colour.

ACs AC1–AC9, NG1–NG3, D1–D5: see story.md (quoted in Section 8).

---

## 2. Codebase Findings

### Existing Implementations

**P1 — Which collection mode applies (OTEL / local / none)**
- `backgroundCollection()` `src/cli/commands/shared/analytics-collection/resolve.ts:15` — "the only place that decides which AnalyticsCollection a process runs": local when `readBackgroundChoice().kind === 'local-folder'`, else backend (unreadable record included). `resolveCollection()` :24 adds launch env (session-proxy / `none` destination). 17 callers (sync `status.ts`, `AIConfigCheck.ts:28`, `proxy/analytics-command.ts:300`, `analytics-targets.ts`, …); test `__tests__/resolve.test.ts`. Machine-level, not per-session; has no "not collected" outcome.
- `DaemonState.mode === 'local'` read in `proxy/doctor/compose.ts:197`.

**P2 — Proxy liveness**
- `checkProxyHealth` `src/cli/commands/proxy/health-check.ts:87` — shallow `GET /health` (`SHALLOW_TIMEOUT_MS=1500`), optional deep (`DEEP_TIMEOUT_MS=6000`); codes `ok|dead-socket|unauthorized|upstream-error`; never throws; pid-verified `analytics` reply. 10 callers (analytics-command, connect-orchestrator, compose, watcher); tests `health-check.test.ts`, `watcher.test.ts`.
- `contactDaemon` `proxy/doctor/compose.ts:156` — doctor's own liveness grading: non-2xx / no answer / foreign pid → `error` + `codemie proxy restart`; older daemon → `warn`; watcher-recorded unhealthy → `warn` (:146).

**P3 — OTEL delivery verdict**
- `collectDeliveryHealth` `src/cli/commands/proxy/delivery-health.ts:102` — `healthy|unhealthy|unknown`, six `DeliveryReason`s (:13), precedence chain :120-137; reads `/health` reply, auth marker, spool, policy cache; may make one bounded `GET /v1/user` (5 s). Never throws → `UNKNOWN`. `DELIVERY_REASONS` :52 holds label + optional `command`. Callers: `deliverySections` (doctor), `collectStatusDelivery` (`analytics-command.ts:227`). Tests `delivery-health.test.ts`, `doctor-compose.test.ts`.
- Level mapping already exists: `verdict()` `proxy/doctor/delivery-sections.ts:134` — healthy→`ok`; unhealthy→`error` if reason has a command else `warn`; unknown→`info` with `unknownHint` (:159 of delivery-health). This is exactly AC2's rule, in doctor's `HealthStatus` vocabulary (`info`, not `unknown`).

**P4 — Local sync per target**
- `parseLastRun` / `parseLastFailure` `src/cli/commands/analytics/sync/status.ts:116/133` — last run-log line per target (`ok sent|skip|fail <cat>`, ` target=webhook|git`, untagged `fail setup` = all targets, untagged legacy = webhook). Log at `getCodemiePath('logs','analytics-sync.log')` (:274).
- `runStatus` :225 — human text only; prints `Analytics sync: enabled|disabled`, per-target blocks via `printTargets` :184 (webhook printed as `webhookHost()`, git remote via `redactSecrets()`); not-installed path `printNotInstalled` :205 reports jobs left by a refused uninstall (`ownedKeptNames` + `exists()` `present|absent|unknown`). No grading levels, no JSON. Exit 1 only on unreadable settings.
- `localDoctorSections` `src/cli/commands/shared/analytics-collection/local-lines.ts:197` — doctor rows: `jobRows` :128 (job not enabled / no settings → `error`), `deliveryRows` :171 (last run `fail` → **`warn`**, else `info`; unreadable marker → `warn`), folder/hook/client rows. Consumed by `proxy doctor`, `proxy status`, `proxy analytics status`, `codemie doctor` (via `ProxyCheck` → `composeProxyDoctor` → `destinationFindings(local)`).
- Scheduler: `JobState = 'enabled'|'disabled'` `scheduler/index.ts:97`; `TaskPresence` :101; schedule time `settings.at` (HH:MM local); systemd `Persistent=true`, `RandomizedDelaySec=300` (`generators.ts:317`). No age-vs-schedule logic anywhere.

**P5 — Not collected on purpose / held for consent**
- Connector scope + prefs: `collectClaudeAnalyticsStatus` / `collectCopilotAnalyticsStatus` `proxy/analytics-status.ts:102/152` (`hooksInstalled`, `scope` incl. `not-configured|not-connected`, `enabled`, `excludedProjects`, `preferencesCorrupt`); per-connector, not per-session. Project exclusion test `isCopilotAnalyticsProjectExcluded` `agents/core/copilot-analytics-preferences.ts:197`.
- Per-session stop marker `STOP_REASONS` `agents/core/evidence/stop-marker.ts:16` (`collection_disabled`, `scope_excluded`, `consent_missing`, `work_consent_required`, …), keyed by `recordKey()`; user text `claude-code-otlp.notice.ts:9`.
- Held sessions: `sessionState` `proxy/session-state.ts:130` — `HOLD_ROWS.work_consent_required` → state `waiting_consent`, command `codemie proxy analytics consent grant, then codemie proxy analytics resend once a yes stands` (:85). Same command in `HOLD_REASONS` `delivery-sections.ts:45`. Project consent findings `consentFindings`/`answerFindings` `proxy/analytics-project-report.ts:283/293` (level `ok|warn`).

**P6 — Machine-readable output**
- `proxy status --json` `proxy/index.ts:324` — `{status, apiKey, url, port, profile, project?, version, uptimeSec}`; `apiKey` masked unless `--show-key`.
- `proxy doctor --json` `proxy/doctor/command.ts:77` — `ProxyDoctorReport` (`compose.ts:114`) serialised as is; `scrubKey(…, gatewayKey)` at `compose.ts:466`.
- `proxy analytics status --json` `analytics-command.ts:313` — `{delivery: DeliveryHealth|null, connectors, consentedFolders, sessions}`; local: `{delivery:null, …}` (:279).
- None carries a schema version. `analytics sync status` has no JSON.

**Other touched code**: `HealthStatus`/`HealthCheck` `doctor/types.ts:10`; `ProxyCheck` `doctor/checks/ProxyCheck.ts:15` (`warn`→`info` when nothing connected); `redactSecrets` `analytics/sync/redact.ts:19`; `webhookHost` `analytics/sync/format.ts:23`.

### Decisions Already in the Code
- Levels: doctor vocabulary is `ok|warn|error|info` (`doctor/types.ts:10`, `CollectionDoctorRow` `types.ts:54`); no `unknown` level exists. Unknown delivery is shown as `info`. Reason: none found.
- Unhealthy grading by presence of a local fix command (`delivery-sections.ts:142`); reason documented in `DELIVERY_REASONS` comment (`delivery-health.ts:38-46`).
- Local failed run graded `warn` (`local-lines.ts:178`); missing job `error` (:132). Reason: none found. D3 contradicts the first.
- Collectors "never throw" and degrade to unknown (`collectDeliveryHealth`, `checkProxyHealth`, `runStatus`, `listConsents`) — the established convention.
- Secrets: gateway key scrubbed from doctor report (`compose.ts:466`); webhook shown only as host, git remote via `redactSecrets`; notices never carry project/path/account (`stop-marker.ts:13`, notice.ts:5).
- Mode is machine-level (stored background record), session-specific only through launch env (`resolve.ts:24`). Data direction: per-session not-collected/held state is stored per session key (stop marker, spool hold reason), while connector settings are per machine.
- Fix commands are strings embedded in tables keyed by `Record<Reason,…>` so a new reason without text fails to compile (`delivery-health.ts:39`, `session-state.ts:82`).

### Task Statements Checked Against the Code
- "OTEL verdict exists (healthy/unhealthy/unknown, six reasons); proxy doctor grades ok/warn/error/info" — **holds** (`delivery-health.ts:13,22`; `delivery-sections.ts:134`).
- "proxy liveness is a separate signal" — **holds** (`contactDaemon` compose.ts:156; `checkProxyHealth`).
- "run log records sent/skipped/failed per target" — **holds** (`status.ts:76-106`).
- "`codemie doctor` grades a failed run as a warning and a missing job as an error" — **holds** (`local-lines.ts:178,132`).
- "off on purpose or held … each already has a reason and a fix command" — **holds in part**: held/consent has a command (`session-state.ts:85`); `collection_disabled`/`scope_excluded` stop reasons have notice text but no fix command found; hooks-not-installed has `codemie proxy connect --<connector>` (`analytics-status.ts:70`).
- "proxy's JSON outputs are unversioned and sync status has none" — **holds** (Section P6).
- "proxy daemon file holds the gateway key; sync settings hold a webhook URL and a git remote" — **holds** (`state.gatewayKey` index.ts:322; `settings.webhookUrl`, `settings.git.repoUrl` status.ts:185,195).
- D1/D5 (grading and mode live in codemie-code) — **keeps `verdict()` (delivery-sections.ts:134), `localDoctorSections` and `backgroundCollection` in place**; consumers listed below.
- AC4 "doctor and sync status grade the same" — `runStatus` currently has no grade at all; doctor's grade for a failed run is `warn`.
- AC8 "a few seconds at most" — existing bounds: 1.5 s shallow, 5 s `/v1/user` probe inside `collectDeliveryHealth`; no overall deadline found.
- Floor band consumer mapping level→colour — **unverified** (other repository; settled by the sibling story `analytics-health-band-analytics-cell`).

### Consumers of Changed Contracts
- `deliveryRows` level for a failed run (`local-lines.ts:171`) → `localDoctorSections` → `composeProxyDoctor` (`proxy doctor`, `proxy status` text, `codemie doctor` via `ProxyCheck`, whose `success` turns false on any `error`, exiting `codemie doctor` 1 — `ProxyCheck.ts:5,27`), `proxy analytics status` text (`analytics-command.ts:283`). Tests: `local-lines.test.ts:165`, `doctor-compose.test.ts:454`, `analytics-command.test.ts:289`.
- `runStatus` output (`status.ts:225`) → `analytics/index.ts` command; `local.ts` uses `createRealStatusDeps`; tests `status.test.ts`, `real-deps.test.ts`.
- `DeliveryHealth` JSON shape → `proxy analytics status --json` (`analytics-command.ts:313`); no in-repo reader found (searched `delivery`/`DeliveryHealth` callers).
- `verdict()` level mapping → only `deliverySections`.

### Architecture and Layers Affected
CLI commands (`src/cli/commands/proxy`, `analytics/sync`, `doctor`, `shared/analytics-collection`); collection resolver (`shared/analytics-collection`); evidence/consent store (`src/agents/core/evidence`); proxy daemon `/health` (`src/providers/plugins/sso/proxy`).

### Integration Points
Daemon `/health` over localhost; CodeMie backend via `withVerifiedOwner` (`GET /v1/user`); OS schedulers (launchd/systemd/schtasks) through `Scheduler.query/exists`; files under `~/.codemie` (daemon state, sync settings, run log, markers, spool, consent stores).

### Patterns and Conventions
Injected deps interfaces (`StatusDeps`, `SchedulerDeps`) for testability; `Record<Union,…>` reason tables; `renderHint({reason, command})` for fixes; `guarded(id, …)` sections in compose; commander `.option('--json', …)` + `console.log(JSON.stringify(x, null, 2))`.

---

## 3. Documentation Findings

### Guides and Architecture Docs
`.ai-run/guides/`: `architecture/architecture.md`, `integration/exposed-api.md` (ProxyPlugin contract; no CLI JSON contract section found), `security/security-practices.md`, `testing/testing-patterns.md` (Vitest 4.x, co-located `__tests__`, `vi.mock`/`spyOn`), `quality-gates.md`.

### Architectural Decisions
Inline: `resolve.ts:2` (single resolver), `delivery-health.ts:38-50` (reason labels, known capability limitation), `stop-marker.ts:9-14` (bounded reason codes, no paths), `ProxyCheck.ts:1-6` (condensed doctor never fails on warnings).

### Derived Conventions
No document defines a versioned machine-readable output; the only `schema` fields found are on-disk records (`Verdict.schema: 1` `verdict-store.ts:16`, `MarkerFile.schema`, `CONFIG_VERSION`).

---

## 4. Testing Landscape

### Existing Coverage
`proxy/__tests__/delivery-health.test.ts`, `doctor-compose.test.ts`, `health-check.test.ts`, `session-state.test.ts`, `analytics-command.test.ts`, `index.test.ts`; `analytics/sync/__tests__/status.test.ts`, `real-deps.test.ts`, `scheduler/__tests__/scheduler.test.ts`; `shared/analytics-collection/__tests__/local-lines.test.ts`, `resolve.test.ts`, `local-policy.test.ts`; `doctor/checks/__tests__/doctor-checks.test.ts`; `agents/core/evidence/__tests__/consent-store.test.ts`.

### Testing Framework and Patterns
Vitest 4.x; injected-deps harnesses (`makeDeps`/`Harness` for `StatusDeps`); module mocks.

### Coverage Gaps
Codegraph reports no covering tests for `verdict()` (delivery-sections.ts:134), `unknownHint`, `ProxyDoctorReport`, `consentFindings`, `resolveSchedulerName`, `CollectionPolicy`. No test found pinning failed-run → `warn` in `deliveryRows`.

---

## 5. Configuration and Environment

### Environment Variables
`CODEMIE_DEBUG` (logger debug to console). Launch destination env read by `destinationFromEnv` (`resolve.ts:26`).

### Configuration Files
`~/.codemie/`: daemon state (holds `gatewayKey`), stored background destination / local-folder record (`stored-destination.ts:137,147`), sync settings (`webhookUrl`, `git.repoUrl`, `at`, `taskName`), `logs/analytics-sync.log`, sync markers, `copilot-analytics.json`, Claude analytics prefs, consent stores, evidence dir (stop markers, verdicts).

### Feature Flags and Deployment Concerns
None found for analytics health.

---

## 6. Risk Indicators

- D3/AC4 contradict current doctor grading: `local-lines.ts:178` grades a failed run `warn`; `codemie doctor` exits 1 on any `error` (`ProxyCheck.ts:27`), so regrading changes its exit code for local-mode users.
- Level vocabulary mismatch: doctor has `info` and no `unknown` (`doctor/types.ts:10`); unknown delivery is `info` today (`delivery-sections.ts:150`). Keeps `verdict()` in place (Existing Implementations P3).
- Mode is machine-level (`backgroundCollection`), while AC1/AC5/AC6 ask per session; per-session state lives in stop markers / spool hold reasons keyed by `recordKey()`. No session-scoped health entry point found.
- Speculative: how the command identifies "this session" (session id / cwd) is not established in code.
- Age-vs-schedule (AC3) has no existing logic; schedule is `settings.at` with systemd `RandomizedDelaySec=300` and `Persistent=true` catch-up.
- "Refused by the OS" is only observable on the not-installed path (`printNotInstalled` `status.ts:205`); `JobState` is just `enabled|disabled`.
- AC8 bound: `collectDeliveryHealth` may wait on a 5 s `/v1/user` probe; no overall deadline wrapper exists around it.
- AC7: `proxy status --json --show-key` emits the gateway key (`index.ts:322`); `DeliveryHealth` JSON carries `latestDrop`/`sendFailure.detail` text (backend text) — not audited for secrets.
- Fix commands for `collection_disabled` / `scope_excluded` not found as strings (only notice text).
- Coverage gaps on `verdict()` and `consentFindings` (Section 4).
- Cross-repo consumer (floor band) unverified from here.

---

## 7. Summary for Complexity Assessment

The task touches the CLI command layer in four areas — proxy (`delivery-health.ts`, `doctor/delivery-sections.ts`, `doctor/compose.ts`, `health-check.ts`, `analytics-command.ts`), analytics sync (`status.ts`, scheduler), shared analytics-collection (`resolve.ts`, `local-lines.ts`), and the evidence/consent store (`stop-marker.ts`, `session-state.ts`, `analytics-project-report.ts`). Almost every input signal already exists and never throws: proxy liveness (`checkProxyHealth`, `contactDaemon`), the OTEL verdict and its level mapping (`collectDeliveryHealth` + `verdict()`), the per-target last run (`parseLastRun`), job state (`Scheduler.query/exists`), mode (`backgroundCollection`), consent holds (`HOLD_ROWS.work_consent_required`) and per-session stop reasons.

What is new: a versioned output (no CLI JSON in the repo carries a version), an `unknown` level (doctor has `info`), age-against-schedule grading for local sync, a per-session view of mode and not-collected/held state (today mode is machine-level and connector settings are per machine), an overall time bound, and a regrade of a failed local run from `warn` to `error`, which flows into `codemie doctor`'s exit code and three doctor/status renderers and their tests.

Test posture is good for collectors (delivery-health, health-check, status, local-lines, session-state, scheduler, resolve) and weak for the grading glue (`verdict()`, `consentFindings`, `ProxyDoctorReport` have no direct tests). Key risks: per-session identification, level-vocabulary divergence between the contract and doctor, the doctor exit-code change, the 5 s probe against the bound, and secret hygiene in reused JSON fields.

---

## 8. External References

- `/Users/Nikita_Levyankov/repos/codemie-ai/codemie-code/docs/superpowers/tasks/2026-12-14-analytics-health-contract/story.md` — resolved. Size L (20/36), sdlc-standard. Key facts:
  - AC1: one result with schema version, resolved mode (OTEL, local, not collected), per signal (proxy liveness, OTEL delivery, local sync per target) level `ok/warn/error/unknown`, short reason word, fix command where one exists.
  - AC2: OTEL healthy + proxy up → ok; unhealthy as doctor (error with local fix, warn without); unknown stays unknown.
  - AC3: local, last run of every target sent within one day of its schedule → ok; skipped run or no run past schedule → warn.
  - AC4: any target last run failed, or job not installed/removed/refused by OS → error; `codemie doctor` and `codemie analytics sync status` grade the same.
  - AC5: disabled / project excluded / hooks not installed / nothing configured → not collected with reason, no error level.
  - AC6: personal Claude subscription session, project not consented → held, warn, consent command.
  - AC7: never the gateway key, webhook URL, credentials, unredacted git remote. AC8: bounded (a few seconds), unknown for unchecked, no stack trace. AC9: documented as stable contract; existing unversioned outputs point to it.
  - NG1 no floor change; NG2 no change to OTEL health decision or six reasons; NG3 no auto-fix. D1–D5 as in Section 2.
- Sibling story `analytics-health-band-analytics-cell` (parent `../../story.md`) — not opened; outside this repository's scope.

## Facts Added by Review

Researched for the names the spec relies on, after the analysis above was written. Read like the facts layer; where a line here contradicts one above, this one was read later.

- `codemie-code:src/agents/core/BaseAgentAdapter.ts:94` is `abstract class BaseAgentAdapter implements AgentAdapter`. 19 subclasses or callers use it, including the codex, codex-acp, copilot-cli, kimi, codemie-code and openwiki plugins. Every agent bin (`bin/codemie-*.js`) reaches it through `AgentCLI` → `run` → `runSession`.
- `setupProxy` (`:1355`, protected) is overridden by `codex.plugin.ts:535`, `kimi.plugin.ts:388` and `copilot-cli.plugin.ts:459`. It writes the analytics-related env:
- SSO launch with a session-proxy destination (`:1400-1408`): `CODEMIE_SESSION_ANALYTICS_URL` (the local proxy URL), **`CODEMIE_SESSION_ANALYTICS_KEY` (the per-launch intake key, documented as a credential at `destination.ts:31-33`)**, `CODEMIE_SESSION_ANALYTICS_OWNER` (the login email) and `CODEMIE_SESSION_ANALYTICS_ENV_URL`. It also deletes `CODEMIE_SESSION_ANALYTICS_OFF`.
- `resolveCollection()` (`codemie-code:src/cli/commands/shared/analytics-collection/resolve.ts:24`) takes **no argument**. It reads `process.env` through `destinationFromEnv(process.env)` (`:26`). The machine's collection comes from `backgroundCollection()` (`:15`), which reads the stored background choice: local folder → `localCollection()`, otherwise `backendCollection()`. A launch destination of `source:'none'` gives `BackendPolicy`. A session-proxy destination gives `SessionProxyPolicy` (`collection-policy.ts:35`, `alwaysTracked()`).
- `destinationFromEnv` (`destination.ts:57`) returns `source:'none'` when `CODEMIE_SESSION_ANALYTICS_OFF=jwt`, `null` when the intake URL or key is missing, and otherwise `{project: CODEMIE_PROJECT, environmentUrl: CODEMIE_SESSION_ANALYTICS_ENV_URL || CODEMIE_SYNC_API_URL, owner: CODEMIE_SESSION_ANALYTICS_OWNER, source:'session-proxy'}`. It is called from `hook.ts` (6 call sites) and `resolve.ts`. Tests: `destination.test.ts` and `BaseAgentAdapter.test.ts`.
- `hook.ts:201 isCodemieManagedSession` exists. Its source was not opened.
- The session id is created once in `runSession` and called "the source of truth" for logger, metrics and proxy (`BaseAgentAdapter.ts:712-714`). No other source was found.
- `resolveCollection` reads env implicitly, not as a parameter, and the comment says "Reads no credentials and no daemon state" (`resolve.ts:19-23`).
- `spec.md:13` "`resolveCollection(process.env)` (`shared/analytics-collection/resolve.ts:24`)": **partly contradicted**. The location holds, but the function takes no parameter and reads `process.env` itself.
- `spec.md:13` "A codemie-launched agent exports `CODEMIE_SESSION_ID` and its launch env (`agents/core/BaseAgentAdapter.ts:736`)": **holds**. `:736` sets `CODEMIE_SESSION_ID`, and `:838` merges the env into `process.env` before spawn. Whether the band's spawned process inherits the agent's env is **unverified**: the band lives outside this repository.
- `spec.md:49` "linked from `docs/PROXY-AND-ANALYTICS.md` and `docs/ANALYTICS-SYNC.md`": both files exist and cross-link each other (`PROXY-AND-ANALYTICS.md:3,84,132-133`; `ANALYTICS-SYNC.md:26`). `--help` texts were not checked here.
- Story D5 "the session's mode is the one codemie resolves": holds. `resolveCollection` is commented as the only resolver (`resolve.ts:2`).
- `src/utils/__tests__/tips-validator.test.ts:199-205` runs `checkDeprecationTables` on it, so its table rows must match `listDeprecations()`.
