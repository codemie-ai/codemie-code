# Technical Research

**Task**: codemie connect claudeCodeOtlp proxy spool resend enrichment
**Generated**: 2026-12-22
**Research path**: filesystem

---

## 1. Original Context

Jira EPMCDME-19130 "CodeMinions — session analytics in chat". codemie-code scope: make `codemie connect` with Claude Code OTLP (the `claudeCodeOtlp` connect flow: proxy + spool + resend + enrichment) usable inside the minion sandbox, non-interactively and without user credentials, sending to the platform entry point the backend worker defines; extract/adjust only what is needed. Parity with local launch (AC1, D4): same signals, events, attributes. Keep local behaviour unchanged. User decision: simplest path is, inside the sandbox, run CodeMie Code's existing local mechanism — `codemie connect` with Claude Code OTLP — so Claude Code started by claude-agent-acp (Claude launched over ACP, in codeminions-runtime) exports OTLP through the CodeMie Code proxy/spool exactly as a local run does. Extract/change code in codemie-code only where needed to make it work in the sandbox. Must work correctly with Claude launched over ACP — verify, don't assume. D9: the sandbox sends without user credentials; the platform sets owner, project and logical session from the trusted chat context. Where a contract file is shared with EPMCDME-19144 (chat parity), keep changes add-only. No rollout-safety shims/back-compat/fallbacks. 
Story ACs relevant: AC1 parity of sent signals/events/models/tools/tokens/cost/incomplete indicators between local launch and minion; AC2 local launch telemetry/routing enablement rules apply identically; AC5 same logical session across new native Claude id after recovery/resume (check whether session.id changes after resume, D7); AC6 resend must not double events/cost; AC7 isolation between simultaneous sessions.
Research particularly: how connect/claudeCodeOtlp works end to end (entry, config, env injected into Claude, proxy auth/credential requirement, spool dir/resend, enrichment, session id handling, interactive prompts), what blocks non-interactive credential-less sandbox use, how env vars reach Claude when launched via claude-agent-acp, and where the sender target endpoint/headers are configured.

---

## 2. Codebase Findings

Note: the command is `codemie proxy connect --claude-otlp` (`src/cli/commands/proxy/index.ts:364`); there is no top-level `codemie connect`. `claudeCodeOtlp` is the `ConnectTargets` key. Flags `--yes`, `--scope`, `--overwrite`, `--profile`, `--include-personal-subscriptions` exist (`index.ts:378-392`).

### Existing Implementations

