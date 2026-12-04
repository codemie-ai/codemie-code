# Technical Research

**Task**: CLI Analytics work consent re-check consent-store consentStatus consentHolds session-scope evidence-send legacy-metrics-gate project-consent work-consent.json proxy daemon hooks
**Generated**: 2026-12-04
**Research path**: filesystem

Workspace root: the folder holding both repositories. Repositories: `codemie-code` (`codemie-code/`, branch `fix/consent-folder-session-upgrade` = `main` = `fe2dde82`, no diff, clean tree) — **affected**; `codemie` (`codemie/`, `53e700286e`) — **not_affected** (reference only: `codemie:src/codemie/core/constants.py:70` defines `X-CodeMie-Work-Consent`; no consent store on that side). All paths below are `codemie-code:` unless prefixed.

---

## 1. Original Context

The verbatim ticket text is the description of this ticket; it holds the title, summary, description, preconditions, steps to reproduce, expected and actual result, affected areas and seven acceptance criteria. In short: after an upgrade of the CodeMie CLI from 0.17.5 to the main build of codemie-code, a Claude Code session that is open under a folder work consent is stopped for good with the reason consent_revoked, because the re-check of a session's frozen consent (consentStatus / consentHolds in src/agents/core/evidence/consent-store.ts) no longer counts a folder consent for the proxy profile's project, nor under a stored project "yes". The decided fix: the re-check holds for a folder consent that is still stored — for the session's own project while the project has no consent answer (and the session stays in the consented folder), and whatever project the folder consent names once a "yes" is stored for the session's project; a "no" revokes; the consent of a new session is unchanged.

Acceptance criteria, verbatim from the ticket file (lines 59-65):

1. A session open at the upgrade under a folder consent granted for the session's own project keeps sending while the project has no consent answer, as long as the session stays in the consented folder.
2. Once a "yes" is stored for the session's project, a session open under a folder consent keeps sending, whatever project that folder consent was granted for and in any folder.
3. A "no" for the project stops the session; removing the folder consent stops it.
4. While the project has no answer, a session whose folder consent was granted for another project is stopped, as now.
5. A session that starts after the upgrade gets consent only from the project's answer or an earlier "all repositories" agreement, as now.
6. The `doctor` / `status` line for a project with no answer and folder consents says that folder consents no longer cover the project for new sessions.
7. Sessions already stopped before the fix stay stopped.

---

## 2. Codebase Findings

### Existing Implementations

**Purpose A — decide whether the consent a running session froze is still in force (the re-check).**
- `consentStatus(ref, scope, cwd?)` `src/agents/core/evidence/consent-store.ts:175-195` → `holds | revoked | unknown`. Rules, in order: empty project → revoked (`:176`); answers file unreadable → unknown (`:179`); stored "no" → revoked (`:180`); stored "yes" whose `answerRef` equals `ref` → holds, no folder read (`:181`); stored "yes" with another ref → holds only for an **all-folders** entry with that ref, `cwd` not consulted (`:184-186`); no answer → an entry that `scopeMatches`, has that ref and, with `cwd`, covers it (`:187-191`).
- `scopeMatches` `:115-120`: owner + backend equal, then all-folders entry → any Latin-1 project; folder entry → `proxyProject !== true` **and** same project. One function, used by both the re-check (`:185`, `:189`) and the freeze `lookupConsent` (`:148`).
- `consentHolds` `:198` = `consentStatus === 'holds'`. Consumers:
  - `scopeViolation` `src/agents/core/evidence/session-scope.ts:39-52`: with a `consent_ref`, no `cwd` → `folder_changed` (`:46`); not holding with `cwd` → `folder_changed` if it holds without `cwd`, else `consent_revoked` (`:47-48`). Scope carries `proxyProject: isProxyOrigin(record)` (`:45`). Callers: Claude hook `src/agents/plugins/claude-code-otlp/claude-code-otlp.plugin.ts:302-309` (used at `:284`, `:326`); Copilot CLI hook `src/agents/plugins/copilot-cli-otlp/copilot-cli-otlp.plugin.ts:161`; owner-pending replay `src/providers/plugins/sso/proxy/plugins/otlp-spool/owner-pending-replay.ts:127`.
  - Daemon send guard `sendGuard` `src/providers/plugins/sso/proxy/plugins/otlp-spool/evidence-send.ts:40-67`: `consentHolds(ref, scopeOf(record))` **without `cwd`** → `writeStop(key,'consent_revoked')` (`:59-60`, scope `:69`). Callers: `evidence-send.ts:133`, `forwarder.ts:207`, `:583`.
