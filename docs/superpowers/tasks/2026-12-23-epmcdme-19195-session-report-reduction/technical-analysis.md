# Technical Research

**Task**: analytics prompt-reduction session-report redaction
**Generated**: 2026-12-23
**Research path**: filesystem

---

## 1. Original Context

"""
[CLI Analytics][prompt reduction] The per-session report file written when an agent session ends holds the raw first prompt, the full project path and the raw branch, although reduction is on

Precondition: codemie-code main afbc075f (CLI 0.17.9, includes PR #898 and later fixes), built from source; Node 24; isolated HOME and CODEMIE_HOME. Prompt reduction on, either way: `analytics.promptReduction: true` in the global config, or `.codemie/codemie-cli.config.json` with the same key in the project. Both give the same result. Found while testing EPMCDME-17748 (AC10, AC11).

Description: When a managed agent session ends (`codemie-claude`, `-codex`, `-opencode`, `-pi`, `-copilot`), CodeMie writes `<CODEMIE_HOME or ~/.codemie>/analytics/codemie-analytics-[email-]<session_id>.json` automatically (docs/ANALYTICS-REPORT.md, "Automatic Per-Session Report on Exit"). With reduction on, this file is not reduced: `title` is the raw first prompt, `project` is the full absolute path and `branch` is the raw branch. `codemie analytics --session <id> --export json` for the same session is reduced.

Steps to reproduce
1. Turn reduction on (global setting, or the project file in the project folder).
2. Run a managed session in a project folder `acme-bank-payroll`, on branch `feature/EPMCDME-1234-acme`, first prompt `/commit EPMCDME-1234 push the Acme Bank payroll export`. End the session.
3. Open `~/.codemie/analytics/codemie-analytics-<email>-<session_id>.json`.
4. Run `codemie analytics --session <session_id> --export json --output out.json` and compare `sessions[0]`.

Actual result
Exit file: "title": "/commit EPMCDME-1234 push the Acme Bank payroll export"; "project": "C:\...\acme-bank-payroll" (full absolute path, includes the OS user name); "branch": "feature/EPMCDME-1234-acme"
Export of the same session: "title": "/commit EPMCDME-1234 · Let commit run the show"; "project": "acme-bank-payroll"; "branch": "EPMCDME-1234"
With reduction off both files are raw (baseline, by design). The same result with the global flag and with the project-file flag.

Expected result
AC11: "Local 'codemie analytics' report is reduced by default, on screen and in --output files." and AC10 "sends or stores". The exit file is a local analytics report stored automatically, with the same schema as `--export json` (docs/ANALYTICS-REPORT.md says so). The same doc, "Prompt reduction": the report "reduces that session by default, in the terminal and in every export". The only documented way to get full local data is `--unreduced`. The exit file has no such opt-in and no documented exception.

Cause: `generateSessionReport` (src/cli/commands/analytics/report/session-report.ts) calls `buildPayload` and writes it. It never calls `redactPayloadPerSession` (src/cli/commands/analytics/report/redact.ts:79), which analytics/index.ts calls before writing an --export file. `maybeWriteSessionReport` (src/agents/core/BaseAgentAdapter.ts:124) does not reduce either. PR #898 did not touch session-report.ts. BaseAgentAdapter-session-report.test.ts mocks generateSessionReport and asserts nothing about content.

Impact: The file is written for every managed session with no user action and carries the fields reduction exists to hide (first prompt, OS user name in the path, branch). It stays on the machine, but it is the same-schema file users share for analysis, and `codemie analytics` shows reduced values for the same session, so the developer believes the data is reduced.

Suggested fix: Apply `redactPayloadPerSession(payload, {})` in `generateSessionReport` before writing; add a test that seeds a reduced session and asserts the exit file content (global and project flag); state in the docs if an exception is intended.
"""

---

## 2. Codebase Findings

All paths below are under `src/` unless stated.

### Existing Implementations

**Purpose A: a developer with reduction on wants analytics files and screens not to carry prompt, path or branch text.**

