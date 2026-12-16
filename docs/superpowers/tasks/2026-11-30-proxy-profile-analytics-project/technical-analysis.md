# Technical Research

**Task**: otlp analytics project proxy-profile
**Generated**: 2026-11-30
**Research path**: filesystem

---

## 1. Original Context

Problem: contributors use codemie-code CLI; the repo (and others) commit `.codemie/codemie-cli.config.json` with a profile whose project is `epm-cdme`. OTLP analytics sessions (claude-code-otlp, copilot-cli-otlp, and other OtlpAgentAdapter hooks) get their CodeMie project from the hook's cwd config (`resolveSessionProject` in src/agents/core/event-fields/identity-fields.ts: CODEMIE_PROJECT env → session pin → nearest .codemie config's profile), frozen at first stamp (`stampEvidence`, src/agents/core/evidence/stamp.ts `hookTimeFields`). Contributors are not members of epm-cdme, so sessions are held/lost; and even members would be misattributed to epm-cdme instead of their own project.
Agreed solution (decisions already made with the user):
1. Analytics project = the project of the proxy daemon's profile (`codemie proxy start --profile <name>` → `DaemonState.project`, src/cli/commands/proxy/daemon-manager.ts). It applies to ALL analytics sessions, including managed launches (`codemie-claude --profile Y` with CODEMIE_PROJECT) — launch/harness profiles keep attributing only LLM requests (unchanged).
2. When the proxy profile has no project (or local mode): fall back to today's resolution (env → pin → cwd). proxy start/connect/restart warn; status/doctor show the analytics project line or the hint.
3. Project frozen at the first stamp; a proxy restart with another profile mid-session does not change or conflict an existing session. Records stamped from the proxy project get a local-only marker (e.g. `project_from_proxy: true`, not sent to backend; `project_source` sent as 'profile' — no backend enum change). Folder-change conflict check (`resolveProjectAtCwd` callers: claude-code-otlp.plugin.ts:307, copilot-cli-otlp.plugin.ts:160, OtlpAgentAdapter.ts:288/317) is skipped for proxy-sourced records; cwd-sourced records are checked against cwd only (ignore daemon project).
4. Cold start with no daemon state (`recoverWithoutDaemon`, `resolveHookCredentials` → `urlsOfRecordedProfile` / `resolveColdStartProfile`): take the project from the same profile the cold start will launch the daemon on.
5. Consent: `resolveConsent` at stamp uses the proxy project; `resolveConsentProject` (src/cli/commands/proxy/consent-project.ts) defaults to the analytics project (proxy first, cwd fallback); `--project` override wins.
6. Single source of truth: a new `resolveAnalyticsProject()`-style function next to resolveSessionProject.
Out of scope: personal-project consent 422 (separate spec docs/superpowers/specs/2026-11-30-personal-project-consent-design.md), backend changes, re-attributing already-held sessions.
Research: all places that compute/consume the session project for analytics (stamp, identity fields on events, pins, project_at_cwd/conflict, consent, producer attribution e.g. Cowork CoworkEventProducer, copilot-usage-enrichment, otlp-intake projectNamesOf, header-injection for metrics), DaemonState/connection record and how hooks read them, cold-start profile resolution, record-store schema/limits (recordFits, validation at record-store.ts:164), proxy start/connect/restart/status/doctor output, existing tests to extend, and risks.

---

## 2. Codebase Findings

### Existing Implementations

