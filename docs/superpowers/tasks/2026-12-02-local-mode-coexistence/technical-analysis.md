# Technical Research

**Task**: analytics local-mode sync status resend connect cleanup
**Generated**: 2026-12-02
**Research path**: codegraph

---

## 1. Original Context

The verbatim requirements are the file /Users/Nikita_Levyankov/repos/codemie-ai/codemie-code/docs/superpowers/tasks/2026-12-02-local-folder-status-cleanup/requirements.local.md — read it in full first; it is the task. It is slice 3 (last) of implementing the analytics-proxy proposal at /Users/Nikita_Levyankov/Downloads/analytics-proxy-approach/analytics-proxy-approach.src.html (+ analytics-proxy-details.src.html, same folder): read the proposal for the exact target state of local-folder mode (`codemie analytics sync install`), launchers/`--task`/`setup` on local-mode machines, a profile coexisting with sync install, connect asking before a project replaces the local folder, per-session status (project, environment, last delivery, three waiting states), the project access check at connect, "`--claude-otlp` never adds app inference", "resend shows the destination and asks first", and the Copilot-own-GitHub-login open question. Slices 1 and 2 are already on the branch (their specs and analyses are under docs/superpowers/tasks/2026-12-01-session-proxy-analytics/ and docs/superpowers/tasks/2026-12-02-background-destination-consent/). Research the code as it is NOW on branch feat/analytics-proxy-approach: what already satisfies each slice-3 item, what is missing, what code is dead after slices 1-2 (recorded-profile lookup, consent-project.ts / resolveConsentProject, resolveProfileAnalyticsProject, folder-consent writers), which released command forms (v0.17.5) are touched, and where docs describe the old behavior.

The requirements file itself (scope items 1-7, constraints) is quoted in Section 8.

---

## 2. Codebase Findings

Paths are under `src/` unless they start with `docs/`. `ac/` = `cli/commands/shared/analytics-collection/`, `px/` = `cli/commands/proxy/`, `spool/` = `providers/plugins/sso/proxy/plugins/otlp-spool/`.

### Existing Implementations

**P1. An agent launch, `--task` or `codemie setup` on a local-mode machine**
- Refusal chain, in place today: `refuseOnLocalMachine` `ac/refuse.ts:9` -> `exitIfRefused` `ac/guard.ts:15` -> `resolveGuardCollection()` `ac/resolve.ts:103` -> local `guardProxyCommand` throws `refusal(name)` `ac/local.ts:92,225`. Callers: `cli/commands/setup.ts:53`; `cli/launch-agent.ts:14,24` (handed to `AgentCLI`). No separate `--task` call site found by name.
- Settings that do not load on a machine with a local trace also refuse: `unreadableSettingsCollection` `ac/resolve.ts:75`, `hasLocalModeTrace` `ac/local.ts:106`.
- Already mode-independent: `resolveCollection()` `ac/resolve.ts:63-71` overlays a launch's own destination (`destinationFromEnv` `ac/destination.ts:57`) and `SessionProxyPolicy` on whichever collection the settings pick, the local one included. It does not replace that collection's `launcher` (`ensureLocalOtlpProxy`, `ac/local.ts:218`).
- Tests: `ac/__tests__/guard.test.ts`, `local.test.ts`, `resolve.test.ts`.

**P2. A CLI profile next to `analytics sync install`**
- `resolveInstallCollection` `ac/resolve.ts:148-186`: a profile in the global config (`backendBorder` `:132`), or a live daemon with an upstream, ends the choice: backend collection plus a "Local analytics mode not turned on" note, or a `SyncConfigError` when settings already hold `local: true`. `resolveUninstallCollection` `:195` uses the same border.
- One-time switch of an older install: `switchToLocalOnce` `ac/local-switch.ts:122` (gate `:83`), called from the scheduled run `cli/commands/analytics/index.ts:273`; it writes a run-log line. No notice on the developer's next command was found (searched `localSwitchTried`, `switchToLocalOnce`).

**P3. `proxy connect` on a local-mode machine**
- Refused: `px/index.ts:371` (`connect`), `:441` (`disconnect`); `proxy start|restart --profile` refused in `ac/local.ts:230,235`.
- Existing ask-before-replace: `confirmConnectDestination` `px/connect-destination.ts:324` with `confirmReplace` `:298` (Saved/New lines; `--yes` prints one line; non-interactive throws). It compares stored project destinations only.
- The local folder is not a destination value: `StoredDestination` `ac/stored-destination.ts:17` holds project/environmentUrl/owner/loginUrl; the local mode is `SyncSettings.local` (`cli/commands/analytics/sync/types.ts:53`) and `DaemonState.mode === 'local'`; `localCollection.destination` answers `null` (`ac/local.ts:217`).