- `consentStatus` direct consumer: legacy gate `legacyMetricsVerdict` `src/agents/core/session/legacy-metrics-gate.ts:185-212`, with `session.workingDirectory` (`:200`); `revoked` → final `consent-revoked` (`:201`, a `LEGACY_GATE_SKIPS` member `:33`), persisted by `metrics-sync-processor.ts:160`.
- Distance from the purpose: a folder entry's ref is `revoked` for a proxy-project scope with no answer (even an entry for that same project), and for every scope once a "yes" is stored.

**Purpose B — give a new session its consent (the freeze; the task keeps it).**
- `lookupConsent` `consent-store.ts:138-157` / `resolveConsent` `:163`. Consumers: stamp `src/agents/core/evidence/stamp.ts:245`; hold releaser `otlp-spool/consent-hold-releaser.ts:23`; legacy gate `legacy-metrics-gate.ts:95`, `:173`, `:253`.
- Answers record `src/agents/core/evidence/project-consent.ts`: `readAnswer :81`, `writeAnswer :111` (a yes over a yes keeps its id `:123`), `answerRef :140`. Writers: `src/cli/commands/proxy/connect-consent.ts:118`, `analytics-consent-command.ts:116` (yes), `:130` (no).

**Purpose C — make a stop permanent.**
- Stop marker `src/agents/core/evidence/stop-marker.ts`: once present the session never publishes; only `sweepRecords` deletes it (`:10-14`); create-once, first reason wins (`:73`). `consent_revoked` is one of `STOP_REASONS` (`:16-20`). Notice text `src/agents/plugins/claude-code-otlp/claude-code-otlp.notice.ts:12`.
- Refusal after a "no": `otlp-spool/consent-refusal.ts:17-23` (writes `consent_revoked` at `:82`, `:107`; "a later yes never restarts the session").

**Purpose D — tell the user what covers a project.**
- `answerFindings` `src/cli/commands/proxy/analytics-project-report.ts:300-326`; no answer + folder entries → `Consent for project <P>: not answered; folder consents no longer cover it, so its governed sessions wait for consent` (`:321`; doc comment `:269-277`). "Consented folders" list: `analytics-command.ts:282-285`.

**Other touched code**
- Folder/all-folders entry removal: `disconnectAllFolders :214`, `disconnectFolder :228` (called from `analytics-consent-command.ts:150`); `listConsents :251`.
- `OtlpAgentAdapter.projectAtCwdFor` `src/agents/core/OtlpAgentAdapter.ts:384-388`: a proxy-origin owner-pending entry carries its own project as `project_at_cwd`.

