# Technical Research

**Task**: analytics consent proxy-daemon upgrade
**Generated**: 2026-12-04
**Research path**: filesystem

---

## 1. Original Context

User instruction: "https://jiraeu.epam.com/browse/EPMCDME-18356 — firstly reproduce issue and than only fix it" (the plan must reproduce the bug first — e.g. a failing test or a scripted repro — before any fix).

Ticket EPMCDME-18356 (Bug, Major): [CLI Analytics] Pre-upgrade proxy keeps sending Claude Code analytics after consent is revoked when both builds report 0.17.5

Precondition: macOS, isolated CLI config, loopback HTTP receiver, synthetic account/project, personal-subscription Claude Code session. Running background proxy built from aa7cc977 (before PR #956). Upgraded CLI built from fe2dde82 (after PR #956). Both report 0.17.5. Profile has a legacy all-folders consent and a queued personal-subscription session stamped with that consent. 15-second proxy tick.

Description: After an in-place CLI upgrade, the background proxy can remain on the pre-upgrade build. The new CLI records a project-level `no` and reports success. The running proxy still reads the legacy all-folders consent and publishes the queued session after the withdrawal.

Steps: 1) Start aa7cc977 daemon with legacy all-folders consent; queue a synthetic Claude Code session stamped with that consent. 2) Switch only the CLI executable to fe2dde82, keep original daemon PID running. 3) Run `codemie proxy analytics consent revoke` with new CLI before next tick; verify project answer is `no`. 4) Receiver gets the session.

Actual: new CLI confirmed withdrawal; old daemon kept same PID; no compatibility warning; receiver got the queued session 12.651s after withdrawal with X-CodeMie-Project: qa-consent-upgrade and X-CodeMie-Work-Consent: explicit-folder. Control with new daemon: consent_revoked stop marker written, zero requests.

Expected: The upgraded CLI should ensure that a running daemon can enforce the project-level answer before confirming withdrawal. Once the project answer is `no`, the affected session should stop and its queued content should stay out of project analytics.

Root cause (per ticket): daemon-manager.ts compares daemon and CLI by semantic version; both report 0.17.5 so isOlderDaemon returns false for the pre-PR daemon. connect-consent.ts therefore delegates refusal processing to that running daemon. The pre-PR build reads the legacy consent store and does not apply the new project-level answer.

Related: EPMCDME-18353 (consent issue), PR #956 (commit ca24ac71 "feat(analytics): report sessions through session and background proxies with stored destinations").

Research focus: how the daemon reports its version/build identity (health/status endpoint, pid/state file), isOlderDaemon and its callers, how connect-consent.ts / consent revoke delegate to the daemon, whether a daemon capability/protocol marker exists or could be added so the CLI can detect a daemon that cannot enforce project-level consent (and restart it or process refusal itself before confirming), and existing tests for these paths that could host a reproducing test.

---

## 2. Codebase Findings

### Existing Implementations

**Purpose A — tell whether the running daemon can enforce what this CLI stores ("older daemon" detection)**
- `isOlderDaemon(state)` — `src/cli/commands/proxy/daemon-manager.ts:354-361`. Rules: state without `version` → older; own version unreadable or either non-semver → not older; else `comparePrereleaseVersions(state.version, own) === -1`. Equal versions → `false`. Own version = `getCurrentCliVersion()` (`src/utils/cli-updater.ts:48`, reads `package.json` `version`).
- Daemon version source: `src/bin/proxy-daemon.ts:87` `version: (await getCurrentCliVersion()) ?? '0.0.0'`, persisted in state at `:276-294` (`pid, port, url, profile, gatewayKey, targetUrl, provider, project, projectBinding, model, version, clientType, syncApiUrl, syncCodeMieUrl, startedAt, health*`). `DaemonState` interface `daemon-manager.ts:26-52`.
- `/health` reply — `src/providers/plugins/sso/proxy/sso.proxy.ts:286-297`: `{status, port, startedAt, pid, analytics?}`. No version, build or capability field. Identical at aa7cc977.
- `git diff aa7cc977 HEAD` on `src/bin/proxy-daemon.ts`, `sso.proxy.ts`, `daemon-manager.ts`: **empty**. The pre-PR and post-PR daemons write the same state field set and the same `/health` body; `package.json` version is `0.17.5` at both aa7cc977 and HEAD.
- No build id / git sha / protocol / capability marker exists: grep for `buildId|gitCommit|GIT_SHA|BUILD_ID|commitHash|protocolVersion|daemonProtocol` in `src`/`scripts` hits only unrelated `codebase-memory-ui-daemon.ts` and `claude-code-otlp.plugin.ts`.
- Consumers of `isOlderDaemon` (all treat "not older" as "same capabilities"):
  - `connect-consent.ts:64` `daemonRefusalStep()` → `'applies' | 'older' | 'none'`.
  - `start.ts:82,96` — older daemon replaced from its own state (`startFromState`) on its port.
  - `connect-orchestrator.ts:615` — `older` forces a restart.
  - `otlp-cold-start.ts:134` `adoptLiveDaemon` — hook cold start does not adopt an older daemon unless `acceptOlder`.
  - `analytics-project-report.ts:194` `olderDaemonFinding()` — warning "started by an older CLI… does not know a stored consent "no"", fix `codemie proxy restart`.
  - `session-lines.ts:67` `olderDaemonRunning()`.

