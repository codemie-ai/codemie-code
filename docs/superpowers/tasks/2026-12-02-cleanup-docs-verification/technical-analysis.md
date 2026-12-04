# Technical Research

**Task**: analytics cleanup dead-code docs changelog deprecation verification
**Generated**: 2026-12-03
**Research path**: codegraph

---

## 1. Original Context

The verbatim requirements are the file /Users/Nikita_Levyankov/repos/codemie-ai/codemie-code/docs/superpowers/tasks/2026-12-02-cleanup-docs-verification/requirements.local.md — read it in full first; it is the task (slice 3c, the last: dead-code removal, triage of 113 advisory review findings, docs for the whole target state, real-session verification without the user). Research the code as it is NOW on branch feat/analytics-proxy-approach (head a6675b169): (a) every symbol the four slices left without a product caller — consent-project.ts / resolveConsentProject, resolveProfileAnalyticsProject, the recorded-profile lookup read sites (readConnectionRecord consumers, cold-start-target.ts, chooseConnectProfile's record branch) and which of them the daemon cold start still needs, unused exports/parameters/imports, test seeds for removed stores; (b) read the four code-review-final.json files named in the requirements and group their minor/advisory findings into: real defects a user can meet (with file and what is wrong), versus style/speculative ones — give counts and the list of the real ones with ids; (c) where docs describe old behaviour: README.md, docs/COMMANDS.md, docs/ANALYTICS-SYNC.md, docs/ANALYTICS-REPORT.md, docs/ARCHITECTURE-*.md, .ai-run/guides/, AGENTS.md OTel section, CHANGELOG.md Unreleased and its deprecation table, and what src/utils/tips-validator.ts and src/cli/deprecation.ts require of the CHANGELOG; (d) which real-session scenarios in the gaps files (slice dirs: ac17-gaps.local.md, ac13-gaps.local.md, ac19-gaps.local.md, and slice 1's deferred AC2/AC3/AC7) can run without a browser sign-in or CLI install.

(The requirements file itself is summarised in Section 8; it stays the source of truth.)

---

## 2. Codebase Findings

Paths are under `src/` unless they start with `docs/`. "S1/S2/S3a/S3b" = the four slices' `code-review-final.json`.

### Existing Implementations

**Purpose A — remove what has no product caller**

- `resolveConsentProject` — `cli/commands/proxy/consent-project.ts:30`. No product caller: only `proxy/__tests__/consent-project.test.ts` and a `vi.mock('../consent-project.js')` at `proxy/__tests__/connect-orchestrator.test.ts:168`. Its private `assertConnectableFolder` (:14, "Refusing to connect a filesystem root, your home directory…") exists nowhere else in `src/`, so that refusal has no live call site today.
- `resolveProfileAnalyticsProject` — `agents/core/event-fields/identity-fields.ts:164`. Only caller: `consent-project.ts:44`. Tests: `event-fields/__tests__/identity-fields.test.ts:218-231`. It is the only source of the `profile` argument of `analyticsProjectOr` (:171-196) and `proxyAnalyticsProject` (:204-209); the other two callers (:133, :160) pass none.
- `countPendingOwnerSessions` — `agents/core/evidence/owner-pending.ts:84`. No product caller; still mocked in `proxy/__tests__/analytics-project-report.test.ts:24,54,86,213,250` and `doctor-compose.test.ts:28` (S3b CR-025).
- Test seeds naming a file the product does not use: `storedDestinationPath` mocked as `analytics-destination.json` in `analytics-project-report.test.ts:40,300` and `doctor-compose.test.ts:19`; the real file is `background-destination.json` (S2 CR-023).
- Not found by search: a repo-wide list of unused exports/parameters/imports. Codegraph answers per symbol only; searched names: the three above, `canAskWorkConsent` (gone), `PROFILE_SOURCE_LABELS` (used, `connect-orchestrator.ts:1224`).

**Purpose B — the recorded-profile lookup (`proxy-connection.json`)**

