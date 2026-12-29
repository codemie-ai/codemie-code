# EPMCDME-18202 Plan: finalize hard-killed claude-acp sessions at the next start

Basis: spec option B (reconcile stranded records). Base commit cc83bd45; new commits on top, no history rewrite, no push/PR/Jira.
Commit per task using the repository's existing convention (Conventional Commits, hooks not bypassed, no `--no-verify`). Subject carries no ticket key. Footer is exactly these two lines, then the session's attribution trailer:
`Refs: EPMCDME-14384` / `Refs: EPMCDME-18202`.
Conventions: ES modules, `.js` import extensions, `@/` alias, no `any`, `logger.debug` (no console.log). Do not change `RECONCILE_PER_START`, the reconcile lock, plain `claude`, or `ProcessingContext`.
Plan_notes honored: Task 1 asserts 7/2 incl. trailing lines and the empty-`agentSessionFile` fallback; Task 2 covers the shared-cwd case; the mid-run (option C) dedup test is a follow-up only.
Real-process runs (Task 1 Step 0, Task 5) need the sandbox disabled (local proxy port bind), allowed host `codemie.lab.epam.com`, profile `codemie-sso-1`, env `CODEMIE_SESSION_DRY_RUN=1 CODEMIE_CONV_SYNC_DISABLED=1 CODEMIE_DEBUG=true`. If SSO is expired, stop and tell the user. Show raw output.

## Task 1: Real-process check, then red-first scenario test for a hard-killed claude-acp record

Files: create `src/agents/plugins/claude/__tests__/claude-acp.hard-kill-reconcile.test.ts`. Model it on `claude-acp.lifecycle.test.ts` (sanitized transcript fixture from commit 9c32b546, mocked logger, dynamic imports after mocks, temp HOME/sessions dir) and on the injectable `pipeline` / `isOwnerAlive` seams in `src/agents/core/session/__tests__/stale-session-reconciliation.test.ts`.

Test-first: yes — record left `active` after a hard kill (claude-acp, dead `ownerPid`/`ownerStartedAt`, `endTime` null, `agentSessionFile` empty, real transcript under the projects dir with 7 added / 2 removed); `reconcileOtherSessions(...).done` must finalize it to `completed` (`endTime` set, `completed_{id}.json`) with `{id}_metrics.jsonl` totals 7 added / 2 removed, counted once (same totals after a second pass).

- [ ] Step 0: Real-process check on cc83bd45 (before any test or code). Use the existing stranded record, session `b11cdf47-a62b-4230-ab49-65bd07f779ed` (status `active` in `~/.codemie/sessions`; repro files in `/tmp/claude-501/acp18202`, `client.mjs` with `END_MODE=sigkill`), or make a fresh SIGKILL run. Confirm the record is still `active`, then start another wrapper (a second ACP run or `codemie-claude`) and wait for its start pass. Show raw output of: the record before and after (status, `endTime`, `completed_*.json`, `{id}_metrics.jsonl` totals; expected 7 added / 2 removed if finalized) and the `[reconcile]` debug log lines. Save to `<task_dir>/real-process-check.md`. This result decides which branch Step 2 takes.
- [ ] Step 1: Write the test (assertions above, plus the pass leaves records of other ids alone). Drive the real `processEvent` pipeline, stubbing only `isOwnerAlive` (dead) and delivery.
- [ ] Step 2: Run only this file: `npx vitest run src/agents/plugins/claude/__tests__/claude-acp.hard-kill-reconcile.test.ts`. Setup errors (missing import or fixture) are fixed first; they are not a result. Then branch:
  - RED for the intended reason (record still `active` / no metrics file / totals != 7/2): save the failure output in the task dir and go to Step 3.
  - GREEN (reconcile already finalizes it on cc83bd45): do NOT invent a production change. Skip Step 3. Keep the test as a regression test, commit it as `test(agents): cover hard-killed claude-acp record reconcile` (test file only). Record the finding in `<task_dir>/finding-reconcile-already-works.md` (Step 0 output, test output, conclusion: no code defect, outcome is docs/QA instructions). Then STOP at a gate and tell the user; do not continue to Tasks 2-5 until they decide. Tasks 2 and 3 are not run on this branch.