### Decisions Already in the Code
- Folder entries never count for a proxy-profile project: `consent-store.ts:115-120`, header `:12-22`, `ConsentScope.proxyProject` doc `:53-58`. Alternative = the 0.17.5 rule (tag `v0.17.5` = `603a2a56`, same file `:115-119`): a folder entry matched its own project, **or any project when `proxyProject`**; no answers record existed there. Reason recorded in `docs/ARCHITECTURE-OTLP-PLUGIN.md:304` (consent is one answer per project).
- Under a stored "yes" only the yes's own ref and a still-stored all-folders ref hold (`:181-186`); this applies to every scope, proxy or not. Reason: doc comment `:168-173` (carry-over of the old all-folders agreement).
- This CLI never writes `work-consent.json` entries (`:20`); 0.17.5 did (`connectFolder :208`, `connectAllFolders :224` at the tag). Tests seed them through `src/agents/core/evidence/__tests__/work-consent-seed.ts:42`, `:49`.
- Any doubt is not consent: unreadable store → `unknown`, never `holds` (`:179`, `:183`); the lookups never write.
- Convention: every check derives `proxyProject` from the record's frozen origin (`isProxyOrigin`) — `session-scope.ts:45`, `evidence-send.ts:69`, `legacy-metrics-gate.ts:198`, `stamp.ts:245`.
- Folder coverage is checked only where a `cwd` is passed: hooks and replay pass the live folder, the legacy gate the session's start folder, the send guard none.

### Task Statements Checked Against the Code
- "re-check no longer counts a folder consent for the proxy profile's project" — **holds** (`consent-store.ts:118-120` vs `v0.17.5:115-119`).
- "nor under a stored project yes" — **holds** (`:184-186`).
- "the same check is used by the Copilot CLI hook and the legacy `/v1/metrics` gate" — **holds** (`copilot-cli-otlp.plugin.ts:161`, `legacy-metrics-gate.ts:200`).
- "the stop is permanent; resend and a later consent do not resume" — **holds** for the marker (`stop-marker.ts:10-14`, `:73`); the releaser acts only on records without a `consent_ref` (`consent-hold-releaser.ts:22-26`).
- "unsent data is dropped after 24 hours" — docs say held data is kept 24 h (`docs/PROXY-AND-ANALYTICS.md:107`); the code path for a stopped session's spool was not traced — **unverified**.
- "about 2 seconds after connect" — runtime timing, **unverified** in code; the path without a hook is the daemon's `sendGuard` (`evidence-send.ts:59`).
- "both builds print 0.17.5" — **holds** (`package.json:3`; tag `v0.17.5` exists).
- AC3 "a no revokes" — **holds** today (`:180`; pinned by `consent-store.test.ts:336-337`). "removing the folder consent stops it" — holds today in the no-answer branch (`:188-191`).
- AC4 "stopped, as now" — **holds**: main stops every folder ref for a proxy scope with no answer; a non-proxy scope requires the same project (`:120`).
- AC5 / "the consent of a new session is unchanged" — **keeps `lookupConsent` + `scopeMatches` in place** (consumers under Purpose B); `scopeMatches` is the function the re-check also calls.
- AC6 — current text at `analytics-project-report.ts:321` has no "for new sessions" wording.
- AC7 — **keeps the stop marker and the persisted `legacyMetricsWithheld` in place** (Purpose C; `legacy-metrics-gate.ts:187`).
- "backend sees only the consent header and the project header" — constant found (`codemie:src/codemie/core/constants.py:70`); the named route file does not contain the literal header text and its use of the constant was not traced — **unverified**, reference only.

### Consumers of Changed Contracts
- `consentStatus` / `consentHolds` verdict: `session-scope.ts:47-48` (→ three hook/replay callers above), `evidence-send.ts:59`, `legacy-metrics-gate.ts:200`. No other reader (grep of `src`, `tests`, `docs` for both names).
- `scopeMatches` (file-private): `consent-store.ts:148` (freeze), `:185`, `:189` (re-check).
- Report line `analytics-project-report.ts:321`: pinned by `src/cli/commands/proxy/__tests__/index.test.ts:1883` (substrings `Consent for project P: not answered`, `folder consents no longer cover it`).
- Texts that restate the rule: `consent-store.ts:12-22`, `:53-58`, `:110-114`, `:168-173`; `legacy-metrics-gate.ts:70` ("which any folder consent covers" — already differs from `scopeMatches`); `src/agents/core/session/types.ts:196-199`; `docs/ARCHITECTURE-OTLP-PLUGIN.md:117`, `:303`, `:304`; `docs/PROXY-AND-ANALYTICS.md:103`, `:107`; `docs/COMMANDS.md:1998`; `CHANGELOG.md:26` ([Unreleased]).

