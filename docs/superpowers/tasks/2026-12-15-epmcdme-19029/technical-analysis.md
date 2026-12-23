# Technical Research

**Task**: proxy connect profile selection
**Generated**: 2026-12-15
**Research path**: filesystem

---

## 1. Original Context

Jira EPMCDME-19029 (Bug): [CLI] codemie proxy connect ignores the active profile and silently reuses the profile from an earlier proxy connection record.
User instruction: first reproduce the issue and run an architecture review before implementation. It is crucial not to break or affect existing working logic for profiles.

Environment: @codemieai/code 0.17.7, macOS. Several SSO-backed profiles; ~/.codemie/proxy-connection.json left by an earlier proxy start / restart --profile / connect.
Steps to reproduce:
1. Have two SSO profiles, A and B. Run a proxy command with B once (e.g. codemie proxy restart --profile B), so ~/.codemie/proxy-connection.json records "profile": "B"
2. codemie profile switch A
3. codemie proxy connect --claude-otlp (no --profile)
Actual: Connect runs on profile B (from proxy-connection.json), not active profile A. Without --verbose only prints "Using profile: B", no hint why. With --verbose source shown as "proxy connection". Switching active profile has no effect on connect until the record is removed or --profile is passed. Confirmed with isolated CODEMIE_HOME: activeProfile = project-prod, proxy-connection.json profile = prod-router-renamed -> chooseConnectProfile() returns prod-router-renamed, profileSource 'record'.
When there is no record and no stored destination, and several SSO profiles exist, connect asks the user to pick from a list rather than using the active SSO profile.
Expected: With no --profile, connect uses the active profile when it is SSO-backed (what `codemie profile status` shows). If a different profile is recorded from an earlier connection, connect tells the user and asks (or at least prints, without --verbose, that the profile comes from the existing proxy connection and how to change it).
Root cause (per ticket): chooseConnectProfile() (src/cli/commands/proxy/connect-destination.ts) resolves the profile in order: --profile, then readConnectionRecord().profile, then stored destination + active profile, then --yes active, then the only SSO profile, then promptForProfile() list. Active profile consulted only after the record; with no record and several SSO profiles it is only the preselected item of a list.
Impact: background analytics and client routing go to a different profile/project/environment than selected, with no visible warning.

Research focus beyond the usual: every caller and consumer of chooseConnectProfile / readConnectionRecord / proxy-connection.json / background-destination.json (proxy start, restart --profile, stop, status, connect, disconnect, analytics sync install, hooks via resolveCollection/backgroundCollection), why the record was given priority (git log/blame, specs under docs/superpowers/specs, docs/ARCHITECTURE-PROXY.md §6.15), what a running daemon bound to the recorded profile implies if connect switches to the active profile (restart needed? mismatch between running daemon profile and connect profile?), non-interactive paths (--yes, no TTY), non-SSO active profiles (litellm/bedrock/jwt), and existing tests covering these orders.

---

## 2. Codebase Findings

### Existing Implementations

**Purpose P1 — "connect should run on the profile I selected (active profile)."**
- `chooseConnectProfile` — `src/cli/commands/proxy/connect-destination.ts:261-311`. Only used for background connectors or a local-folder machine (via `resolveConnectProfile`, `:325-332`). Order (code, verified):
  1. `--profile` → `resolveSsoProxyConfig(opts.profile)` (`:273-275`), source `explicit`.
  2. Connection record profile, skipped when the background record is local-folder (`:276`). Found via `recordedProfileDir` → loaded from cwd/global/record's `profileDir`; not found + destination stored → `profileConfigOfRecord` (built from destination, `:279-281`); source `record`. **Applies whether or not a destination is stored.**
  3. Destination stored (no record) → active profile (`:285-294`), with SSO set-up offer when no SSO profile exists; source `active`/`only`.
  4. `--yes` → active + deprecation (`:295-298`).
  5. No SSO profile → set-up offer, else active (throws if not SSO) (`:299-303`).
  6. Exactly one SSO profile → it, source `only` (`:304-307`).
  7. Several → `promptForProfile` list (`:196-222`), active preselected (`default`), source `chosen`; non-TTY throws `ConfigurationError` naming the profiles.