**Purpose B — apply a stored project-level "no" to held/queued sessions**
- `applyRefusalWithoutDaemon(key)` — `src/cli/commands/proxy/connect-consent.ts:89-109`. If `daemonRefusalStep()==='applies'` returns immediately (leaves it to the daemon's next tick). Otherwise, under `withDaemonLock`, re-checks, runs `applyRefusals(...)` (`otlp-spool/consent-refusal.ts:124`) and, for `older`, prints yellow hint `codemie proxy restart`. Errors are swallowed to `logger.debug`. Callers: `recordConnectConsent` (`connect-consent.ts:124`), `refuseConsent` (`analytics-consent-command.ts:129-132`).
- `applyRefusals` (`consent-refusal.ts`) writes stop `consent_revoked` then deletes spool data per governed session under session lock; reads `listAnswers` from `evidence/project-consent.ts`.
- Daemon-side tick: `otlp.plugin.ts:281,288` → `applyStoredDestinationRefusals` / `applyConsentRefusals` (`tick-processor.ts:229-255`). `consent-refusal.ts`, `project-consent.ts` and these tick steps are **new in PR #956** (absent at aa7cc977 — verified `git show aa7cc977:src/agents/core/evidence/project-consent.ts` fails).
- Publication-time check: `consentStatus`/`consentHolds` (`src/agents/core/evidence/consent-store.ts:~175-200`). HEAD: a project answer `no` → `'revoked'` first. aa7cc977: `consentHolds` only consults `work-consent.json` entries — a live all-folders entry → `holds`. Used by `evidence-send.ts:59` and `session-scope.ts:47-48`.

**Purpose C — the user-facing withdrawal**
- `revokeConsent` — `analytics-consent-command.ts:140-163`. Without `--all` it removes only the current folder's legacy entry (`disconnectFolder`); the **all-folders legacy entry is removed only with `--all`** (`disconnectAllFolders`). Then `refuseConsent` → `writeAnswer(no)` + `applyRefusalWithoutDaemon`; then prints unconditional success "Sessions that rely on the consent stop publishing, including queued data."

### Decisions Already in the Code
- Daemon capability is inferred from the CLI semver written by the daemon at start (`proxy-daemon.ts:87`); alternative (explicit capability/protocol field) not present; reason none found.
- Equal version ⇒ "applies": the CLI does no refusal work itself and prints no warning (`connect-consent.ts:91`).
- State compatibility convention: new optional fields documented as "absent in state files from older CLIs" (`daemon-manager.ts:35,40`); absent `version` already treated as older (`:355`).
- Replacing an older daemon is the established remedy (`start.ts:99-104` `startFromState`, ARCHITECTURE-PROXY.md:1183 "A daemon of an older CLI is replaced on its port by connect, start, restart and a hook's cold start"); revoke itself never restarts the daemon, only hints.
- Refusal never deletes on doubt (`consent-refusal.ts` header comment).

### Task Statements Checked Against the Code
- "isOlderDaemon returns false for the pre-PR daemon when both report 0.17.5" — **holds** (`daemon-manager.ts:360`; test row `['0.17.0','0.17.0',false]` `daemon-manager.test.ts:1094`).
- "connect-consent.ts delegates refusal to that running daemon" — **holds** (`connect-consent.ts:91,95`).
- "pre-PR build reads the legacy consent store and does not apply the project-level answer" — **holds** (no `project-consent.ts` / `consent-refusal.ts` at aa7cc977; old `consentHolds` reads `work-consent.json` only).
- "no compatibility warning" — **holds**: the `older` hint (`connect-consent.ts:98-103`) is unreachable when versions are equal.
- "verify project answer is `no`" while legacy all-folders consent remains — **holds**: revoke without `--all` leaves the all-folders entry (`analytics-consent-command.ts:150`), which the old daemon still honours.
- "X-CodeMie-Work-Consent: explicit-folder" header from the old daemon — **unverified** here (old daemon code at aa7cc977; not traced).

### Consumers of Changed Contracts
None changed yet. Shared items a fix would plausibly touch, with every consumer found:
- `isOlderDaemon` — 6 call sites listed under Purpose A; mocked in tests `connect-consent.test.ts`, `analytics-consent-command.test.ts`, `analytics-project-report.test.ts`, `doctor-compose.test.ts`, `connect-orchestrator.test.ts`, `index.test.ts`, `session-lines.test.ts`; table test `daemon-manager.test.ts:1088-1112`.
- `DaemonState` / state file `~/.codemie/proxy-daemon.json` — written by `proxy-daemon.ts:108-118`, `writeState` (`daemon-manager.ts:122`, also `otlp-cold-start.ts`); read by `readState/checkStatus/readDaemonStatus` and their callers; `daemon-status-contract.test.ts` pins shape.
- `/health` body — `answersOnOwnPort` (`daemon-manager.ts:88`), `parseAnalyticsReply` (`health-check.ts`), ProxyWatcher.

### Architecture and Layers Affected
- CLI layer: `src/cli/commands/proxy/` (`daemon-manager.ts`, `connect-consent.ts`, `analytics-consent-command.ts`, `start.ts`, `connect-orchestrator.ts`, `otlp-cold-start.ts`, `analytics-project-report.ts`, `session-lines.ts`).
- Daemon binary: `src/bin/proxy-daemon.ts`.
- Provider/proxy plugin layer: `sso.proxy.ts` (`/health`), `otlp.plugin.ts`, `otlp-spool/{tick-processor,consent-refusal,evidence-send}.ts`.
- Core evidence: `src/agents/core/evidence/{consent-store,project-consent,stop-marker}.ts`.

### Integration Points
- CLI ↔ daemon contract is file-based (`proxy-daemon.json`) plus `/health`; locks via `daemon-lock.ts` (`withDaemonLock`, `DAEMON_LOCK_COMMAND_BUDGET_MS`) and per-session `session-lock.ts`.
- Consent stores: `work-consent.json` (legacy, `consent-store.ts`) and project answers (`project-consent.ts`).

### Patterns and Conventions
- Dynamic import of heavy modules (`isOlderDaemon` imports `cli-updater.js` lazily; `applyRefusals` imported lazily).
- Hints via `renderHint({reason, command})`; errors via `ConfigurationError`/`ToolExecutionError`; logging `logger` + `sanitizeLogArgs`.

---

## 3. Documentation Findings

### Guides and Architecture Docs
- `.ai-run/guides/architecture/architecture.md`, `development-practices.md`, `testing/testing-patterns.md` apply generally; none covers daemon version compatibility or consent.
- `docs/ARCHITECTURE-PROXY.md` §daemon start (~line 1175-1190) documents older-daemon replacement.
- `docs/superpowers/specs/2026-11-30-personal-project-consent-design.md` (untracked) — design of project consent; no "older daemon"/"same version" text matched.

### Architectural Decisions
- "Kept apart from connect-orchestrator.ts" (`connect-consent.ts:1-7`): consent step separate from daemon lifecycle.

### Derived Conventions
- Optional state fields, absent ⇒ older-CLI semantics.

---

## 4. Testing Landscape

### Existing Coverage
- `src/cli/commands/proxy/__tests__/daemon-manager.test.ts:1088-1112` — `isOlderDaemon` table; pins own version via mocked `getCurrentCliVersion` (`:38-42`).
- `__tests__/connect-consent.test.ts:99-141` — no daemon → deletes held; daemon alive & not older → only records (`:114`); older → deletes here + restart hint (`:126-141`). Mocks `readState/isDaemonAlive/isOlderDaemon` (`:19-25`); seeds held sessions (`seedHeld`).
- `__tests__/analytics-consent-command.test.ts:242-270` — same three cases for `consent revoke`.
- `otlp-spool/__tests__/consent-refusal.test.ts`, `tick-processor.test.ts`, `work-consent-publication.test.ts` — daemon-side refusal and publication.
- `evidence/__tests__/work-consent-seed.ts` — `connectAllFolders`/`connectFolder` helpers to seed a legacy all-folders consent.
- Integration: `tests/integration/proxy-daemon-lifecycle.test.ts`, `proxy-otlp-respawn-recovery.test.ts`, `hook-proxy-cold-start-profile.test.ts`.

### Testing Framework and Patterns
Vitest; `vi.hoisted` + `vi.mock(..., importOriginal)` for `daemon-manager.js`; dynamic `await import()` after mocks; temp home via mocked `@/utils/paths.js`.

### Coverage Gaps
- No test for a live daemon with a version **equal** to the CLI that lacks project-consent capability (the bug). The consent tests mock `isOlderDaemon`, so they cannot reproduce it — a repro needs a real `isOlderDaemon` with state `version === getCurrentCliVersion()`.
- No test asserts a daemon capability on state or `/health` (none exists).

---

## 5. Configuration and Environment

### Environment Variables
None specific; `CODEMIE_DEBUG` for debug logs. Home via `getCodemieHome()`.

### Configuration Files
`~/.codemie/proxy-daemon.json` (daemon state), `proxy-connection.json`, `background-destination.json`, `work-consent.json`, project-consent answers file (`projectConsentPath()`).

### Feature Flags and Deployment Concerns
No flags. In-place npm upgrade replaces `package.json`/dist while the detached daemon keeps running old code; version number unchanged across commits between releases.

---

## 6. Risk Indicators

- Version-only capability detection: any unreleased commit pair with equal `package.json` version is indistinguishable (`daemon-manager.ts:354`, `proxy-daemon.ts:87`); state and `/health` are byte-identical in shape between aa7cc977 and HEAD.
- Speculative: a capability/protocol field added to state or `/health` would be absent in already-running pre-PR daemons, so "absent ⇒ cannot enforce" would match the existing "absent version ⇒ older" convention — but would also classify every currently running post-PR (#956) daemon as incapable until restarted.
- Changing `isOlderDaemon` semantics ripples to 6 callers (start/connect restart, hook cold-start adoption, report findings, session lines) — not only consent.
- `applyRefusalWithoutDaemon` swallows all errors and revoke prints unconditional success (`analytics-consent-command.ts:161`), so a failed/skipped enforcement is invisible to the user.
- Revoke without `--all` leaves the legacy all-folders entry the old daemon honours (`analytics-consent-command.ts:150`); deleting held sessions CLI-side does not stop new hook writes the old daemon later publishes.
- Even CLI-side `applyRefusals` under the daemon lock races the old daemon's tick (old daemon does not take the session lock semantics introduced in #956 — unverified).
- Existing consent tests mock `isOlderDaemon`; a reproducing test must exercise the real comparison.

---

## 7. Summary for Complexity Assessment

The bug sits at the CLI↔daemon compatibility seam. Detection is a single function, `isOlderDaemon` (`src/cli/commands/proxy/daemon-manager.ts:354`), comparing the semver the daemon wrote into `proxy-daemon.json` at start with the CLI's `package.json` version. The pre-#956 and post-#956 builds both report 0.17.5, and neither the state file nor `/health` (`sso.proxy.ts:286`) carries any build, protocol or capability marker — those files are unchanged since aa7cc977. `connect-consent.ts:applyRefusalWithoutDaemon` therefore takes the `applies` branch, does nothing locally, prints no warning, and `consent revoke` reports success while the old daemon (which has no `project-consent.ts`/`consent-refusal.ts` and whose `consentHolds` honours the untouched legacy all-folders entry) publishes the queued session.

Layers touched: CLI proxy commands (daemon-manager, connect-consent, analytics-consent-command, possibly start/connect-orchestrator/otlp-cold-start through `isOlderDaemon`), the daemon binary state write, and optionally the `/health` reply. Novelty is low-to-moderate: the "older daemon" handling path (local refusal + restart hint, and replacement in start/connect) already exists; what is missing is a way to classify an equal-version daemon. Six callers share `isOlderDaemon`.

Test posture is good for hosting a repro: `connect-consent.test.ts` and `analytics-consent-command.test.ts` already cover the three daemon branches with seeded held sessions, and `daemon-manager.test.ts` has an `isOlderDaemon` table — but the consent tests mock `isOlderDaemon`, so a reproducing test needs a real state file with an equal version and no capability marker. Key risks: blast radius of changing `isOlderDaemon`, treating already-running #956 daemons, swallowed errors with unconditional success text, and the legacy all-folders entry surviving a revoke without `--all`.

---

## 8. External References

- `https://jiraeu.epam.com/browse/EPMCDME-18356` — not fetched; the ticket content is reproduced verbatim in `task_context` (Section 1) and was used as the source.
- Commits named: aa7cc977 and ca24ac71/fe2dde82 resolved in the local git history; facts used: `package.json` version 0.17.5 at both; `project-consent.ts`, `consent-refusal.ts`, refusal tick steps added by ca24ac71; daemon state/health code unchanged between aa7cc977 and HEAD.