- [ ] Step 3 (red branch only): Implement the minimal production fix the red reason points to. Expected locus, to confirm from the red output: `syntheticSessionEnd` (`synthetic-session-end.ts:83`) not resolving the transcript via `ClaudeSessionAdapter.locateTranscript(record)` when `agentSessionFile` is empty for claude-acp, or its event not reaching `finalPass` in `hook.ts:401,415`. Keep the change inside those files, no shared-contract change.
- [ ] Step 4 (red branch only): Run the new test green and all of `src/agents/plugins/claude` plus `src/agents/core/session/__tests__/stale-session-reconciliation.test.ts`; then commit (test and fix together, e.g. `fix(agents): finalize hard-killed claude-acp sessions at next start`).

## Task 2: Dedup, owner and shared-cwd coverage (AC2-AC5)

Files: extend the Task 1 test file (same seams).

Test-first: no — these pin behavior Task 1 delivers; one step: add cases (a) graceful `onSessionEnd` then a reconcile pass keeps 7/2; (b) live pid with different `ownerStartedAt` is finalized, live owner with same start time is left `active` (documents the live-shim non-fix); (c) two stranded records in one cwd each get their own transcript with no cross-assignment or double count (`claimedTranscripts` in `claude.session.ts:152`). Run the file; if a case is red, fix at the locus it names, then commit as `test(agents): cover claude-acp stranded record reconcile edge cases` (or fold into a `fix(...)` if production changed).

## Task 3 (optional): Document why the start pass is bounded and non-blocking

Test-first: no — comment only, no behavior change, no test. Skip freely; no timing-based tests (flaky in CI). One step: add a short code comment near `BaseAgentAdapter.ts:756` citing: (1) `startPass = reconcileOtherSessions(...)` is not awaited, so launch proceeds; (2) per-record `EXIT_NETWORK_BUDGET_MS` (`stale-session-reconciliation.ts:575`, `attemptLocked` :523-544) and exit settle within `START_PASS_EXIT_BUDGET_MS` (`BaseAgentAdapter.ts:940`, `start-pass.ts:18`); (3) `abandon()` aborts between records. Caveat in the comment: transcript parsing is synchronous in the wrapper (the `ponytail` note at :559-561), so the budget bounds network work, not parse CPU. Commit with Task 2 if Task 2 is committed, else as `docs(agents): document start-pass reconcile bounds`.

## Task 4: Windows-safe symlink case in claude.encode-project-dir.test.ts (separate commit, test file only)

Files: modify `src/agents/plugins/claude/__tests__/claude.encode-project-dir.test.ts:21-33`.

Test-first: no — test-only fix whose "failing test" is the existing case erroring with EPERM on Windows; one step: wrap `symlinkSync(real, link)` (:27) in try/catch; on `EPERM` skip via `ctx.skip()` (or retry once with `symlinkSync(real, link, 'junction')`, valid because `real` is a directory); rethrow any other error. The other three cases and POSIX behavior stay unchanged; no production change. Verify on macOS that the case still runs and passes, then commit separately (`test(agents): skip symlink case on Windows when symlinks are not permitted`). Independent of the Task 1 branch outcome.

## Task 5: End-to-end proof on the final build (macOS SIGKILL + next start)

Test-first: no — end-to-end evidence, not a gate duplicate (Stage 7 still owns lint/typecheck/build/unit/integration). Owned by the implementation tail; runs after the fix, on the final build (`npm run build` output), red branch only. One step: repeat the Step 0 scenario with a fresh SIGKILL run (`END_MODE=sigkill`, new session id) and then a second wrapper start. Show raw output: record `active` before; after the next start, `completed` with `endTime` set, `completed_{id}.json`, metrics totals 7 added / 2 removed, and the `[reconcile]` log lines. Save to `<task_dir>/final-validation.md`. If it does not finalize, report to the user instead of patching further. No commit unless the user asks.
