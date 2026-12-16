# EPMCDME-18877 Claude pending correlation matched mid-session — Implementation Plan

**Goal:** A Claude session whose transcript appears after SessionStart is matched to it (record gets `agentSessionFile`, status `matched`) on the next Stop or prompt, so sync, the uploads detector and delivery-budget stop skipping it.

**Approach:** Fix at the producer. Consumer gates (`SessionSyncer.ts:212`, `claudeUploadsDetector.ts:91`, `delivery-budget.ts:89`) stay strictly `=== 'matched'` for every agent. A consumer-side lazy match is rejected: pending records carry no path, so a consumer cannot find the file without re-deriving it, and it would make read paths write records outside the reconcile lock.

**Naming:** the new helper is `recordPendingTranscript`: it records the transcript on a record whose correlation is still pending, in the same `record*` family as `recordLocatedTranscript` and `recordStartMetricSessionId` in `session-record-updates.ts` (and `recordTranscriptCorrelation`).

Commit per task using the repository's existing convention. Follow the repo guides: ES modules, `.js` import extensions, `@/` alias, `logger.debug`, Vitest dynamic-import mocking.

## Acceptance criteria

- A Claude record that is `pending` with no `agentSessionFile`, once its transcript exists on disk, becomes `matched` with `agentSessionFile` set on the next Stop, SubagentStop or UserPromptSubmit, without waiting for SessionEnd.
- A record already `matched`, already holding a different file, a shared-store path, a non-Claude agent, or a record of another generation is left byte-identical.
- A transcript still absent leaves the record `pending` (no warning noise, no write).
- Recording the transcript cannot overwrite a concurrent SessionEnd, start-id or reconcile write: it re-reads the record under the reconcile lock before saving.
- Pending records already on disk from #944 builds are matched on the next Stop or prompt.
- `SessionSyncer.sync`, `claudeUploadsDetector` and `delivery-budget` accept the record once it is matched, and their strict `matched` gate is unchanged for all agents.
- Regression tests cover: pending record, transcript appearing later, the record being matched by a mid-session Stop/UserPromptSubmit; and the three consumers on the matched record.

### Task 1 — recordPendingTranscript helper

**Files:** modify `src/cli/commands/hook/session-record-updates.ts` (after `recordLocatedTranscript`, ~line 69).

Add `export async function recordPendingTranscript(sessionId: string, transcriptPath: string | undefined, options: SessionEndOptions): Promise<void>`:

- Return early when `transcriptPath` is empty, or `isSharedTranscriptStore(transcriptPath)`, or the file is not confirmed present. Use `claudeTranscriptPresent` (exported from `session-record-updates.ts`), the one presence rule shared with `recordLocatedTranscript` (SessionEnd) and the SessionStart check: a confirmed-missing file keeps the record pending, and a file that exists but cannot be read (EACCES/EIO) counts as present. Decided during review: a separate "a throw means not yet" rule would still be overridden by `recordLocatedTranscript`'s own check and would make the mid-session and SessionEnd paths disagree. The stat runs before any lock.
- Unless `options.holdsReconcileLock`, take the lock like `recordStartMetricSessionId` does (`acquirePidLock(reconcileLockPath(id), { mode: 'try', pidOnlyLiveness: options.hookProcess === true, signal: options.abortSignal })`); no lock means debug-log and return (the next hook retries). Release in `finally`.
- Under the lock reload the record via `loadSessionRecord`; proceed only when `agentName === 'claude'`, `status === 'active'`, `correlation?.status === 'pending'`, no `agentSessionFile`, and `!isOtherGeneration(record, <event session_id>)`. Then call `recordLocatedTranscript(record, transcriptPath)`, which sets `matched` + path and saves; log one `logger.debug` line with `sanitizeLogArgs`. The event session id arrives as a fourth parameter, as in `recordStartMetricSessionId`.
- Never throw: wrap in try/catch and `logger.warn` (a failure here must not break Stop or a prompt).

**Test-first: yes — a unit test where a `pending` Claude record without a file and a transcript created later ends `matched` with `agentSessionFile`, and fails before the helper exists.**

Tests in `src/cli/commands/hook/__tests__/session-record-updates.test.ts` (existing file): "correlates a pending record once the transcript exists"; "leaves a matched record untouched"; "keeps a different stored file"; "leaves a pending record pending while the transcript is absent, saving nothing"; "ignores a non-claude record"; "ignores a shared-store path"; "writes nothing when the reconcile lock is not obtained"; "leaves another generation's record untouched"; "re-reads the record so a concurrent `startMetricSessionId` write is kept".

### Task 2 — call recordPendingTranscript from Stop, SubagentStop and UserPromptSubmit

**Files:** modify `src/cli/commands/hook.ts`: `handleStop` (:737), `handleSubagentStop` (:753), `handleUserPromptSubmit` (:643).

- `handleStop` / `handleSubagentStop`: after the generation check and `isCompletedRecord`, before `performIncrementalSync`, call `recordPendingTranscript(sessionId, event.transcript_path, options, event.session_id)`.
- `handleUserPromptSubmit`: after the other-generation return and before `startActivityTracking`, call it with `event.transcript_path`; the try-only lock means a prompt never waits. First confirm in `hook.transcript-correlation.test.ts` fixtures and the hook input transform whether the UserPromptSubmit payload carries `transcript_path`; when absent the call does nothing by construction, and Stop remains the dependable point (Claude writes the transcript at the first prompt, so it usually does not exist yet at UserPromptSubmit).
- No other agent changes behaviour: the helper's `agentName === 'claude'` check keeps it agent-scoped.

**Test-first: yes — a hook test where handleStop with a pending Claude record and a now-existing `transcript_path` leaves the stored record `matched` with that path, and fails before the call exists.**

Tests in `src/cli/commands/__tests__/hook.transcript-correlation.test.ts`: "SessionStart leaves the record pending, then Stop correlates it once the transcript is written"; "SessionEnd afterwards keeps the file Stop recorded" (the `recordLocatedTranscript` skip-if-file-set path); "UserPromptSubmit correlates a pending record when `transcript_path` exists, and does nothing without it"; "Stop leaves a non-claude agent's record untouched".

### Task 3 — consumer regression tests (matched record accepted)

**Files:** modify `src/providers/plugins/sso/session/__tests__/SessionSyncer.test.ts`, `src/cli/commands/assistants/chat/__tests__/claudeUploadsDetector.test.ts`, `src/agents/core/session/__tests__/delivery-budget.test.ts`.

For each consumer add a pair of cases using the same Claude record shape: pending with no file is skipped (documents the unchanged strict gate: syncer returns "Session not correlated (status: pending)", detector returns no files, `hasUndeliveredData` false); the same record once matched (`matched` + `agentSessionFile`) is processed (syncer runs its processors, detector returns the transcript, `hasUndeliveredData` true with undelivered JSONL). No production code changes.

**Test-first: no — these are characterization tests of unchanged consumers; they pass against current code and guard the gate contract.**

## Self-review

- negative-constraints: "no breaking changes" is met by leaving the `=== 'matched'` consumer gates, `CorrelationStatus` and record shape untouched (Tasks 1-2 only add a producer step; Task 3 adds tests). "Never overwrite a different stored file" is honored by the `agentSessionFile` check in Task 1. "Not raced with SessionEnd/start-id/reconcile" is honored by taking the reconcile lock and re-reading the record. "Tests only on explicit request" is satisfied: the user requested regression coverage, and the plan adds nothing beyond it.
- Spec coverage: pending record matched mid-session (Tasks 1-2), existing #944 records healed (next Stop/prompt), consumers accept it (Task 3).
