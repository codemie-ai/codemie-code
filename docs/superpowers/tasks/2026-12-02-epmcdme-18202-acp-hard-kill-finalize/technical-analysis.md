# Technical Research

**Task**: claude-acp lifecycle session metrics finalize
**Generated**: 2026-12-02
**Research path**: codegraph

---

## 1. Original Context

EPMCDME-18202 (sub-bug of EPMCDME-14384, PR #914). Branch fix/EPMCDME-14384-acp-line-metrics, new commits on top, QA pinned to SHA cc83bd45.
Problem (QA, Windows, IntelliJ IDEA 2026.3.0.1, commit cc83bd45): agent edited a file; after closing the IDE the claude-acp session record stayed status=active, no completed record and no _metrics.jsonl, no line stats. Expected: session completes, metrics 7 added / 2 removed (net +5) counted exactly once.
Hypothesis: lifecycle.onSessionEnd (claude-acp.plugin.ts) is not called when the wrapper is hard-killed (Windows TerminateProcess runs no handlers). Related to known limitation CR-006 (an abandoned active record makes SessionStart get skipped).
Solution options to analyse in code: A) stdin-close/signal handlers; B) reconcile abandoned active records at next start (stale-session-reconciliation); C) incremental processing during the session (like incremental-sync in codex/pi/opencode). For each: what it fixes, what not, double-counting risk of lines (QA expects once), size, testability without Windows.
Also: src/agents/plugins/claude/**/claude.encode-project-dir.test.ts fails on Windows because symlinkSync gives EPERM (skip on EPERM or use junction).
Constraints: don't break plain claude or tests in src/agents/plugins/claude; EVIDENCE-EPMCDME-14384.md in repo root sections 2 and 7 describe the repro scenario; known limitations CR-005, skills sync, IntelliJ not to be expanded.
(Focus: claude-acp.plugin.ts lifecycle, record creation/finalization, CR-006 skip, metrics dedup path, incremental-sync in codex/pi/opencode, encode-project-dir test. macOS repro is run separately by the orchestrator.)

---

## 2. Codebase Findings

### Existing Implementations

Purpose P1: finalize a claude-acp session and record its line metrics once, even when the wrapper dies without running handlers.

- Wrapper-side lifecycle, `src/agents/plugins/claude/claude-acp.plugin.ts:107-170` (`ClaudeAcpPluginMetadata.lifecycle`, spread from `ClaudePluginMetadata.lifecycle`).
  - `onSessionStart` (:110): loads the record under the CodeMie id. If it is `active` with no `endTime`, logs "SessionStart skipped" and returns (:116-119). Otherwise calls `processEvent(SessionStart)` from `src/cli/commands/hook.ts`. This is the CR-006 skip.
  - `onSessionEnd` (:135): loads the record, uses `correlation.agentSessionId` as the end id, runs `processLocatedTranscripts` (:35-63), then `processEvent(SessionEnd)` with reason `exit` or `exit(N)`.
  - `processLocatedTranscripts`: `ClaudeSessionAdapter.locateTranscript(record)`. If it finds none, it warns "No transcript matched" and returns. Otherwise it calls `recordTranscriptCorrelation`, then `adapter.processSession(transcript, sessionId, {..., finalPass: true})` once per transcript.
  - `buildHookConfig` (:15) merges `wrapperOwnerFromEnv(env)`, so the record carries `ownerPid` and `ownerStartedAt`.
  - Only caller of `onSessionEnd`: `endSessionAndCleanup` in `src/agents/core/BaseAgentAdapter.ts:936-957`. It runs settleStartPass, then `executeOnSessionEnd`, then `finalizeOwnRecord`, then `noticeDeliveryAtExit`, then `cleanup`.
  - `endSessionAndCleanup` is reached only from the `child.on('exit')` handler (:1095) and the `child.on('error')` handler (:1081), around `BaseAgentAdapter.ts:1070-1130`. The child is `spawn(..., {stdio:'inherit', shell: isWindows})`. The wrapper does no stdin handling of its own. A search for `stdin` in BaseAgentAdapter.ts found nothing.
