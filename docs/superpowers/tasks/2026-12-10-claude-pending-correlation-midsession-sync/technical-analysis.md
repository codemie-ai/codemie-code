# Technical Research

**Task**: claude session correlation transcript sync
**Generated**: 2026-12-10
**Research path**: filesystem

---

## 1. Original Context

Regression EPMCDME-18877, found by QA after PR #944 (task docs/superpowers/tasks/2026-12-01-claude-transcript-path-hardening):

Pending Claude session correlation blocks mid-session sync and upload detection until SessionEnd.
With PR #944, a Claude session whose transcript file does not exist yet at SessionStart is left with correlation.status: pending and no agentSessionFile. Claude Code writes the transcript at the first prompt, so the record stays pending from SessionStart until SessionEnd. While pending, code that only accepts matched skips the session:
- SessionSyncer.sync (SessionSyncer.ts:~212) returns "Session not correlated (status: pending)"
- claudeUploadsDetector (~line 91) logs "No correlation or not matched" and returns no files
- delivery-budget.ts:~89 treats a non-matched record as holding nothing to deliver beyond the end metric
Pre-PR baseline: the same session is matched from SessionStart and the syncer and detector accept it mid-session. (Baseline = the three files src/cli/commands/hook.ts, src/cli/commands/hook/session-record-updates.ts, src/agents/core/session/no-transcript-correlation.ts as of commit 5086659a, if that commit exists in `git log`.)
Observed: after Stop (transcript exists on disk, record still pending), Stop writes the metrics line locally; on SessionEnd the record becomes matched with the transcript named. Log: "Transcript ... is not written yet; correlation stays pending until SessionEnd".
Expected: a Claude session whose transcript exists on disk is treated as correlated so metrics/conversations sync and the upload detector reads the transcript while the session runs, without waiting for SessionEnd.
Constraints: no breaking changes; non-breaking, scalable fix; regression must be covered by tests in the testing phase. Not verified: backend delivery, real launcher, crash recovery.

---

## 2. Codebase Findings

### Existing Implementations

Purpose A: record names the Claude transcript as soon as it exists.
- Set pending: `src/cli/commands/hook.ts:1107-1109` (`createSessionRecord`: `status: transcriptReady ? 'matched' : 'pending'`, `agentSessionFile` undefined when not ready or shared store). Re-entry branch `hook.ts:1010-1038` spreads `status: 'matched'` + path only when `transcriptReady`.
- `transcriptReady` source: `awaitClaudeTranscript` `hook.ts:907-919` (claude only, `waitForTranscript` default 2000ms/200ms; logs the "stays pending until SessionEnd" info line). Other agents, no path, shared store: ready by definition. Called at SessionStart `hook.ts:1183`, re-entry `hook.ts:1010` (skipped if `alreadyMatched`).
- Promote pending to matched: only `recordLocatedTranscript` `session-record-updates.ts:~63-74`, called from `handleSessionEnd` `hook.ts:336` under reconcile lock. Skips if record has `agentSessionFile`, shared store, or (claude) file absent (`claudeTranscriptPresent`, `session-record-updates.ts:~34`; EACCES/EIO counts as present). Sets `{status:'matched', agentSessionFile}` and saves.
- Helpers: `transcriptExists`, `waitForTranscript` (`no-transcript-correlation.ts:~25-75`); `recordTranscriptCorrelation` (`no-transcript-correlation.ts:~118`, sets matched; refuses if another file already stored; used by other agents); `recordNoTranscript` sets `failed`.
- Mid-session hooks: `handleStop` `hook.ts:737` and `handleSubagentStop` -> `performIncrementalSync` (`hook.ts:~500-600`) which reads `event.transcript_path` directly (not the record) and runs `sessionAdapter.processSession` (writes metrics/conversation JSONL, status `pending` deltas). `handleUserPromptSubmit` `hook.ts:643` only tracks active time/auth gate; it does not touch correlation. Neither Stop nor UserPromptSubmit calls `recordLocatedTranscript` or any promotion.