**P4. Where each session's data went**
- Destination-level report: `analyticsProjectFindings` `px/analytics-project-report.ts:54` (stored project + environment, login not usable, consent answer, counts of held sessions). Consumers: `destinationRows` `px/analytics-status.ts:201`, the doctor plan's `analyticsProjectSections`, `proxy status` `px/index.ts:285,328`, start/restart/connect (`opts.profile`). Returns nothing for a local-mode daemon (`:67`).
- Spool roll-up: `summarizeSpoolDelivery` `spool/delivery-summary.ts:162` sums all sessions (`heldSessions` by reason); the per-session `summarizeSession` `:118` is not exported.
- Per-session facts on disk: the session's destination record (`readSessionDestination`, `spool/session-destination.ts`; written by `claimSessionDestination` in `providers/.../otlp-intake.ts:203`); `SessionStatus` `spool/session-status.ts:40` with `holds` `:84`, `lastLoss` `:90`, `lastDiscard` `:105`. No last-successful-delivery timestamp field found (searched `lastSuccess|sentAt|deliveries|lastDelivered`).
- Reasons: 16 `HOLD_REASONS` `spool/session-project.ts:6-23`; 5 `DELIVERY_LOSS_REASONS` `:31`; owner-pending holds counted by `countPendingOwnerSessions` (`agents/core/evidence/owner-pending.ts`).
- Local mode: `deliveryRows` `ac/local-doctor.ts:153` (last run and last delivery per target, not per session); `statusLines` `ac/local.ts:39` for `sync status`.

**P5. Project access check at connect**
- `destinationOfProfile` `px/connect-destination.ts:258` stops on a profile with no project and on a login with no verified owner. No membership check.
- Capability that lists a login's projects: `fetchCodeMieUserInfo` `providers/core/codemie-auth-helpers.ts:298`, `accountProjects` `:348`; used by `selectCodeMieProject` `:353` and `providers/core/launch-project-prompt.ts:42`.

**P6. `--claude-otlp` and app inference**
- `ANALYTICS_AGGREGATES` `px/analytics-clients.ts:56-71`: `claude-otlp` members are `claudeDesktop`, `vscodeClaudeCode`, `claudeCodeOtlp`; set through `.implies` `px/index.ts:204`.
- `resolveClaudeRoutes` `px/connect-orchestrator.ts:215`: Desktop and the extension are routed through the proxy when not configured yet, skipped on the user's own Claude login or another gateway; a typed flag routes unconditionally (`explicitRoutes` `px/index.ts:402`). `dropDeclinedClaudeRoutes` `:261`.
- `BACKGROUND_CONNECTORS` `px/connect-destination.ts:63` is derived from the same member list.

**P7. Resend**
- `resendHeld` `px/analytics-resend-command.ts:66`: releases held sessions of the background destination's segment (`signedInSegment` `:59`) with no prompt, no destination or folder shown, no `--yes` option. `KEPT_TEXT` `:16-20` still speaks of folders and `consent grant --all`.
- `RESEND_COMMAND` `px/analytics-targets.ts:127` is printed by `analytics-consent-command.ts`, `analytics-project-report.ts:249`, `connect-consent.ts`, `doctor/delivery-sections.ts:45`. Test: `px/__tests__/analytics-resend-command.test.ts`.

**P8. Copilot on its own GitHub login**
- `evaluateCopilotAnalyticsGate` `agents/core/copilot-analytics-gate.ts:35`: enable flag, excluded folders, scope. Consent and resend are Claude-only (`assertClaudeOnly` `px/analytics-consent-command.ts:34`, used `:100,143` and resend `:68`). No subscription or consent classification for Copilot found.

**Clean-up candidates**
- `px/consent-project.ts` (`resolveConsentProject` `:30`): no product importer. Left: `px/__tests__/consent-project.test.ts` and a stale `vi.mock` at `px/__tests__/connect-orchestrator.test.ts:168`.
- `resolveProfileAnalyticsProject` `agents/core/event-fields/identity-fields.ts:164`: only caller is `consent-project.ts:44`; tests `identity-fields.test.ts:218-231`. The `profile` parameter of `analyticsProjectOr` `:171` and `proxyAnalyticsProject` `:204` is fed only through it.
- Recorded-profile lookup (no stored destination, connection record present): `backgroundDestination` `ac/destination.ts:88-101`; `resolveHookCredentials({recordedProfile})` + `urlsOfRecordedProfile` `agents/core/hook-credentials.ts:45,52,113` (callers `evidence/stamp.ts:213`, `ac/destination.ts:94`); `proxyAnalyticsProject` fallback `identity-fields.ts:208`; `recordFindings` `px/analytics-project-report.ts:140` with `lookUpProject`, `unresolvedWarning`, `noProjectWarning` `:211-228`; `daemonAnalyticsOf` profile fallback `ac/daemon-analytics.ts:51`; `chooseConnectProfile` record branch `px/connect-destination.ts:214-218` and source `'record'` `:35,52`.
- Folder consent: `agents/core/evidence/consent-store.ts` has no grant writer left. Readers `lookupConsent :138`, `resolveConsent :163`, `consentStatus :175`, `consentHolds :198`, `listConsents :251`; removers `disconnectAllFolders :214`, `disconnectFolder :228`.