**Purpose A: route Claude Code's OTLP and hooks to a local CodeMie proxy (connect flow, "background daemon" mode)**
- `src/cli/commands/proxy/connect-orchestrator.ts:1184` `connectTargets` — whole flow: scope confirm, non-TTY check, `resolveConnectProfile`, `verifySsoCredentials` (:1348), destination confirm, provider-settings gate, consent prompt `confirmClaudeCodeOtlp`, `ensureDaemon` under `withDaemonLock`, then writers per target (:1460). Callers: `index.ts:405`; also `codemie setup` reconnect (`keepRecordedProfile`).
- `src/cli/commands/proxy/claude-code-otlp-flow.ts:50` `runClaudeCodeOtlp` and `:105` `confirmClaudeCodeOtlp` (consent gate; `--yes` skips the prompt, records no consent answer alone).
- `src/cli/commands/proxy/connectors/claude-code-otlp.ts:~290` `writeClaudeCodeOtlpConfig`: always writes the user-level `~/.claude/settings.json` (`getClaudeSettingsPath`), merging `env` and `hooks`. Env written: `CODEMIE_ENV_FIXED_VALUES` (`claude-code-settings-strip.ts:53`: `CLAUDE_CODE_ENABLE_TELEMETRY=1`, `CLAUDE_CODE_ENHANCED_TELEMETRY_BETA=1`, `OTEL_EXPORTER_OTLP_PROTOCOL=http/json`, logs/metrics/traces exporter `otlp`, `OTEL_LOG_TOOL_DETAILS=1`), plus `OTEL_EXPORTER_OTLP_ENDPOINT=<daemon url>/v1/analytics/otlp`, `OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer <daemon gatewayKey>` and `CODEMIE_ANALYTICS_PROJECT_FILTER` (JSON allowlist). Hooks: 16 events (`HOOK_EVENTS`, :~165) each running `codemie hook --agent claude-code-otlp` (absolute binary via `localizeCodemieHookCommands`); `UserPromptSubmit` timeout 180 s with spinner text, `PostCompact` async 90 s. Daemon is required (`readState()`, else "No live proxy daemon"); `opts.daemon` and `opts.runtime` (`hook-runtime.ts`, extra settings env such as `CODEMIE_HOME`) are existing injection points, used by other callers (not the CLI flow).
- Daemon: `ensureDaemon` (`connect-orchestrator.ts:639`), `launch-daemon.ts`, `daemon-process.ts`, `daemon-manager.ts` (state file, `DEFAULT_GATEWAY_KEY`, port 4001 default `DEFAULT_DAEMON_PORT`). `SSOProxy.start()` (`providers/plugins/sso/proxy/sso.proxy.ts:66`): default auth method SSO; throws `AuthenticationError` when no stored SSO credentials for an SSO provider; JWT method reads `config.jwtToken` / `CODEMIE_JWT_TOKEN` / stored token (explicit credential, never re-read).
- Intake: `providers/plugins/sso/proxy/plugins/otlp.plugin.ts:325` routes `POST /v1/analytics/hooks` and `/v1/analytics/otlp/v1/{logs,metrics,traces}` to `otlp-intake.ts` (session id from log `session.id` else `session_id`, must pass `isSafeSessionId` (UUID); batch with mixed `session_id` rejected 400; records without session id dropped). Intake guard is the gateway key (background) or the per-launch `analyticsKey` (session proxy).
- Spool: root `getCodemiePath('proxy','otlp-spool')` (`otlp-spool/spool-paths.ts:10`, follows `CODEMIE_HOME`), per-session files for streams hooks/logs/metrics/traces (+ Json variants), `.status`, `.destination.json`; per-destination segments (`listSpoolSegments`). Tick every `OTLP_SEND_INTERVAL_MINUTES` (2), sweep 15 min, final flush on stop bounded 5 s (`otlp.plugin.ts:25`). Tunables in `otlp-spool/spool-config.ts` (`OTLP_*` envs, `CODEMIE_EVIDENCE_RECORD_*`).
- Sender (the "target endpoint/headers"): `otlp-spool/forwarder.ts:64` `postToBackend` -> `fetch(url)`, URL = `<analytics baseUrl><CODEMIE_ENDPOINTS.CLI_ANALYTICS_*>` hard-coded in `providers/plugins/sso/sso.http-client.ts:34-37`: `/v1/analytics/cli-analytics/{event-hooks,metrics,logs,traces}` (`forwarder.ts:460,522,562`). Headers = `authHeadersFor(credentials)` (`classification.ts:~44`: `buildAuthHeaders(authMaterial(auth))`, cookie header or bearer JWT, plus CLI identification) + `evidenceHeaders`/`PROJECT_HEADER`/`producerAttributionHeaders` (`evidence-send.ts`) + `Content-Type`. Base URL: `resolveAnalyticsEndpoint` (`classification.ts:~150`): the session's recorded destination environment, else daemon state `syncApiUrl`/`syncCodeMieUrl`(+`ensureApiBase`)/`targetUrl`, and it must equal the credentials' `api_identity` or nothing is sent or fetched. No env var or flag overrides the path or accepts a different host/headers.
- Resend: two meanings. (1) automatic: cursors advance only on acknowledged send; unsent data stays spooled and is retried on later ticks/restart (`otlp.plugin.ts:25-33`, `delivery-state.ts` backoff). (2) `codemie proxy analytics resend` (`analytics-resend-command.ts`): releases sessions held for missing work consent (`hold-release.ts`), interactive unless `--yes`.
- Enrichment (hook side): `src/agents/plugins/claude-code-otlp/claude-code-otlp.plugin.ts` (adapter on `OtlpAgentAdapter`, `docs/ARCHITECTURE-OTLP-PLUGIN.md`), `transcript/*` (orchestrator, session-summary, usage-request, subagent-usage, price-meta-attach), `event-fields/*` (session-env, tool, prompt, command, subagent, claude-org, local-proxy, claude-settings-env). Reads Claude's transcript at `hookInput.transcript_path`; hook event `session_id` is the native Claude id (`:193`).
- Gate: `claude-code-otlp.gate.ts:30` `evaluateClaudeAnalyticsGate`: preferences `enabled`, `excludedProjects`, and the settings allowlist `CODEMIE_ANALYTICS_PROJECT_FILTER`; bypassed only when `policy.alwaysTracked()` (session-proxy sessions).