Purpose B: consumers that gate on `correlation.status === 'matched'` (full grep of `src` non-test):
- `SessionSyncer.ts:212` — returns `success:false`, "Session not correlated (status: X)"; sync of metrics + conversations processors (proxy timer, hooks, codex incremental sync, DesktopTelemetryRuntime all go through it).
- `claudeUploadsDetector.ts:91` (`extractAgentSessionFile`) — null unless MATCHED (via `CORRELATION_STATUS.MATCHED`), then also requires `agentSessionFile` (line ~98).
- `delivery-budget.ts:89` `hasUndeliveredData` — non-matched returns false after the end-metric check (so a pending record with undelivered JSONL is not queued/retried).
- `hook.ts:1009` (`alreadyMatched` re-entry), `stale-session-reconciliation.ts:361` (only `failed` check, not gating on matched). `types.ts:11` `CorrelationStatus = 'pending'|'matched'|'failed'`.
- Other `'pending'` hits are unrelated (delta/conversation syncStatus).

### Decisions Already in the Code
- Pending introduced by PR #944 (`plan.md:7,18,20` of the 2026-12-01 task): bounded 2s wait, then `pending` with no path, info (not warn) log "a healthy session may write the transcript later"; SessionEnd back-fill is the only promotion. Reason recorded: never mark matched from a path not on disk.
- Plan's own noted gap (`plan.md:106`): "between start and SessionEnd a `pending` record is skipped" by consumers — recorded, not fixed. Review CR-001 (`code-review-brief.local.md:12`, `code-review-final.json:48-50`): SessionEnd without `transcript_path` leaves pending; "uploads detector skips the session".
- Convention: matched implies `agentSessionFile` present (except shared-store paths, which are matched with no file, `hook.ts:1028-1030,1109`).
- Convention: record mutations happen under the reconcile lock (`reconcileLockPath`), as `recordLocatedTranscript` and `recordStartMetricSessionId` do. Stop hook's incremental sync runs without that lock held by default (`holdsReconcileLock` only in some flows).
- Baseline 5086659a exists in git log; there `createSessionRecord` set `status: 'matched'` unconditionally (`hook.ts:998` at that commit) with the announced path.