### Architecture and Layers Affected
- Evidence core (`src/agents/core/evidence/`): consent store, session scope.
- Agent hook plugins (Claude Code, Copilot CLI) — through `scopeViolation`, no own consent logic.
- Proxy daemon spool (`otlp-spool/`): send guard, owner-pending replay.
- Legacy session metrics gate (`src/agents/core/session/`).
- CLI commands (`src/cli/commands/proxy/`): the doctor/status report line.
- Docs.

### Integration Points
- Two user-local files under the CodeMie home: `work-consent.json` (`consentStorePath`, `consent-store.ts:63`) and `project-consent.json` (`project-consent.ts:34`).
- Evidence record fields `consent_ref`, `project`, `po` (`record-store.ts`, `isProxyOrigin`); legacy `Session.legacyMetricsConsent`, `analyticsProjectOrigin`.
- Backend: none changed; the CLI sends the consent header only when `consent_ref` is frozen (`evidence-send.ts:90`, `:147`).

### Patterns and Conventions
- Lookups never throw and never write; tri-state `holds/revoked/unknown`.
- Refs are path-free 16-hex hashes: `consentRef :70` (entries), `answerRef` (answers), separate domains.
- Dynamic `import()` of the consent store on the legacy/hook path (`legacy-metrics-gate.ts:94`, `:193`).

---

## 3. Documentation Findings