- `resolveSsoProxyConfig` / `activeSsoProxyConfig` — `connect-destination.ts:183-192`, `:151-177`. `--profile` else active profile by name; throws a `ConfigurationError` with "codemie profile switch … / --profile" hints when the active profile is not SSO-backed. Used by connect without a background connector (`--vscode`, `--codex-desktop`, `--omp` alone, `:331`) — so those forms already use active, not the record.
- Pre-#956 behaviour (v0.17.5): `git show ca24ac71^:src/cli/commands/proxy/connect-orchestrator.ts:1229` — `resolveSsoProxyConfig(opts.profile, …)`, i.e. `--profile` else active. Record precedence arrived with `ca24ac71` (#956, first tag v0.17.6).
- `ConfigLoader.getActiveProfileName(process.cwd())` is the single source of "active" for connect, `proxy start` (`start.ts:59`) and `restart` with no record (`restart.ts:181-183`).

**Purpose P2 — "tell me why a profile was chosen."**
- `printProfileLine` — `connect-orchestrator.ts:1297-1303`: verbose prints `(source: <PROFILE_SOURCE_LABELS>)` (`connect-destination.ts:58-64`, `record` → "proxy connection"); non-verbose prints only `Using profile: X`. Skipped when the Claude Code OTLP confirmation is shown (`:1306-1307`), whose header prints its own `Using profile:` (`prompts/analytics-confirmation.ts:123`, no source).
- None found that warns when the recorded profile differs from the active one (searched `getActiveProfileName` and `record` in connect-destination/orchestrator).

**Other touched code**
- `ensureDaemon` — `connect-orchestrator.ts:636-712`: a running daemon whose profile/port/project/provider/URL/model differs from the request (`daemonMatchesRequest`) is stopped and respawned ("Restarting proxy to match the requested profile…", `:672-690`).
- `finishConnect` — `connect-orchestrator.ts:1505-1531`: after any target is wired, `writeConnectionRecord(state, profile, …)` overwrites the record with the profile connect ran on.
- `confirmConnectDestination` — `connect-destination.ts:413-455`: destination stored and no `--profile` → stored destination kept unchanged whatever profile was chosen (`:418-420`).

### Decisions Already in the Code
- Record before active in connect — `connect-destination.ts:276`; alternative: active (v0.17.5 behaviour). Recorded reason: spec `docs/superpowers/tasks/2026-12-02-background-destination-consent/spec.md:19` ("else the connection record's profile, when there is one, is saved without asking") and decision line 78 ("A connection record's profile is saved at the next connect without a prompt over prompting an upgraded home"); AC18 (`:52`). The spec frames it for **upgraded homes with no stored destination**; the code also takes the record when a destination is stored (tests at `connect-destination.test.ts:534`, `:560`).
- Several SSO profiles → prompt, not active — spec AC2 (`spec.md:36`); `--yes` → active with deprecation (AC3, `:37`, removal 2026-12-31).
- Connect without `--profile` keeps a stored destination "over re-resolving the active profile — user" (`spec.md:65`).
- Record `profile` means "the daemon's upstream profile" (`spec.md:11`); `start|restart --profile` choose the upstream only, never the destination.
- `proxy start` without `--profile` uses the active profile but never overwrites an existing record, only seeds one (`start.ts:82-88`, `launch-daemon.ts:40-42`); `restart` without `--profile` uses the record, else active (`restart.ts:52`, `:176-192`).
- `writeConnectionRecord` refuses when the daemon's profile differs from the requested one (`daemon-manager.ts:283-289`).
- Profile-guard convention: load the active profile **by name** so env vars do not clobber it (`connect-destination.ts:152-158`, `start.ts:57-59`).

