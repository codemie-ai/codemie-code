# Technical Research

**Task**: analytics otlp-spool prompt-reduction local-analytics
**Generated**: 2026-12-15
**Research path**: filesystem

---

## 1. Original Context

Jira EPMCDME-19108 (Bug, Critical): [CLI Analytics][prompt reduction] With the local folder as destination, native Claude Code telemetry of a reduced session is delivered raw

Precondition
* codemie-code main cabe67b2 (reports 0.17.8, includes PR #898), installed from a local npm pack; macOS, Node 24.1.0. Also reproduced on 17f77413.
* Isolated HOME, no CodeMie profile; a local bare git repo as the sync target; real Claude Code 2.1.345 against a stub model.
* Found while testing EPMCDME-17748 (case C-16, AC10).

Description
When analytics goes to the local folder (no backend), prompt reduction works for hook events but not for Claude Code's native telemetry. `codemie analytics sync run` delivers the full Bash command and its description to the team's target, although reduction is on for the project.

Steps to reproduce
1. Run `codemie analytics sync install --git-repo <repo> --include-external always` on a machine without a CodeMie profile.
2. Turn reduction on for a project: `codemie setup`, step "Analytics privacy", "On for this project only".
3. In that project run one Claude Code session that calls Bash, e.g. `cat /nope/SECRET-CMD`, and let it end.
4. Wait until the session is moved to ~/.codemie/analytics/sessions (15-minute grace plus 15-minute sweep; for a quick run start the proxy with OTLP_ENDED_SESSION_GRACE_MINUTES=0.2 OTLP_SWEEP_INTERVAL_MINUTES=0.2).
5. Run `codemie analytics sync run` and search the delivered *.otlp.jsonl.gz for the command text.

Actual result
* The delivered file holds raw values in the native log and trace records:
  "tool_parameters": {"bash_command":"cat","full_command":"cat /nope/SECRET-CMD","description":"SECRET-DESC"}
  "tool_input": {"command":"cat /nope/SECRET-CMD","description":"SECRET-DESC"}
  "full_command": "cat /nope/SECRET-CMD"
* The hook events of the same session are reduced and carry analytics_reduction: true.
* 4 of 4 reduced sessions are affected.

Expected result
AC10: native telemetry of a reduced session is reduced before it is stored in the analytics folder and delivered, as it is when analytics goes to a CodeMie project. That route passes the same check.

Cause (from the ticket)
* local-analytics.plugin.ts:45 passes `projectNamesOf: () => undefined`.
* appendSpool (otlp-spool/spool-io.ts:299) saves the decision (status.reduction = true) only inside `if (stream === 'hooks' && projectNames)`, so in local mode it is never saved.
* The move to the folder (analytics-folder.ts) reads status.reduction, finds nothing and copies the records unchanged.
* analytics-folder.test.ts:174 covers this move but passes [] as project names, so it stays green.

Impact
Commands, their arguments and descriptions from a restricted project leave the machine while the developer believes reduction is on. No message or log line about it. Files already delivered stay in the team's repository or webhook after a fix.

---

## 2. Codebase Findings

All paths below are relative to `src/providers/plugins/sso/proxy/plugins/` unless they start with `src/`.

### Existing Implementations

**Purpose: bind a session's reduction decision (from its hooks) so the daemon can reduce that session's native telemetry.**
- `otlp-intake.ts:357-361` — hooks handler calls `appendSpool(sessionId, 'hooks', lines, this.parts.projectNamesOf(written), { skipIf, reduced: written.some(hookEventReduced) })`. `reduced` is computed in both modes.
- `otlp-spool/spool-io.ts:290-345` `appendSpool` — status (project, carriedAge, `projectScanned`, `reduction`) is written only inside `if (stream === 'hooks' && projectNames)` (line 299); `if (reduced) status.reduction = true` at :331. Any other call (including hooks with `projectNames === undefined`) takes the generic path (:342-355) which only creates a blank status / resets a cursor; `reduced` is ignored there.
- `otlp-spool/session-project.ts:155` `hookEventReduced` — true when `analytics_reduction === true` at top level or in `raw`.
- `otlp-spool/session-status.ts:85-88,385-387` — `SessionStatus.reduction?: true`, sticky, persisted/parsed.
- `otlp-spool/spool-files.ts:72` `readHookReduction` — rescans the spool hooks file for the stamp; used only by `resolveLegacyProjectLocked` (`spool-io.ts:41`), which runs only inside the same guarded branch.
- Other `appendSpool(..., reduced)` callers: `otlp-spool/owner-pending-replay.ts:171` (passes real project-name array, session-proxy route), `copilot-usage-enrichment.ts` (appends hooks; reads `status.reduction` at :133).
- Project route: `otlp.plugin.ts:109` `projectNamesOf: events => events.flatMap(hookEventProjectNames)` — always an array (possibly `[]`), so the branch always runs and `reduction` is bound.
- Local route: `local-analytics.plugin.ts:45` `projectNamesOf: () => undefined` — branch never runs; `status.reduction` never set.

**Purpose: reduce native OTLP JSON of a reduced session before it leaves the machine.**
- Project route: `otlp-spool/forwarder.ts:559-575` reduces via `reduceOtlpJsonRecord` when snapshot `reduction === 'on'`; `spool-io.ts:376` `reductionFieldLocked` returns `on` / `unbound` (hold, bounded by `heldRetentionMs`, then fail-closed settle from opted-in list/global setting).
- Local route: `otlp-spool/analytics-folder.ts:229-260` `startMove` writes marker `reduced: status.reduction === true`; `copy()` :202 `marker.reduced ?? readStatus().reduction`; if reduced, each `logsJson/metricsJson/tracesJson` line goes through `reduceOtlpJsonRecord` (fail closed: unparseable line dropped), otherwise copied verbatim. No `unbound` hold and no fallback scan of hook stamps exist here.
- `otlp-spool/otlp-json-reduction.ts:94` `reduceOtlpJsonRecord` — keep-list `OTLP_ATTRIBUTE_KEEP_LIST` (`otlp-reader.ts`); shared by forwarder and folder move.
- Delivery: `src/cli/commands/analytics/sync/otlp-file-builder.ts` `buildOtlpFiles` packs folder files into `*.otlp.jsonl.gz` with no reduction of its own (no "reduc" in file). `report-builder.ts:84` reduces only the JSON report (`redactPayloadPerSession`).
- Protobuf: `otlp-intake.ts:478` drops protobuf only when `status.reduction`; in local mode `.bin` streams are never copied to the folder (`analytics-folder.ts:35`), so they are not delivered.

**Other touched code**
- `local-analytics.plugin.ts:114-117` daemon sweep; `src/cli/commands/shared/analytics-collection/local-spool.ts:30` `moveLocalSpool` (called from `run-sync.ts`) — both call `sweepToFolder`.
- `otlp-spool/sweep.ts:170` `deleteSession` removes the status file with the spool after a drained move.
- `analytics-folder.ts:362` `readFolderHookRecords` — decodes hook records already moved to the folder (they keep `analytics_reduction`).

### Decisions Already in the Code
- Local mode binds no project: `local-analytics.plugin.ts:45`, file header (":2 no project rule, no stamp"); asserted by `__tests__/local-analytics.plugin.test.ts:176` (two project names → no `project`, `projectConflict`, `projectSeal`, no warn). Reason: no project in local mode; no recorded reason for skipping the reduction bind.
- Reduction decision was co-located with project binding in one critical section (`spool-io.ts:268` doc: "bound to the session beside its project"); the `projectNames` truthiness doubles as the "this is a hooks intake that binds" switch. `decideProject([] , status)` returns `noop` (`session-project.ts:170-188`), so an empty array binds nothing.
- Folder move decides reduction once per move from the marker (`analytics-folder.ts:256`), not per line; marker written before copy so a resumed move repeats the same decision.
- Convention: fail closed (`docs/ARCHITECTURE-OTLP-PLUGIN.md:439`); a record that cannot be reduced is not copied/sent.

### Task Statements Checked Against the Code
- "local-analytics.plugin.ts:45 passes `projectNamesOf: () => undefined`" — holds.
- "appendSpool saves the decision only inside `if (stream === 'hooks' && projectNames)`" — holds (`spool-io.ts:299,331`).
- "The move reads status.reduction, finds nothing and copies unchanged" — holds (`analytics-folder.ts:202-209,256`).
- "analytics-folder.test.ts:174 passes [] as project names, so it stays green" — holds (`otlp-spool/__tests__/analytics-folder.test.ts:174-199`, `appendSpool(..., [], { reduced })`).
- "as it is when analytics goes to a CodeMie project" — holds (`otlp.plugin.ts:109` always passes an array).
- Docs claim local folder native OTLP is reduced: `docs/PROXY-AND-ANALYTICS.md:166` ("`analytics sync` (native OTLP included, in the local folder mode too)") and :176 ("`analytics sync` is always reduced") — contradicted by the code above.
- "Files already delivered stay in the team's repository" — holds; `docs/PROXY-AND-ANALYTICS.md:172` "Nothing already stored changes"; no rewrite mechanism for folder or delivered files found.
- Real Claude Code 2.1.345 field names (`tool_parameters`, `full_command`, `tool_input`) — unverified here; whether `OTLP_ATTRIBUTE_KEEP_LIST` drops them is in `otlp-reader.ts` and covered by `__tests__/otlp-json-reduction.test.ts`.

### Consumers of Changed Contracts
`SessionStatus.reduction` (searched `\.reduction\b`, `reduction:`):
- `otlp-intake.ts:478` protobuf drop — in local mode would start dropping protobuf for reduced sessions (not delivered anyway).
- `copilot-usage-enrichment.ts:133` — reads it as fallback when the template lacks the stamp; local mode currently gets `undefined`.
- `analytics-folder.ts:202,256` — folder move.
- `spool-io.ts:377` `reductionFieldLocked` — forwarder only (not used in local mode).
`appendSpool` hooks branch (`projectNames` param): callers `otlp-intake.ts:358`, `owner-pending-replay.ts:171`, `copilot-usage-enrichment.ts` (hooks append), tests `analytics-folder.test.ts`, `spool-io.test.ts`. Branch side effects beyond reduction: `projectScanned`, `carriedAge`, cursor reset on recreate, `resolveLegacyProjectLocked` scan, `warnConflictStarted`.
`OtlpIntakeParts.projectNamesOf` (`otlp-intake.ts:33`): implemented in `otlp.plugin.ts:109`, `local-analytics.plugin.ts:45`.

### Architecture and Layers Affected
- Proxy plugin layer: `local-analytics.plugin.ts`, `otlp-intake.ts`.
- Spool/persistence: `otlp-spool/spool-io.ts`, `session-status.ts`, `analytics-folder.ts`.
- CLI sync delivery (consumer only): `src/cli/commands/analytics/sync/otlp-file-builder.ts`, `shared/analytics-collection/local-spool.ts`.
- Docs: `docs/PROXY-AND-ANALYTICS.md`, `docs/ARCHITECTURE-OTLP-PLUGIN.md` §10.

### Integration Points
- Hook process stamps `analytics_reduction` (`src/agents/core/OtlpAgentAdapter.ts:649`, decision `decideReduction()` per §10 docs) → local daemon intake → spool status → `sweepToFolder` → `~/.codemie/analytics/sessions/` → `analytics sync run` → git/webhook target.
- Settings: `src/utils/analytics-reduction-setting.ts` (`isReductionOn`, `readOptedInProjects`).

### Patterns and Conventions
- All spool mutations under `withSessionLock`; status written before bytes in the hooks branch.
- Intake is parameterised by `OtlpIntakeParts` per mode (project vs local).
- Imports with `.js`, `@/` alias, `logger` + `sanitizeLogArgs`.

---

## 3. Documentation Findings

### Guides and Architecture Docs
- `.ai-run/guides/` present (architecture, development, testing, integration, usage); no guide specific to prompt reduction or local folder.
- `docs/ARCHITECTURE-OTLP-PLUGIN.md` §10 "Prompt reduction" (:420-439) — "One decision per session" describes binding to spool status `reduction`; describes forward time only.
- `docs/PROXY-AND-ANALYTICS.md:84,135-176`, `docs/ANALYTICS-SYNC.md:175` "The local folder".

### Architectural Decisions
- Fail closed; keep-lists; one decision per session bound by the hook (§10).

### Derived Conventions
- Each code comment cites its ticket (`EPMCDME-17748`) next to reduction logic.

---

## 4. Testing Landscape

### Existing Coverage
- `otlp-spool/__tests__/analytics-folder.test.ts:174` — folder move reduces when status bound (passes `[]`, so bypasses the local bug).
- `__tests__/local-analytics.plugin.test.ts` — local intake: project not bound (:176), end marking, JSON split by session, sweeps; no reduction case (no "reduc" match).
- `__tests__/otlp-intake.test.ts` — no "reduc" match.
- `otlp-spool/__tests__/spool-io.test.ts:982` — unbound hold for forwarder snapshots.
- `otlp-spool/__tests__/otlp-json-reduction.test.ts` — the keep-list walker.
- `src/cli/commands/analytics/sync/__tests__/otlp-file-builder.test.ts`, `run-sync.test.ts` — delivery.

### Testing Framework and Patterns
Vitest; isolated `CODEMIE_HOME` via `vi.stubEnv`, fake timers (`vi.setSystemTime`), dynamic `modules()` imports after setup; local plugin tests post through a started interceptor (`started()`, `post()`, `stopped()`).

### Coverage Gaps
- No end-to-end test: local intake hooks with `analytics_reduction: true` → `status.reduction` → folder move reduces native JSON.
- No test of a native-only second move after the session's hooks already moved and the status was deleted.

---

## 5. Configuration and Environment

### Environment Variables
- `OTLP_ENDED_SESSION_GRACE_MINUTES` (`otlp-spool/spool-config.ts:102`, default 15), `OTLP_SWEEP_INTERVAL_MINUTES` (:72, default 15).

### Configuration Files
- `analytics.promptReduction` in global config / project `.codemie/codemie-cli.config.json`; `~/.codemie/analytics-reduction-projects.json` (opted-in list).

### Feature Flags and Deployment Concerns
- Local folder mode set by `codemie analytics sync install`; `~/.codemie/background-destination.json` local-folder kind. No flag gates the folder reduction.

---

## 6. Risk Indicators

- Bind of `reduction` is coupled to `projectNames` truthiness (`spool-io.ts:299`); the hooks branch also sets `projectScanned`, `carriedAge`, cursor reset — side effects local mode currently never gets.
- `local-analytics.plugin.test.ts:176` pins "no project bound in local mode"; any change to `projectNamesOf` must keep it.
- Speculative: native telemetry arriving after the session's hooks already moved (status deleted by `sweep.ts:170`) reaches `startMove` with a fresh status and no `reduction`, while the stamp is only in folder hook records (`readFolderHookRecords`); `copy()` would copy it raw.
- Speculative: the folder move has no `unbound` hold like the forwarder (`spool-io.ts:376`); a session whose native data is moved before any hook is stamped has no fail-closed settle in local mode.
- Speculative: `status.reduction` also changes `otlp-intake.ts:478` (protobuf drop + `noteProtobufDropped`) and `copilot-usage-enrichment.ts:133` behaviour in local mode.
- Docs `docs/PROXY-AND-ANALYTICS.md:166,176` assert the behaviour that is broken.
- Already-delivered raw files are not rewritten (no mechanism exists).

---

## 7. Summary for Complexity Assessment

The defect is confirmed in code exactly as the ticket describes: the local daemon's intake (`local-analytics.plugin.ts:45`) passes `projectNamesOf: () => undefined`, and `appendSpool` (`otlp-spool/spool-io.ts:299-331`) only binds `status.reduction` inside the project-binding branch guarded by `projectNames`. The folder move (`analytics-folder.ts:202,256`) therefore sees no decision and copies native JSON verbatim, and `otlp-file-builder.ts` delivers it unchanged. The reduction walker (`reduceOtlpJsonRecord`) and the folder-side reduction already exist and are tested; only the decision never reaches the status in local mode.

Layers touched: proxy plugin intake and spool persistence (2-3 source files), plus docs. No new pattern, dependency or config. Shared contract: `appendSpool`'s hooks branch has three production callers and several side effects beyond reduction; the project route always passes an array. Local plugin tests pin that local mode binds no project.

Test posture: the folder move's reduction test passes `[]` and masks the bug; the local plugin and intake tests have no reduction case. Secondary edges worth the spec's attention: native data moved after the hooks' status was deleted, and the absence of an `unbound` hold in the folder move.

---

## 8. External References

None named by the task.
