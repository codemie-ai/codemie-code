# Technical Research

**Task**: proxy-connect background-destination consent deprecation analytics
**Generated**: 2026-12-02
**Research path**: codegraph

---

## 1. Original Context

Caller's note: slice 2 of 3; research the CURRENT code (slice 1 is committed on this branch, `git log 5086659a5..HEAD`). The resolved requirements are the full text of `requirements.local.md` in this folder, pasted verbatim:

# Requirements — slice 2 of 3: Background-proxy destination stored by value, per-project consent

## Original task (user, verbatim)

implement target state from /Users/Nikita_Levyankov/Downloads/analytics-proxy-approach/analytics-proxy-approach.html. step by step, clean-up existing code. it's crucial not to break existing flags, that already released, but deprecate with notice. implement fully proposal and test on real sessions

The proposal is `/Users/Nikita_Levyankov/Downloads/analytics-proxy-approach/analytics-proxy-approach.src.html` with its companion `analytics-proxy-details.src.html` (same folder). It is restated in `docs/superpowers/tasks/2026-12-01-session-proxy-analytics/technical-analysis.md` Section 8. The task scored XL and the user chose to implement it as three sequential slices on one branch (`feat/analytics-proxy-approach`). This run is slice 2 only.

## Already done on this branch (slice 1, do not redo)

An agent launched on CodeMie inference (SSO) sends its OTel and hooks to its own session proxy, guarded by a per-launch key; the session proxy spools into a per-destination segment and forwards with the launch profile's login and project. `AnalyticsDestination` (project, environment address, login owner; no credentials) exists in `src/cli/commands/shared/analytics-collection/destination.ts` with a session-proxy builder and a background builder. A login-less hook batch is held for its segment. Folder exclusions, `--scope project` and `analytics disable` no longer apply to session-proxy sessions and say so in a plain notice. Spec, plan and review record: `docs/superpowers/tasks/2026-12-01-session-proxy-analytics/`.

## Slice 2 scope

For sessions that do NOT run through a session proxy (native Claude Code, Copilot and Claude Desktop sessions collected by the background proxy daemon after `codemie proxy connect --claude-otlp` and the sibling connectors):

- `codemie proxy connect --claude-otlp` asks which profile the background sessions report to, and stores that profile's project and environment address by value as the background destination, so a later profile switch or edit does not silently move where background sessions are reported.
- Consent is per project: the user is asked once per project, and a "no" is stored and respected without asking again.
- Folder exclusions, `--scope` and `analytics disable` apply to these background sessions only.
- Released flags and commands whose meaning changes for background sessions get a deprecation notice; none is removed or broken.

## Constraints (apply to every slice)

- Already-released flags and commands (v0.17.5 and earlier) must keep working; where their meaning changes, deprecate with a notice rather than break or remove.
- Clean up existing code that this slice makes redundant; do not leave dead paths.
- Verify on real sessions, not only unit tests. Real-session work runs in isolated homes (own HOME / CLAUDE_CONFIG_DIR); never modify the user's real `~/.claude/settings.json`, never kill the user's running proxy daemons, never install anything globally.

## Out of scope here