### Decisions Already in the Code
- One object per collection mode (`AnalyticsCollection` `ac/types.ts:77`); every mode difference is a member (`guardProxyCommand :100`, `daemon`, `doctor`, `statusLines`). Alternative: mode checks at call sites. Reason recorded in the file header.
- A machine is local or backend, never both (`collectionOf` `ac/resolve.ts:42-56`). The proposal keeps "one background destination" but lets session proxies run beside it.
- A guard that cannot load or resolve refuses nothing (`ac/guard.ts:19-25`, `ac/refuse.ts:13-19`).
- The stored destination is written only by connect and never falls back when unreadable (`ac/stored-destination.ts:9-13,67`).
- The daemon's upstream and model-request project follow the profile, not the stored destination (`ac/daemon-analytics.ts:6-10`); `coldStartTarget`/`startTargetOf` `px/cold-start-target.ts:29,41` serve that.
- Deprecations: `registerDeprecation`, `deprecatedOption`, `deprecatedCommand` `cli/deprecation.ts:29,77,86`, date `DEPRECATION_REMOVE_ON = '2026-12-31'` `:18`; the CHANGELOG table sits between `deprecation-table` markers (`CHANGELOG.md:146-166`).
- Status is stored per session as holds and losses, and reported as sums; the task needs it per session with a last delivery time.
- Claude Code settings precedence (slice 1 evidence, Section 8): the user-settings `env` block beats the process environment; a per-launch `--settings` file beats both.

### Task Statements Checked Against the Code
- "`consent-project.ts` / `resolveProfileAnalyticsProject` have no product caller" — holds.
- "Slice 2 kept the recorded-profile lookup for upgraded homes" — holds (`ac/destination.ts:75-101`).
- "Remove the remaining recorded-profile lookup" — the lookup shares `readConnectionRecord` (`px/daemon-manager.ts:198`, 27 callers) and `cold-start-target.ts` with the daemon cold start, port and upstream profile, which the slice-2 decision "model requests follow the launch profile" keeps in place.
- Proposal "local flag refuses every launcher, setup, connect, disconnect" — holds.
- Proposal "launcher and setup refusals are new on main; v0.17.5 lets them run" — unverified (no tag compared); `CHANGELOG.md` and a diff against `v0.17.5` would settle it.
- Proposal "`disconnect`, `start|restart --profile` on a local machine: Same" — keeps `ac/local.ts:225-237` in place for those names.
- Proposal "16 named hold reasons" — holds.
- Proposal "`resend` can send without showing folders" — holds.
- Proposal "`--claude-otlp` can connect Desktop or VS Code to CodeMie inference if not set up" — holds.
- Proposal "Both routes exist" — holds (`handleHooks`, `handleOtlp` in `otlp-intake.ts:245,376`).
- "Folder-consent writers are dead code" — contradicted in part: no writer exists; the readers and removers above are live.
- "Copilot CLI is not installed on this machine" — unverified (outside the repository).
- Review findings CR-030..054 and CR-018..050 — both `code-review-final.json` files exist; not opened here.

### Consumers of Changed Contracts
- `guardProxyCommand(name)`: `px/index.ts:371,441`, `ac/guard.ts:17`, implementations `ac/backend.ts:42`, `ac/local.ts:225`, `ac/resolve.ts:83`.
- `resolveInstallCollection`: `cli/commands/analytics/index.ts:224-229`, `ac/local-switch.ts:18,57`.
- `backgroundDestination`: `ac/backend.ts:23`, `px/analytics-resend-command.ts:60`.
- `resolveHookCredentials`: `identity-fields.ts`, `stamp.ts:213`, `analytics-project-report.ts:105`, `ac/destination.ts:94`.
- `daemonAnalyticsOf`: `prepareStopped`, `prepareRunning`, `startProxy`, `startFromState`, `ensureDaemon`.
- `ANALYTICS_AGGREGATES` members: `px/index.ts:198-210`, `connect-destination.ts:63`, `connect-scope-preflight.ts:20`, `disconnect-orchestrator.ts:68,344`, `analytics-clients.ts:87-109,371`.
- `proxy status --json` payload: `px/index.ts:302-311` (status, url, port, profile, project, version, uptimeSec).