**Purpose A — "which CodeMie project does an analytics session belong to"**
- `resolveSessionProject` `src/agents/core/event-fields/identity-fields.ts:113` — env `CODEMIE_PROJECT` (unless `configuredWins` in native mode) → pin `readPinnedProjectName` → `projectFromHookConfig(loadHookConfig(cwd))`, then `pinProjectName`. Consumers: `stamp.ts:50` (`hookTimeFields`), `identity-fields.ts:109` (`resolveProjectName`, unstamped events), `consent-project.ts:21`.
- `resolveProjectName` `identity-fields.ts:98` — a stamped session uses `record.project` only ("single source"); otherwise `resolveSessionProject`. Called by `resolveIdentityFields` (`identity-fields.ts:45`), whose only caller is `OtlpAgentAdapter.ts:472` → `codemie_project_name` on every event.
- `loadHookConfig` `identity-fields.ts:~205` — profile = explicit `profile` opt → managed `CODEMIE_PROFILE_NAME` → `ConfigLoader.getActiveProfileName(configDir)`; start dir = `CLAUDE_PROJECT_DIR` or cwd (`walk`/`fromCwd`).
- `projectFromHookConfig` `identity-fields.ts:~150` — `configuredWins` shell fallback gated on binding state `local|unowned|not-applicable`.
- Session pin `src/agents/core/session-project-pin.ts` (24h TTL, `wx` create, hashed id).
- `hookTimeFields` `src/agents/core/evidence/stamp.ts:41` — builds `project`, `project_source` (`projectSource` `stamp.ts:93`: `'none'` unless project equals the config's project; origin `none`→`'profile'`), `profile: hookConfig?.config.name`, `projectBinding` (only when it equals launcher `CODEMIE_PROJECT`, `stamp.ts:~113`).
- Cowork producer `src/telemetry/runtime/cowork/CoworkEventProducer.ts:390` (`resolveProject`) — already uses the **daemon's profile name** (`CoworkRunner.ts:28` passes `config.profile`) but loads it with `ConfigLoader.load(workingDirectory, {name})`, so a repo-local workspace project of the session folder still wins; pinned per session (`cowork-attribution.ts`), spool-bound project kept over the pin (`:370-379`); `publishProducerAttribution` (`otlp-spool/producer-attribution.ts`) throws on a different bound project.
- Copilot usage enrichment `copilot-cli-otlp.usage.ts:203-208` — copies `codemie_project_name` verbatim from the hook-time `agent.session.end` event; no own resolution.
- Spool project binding `otlp-spool/session-project.ts` `decideProject`/`applyProjectDecision` — set-once per session, case-insensitive; a second distinct name ⇒ `project_conflict`. Fed by `otlp.plugin.ts:64` `projectNamesOf` → `hookEventProjectNames`; `local-analytics.plugin.ts:31` returns `undefined` (no gate in local mode).

**Purpose B — "the proxy daemon's profile project"**
- `DaemonState.project` / `projectBinding` `src/cli/commands/proxy/daemon-manager.ts:30-32`, persisted in `~/.codemie/proxy-daemon.json`; `readState()` `:112` reads the file without liveness check. Written via spawn args `--project` (`daemon-spawn.ts:77`).
- Value comes from `config.codeMieProject` of `ConfigLoader.load(process.cwd(), {name})` at: `start.ts:51-58`, `launch-daemon.ts:60` (`spawnForProfile`), `connect-orchestrator.ts:691/716`, `restart.ts:97-124` (`restartProject`: keeps recorded project unless `--profile` or binding now `own|none`), `otlp-cold-start.ts:71` (`startFromState`, copies `state.project`) and cold start on record `otlp-cold-start.ts:~258` → `resolveColdStartProfile` `:105` (local profile wins over global by name).
- `ProxyConnectionRecord` `daemon-manager.ts:56` — profile + port only; explicitly "no project".
- Local-mode daemon (`local-daemon.ts:42`, `mode: 'local'`) — spawned without profile/project.
- Model-traffic header: `header-injection.plugin.ts:168` `project: config.project` (daemon's), skipped for `CODEMIE_ENDPOINTS.METRICS` requests.

**Purpose C — "is this hook still in the session's scope" (folder-change)**
- `scopeViolation` `src/agents/core/evidence/session-scope.ts:38` — `canon(projectAtCwd) !== canon(record.project)` ⇒ `folder_changed`; plus generation and consent checks. Callers: `claude-code-otlp.plugin.ts:302-307` (`recordViolation`, used by transition gate `:284` and `recordGate` `:326`), `copilot-cli-otlp.plugin.ts:158-160`, `owner-pending-replay.ts:122` (uses stored `entry.project_at_cwd`, written at `OtlpAgentAdapter.ts:288,317`; field `owner-pending.ts:31`).
- `resolveProjectAtCwd` `identity-fields.ts:232` — ignores the pin; env → config from cwd.

**Purpose D — "which project a work consent is for"**
- `resolveConsentProject` `consent-project.ts:18` — `override ?? resolveSessionProject(canonical, undefined)`; callers `analytics-consent-command.ts:88`, `connect-consent.ts:42`, `claude-code-otlp-flow.ts:97,133`.
- `resolveConsent` `consent-store.ts:143`, called at `stamp.ts:~166` with `hookFields.project`.

### Decisions Already in the Code
- Analytics project and model-traffic project are **deliberately separate**: `docs/ARCHITECTURE-OTLP-PLUGIN.md:120` ("`codemie_project_name` is analytics-only … the proxy's `config.project` is authoritative for cost"); `:100` "the daemon's own current project is never used" by the forwarder. The task reverses this for analytics.
- Agent-owned fields resolved in the hook process, never via the daemon calling back (`ARCHITECTURE-OTLP-PLUGIN.md:199`, AGENTS.md OTel section). Reading `proxy-daemon.json` from a hook is established (`hook-credentials.ts:29`).
- Records are frozen, never repaired (`ARCHITECTURE-OTLP-PLUGIN.md:305`); `validate` rejects any unknown enum value; local-only fields precedent: `session_folder`, `projectBinding` (`record-store.ts:46-56`), never sent (only `evidenceHeaders` fields leave, `evidence-send.ts:76-92`).
- Record limits: `MAX_LEN` `record-store.ts:24` (project 256, profile 128…), `MAX_RECORD_CHARS = 1024` `:134`; `recordFits` `:321`; `withSessionFolder` drops `session_folder` when it would not fit (`stamp.ts:~125`). New boolean fields count toward the 1024 total.
- Daemon project depends on the cwd of `proxy start`/`connect` (`ConfigLoader.load(process.cwd(), …)`); restart preserves a `local` binding's project (`restart.ts:88-96` comment, EPMCDME-15411).
- `daemonMatchesRequest` `connect-orchestrator.ts:320` compares `state.project` — a project difference restarts the daemon on connect.

### Task Statements Checked Against the Code
- "Project from hook cwd config: env → pin → nearest .codemie" — holds (`identity-fields.ts:113-128`).
- "Frozen at first stamp (`hookTimeFields`)" — holds (`stamp.ts:41,164`; `resolveProjectName` `:104`).
- "`DaemonState.project` is the proxy profile's project" — holds with a qualifier: it is the `codeMieProject` of the named profile **as loaded from the cwd of the start command**, so a `proxy start` run inside this repo can itself resolve `epm-cdme` via `workspace.codeMieProject` (committed config line 55-57).
- "`resolveProjectAtCwd` callers 307 / 160 / 288 / 317" — holds; also consumed indirectly by `owner-pending-replay.ts:122` and `claude-code-otlp.plugin.ts:284,326` (via `recordViolation`).
- "Validation at record-store.ts:164" — holds (`project_source` enum check).
- "`project_source` 'profile' needs no backend enum change" — holds locally (enum already contains it, `record-store.ts:33`); backend acceptance unverified (outside repo).
- "Cold start takes project from the same profile" — `urlsOfRecordedProfile` `hook-credentials.ts:45` already resolves that config (`resolveColdStartProfile(record.profile).config` or `loadWorkingDirectoryProfile()`) but returns only URLs.
- "Local mode falls back" — holds that local daemon has no project (`local-daemon.ts:42`); local mode has no stamp (`ARCHITECTURE-OTLP-PLUGIN.md:51`).
- "Launch profiles keep attributing only LLM requests" — keeps `header-injection.plugin.ts:168` and launcher `CODEMIE_PROJECT` export in place; `CODEMIE_PROJECT` is also read by `stamp.ts` `projectBindingFor` and legacy `hook/end-metric.ts:131`.
- "header-injection for metrics" — `header-injection.plugin.ts:166-168` sends no project on METRICS requests; MetricsApiClient sets its own.

### Consumers of Changed Contracts
- `resolveSessionProject`: `stamp.ts:50`, `identity-fields.ts:109`, `consent-project.ts:21`.
- `EvidenceFields`/`validate` (new marker): `record-store.ts:26,152-176`; `PendingFields` (`owner-pending.ts`) copies fields; `owner-pending-replay.ts:111` `createOrRead(key, {...entry.fields})`; `evidence-send.ts:89` sends `project_source`; `analytics-resend-command.ts`/`consent-hold-releaser.ts` read `record.project`.
- `DaemonState.project`: `restart.ts:98-124`, `otlp-cold-start.ts:82`, `daemon-conflict.ts:13`, `connect-orchestrator.ts:326,807,863,975`, `index.ts:306,322` (status), `connectors/omp/codemie-models.extension.ts:64`.
- `scopeViolation` facts: the four callers above.
- Spool binding: every hook event's `codemie_project_name` across a session (`decideProject`).

### Architecture and Layers Affected
- Agent core (hook process): `identity-fields.ts`, `evidence/stamp.ts`, `evidence/record-store.ts`, `evidence/session-scope.ts`, `hook-credentials.ts`, `OtlpAgentAdapter.ts`.
- Agent plugins: `claude-code-otlp.plugin.ts`, `copilot-cli-otlp.plugin.ts`.
- CLI proxy commands: `start.ts`, `restart.ts`, `connect-orchestrator.ts`, `index.ts` (status), `doctor/backend-plan.ts`/`compose.ts`, `consent-project.ts`, `otlp-cold-start.ts`.
- Proxy daemon/spool (read-only consumers): `owner-pending-replay.ts`, Cowork producer.

### Integration Points
- Hook → `~/.codemie/proxy-daemon.json` (`readState`) and `proxy-connection.json` (`readConnectionRecord`).
- Hook → evidence store `~/.codemie/.../evidence` → forwarder headers `X-CodeMie-Project`, `X-CodeMie-Project-Source`.
- Backend analytics project gate (discards ambiguous project; `.ai-run/guides/integration/cli-analytics-events.md` cited in OTLP doc).

### Patterns and Conventions
- Never-throw resolvers returning `''`/`undefined` with `logger.debug` reasons (`withheld`, `stampEvidence`).
- Lazy import of cold-start machinery from hooks (`hook-credentials.ts:48`).
- `ProjectPolicy` per adapter (`configuredWins`, `walkFromCwd`).
- Doctor `DoctorPlan.statusLines` per collection mode (`backend-plan.ts:59`, `analytics-collection/local.ts:32`).

---

## 3. Documentation Findings

### Guides and Architecture Docs
- `docs/ARCHITECTURE-OTLP-PLUGIN.md` §project gate (`:100-110`), project resolution and pin (`:118-120`), evidence record (`:303-309`) — all describe the cwd-based behaviour this task changes.
- `.ai-run/guides/integration/external-integrations.md`, `.ai-run/guides/usage/project-config.md` (profiles/ConfigLoader).
- `docs/COMMANDS.md:2000-2038` — consent grant `--project`, analytics status.

### Architectural Decisions
- Separate analytics vs model-traffic project (`ARCHITECTURE-OTLP-PLUGIN.md:120`).
- Frozen, never-repaired record (`:305`); `project_source` = CLI config evidence only (`:309`).
- Restart project rule EPMCDME-15411 (`restart.ts:88-96`).

### Derived Conventions
- Local-only record facts are documented on the field with "never sent".

---

## 4. Testing Landscape

### Existing Coverage
- `src/agents/core/event-fields/__tests__/identity-fields.test.ts` (resolution order, mocks ConfigLoader/pin).
- `src/agents/core/__tests__/session-project-pin.test.ts`, `hook-credentials.test.ts`, `OtlpAgentAdapter.test.ts`.
- Stamp: `evidence/__tests__/matrix.test.ts`, `routing-contract.test.ts`, `oauth2-owner.test.ts`, `owner-pending.test.ts`; `otlp-spool/__tests__/evidence-lifecycle.test.ts`, `work-consent-publication.test.ts`.
- `record-store.test.ts`, `record-store.destination-markers.test.ts`.
- `claude-code-otlp.transitions.test.ts`, `claude-code-otlp.gate.test.ts`, `copilot-cli-otlp.flow.test.ts`/`.attribution.test.ts`.
- `src/cli/commands/proxy/__tests__/consent-project.test.ts`, `hook-cold-start.test.ts`, `daemon-manager.test.ts`, `doctor-compose.test.ts`, `doctor-command.test.ts`, `index.test.ts`, `connect-orchestrator.test.ts`; `tests/integration/hook-proxy-cold-start-profile.test.ts`, `proxy-status-otlp-mismatch.test.ts`.
- Cowork: `CoworkEventProducer.test.ts`, `cowork-attribution.test.ts`.

### Testing Framework and Patterns
- Vitest; `vi.hoisted` + `vi.mock` then `await import(...)` (dynamic import after mocks); env vars set/restored in `beforeEach/afterEach`.

### Coverage Gaps
- No dedicated `stamp.test.ts` or `session-scope.test.ts`; stamp covered only through matrix/lifecycle suites.
- No `start.test.ts` / `restart.test.ts` for `startProxy`/`restartProxy`/`restartProject` (only indirect via `backend.test.ts`).

---

## 5. Configuration and Environment

### Environment Variables
- `CODEMIE_PROJECT`, `CODEMIE_PROFILE_NAME`, `CODEMIE_PROJECT_BINDING` (`PROJECT_BINDING_ENV`), `CLAUDE_PROJECT_DIR` — read in `identity-fields.ts`/`stamp.ts`; `launchMode(process.env)` (`evidence/routing.js`) decides managed vs native.

### Configuration Files
- `~/.codemie/proxy-daemon.json` (DaemonState), `~/.codemie/proxy-connection.json` (record), `.codemie/codemie-cli.config.json` (repo; `workspace.codeMieProject: "epm-cdme"`), global `~/.codemie/codemie-cli.config.json`, `otlp-session-project/` pins.

### Feature Flags and Deployment Concerns
- `OTLP_ALLOW_HOOKS_ONLY_FORWARD` affects sealed conflicted sessions. Daemon outlives CLI upgrades; older daemons write state without `projectBinding`/`version`.

---

## 6. Risk Indicators

- `DaemonState.project` is itself cwd-dependent: `proxy start`/`connect` inside this repo loads the repo's `workspace.codeMieProject` (`start.ts:51`, `connect-orchestrator.ts:691`), so the proxy project can still be `epm-cdme`.
- `readState()` returns a stale state file of a dead daemon (`daemon-manager.ts:112`); hooks reading `project` from it get the last daemon's project.
- Unstamped adapters (e.g. `copilot-chat-otlp`, no `evidenceInputs`) re-resolve the project per hook via `resolveSessionProject`; a proxy restart with another profile mid-session would emit a second name ⇒ spool `project_conflict` (`session-project.ts` `decideProject`) unless the pin freezes it.
- Session pin interplay: a pin written before the change (cwd project, 24h TTL) wins in `resolveSessionProject` over anything inserted after it.
- `scopeViolation` is shared by four callers including the daemon-side `owner-pending-replay.ts:122`, which only has the stored `project_at_cwd`; a skip rule must reach replay as well.
- Record size: a new marker adds bytes against `MAX_RECORD_CHARS=1024`; `withSessionFolder` already trims to fit, and `validate` rejects unknown values — older CLIs reading a new-field record keep accepting it only if `validate` ignores unknown keys (it does, no allow-list of keys).
- `projectSource` (`stamp.ts:93`) yields `'none'` for a project that differs from the cwd config's; proxy-sourced records need their own source path.
- Cowork producer resolves the daemon profile **at the session's working directory**, a third resolution path (`CoworkEventProducer.ts:390`) — not covered by the task's list.
- Documentation contradiction: `ARCHITECTURE-OTLP-PLUGIN.md:100,118-120,307` state the opposite rule.
- Speculative: consent entries granted for the cwd project before the change no longer match sessions stamped with the proxy project (`resolveConsent` scope includes `project`).
- No direct unit tests for `stampEvidence`, `scopeViolation`, `restartProject`.

---

## 7. Summary for Complexity Assessment

The change touches the hook-time agent core (`identity-fields.ts`, `evidence/stamp.ts`, `record-store.ts`, `session-scope.ts`, `hook-credentials.ts`, `OtlpAgentAdapter.ts`), two adapters (`claude-code-otlp`, `copilot-cli-otlp`), and the proxy CLI surface (`start`, `restart`, `connect-orchestrator`, `status` in `index.ts`, doctor plan, `consent-project.ts`, `otlp-cold-start.ts`). The daemon already persists `project` in `proxy-daemon.json`, and hooks already read that file (`hook-credentials.ts`), so the data path exists; the cold-start path already resolves the target profile config but returns only URLs.

Novelty is moderate: no new pattern, but it reverses a documented decision (analytics project separate from proxy project) and extends a frozen, validated record schema with a local-only field (precedents: `session_folder`, `projectBinding`). The project feeds several coupled invariants — spool binding/conflict, folder-change stop, consent scope, `project_source` header — so consistency across stamped and unstamped adapters, pins and owner-pending replay is the main risk.

Test posture: rich Vitest coverage around identity fields, adapters, cold start, consent project, record store and doctor; gaps for `stampEvidence`, `scopeViolation` and `restartProject` as units. Key risks: cwd-dependence of `DaemonState.project` itself, stale state files, mid-session conflicts for unstamped adapters, Cowork's separate resolution, and stale architecture docs.

---

## 8. External References

- `docs/superpowers/specs/2026-11-30-personal-project-consent-design.md` (in repo, resolved) — out-of-scope neighbour: consent `422 consent_personal_project` arises from `stampEvidence` freezing `consent_ref` (`stamp.ts:166`) and `forwarder.ts:242` stopping with `consent_invalid`. No other external sources named.

## Facts Added by Review

Researched for the names the spec relies on, after the analysis above was written. Read like the facts layer; where a line here contradicts one above, this one was read later.

- `ConfigLoader.resolveProfileIdentity(workingDir, profileName?)` `src/utils/config.ts:426` — public; resolves selected name (`resolveProfileName` `:661`: explicit name, else the *local* config's `activeProfile`, else undefined) and local overlay name (`resolveLocalProfileName` `:690`: local profile of the same name → local `activeProfile` if defined locally → the only local profile → the selected name). `isLocalProfile` is true only when the two names agree and the local profile is non-empty (`:432-433`). Delegates to `resolveIdentityFor` `:438`. Returns `ProfileIdentityResolution` (`:49`: `state`, `identity`, `projectOrigin`, `identitySource`, `profileName`, `shared`, `ownCodeMieUrl`). Always cwd-dependent: reads `<workingDir>/.codemie/codemie-cli.config.json`.
- `ConfigLoader.loadGlobalConfigProfile(name?)` `:575` — public; reads only the global file. Returns `toRuntimeProfile({...record, name})` (`:69`: `null` project dropped). Unknown explicit name → `{}`; legacy single-provider config → `{...raw, name:'default'}` for any name (callers check `.name === name`, e.g. `otlp-cold-start.ts:59,113`). Throws when no name is given and there is no `activeProfile`, or no profiles. Does not classify or apply the shared fallback. Consumers on path: `modelFromState` `otlp-cold-start.ts:59`, `resolveColdStartProfile` `otlp-cold-start.ts:113`.
- `ConfigLoader.load(workingDir, cliOverrides?, envDir?)` `:206` → `resolveLayered` `:224`: defaults → global profile → local profile (skipped entirely when selected ≠ local name, `:262-265`) → `applyWorkspaceLayers` `:321` (identity keys dropped and re-applied only from `resolveIdentityFor`) → env → CLI. `codeMieProject` is **not** in `ENV_LAYER` (`:108-123`), so `CODEMIE_PROJECT` never affects `config.codeMieProject`. This is the value proxy commands record as `DaemonState.project`: `start.ts:51,58`, `restart.ts:40,120,123`, `connect-orchestrator.ts:359,385,691,716`, `launch-daemon.ts:60`, `resolveColdStartProfile` `otlp-cold-start.ts:119`, `otlp-cold-start.ts:171,188`; hook side `identity-fields.ts:222-223`, `hook-auth-profile.ts:72`; Cowork `CoworkEventProducer.ts:392`.
- `ConfigLoader.getActiveProfileName(workingDir)` `:1262` — local `activeProfile` if a local multi-provider config exists, else global `activeProfile`. Consumers: `start.ts:50`, `restart.ts:39`, `connect-orchestrator.ts:384,465`, `otlp-cold-start.ts:170,186`, `identity-fields.ts:219`.
- `ConfigLoader.getProfile(name, cwd)` `:1175` / `listProfiles(cwd)` `:1105` — local record wins over global by name; neither applies binding rules. `listProfiles` consumed by `connect-orchestrator.ts:349`.
- "`src/utils/config.ts:471-480` is where [repo `workspace.codeMieProject`] wins today" — holds, but only on the local-profile branch: when the named profile is defined in the repo (or the selected name equals the resolved local name). In this repo the committed config (`.codemie/codemie-cli.config.json`) defines only local profile `epm-cdme` (active) and `workspace.codeMieProject: "epm-cdme"`. With `--profile codemie-sso` and no local `codemie-sso`, `resolveLocalProfileName` returns `epm-cdme` ≠ `codemie-sso` → global branch → `DaemonState.project` is already the global record's project (or the shared one if `unowned`). The repo project wins only when the profile is `epm-cdme` / no `--profile` given.
- "Cold start … `resolveColdStartProfile`" — holds: local record wins by name (`otlp-cold-start.ts:111`), then `ConfigLoader.load(cwd,{name})`.