- `redactPayloadPerSession(payload, {redact?, unreduced?})`, `cli/commands/analytics/report/redact.ts:79`. Async, pure (returns a new payload). Decides per session from `session.project` (global flag is the floor; project config can turn it on). No project: global or any opted-in project. Consumers:
  - `cli/commands/analytics/index.ts:415` (`--export`/`-o`, HTML and JSON)
  - `cli/commands/analytics/sync/report-builder.ts:85` (passes `{}`, no unreduced override)
  - `cli/commands/analytics/view/view-command.ts:136` (`view --input`)
- `reduceSession`, `redact.ts:60`: basenames `project`, drops `agentSessionFile`, `reducePrompt(title, {sessionId})`, `reduceBranch(branch)`, and passes other fields through `REPORT_SESSION_KEEP_LIST` (`redact.ts:30`); unlisted strings become `REDACTED:<FIELD>`, numbers and booleans pass. `meta.userEmail` is kept; `projectFilter` other than `all` becomes `<redacted>`.
- `isReportReductionOn` (`redact.ts:141`) -> `isReductionOnForDirectory` (`agents/core/reduction-decision.ts:17`): global or any `.codemie` config from the directory to the repo root; a missing directory is reduced when global is on or any project opted in. Unreadable settings count as on (`utils/analytics-reduction-setting.ts`, `isReductionOn`).
- `resolveReportPrivacyMode`, `redact.ts:113`: console summary only (`index.ts:364`); broader rule (cwd, any opted-in project, any shown project).

**Purpose B: an automatic record of each managed session on disk.**

- `generateSessionReport`, `cli/commands/analytics/report/session-report.ts:32`: `SessionsSource.load({sessionId})` -> `enrichCosts` -> `AnalyticsAggregator.aggregate` -> `buildPayload` (:57) -> `writeReportWithFallback(generateReportJson, path, false)` (:72). No privacy step between build and write. Sole production caller below.
- `maybeWriteSessionReport`, `agents/core/BaseAgentAdapter.ts:125`, called at `:1169` after session-end hooks and `afterRun`. Gated by `metadata.sessionAnalyticsReport` and `CODEMIE_SESSION_ANALYTICS_REPORT !== '0'` (set by `--no-analytics-report`, `agents/core/AgentCLI.ts:120,513`). Failures are logged and swallowed.
- Opted in: claude (`claude.plugin.ts:242`), codex (`:127`), copilot-cli (`:302`), opencode (`:180`), pi (`:185`). The ACP variants of claude, codex and opencode spread the base metadata, so they inherit the flag (their exit path was not traced).

**Source of the raw fields:** `buildPayload` (`report/payload-builder.ts:71`) sets `project` = aggregator `projectPath` (raw `workingDirectory`, or `'Unknown'`, `aggregator.ts:80`), `title` = `s.title`, `branch` = `s.primaryBranch ?? branchName`, plus `agentSessionFile` (absolute native log path, which the ticket does not list).

### Decisions Already in the Code