### Task Statements Checked Against the Code
- "chooseConnectProfile order: --profile, record, stored+active, --yes active, only SSO, list" — **holds** (`connect-destination.ts:273-310`); additionally record is skipped on a local-folder machine (`:276`) and an SSO set-up offer sits before "only".
- "Without --verbose only prints Using profile: B; verbose shows proxy connection" — **holds** (`connect-orchestrator.ts:1297-1301`, `connect-destination.ts:61`).
- "Switching active profile has no effect until the record is removed or --profile is passed" — **holds**; the record is removed only by `analytics sync install` (`shared/analytics-collection/local.ts:120-121`, `local-plan.ts:421`); stop/disconnect do not remove it (no other `CONNECTION_FILE` delete found).
- "Background analytics go to a different project" — **holds only with no stored destination** (the record's profile's destination is then saved, `confirmConnectDestination:425-426`). With a destination stored, the destination is kept and only the daemon upstream (model requests of BYOK/Desktop/extension, request project header) follows the record profile.
- "Expected: use active when SSO-backed" — **keeps in place** spec decisions AC2/AC18/line 78 above and tests `connect-destination.test.ts:194`, `:221`, `:534`, `:560`, `:761`.
- Running daemon on the recorded profile — **holds as a consequence**: choosing another profile makes `ensureDaemon` restart the daemon (`:672-690`) and `finishConnect` rewrite the record, which then changes hook cold starts and `restart` without `--profile`.

### Consumers of Changed Contracts
Contract: the profile `chooseConnectProfile` returns, and the record `profile` connect writes from it.
- `connect-orchestrator.ts:1268-1330` — config, `profileDir` recording (`fromWorkingFolder` relies on `profileSource !== 'record'`, `:1284`), `reportDaemonProfileIdentity`, OTLP display, `ensureDaemon` request.
- Record readers (all read `profile` the last connect wrote): `cold-start-target.ts:47` (hook cold start, `resolveHookCredentials`, analytics project resolver), `restart.ts:52`, `profile-scope.ts:26`, `analytics-project-report.ts:74,158`, `analytics-consent-command.ts:98`, `agents/core/evidence/stamp.ts:149`, `bin/proxy-daemon.ts:133` (client type), `launch-daemon.ts:41`, `daemon-manager.ts:324,332`.
- `background-destination.json` readers are unaffected by profile choice when a destination is stored (`spec.md:11`).

### Architecture and Layers Affected
CLI command layer only: `src/cli/commands/proxy/connect-destination.ts` (selection), `connect-orchestrator.ts` (print/daemon/record write). Daemon lifecycle (`daemon-manager.ts`) and analytics-collection readers are consumers.

### Integration Points
`ConfigLoader` (`@/utils/config.js`), `ProviderRegistry` (`authType === 'sso'`), inquirer prompts, `isNonInteractiveEnvironment` (`@/utils/interactive.ts:14`), `deprecate` registry.

### Patterns and Conventions
`ConfigurationError` + `renderHint({reason, command})` for user-facing failures; `sanitizeDisplayText` for profile names in output; prompts close with Ctrl+C → `ConfigurationError('… Nothing was changed.')`; choose/confirm before any side effect.

---

## 3. Documentation Findings

### Guides and Architecture Docs
- `docs/PROXY-AND-ANALYTICS.md:86` "Choosing the profile" documents the record-first order as user-facing behaviour; `:88` keep/replace rules; `:94` recorded `profileDir`.
- `docs/ARCHITECTURE-PROXY.md:967` (§6.15 area): record kept for cold-start target; destination is the attribution source.
- `.ai-run/guides/` — no mention of proxy-connection.json.

### Architectural Decisions
Spec `docs/superpowers/tasks/2026-12-02-background-destination-consent/spec.md` lines 11, 17-19, 36-37, 52, 56-78 (see Decisions above). CHANGELOG `:406` "Hooks restart the proxy daemon on the recorded profile".

### Derived Conventions
Every profile-source change is mirrored in `ConnectProfileSource` + `PROFILE_SOURCE_LABELS`.

---

## 4. Testing Landscape

### Existing Coverage
- `src/cli/commands/proxy/__tests__/connect-destination.test.ts` — order cases: list prompt (`:194`), only one (`:207`), record without destination (`:221`), `--yes` active (`:234`), record not found + stored (`:534`), record's folder (`:560`), local-folder skips record (`:761`), stored kept (`:421`), Ctrl+C (`:144`). `arrange()` mocks `getActiveProfileName` (default `work`) and `readConnectionRecord` (`:71-101`).
- `connect-orchestrator.test.ts:1994-2068`, `:2854` — `Using profile:` line, verbose source suffix.
- Record readers: `cold-start-target.test.ts`, `restart.test.ts`, `start.test.ts`, `analytics-project-report.test.ts`.