### Architecture and Layers Affected
CLI layer (`cli/commands/proxy`, `analytics/sync`, `shared/analytics-collection`, `setup.ts`, `launch-agent.ts`); agent core (`agents/core/event-fields`, `hook-credentials.ts`, `evidence/`); SSO provider proxy plugins (`otlp-spool`, `otlp-intake.ts`); docs.

### Integration Points
CodeMie backend `/v1/user` (project list); Claude Code user settings and per-launch `--settings`; OS scheduler job of `analytics sync`; SharePoint webhook / git targets; the proxy daemon state and connection record files in the CodeMie home.

### Patterns and Conventions
`ConfigurationError` for refusals; `renderHint({reason, command})` for fixes; inquirer Confirm/Decline lists where a closed prompt counts as Decline; `isNonInteractiveEnvironment()` gates prompts; lazy `import()` keeps connect machinery out of hooks; "Never throws" readers return tagged unions.

---

## 3. Documentation Findings

### Guides and Architecture Docs
`.ai-run/guides/architecture/architecture.md:99` and `integration/exposed-api.md:199-201` mention the local mode; `AGENTS.md:247` describes it as "a machine with no CLI profile".

### Architectural Decisions
`docs/ARCHITECTURE-OTLP-PLUGIN.md:66` (cold start from `proxy-connection.json`), `:189` (local launcher). Slice specs under the two task folders named in Section 1.

### Derived Conventions
Docs that state the old behaviour: `README.md:701,833` (launchers, `--task`, setup refused), `:658,668-671` (per-repository consent, `--all`, resend); `docs/ANALYTICS-SYNC.md:24-31,155-177,299-305,597-683` (no-profile rule, delete-the-profile messages, connect/disconnect refuse); `docs/COMMANDS.md:2019-2052` (folder consent, resend by folder); `docs/PROXY-AND-ANALYTICS.md:13`; `CHANGELOG.md:34,80,96,97` and table rows `:157,160` ("also connects Claude Desktop and the VS Code extension"); option help `px/index.ts:367` and `doctor/delivery-sections.ts:45` (per repository, `--all`).

---

## 4. Testing Landscape

### Existing Coverage
`ac/__tests__/`: guard, local, local-install, local-switch, local-doctor, resolve, destination, stored-destination, daemon-analytics, backend. `px/__tests__/`: connect-destination, connect-consent, connect-orchestrator, analytics-project-report, analytics-resend-command, analytics-consent-command, analytics-status, cold-start-target, hook-cold-start, index, doctor-compose. `analytics/sync/__tests__/`: install, install-command, status, uninstall. `spool/__tests__/consent-refusal.test.ts`.

### Testing Framework and Patterns
Vitest; `vi.mock` with dynamic import after setup; injected deps objects (`StatusDeps`, `SyncDeps`). Real-session evidence is kept as `*.local.md` files in the task folders.

### Coverage Gaps
codegraph reports no covering tests for `collectionOf`, `unreadableSettingsCollection`, `recordFindings`, `SpoolDeliverySummary`, `AnalyticsCollection`. `refuse.ts` and `launch-agent.ts` have no test file in the listed folders.

---

## 5. Configuration and Environment

### Environment Variables
`CODEMIE_SESSION_ANALYTICS_URL`, `_KEY`, `_ENV_URL`, `_OWNER`, `_OFF=jwt`, `CODEMIE_PROJECT`, `CODEMIE_SYNC_API_URL` (`ac/destination.ts:40-69`); `CODEMIE_PROFILE_CONFIG`, `CODEMIE_URL`; Claude's `CLAUDE_CODE_ENABLE_TELEMETRY`, `OTEL_EXPORTER_OTLP_*`.

### Configuration Files
In the CodeMie home: `analytics-sync.json` (`local`, `localJob`, `localSwitchTried`), `background-destination.json`, `project-consent.json`, `work-consent.json`, `proxy-connection.json`, `proxy-daemon.json`, `copilot-analytics.json`, `codemie-cli.config.json`; `analytics/spool/`, `analytics/sessions/`, `proxy/otlp-spool`.

### Feature Flags and Deployment Concerns
No feature flag found. Deprecation removal date 2026-12-31.

---

## 6. Risk Indicators