**Purpose B: the "local launch" path (a second, existing route for the same signals)**
- `agents/plugins/claude/claude.plugin.ts:43-76,680-720` `sessionProxyTelemetryEnv` + per-launch `--settings` file; `agents/core/BaseAgentAdapter.ts:1300-1440` starts a per-launch session proxy with random `analyticsKey` and `analyticsDestination {project, environmentUrl, owner, source:'session-proxy'}`, sets `CODEMIE_SESSION_ANALYTICS_{URL,KEY,OWNER,ENV_URL}`; `agents/core/destination-source.ts`, `shared/analytics-collection/destination.ts` (`intakeFromEnv`, `destinationFromEnv`; `CODEMIE_SESSION_ANALYTICS_OFF=jwt` = send nothing). This path is not `proxy connect`; it carries the launch's own owner and a hook gate that always tracks. Comment `claude.plugin.ts:680-685`: a connected home's `~/.claude/settings.json` env beats the process env for the four OTel values, only `--settings` beats it.

**Purpose C: credential-less / local-only operation that exists today**
- Local-folder mode: `local-daemon.ts` (`--mode local`, no upstream, no profile, no connection record), `isLocalFolderMachine`, `local-replacement.ts`; collects locally, forwards nothing. Explicit JWT daemon: `CODEMIE_JWT_TOKEN`/`--jwt-token` (`sso.proxy.ts:75`) still a user/service credential, and a JWT *launch* sets the analytics-off marker (`destination.ts`).
- None found that sends analytics with no credential: searched `resolveHookCredentials`, `resolveSSOAuth*`, `forwardingLogin`, `authHeadersFor`, `explicit`.

**Other touched code**: `connect-destination.ts` (stored background destination, `confirmConnectDestination`), `connect-consent.ts` / `agents/core/evidence/project-consent.ts` (work consent), `otlp-cold-start.ts`/`cold-start-target.ts` (hook starts daemon), `claude-code-otlp-endpoint.ts` (refreshes endpoint when daemon port changes), `utils/interactive.ts` (`isNonInteractiveEnvironment`, `canPromptUser`, `CODEMIE_NO_PROMPTS`).

### Decisions Already in the Code

- Connect is user-level and persistent: writes `~/.claude/settings.json` (always user scope; allowlist decides tracking, `claude-code-otlp.ts` comment "Always user-level"), keeps a `.codemie-backup`. Alternative (per-launch `--settings`) exists only for the launch path. Reason in `claude.plugin.ts:680`.
- Telemetry env is delivered through settings `env` rather than process env; settings env wins over process env for a connected home.
- Non-TTY needs `--yes` (`connect-orchestrator.ts:1245-1251`, error hint). `--yes` skips the confirmation prompt but records no consent answer; without a recorded "yes" a Claude subscription/personal session is held `work_consent_required` (`classification.ts`, `claude-code-otlp-flow.ts:70-76`). `--include-personal-subscriptions` records a yes.
- Identity = signed-in login: owner email via `resolveEmailFromCredentials`, `owner_hash`, `api_identity` key every evidence record, stamp, verdict, policy cache (`hook-identity.ts:15`, `evidence/record-store`). No owner means no record.
- Session identity = native Claude `session_id` of each hook/OTEL record; the spool, status, records and destination file are keyed by it. Only the profile-switch fork carries a parent link (`CODEMIE_RESUME_SESSION_ID`, `CODEMIE_CLAUDE_PROFILE_FORK`, requires `CODEMIE_SESSION_ID` and `CODEMIE_AGENT=claude`; `claude-code-otlp.plugin.ts:243-262`). No logical-session id exists in this code.
- Forwarder is fail-closed: no credentials, endpoint/identity mismatch, unreadable verdict/consent state hold the data; nothing is sent unstamped (`tick` in `otlp.plugin.ts:240-250`, `classification.ts`).
- Spool de-duplication relies on per-stream cursors advanced only on acknowledged send, plus evidence stamps (`evidence_v`), ended markers and hook event ids (`claude-code-otlp.event-id.ts`).
- Convention for adding env-driven behaviour: small `process.env` readers (`spool-config.ts`), launcher-set `CODEMIE_SESSION_ANALYTICS_*` vars, `CODEMIE_NO_PROMPTS=1` for no-prompt.

### Task Statements Checked Against the Code