- Convention: build with `buildPayload`, then call `redactPayloadPerSession` before the payload leaves the process (`index.ts:415`, `report-builder.ts:85`, `view-command.ts:136`). Reduction is not inside `buildPayload` (documented as pure) or `generateReportJson` (`report-generator.ts:59`).
- Decision is per session from the session's own project, not the cwd (`redact.ts:75-77` comment).
- `--unreduced` applies to the local report only; `sync` is always reduced (`docs/ANALYTICS-REPORT.md` "Prompt reduction"). The exit report has no flag input; its only per-run control is `--no-analytics-report`.
- The Orca IPC path keeps exact paths and transcript identity on a private parent channel, built from the unreduced payload (`index.ts:417-425`). It is in the `analytics` command only, not the exit report.
- Fail closed: unreadable settings count as on; `reduceRecord`, `reducePrompt`, `reduceBranch` never throw (`agents/core/analytics-reduction.ts`).
- Data already stored is not rewritten when reduction is turned on (`docs/PROXY-AND-ANALYTICS.md` "Things to know").
- The report is written under CodeMie home, never into the repository (#883, `session-report.ts:67-69`).

### Task Statements Checked Against the Code

- Exit file written for claude, codex, opencode, pi, copilot: holds (flags above; `docs/ANALYTICS-REPORT.md:308`).
- `generateSessionReport` never calls `redactPayloadPerSession`; `maybeWriteSessionReport` does not reduce: holds.
- `analytics/index.ts` calls it before writing an export: holds (`index.ts:415`).
- PR #898 did not touch `session-report.ts`: holds (the file's last commit is #883; #898 is commit `17f77413`).
- Same schema as `--export json`: holds (`docs/ANALYTICS-REPORT.md:272`; the "Automatic Per-Session Report" section itself does not say it).
- Docs say the report reduces "by default, in the terminal and in every export", with no exception for the exit file: holds (`ANALYTICS-REPORT.md` "Prompt reduction").
- AC10/AC11 wording: holds (`docs/superpowers/tasks/2026-11-24-epmcdme-17748-prompt-reduction/story.md:52-53`).
- `BaseAgentAdapter-session-report.test.ts` mocks `generateSessionReport` and asserts no content: holds.
- Suggested fix `redactPayloadPerSession(payload, {})`: the function exists with that signature and is what `sync` passes.
- Observed values in the reproduction (built binary, Windows): unverified here, not re-run; they match the code path. The task's commit `afbc075f` is an ancestor of HEAD, and `session-report.ts` is unchanged since.

### Consumers of Changed Contracts

The shared thing is the content of the exit file, and `generateSessionReport`.

- `generateSessionReport`: only `BaseAgentAdapter.ts:154`; it reads `result.written` (and logs). `SessionReportResult.sessions` comes from `payload.meta.totals.sessions`.
- Exit file readers: no code in `src/`, `tests/`, `orca-plugin/` or `scripts/` found that reads `codemie-analytics-[email-]<sessionId>.json` from `<home>/analytics/` (searched the filename prefix, `analytics` path joins, "session report"). Other users of that directory use subfolders (`state/`, `excluded/`, `sessions/`).
- `analytics view --input <file>` accepts export-schema files, so a user can pass an exit file; it re-applies `redactPayloadPerSession` on read. On an already reduced record `project` is a folder name, so the decision there falls to global or opted-in projects (`reduction-decision.ts:18-22`); `--unreduced` cannot restore removed text.
- External consumers of the file (team BI or collector scripts): outside this repository, unverified.
- `redactPayloadPerSession` itself: three callers listed under Purpose A.

### Architecture and Layers Affected

CLI analytics report layer (`cli/commands/analytics/report/`); agent core only as the caller (`BaseAgentAdapter`); config utilities read-only.

### Integration Points

- `agents/core/BaseAgentAdapter.ts` dynamically imports `cli/commands/analytics/report/session-report.js`.
- `redact.ts` -> `agents/core/analytics-reduction.js`, `agents/core/reduction-decision.js`, `utils/analytics-reduction-setting.js` (the last lazily reaches `event-fields/identity-fields.js`, which pulls in ConfigLoader).
- No external services.

### Patterns and Conventions

ES modules with `.js` extensions, `@/` alias (used in `redact.ts`), `logger.debug`/`warn`, `getCodemiePath()`.

---

## 3. Documentation Findings

### Guides and Architecture Docs

`.ai-run/guides/` exists; `AGENTS.md` maps `session`/`analytics` to the architecture and external-integrations guides (not opened: they own layering, not this behavior). Relevant docs: `docs/ANALYTICS-REPORT.md` (lines 272, 306-312, "Prompt reduction" about 404-408), `docs/PROXY-AND-ANALYTICS.md:156-200` (route list includes "the local report"), `docs/ARCHITECTURE-OTLP-PLUGIN.md` section 10 (keep-list table).

### Architectural Decisions

See Section 2. Story and spec of EPMCDME-17748 are under `docs/superpowers/tasks/2026-11-24-epmcdme-17748-prompt-reduction/`; no recorded exception for the exit report was found in them.

### Derived Conventions

`CHANGELOG.md` records user-visible analytics changes. `AGENTS.md`: tests only on explicit request; the ticket's suggested fix asks for one, whether that counts is the caller's call.

---

## 4. Testing Landscape

### Existing Coverage

- `cli/commands/analytics/report/__tests__/session-report.test.ts`: mocks `SessionsSource`, `enrichCosts`, aggregator, `buildPayload`, `report-generator`; covers path, email slug, period, empty session. Does not mock `redact.js`; its payload stubs have sessions with no `project` and minimal `meta`. No content assertion.
- `report/__tests__/redact.test.ts`: `reduceSession`, per-session decision with temp `CODEMIE_HOME` and temp project dirs, global/opted-in cases.
- `agents/core/__tests__/BaseAgentAdapter-session-report.test.ts`: gating and `userEmail`, with `generateSessionReport` mocked.
- `agents/core/__tests__/reduction-decision.test.ts`, `utils/__tests__/analytics-reduction-setting.test.ts`.

### Testing Framework and Patterns

Vitest; `vi.mock` plus dynamic `import()` after mocks; temp dirs with `CODEMIE_HOME` saved and restored; `vitest.config.ts` sets a test `CODEMIE_HOME` and `tests/setup/clean-env.ts`.

### Coverage Gaps

No test asserts exit-file content with reduction on or off, for either the global or the project flag.

---

## 5. Configuration and Environment

### Environment Variables

`CODEMIE_HOME` (report and settings location), `CODEMIE_SESSION_ID`, `CODEMIE_SESSION_ANALYTICS_REPORT` (`'0'` disables), `CODEMIE_PROFILE_CONFIG` (userEmail).

### Configuration Files

`analytics.promptReduction` in `<CODEMIE_HOME>/codemie-cli.config.json` or `<project>/.codemie/codemie-cli.config.json`; `<CODEMIE_HOME>/analytics-reduction-projects.json` (opted-in list).

### Feature Flags and Deployment Concerns

Only the settings above. No deployment or secrets concerns.

---

## 6. Risk Indicators

- Exit file also carries the absolute `agentSessionFile` (includes the OS user name); `reduceSession` drops it (`redact.ts:61`).
- Exit files already on disk were written unreduced; the documented rule is that stored data is not rewritten.
- A second run for the same session id writes the same filename.
- Speculative: the decision reads `session.project` as a directory; `'Unknown'` (no start event) is treated as a missing directory, reduced only if global is on or a project is on the opted-in list.
- Speculative: the existing `session-report.test.ts` stubs lack `project`, so an unmocked privacy step would read settings from the test `CODEMIE_HOME`.
- Speculative: a throw from a privacy step inside `generateSessionReport` would be caught at `BaseAgentAdapter.ts:160` and leave no file.
- `reducePrompt` in the local report has no known-command signal, so a title starting with a path such as `/tmp` can read as a command (documented limit).

---

## 7. Summary for Complexity Assessment

The defect sits in one place: `generateSessionReport` (`cli/commands/analytics/report/session-report.ts`) writes the `buildPayload` result with no privacy step, while the three other routes that emit this payload call the existing `redactPayloadPerSession`. The layer involved is the CLI analytics report layer; `BaseAgentAdapter` is its only caller and uses only `written`. The file surface around it is small: that source file, its test file, and optionally `docs/ANALYTICS-REPORT.md` and `CHANGELOG.md`.

There is no technical novelty: the reduction logic, per-session decision, keep-list and fail-closed behavior already exist and are tested in `redact.test.ts`. No new dependency, config key, schema or external integration is involved in what exists.

Existing tests cover path and gating with mocks but never exit-file content. Main points of care: the decision must work for both the global and project flags (the existing function reads both from `session.project`), and the current session-report test stubs are minimal. No in-repo reader of the exit file was found.

---

## 8. External References

None named by the task. (PR #898, EPMCDME-17748 and the cited docs are in-repository and covered above.)
