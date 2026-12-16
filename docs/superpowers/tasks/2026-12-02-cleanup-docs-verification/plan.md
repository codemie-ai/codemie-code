# Slice 3c — cleanup, review triage, docs, verification: implementation plan

**Goal:** close the branch before its pull request: no caller-less code, every one of the 113 advisory findings fixed or listed, docs matching the code, and a record of what real sessions showed.

**Spec:** `spec.md` (same directory). **Research:** `technical-analysis.md` ("analysis"; S1/S2/S3a/S3b = the four slices' `code-review-final.json`, paths in analysis §8). Read both before any task.

**Order:** tasks run 1 → 8; docs and verification describe the final code. Commit per task using the repository's existing convention. `follow-ups.md` and `verification-report.md` live in this directory and are tracked deliverables: commit them with the task that writes them.

## Global constraints (every task)

- No new feature, flag, prompt, store or notice; no released flag changes meaning; notices go to stderr.
- No record read of `proxy-connection.json` is removed; the hook cold start (`startTargetOf` → `afterState`) and the record's fields are untouched.
- The source of model-request attribution headers is untouched.
- No deprecated form is removed; `DEPRECATION_REMOVE_ON` stays `2026-12-31`.
- No edit under `openwiki/`; no repo-wide dead-code sweep; no push, no pull request.
- AC2 freeze: a home with a record and no stored destination keeps its project, login, unheld batches and origin `proxy`.

## Task 1: Remove caller-less code and open follow-ups.md

Test-first: no

Files and changes (analysis, Purpose A):
- Delete `src/cli/commands/proxy/consent-project.ts`, `proxy/__tests__/consent-project.test.ts`, and the mock at `proxy/__tests__/connect-orchestrator.test.ts:168`.
- `src/agents/core/event-fields/identity-fields.ts`: delete `resolveProfileAnalyticsProject` (:164) and the `profile` parameter of `analyticsProjectOr` (:171-196) and `proxyAnalyticsProject` (:204-209); the two remaining callers (:133, :160) already pass none, so outcomes do not change. Drop its tests at `__tests__/identity-fields.test.ts:218-231`.
- Delete `countPendingOwnerSessions` (`agents/core/evidence/owner-pending.ts:84`) and its mocks in `analytics-project-report.test.ts` and `doctor-compose.test.ts`; in the same two files rename the seeded `analytics-destination.json` to `background-destination.json`.
- Unused pass, limited to `git diff --name-only main...HEAD -- src`: remove exports, parameters and imports with no caller (compiler unused checks plus a per-symbol search). Anything that is a record read stays.
- Add one characterization test to `identity-fields.test.ts` and one to `src/cli/commands/shared/analytics-collection/__tests__/destination.test.ts` for the AC2 home (record, no stored destination): destination built from the recorded profile's project, environment and owner; origin `proxy`. Add a third to `src/agents/core/evidence/__tests__/stamp.test.ts`: the same home gets no hold. They pass before and after; later tasks must keep them green.
- Create `follow-ups.md` with the section "Carry into the pull request checklist": the Copilot own-login question (open, behaviour kept as today); the dropped folder-root refusal; the record reads by class with file:line exactly as spec §1 lists them (removable after the next release / re-check at removal / not fallbacks); the validator accepting the union of the two deprecation tables.

## Tasks 2-5: shared rule

Each task takes one slice's findings. For every candidate (spec §2 list): read the code at head, apply the spec's triage rule, then either fix it or list it with one of: moot, already fixed, not reproducible, needs a product decision, needs a new mechanism. A fix starts with a failing test named `<slice> CR-0NN: <outcome the user gets>` in the changed module's `__tests__` file (created beside the module when it has none), and changes only what the finding describes. If the named first finding of a task fails the triage rule it is listed, and the first test is that of the first candidate that passes. Question findings are listed "keep released behaviour"; style, test-only, performance and hypothetical ones are listed unfixed. Each task appends its slice's section to `follow-ups.md`, one line per finding (`slice | id | disposition | reason`), and the section's line count must equal the slice total.

## Task 2: Triage and fix S1 findings (launch, spool, sweep) — 25 lines

Test-first: yes — first test `S1 CR-047: destination record survives an interrupted write` in a new `src/providers/plugins/sso/proxy/plugins/otlp-spool/__tests__/session-destination.test.ts` (the module has no test file), fixed with the existing atomic-write helper; one such test per further fix.

Candidates: CR-030, 032, 036, 038, 039, 041, 042, 046-049, 051, 053. Decided: CR-049 listed (needs a new mechanism); CR-046 checked for mootness first.

## Task 3: Triage and fix S2 findings (consent, connect, destination) — 33 lines

Test-first: yes — first test `S2 CR-047: stored destination with an empty project is rejected` in `src/cli/commands/shared/analytics-collection/__tests__/stored-destination.test.ts`; one such test per further fix.

Candidates: CR-019, 021, 022, 024, 027-031, 034, 036, 037, 040, 041, 043, 046-049. Decided: CR-049 listed (needs a new mechanism); CR-030 checked for mootness first; CR-023 is "fixed in Task 1". A fix of CR-021 (`stamp.ts` `holdBinding`) or CR-046 (`destination.ts` `backgroundDestination`) must leave Task 1's characterization tests green; if CR-046 is fixed by a read on the hook path, rerun slice 2's hook p95 measurement and put the number in the follow-ups line.

## Task 4: Triage and fix S3a findings (local-mode coexistence) — 16 lines

Test-first: yes — first test `S3a CR-028: --yes line is printed after the replacement, not before` in `src/cli/commands/shared/analytics-collection/__tests__/local.test.ts`; one such test per further fix.

Candidates: CR-020, 021, 023, 025, 027, 028, 030, 031, 033, 034. Decided: CR-033 listed (needs a new mechanism); CR-020 gets no launcher change — trace which launcher starts the proxy on a local machine from `bin/codemie-copilot.js` (the finding's line anchor is stale), record the trace in its line as "fixed in docs, Task 6", and hand the true sentence to Task 6.

## Task 5: Triage and fix S3b findings (status, resend, disconnect, doctor) — 39 lines

Test-first: yes — first test `S3b CR-028: a session held in two places is counted once` in `src/cli/commands/proxy/__tests__/analytics-resend-command.test.ts`; one such test per further fix.

Candidates: CR-023, 028-030, 032, 034, 037, 038, 040, 041, 045, 047, 049, 051, 053, 055-057, 059. Decided: CR-041 listed (needs a product decision: a question on released paths); CR-023 is "fixed in Task 7"; CR-025 is "fixed in Task 1". The doctor local-mode row text changes only if a finding passing the rule requires it (two tests assert it).

After this task `follow-ups.md` holds 113 finding lines, each id once.

## Task 6: Bring the docs to the code

Test-first: no

Rewrite each stale sentence at the lines of analysis §3 (README, `docs/ANALYTICS-SYNC.md`, `docs/PROXY-AND-ANALYTICS.md`, `docs/AUTHENTICATION.md`, `docs/CONFIGURATION.md`, `AGENTS.md` OTel section, `docs/ARCHITECTURE-OTLP-PLUGIN.md:66,189`), and check the places the analysis did not open: `docs/COMMANDS.md:119,123,303,2047`, `docs/ANALYTICS-REPORT.md`, `docs/HOOKS.md:585`, `.ai-run/guides/` (fix only a wrong sentence). Describe each topic once, in its owner; every other file gets one sentence and a link:

| Topic | Owning file |
|---|---|
| Session proxy per SSO launch | `docs/ARCHITECTURE-PROXY.md` |
| Background destination stored at connect | `docs/PROXY-AND-ANALYTICS.md` |
| Per-project consent | `docs/PROXY-AND-ANALYTICS.md` |
| Access check at connect | `docs/PROXY-AND-ANALYTICS.md` |
| Local-folder coexistence | `docs/ANALYTICS-SYNC.md` |
| Per-session status lines | `docs/COMMANDS.md` |

Both architecture docs name `background-destination.json` as the analytics attribution source. The doctor local-mode row in the docs is copied from the string the code prints. The S3a CR-020 sentence uses Task 4's trace. Describe behaviour changed by fixes in Tasks 2-5. Old command forms appear only inside marked deprecation tables (`scanDocs`, `scanRetiredFlags`).

## Task 7: CHANGELOG entries and deprecation tables

Test-first: yes — the existing deprecation-table test in `src/utils/__tests__/tips-validator.test.ts:199-205`: remove the four rows (`CHANGELOG.md:155-157,159`) from the `[0.17.0]` table first and run it; it fails because the docs table has none of the four. It passes once the rows exist in the new places.

- `CHANGELOG.md` `[Unreleased]`: add entries for slice 3a (launchers and setup on a local machine, `sync install` following a live connection, connect asking before replacing the folder) and 3b (session lines, access check, resend and disconnect questions), plus any behaviour fixed in Tasks 2-5. Keep the CRITICAL call-out (:18) with no sign-off claim.
- Add `### Deprecated` under `[Unreleased]` with a marked table (`<!-- deprecation-table:start/end -->`) holding the four forms; add the same four rows to the table at `docs/PROXY-AND-ANALYTICS.md:122-141`. First cells are copied from the registry strings at `connect-destination.ts:51`, `analytics-resend-command.ts:31`, `disconnect-orchestrator.ts:69`, `connect-orchestrator.ts:214`; date 2026-12-31.
- S3b CR-023: no row recommends a routing another row deprecates (also `PROXY-AND-ANALYTICS.md:132`).
- Read both tables and confirm each holds the four forms (the validator accepts the union). Check `tests/integration/hook-stdout.test.ts:510-557` (uses a CHANGELOG copy) and `src/utils/whatsnew.ts` against the new heading.

## Task 8: Real-session verification and verification-report.md

Test-first: no

Build the CLI from the final code and write `verification-report.md`, organised by proposal case (1 CodeMie inference, 2 no CodeMie inference, 3 local folder, rules for 1 and 2); each scenario is "shown" (command, observed output) or "not verified" (reason, exact commands to run later).

1. The report opens with the isolated-home setup and the fake-`launchctl` wrapper verbatim (the `env -i` form of slice 3a's `ac13-gaps.local.md`; `HOME`, `CODEMIE_HOME`, `CLAUDE_CONFIG_DIR` all isolated). Every command runs through the wrapper. Copy no credentials.
2. Record the user's proxy-daemon pids and ports before the first leg and after the last.
3. Precondition, before any leg: inside the wrapper, show that no login is found for the profile's address (`proxy analytics resend` refusing with "Sign in to CodeMie first", or a keychain probe for service `codemie-code`) and paste the output. If a login is found, stop: every leg on that address is "not verified"; no workaround.
4. A leg that starts a launcher or daemon on an SSO profile uses a closed loopback port as the address; otherwise it is "not verified" with its commands. Every daemon start passes a free non-default port and ends with `proxy stop` under the isolated home, never a kill by process name.
5. Run: the analysis Purpose E "needs nothing" scenarios (S3a AC3 through the 15-minute sweep, F5, F3 and F4 texts), the signed-out legs of each proposal case, and AC9 (the four deprecated forms still run and print their notice on stderr; v0.17.5 flags parse).
6. List as not verified, with the commands from the gaps files verbatim: S3a Q1-Q4 and "other launchers", S3b G1-G4, S2 gaps 1, 2 and 4, S1 AC2, AC3 and AC7.

## Negative-constraint pass

- No record read removed, cold start and record fields untouched — Task 1 (explicit keep), Tasks 2-5 (characterization tests).
- No new store, flag, prompt or lock mechanism; cross-process races listed, not "fixed" — Tasks 2-5 decided lines.
- No fix for style, test-only, performance or hypothetical findings — shared rule.
- No launcher change for S3a CR-020; no question added for S3b CR-041 — Tasks 4, 5.
- No deprecated form removed; rows moved, not dropped — Task 7.
- No `openwiki/` edit — Task 6 file list.
- No copied credentials, no real analytics, no real `~/.claude`, `~/.codemie`, daemons or `launchctl`, no global install — Task 8 steps 1-4.
- No push, no pull request — header.