- The local refusal is one function for four names (`ac/local.ts:92,225`); the proposal changes two (launch, setup), changes one to a prompt (connect) and keeps the rest.
- A session-proxy launch on a local machine gets the local collection's `launcher` (`ac/resolve.ts:71`, `ac/local.ts:218`); what that does for such a launch was not traced.
- Local install writes OTel values into Claude user settings; user settings beat the process environment and signal-specific endpoints beat a generic one (Section 8). Speculative: launcher analytics on a local machine depends on the per-launch settings file covering every key the local install writes.
- The recorded-profile lookup shares the connection record and `cold-start-target.ts` with the daemon cold start (27 callers of `readConnectionRecord`); see "Task Statements".
- No per-session last-delivery timestamp is stored; `summarizeSession` is internal.
- 16 hold reasons plus 5 delivery-loss reasons and owner-pending holds exist; the task names three waiting states and no mapping is recorded.
- `--claude-otlp` implies the Desktop and extension targets, and `BACKGROUND_CONNECTORS`, disconnect and the CHANGELOG deprecation rows are built on that member list.
- `resend` has no prompt and no `--yes`; it is a released form that scripts may run unattended.
- `resolveInstallCollection` is also the one-time switch's resolver (`local-switch.ts:57`), which runs unattended in a scheduled job.
- Copilot has no consent or subscription model in code; the product question is open and must go to the requester.
- v0.17.5 behaviour of launchers and setup on a local machine is asserted by the proposal only.
- 58 advisory review findings and the real-session items need the user (browser sign-in, Copilot CLI install); neither was examined here.
- Docs describing old behaviour span README, three docs files, CHANGELOG, two guides and AGENTS.md.

---

## 7. Summary for Complexity Assessment

The slice touches three layers: the CLI (`shared/analytics-collection`, `proxy`, `analytics/sync`, `setup.ts`, `launch-agent.ts`), agent core (`event-fields/identity-fields.ts`, `hook-credentials.ts`, `evidence/`) and the SSO proxy spool plugins, plus docs. Of the proposal items, none of the local-folder ones is in place: launchers, setup and connect are refused today, and install rejects a machine with a profile. Per-session status exists only as sums; the access check, the resend prompt and the `--claude-otlp` routing change are absent; Copilot has no consent model. Reusable pieces exist for each: the launch-destination overlay in `resolveCollection`, `confirmConnectDestination`, the `/v1/user` project list, per-session destination and status records, and the deprecation registry.

Clean-up is partly mechanical (`consent-project.ts`, `resolveProfileAnalyticsProject`, a stale test mock, no product callers) and partly entangled: the recorded-profile lookup has six read sites and shares the connection record with the daemon cold start, which an earlier user decision keeps. Folder-consent writers are already gone; readers and removers are live.

Test coverage around the touched modules is broad (about 30 unit test files) with gaps on the collection resolver internals and the refusal loader. Main risk factors: released command forms whose behaviour changes (`resend`, `--claude-otlp`, `sync install`, connect on a local machine), Claude settings precedence on a machine where local install wrote user settings, unattended paths (scheduled switch, hooks), a wide documentation surface, and verification steps that only the user can perform.

---

## 8. External References