- "`codemie connect` with Claude Code OTLP" — the command is `codemie proxy connect --claude-otlp`: naming differs; the flow exists. holds (renamed).
- "non-interactively" — partly holds: `--yes` is the documented non-TTY path (`index.ts:381`, `connect-orchestrator.ts:1245`). `connectTargets` still calls `verifySsoCredentials`, `resolveConnectProfile` (needs a profile with `baseUrl`, `connect-orchestrator.ts:1272`), `confirmConnectDestination`; no prompt remains with `--yes` found by reading, not run.
- "without user credentials" — contradicted for the current flow: `verifySsoCredentials` (:1348, exits 1 without a stored login), `SSOProxy.start` (throws), `resolveHookCredentials`/`currentEvidenceIdentity` (hook gate `transitionGate`: no identity then only a fresh `startup`/`clear` session continues; `UserPromptSubmit` runs `ensureProxyAuth` and emits a block decision on failure, `claude-code-otlp.plugin.ts:293-300`), `forwardingLogin`/`tick` (`otlp.plugin.ts:243`: no creds, nothing sent). The sender's headers are SSO cookie/bearer from `authHeadersFor`; no credential-free header mode exists.
- "sending to the platform entry point the backend worker defines" — keeps in place the hard-coded `CODEMIE_ENDPOINTS.CLI_ANALYTICS_*` paths and host from daemon state / destination (`forwarder.ts`, `classification.ts`). Whether the worker's entry point matches these paths: unverified (backend repo `codemie`, not read; what would settle it: the worker's route definition).
- "same signals, events, attributes as local" — local launch (Purpose B) and connect (Purpose A) share the hook adapter, transcript enrichment and spool/forwarder; they differ in the OTel env set (`sessionProxyTelemetryEnv` adds per-signal `OTEL_EXPORTER_OTLP_{LOGS,METRICS,TRACES}_ENDPOINT/PROTOCOL`, connect writes only the base endpoint) and in `alwaysTracked`. Connect path is what a developer's connected machine runs; which of the two the story calls "local" is unverified.
- "platform sets owner, project and logical session from trusted chat context" — contradicted by current code as a capability: owner is derived from the login (`resolveEmailFromCredentials`), project from the allowlist/project binding/consent (`resolveProjectAtCwd`, `PROJECT_HEADER`), session from native `session_id`; nothing in codemie-code accepts these from an external trusted source on the wire. Whether the platform can set them on receipt (sender only forwards) is backend-side, unverified.
- "Claude Code started by claude-agent-acp exports OTLP via the proxy exactly as local" — partly verified in the runtime repo: `codeminions-runtime/session_host/agent.py:_claude_env` sets adapter env (`ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, `IS_SANDBOX=1`, ...), no `OTEL_*`/`CLAUDE_CODE_ENABLE_TELEMETRY`; the adapter loads the agent's user settings (`settingSources user`, `agent.py:_claude_meta` docstring, adapter `claude-agent-acp@0.108.0`) from `layout.agent_home/.claude`, so the connect-written `~/.claude/settings.json` `env`/`hooks` would be read by that route. Image managed settings (`sandbox/claude-managed-settings.json`) define only a `PreToolUse` Bash hook, merged with user hooks by Claude Code. The adapter package is not installed locally (no `sandbox/node_modules`), so adapter behaviour (does it pass the settings env to the Claude process, hook execution in SDK mode, `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` effect on telemetry, `HOME` of the agent user vs the user running codemie) is unverified; what would settle it: running the pinned adapter in the sandbox image and observing OTLP at the proxy.
- "check whether session.id changes after resume (D7)" — unverified here. Code evidence only: hooks carry `source` `startup|resume|clear|compact|fork` (`claude-agent-sdk-hooks.d.ts:531`); the plugin comments that Claude 2.1.351 headless `--resume A --fork-session` sends source `fork` with a new id, and that the interactive resume was "not observed" (`claude-code-otlp.plugin.ts:248-250`). A non-startup hook of a session with no record stops with `resume_unknown` (`:318-324`), notice text `claude-code-otlp.notice.ts:15`. What would settle it: a recorded SDK/ACP `session/load` run showing `session_id` on hooks and OTEL `session.id`.
- "resend must not double events/cost (AC6)" — mechanisms exist (cursors, ended markers, event ids), see Purpose A; no test run against a restart under ACP.
- "isolation between simultaneous sessions (AC7)" — spool/status/records are per `session_id`; ticks run sessions concurrently under `withSessionLock`; one daemon, one spool root, one gateway key and one settings file per `CODEMIE_HOME`/home. Isolation across sandboxes is by separate filesystems (runtime repo), not examined here.

### Consumers of Changed Contracts

No contract is changed by this research; consumers of the shared things the task would touch (found by name search):
- `CODEMIE_ENV_KEYS` / `CODEMIE_ENV_FIXED_VALUES` (`claude-code-settings-strip.ts:27,53`): `claude-code-otlp.ts`, `claude.plugin.ts:35` (launch path), strip/disconnect (`stripCodemieManagedContent`), `disconnect-orchestrator.ts`, doctor checks, migrations 009/011.
- `writeClaudeCodeOtlpConfig`: `claude-code-otlp-flow.ts`, `claude-code-otlp-endpoint.ts` (port refresh), `claude-code-otlp-heal`, migrations (`011-localize-otlp-hook-commands`), tests `connectors/__tests__/claude-code-otlp.test.ts`.
- `CODEMIE_ENDPOINTS.CLI_ANALYTICS_*`: `forwarder.ts`, policy fetch via `policy-cache.ts`, session sync (`SessionSyncer.ts`), analytics reports.
- `authHeadersFor` / `resolveAnalyticsEndpoint` / `forwardingLogin`: `forwarder.ts`, `tick-processor.ts:287`, `evidence-send.ts`, `otlp.plugin.ts`, `analytics-resend-command.ts`, status/doctor.
- `currentEvidenceIdentity` / `resolveHookCredentials`: claude/copilot OTLP plugins, `legacy-metrics-gate.ts`, `copilot-cli-otlp.evidence.ts`, doctor/status.
- `publication-contract.ts` (`PUBLICATION_CONTRACT`, headers echo, `echoVerified`): forwarder and evidence-send; the "contract file shared with 19144" is not in this repository (unverified which file).

### Architecture and Layers Affected
CLI command layer (`proxy connect`, orchestrator), connector/config writer (Claude settings), proxy daemon (SSO proxy, OTLP plugin intake), spool/forwarder (send, classification, evidence/consent), hook adapter layer (`claude-code-otlp` plugin, transcript enrichment), credential/identity layer (SSO auth, hook credentials, evidence records).

### Integration Points
- Claude Code -> `~/.claude/settings.json` env -> daemon `127.0.0.1:<port>/v1/analytics/otlp` (Bearer gateway key).
- Claude hooks -> `codemie hook` process -> `POST /v1/analytics/hooks` on the daemon (cold start via `otlp-cold-start.ts` when no daemon).
- Daemon -> backend `<apiBase>/v1/analytics/cli-analytics/*` with SSO headers; policy fetch on same base.
- Sandbox side (sibling repo): claude-agent-acp adapter, env from `session_host/agent.py`, image `sandbox/Dockerfile` (no codemie-code installed in what was read; egress only HTTP(S) through the gateway per runtime docs).

### Patterns and Conventions
`OtlpAgentAdapter` subclass per client; field resolvers per family in `agents/core/event-fields` and plugin-local `event-fields`; env readers in `spool-config.ts`; `renderHint` for errors; `withDaemonLock`; atomic writes; add-only registries (`HOOK_EVENTS`, `ANALYTICS_TARGETS`); deprecation registry `cli/deprecation.ts` (the task forbids shims).

---

## 3. Documentation Findings

### Guides and Architecture Docs
`docs/ARCHITECTURE-OTLP-PLUGIN.md` (pipeline, hook adapter, spool, hooks seal, project policy), `docs/PROXY-AND-ANALYTICS.md`, `docs/ANALYTICS-SYNC.md`, `docs/ANALYTICS-HEALTH.md`, `docs/AUTHENTICATION.md`, `docs/HOOKS.md`; prior task analyses under `docs/superpowers/tasks/` (e.g. `2026-12-02-local-mode-coexistence`, `2026-11-09-epmcdme-17038-local-proxy-routing-proof`, `2026-12-16-epmcdme-19084-own-otel-collector`) were located, not read. `.ai-run/guides/` not checked in this repo.

### Architectural Decisions
Inline: `claude.plugin.ts:680-685` (settings env vs process env), `claude-code-otlp.plugin.ts:243-250` (fork/resume), `hook-credentials.ts` header (credential order), `otlp.plugin.ts:25-33` (flush bounds).

### Derived Conventions
See Patterns above.

---

## 4. Testing Landscape

### Existing Coverage
Vitest. `src/cli/commands/proxy/__tests__/` (`connect-orchestrator*.test.ts`, `claude-code-otlp-flow.test.ts`, `connect-consent`, `connect-destination`, `analytics-resend-command`), `connectors/__tests__/claude-code-otlp*.test.ts`, `plugins/__tests__/otlp.plugin.*.test.ts` (credentials-refresh, hooks, segments, stored-destination, otel-json), `otlp-spool/__tests__/*` (forwarder, tick-processor, sweep, hold-release, delivery-retention, evidence-lifecycle, owner-pending-*), `auth/__tests__/credential-boundary.test.ts`, `agents/plugins/claude-code-otlp/__tests__`.

### Testing Framework and Patterns
`npm test` = vitest projects `unit`, `cli`, `agent` (`package.json:50`); `tests/` has `unit`, `integration`, `e2e`, `helpers`. Spool tests use temp roots via `useSpoolRoot`/`withSpoolRoot`.

### Coverage Gaps
No test found of the flow under an ACP/SDK-launched Claude, of a credential-less send, or of a resumed session with a changed native id end to end (searched `resume` in claude-code-otlp tests only by name, not read).

---

## 5. Configuration and Environment

### Environment Variables
`CODEMIE_HOME` (paths, spool, state), `CODEMIE_NO_PROMPTS`, `CODEMIE_JWT_TOKEN`, `CODEMIE_URL`, `CODEMIE_SESSION_ANALYTICS_{URL,KEY,OWNER,ENV_URL,OFF}`, `CODEMIE_SESSION_ID`, `CODEMIE_AGENT`, `CODEMIE_RESUME_SESSION_ID`, `CODEMIE_CLAUDE_PROFILE_FORK`, `CODEMIE_ANALYTICS_PROJECT_FILTER` (settings env), `OTLP_SEND_INTERVAL_MINUTES`, `OTLP_SWEEP_INTERVAL_MINUTES`, `OTLP_SEND_MAX_ATTEMPTS`, `OTLP_ALLOW_HOOKS_ONLY_FORWARD`, `OTLP_HELD_RETENTION_MINUTES`, `OTLP_ENDED_SESSION_GRACE_MINUTES`, `OTLP_RESUME_QUIET_MINUTES`, `CODEMIE_EVIDENCE_RECORD_IDLE_DAYS/MAX_FILES`, Claude: `CLAUDE_CODE_ENABLE_TELEMETRY`, `OTEL_*`.

### Configuration Files
`~/.claude/settings.json` (+ `.codemie-backup`), CodeMie home: profile config (`config.json`), daemon state file, stored destination, connection record, consent answers (`projectConsentPath()`), claude analytics preferences (`claude-code-otlp.preferences.ts`). Runtime repo: `sandbox/claude-managed-settings.json` -> `/etc/claude-code/managed-settings.json`.

### Feature Flags and Deployment Concerns
No feature flag for connect. Daemon is a long-lived background process (port 4001 default, launchd/service style managers); a sandbox process model (container PID 1, short-lived minion) and the 5 s shutdown flush bound are untested here. Runtime image installs Node and the ACP adapter only (`sandbox/Dockerfile:104-107`); how codemie-code would be installed there was not found.

---

## 6. Risk Indicators

- Credential coupling at five independent points (connect `verifySsoCredentials`, `SSOProxy.start`, hook `currentEvidenceIdentity` + `ensureProxyAuth` prompt block, forwarder `forwardingLogin`, `authHeadersFor`): see Task Statements. A single flag at one point would not make the flow credential-less.
- Speculative: the owner-keyed evidence model (`record-store`, `owner_hash`, `api_identity`, classification/consent/verdict) assumes a login; a platform-set owner/project/session likely touches `evidence/*`, `hook-identity.ts`, `evidence-send.ts` headers, which are shared with copilot plugins and local launch (AC2 "local behaviour unchanged").
- Hard-coded sender paths and SSO headers (`sso.http-client.ts:34-37`, `authHeadersFor`): target contract with the backend worker unverified.
- Work-consent hold: `--yes` records no consent; a Claude subscription session is held `work_consent_required` unless consent or a CodeMie-routed funding claim exists (`classification.ts`), and classification needs the policy fetch. Sandbox sessions routed via an LLM gateway: how `routed_via_codemie`/routing proof is established is unverified.
- Settings-env vs process-env precedence: connected home's `settings.json` env beats process env (`claude.plugin.ts:680`); ACP adapter env from `agent.py` carries no OTel keys, so settings.json is the only OTel route there; `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` in `_claude_env` may suppress telemetry: unverified.
- Resume/recovery (AC5/D7): native session id keyed everywhere; a hook of a session without a record stops with `resume_unknown`; no logical-session concept. Behaviour of `session/load` over ACP unverified.
- Ticks every 2 minutes, tail flush bounded to 5 s at stop: a sandbox torn down early may lose or defer data; AC6 doubling risk when a spool directory is restored or a new daemon replays an old spool.
- Daemon lifecycle in a container: lock, state file, port 4001, cold start from hooks, `ensureDaemon` restart semantics; `codemie hook` runs as separate process per event and needs the `codemie` binary on PATH (hooks use an absolute path resolved at connect time).
- Hook `UserPromptSubmit` can block the user's prompt (180 s timeout) when auth fails: any failure there stops chat turns in the sandbox.
- Shared contract files with 19144: none identified in this repo; unknown which.
- Large surface and heavily tested area: any edit to `connect-orchestrator.ts` (1562 lines) or spool code risks broad test churn.

---

## 7. Summary for Complexity Assessment

The existing flow is a six-layer pipeline: `proxy connect --claude-otlp` writes the user-level `~/.claude/settings.json` (OTel env pointing at a local daemon plus 16 `codemie hook` entries), the daemon spools OTLP and hook batches per native Claude session id, and a forwarder posts them with the signed-in SSO login to hard-coded `/v1/analytics/cli-analytics/*` paths after classification, consent and policy checks keyed by the login's owner. A second route (session proxy launched by `codemie-claude`) carries the same hooks and enrichment with per-launch settings and `alwaysTracked`. Everything in the intended sandbox path (identity, owner, project, consent, headers, endpoint) is derived from a stored login, so credential-less operation is not a flag at the CLI: it touches connect, daemon start, hook gate, evidence identity and the forwarder, all shared with local use and the Copilot connectors.

Novelty is high: no existing credential-less send, no external owner/project/logical-session input, and the behaviour of the Claude-over-ACP route (adapter reading user settings, hooks, `session/load` and session.id after resume) is unverified because the adapter is not available locally. Test coverage of the connect, spool and plugin units is dense, which constrains change but gives regression protection; there is no coverage for the ACP route, credential-less sending or resume with changed ids.

Key risk factors: five credential coupling points, owner-keyed evidence model shared with local flows, unknown backend entry point contract, resume/recovery session-id semantics (AC5), resend/double-count properties (AC6), and daemon lifecycle inside a sandbox.

---

## 8. External References

Task names `codeminions-runtime` (not by path). Resolved sibling checkout `/Users/yanaasadchaya/orca/workspaces/epmcdme-19130-codeminions-session-analytics-in-chat/codeminions-runtime` (read):
- `session_host/agent.py`: `CLAUDE` driver, adapter `/opt/acp/node_modules/.bin/claude-agent-acp`; `_claude_env` sets `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN` (Bearer, replaced by platform egress), `BASH_*_TIMEOUT_MS`, `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, `DISABLE_AUTOUPDATER=1`, `IS_SANDBOX=1`; `ANTHROPIC_MODEL` via `model_env`; `_claude_meta` passes `claudeCode.options` and `systemPrompt.append`; plugins live in the agent's user settings which the adapter loads (settingSources `user`) on session/new and session/load; transcript at `<agent_home>/.claude/projects/<cwd slug>/<session_id>.jsonl`.
- `contract/index.json:26`: ACP adapter `@agentclientprotocol/claude-agent-acp@0.108.0`.
- `sandbox/claude-managed-settings.json`: `permissions.defaultMode=default`, auto and bypass disabled, one `PreToolUse` Bash hook; installed at `/etc/claude-code/managed-settings.json` (`sandbox/Dockerfile:132`).
- `sandbox/package.json` pins the adapter; `sandbox/node_modules` absent so adapter source was not read.
Not found / not read: the backend worker's analytics entry point (repo `codemie`), the 19144 shared contract file, the Jira ticket and story text beyond `task_context`.

## Facts Added by Review

Researched for the names the spec relies on, after the analysis above was written. Read like the facts layer; where a line here contradicts one above, this one was read later.

- `otlp-spool/forwarder.ts:177` `requestHeaders(req: SendRequest)` (module-private). This is the one on the forward path. It builds the extra headers for one spool POST:
- Its only caller is `send()` → `attempt()` at `forwarder.ts:211`, which passes the result as `extra` to `postToBackend` (`forwarder.ts:64`). `postToBackend` starts from `authHeadersFor(credentials)`, applies `Object.assign(headers, extra)`, then sets `Content-Type`. Because the extra headers are merged after the auth headers, they can override auth header names. The request uses `redirect: 'manual'` and a 20 s timeout. It reads the echo headers (contract, destination, bound project) from the response.
- `src/cli/commands/proxy/connectors/vscode-models.ts:28` / `vscode.ts:48,165`: a field on VS Code BYOK model entries (`MESSAGE_AUTH_HEADERS`). It is unrelated to OTLP forwarding. Tests: `connectors/__tests__/vscode*.test.ts`, `tests/integration/vscode-*.test.ts`.
- `src/providers/core/base/http-client.ts:106`: a local variable in the generic HTTP client. Unrelated.
- Daemon side: `otlp-spool/spool-walk.ts:46,66,99` and `otlp-spool/tick-processor.ts:248`.
- Hook side: `src/agents/core/hook-credentials.ts:50`, `agents/core/event-fields/identity-fields.ts:173` and `agents/core/evidence/stamp.ts:145`.
- CLI: `proxy/analytics-consent-command.ts:97`, `analytics-project-report.ts:73`, `analytics-resend-command.ts:101`, `connect-destination.ts:246`, `otlp-cold-start.ts:205`, `restart.ts:185` and `session-lines.ts:260`.
- `connect-destination.ts:47` (`DestinationValue`)
- `connect-orchestrator.ts:646`
- `restart.ts:38` (`Replacing`)
- `local-replacement.ts:34,64,97`
- `daemon-analytics.ts:31,42` (`fromDestination`, `override?`)
- Tests write `savedAt: 1` into fixtures (e.g. `hook-cold-start.test.ts`, `session-lines.test.ts:93`, `owner-pending-destination.test.ts:64`). `stored-destination.test.ts:51-53` asserts that the value is `>= before` and checks the exact set of keys.
- A 2xx is checked strictly only when `strict` is true. `forwarder.ts:226` passes `!!req.evidence`, so a legacy (non-evidence) send acknowledges any 2xx.
- `auth-expired` is never produced here. `forwarder.ts:221-223` produces it after a 401, 403 or 302 (`isAuthFailure`, :152) has repeated twice.
- Consumers: `forwarder.ts:48,226` (it also re-exports `SendOutcome` at :50), `delivery-state.ts:9` (type), and `policy-cache.ts:7` (`readBoundedBody`).
- `delivery-state.ts:69,132,180`: delivery-failure expiry.
- `tick-processor.ts:118,128,131,192`: `holdOrLose` for classification holds, `publication_contract_unavailable` and `analytics_endpoint_mismatch`.
- `spool-io.ts:126` (`noteStreamHold`) and `spool-io.ts:427` (unbound session).
- `owner-pending-replay.ts:47`.
- `src/bin/proxy-daemon.ts:417` publishes it into the daemon state file.
- `cli/commands/proxy/session-lines.ts:85-94` reads `state.heldRetentionMs` from a running daemon, and otherwise uses its own env.
- `daemon-manager.ts:44` and `session-state.ts:30,183` (`DEFAULT_HELD_RETENTION_MS` fallback for display).
- Its only production consumer is `delivery-state.ts:177`, inside the delivery-failure recorder. That recorder runs under the session lock. It increments `attempts`, keeps the original `since`, sets `nextAt = now + deliveryBackoffMs(attempts)`, persists it to `status.delivery[stream]`, and checks expiry against `heldRetentionMs()` (:180).
- `nextAt` is read at `delivery-state.ts:139` (`now < nextAt ? 'wait' : 'go'`) and in `delivery-summary.ts:85-197` (status display). It is parsed in `session-status.ts:222,302`.
- Tests: `delivery-retention.test.ts:93-96` (2, 8 and 30 min), `tick-processor.test.ts:377-386`.
- Set by `forwarder.ts:665,679,687` when `forwardHooks`, `forwardOtelStream` or `forwardOtelJsonStream` returns `auth-expired`. The session forward then returns immediately.
- While the flag is set, `send()` (`forwarder.ts:196-197`) returns `{failed, 'credentials_stale'}` without making a request. That outcome does not count as a delivery failure (see above), so the spool keeps accumulating.
- Cleared by `clearCredentialsStale()` (:29). Its caller is `OtlpInterceptor.refreshCredentialsIfStale` (`plugins/otlp.plugin.ts:257`), which calls `resolveFreshCredentials(config)` (`auth-state.ts:40`) and resolves in this order: the stored login for `syncCodeMieUrl` → `resolveSSOAuth(provider, targetApiUrl, codeMieUrl)`.
- Credentials with `source === 'explicit'` are never re-read (`otlp.plugin.ts:265`). With explicit credentials, a stale flag stays set until the daemon restarts.
- The stored destination deliberately excludes credentials, intake URL and key (`stored-destination.ts:13`). Readers never fall back when the record is `unreadable`, and writers never overwrite it.
- A legacy (non-evidence) send acknowledges any 2xx (`strict=false`), so that an old backend or gateway is not re-sent to forever (`response.ts:163-168`).