- Signal handling, `src/agents/core/signal-handlers.ts`.
  - `installWin32SignalHandlers` (:98): `once` handlers for SIGINT, SIGTERM and SIGHUP. Each calls `child.kill()` (TerminateProcess on Windows). It relies on the child-exit path to finalize.
  - `installPosixSignalHandlers` (:154): forwards the signal to the child, with a 10 s SIGKILL fallback.
  - Node on Windows does not deliver these signals when the wrapper itself is TerminateProcess'd. Nothing runs in that case.
- Stale-record reconciliation (the start pass), `src/agents/core/session/stale-session-reconciliation.ts`.
  - `classifyRecord` (:203): an `active` record with `ownerPid` whose owner is dead (`isOwnerAlive` false) is kind `stranded`. `claude-desktop` gets `desktop-gone` instead.
  - `listCandidates` (:485) takes at most `RECONCILE_PER_START` (5), newest first, skipping the launch's own session.
  - `attemptRecord` (:448) / `finalizeRecord` (:389): `syntheticSessionEnd(record, {flush})` followed by `pipeline.processEvent`.
  - `syntheticSessionEnd` (`src/agents/core/session/synthetic-session-end.ts:83`): for non-copilot agents it uses `correlation.agentSessionFile`, or `AgentRegistry.getAgent(record.agentName).getSessionAdapter().locateTranscript(record)`. The event has `reason: 'interrupted'`, `endTimeFromActivity: true`, and `transcript_path` / `transcript_paths`.
  - The pass starts in `BaseAgentAdapter` (`reconcileOtherSessions`, `startPass`) at launch, and is settled at exit (`settleStartPass`, `BaseAgentAdapter.ts:1172`).
  - A reconcile lock (`{id}.reconcile.lock`) guards each record. Local failures are capped at `LOCAL_FINALIZE_FAILURE_CAP` = 5. Delivery needs CodeMie host, credentials and a send path.
  - Tests: `src/agents/core/session/__tests__/stale-session-reconciliation.test.ts`, `src/cli/commands/__tests__/hook.session-delivery.test.ts`.
- Transcript processing and metrics dedup (answers the double-count question).
  - Dedup is tracked on the record: `sync.metrics.processedRecordIds`, loaded in `src/agents/plugins/claude/session/processors/claude.metrics-processor.ts:77-89`. Deltas are generated only for message ids not already processed, written through `MetricsWriter.appendDeltas` to `{id}_metrics.jsonl`, and the ids are merged back by `ClaudeSessionAdapter.applySyncUpdates` (`claude.session.ts:640-660`).
  - `finalPass: true` additionally emits the trailing lines no later run will see (`run-prompts.ts:50,79`).
  - `claude-baseline.ts:45` computes the baseline ids and `baselineCutoffMs`, which are used for a resumed session.
  - `claude-acp.lifecycle.test.ts` ("two distinct transcripts ... no double count on a repeat") covers a repeat of `processLocatedTranscripts`.
  - Consequence: a transcript processed twice is deduplicated by `processedRecordIds`. The same transcript reached through two paths (lifecycle, reconcile hook SessionEnd, a timer) is therefore not counted twice, as long as all paths share the one CodeMie `sessionId` record. The `finalPass` trailing-line emission is the one part with its own state (`emittedGroupLines`, `lastEmittedIndex` in `run-prompts.ts`).
  - Whether `performIncrementalSync` (`hook.ts:494`, SessionEnd path) sets `finalPass`: `hook.ts` lines 559-597 were not read. The signature has `{finalPass}`, and `reconcile` SessionEnd goes through `processEvent`.