### Testing Framework and Patterns
Vitest; `vi.resetModules()` + dynamic import after mocks; isolated `CODEMIE_HOME` tmp dir; console spies with `stripAnsi`.

### Coverage Gaps
- No case with record profile ≠ active profile asserting which wins (record test at `:221` uses active default `work`, record `prod`, which incidentally covers it but does not name it).
- No case for the non-SSO active profile combined with a record.
- No orchestrator test of daemon restart when the chosen profile differs from the running daemon's.

---

## 5. Configuration and Environment

### Environment Variables
`CODEMIE_HOME` (location of `proxy-connection.json`, `background-destination.json`; `daemon-manager.ts:74`); `CODEMIE_BASE_URL` etc. are guarded by loading profiles by name.

### Configuration Files
`~/.codemie/proxy-connection.json` (`version, profile, updatedAt, port?, profileDir?, clientType?, telemetryMode?`, `daemon-manager.ts:58-74`); `~/.codemie/background-destination.json` (project kind or local-folder kind); global/local `codemie-cli.config.json` (active profile).

### Feature Flags and Deployment Concerns
Deprecation `CONNECT_YES_WITHOUT_PROFILE_DEPRECATION` (removal 2026-12-31) touches the `--yes` branch.

---

## 6. Risk Indicators
- Record precedence is a recorded spec decision (spec.md:19, :78, AC18) and is pinned by tests `:221`, `:534`, `:560`; it is also documented user-facing in `PROXY-AND-ANALYTICS.md:86`.
- A different profile from connect restarts a running daemon (`ensureDaemon:672`), interrupting clients routed through it, and rewrites the record, which moves hook cold starts and `restart` without `--profile` (`cold-start-target.ts:47`, `restart.ts:52`).
- Speculative: an upgraded home with record + no stored destination would save the active profile's destination instead of the recorded one (AC18 behaviour changes).
- Speculative: with a destination stored and a record whose profile is gone, the code builds the profile from the destination (`:279-281`); an active-first order bypasses this path.
- Non-SSO active profile (litellm/bedrock/jwt): `activeSsoProxyConfig` throws; today the record masks that error when it names an SSO profile.
- Non-interactive: `promptForProfile` throws without a TTY; any new "ask" step needs the same `--yes`/no-TTY handling as `confirmConnectDestination:441-446`.
- `fromWorkingFolder` profileDir logic (`connect-orchestrator.ts:1284`) depends on `profileSource === 'record'`.
- The `Using profile` line is suppressed when the OTLP confirmation shows (`:1306`); a non-verbose source hint has two print sites.

---

## 7. Summary for Complexity Assessment

The change sits in the CLI command layer: `chooseConnectProfile` in `connect-destination.ts` (one function, ~50 lines) and the profile print in `connect-orchestrator.ts:1297-1307`, possibly the OTLP confirmation header (`prompts/analytics-confirmation.ts:123`). The record-first order was introduced deliberately by #956 (v0.17.6) for upgraded homes (spec AC18, decision "record's profile saved at the next connect without a prompt"); v0.17.5 used `--profile` else active, as connect without a background connector still does.

Downstream effects run through two existing mechanisms rather than new code: `ensureDaemon` restarts a daemon running on another profile, and `finishConnect` rewrites `proxy-connection.json`, which ten readers (hook cold start, restart, status/report, consent, stamp) consume. With a destination stored, analytics attribution is unchanged by the profile choice; without one, the chosen profile's destination is saved.

Test coverage is good for the current order (connect-destination.test.ts, Vitest with isolated `CODEMIE_HOME`), and several tests and user docs assert record precedence explicitly, so they encode current behaviour. Gaps: record≠active is not asserted by name, non-SSO active plus record, and daemon restart on profile change in connect. No novel patterns or external integrations.

---

## 8. External References

None named by the task.
