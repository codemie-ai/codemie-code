# Spec — slice 3c: cleanup, review triage, docs, verification

Source of truth: `requirements.local.md` (with its Clarifications). Research: `technical-analysis.md` ("analysis" below; S1/S2/S3a/S3b = the four slices' `code-review-final.json`). Size L.

## Intent

Close the branch before its pull request: no code without a product caller, no known user-facing defect left unfixed or unlisted, docs that describe the code as it is, and an honest record of what was and was not shown on real sessions. No new behaviour.

## Approach

Four independent work streams, in this order, so docs and verification describe the final code: (1) removal, (2) triage and fixes, (3) docs and CHANGELOG, (4) verification. Rejected: fixing all 61 candidate findings unverified (gold-plating, and the analysis did not check them at head); removing every connection-record profile read (breaks homes upgraded from v0.17.5 that have not reconnected).

## 1. Removal

- Delete `src/cli/commands/proxy/consent-project.ts`, its test and its mock in `connect-orchestrator.test.ts`; delete `resolveProfileAnalyticsProject` and the `profile` parameter it alone fed in `analyticsProjectOr` / `proxyAnalyticsProject` (analysis, Purpose A).
- Delete `countPendingOwnerSessions` and its test mocks (S3b CR-025); correct the test seeds that name `analytics-destination.json` (S2 CR-023).
- Connection record (`proxy-connection.json`): no record read is removed in this slice, because released homes must keep working. Three homes keep today's outcome, except where a finding fixed under section 2 says otherwise, and no fix changes which project or login an upgraded home's sessions get: a home with a stored destination; a home upgraded from v0.17.5 with a record and no stored destination; a home in local-mode state beside a leftover record or stored destination (as today unless S2 CR-021 or CR-046 is fixed).
  - Serve only the upgraded home, removable after the next release: `destination.ts:88-89`, `stamp.ts:149`, `hook-credentials.ts:113-121` (the `recordedProfile` option and its two callers), `analytics-project-report.ts:167`.
  - Also serve a home that never stores a destination, re-checked at that removal and not removed with the rest: `identity-fields.ts:208`, `daemon-analytics.ts:51`.
  - Not fallbacks, stay: the hook cold start (`startTargetOf` → `afterState`), the port / clientType / telemetryMode readers, `analytics-project-report.ts:82`, `connect-destination.ts:219`, `restart.ts:40`, `launch-daemon.ts:42`, `local-switch.ts:93`.
- Other caller-less exports, parameters and imports: only in files the four slices changed against `main`.

## 2. Triage rule

Candidates are the 61 findings the analysis groups as user-facing: S1 CR-030, 032, 036, 038, 039, 041, 042, 046-049, 051, 053; S2 CR-019, 021, 022, 024, 027-031, 034, 036, 037, 040, 041, 043, 046-049; S3a CR-020, 021, 023, 025, 027, 028, 030, 031, 033, 034; S3b CR-023, 028-030, 032, 034, 037, 038, 040, 041, 045, 047, 049, 051, 053, 055-057, 059.

A candidate is fixed only when all hold: it reproduces from the code at head; it is one of the requirements' defect classes; the correct outcome is stated by a slice spec, the proposal or released behaviour; the fix stays inside the existing mechanism (existing lock and atomic-write helpers, no new store, flag or prompt) and changes no released flag's meaning. For a race, the fix names both parties and uses a lock both take; a race between two processes that no existing cross-process lock covers is listed as "needs a new mechanism". A fix in `stamp.ts` `holdBinding` or `destination.ts` `backgroundDestination` leaves the outcomes of section 1's first two homes unchanged. Otherwise it is listed with its reason: moot, already fixed, not reproducible, needs a product decision, or needs a new mechanism.

Fixed in advance of that check: S3a CR-020 is fixed in the docs sentence, not the launchers; S3b CR-023 by the table wording; S3b CR-041 is listed (it adds a question to released paths); S1 CR-049, S2 CR-049 and S3a CR-033 are listed (two processes, no shared lock); S2 CR-030 and S1 CR-046 are checked for mootness first. If S2 CR-046 is fixed by a read on the hook path, slice 2's hook p95 measurement is rerun. The 11 question findings are answered "keep released behaviour" and listed; the 41 style, test-only or hypothetical ones are listed unfixed, except the two moved to section 1.

Output: `follow-ups.md` in the task directory. Its first section, "Carry into the pull request checklist", holds the items that are not findings: the Copilot own-login question (open, behaviour kept as today), the dropped folder-root refusal, the record reads of section 1 with their classes, and that the validator accepts the union of the two deprecation tables. Then one line per finding (slice, id, disposition, reason), all 113 accounted for.

## 3. Docs and CHANGELOG

- Make consistent with the code: `README.md`, `docs/COMMANDS.md`, `docs/ANALYTICS-SYNC.md`, `docs/ANALYTICS-REPORT.md`, `docs/PROXY-AND-ANALYTICS.md`, `docs/AUTHENTICATION.md`, `docs/CONFIGURATION.md`, `docs/ARCHITECTURE-OTLP-PLUGIN.md`, `docs/ARCHITECTURE-PROXY.md`, the OTel section of `AGENTS.md`, and `.ai-run/guides/` where a sentence is wrong. Stale sentences are located in the analysis, Section 3: local machine "refuses", a profile decides the mode, the `codemie doctor` local-mode row.
- The target state is described once per topic, in its owning file; every other file gets one sentence and a link. Owners: session proxy per SSO launch — `docs/ARCHITECTURE-PROXY.md`; background destination stored at connect, per-project consent, access check at connect — `docs/PROXY-AND-ANALYTICS.md`; local-folder coexistence — `docs/ANALYTICS-SYNC.md`; per-session status lines — `docs/COMMANDS.md`.
- `CHANGELOG.md` `[Unreleased]`: entries for slices 3a and 3b are added beside those for 1 and 2; the CRITICAL call-out stays and claims no security sign-off.
- The four deprecated forms move into a marked table under `[Unreleased]` → `### Deprecated` in `CHANGELOG.md`; the `[0.17.0]` table returns to what 0.17.0 released; `docs/PROXY-AND-ANALYTICS.md` keeps the one complete table. First cells equal the registry strings; the date is 2026-12-31.

## 4. Verification

Isolated `HOME`, `CODEMIE_HOME` and `CLAUDE_CONFIG_DIR`, a fake `launchctl` first on `PATH`, no stored login copied, no real analytics sent. Run every scenario the analysis (Purpose E) marks "needs nothing", plus the signed-out legs of each proposal case. Output: `verification-report.md` in the task directory, by proposal case (1 CodeMie inference, 2 no CodeMie inference, 3 local folder, rules for 1 and 2): shown, with command and observed output; not verified, with the reason and the exact commands to run later.

- Precondition: before the first leg, show inside the isolated environment that no login is found for the profile's address (the `proxy analytics resend` refusal "Sign in to CodeMie first", or a keychain probe for service `codemie-code`) and record the output in the report. The credential store reads the OS keychain before any file under `CODEMIE_HOME` (`src/utils/security.ts:528-553`). If a login is found, stop: every leg on that address is "not verified"; no workaround.
- A signed-out leg that starts a launcher or a daemon on an SSO profile uses an address that is not a real CodeMie environment (a closed loopback port), because such a start opens a browser sign-in (`src/bin/daemon-components.ts:111-120`); otherwise it is listed as not verified with its commands.
- Each daemon-starting scenario passes a free port, not the default; each started daemon is stopped with `proxy stop` under the isolated home, never by process name. The report lists the user's proxy-daemon pids before and after.
- The report carries the isolated-home setup and the `launchctl` wrapper verbatim; every command runs through the wrapper.

## Acceptance criteria

- AC1: No file under `src/` imports or mocks `consent-project`; `resolveProfileAnalyticsProject` and `countPendingOwnerSessions` do not exist.
- AC2: A home with a connection record and no stored destination still cold-starts the daemon from a hook; its background destination is built from the recorded profile's project, environment and owner, the batch is not held, and the resolved project has origin `proxy` — except where a finding fixed under section 2 says otherwise; no fix changes which project or login that home's sessions get.
- AC3: `follow-ups.md` accounts for each of the 113 findings exactly once, with a disposition and a reason, and its first section lists the Copilot own-login question, the dropped folder-root refusal and the record reads of section 1.
- AC4: Every finding marked fixed changes behaviour only as its finding describes; every finding in the fixed set met the conditions of the triage rule.
- AC5: No doc sentence outside a marked deprecation table says `proxy connect` is refused on a local machine or that a CLI profile decides the analytics mode; the doctor local-mode row in the docs matches the text the code prints.
- AC6: `[Unreleased]` has at least one entry per slice (1, 2, 3a, 3b) and the CRITICAL call-out without a sign-off claim.
- AC7: The four forms are under `[Unreleased]` in `CHANGELOG.md` and in the table of `docs/PROXY-AND-ANALYTICS.md`, shown by reading both tables; the tips-validator checks pass.
- AC8: `verification-report.md` covers every proposal case and every known open scenario named in requirements item 4, each as shown or not verified with commands, and holds the output of the signed-out precondition.
- AC9: Every flag and command of v0.17.5 still parses and runs; the four deprecated forms still work and print their notice on stderr.
- AC10: Lint, typecheck, build and the unit suite pass; no file under `openwiki/` changes.
- AC11: Each of the six topics of section 3 is described in its owning file named there, and `docs/ARCHITECTURE-OTLP-PLUGIN.md` and `docs/ARCHITECTURE-PROXY.md` name the stored destination (`background-destination.json`) as the analytics attribution source.

## Decisions

All decided in the user's absence, under the standing best-guess instruction.

- Keep the record-profile reads that serve a home upgraded from v0.17.5 over removing all analytics fallbacks to the recorded profile — which record reads go.
- Remove the folder-root refusal together with `consent-project.ts` over re-homing it at a live call site — it has no caller today, so behaviour is unchanged; listed in follow-ups.
- Limit the unused-symbol pass to files the four slices changed over a repo-wide sweep — how far "anything else" reaches.
- Fix a finding only when its correct outcome is already stated somewhere over choosing an outcome here — what "real defect" means when the right behaviour is unclear.
- Fix S3a CR-020 in the docs over rerouting the other launchers — those launchers cannot be run here.
- List S3b CR-041 over adding the question to the other removal paths — it would change released paths.
- Move the four new deprecation rows under `[Unreleased]` over leaving them in the `[0.17.0]` section — which release announces them; the validator reads every marked block as one set — answers AR-5.
- Record the Copilot own-login question in `follow-ups.md` as open, behaviour kept as today, over a sentence in user docs — where an open design question is recorded.
- Change a doctor row's text in code only if it fails the triage rule over rewording it for style — how the local-mode row is made consistent.
- Run no signed-in scenario over reusing the stored login — per the requirements' Clarifications.
- Defer the Clarification's removal of the recorded-profile fallbacks to after the next release over removing them now — at head every such read serves an upgraded home or a home that never stores a destination — answers AR-4.
- Keep the six fallback readers and carry a classified list over giving the rule one owner in `backgroundDestination()` — the second edits hook-path code AC2 freezes — answers AR-4.
- Count a race as fixed only with a lock both parties take over the single-process session lock the reviews recommend — when a race is "fixed" — answers AR-3.
- List S2 CR-049 over fixing it as a narrowing re-read under the lock — a narrowed race is not a closed one.
- Prove the isolated home is signed out before the first leg over relying on "nothing was copied" — the keychain is read before the home — answers AR-1.

## Non-goals

- No new feature, flag, prompt, store or notice; no migration of upgraded homes.
- No change to the hook cold start or to the connection record's fields.
- No change to the source of model-request attribution headers.
- No removal of a deprecated form before the release gate removes it.
- No fix for style-only, test-only, performance or hypothetical findings.
- No hand-edit of `openwiki/`; no repo-wide dead-code sweep.
- No copied credentials, no real analytics from the user's account, no touch of the real `~/.claude`, `~/.codemie`, daemons or `launchctl`, no global install.
- No push and no pull request.