- Reader: `readConnectionRecord` — `cli/commands/proxy/daemon-manager.ts:198`. The record holds `profile`, `port`, `clientType`, `telemetryMode` (:160-190), so not every reader is a profile lookup.
- `cold-start-target.ts`: `afterState` :50 (record's profile) feeds `coldStartTarget` :29 and `startTargetOf` :41.
  - `startTargetOf` ← `proxy/otlp-cold-start.ts:199` — **the hook's daemon cold start**; with no restartable state the record's profile is the only start target (S2 CR-029 describes "no record → nothing starts").
  - `coldStartTarget` ← `identity-fields.ts:208` (project when no destination stored), `shared/analytics-collection/destination.ts:88-89`, `proxy/analytics-project-report.ts:167`.
- Profile reads outside the cold start: `connect-destination.ts:219-223` (`chooseConnectProfile` record branch, `profileSource: 'record'`, label "proxy connection" :57), `proxy/restart.ts:40`, `analytics-project-report.ts:82`, `agents/core/evidence/stamp.ts:149` (no destination + a record → no hold), `launch-daemon.ts:42` (`shouldWriteConnectionRecord`), `analytics-collection/local-switch.ts:93`.
- Non-profile reads: `bin/daemon-components.ts:203` (clientType), `connect-orchestrator.ts:320` and `daemon-spawn.ts:38` (port), `daemon-manager.ts:274,283,305` (port write, seeding).
- Tests mocking `cold-start-target.js`: 9 files (`identity-fields*.test.ts`, `project-parity`, `routing-contract`, three adapter tests, `analytics-project-report`, `doctor-compose`, `proxy/index.test.ts`) plus its own `cold-start-target.test.ts`.

**Purpose C — deprecations and what checks the CHANGELOG**

- Registry: `cli/deprecation.ts` — `DEPRECATION_REMOVE_ON = '2026-12-31'` :18; `deprecate()` :65 writes one stderr line `Deprecated: <old> — use <replacement> instead (removal on <date>)`, silent in hooks and the scheduled run; `findPastDue` :42 and `isReleaseGate` :51 are used by `cli/__tests__/removal-date.test.ts:36-39` (fails only on main/tag/release builds). Nothing in it reads the CHANGELOG.
- The four entries the requirements name are registered: `connect-destination.ts:51`, `analytics-resend-command.ts:31`, `disconnect-orchestrator.ts:69`, `connect-orchestrator.ts:214`.
- `utils/tips-validator.ts`:
  - `checkDeprecationTables` :256-290 — inside `<!-- deprecation-table:start/end -->` blocks, a row's first cell (backticks stripped) must start with `codemie` and equal a registry `old` string exactly; every registry entry needs a row in at least one scanned file; an extra row fails. Only the first cell is compared (not the replacement or the date). `utils/__tests__/tips-validator.test.ts:199-205` runs it over `CHANGELOG.md` **and `docs/PROXY-AND-ANALYTICS.md`** as one set.
  - `scanText`/`scanDocs` :168-196 — a `codemie …` command in a code span or fence outside those blocks must not match a registered old form; `scanRetiredFlags` :232-250 — no line outside the blocks may name a retired flag; the test at :164-169 runs it over `shippedDocs()` (list not read).
  - `validateCommandExample` :85-127 — tips must parse against the live command tree (`cli/commands/tips.ts:69`).
- `utils/whatsnew.ts` parses `CHANGELOG.md` (Keep a Changelog) for release notes.

**Purpose D — the 113 advisory findings** (all `severity: minor`, `triage: advisory`: S1 25, S2 33, S3a 16, S3b 39). Grouped from each finding's `problem` text; **not re-verified against head a6675b169**, and many carry the reviewers' "reachability unconfirmed".

Describes an outcome a user can meet — 61:
- S1 (13): CR-030 nested launch keeps the parent's intake (`BaseAgentAdapter.ts:1348`); CR-032 SSO launch inherits a JWT off marker, nothing reported (:1381); CR-036 failed settings write leaves no telemetry route (`claude.plugin.ts:657`); CR-038 Copilot launcher hook file keeps stale absolute paths (`copilot-cli.plugin.ts:95`); CR-039 failed session-proxy batch dropped (`plugins/utils.ts:63`); CR-041 off-switch notice printed when nothing changed (`analytics-command.ts`); CR-042 resend releases one segment, "Nothing to resend" hides the rest (`analytics-resend-command.ts:51`); CR-046 delivery summary counts the spool root only (`delivery-summary.ts:168`); CR-047 destination record written non-atomically (`session-destination.ts:47`); CR-048 evidence of other segments not protected from the sweep (`sweep.ts:41`); CR-049 idle-segment delete without the session lock (`sweep.ts:131`); CR-051 daemon's segment cached across a login change (`otlp.plugin.ts:106`); CR-053 sweep before the first tick treats the own segment as foreign (:188).
- S2 (19): CR-019 yes stored for a project name that cannot be sent (`consent-store.ts:149`); CR-021 no-destination hold on a local-mode machine (`stamp.ts:149`); CR-022 notice suggests a grant that is refused (`claude-code-otlp.notice.ts:14`); CR-024 status lists folder agreements as consent (`analytics-command.ts:274`); CR-027 revoke reports failure after the no is stored (`analytics-consent-command.ts:148`); CR-028 revoke no longer names entries still covering the folder (:150); CR-029 destination without a connection record reports ok while nothing starts (`analytics-project-report.ts:98`); CR-030 waiting-for-consent count not filtered by project (same file; S3b CR-025 says that import is gone — may be moot); CR-031 flag notice claims consent recorded when it is not (`claude-code-otlp-flow.ts:113`); CR-034 closed profile prompt surfaces a raw error (`connect-destination.ts:145`); CR-036 login hint with an empty address (:222); CR-037 login-address-only change replaces the record and restarts silently (:283); CR-040 consent recorded under the stored owner by another account (`connect-orchestrator.ts:1271`); CR-041 first save leaves a daemon on other sync URLs (:1313); CR-043 failed destination save leaves daemon, consent and record ahead (:1343); CR-046 stored destination answers in local mode (`destination.ts:82`); CR-047 stored record accepts empty strings (`stored-destination.ts:40`); CR-048 refusal root pass treats every root session as background (`consent-refusal.ts:74`); CR-049 refusal checks before the session lock, then delete (:75).
- S3a (10): CR-020 other launchers' proxy start not rerouted on a local machine, docs say none starts it (`bin/codemie-copilot.js:182`); CR-021 unreadable settings resolve to the backend launcher (`claude.plugin.ts:717`); CR-023 profile line printed after a failed install (`analytics/index.ts:240`); CR-025 unreadable folder fails a backend run (`backend.ts:31`); CR-027 errored client check counts as connected, install refused (`border.ts:51`); CR-028 `--yes` line claims the replacement before it happened (`local.ts:209`; same as gaps F3); CR-030 restore writes a stale settings copy (:241); CR-031 error inside the leave half-leaves (:280); CR-033 notice clear is an unlocked read-modify-write (`switch-notice.ts:40`); CR-034 notice cleared before the print (:43).
- S3b (19): CR-023 deprecation table row recommends the routing another row deprecates (`CHANGELOG.md:159-160`); CR-028 session held in two places counted twice (`analytics-resend-command.ts:101`); CR-029 Decline hides what cannot be released (:119); CR-030 confirmed session vanishes from the summary (:123); CR-032 piped stdin may reach the prompt (`confirm-action.ts:24`); CR-034 sign-in page answered 200 passes as "access was not checked" and saves (`connect-destination.ts:307`); CR-037 deprecation notice printed before the routing (`connect-orchestrator.ts:1290`); CR-038 unconfigured Desktop disconnected without being listed (`disconnect-orchestrator.ts:319`); CR-040 apps named by their own flag still asked and noticed (:426); CR-041 other removal paths skip the question (:426); CR-045 group with only session rows gets no line (`doctor/compose.ts:407`); CR-047 second copy of a session id not reported (`session-lines.ts:44`); CR-049 signed out, a backend stop reads "Not sent yet" (:107); CR-051 login URL unquoted in a command, raw in `--json` (`session-state.ts:111`); CR-053 unreadable folder drops spool sessions too (`local-doctor.ts:204`); CR-055 administrator without a listed project blocked (`codemie-auth-helpers.ts:372`); CR-056 project match case-sensitive (:372); CR-057 attached session reported released every run (`consent-hold-releaser.ts:21`); CR-059 last delivery time can move backwards (`session-status.ts:467`).

Recorded as questions (`type: question`, no `problem` in the lines read) — 11: S2 CR-018, 020, 026, 032, 033, 035, 044; S3a CR-029; S3b CR-021, 022, 042, 043.

Style, test-only, performance or hypothetical — 41: S1 CR-031, 033, 034, 035, 037, 040, 043, 044, 045, 050, 052, 054; S2 CR-023, 025, 038, 039, 042, 045, 050; S3a CR-022, 024, 026, 032, 035; S3b CR-024, 025, 026, 027, 031, 033, 035, 036, 039, 044, 046, 048, 050, 052, 054, 058.

**Purpose E — real-session verification without the user**

- Recipe already used on this branch (S1 `ac13-env.local.md:5`, S2 `ac17-env.local.md:4-6`): an isolated `CODEMIE_HOME` given only `codemie-cli.config.json` and `credentials/*.enc` copied from `~/.codemie`; "CodeMie SSO works from the copied credentials (no browser sign-in needed)". Profiles there: `default` (epm-cdme-cp) and `cdme` (epm-cdme), one login, one environment. S3a and S3b did not use it (`ac13-gaps.local.md:5`, `ac19-gaps.local.md:3-4`).
- Claude Code itself is not logged in under an isolated `CLAUDE_CONFIG_DIR`; S2 ran sessions with a synthetic `.claude.json`, a dummy API key, or `ANTHROPIC_BASE_URL` = the isolated daemon (`ac17-env.local.md:6`).
- `proxy connect --claude-otlp` writes hooks to `$HOME/.claude/settings.json`, not `CLAUDE_CONFIG_DIR` (:5); `sync install --task-name <other>` still calls `launchctl bootout` on the default label (gaps F1) — the S3a wrapper puts a fake `launchctl` first on PATH.
- Scenario by scenario, as the gaps files state them:
  - Needs only an SSO-backed profile (no CLI install): S3a Q1 (SSO `codemie-claude` on a local machine), Q3 (confirmed connect with a held session, then `sync run`), Q4 (`connect --vscode --yes` cleanup); S3b G1, G2, G3 (AC12), G4 (AC14); S2 gap 2 (session-proxy session held at the "no").
  - Needs nothing: S3a "AC3 through the 15-minute sweep" (waiting only); F5 duplicate delivery after a failed connect (seen with a non-SSO connect); F3, F4 texts.
  - Needs the Copilot CLI installed and signed in: S1 AC3, S3a Q2. Needs Codex/Gemini CLIs: S3a AC3 "other launchers".
  - Starts a browser by itself: S1 AC7 — a launch with no stored login calls `startDetachedSsoLogin` (`task-11-report.md:35-41`); its ">24 h" leg needs elapsed time.
  - Needs a second login or environment: S1 AC2 other-profile (`task-11-report.md:27`); S2 gap 4 (re-login as another account).
  - Needs the user's own Claude login: S2 gap 1.

### Decisions Already in the Code

- Removal by release gate, no run-time date check — comments at `analytics-resend-command.ts:22`, `confirm-action.ts:18`, `connect-orchestrator.ts:206`, `disconnect-orchestrator.ts:60`.
- Daemon analytics URLs come from the stored destination, the profile only when none is stored; the model-request project never follows it — `shared/analytics-collection/daemon-analytics.ts:1-12,38-52`.
- "The working directory's profile is never a fallback" for a cold start — `cold-start-target.ts:21-27`.
- `chooseConnectProfile` order: `--profile`, record, stored destination + active profile, `--yes` + active (deprecated), only SSO profile, prompt — `connect-destination.ts:198-241`; the CHANGELOG Unreleased entry (line 16) documents the record step.
- The deprecation table sits in the `[0.17.0]` section of `CHANGELOG.md` (:142-168), not under `[Unreleased]`; the four slice rows are already there (:155-157, :159).

### Task Statements Checked Against the Code

- "`resolveConsentProject` … and `resolveProfileAnalyticsProject` (no product caller)" — holds (Purpose A).
- "the recorded-profile lookup, wherever it is not shared with the daemon cold start" — the cold start's share is `startTargetOf` → `afterState` → `readConnectionRecord`; every other profile read is listed under Purpose B. Keeps `proxy-connection.json` in place for port, clientType and telemetryMode readers.
- "113 in total" — holds (25 + 33 + 16 + 39).
- "CHANGELOG … a complete deprecation table" for the four forms — rows exist in `CHANGELOG.md`; `docs/PROXY-AND-ANALYTICS.md:122-141` has none of the four (the test passes on the union).
- "the CRITICAL call-out … no security sign-off claimed" — present, `CHANGELOG.md:18`.
- "Unreleased entries for all four slices" — `CHANGELOG.md:7-23` covers slices 1 and 2; no line for 3a (launchers/setup on a local machine, `sync install` following a live connection, connect asking before replacing the folder) or 3b (session lines, access check, resend/disconnect questions).
- "The three docs 3a left stale" — more than three files carry the sentences (Section 3).
- "`codemie doctor` local-mode row" — the row text "No CLI profile: this machine is in the local analytics mode" is still asserted by `doctor/__tests__/index.test.ts:177` and `doctor/checks/__tests__/doctor-checks.test.ts:463`.
- "The user … cannot do the sign-in steps" — slices 1 and 2 signed in with copied credentials, no browser (Purpose E); unverified whether those credentials are still valid.
- "The proposal's open Copilot own-login question" — unverified: the wording was not found in `analytics-proxy-approach.src.html` (searched "open question", "own login").

### Consumers of Changed Contracts

- `consent-project.js`: `connect-orchestrator.test.ts:168` mocks it; no import in product code.
- `analyticsProjectOr(…, profile)` / `proxyAnalyticsProject(stored, profile)`: internal to `identity-fields.ts`.
- `coldStartTarget` / `afterState` / `ColdStartTarget`: consumers under Purpose B, plus the 9 test mocks.
- `ConnectProfileSource` value `'record'` and `PROFILE_SOURCE_LABELS`: `connect-destination.ts:54-57,85,92`, `connect-orchestrator.ts:1224`; `connect-destination.test.ts:63-86` seeds the record.
- Deprecation registry strings: matched byte-for-byte by the tables in `CHANGELOG.md` and `docs/PROXY-AND-ANALYTICS.md`.

### Architecture and Layers Affected

CLI (`cli/commands/proxy/*`, `cli/commands/shared/analytics-collection/*`, `cli/deprecation.ts`), agent core (`agents/core/event-fields`, `agents/core/evidence`), SSO proxy plugins (`providers/plugins/sso/proxy/plugins/otlp-spool/*`, `otlp.plugin.ts`), utils (`tips-validator.ts`), docs.

### Integration Points

Hook cold start (`otlp-cold-start.ts`) ↔ `cold-start-target.ts` ↔ `daemon-manager.ts`; real backend `https://codemie.lab.epam.com` for any signed-in scenario; macOS `launchctl` per-user domain (not isolated by `HOME`).

### Patterns and Conventions

`registerDeprecation(entry)` at module load + `deprecate(entry)` at the call site; marked deprecation tables; `ConfigurationError` + `renderHint`; modules "kept free of the connect machinery" because hooks import them (`cold-start-target.ts:6`, `daemon-analytics.ts:12`).

---

## 3. Documentation Findings

### Guides and Architecture Docs

Sentences describing behaviour the requirements say 3a changed (local machine refuses; a profile decides the mode):
- `README.md:701` ("no CLI profile"), `:833` (`setup`, launchers and `--task` "are refused there"; `proxy start/restart` "refuse `--profile`").
- `docs/ANALYTICS-SYNC.md:304-310`, `:674` (doctor row), `:675`, `:677` (connect/disconnect "refused"), `:781-786` ("One mode per machine"), `:798-802`.
- `docs/PROXY-AND-ANALYTICS.md:46`, `:104`, `:114`; table row `:132` says `--claude-otlp` "also connects Claude Desktop and the VS Code Claude Code extension".
- `docs/AUTHENTICATION.md:159` ("refuses every launcher"), `docs/CONFIGURATION.md:211`, `AGENTS.md:247` (OTel section: "a machine with no CLI profile").
- `docs/ARCHITECTURE-OTLP-PLUGIN.md:66` (cold start "from ~/.codemie/proxy-connection.json"), `:189`.

Target-state terms (`background-destination.json`, `project-consent.json`, "background destination", `waiting_login`, "last delivery", "not a member") appear 6 times in all: README 1, ANALYTICS-SYNC 2, COMMANDS 1, PROXY-AND-ANALYTICS 2; none in `docs/ARCHITECTURE-PROXY.md`, `docs/ARCHITECTURE-OTLP-PLUGIN.md`, `docs/ANALYTICS-REPORT.md` or `.ai-run/guides/`. Among guides only `security/security-practices.md:133-139` mentions the session proxy. Not opened: `docs/COMMANDS.md` lines 119, 123, 303, 2047 (matches on long lines), `docs/ANALYTICS-REPORT.md`, `docs/HOOKS.md:585`.

### Architectural Decisions

`docs/ARCHITECTURE-OTLP-PLUGIN.md`, `docs/ARCHITECTURE-PROXY.md`; `CHANGELOG.md:189` (removal tracked in the pull request checklist).

### Derived Conventions

Docs teach vendor flags only; old forms live inside marked tables. `openwiki/` is generated.

---

## 4. Testing Landscape

### Existing Coverage

`proxy/__tests__/consent-project.test.ts`, `cold-start-target.test.ts`, `connect-destination.test.ts`, `connect-orchestrator.test.ts`, `index.test.ts`, `analytics-project-report.test.ts`, `doctor-compose.test.ts`; `event-fields/__tests__/identity-fields.test.ts`; `cli/__tests__/deprecation.test.ts`, `removal-date.test.ts`; `utils/__tests__/tips-validator.test.ts`; `tests/integration/hook-stdout.test.ts:510-557` (uses a CHANGELOG copy).

### Testing Framework and Patterns

Vitest; `vi.mock` of whole modules with dynamic import after setup; temp homes.

### Coverage Gaps

Test-gap findings in the reviews: S2 CR-025, 038, 042; S3b CR-027, 052. `chooseConnectProfile` and `prepareDaemonLaunch` show no covering tests in codegraph.

---

## 5. Configuration and Environment

### Environment Variables

`CODEMIE_HOME`, `HOME`, `CLAUDE_CONFIG_DIR`, `CODEMIE_DEBUG`, `GITHUB_REF` / `GITHUB_EVENT_NAME` (release gate), `CODEMIE_SESSION_ANALYTICS_URL|KEY|OWNER|ENV_URL|OFF`.

### Configuration Files

`~/.codemie/proxy-connection.json`, `background-destination.json`, `project-consent.json`, `work-consent.json`, `analytics-sync.json`, `proxy-daemon.json`.

### Feature Flags and Deployment Concerns

No feature flag. Removal date 2026-12-31 is 28 days after this analysis; the gate fails main/tag/release builds from 2027-01-01 while entries stay registered.

---

## 6. Risk Indicators

- The cold start depends on the connection record's profile (`otlp-cold-start.ts:199`); a requirement to remove "the recorded-profile lookup" keeps this mechanism in place — see "Existing Implementations", Purpose B.
- The finding grouping (61 / 11 / 41) rests on review text, not on the code at head; several findings may already be moot (S2 CR-030, S1 CR-046).
- Signed-in scenarios deliver real analytics to a real backend project; whether copying `credentials/*.enc` is acceptable in this run is not stated in the requirements.
- `docs/PROXY-AND-ANALYTICS.md` is a second deprecation table the requirements do not name; a row whose first cell differs by one character from the registry string fails `tips-validator.test.ts:199`.
- Stale sentences exist in files outside the requirements' list (`docs/AUTHENTICATION.md`, `docs/CONFIGURATION.md`, `docs/PROXY-AND-ANALYTICS.md`).
- `launchctl bootout` of the default label crosses homes (gaps F1); `connect` writes `$HOME/.claude/settings.json` regardless of `CLAUDE_CONFIG_DIR`.
- No repo-wide unused-export list was obtained.
- Speculative: removing `resolveProfileAnalyticsProject` leaves the `profile` parameters of two private functions without a source.
- Speculative: the 9 test files mocking `cold-start-target.js` and the two mocking `countPendingOwnerSessions` change with any removal there.
- The Copilot own-login question's wording was not located in the proposal.

---

## 7. Summary for Complexity Assessment

The task touches the CLI proxy commands, the shared analytics-collection modules, agent-core identity and evidence code, the SSO proxy's spool plugins, one validator and about ten documentation files. Three symbols have no product caller today (`resolveConsentProject` with its file and test, `resolveProfileAnalyticsProject`, `countPendingOwnerSessions`). The recorded-profile lookup has about fourteen product read sites; one chain (`startTargetOf` → `afterState`) is the hook's daemon cold start, and the record also carries port and client fields.

Nothing here is technically new: deprecations, marked tables and the isolated-home recipe all exist. The breadth is the cost: 113 advisory findings (61 describe an outcome a user can meet, 11 are open questions, 41 are style, test-only or hypothetical, none re-verified at head), stale local-mode sentences in seven files, and target-state terms absent from the architecture docs and guides. The CHANGELOG already holds the four deprecation rows and the CRITICAL call-out; its Unreleased section has no 3a or 3b entries.

Tests exist for every area and mock the modules in question widely, so removals ripple into test files. Verification risk is highest: most open scenarios need an SSO-backed profile, which slices 1 and 2 obtained from copied credentials without a browser; three need a CLI that is not installed, a second login, or a browser the launch opens by itself.

---

## 8. External References

- `docs/superpowers/tasks/2026-12-02-cleanup-docs-verification/requirements.local.md` — resolved, read in full. Scope: (1) remove `consent-project.ts`, its test, `resolveProfileAnalyticsProject`, the recorded-profile lookup where not shared with the cold start, other caller-less code; (2) triage 113 findings: fix a real defect a user can meet (wrong output, lost or duplicated data, misleading message, crash, unsafe file mode, race on stored state), list the rest with reasons in one follow-ups file; (3) docs for the whole target state, CHANGELOG Unreleased for all four slices, deprecation table with four forms due 2026-12-31, CRITICAL call-out without a sign-off claim, Copilot own-login question recorded as open ("keep as today"), no hand-edit of `openwiki/`; (4) verification report per proposal case with exact commands for each open scenario. Constraints: released flags keep working; isolated homes only; never touch the real `~/.claude/settings.json`, `~/.codemie`, the user's daemons, real `launchctl`, global installs; model-request attribution headers keep their source; notices to stderr; no push, no PR.
- Four `code-review-final.json` (slice dirs `2026-12-01-session-proxy-analytics`, `2026-12-02-background-destination-consent`, `2026-12-02-local-mode-coexistence`, `2026-12-02-session-status-connect-rules`) — resolved; the 113 minor findings read by id, file, title and problem.
- `ac17-gaps.local.md`, `ac13-gaps.local.md`, `ac19-gaps.local.md`, `ac13-env.local.md`, `ac17-env.local.md`, slice 1 `task-11-report.md:24-41` — resolved; commands Q1-Q4 and G1-G4 are in the gaps files verbatim.
- `/Users/Nikita_Levyankov/Downloads/analytics-proxy-approach/analytics-proxy-approach.src.html` — resolved, headings only: Case 1 "CodeMie inference", Case 2 "No CodeMie inference", Case 3 "No CodeMie backend: local folder", "Rules for cases 1 and 2", "Before building". `analytics-proxy-details.src.html` — not read.