- Existing mid-run incremental-sync implementations (purpose P1 for a killed process):
  - `src/agents/plugins/codex/codex.incremental-sync.ts:56` `startCodexIncrementalSync` / `:161` `stopCodexIncrementalSync`.
    - A 30 s `setInterval` (unref'd), a `tickInFlight` guard, and env switches `CODEMIE_CODEX_SYNC_ENABLED` / `CODEMIE_CODEX_SYNC_INTERVAL_MS`.
    - Each tick runs `adapter.processSession`, and calls `recordTranscriptCorrelation` on the first match so a run killed later can still be finalized over its own rollout (:95-100).
    - It also uploads through `SessionSyncer.sync` when `ssoUrl` and `syncApiUrl` are set.
    - Wired in `codex.plugin.ts`: started in `onSessionStart` (:218), stopped first in `onSessionEnd` (:355).
  - `src/agents/plugins/opencode/opencode.incremental-sync.ts:56`: 60 s interval, minimum 5 s. It was added for "hooks may never fire". `syncOnce` uses `locateSessionTranscript`.
  - `src/agents/plugins/pi/pi.incremental-sync.ts:74`: 30 s, async `stopPiIncrementalSync` that drains an in-flight tick (5 s bound).
  - Tests: `codex/__tests__/codex.incremental-sync.test.ts`, `opencode/__tests__/opencode.incremental-sync.test.ts`, pi tests.
  - `claude` / `claude-acp` has no incremental sync. Its `SessionSyncer` consumers are the proxy session-sync plugin (`sso.session-sync.plugin.ts`) and the exit path.
- Sibling for the same need: `copilot-cli-otlp.plugin.ts:312` `onAgentStop` ("a killed session keeps what it produced"). It is hook-driven and not applicable to claude-acp, which runs no Claude hooks (see the metadata comment at claude-acp.plugin.ts:105).

Other touched code
- `src/agents/core/session/SessionStore.ts:99` `saveSession`, `:261` `loadSession` (falls back to `completed_{id}.json`). `saveSession` has generation guards (`keptOffOtherGeneration`).
- `src/agents/plugins/claude/claude.session.ts:152` `locateTranscript(record)`. It reads `projects/<encodeClaudeProjectDir(workingDirectory)>/*.jsonl`, takes files whose first-event time is `>= record.startTime` and before the next record in that directory, and drops transcripts claimed by other CodeMie records (`claimedTranscripts`). `encodeClaudeProjectDir` is at :83.
- `src/agents/plugins/claude/__tests__/claude-acp.lifecycle.test.ts` and `claude-acp.reentry.test.ts`.

### Decisions Already in the Code
- The ACP wrapper creates and ends the session record itself, because the ACP adapter runs no Claude hooks (claude-acp.plugin.ts:105-106). Reason recorded in a comment.
- Start skip when a live record already exists (:116-119). The reason is recorded: a start under the CodeMie id would read as a new generation and move the hook-created record aside. Alternative: always start. Read against the grain: the skip tests `active && endTime === undefined`, so a stranded record of the same CodeMie id also counts as live. The CodeMie session id is generated per wrapper run (BaseAgentAdapter "Generate session ID at the very start"), so a new launch has a different id. The skip applies only when a hook or an earlier start in this same run already made the record.
- Owner identity on records (`WRAPPER_PID_ENV`, `WRAPPER_STARTED_AT_ENV`, `BaseAgentAdapter.ts:736-737`) exists so that "a later start finalizes the record once this process is gone" (comment :735). This is the existing mechanism for hard-killed wrappers.
- Windows signal policy (`signal-handlers.ts:86-97`): finalization is "best-effort", and the comment says a TerminateProcess'd agent can finalize nothing itself.
- Incremental sync pattern (convention for mid-run flush): module-level `activeTimers` and `tickInFlight` maps, unref'd interval, env disable switch, `recordTranscriptCorrelation` on first match, stop before the final flush, a "mirrors codex.incremental-sync.ts" header comment.
- Dedup stored per record by processed message id (not by byte offset). Needed direction for reuse by several callers: id lookup, which fits repeated passes.

### Task Statements Checked Against the Code
- "lifecycle.onSessionEnd is not called when the wrapper is hard-killed": holds for the code path. `onSessionEnd` is only reachable via `endSessionAndCleanup`, which only the child `exit` / `error` events call; no handler runs on TerminateProcess. The Windows run itself is unverified (no Windows in reach). The kill mechanism is unverified: which process IntelliJ kills (wrapper only, or the tree) and whether `child.on('exit')` ever fires.
- "Windows TerminateProcess runs no handlers": holds as documented in `signal-handlers.ts:86-97`.
- "CR-006: an abandoned active record makes SessionStart get skipped": holds, claude-acp.plugin.ts:116-119. CR-006 is not defined in any markdown file found by search, so the exact wording is unverified. The skip happens only for the same CodeMie id; a new launch has a new id.
- Option B (reconcile abandoned records at next start) "keeps a mechanism in place": `stale-session-reconciliation` already classifies `active` + dead `ownerPid` as `stranded` and finalizes through `syntheticSessionEnd` + `processEvent`. It applies to claude-acp records because `buildHookConfig` adds the owner fields (record-side presence of `ownerPid` in the hook-created record is not verified in `hook.ts:createSessionRecord`). Consumers: `BaseAgentAdapter` start pass, `hook.ts:1393`, tests listed above. It runs only at the next wrapper launch of any agent (max 5 records, needs credentials only for delivery; local finalize needs none).
- "No completed record, no _metrics.jsonl" after the IDE closes: consistent with `onSessionEnd` never running; no code writes metrics before exit for claude-acp (no incremental sync). Holds.
- "Expected 7 added / 2 removed counted once": the dedup path (processedRecordIds) supports one count across repeated passes. Holds for the same record.
- Encode test failing on Windows with EPERM: holds, `claude.encode-project-dir.test.ts:27` calls `symlinkSync(real, link)` with no type argument or guard. Note the file path is `src/agents/plugins/claude/__tests__/claude.encode-project-dir.test.ts`.

### Consumers of Changed Contracts
Nothing shared is changed by the task statement itself. If a candidate touches these, their consumers are:
- `ClaudeAcpPluginMetadata.lifecycle`: spread into `ClaudeAcpPlugin` (registered three times in `src/agents/registry.ts`). `ClaudePluginMetadata.lifecycle` is shared with plain claude (`...ClaudePluginMetadata.lifecycle`, :108); the ACP overrides do not alter it.
- `processLocatedTranscripts` is module-private; its only caller is `onSessionEnd`. Indirect tests: `path-shadow-opt-out.test.ts`, `session-analytics-report-metadata.test.ts`, `claude-acp.lifecycle.test.ts`.
- `ProcessingContext` (`BaseProcessor.ts:16`, 112 callers) if `finalPass` or `recordsBeforeMs` semantics change.
- `SessionStore.saveSession` (57 callers) and `locateTranscript` (`claimedTranscripts` scans every `*.json` record).
- `encodeClaudeProjectDir`: callers `locateTranscript`, `claude.session.ts`; test `claude.encode-project-dir.test.ts`.

### Architecture and Layers Affected
CLI/hook layer (`src/cli/commands/hook.ts` `processEvent`), agent core (`BaseAgentAdapter`, `signal-handlers.ts`, `session/stale-session-reconciliation.ts`, `SessionStore`), agent plugin (`claude-acp.plugin.ts`, `claude.session.ts`, claude metrics processor), provider session sync (`SessionSyncer`, `MetricsWriter`).

### Integration Points
- ACP stdio: IDE spawns `codemie-claude-acp` (wrapper), the wrapper spawns `claude-agent-acp` with `stdio: 'inherit'` and, on Windows, `shell: true`. The child therefore runs inside a cmd.exe shell.
- Claude transcripts at `~/.claude/projects/<encoded cwd>/*.jsonl` (or `CLAUDE_CONFIG_DIR`).
- Session files in `getCodemiePath('sessions')`.

### Patterns and Conventions
Plugin lifecycle hooks are fire-and-forget with try/catch and `logger.error` (non-blocking). Imports use `.js` and the `@/` alias. Dynamic imports for the heavy modules. Logging only through `logger`.

---

## 3. Documentation Findings

### Guides and Architecture Docs
`.ai-run/guides/architecture/architecture.md`, `development/development-practices.md`, `testing/testing-patterns.md` (Vitest, dynamic-import mocking), `quality-gates.md`. Not read in detail. The repo-root `EVIDENCE-EPMCDME-14384.md` has sections 2 (steps to reproduce), 4 (root cause), 7 (after the fix, manual harness run). Section 7 content was not read in this run; the orchestrator was told it describes the repro scenario.

### Architectural Decisions
None found in ADR form. Rationale lives in code comments (`signal-handlers.ts:86-152`, `claude-acp.plugin.ts:105,112,142`, `stale-session-reconciliation.ts:553-561`).

### Derived Conventions
Mid-run flush through a per-session unref'd timer started in `onSessionStart` and stopped first in `onSessionEnd`.

---

## 4. Testing Landscape

### Existing Coverage
- `src/agents/plugins/claude/__tests__/claude-acp.lifecycle.test.ts`: start via the hook pipeline, end records 7/2 lines, no-transcript path, two transcripts summed once with no double count on repeat.
- `claude-acp.reentry.test.ts`: live record with the same id is not restarted.
- `stale-session-reconciliation.test.ts` with an injectable `pipeline` (tests replace `processEvent` / `deliverSession` / `renameSessionFiles`), `isOwnerAlive` via `src/utils/processes.ts` (`processes.test.ts`).
- `BaseAgentAdapter.signals.test.ts` for the signal handlers.
- Incremental-sync tests for codex, opencode and pi use fake timers and an injectable adapter (pi accepts `adapter` and `intervalMs`).
- `claude.encode-project-dir.test.ts` covers four cases; only the symlink case uses `symlinkSync`.

### Testing Framework and Patterns
Vitest, `@group unit` headers, logger mocked via `vi.mock('@/utils/logger.js')`, dynamic imports after mocks. The platform can be simulated through injected `platform` arguments or the pipeline overrides, so no Windows is required.

### Coverage Gaps
No test where a claude-acp record is `active` with a dead `ownerPid` and is finalized by the start pass over a real Claude transcript (not found). No claude/claude-acp incremental-sync test (none exists). No test of the child-exit handler when the wrapper dies. Windows-only behaviour (TerminateProcess, symlink EPERM) is not testable on macOS/Linux CI.

---

## 5. Configuration and Environment

### Environment Variables
`CODEMIE_SESSION_ID`, `CODEMIE_AGENT`, `CODEMIE_CLIENT_TYPE`, `CODEMIE_SYNC_API_URL`, `CODEMIE_URL`, `CODEMIE_PROVIDER`, `CODEMIE_PROFILE_NAME`, `CODEMIE_CLI_VERSION`, `WRAPPER_PID_ENV` / `WRAPPER_STARTED_AT_ENV` (wrapper owner), `EXIT_DEADLINE_ENV`, `CLAUDE_CONFIG_DIR`. Incremental sync precedent: `CODEMIE_CODEX_SYNC_ENABLED` / `_INTERVAL_MS`, `CODEMIE_OPENCODE_SYNC_*`, `CODEMIE_PI_SYNC_*`. No claude equivalent exists.

### Configuration Files
`~/.codemie/sessions/{id}.json`, `{id}_metrics.jsonl`, `completed_{id}.json`, `{id}.reconcile.lock`, `{id}.sync.lock`.

### Feature Flags and Deployment Concerns
None for claude-acp. Windows only: `shell: true` plus `windowsHide`.

---

## 6. Risk Indicators

- Kill mechanism unverified on Windows: whether IntelliJ kills the wrapper only, or the whole tree including `claude-agent-acp` (`BaseAgentAdapter.ts:1070-1095`). The exit-handler path and the stdin-close path both depend on it. Nothing in reach can confirm it.
- Existing mechanism for the same purpose kept in place by the task's option B: `stale-session-reconciliation.ts:203-207` (`stranded`) plus `synthetic-session-end.ts:83`. It runs only at the next wrapper launch (any agent) and takes at most 5 records per start, so a user who never relaunches keeps an `active` record. See Existing Implementations.
- Existing mechanism for the same purpose in Option C: `codex.incremental-sync.ts`, `opencode.incremental-sync.ts`, `pi.incremental-sync.ts` have no claude counterpart; `claude-acp` needs `recordTranscriptCorrelation` early, otherwise `locateTranscript` is re-derived at the end.
- Double count: shared record-level `processedRecordIds` dedup (`claude.metrics-processor.ts:77-89`) is the guard for all paths. The trailing-line emission (`finalPass`, `run-prompts.ts:50,79`) has its own state; a mid-run pass without `finalPass` followed by a final pass is the combination the existing lifecycle test does not cover (the covered case is two final passes).
- Concurrency: `claimedTranscripts` and `locateTranscript` windows (`record.startTime`, the next record in the directory) can mis-assign transcripts when two records share a working directory.
- Credential-free local finalize versus delivery: a stranded record finalizes locally without credentials (`canDeliver`, :199-201) but is not delivered in that case.
- Windows `shell: true` means `child.pid` is the cmd.exe shell, which may affect `isOwnerAlive` / tree kill. Unverified.
- `claude.encode-project-dir.test.ts:27`: plain `symlinkSync` on Windows without Developer Mode raises EPERM. Speculative: an EPERM skip or a junction (`symlinkSync(real, link, 'junction')`) are the two options the task names; both are confined to this test file. A junction needs a directory target, which `real` is.
- `.ai-run/guides/` P0 guides were not read in detail; CR-005, CR-006 and the skills-sync limitation are not defined in any markdown file found, so their exact text is unverified.
- `hook.ts:559-597` (`performIncrementalSync` body, including where `finalPass` is set from the SessionEnd event) was not read.

---

## 7. Summary for Complexity Assessment

The change surface sits in the agent plugin and agent core layers: `claude-acp.plugin.ts` (lifecycle), `BaseAgentAdapter` / `signal-handlers.ts` (exit path), and optionally `stale-session-reconciliation.ts` / `synthetic-session-end.ts`. `claude.encode-project-dir.test.ts` is an independent test-only fix. The hypothesis holds at code level: `onSessionEnd` is reachable only from the child's `exit`/`error` events, and a TerminateProcess'd wrapper runs nothing. The platform-level kill sequence on Windows is unverified.

The product already has, for hard-killed wrappers, a record owner (`ownerPid`), a start pass that classifies dead-owner active records as `stranded`, and a synthetic SessionEnd that locates the claude transcript. Separately, codex, opencode and pi have per-session mid-run timers; claude-acp has none. Line metrics are deduplicated per record by `processedRecordIds`, so repeated passes over the same transcript under the same CodeMie session id do not count twice. Trailing-line emission under `finalPass` keeps its own state and is the untested interaction.

Test posture is good for the lifecycle (lifecycle and reentry tests, injectable reconcile pipeline, fake-timer incremental-sync tests as templates), and none of it needs Windows. Gaps: no test of a stranded claude-acp record being finalized, no claude incremental-sync, and no Windows execution anywhere. Risks are mostly unverified platform behaviour and the interaction of mid-run and final passes.

---

## 8. External References

- `/Users/sergey_grigorash/dev/codemie-dev/codemie-code/EVIDENCE-EPMCDME-14384.md` (named in the task; resolves). Headings found: 1 Environment, 2 Steps to reproduce, 3 Observed, 4 Root cause (4a claude-agent-acp 0.113.0 source, 4b hook experiment, 4c creating the record without hooks, 4d re-check), 5 Failing test, 6 Proposed fix direction, 7 After the fix (7a what was run, 7b numbers before vs after, 7c "Session file not found" criterion not met, 7d plain claude not affected). Section bodies were not read here; only the heading outline is recorded. A spec that needs the exact repro steps or numbers must open sections 2 and 7.
- Jira EPMCDME-18202, EPMCDME-14384 and PR #914: not opened (outside the repository).