- `/Users/Nikita_Levyankov/repos/codemie-ai/codemie-code/docs/superpowers/tasks/2026-12-02-local-folder-status-cleanup/requirements.local.md` — resolved. Scope: (1) local-folder mode: launchers, `--task`, `setup` work; a profile coexists with `sync install`; connect asks before a project replaces the local folder; (2) per-session status: project, environment, last delivery, one of three waiting states; (3) access check at connect, "`--claude-otlp` never adds app inference", "resend shows the destination and asks first", the Copilot question "must be put to the requester, not decided by a stand-in"; (4) remove the recorded-profile lookup, `consent-project.ts` with its test, `resolveProfileAnalyticsProject`, other dead code; (5) triage CR-030..054 (slice 1) and CR-018..050 (slice 2); (6) docs, guides, CHANGELOG, complete deprecation table; (7) real-session verification incl. slice 1 AC3, AC7, AC2 other-profile and the slice-2 gaps. Constraints: released forms (v0.17.5 and earlier) keep working or are deprecated with a notice; no dead paths; isolated homes only; never touch the real `~/.claude/settings.json` or `~/.codemie`, never kill running daemons, no global installs; user-only steps are returned as questions; no push, no PR.
- `/Users/Nikita_Levyankov/Downloads/analytics-proxy-approach/analytics-proxy-approach.src.html` — resolved. Case 3 target: `sync install` "Same command. A profile on the machine no longer prevents it"; launchers and `--task` "Allowed, as in the released v0.17.5. The agent sends through its session proxy to its profile's project"; `setup` allowed, "Creating a profile doesn't end local collection"; `proxy connect` "Shows that the project replaces the local folder and asks first. Sessions already in the folder are still delivered by the next daily job"; `disconnect`, `start|restart --profile`: "Same" (refused); `sync install` again after a profile appeared: "Works"; older install switched by a scheduled run: "The next command the developer runs says so. Nothing is refused afterwards"; check: "The same per-session status line: destination local folder, when it was moved, last delivery per target". Background proxy: "one destination: a CodeMie project or the local folder, never both". Status: per session "Project, environment and the time of the last confirmed OTel delivery. CLI Insights doesn't count as a delivery"; "Waiting for login" (line gives the sign-in command), "Waiting for consent" (consent command printed next to it), "Rejected by backend" (names the project, repeats the backend's reason). Case 2: profile with no project or no access: "Setup stops and says what to fix"; "App inference is a separate choice and is never added by `--claude-otlp`"; `disconnect --claude-otlp`: "Stops case 2 analytics. Shows app changes and asks first. Keeps the chosen project and consent"; resend: "Shows the destination and known folders, and asks first". Left out: "Stopping an agent before inference when project access can't be confirmed". Open checks: "Whether Copilot CLI or Chat on its own GitHub login is treated like a subscription for turning off and consent"; whether user settings or the launcher's environment wins, on which "Allowing launchers on a machine with the local folder depends". Known limit: Claude telemetry is lost while the local proxy is down.
- `/Users/Nikita_Levyankov/Downloads/analytics-proxy-approach/analytics-proxy-details.src.html` — resolved. Step 6: "Require a project during setup. Check membership if the backend supports it; otherwise, show the backend's rejection." Step 9: "Show each session's target, sender and hold reason in `codemie proxy status` and `codemie proxy doctor`"; "Remove old logic after the old queue is empty and the rollback period ends"; "Leave old records unchanged ... do not guess missing targets".
- `docs/superpowers/tasks/2026-12-01-session-proxy-analytics/step0-precedence.local.md` — resolved. Claude Code 2.1.330: the user-settings `env` block wins over the process environment for `CLAUDE_CODE_ENABLE_TELEMETRY` and the three `OTEL_EXPORTER_OTLP_*` values; a per-launch `--settings` file wins over both; signal-specific `OTEL_EXPORTER_OTLP_{LOGS,METRICS,TRACES}_ENDPOINT` in user settings override a generic endpoint in the per-launch file; plugin hook and connector hook both fire for one event.
- `docs/superpowers/tasks/2026-12-02-background-destination-consent/ac17-gaps.local.md` — resolved. Not shown in slice 2: a governed session that completes a model turn (needs the user's Claude login); the session-proxy and other-project legs of the "no" case; a first "no" at the connect prompt (driver recorded yes); profile edited to another environment, re-login as another account, deleted profile with the daemon stopped.
- Both `code-review-final.json` files — exist, not opened.

## Facts Added by Review

Researched for the names the spec relies on, after the analysis above was written. Read like the facts layer; where a line here contradicts one above, this one was read later.

- `collectionOf` `ac/resolve.ts:42-56`: `local: true` in the sync settings -> `localCollection(settings)`, else `backendCollection()`. Reads the sync settings only; no profile, no daemon state.
- `resolveCollection` `ac/resolve.ts:63-72`: `collectionOf`, then the launch overlay from `destinationFromEnv(process.env)`: source `none` (JWT) replaces `destination` only; any other launch destination replaces `destination` and `hookPolicy` (`SessionProxyPolicy`). `launcher`, `exportSource`, `doctor`, `daemon`, `guardProxyCommand` stay the underlying collection's. 24 callers (codegraph), among them `an/index.ts:251,283`, `px/index.ts:240,278`, `px/clients-command.ts:69`, doctor commands.
- `resolveGuardCollection` `ac/resolve.ts:103-108`: same choice without the launch overlay; settings that exist and do not load on a machine with `hasLocalModeTrace()` (`ac/local.ts:106`: daemon state `mode: 'local'`, the local spool, or the exclusion marks) get `unreadableSettingsCollection()` `:75-95`, whose `guardProxyCommand` throws for every name and whose `daemon.start`/`restart` throw with or without `--profile`. Callers: `ac/guard.ts:17`, `px/index.ts:227,260,371,441`.
- `refusal(name?)` `ac/local.ts:92-95`: one text, `...Run \`codemie analytics sync uninstall\` first`; `name === 'launch'` appends `, then \`codemie proxy connect\`.`. Private to `local.ts`.
- `localCollection.guardProxyCommand` `ac/local.ts:225-227` throws `refusal(name)` for all four names of `ac/types.ts:100` (`connect | disconnect | launch | setup`). `backendCollection` returns for all (`ac/backend.ts:42`).
- `localCollection.daemon.start` / `.restart` `ac/local.ts:229-237`: `opts.profile !== undefined` -> `refusal()` (the non-launch text); else `startLocalDaemon` / `restartLocalDaemon` (`px/local-daemon.ts:82,98`).
- Launch path: every `bin/codemie-<agent>.js` and `bin/agent-executor.js` call `launchAgent` (`src/cli/launch-agent.ts:18`), as does `src/cli/index.ts:18`; it hands `refuseLaunchOnLocalMachine` (`:13`) to `AgentCLI` as `beforeLaunch` (`src/agents/core/AgentCLI.ts:50`, run at `:203`). A second direct call: `bin/codemie-copilot.js:185`, before its model prompt.
- Setup path: `src/cli/commands/setup.ts:53` -> `refuseOnLocalMachine('setup')`.
- `px/index.ts:370-374`: `guardProxyCommand('connect')` throws; `printProxyError` (`px/connect-orchestrator.ts:408`, return type `never`, `process.exit(1)` at `:418`) ends the process. `connectTargets` (`px/connect-orchestrator.ts:1093`) is never entered in local mode today.
- `connectTargets` itself reads no sync settings and no daemon `mode`. Its only caller is `px/index.ts:378`.
- `ensureDaemon` `px/connect-orchestrator.ts:572-640`: a running daemon that does not satisfy `daemonMatchesRequest` (`:333`, profile/port/project/provider/targetUrl/model) is stopped and a backend daemon spawned (`:607-634`). A local daemon's state has `profile: ''` (`src/bin/daemon-components.ts:384`), so it never matches. No branch names the local mode.
- Nothing in `connectTargets` or `finishConnect` (`:1367`) writes the sync settings. With `local: true` still stored, the hook launcher `ensureLocalOtlpProxy` (`px/local-daemon.ts:55-72`) finds no live local daemon and `spawnLocalDaemon` (`:42-48`) stops whatever daemon runs and starts the local one.
- The reverse guard exists: a backend hook never adopts a local daemon (`px/otlp-cold-start.ts:140`); `px/cold-start-target.ts:42,62` and `px/connect-consent.ts:65` also branch on `state.mode === 'local'`.
- `confirmConnectDestination` `px/connect-destination.ts:324-363`, called at `px/connect-orchestrator.ts:1218` only when `'stored' in resolved`, i.e. `hasBackgroundConnector(targets)` (`px/connect-destination.ts:66`, `px/connect-orchestrator.ts:1173`). A connect with only `--vscode`, `--codex-desktop` or `--omp` goes through `resolveSsoProxyConfig` and gets `connectDestination = undefined`: no confirmation.
- Its branches: stored and no `--profile` -> the stored one, nothing printed (`:329`); nothing stored -> `changed: true, replaced: false`, nothing printed, no prompt (`:333`); same destination -> no prompt (`:334`); different -> `--yes` prints one `Background destination replaced: old → new.` line (`:341-346`), non-interactive throws `ConfigurationError` (`:348-353`), else prints `Saved:` / `New:` and calls `confirmReplace` (`:298-317`, module-private, message `Replace the background destination?`, Ctrl+C = Decline). Decline returns `null`; the orchestrator then runs `failBeforeDispatch` (`px/connect-orchestrator.ts:1219`).
- `resolveInstallCollection(previous)` `ac/resolve.ts:148-186`, over `backendBorder()` `:132-139`: a profile in the global CLI config (legacy single-provider counts), else a live daemon whose state has `targetUrl`; preceded by `assertGlobalConfigParses` `:111`. It does not read the connection record, the stored destination or any client's connector.
- Outcomes: border + `previous.local` -> throws `SyncConfigError` (`:156-159`, `:170-174`); border, not local -> backend collection plus `note` (`:161-166`, `:176-182`); no border, local -> local collection; no border, not local -> `localForInstall` `:32-36` (the standing-down plan, `ac/local-install.ts:442-456`).
- Caller `an/index.ts:224-238`: `SyncConfigError` -> `printFailure`, exit code 1; `note` printed with `console.log`; then `runInstall(options, createRealInstallDeps(collection.install))`.
- `resolveUninstallCollection` `ac/resolve.ts:195-221` uses the same `backendBorder` (`:209`); caller `an/index.ts:300-301`.
- `switchToLocalOnce` `ac/local-switch.ts:122-154`; only caller `an/index.ts:271-284` (`sync run --scheduled`), which writes its `{outcome, text}` to the run log through `emitRunLine`.
- Marks it leaves: `localSwitchTried: true` written before the plan (`:129-130`); a switch that turned the mode on ends with `local` and the flag and no `localJob` (`ac/__tests__/local-switch.test.ts:282`); `sync install` writes `local: true` with `localJob` (`ac/local-install.ts:429-430`). `SyncSettings` holds no "notice shown" field (`an/sync/types.ts:57`; loader `an/sync/config-store.ts:417`).
- Disconnect: `px/index.ts:440-444` guard, then `disconnectAll` (`px/disconnect-all.ts:33`) or `disconnectTargets` (`px/disconnect-orchestrator.ts:325`); neither is reached in local mode. `disconnectAll` leaves the daemon running (`px/disconnect-all.ts:5,15-19`).
- Start / restart: `px/index.ts:227,260` call `daemon.start(opts)` / `daemon.restart(opts)` of `resolveGuardCollection()`; a throw goes to `printProxyError`.
- Stop: `px/index.ts:240`, `resolveCollection()`, no guard.
- Mode differences live in the `AnalyticsCollection` object (`ac/types.ts:77-106`), not in mode checks at call sites; recorded in the file header `:1-4`. Alternative: `if (local)` at each command.
- One guard method with a name union serves four commands; the two daemon commands are refused inside `daemon.start`/`restart` instead (`ac/local.ts:229-237`). Reason: none found.
- A guard that cannot run refuses nothing (`ac/guard.ts:19-25`, `ac/refuse.ts:10-19`).
- `proxy connect` is the only writer of the stored destination, after a target is wired (`px/connect-destination.ts:375-386`, `px/connect-orchestrator.ts:1298-1300`).
- The switch never throws and treats any failed read as "do not try" (`ac/local-switch.ts:64-74`).
- "Launches, `--task`, `codemie setup` are refused today" — holds: `src/cli/launch-agent.ts:14,24`, `src/cli/index.ts:18`, `src/cli/commands/setup.ts:53`.
- "`sync install` stays out of local mode when a CLI profile exists" (spec Why) — holds: `ac/resolve.ts:153-167`.
- Spec item 2, texts at `ac/resolve.ts:156-182` and `resolveUninstallCollection` on the same border — holds (`:209`).
- Spec item 3, "through the existing confirm-replace rules (`px/connect-destination.ts:298,324`)" — the rules exist; they compare a stored project destination with a profile's and are skipped with nothing stored and for non-background targets (see above). Keeps `confirmConnectDestination` in place; consumer `px/connect-orchestrator.ts:1218`.
- Spec item 5, "`proxy disconnect` and `proxy start|restart --profile` refused with today's message" — holds: `ac/local.ts:225-236`, text `:93`. Keeps `guardProxyCommand` and `refusal()` in place.
- Spec item 5, "launch-only variant of the refusal text" — holds: `ac/local.ts:94`.
- Spec item 6, unreadable settings with a local trace block launches and setup today — holds: `ac/resolve.ts:83-85` via `ac/guard.ts:17`.
- Spec decision, "live" includes "a connect-written background connector still present in a client" — no such check in `backendBorder`; `ac/__tests__/resolve.test.ts:216` pins the opposite today (connection record, dead daemon state with an upstream, active connector, no profile -> local).
- Spec risk, "what the local hook launcher (`ac/local.ts:218`) does inside a session-proxy launch was not traced" — the overlay leaves `launcher` as `ensureLocalOtlpProxy` (`ac/resolve.ts:69-71`); the callers of `.launcher` were not opened here.
- `guardProxyCommand` name union `ac/types.ts:100`: implementations `ac/local.ts:225`, `ac/backend.ts:42`, `ac/resolve.ts:83`; callers `ac/guard.ts:17`, `px/index.ts:371,441`.
- `exitIfRefused` / `refuseOnLocalMachine` (`ac/guard.ts:15`, `ac/refuse.ts:9`): `src/cli/commands/setup.ts:53`, `src/cli/launch-agent.ts:14`; `refuseLaunchOnLocalMachine`: `src/cli/launch-agent.ts:24`, `bin/codemie-copilot.js:12,185`. `src/cli/__tests__/launch-agent.test.ts:140-154` asserts the text of the `bin/` files.
- `resolveInstallCollection` return `{collection, note?}`: `an/index.ts:229-238` (prints `note`), `ac/local-switch.ts:87-88` (reads `note` as "do not try").
- `confirmConnectDestination` / `ConnectDestination.replaced`: `px/connect-orchestrator.ts:1218,1277` (`replaced` forces the daemon restart).
- `daemon.start` / `.restart`: `px/index.ts:227,260`.
