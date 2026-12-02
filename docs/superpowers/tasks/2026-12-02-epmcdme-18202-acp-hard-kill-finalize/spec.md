# EPMCDME-18202: finalize claude-acp sessions after a hard kill

Sub-bug of EPMCDME-14384 (PR #914). Branch `fix/EPMCDME-14384-acp-line-metrics`. QA is pinned to SHA cc83bd45.

## Problem

On Windows (IntelliJ IDEA 2026.3.0.1) the agent edited a file and the IDE was then closed. The claude-acp record stayed `status=active`. There was no completed record and no `_metrics.jsonl`, so no line stats. Expected: the session completes and 7 added / 2 removed (net +5) are counted exactly once.

Cause, in code: `lifecycle.onSessionEnd` (`src/agents/plugins/claude/claude-acp.plugin.ts:135`) is reachable only from `endSessionAndCleanup` (`BaseAgentAdapter.ts:936-957`). That function runs only from the child `exit` and `error` events (about `:1070-1130`). A wrapper killed with TerminateProcess runs no handler (`signal-handlers.ts:86-97`).

macOS repro (`repro-macos.md`):
- stdin close and SIGTERM both end in completed plus metrics.
- SIGKILL leaves the record `active`, with `ownerPid`/`ownerStartedAt` set, `endTime` null, `agentSessionFile` empty, and no completed record or metrics.
- This confirms the hypothesis for SIGKILL. The Windows kill sequence itself is unverified.

## Options (B chosen by the user at the spec gate)

Shared facts. Line metrics are deduplicated per record by `sync.metrics.processedRecordIds` (`claude.metrics-processor.ts:77-89`). Repeated passes over one transcript under one CodeMie session id do not double count. SessionEnd sets `finalPass` (`hook.ts:401,415`); the synthetic path must be confirmed to reach it (AC1).

### A. Stdin-close and signal handlers in the wrapper - not part of this change
Runs code inside the wrapper, which does not exist after SIGKILL or Windows TerminateProcess, so it cannot fix the reported scenario. SIGTERM and stdin close already work on macOS. It would also touch `BaseAgentAdapter` and `signal-handlers.ts`, shared by every agent.

### B. Finalize abandoned active records at the next start (stale-session-reconciliation) - CHOSEN by the user
Uses `classifyRecord` (`stale-session-reconciliation.ts:203`) to find `active` records whose owner is gone (`isOwnerAlive`, `:205-215`), then `syntheticSessionEnd` (`synthetic-session-end.ts:83`), which falls back to `locateTranscript(record)` when `agentSessionFile` is empty. Writes into the same record and uses `processedRecordIds`, so double counting risk is low. Testable without Windows (pipeline injectable, `isOwnerAlive` stubbable).

### C. Incremental processing during the session - follow-up, NOT in this change
Modelled on `codex.incremental-sync.ts` (unref'd interval, early transcript correlation). It would write metrics during the session so no relaunch is needed, but the record would still stay `active` after a kill, and a mid-run pass followed by a final pass is untested for double counting. Recorded as the follow-up for the "no relaunch" gap; its first step would be a mid-run-then-final dedup test.

## Behavior the user must know: finalization happens at the NEXT launch

With B, completion and metrics appear only AFTER the next claude-acp (any CodeMie wrapper) launch, not when the IDE closes. Until then the record stays `active` and All Users shows nothing for it. A user who never launches again keeps an `active` record; this gap is accepted and the follow-up is C.

QA instruction: to re-check, close the IDE, then start the agent again, and only then look at the session status and All Users.

### The 5-records-per-start cap
Kept at `RECONCILE_PER_START = 5` (`stale-session-reconciliation.ts:51`), newest `startTime` first (`:510-512`). Evidence: the cap exists to bound the start-up work of every launch of every agent; a claude-acp IDE session leaves at most one stranded record, so a backlog above 5 needs more than 5 unfinalized IDE sessions without a relaunch. Older records are not lost: each later start takes the next 5. This is a judgment from the code, not a measurement; start-up latency with 5 stranded records is not measured. Whether the pass delays the agent's start is not verified in this spec (the per-record attempt takes a `budgetMs` and an abort signal, `attemptLocked` at `:523`); the plan must confirm it is bounded and does not block the launch beyond that budget.

## Owner identity: verified facts and assumptions

Verified in code:
- `ownerPid` is the wrapper's own `process.pid` plus `processStartedAt()`, exported to the agent as `CODEMIE_WRAPPER_PID` / `CODEMIE_WRAPPER_STARTED_AT` (`BaseAgentAdapter.ts:735-737`) and copied into the record by `wrapperOwnerFromEnv` (`claude-acp.plugin.ts:29`; `processes.ts:195`). It is not the pid of the spawned child or of a `shell: true` cmd.exe.
- A pid that is alive but has a different start time counts as dead (`isOwnerAlive`, recycled pid).

Assumptions (not verified on Windows):
- Which process IntelliJ kills. If it kills only an outer launcher (a `.cmd` shim or cmd.exe) and the node wrapper survives as an orphan, the owner is alive, the record is NOT classified stranded and B does nothing for it until that wrapper exits. If the wrapper then exits through its own `exit` handler, the normal path finalizes it; if it never exits, the record stays `active`.
- Whether the wrapper's `child.on('exit')` ever fires on Windows.

How to verify (ask QA, no behavior is invented here): after closing the IDE on Windows, collect from the failing machine (1) the session record `~/.codemie/sessions/<id>.json` (`ownerPid`, `ownerStartedAt`, `status`, `agentSessionFile`), (2) whether a process with that pid exists (Task Manager or `tasklist /FI "PID eq <ownerPid>"`) and what its command line is, (3) the debug log of the run (`CODEMIE_DEBUG=true`). Outcome decides: owner dead -> B applies; owner alive -> record the finding and open a follow-up, B is not a fix for that case.

## Acceptance criteria

1. (B, TDD) A test, written first, is red on cc83bd45 and passes after the fix. The record is seeded with the macOS repro state: claude-acp, `status=active`, `ownerPid`/`ownerStartedAt` set to a dead process, `endTime` null, `agentSessionFile` EMPTY, and a real transcript with 7 added / 2 removed. The reconcile finds the transcript through `locateTranscript` (not via `agentSessionFile`), completes the record (`endTime` set, `completed_{id}.json`) and `{id}_metrics.jsonl` totals 7 added / 2 removed (net +5), including trailing lines through the synthetic SessionEnd path. The test asserts the red reason (record still `active`, no metrics) before any production change.
2. Re-finalization does not double count: after one and after two reconcile passes the totals stay 7 / 2.
3. After a graceful `onSessionEnd` followed by a reconcile pass, the totals are still 7 / 2.
4. Owner checks: a live pid with a different `ownerStartedAt` (recycled pid) is finalized; a live owner with the same start time is left untouched. This documents that a live wrapper/shim owner is NOT finalized (see Owner identity).
5. Two stranded records sharing one working directory each get their own transcript (`locateTranscript` / claimed transcripts), with no cross-assignment and no double count.
6. Documented timing: the spec and QA text state that finalization and metrics appear only after the next launch; QA steps read "close the IDE, start the agent again, only then check status and All Users". With more than 5 stranded records, one start handles the 5 newest and the rest wait for later starts.
7. Normal paths (stdin close, SIGTERM) still produce completed plus metrics, as in the macOS repro.
8. Plain `claude` behavior is unchanged. All existing tests under `src/agents/plugins/claude` pass.
9. `claude.encode-project-dir.test.ts` (`src/agents/plugins/claude/__tests__/`) no longer fails on Windows. The symlink case is skipped on EPERM, or uses a junction. The other three cases and the test's meaning on POSIX are unchanged. Separate commit.
10. The work lands as new commits on top of cc83bd45. Each footer has `Refs: EPMCDME-14384` and `Refs: EPMCDME-18202`, and the subject has no ticket key. QA gates (lint, build, tests) run outside the sandbox without bypassing hooks.

## Non-goals

- Finalizing at IDE close or before the next launch; the record stays `active` until the next wrapper start (accepted gap; follow-up is C).
- Option C (incremental processing) and option A (handlers); C is recorded as a follow-up only.
- Fixing a Windows case where the recorded owner process stays alive (orphaned wrapper or shim); pending QA data.
- Changing `RECONCILE_PER_START` or the reconcile lock.
- Rewriting history, force-pushing, pushing, opening a PR, or writing to Jira.
- Extending the known limitations CR-005, skills sync and IntelliJ beyond what the fix requires.
- Changing plain `claude` lifecycle or the shared `ProcessingContext` semantics.
- Verifying the kill sequence on Windows; Windows behavior is covered by platform-injected tests only.

## Decisions

- B (reconcile abandoned active records at the next start) over A and C as the basis of this PR, answering which option fixes SIGKILL/TerminateProcess — user
- C (incremental) is excluded and recorded as a follow-up over including it now — user
- A is excluded because it cannot run in a killed process — user
- Finalization only after the next launch is accepted over finalizing at IDE close — user, answers AR-3
- Cap of 5 records per start kept over raising it, because a claude-acp IDE session leaves one stranded record and the cap bounds launch cost
- Owner is treated as the wrapper `process.pid` (verified at `BaseAgentAdapter.ts:736`) over assuming it is a cmd.exe shell; a live outer owner is a documented non-fix, pending QA logs — user, answers AR-2
- Test-first over fix-first: the red scenario test is the first deliverable
- The record is seeded with `agentSessionFile` empty over giving it a transcript path, so the `locateTranscript` fallback is exercised
- The encode-project-dir fix stays confined to the test file over any production change

## Open risks

- Windows: whether the owner is dead after IDE close is unverified (orphaned wrapper or shim would leave it alive); QA must supply the record and process data.
- Whether the start pass delays launch is unmeasured.
- `locateTranscript` assignment when records share a working directory (covered by AC5).
- The CR-005 and CR-006 wording is not in the repo's markdown files.