### Task Statements Checked Against the Code
- "SessionStart leaves pending, no agentSessionFile": holds (`hook.ts:1107-1109`).
- "SessionSyncer ~212 / detector ~91 / delivery-budget ~89 skip non-matched": holds (lines exact above).
- "Stop writes metrics line locally while pending": holds; `performIncrementalSync` uses `event.transcript_path`, not record state.
- "on SessionEnd record becomes matched": holds (`recordLocatedTranscript`, `hook.ts:336`).
- "Log text": holds (`hook.ts:914`).
- "Baseline 5086659a exists": holds.
- "Claude writes the transcript at first prompt": unverified (external Claude Code behavior; PR #944 plan states the same, no recorded sample found).
- "Existing consumers accept matched mid-session": holds; they keep a strict `=== matched` mechanism in place for all agents (SessionSyncer, detector, delivery-budget).

### Consumers of Changed Contracts
- The contract is `correlation.status` / `agentSessionFile` semantics. Consumers: the three above plus `hook.ts:1009/1010` re-entry (`alreadyMatched` requires matched + file; a pending record would re-run the wait on every compact/resume SessionStart) and the SessionEnd path (`recordLocatedTranscript` skip-if-file-set). Searched `correlation.status`, `'matched'`, `CORRELATION_STATUS`, `agentSessionFile` under `src`; the processors read the transcript path from args, not the record.

### Architecture and Layers Affected
- CLI hook layer (`src/cli/commands/hook.ts`, `hook/session-record-updates.ts`); core session layer (`src/agents/core/session/*`: store, correlation helpers, delivery-budget); SSO provider sync (`SessionSyncer`); assistants chat (`claudeUploadsDetector`).

### Integration Points
- `SessionStore` (record load/save), reconcile PID lock, claude session adapter processors, proxy-timer sync plugin (`sso.session-sync.plugin`), DesktopTelemetryRuntime.

### Patterns and Conventions
- Dynamic imports in hooks, `logger.debug/info` with `sanitizeLogArgs` for paths, `.js` import extensions, `@/` alias.

---

## 3. Documentation Findings

### Guides and Architecture Docs
- `.ai-run/guides/` present per AGENTS.md (architecture, development-practices); not read in detail. Task docs for #944 at `docs/superpowers/tasks/2026-12-01-claude-transcript-path-hardening/` (`plan.md`).

### Architectural Decisions
- See Decisions section; no ADR.

### Derived Conventions
- Producer writes record via `SessionStore.saveSession`; consumers read it.

---

## 4. Testing Landscape

### Existing Coverage
- `src/cli/commands/__tests__/hook.transcript-correlation.test.ts` (SessionStart pending/matched, re-entry).
- `src/cli/commands/hook/__tests__/session-record-updates.test.ts` (`recordLocatedTranscript`).
- `src/agents/core/session/__tests__/no-transcript-correlation.test.ts`, `delivery-budget.test.ts`.
- `src/providers/plugins/sso/session/__tests__/SessionSyncer.test.ts`, `SessionSyncer-lock.test.ts`; `tests/integration/session-syncer.test.ts`.
- `src/cli/commands/assistants/chat/__tests__/claudeUploadsDetector.test.ts`.

### Testing Framework and Patterns
- Vitest; dynamic-import mocking after setup (testing-patterns guide); `waitForTranscript` has injectable `sleep`.

### Coverage Gaps
- No test found for Stop/UserPromptSubmit with a pending Claude record whose transcript now exists (searched the files above for `stays pending`, `recordLocatedTranscript`).

---

## 5. Configuration and Environment

### Environment Variables
- `CODEMIE_AGENT` read by hook (`getConfigValue`). No feature flag for correlation found.

### Configuration Files
- None specific.

### Feature Flags and Deployment Concerns
- None found. Existing pending records on disk (written by #944 builds) are in the field.

---

## 6. Risk Indicators

- Strict `=== matched` gate in three consumers (`SessionSyncer.ts:212`, `claudeUploadsDetector.ts:91`, `delivery-budget.ts:89`) is a mechanism kept in place for every agent; see Task Statements.
- Speculative: producer-side promotion (Stop/UserPromptSubmit calling a `recordLocatedTranscript`-like step) writes the record outside SessionEnd's lock; races with SessionEnd/`recordStartMetricSessionId`/reconcile saves (last-writer-wins on a whole-record `saveSession`).
- Speculative: consumer-side lazy resolution would need a transcript path; `SessionSyncer` and detector read `agentSessionFile` from the record only, which pending records lack.
- Stop/UserPromptSubmit events carry `transcript_path` (Stop used at `hook.ts:~525`); UserPromptSubmit payload content for Claude not verified here.
- Existing pending records from #944 builds and sessions whose SessionEnd lacks `transcript_path` (CR-001) stay pending under any fix that only runs at SessionEnd.
- `claudeTranscriptPresent` treats EACCES/EIO as present, so promotion on unreadable file would match.
- `recordTranscriptCorrelation` refuses to overwrite a different stored file; promotion must respect "keeps existing file" rule.

---

## 7. Summary for Complexity Assessment

Layers touched: CLI hook (`hook.ts` Stop/UserPromptSubmit, `session-record-updates.ts`), core session correlation, and optionally three consumers (`SessionSyncer`, `claudeUploadsDetector`, `delivery-budget`). Change surface is 2-6 source files plus tests. The helper that promotes pending to matched already exists (`recordLocatedTranscript`) and is only invoked at SessionEnd; the Stop hook already has the transcript path.

Technical novelty is low (existing patterns, existing helpers). Risks are concurrency on whole-record saves outside the reconcile lock and the shared `matched` gate used by all agents.

Test posture: each unit has an existing test file; the specific scenario (pending record, transcript appears, mid-session Stop/sync/detector) has no coverage.

---

## 8. External References

None named by the task. Baseline commit 5086659a resolved in `git log` (Dec 1 2026, #940).