### Guides and Architecture Docs
- `.ai-run/guides/` exists (architecture, development, integration, testing, standards, security, usage, `quality-gates.md`); no guide mentions consent (grep). `testing/testing-patterns.md` is the test guide.
- `docs/ARCHITECTURE-OTLP-PLUGIN.md:303-304` (folder-change check, consent for a proxy profile's project), `:117` (legacy gate); `docs/PROXY-AND-ANALYTICS.md:94-107` (Consent per project); `docs/COMMANDS.md:1998`, `:2028`.

### Architectural Decisions
- `docs/ARCHITECTURE-OTLP-PLUGIN.md:304`: an answer always wins; the older store is read only without an answer; a folder entry never covers the proxy project; every check passes the flag from the same frozen origin.
- `docs/superpowers/tasks/2026-12-02-background-destination-consent/` (spec, plan, analysis) — the task files of the change that introduced the answers record.

### Derived Conventions
- User docs call the entries "older folder agreements" (`PROXY-AND-ANALYTICS.md:98`, `COMMANDS.md:2028`); code calls them folder / all-folders entries.

---

## 4. Testing Landscape

### Existing Coverage
- `src/agents/core/evidence/__tests__/consent-store.test.ts` (416 lines, real files): proxy scope with no answer `:288-316` — `:308` asserts a same-project folder ref does **not** hold for the proxy scope; answers `:319-415` — "no" revokes all-folders and folder refs `:336-337`, all-folders ref carried under a yes `:370-377` (the folder ref itself is not asserted there, only an unknown ref `:374`).
- `session-scope.test.ts` (52 lines): `consentHolds` mocked (`:8-9`); proxy-origin cases `:26-43`.
- `legacy-metrics-gate.test.ts`: `consent-revoked` after disconnect / reconnect `:224-229`, `:363-375`; unreadable store transient `:446`. `hook.legacy-metrics-gate.test.ts` wraps the real `consentStatus`.
- `otlp-spool/__tests__/forwarder-contract.test.ts:81`, `:329-332`: `consentHolds` mocked → `consent_revoked` stop. `consent-refusal.test.ts`, `work-consent-publication.test.ts`, `owner-pending.test.ts` use the stores.
- `src/cli/commands/proxy/__tests__/index.test.ts:1883` pins the report line.
- `tests/e2e/subscription-analytics/drive.mjs:261-264`: `consent revoke <folder>` → `consent_revoked` (drives a real CLI; not a unit test).

### Testing Framework and Patterns
- vitest `^4.1.5`, projects `unit` / `cli` / `agent` (`vitest.config.ts`); `CODEMIE_HOME` set to a temp dir per run (`:12-19`). Store tests write real files through `work-consent-seed.ts` and `writeAnswer`; collaborators mocked with `vi.mock` / `vi.hoisted`.

### Coverage Gaps
- No test where a folder ref is re-checked under a stored "yes" (any scope).
- No test of `scopeViolation` or `sendGuard` against the real consent store for a proxy-origin record with a folder ref (both mock `consentHolds`).
- No legacy-gate test with `analyticsProjectOrigin: 'proxy'` and a frozen folder ref.
- No test of an upgrade sequence (record frozen under the 0.17.5 rule, re-checked under main's).

---

## 5. Configuration and Environment

### Environment Variables
- `CODEMIE_HOME` — location of both consent files (`src/utils/paths.ts:388`).
- `OTLP_HELD_RETENTION_MINUTES` — held-data retention named in `docs/PROXY-AND-ANALYTICS.md:107`.

### Configuration Files
- `work-consent.json`, `project-consent.json` (both `version: 1`; unknown version = unreadable).

### Feature Flags and Deployment Concerns
- None found for the re-check. The CLI is released apart from the backend; nothing on the backend reads either file.

---

## 6. Risk Indicators

- `scopeMatches` serves both the freeze and the re-check (`consent-store.ts:148`, `:185`, `:189`); AC5 keeps the freeze rule. See *Existing Implementations*, Purpose A/B. Speculative: the two uses may need different matching.
- Existing tests pin today's verdicts the ticket reverses: `consent-store.test.ts:308`; texts `session-scope.test.ts:36`, `consent-store.test.ts:372`.
- The hook, replay and send-guard paths are tested only with `consentHolds` mocked.
- The yes-branch is not proxy-specific (`:184-186`): a folder ref of a cwd-origin session is revoked under a stored "yes" too.
- The three consumers pass `cwd` differently (live folder / start folder / none); AC1 depends on the folder, AC2 does not.
- Under 0.17.5 a proxy-project session could freeze a folder entry granted for another project (`v0.17.5:115-119`); AC4 covers that case.
- `consent-refusal.ts:22` and `analytics-consent-command.ts` state that a later yes never restarts a session; whether every open session gets a stop marker at a "no" was not traced here.
- The unreadable-store message invites deleting `work-consent.json` (`consent-store.ts:218`, `:233`); a deleted file leaves no folder entry to hold.
- The rule is restated in at least eleven code comments and doc lines (see *Consumers of Changed Contracts*); AC6's line is pinned by `index.test.ts:1883`.
- No `.ai-run` guide covers consent.

---

## 7. Summary for Complexity Assessment

The change sits in one decision function of the CLI's evidence core: `consentStatus` (and the private `scopeMatches` it shares with the freeze) in `src/agents/core/evidence/consent-store.ts`, 258 lines. Its verdict already flows unchanged to every place the ticket names — the Claude Code and Copilot CLI hooks and the owner-pending replay through `scopeViolation`, the daemon's `sendGuard`, and the legacy metrics gate — so those five call sites consume the function rather than hold consent logic of their own. One CLI report line (`analytics-project-report.ts:321`) and its pinned test carry AC6. The backend repository is not involved.

Nothing technically new is present: two user-local JSON files, a tri-state lookup that never throws or writes, refs as path-free hashes. The 0.17.5 rule is readable at tag `v0.17.5` for comparison. Stop permanence (AC7) and the new-session freeze (AC5) are existing mechanisms the ticket keeps.

The consent store has dense unit coverage on real files, but at least one assertion pins the behaviour the ticket reverses, no test re-checks a folder ref under a stored "yes", and the hook, replay and send-guard paths mock `consentHolds`. Main risk factors: the matching function shared between freeze and re-check, the three different ways callers pass the folder, the yes-branch applying to non-proxy sessions as well, and about eleven comments and doc lines that restate the current rule.

---

## 8. External References

- The description of this ticket — resolved, read whole (66 lines). Facts used: title, bug type, Major; preconditions (0.17.5, `proxy connect --claude-otlp --profile <p> --yes`, folder consent listed under "Consented folders" with project P, personal claude.ai subscription, plain `claude`); steps 1-8; actual result (`consent_revoked` about 2 s after `connect` records the "yes"; `doctor` shows `Not sent yet (consent_revoked)` beside `Consent for project P: yes`; a new session is sent normally); affected areas; the seven acceptance criteria quoted in Section 1.

## Facts Added by Review

Researched for the names the spec relies on, after the analysis above was written. Read like the facts layer; where a line here contradicts one above, this one was read later.

- `src/cli/commands/proxy/__tests__/analytics-project-report.test.ts` (302 lines, `@group unit`): unit test of `analyticsProjectFindings` / `analyticsProjectLines` (`src/cli/commands/proxy/analytics-project-report.ts:79`, `:211`), imported at `:57`. Every dependency of the report is mocked (`:10-55`).
- `src/cli/commands/proxy/__tests__/doctor-compose.test.ts` (790 lines, no group tag): unit test of `composeProxyDoctor` (`src/cli/commands/proxy/doctor/compose.ts:420`), loaded per call (`:183-186`). The real report module runs; its dependencies are mocked.
- `:230`, `:245`, `:716`, `:753` pin the hold text of `work_consent_required` (`HOLD_REASONS`, `src/cli/commands/proxy/doctor/delivery-sections.ts:46-52`), a different line.
- The report decides "folder consents present" by `listed.entries.length > 0` (`analytics-project-report.ts:318`); it does not compare an entry's project with the reported project. All three fixtures use entries of other projects.
- Convention: unit tests sit in `__tests__/` beside the code, dependencies replaced with `vi.mock` at module level (`.ai-run/guides/testing/strategy.md:9`, `testing-patterns.md:46`). 33 of the 38 test files in `src/cli/commands/proxy/__tests__/` carry `@group unit`; no config reads the tag.
- AC6 "the consent line says … no longer cover the project for new sessions" — today's line is `Consent for project <P>: not answered; folder consents no longer cover it, so its governed sessions wait for consent` (`analytics-project-report.ts:321`); no "new sessions" wording in the line, the doc comment (`:269-277`) or either test.
- `spec.md:82` "the prefix its tests pin stays" — the pinned substrings are `Consent for project P` (both files), `/wait for consent/` (`analytics-project-report.test.ts:156`), and `Consent for project P: not answered` + `folder consents no longer cover it` (`src/cli/commands/proxy/__tests__/index.test.ts:1883`). The string of `spec.md:82` contains each of them.
- `spec.md:97-98` cites `analytics-project-report.test.ts:151`, `doctor-compose.test.ts:318` — both lines are the tests described above.
- `analyticsProjectSections` (`:227`) → `compose.ts:461`, `:481` → `codemie doctor` (`src/cli/commands/doctor/checks/ProxyCheck.ts:20-25`, each section as a detail; `warn` shown as `info` when nothing is connected), `codemie proxy doctor` (`doctor/command.ts:74`), `codemie proxy status` (`src/cli/commands/proxy/index.ts:298`, `:307`, `:342`). Doctor group: `Analytics connectors` (`doctor/groups.ts:16`).
- `printAnalyticsProject` (`:216`) → `start.ts:85`, `:121`; `restart.ts:195`; `connect-orchestrator.ts:1433`.
- `destinationRows` (`analytics-status.ts:198`) → `codemie proxy analytics status` (`analytics-command.ts:288`).