- Slice 3: launchers / `--task` / `setup` on local-mode machines, a profile coexisting with `analytics sync install`, connect asking before a project replaces the local folder, per-session status, final clean-up, docs, whole-target real-session verification (including slice 1's deferred AC3 Copilot and AC7 held-session checks).

---

## 2. Codebase Findings

Paths are under `src/`. `proxy/` = `cli/commands/proxy/`; `collection/` = `cli/commands/shared/analytics-collection/`; `evidence/` = `agents/core/evidence/`.

### Existing Implementations

**P1. Background sessions keep going to the project and environment the user chose, whatever happens to the profile later.**
- `backgroundDestination()` — `collection/destination.ts:75-97`. Rebuilt on every call from a profile *name*: `coldStartTarget()` → `ConfigLoader.analyticsProjectOf(profile)` (`utils/config.ts:509`, global record only) for the project; `resolveHookCredentials({recordedProfile:true})` for `environmentUrl` (the stored login's `apiUrl`) and `owner`. `null` with no profile or on a failed lookup. Consumers: `collection/backend.ts:23` (`AnalyticsCollection.destination` → `cli/commands/hook.ts:1738` `resolveDestination` → `agents/core/OtlpAgentAdapter.ts:174`), `proxy/analytics-resend-command.ts:60`.
- Profile order — `proxy/cold-start-target.ts:30-66`: live or restartable daemon state, else `proxy-connection.json`'s profile, else the cwd's active profile. Consumers: `destination.ts:77`, `agents/core/event-fields/identity-fields.ts` (`resolveAnalyticsProject` step 2, `:110-129`), `proxy/analytics-project-report.ts:38`, `agents/core/hook-credentials.ts:98` (`afterState`), `proxy/otlp-cold-start.ts:236` (`startTargetOf`).
- Connection record — `ProxyConnectionRecord` `proxy/daemon-manager.ts:52-64`: `version`, `profile`, `updatedAt`, `port` (+ legacy `clientType`, `telemetryMode`); doc comment: "no secrets, URL, model, provider or project". Written by `writeConnectionRecord` (`:257`, merges over existing fields; 10 callers in `daemon-spawn.ts`, `start.ts`, `restart.ts`, `connect-orchestrator.ts:1411`), read by `readConnectionRecord` (`:198`, 18 callers incl. `bin/daemon-components.ts`); `normalizeConnectionRecord` (`:160-191`) keeps only the typed fields it knows.
- Daemon state — `DaemonState` `daemon-manager.ts:22-50` holds `project`, `targetUrl`, `syncApiUrl`, `syncCodeMieUrl` by value, copied from the profile at spawn (`connect-orchestrator.ts:687-699`, `buildRequestedConfig` `:709-724`); the daemon removes its own state file on exit (`bin/proxy-daemon.ts:85-103`). `startFromState` reuses `state.project` (`otlp-cold-start.ts:67-78`).
- Hook login — `hook-credentials.ts:38-53`: for a background destination reads daemon state URLs, else the recorded/cwd profile's (`urlsOfRecordedProfile` `:97-106`).
- Report line — `analytics-project-report.ts:35-62`: "Analytics project: X (profile P)"; warns "No proxy connection recorded: analytics use this folder's active profile" for a `cwd` target; shown by connect (`connect-orchestrator.ts:1413`), start, restart, status, doctor (`doctor/backend-plan.ts:41-48`).
- Distance: nothing persists project + environment address across a daemon stop; a profile edit, a profile switch (cwd target) or a connect from another folder changes the result of the next lookup.

**P2. Connect asks which profile.**
- `resolveSsoProxyConfig` — `connect-orchestrator.ts:342-411`: `--profile` (must be SSO-backed), else the cwd's active profile if SSO, else a `ConfigurationError` listing SSO profiles. No prompt; `--yes` without `--profile` uses the active profile. Called at `:1231`.
- A running daemon that differs in profile, port, project, provider, URL or model is stopped and respawned by connect (`daemonMatchesRequest` `:322-333`, `ensureDaemon` `:637-705`).
- Prompts in the area: `proxy/prompts/analytics-confirmation.ts:99` (inquirer `list`, Confirm/Decline + work-consent question); `cli/commands/setup.ts` uses inquirer lists for profiles. No profile picker in `proxy/` (searched `type: 'list'`, `select(`, codegraph "profile picker").
- Missing project today: a warning line (`analytics-project-report.ts:108-111`), connect continues; project access is not checked.

**P3. Consent asked once per project; "no" remembered.**
- Store — `evidence/consent-store.ts:20-54`, `~/.codemie/work-consent.json`, version 1, one entry per (owner_hash, api_identity, canonical folder, project) plus an `all_folders` entry (`project`/`folder` = `'*'`); `validEntry` (`:72-79`) rejects unknown shapes and one invalid entry makes the whole store `unreadable` = no consent (`:86-102`). Lock `withStoreLock` `:197`.
- Matching — `scopeMatches` `:115-119`: same project, or any project for `all_folders`, or any folder entry when `proxyProject` (the project came from the proxy profile). `lookupConsent` `:132` without a cwd matches only `all_folders`.
- Granting at connect — `proxy/claude-code-otlp-flow.ts:79-123` (`confirmClaudeCodeOtlp`): asks the question unless `--include-personal-subscriptions` or `--yes`; returns `{workConsent, deniedQuestion}`. `proxy/connect-consent.ts:33-55` `recordConnectConsent(scope, profile)`: `--scope user` → `connectAllFolders`, `--scope project` → `connectFolder` for the repo root and its resolved project (`proxy/consent-project.ts:19`).
- A "no": `deniedQuestion` only prints `printEnableLaterHint` (`connect-consent.ts:58-62`, `connect-orchestrator.ts:1394`). No stored refusal found (searched `evidence/` for declin/denied/refus/opt-out; `ConsentEntry` has no negative form). The next interactive connect asks again.
- Commands: `proxy analytics consent grant [path] [--all] [--project] [--yes]`, `revoke [path] [--all]`, `list` (`proxy/analytics-consent-command.ts:186-207`).
- Readers of consent: `evidence/stamp.ts:223`, `evidence/session-scope.ts:45-48`, `agents/core/session/legacy-metrics-gate.ts:95,172,200,252`, `providers/plugins/sso/proxy/plugins/otlp-spool/consent-hold-releaser.ts:23`, `otlp-spool/evidence-send.ts:59`, `proxy/analytics-command.ts:243`, `analytics-project-report.ts:125`.

**P4. Exclusions, `--scope`, disable apply to background sessions only.**
- Already in place from slice 1: `SessionProxyPolicy.alwaysTracked()` (`agents/core/collection-policy.ts:30-34`), chosen in `collection/resolve.ts:71` for a launch with a session-proxy destination; honoured first in `agents/plugins/claude-code-otlp/claude-code-otlp.gate.ts:34` and `agents/core/copilot-analytics-gate.ts:40`. Background hooks run under `BackendPolicy` and take the full gate (disabled → excluded folder → allowlist).
- Notice: `proxy/session-analytics-notice.ts:11-18` (plain stderr line, no registry entry), printed by `analytics-command.ts:79` (disable), `:131` (exclude), `connect-orchestrator.ts:1182` (`--scope project`).
- Other readers of the same preferences/allowlist: `telemetry/runtime/analytics-switch.ts`, `telemetry/runtime/cowork/CoworkEventProducer.ts`, `evidence/session-scope.ts`, `proxy/analytics-status.ts` (not re-read in this run).

**P5. Deprecation notice for a released form.**
- `cli/deprecation.ts:5-117`: `deprecate` (one stderr line, silent in hooks/scheduled runs), `deprecatedOption` and `deprecatedCommand` (hide the form), `registerDeprecation` (form stays visible), `removedCommand`/`removedOption`, `findPastDue`, `isReleaseGate`. Registered today: `proxy/index.ts:53-78,99-106,144-152`, `proxy/analytics-targets.ts:324-346`, `proxy/analytics-consent-command.ts:177-185`, `cli/commands/analytics/index.ts:42-50`. Registry consumers: `utils/tips-validator.ts:56-82`, `tests/integration/completion/sync-guard.test.ts`, CHANGELOG deprecation table (`CHANGELOG.md:138-157`).

### Decisions Already in the Code

- **Destination stored as a profile name.** `daemon-manager.ts:52-56`; alternative: the values themselves. Reason recorded: "no secrets, URL, model, provider or project". The task needs project and environment address by value.
- **One profile order for daemon, hook login and project** — `cold-start-target.ts:1-7`; reason recorded: one stamp's login and project come from the same profile.
- **`AnalyticsDestination` carries no credentials**; intake URL/key are a separate `AnalyticsIntake` (`destination.ts:1-35`). Spool segment = hash of (environment API identity, owner) (`:114-117`).
- **Consent is positive-only and folder-bound**: "Written only by the explicit connect action; removed by disconnect" (`consent-store.ts:12-16`). `all_folders` uses a `'*'` sentinel so older builds load the store and never match it (`:33-41`). Older CLIs sharing the home read the same file (`isOlderDaemon`, `daemon-manager.ts:347`).
- **Deprecation convention**: line format and silence rule `deprecation.ts:59-70`; one date `DEPRECATION_REMOVE_ON = '2026-12-31'` (`:18`), per-entry `removeOn` allowed (`:10`); a registered entry past its date fails main/tag/release builds (`:42-57`). Slice 1 chose a plain notice, "not a deprecation: no registry entry, no removal date" (`session-analytics-notice.ts:1-6`).
- **Gate decision belongs to the collection policy**, asked inside the gate (`claude-code-otlp.gate.ts:26-36`); mode differences go through one `AnalyticsCollection` (`collection/types.ts`).
- **Connect records the connection only after a target was wired** (`connect-orchestrator.ts:1407-1414`); `writeConnectionRecord` refuses when the daemon's profile differs from the requested one (`daemon-manager.ts:263-268`).

### Task Statements Checked Against the Code

- "`AnalyticsDestination` … with a session-proxy builder and a background builder" — holds (`destination.ts:55,75`).
- "Exclusions, `--scope project`, `analytics disable` no longer apply to session-proxy sessions and say so in a plain notice" — holds (P4; CHANGELOG `[Unreleased]` `:14`).
- "connect asks which profile" — contradicted today: no prompt (P2).
- "stores project and environment address by value" — nothing stores them durably today (P1).
- "a 'no' is stored and respected without asking again" — contradicted today (P3).
- "Consent is per project, asked once per project" — today per folder+project, or all folders and every project; keeps `work-consent.json` and its seven readers in place (P3).
- "Exclusions, `--scope`, disable apply to background sessions only" — holds for hook sessions via the policy (P4); Cowork/Desktop readers not re-verified.
- "`analytics disable|exclude|include`" — the commands are `codemie proxy analytics …` (`analytics-command.ts:289-304`); top-level `codemie analytics` has no such subcommands.
- "Released flags (v0.17.5)" — `package.json` version line and CHANGELOG `:17`: `proxy connect` `--claude-otlp --copilot-otlp --claude-desktop --vscode --vscode-claude-code --codex-desktop --model --omp --profile --overwrite --verbose --insiders --scope --yes --include-personal-subscriptions` (`proxy/index.ts:340-368`); `disconnect` same targets + `--all --scope`; `start --port --profile`, `restart --profile`; `proxy analytics enable|disable|exclude|include|status|resend|consent grant|revoke|list`. `--include-personal-subscriptions` and `consent --all` shipped in 0.17.2 (CHANGELOG `:88-89`). Already deprecated to 2026-12-31: `--force`, `--silent`, single-connector flags, `status --deep`, `inspect desktop`, `connect-folder|disconnect-folder`.
- Proposal: "`--claude-otlp` never adds app inference", "`disconnect --claude-otlp` keeps the chosen project and consent" — not named in this slice's scope; current code routes Desktop/VS Code via the aggregate (`resolveClaudeRoutes`, `connect-orchestrator.ts:205`).

### Consumers of Changed Contracts

- `backgroundDestination` / `coldStartTarget` / `ProxyConnectionRecord` / `resolveHookCredentials`: listed under P1. `daemonMatchesRequest` compares `state.project` with the profile's current project.
- `AnalyticsDestination` type: 27 references (`agents/core/destination-source.ts`, `hook-identity.ts`, `identity-fields.ts`, `hook-credentials.ts`, `OtlpAgentAdapter.ts`, `stamp.ts`, `agents/plugins/utils.ts`, `claude-code-otlp/event-fields/local-proxy.ts`, `copilot-cli-otlp.plugin.ts`).
- Consent store and `ConsentScope.proxyProject`: P3 readers; `recordConnectConsent` (3 call sites in `connect-orchestrator.ts`).
- `--scope` / `ConnectOptions.scope`: `connect-scope-preflight.ts:23-131`, `claude-code-otlp-flow.ts`, `connect-consent.ts`, Copilot scope writers, `disconnect` (`proxy/index.ts:420-426`).
- Deprecation registry: P5 consumers.

### Architecture and Layers Affected

CLI (`proxy connect`, `proxy analytics`, consent commands, `collection/`), agent core (`evidence/`, `hook-credentials`, `event-fields`, `collection-policy`), proxy daemon state/record (`daemon-manager`, `cold-start-target`, `otlp-cold-start`), proxy plugins that read consent (`otlp-spool/`).

### Integration Points

`~/.codemie/proxy-connection.json`, `proxy-daemon.json`, `work-consent.json`, Claude analytics preferences, `~/.claude/settings.json` (allowlist env key), SSO credential store (`CodeMieSSO.getStoredCredentials`), CodeMie analytics API.

### Patterns and Conventions

`CLI -> Registry -> Plugin`; `ConfigurationError` + `renderHint`; atomic tmp+rename writes; `withDaemonLock`; `isNonInteractiveEnvironment` → `--yes` required (`connect-orchestrator.ts:1224`); `getCodemiePath`; `sanitizeLogArgs`.

---

## 3. Documentation Findings

### Guides and Architecture Docs
`.ai-run/guides/` (architecture, external-integrations, exposed-api, project-config, security-practices): no mention of `proxy-connection`, `work-consent`, consent, `--scope` or deprecation (grep, case-insensitive). Conventions derived from code. Prior record: `docs/superpowers/tasks/2026-12-01-session-proxy-analytics/` (spec, plan, review, analysis).

### Architectural Decisions
See "Decisions Already in the Code".

### Derived Conventions
User-visible changes get a CHANGELOG `[Unreleased]` entry; a deprecated form gets a row in the deprecation table between the `deprecation-table` markers.

---

## 4. Testing Landscape

### Existing Coverage
`proxy/__tests__/`: `connect-orchestrator.test.ts` (218 cases), `analytics-command.test.ts` (74), `daemon-manager.test.ts` (53), `analytics-consent-command.test.ts` (28), `cold-start-target.test.ts` (11), `analytics-project-report.test.ts` (10), `connect-consent.test.ts` (4), `analytics-destination.test.ts` (1), plus `consent-project`, `analytics-resend-command`, `hook-cold-start`, `connect-wiring`, `disconnect-*`. `collection/__tests__/destination.test.ts` (7), `backend.test.ts`. `evidence/__tests__/consent-store.test.ts` (29). `claude-code-otlp/__tests__/claude-code-otlp.gate.test.ts` (14). `cli/__tests__/deprecation.test.ts` (13).

### Testing Framework and Patterns
Vitest (projects `unit`, `cli`, `agent`), dynamic-import mocking. Repo rule: tests only on explicit request; the requirements ask for real-session verification in isolated homes.

### Coverage Gaps
codegraph reports no covering tests for `backgroundDestination` callers, `ColdStartTarget`, `ALL_FOLDERS`, `ConnectTargets`. No test for a profile choice at connect or a stored refusal (neither exists).

---

## 5. Configuration and Environment

### Environment Variables
`CODEMIE_SESSION_ANALYTICS_URL|KEY|ENV_URL|OWNER|OFF`, `CODEMIE_PROJECT`, `CODEMIE_SYNC_API_URL`, `CODEMIE_URL` (session-proxy side, `destination.ts:38-68`); `CODEMIE_ANALYTICS_PROJECT_FILTER` (allowlist).

### Configuration Files
See Integration Points; profiles in `~/.codemie/codemie-cli.config.json` and repo `.codemie/`.

### Feature Flags and Deployment Concerns
No feature flag in the area. Daemon default port 4001. Old and new CLIs can share one home.

---

## 6. Risk Indicators

- Per-folder consent store with seven readers stays in use while the task defines consent per project (see Existing Implementations P3).
- `ConsentEntry` validation is strict: one unknown entry shape makes the store unreadable, which every reader treats as no consent, including an older CLI on the same home.
- `normalizeConnectionRecord` drops fields it does not know; an older CLI's `writeConnectionRecord` merges over existing fields but rewrites `profile`.
- Three sites derive the background destination independently (daemon spawn args, `resolveAnalyticsProject` step 2, `resolveHookCredentials`); `daemonMatchesRequest` restarts the daemon when the profile's current project differs from the state's.
- `connect-orchestrator.test.ts` (218 cases) asserts the active-profile fallback and the consent question flow.
- Released forms whose meaning the scope touches: `--scope`, `--include-personal-subscriptions`, `consent grant [path]|--all|--project`, `connect` without `--profile`, `--yes` without `--profile`.
- All registered deprecations are due 2026-12-31, 29 days from today; a past-due entry fails main/tag/release builds.
- Slice 1 used a plain notice for the same flags; the requirements ask for a deprecation notice. Both conventions exist.
- Proposal items adjacent to this slice but not in its scope list: `--claude-otlp` no longer adding app inference, `disconnect` keeping project and consent, stopping when the profile has no project or access, `resend` confirmation.
- Cowork/Desktop readers of the preferences (`analytics-switch.ts`, `CoworkEventProducer.ts`) were not re-read after slice 1.
- Real-session verification must not touch the user's `~/.claude/settings.json` or running daemon; connect writes both by default paths (`resolveHomeDir`, `getCodemieHome`).
- Speculative: the stored destination needs a home that survives a daemon stop and is read by hooks without the connect machinery.
- Speculative: a stored "no" needs a form older builds ignore, as `all_folders` did with its sentinel.

---

## 7. Summary for Complexity Assessment

The slice touches the CLI layer (`proxy connect` and its orchestrator, `proxy analytics` consent commands, the `analytics-collection` destination), agent core (consent store, hook credentials, project resolution) and the daemon's state and connection record. The background destination is not stored today: it is recomputed on every hook from a profile name through one shared order (`coldStartTarget`), in three independent places, and the only durable record (`proxy-connection.json`) deliberately holds no project or address. Connect picks `--profile` or the folder's active profile with no prompt.

Consent is a positive-only, folder-bound store with an all-folders entry and seven readers across hooks, the legacy metrics gate and the spool; no refusal is stored anywhere. Applying exclusions, `--scope` and disable to background sessions only is already done for hook sessions by slice 1's collection policy. The deprecation kit is established and has a registry, a tips validator, a CHANGELOG table and a release gate dated 2026-12-31.

Coverage is dense around connect (218 cases), the consent store, the daemon record and the gate, so several tests assert behaviour the slice changes; the destination builder and the profile order have thin coverage. Main risks: mixed-version homes reading the consent store and the connection record, three sites that must agree on the destination, released flags whose meaning shifts, and the near removal date of the registry.

---

## 8. External References

- `/Users/Nikita_Levyankov/repos/codemie-ai/codemie-code/docs/superpowers/tasks/2026-12-02-background-destination-consent/requirements.local.md` — resolved; pasted in Section 1.
- `/Users/Nikita_Levyankov/Downloads/analytics-proxy-approach/analytics-proxy-approach.src.html` — resolved; Case 2 (`:198-267`) and Rules (`:398-450`) read. Facts for this slice:
  - Set up: "`codemie proxy connect --claude-otlp` once; it helps create the SSO profile if there is none".
  - Several usable profiles: "Asks which one. With `--yes`, `--profile` is required."
  - Only profile is in the repository: "Used. After setup, it works in every folder."
  - No project or no access: "Setup stops and says what to fix".
  - `connect` without `--profile`: "Keeps the chosen project". `start` or a hook: "Sends to the chosen project from any folder".
  - Profile edited, deleted or active profile changed: "The chosen project stays. If its login can't be used, OTel is held and the fix is shown."
  - Another project: "`connect --profile runway`, then review and confirm. Open sessions keep their destination." "Only `connect --profile` with a confirmation changes the chosen project."
  - "The command copies the project and environment address from a CodeMie SSO profile into the background proxy and saves them."
  - Exclusions and `--scope`: "Apply to case 2 only".
  - Consent: "One answer for the chosen project and its environment, in every folder. Choosing another project asks again." No answer: held up to 24 hours, not sent. "User says no": "Not collected or kept for later". Withdraw: stops existing sessions; "agreeing again doesn't restart them".
  - `resend`: "Shows the destination and known folders, and asks first".
  - Left out: "Consent per folder, project and environment → One consent for the chosen project".
  - Open check: whether Copilot on its own GitHub login is treated like a subscription for turning off and consent.
- `/Users/Nikita_Levyankov/Downloads/analytics-proxy-approach/analytics-proxy-details.src.html` — resolved (file present; long single-line paragraphs, not re-read line by line). Its restatement in the earlier analysis Section 8 applies: an explicit standalone target saved without credentials, exclusions by payer, old records untouched on migration.
- `docs/superpowers/tasks/2026-12-01-session-proxy-analytics/technical-analysis.md` Section 8 — resolved; written before slice 1, so its Section 2 predates `destination.ts`, the session-proxy policy and the notice.

## Facts Added by Review

Researched for the names the spec relies on, after the analysis above was written. Read like the facts layer; where a line here contradicts one above, this one was read later.

- Consumers: `proxy/index.ts:378` (sole production caller; passes `profile: opts.profile` `:389`, `scope` `:397`, `yes: opts.yes || opts.silent` `:398`, `includePersonalSubscriptions` `:399`).
- `ensureDaemon(requested, config, restartDaemon, verbose, writeRecord = true, adoptLive = false)` `:637-705` — replaces a running daemon when `daemonMatchesRequest` fails, it is older, unhealthy, or `restartDaemon`; spawns with `targetUrl: config.baseUrl`, `profile: config.name`, `project: config.codeMieProject`, `syncApiUrl: config.ssoConfig?.apiUrl`, `syncCodeMieUrl: config.codeMieUrl` `:687-699`, all read from the loaded profile at that moment. Consumers: `connectTargets` `:1326` (`writeRecord: false`), `proxy/otlp-cold-start.ts:156` (`writeRecord: true, adoptLive: true`).
- `daemonMatchesRequest(state, requested)` `:322-333` — compares profile, port, project always; provider, targetUrl, model when requested. Consumers: `ensureDaemon` `:650,653`, `proxy/start.ts:82,94`.
- `buildRequestedConfig(profile, config, projectBinding, port)` `:709-724` — `project: config.codeMieProject`, `targetUrl: config.baseUrl`. Consumers: `connectTargets` `:1327`, `proxy/otlp-cold-start.ts:154`.
- `requestedDaemonPort()` `:285-291` — connection record port → daemon state port → Claude settings OTLP port → Desktop gateway port → `DEFAULT_DAEMON_PORT` (4001, `:112`). Consumers: `connectTargets`, `proxy/start.ts:48`, `proxy/restart.ts:38`, `proxy/local-daemon.ts:70,90,102`, `proxy/otlp-cold-start.ts:234`, `shared/analytics-collection/local-install.ts:330`.
- `assertSsoCredentials` `:417-442` (throws, hook-safe) / `verifySsoCredentials` `:445-463` (prints, exits). Consumers: `proxy/otlp-cold-start.ts:93`, `proxy/launch-daemon.ts:25`, `connectTargets` `:1267`.
- `moveClientsToNamedKeys` `:1141` — consumers `connectTargets` `:1412`, `proxy/start.ts:85,120`, `proxy/restart.ts:188`.
- Other production importers of the module: types `ConnectTargets` / `TargetResult` in `proxy/analytics-clients.ts:28`, `proxy/claude-code-otlp-flow.ts:18`, `proxy/connect-consent.ts:17`, `proxy/connect-scope-preflight.ts:17`; `findOlderCliOnPath` in `proxy/doctor/sections.ts:14`; `normalizeDaemonModel` in `proxy/launch-daemon.ts:7`; `printProxyError` in `shared/analytics-collection/guard.ts:27`; `DEFAULT_DAEMON_PORT` in `shared/analytics-collection/local.ts:24`.
- `lookupConsent(scope, cwd)` `:132-151` → `found{ref, connectedAt}` / `none` / `unknown`; empty project → `none`; without `cwd` only an all-folders entry matches; preference folder-entry-same-project, then any folder entry, then all-folders. Consumers: `agents/core/session/legacy-metrics-gate.ts:95,172,252`; `providers/plugins/sso/proxy/plugins/otlp-spool/consent-hold-releaser.ts:23`.
- `resolveConsent(scope, cwd)` `:157-160` → ref or undefined. Consumer: `agents/core/evidence/stamp.ts:223` (hook time, freezes the ref into the evidence record).
- `consentStatus(ref, scope, cwd?)` `:166-179` → `holds` / `revoked` / `unknown`. Consumer: `legacy-metrics-gate.ts:200`.
- `consentHolds` `:182-184`. Consumers: `agents/core/evidence/session-scope.ts:47-48`; `otlp-spool/evidence-send.ts:59` (send time).
- `listConsents(scope)` `:281-288`. Consumers: `proxy/analytics-command.ts:243`, `proxy/analytics-consent-command.ts:157`, `proxy/analytics-project-report.ts:125`.
- `coveringEntries` `:291-298`. Consumer: `proxy/analytics-consent-command.ts:126`.
- `connectFolder(scope, folder)` `:208-221` — idempotent by `sameTarget` `:82-84` (owner, backend, project, folder); refuses an empty project and, via `assertConnectableFolder` `:187-194`, a root, the home or its ancestors. Consumers: `proxy/connect-consent.ts:43`, `proxy/analytics-consent-command.ts:95`.
- `connectAllFolders(scope)` `:224-241`. Consumers: `proxy/connect-consent.ts:40`, `proxy/analytics-consent-command.ts:73`.
- `disconnectAllFolders` `:244-255` → `analytics-consent-command.ts:109`; `disconnectFolder` `:258-272` (any project of that folder) → `analytics-consent-command.ts:125`.
- `assertConnectableFolder` also → `proxy/consent-project.ts:21`.
- `proxy/connect-consent.ts:33-55` `recordConnectConsent(scope, profile)` — `user` → `connectAllFolders(identity)` (no project); `project` → `connectFolder({...identity, project: resolveConsentProject(root, undefined, profile)}, resolveProjectRoot())`. Needs `currentEvidenceIdentity()`; a failure is returned as a failed `TargetResult`, not thrown. One call site: `connect-orchestrator.ts:1393`.
- `proxy/claude-code-otlp-flow.ts:79-123` `confirmClaudeCodeOtlp` — `--yes` returns `{ workConsent: includePersonalSubscriptions, deniedQuestion: false }` with no question `:100-106`; otherwise the question is asked when `!includePersonalSubscriptions && canAskWorkConsent(scope, display.profile)` `:108`; `deniedQuestion` is true only for an asked-and-declined question `:121`.
- Profile for connect is resolved from the cwd on every run and never from a stored value — `connect-orchestrator.ts:386-394`; alternative: read the connection record first; reason: none found. `requestedDaemonPort` does read the record first, for the port only (`:286`).
- Consent store: "Unreadable or unknown-version store = no consent. Written only by the explicit connect action; removed by disconnect" (`consent-store.ts:12-16`). Older-build compatibility is handled by the `'*'` sentinel in existing string fields rather than a new field alone (`:33-37`).
- Consent refs are frozen at hook time and re-checked at send time against the same store (`stamp.ts:223`, `evidence-send.ts:59`, `session-scope.ts:45-48`); the store is read in the direction (owner, backend, project, folder) → entry. No reader looks up by project alone.
- Spec "`--yes` without `--profile` uses the active profile as today (`connect-orchestrator.ts:342-411`)" — holds; the same function gives the active profile to an interactive run too, as it has no `yes` input.
- Spec "one unknown entry makes that store unreadable for every reader (`consent-store.ts:72-102`)" — holds for an entry missing a required string, with a non-hex `id`, or with `all_folders` other than `true`+`'*'`; an entry that only adds extra keys passes `validEntry` (`:72-79`).
- `connectTargets` / `ConnectOptions` — `proxy/index.ts:378-399` only.
- `ensureDaemon`, `buildRequestedConfig`, `assertSsoCredentials` — also `proxy/otlp-cold-start.ts:93,154,156` (hook cold start).
- `daemonMatchesRequest` — also `proxy/start.ts:82,94`.
