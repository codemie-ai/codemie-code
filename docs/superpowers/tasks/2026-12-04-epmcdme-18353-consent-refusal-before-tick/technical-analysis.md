# Technical Research

**Task**: consent refusal revoke grant resend proxy-tick
**Generated**: 2026-12-04T14:45:00Z
**Research path**: filesystem
**Scope**: repository `codemie-code` (affected), branch `fix/consent-refusal-before-tick` at `2bb5ebbc`, no diff against `origin/main`. Paths are relative to that repository's root.

---

## 1. Original Context

Ticket EPMCDME-18353 (Bug, Major) — its text verbatim (Jira wiki markup):

Title: [CLI Analytics] Revoked Claude Code analytics can be resent if consent is granted again before the next proxy tick

h3. Precondition
* CodeMie CLI 0.17.5 built from main {{fe2dde82}}, including [PR #956|https://github.com/codemie-ai/codemie-code/pull/956]. Checked on macOS on 4 Dec 2026.
* A running background proxy with a stored destination and a personal-subscription Claude Code session queued as {{work_consent_required}}.
* The reproduction uses an isolated CLI configuration, a synthetic project and session, and a loopback HTTP receiver. The proxy tick is 12 seconds in the reproduction.

h3. Description
Revoking consent writes a project-level {{no}}. If consent is granted again before the running proxy processes that answer, the old held session can be released with {{resend}} and published to the project.

h3. Steps to reproduce
# Start the background proxy in an isolated test configuration and queue a synthetic personal-subscription Claude Code session held for {{work_consent_required}}. Record its session ID.
# Run {{codemie proxy analytics consent revoke}} and confirm the stored answer is {{no}}.
# Before the next proxy tick, run {{codemie proxy analytics consent grant --yes}}, then {{codemie proxy analytics resend --yes}} in that same isolated configuration.
# Wait for the next proxy tick and check the receiver for the session ID from step 1.

h3. Actual result
|| Check || Result ||
| Revoke, grant, and resend before the next tick | Reproduced twice. The commands completed in 1.6–2.4 seconds. The session had no stop marker and the CLI reported one released session. |
| HTTP delivery | The loopback receiver received the old session. The repeated run sent {{X-CodeMie-Project: qa-consent-race}} and {{X-CodeMie-Work-Consent: explicit-folder}}. |
| Control with {{no}} left in effect until the next tick | The proxy wrote {{consent_revoked}}, removed the queued session, and sent no request for it. |

h3. Expected result
Per the background destination and consent spec, AC8, revoke stops the affected sessions and deletes their held data. A later grant authorizes new sessions. It must leave the session that was pending at revocation stopped and ineligible for resend.

h3. Root cause
* {{connect-consent.ts}} defers refusal processing to the next tick when the running daemon supports project-level consent.
* {{consent-refusal.ts}} scans the current project answers. An intervening grant replaces {{no}} with {{yes}} before the scan sees the refusal. The queued session then remains eligible for {{resend}}.

h3. Impact
A user can explicitly revoke personal-subscription analytics and later grant consent for new work. If both actions occur between proxy ticks, a subsequent resend can publish data queued before the revocation to the work project. The outcome was reproduced with synthetic data against a local receiver.

---

## 2. Codebase Findings

Prefixes: `PROXY/` = `src/cli/commands/proxy/`, `EVID/` = `src/agents/core/evidence/`, `SPOOL/` = `src/providers/plugins/sso/proxy/plugins/otlp-spool/`.

### Existing Implementations

**A — a revoke stops the sessions held at that moment and deletes their held data**
- `applyRefusals` `SPOOL/consent-refusal.ts:124`. Reads the answers of one owner + environment (`:37-41`); with no current "no" it returns 0 and walks nothing (`:126-127`). Else, per session at the spool root, in the daemon's segment (those with a destination record skipped, `:74`) and in owner-pending (`:93-115`): the record's project is refused and the session is governed (`isGoverned` `:58-68`: new-contract record, no `agent`, and a `consent_ref`, a `work_consent_required` hold, an earlier `consent_revoked` stop or a sticky Personal verdict) → `writeStop(key,'consent_revoked')`, then `deleteSession` (`:81-84`). Nothing is deleted on doubt (`:22-23`).
- The daemon's tick step: `applyConsentRefusals` / `applyStoredDestinationRefusals` `SPOOL/tick-processor.ts:229,243`, called at `src/providers/plugins/sso/proxy/plugins/otlp.plugin.ts:281,288` — a background daemon only, each tick, before the session walk. Tick period `sendIntervalMs()` `SPOOL/spool-config.ts:66-67`: `OTLP_SEND_INTERVAL_MINUTES`, default 2 minutes.
- `applyRefusalWithoutDaemon` `PROXY/connect-consent.ts:89`. A live daemon that is not an older daemon (`daemonRefusalStep` `:61-65`) → returns at once, nothing stopped or deleted (`:91`). No daemon or an older daemon → `applyRefusals` in the CLI process under `withDaemonLock` (`:93-97`), with the `codemie proxy restart` hint for an older daemon. Failures are logged at debug and swallowed (`:105-108`). Callers: `refuseConsent` `PROXY/analytics-consent-command.ts:129-132` (`consent revoke`, deprecated `disconnect-folder`); `recordConnectConsent(key,'no')` `PROXY/connect-consent.ts:124` (the connect question declined, from `PROXY/connect-orchestrator.ts:1392`).
- Distance: with a live current-version daemon the stop exists only after a tick that still finds "no" as the current answer.

**B — a later grant leaves that session stopped and not resendable**
- Stop marker `EVID/stop-marker.ts:78` (`writeStop`): a create-once file per record key, written by temp file + hard link, first reason stays, outlives the deleted spool files. Read by `isStopped` in `SPOOL/hold-release.ts:120` (resend answers `stopped`), `SPOOL/evidence-send.ts:41` (`sendGuard`), `SPOOL/tick-processor.ts:112`. Distance: written only by a refusal pass that ran while "no" was current.
- Incarnation id `EVID/project-consent.ts:24,117-131`: a yes after a no gets a new `id`, so `consentStatus` (`EVID/consent-store.ts:175-195`) reads a record that froze the earlier yes as `revoked` and `sendGuard` stops it (`SPOOL/evidence-send.ts:59-60`). Covers only records with a frozen `consent_ref`; a `work_consent_required` session froze none (`SPOOL/classification.ts:107-110`).
- Legacy metrics gate `src/agents/core/session/legacy-metrics-gate.ts:178,258-262`: a consent whose `connectedAt` (= `answered_at`, `EVID/consent-store.ts:143`) is later than the session start does not cover it. The legacy `/v1/metrics` path only; the hold releaser does not read `connectedAt`.
- A record that a "no" stood between two answers: none found (searched `answered_at`, `consent_revoked`, `stopIntent`, `listAnswers`, `writeAnswer`). The answers file holds one answer per key, replaced on write (`EVID/project-consent.ts:133`). `SPOOL/stop-intent.ts:83,94` keeps a stop whose marker could not be written, in the daemon's session status; the refusal path does not use it.

**C — grant, then resend, sends sessions held for lack of consent**
- `grantConsent` `PROXY/analytics-consent-command.ts:98-122`: `writeAnswer(key,'yes')` (`:116`); prints "Applies to sessions that start after this" and names `resend` for sessions already held (`:117-118`).
- `resendHeld` `PROXY/analytics-resend-command.ts:114-145` → `releaseHeldSessions` `SPOOL/hold-release.ts:132`: each held, not stopped session, under the cross-process pid lock `<status>.forward.lock` (`:151`, the lock `processSessionTick` takes) → `consentHoldReleaser` `SPOOL/consent-hold-releaser.ts:16-28`: the current answer decides (`lookupConsent` `EVID/consent-store.ts:139-143`), and `attachConsentRef` (`EVID/record-store.ts:350`) writes the ref of the yes current at that moment. The tick then skips the hold (`SPOOL/classification.ts:107`) and sends with `CONSENT_VALUE = 'explicit-folder'` (`EVID/publication-contract.ts:9`).

**Other touched code**
- `deleteSession` `SPOOL/sweep.ts:161`: unlinks the stream files and the status; "Called under the session lock".
- `withSessionLock` `SPOOL/session-lock.ts:8-10`: an in-process promise chain per session id, not a file lock.

### Decisions Already in the Code
- With a live daemon the CLI only records the answer and the daemon applies it on its tick; the CLI deletes itself only under the daemon lock when no daemon is alive — spec (Section 8) `:25`, its plan `plan.md:101`, code `PROXY/connect-consent.ts:83-91`. Recorded alternative: the destination segment directory deleted by the CLI ("answers AR-2"). No recorded reason for deferring the stop itself.
- "A 'no' or withdrawal deletes held data now over letting it expire under the 24-hour hold — user" (spec Decisions).
- The stop is written before the delete: "a stop that cannot be recorded deletes nothing" (`SPOOL/consent-refusal.ts:82`).
- One answer per project + environment + owner in `project-consent.json`, a file older CLIs ignore, written by temp + rename under a pid store lock (`EVID/project-consent.ts:10-15,110-137`). Another `version` or one invalid entry makes it `unreadable` for every reader (`:57-66`); unknown fields are dropped on load (`:67-74`).
- Convention for a CLI process changing session state beside a live daemon: the `<status>.forward.lock` pid lock (`SPOOL/hold-release.ts:151`).
- Data direction: stored — the latest answer per key (`answer`, `id`, `answered_at`) and, per session, a stop marker. The task needs, per held session, the fact that a "no" was given while it was held, still readable after a later yes.

### Task Statements Checked Against the Code
- "`connect-consent.ts` defers refusal processing to the next tick when the running daemon supports project-level consent" — holds (`PROXY/connect-consent.ts:61-65,91`).
- "`consent-refusal.ts` scans the current project answers" — holds (`SPOOL/consent-refusal.ts:37-41,126-127`).
- "An intervening grant replaces `no` with `yes`" — holds (`EVID/project-consent.ts:133`).
- "The queued session then remains eligible for `resend`" — holds: no stop marker, and the releaser finds the new yes.
- "Revoking consent writes a project-level `no`" — holds (`PROXY/analytics-consent-command.ts:130`).
- Control row (no left until the tick) — holds (`otlp.plugin.ts:288`, `SPOOL/consent-refusal.ts:81-84`).
- "A later grant authorizes new sessions" — matches `PROXY/analytics-consent-command.ts:117` and `docs/PROXY-AND-ANALYTICS.md:107`; the same command names `resend` for sessions already held (`:118`).
- "CLI 0.17.5 … including PR #956" — holds: `package.json` 0.17.5; `ca24ac71` (#956) is an ancestor of `fe2dde82`.
- "The proxy tick is 12 seconds" and "reproduced twice, 1.6–2.4 seconds" — unverified: the default is 2 minutes, and this research ran nothing.

### Consumers of Changed Contracts
The branch changes nothing yet and the ticket names no contract to change. Dependents of what the two root-cause files expose:
- `applyRefusalWithoutDaemon` — `PROXY/analytics-consent-command.ts:131`, `PROXY/connect-consent.ts:124`.
- `applyRefusals` — `SPOOL/tick-processor.ts:234,250`, `PROXY/connect-consent.ts:97` (dynamic import).
- `writeAnswer` — `PROXY/analytics-consent-command.ts:116,130`, `PROXY/connect-consent.ts:118`.
- `project-consent.json` — `readAnswer`: `EVID/consent-store.ts:124` (through `lookupConsent` / `consentStatus`: the hook stamp, `sendGuard`, `scopeViolation` `EVID/session-scope.ts:47-48`, the legacy metrics gate, the hold releaser), `PROXY/connect-consent.ts:45`, `PROXY/analytics-project-report.ts:304`; `listAnswers`: `SPOOL/consent-refusal.ts:38`, `PROXY/analytics-consent-command.ts:177`.
- Stop reason `consent_revoked` is shown by `src/agents/plugins/claude-code-otlp/claude-code-otlp.notice.ts:12`, `PROXY/session-state.ts`, `PROXY/doctor/delivery-sections.ts`.

### Architecture and Layers Affected
CLI commands (consent, connect consent step, resend); evidence core (answer store, stop marker, consent lookups); the proxy daemon's OTLP spool (refusal pass, hold release, tick).

### Integration Points
Two processes over one CodeMie home — the CLI command and the background daemon — coordinated by files and pid locks (`withDaemonLock` `PROXY/daemon-lock.ts:22`, the forward lock, the answers store lock); daemon version check `isOlderDaemon` `PROXY/daemon-manager.ts:354`. No backend call in the refusal or the release.

### Patterns and Conventions
Evidence and spool helpers never throw; doubt means nothing deleted and nothing sent. Hook-path modules keep imports light; `PROXY/connect-consent.ts:96` imports the spool module dynamically.

---

## 3. Documentation Findings

### Guides and Architecture Docs
`.ai-run/guides/` exists; no guide mentions consent (searched "consent"); not read in depth. `docs/PROXY-AND-ANALYTICS.md:99-107` and `docs/COMMANDS.md:2027` describe revoke ("stores a no") and resend; neither says when the stop takes effect. `docs/ARCHITECTURE-OTLP-PLUGIN.md:303-304` covers the scope check and the per-project answer.

### Architectural Decisions
See "Decisions Already in the Code" and Section 8.

### Derived Conventions
See "Patterns and Conventions".

---

## 4. Testing Landscape

### Existing Coverage
- `SPOOL/__tests__/consent-refusal.test.ts` — `applyRefusals`; `:161` "a following yes neither releases nor restarts it" grants only after a refusal pass ran; `:196-246` the tick steps.
- `PROXY/__tests__/connect-consent.test.ts:99-142` and `PROXY/__tests__/analytics-consent-command.test.ts:242-272` — no daemon: deleted and stopped; a daemon alive: only the answer is recorded and the held file is asserted still there (`:114` and `:252`); an older daemon: deleted here. `analytics-consent-command.test.ts:149` — a re-grant after a no.
- `PROXY/__tests__/analytics-resend-command.test.ts` — the command, `releaseHeldSessions` mocked.
- `SPOOL/__tests__/work-consent-publication.test.ts:353-510` — real release; `:479` "a stopped session is never released". `SPOOL/__tests__/hold-release.test.ts` — dry run, `sessionIds`.

### Testing Framework and Patterns
vitest; project `unit` = `src/**/*.test.ts`, `cli` = `tests/integration/**` (`vitest.config.ts:32-67`). A temp `CODEMIE_HOME`, `vi.resetModules()`, dynamic imports, real files for records, status, spool and answers; `daemon-manager.js` mocked (`readState`, `isDaemonAlive`, `isOlderDaemon`); `seedHeld` helpers build a held governed session.

### Coverage Gaps
- No test runs no → yes (→ resend) with a live current-version daemon before a refusal pass.
- Nothing under `tests/integration/` covers consent revoke or the refusal pass (searched `consent revoke`, `applyRefusals`).

---

## 5. Configuration and Environment

### Environment Variables
`OTLP_SEND_INTERVAL_MINUTES` (tick period, default 2), `OTLP_HELD_RETENTION_MINUTES` (held data, 24 hours), `CODEMIE_HOME` (tests).

### Configuration Files
In the CodeMie home: `project-consent.json` (answers), `work-consent.json` (older folder agreements), the stored background destination, the daemon state file.

### Feature Flags and Deployment Concerns
No flag. A CLI and a running daemon of different versions can share one home.

---

## 6. Risk Indicators

- The window is the whole tick period: 2 minutes by default, not the 12 seconds of the reproduction.
- Two tests assert today's deferral with a live daemon (`PROXY/__tests__/connect-consent.test.ts:114`, `PROXY/__tests__/analytics-consent-command.test.ts:252`). Speculative: a change of when the stop is applied changes what they expect.
- The session lock the refusal deletes under is in-process only; the cross-process lock is the forward pid lock. Speculative: a stop or delete from the CLI beside a live daemon rests on which lock it takes.
- The declined connect question goes through the same deferral (`PROXY/connect-consent.ts:124`); the ticket names only `consent revoke`.
- The answers file keeps no history and is `unreadable` to every reader on an unknown version. Speculative: recording the refusal in that file meets older CLIs and daemons that read it.
- The affected set is computed when the refusal pass runs, not when the answer is stored: nothing records which sessions were held at the revoke.
- `revoke` prints "Sessions that rely on the consent stop publishing, including queued data" (`PROXY/analytics-consent-command.ts:161`) while, with a live daemon, nothing has been stopped yet.
- Not traced: the owner-pending replay after no → yes; whether `PROXY/connect-orchestrator.ts:1392` can write a yes over a stored "no" (the spec says connect never asks again).
- The reproduction was not re-run; the ticket's timings and delivery are unverified here.

---

## 7. Summary for Complexity Assessment

The defect sits in one flow across three layers of one repository: the CLI consent commands (`PROXY/analytics-consent-command.ts`, `PROXY/connect-consent.ts`), the evidence core (the single-answer store `EVID/project-consent.ts`, the stop marker `EVID/stop-marker.ts`) and the daemon's spool (`SPOOL/consent-refusal.ts`, `SPOOL/hold-release.ts`). The ticket's root cause holds line by line: with a live current-version daemon `applyRefusalWithoutDaemon` returns without stopping anything, `applyRefusals` acts only on a "no" that is still the current answer, and a grant replaces that answer, so the held session has no stop marker and `resend` attaches the new yes to it.

What already exists and is unit-tested: a create-once cross-process stop marker that `resend`, the tick and the forwarder all honour; the refusal walk with its rules for which sessions are governed; a CLI-side run of that walk under the daemon lock (today only with no daemon or an older one); and the forward pid lock a CLI process already takes beside a live daemon. Nothing records that a "no" stood between two answers.

Unit tests around the area are dense (six files, one temp-home pattern); two assert the current deferral, and none covers no → yes before a refusal pass. Risk factors: two processes sharing files with an in-process session lock on the delete path, mixed CLI and daemon versions on one home, and the second caller of the same deferral (the declined connect question).

---

## 8. External References

- **"the background destination and consent spec, AC8"** — resolved, inside the repository: `docs/superpowers/tasks/2026-12-02-background-destination-consent/spec.md`.
  - AC8 (`:42`): "After a stored "no" or a revoke, governed sessions of that project, environment and owner send nothing, a session open at that moment is stopped, and their held data is deleted. A session open under an "all folders" agreement sends nothing after the revoke. A session-proxy session of the same project held at that moment, another project's sessions and work-funded sessions are still there afterwards."
  - Design text (`:25`): "The CLI records the answer; the daemon reads it on its tick, stops each affected session and deletes its held data under the session lock; the CLI deletes itself only under the daemon lock when no daemon is alive. The affected set is the held governed background sessions whose evidence record, or owner-pending fields, name this project, environment and owner. No segment directory is removed. A session open at the "no" is stopped, and agreeing again does not restart it. Session-proxy sessions and other projects' sessions are untouched."
  - AC17 (`:51`): AC8 is among those shown on real Claude Code sessions in an isolated HOME / `CLAUDE_CONFIG_DIR`.
- **PR #956 (GitHub URL)** — not fetched; it is commit `ca24ac71` in this branch's history, the commit that added `SPOOL/consent-refusal.ts`.
