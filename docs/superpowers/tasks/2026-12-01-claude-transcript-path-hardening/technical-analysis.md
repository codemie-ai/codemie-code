# Technical Research

**Task**: claude hook transcript correlation
**Generated**: 2026-12-01
**Research path**: filesystem

---

## 1. Original Context

Claude interactive sessions: metrics silently drop when Claude Code delays/omits writing the reported transcript_path.
For interactive codemie-claude sessions, Claude Code does not always write its session transcript JSONL to the path it reports in hook payloads. CodeMie's correlation still marks the session status: "matched", and at Stop/SessionEnd the metrics processor reads the absent path, logs "0 records processed", and writes no metrics file. Headless --task mode is unaffected.
Root cause: src/cli/commands/hook.ts:~1028 (and ~958/976/1051) sets correlation.status: 'matched' from event.transcript_path with no existence check. readJSONLTolerant (src/agents/core/session/utils/jsonl-reader.ts:41-46) silently returns [] on ENOENT, no retry. shouldProcess in claude.metrics-processor.ts:36 returns false when messages.length === 0; performIncrementalSync (hook.ts:476-560) never waits for the transcript. A no-transcript-correlation.ts module already implements existence-checking/retry logic but is wired only into codex and copilot-cli plugins, not claude.
Solution: small hardening. In hook.ts, don't set 'matched' without verifying the file exists. Reuse the existence-check/retry logic from no-transcript-correlation.ts for claude: wait briefly for the file; if still missing, don't mark 'matched' and log a clear warning. Minimal diff, leave headless --task mode untouched, add unit tests for present, missing, appears-late. Ticket EPMCDME-16974.

---

## 2. Codebase Findings

### Existing Implementations

Purpose A: do not record a transcript correlation for a file that is not on disk.
- `src/cli/commands/hook.ts:974-980` — SessionStart re-entry branch (live record): sets `status: 'matched'` and `agentSessionFile` from `event.transcript_path` (unless `.db`), no existence check. Then `writeMarker(event.transcript_path…)` at :986-993.
- `src/cli/commands/hook.ts:1050-1055` — fresh SessionStart record: `status: 'matched'`, `agentSessionFile = event.transcript_path` (undefined for `.db`), `retryCount: 0`. At :1058-1066 claude/claude-acp also gets `runtimeCheckpoint.transcriptPath` from the same path. At :1073-1085 ownership marker and audit event are written from it.
- `src/cli/commands/hook/session-record-updates.ts:~46` `recordLocatedTranscript` — SessionEnd (called hook.ts:334): sets `matched` + path when record has none; no existence check.
- `src/agents/core/session/no-transcript-correlation.ts` (94 lines): `unlessAbsent` (ENOENT/ENOTDIR -> undefined, other errors thrown), `transcriptExists(path)` (sync `accessSync R_OK`; false when absent, throws on EACCES etc.), `assertSessionStateListable`, `recordNoTranscript` (sets `status: 'failed'`, drops agentSessionFile), `recordTranscriptCorrelation(sessionId, path)` (sets `matched`; refuses to overwrite a different existing file). **It contains no retry or wait logic.**
- Users of that module: codex (`codex.plugin.ts:67,376`, `codex.incremental-sync.ts:23,100` — `recordTranscriptCorrelation` only), copilot-cli (`copilot-cli.plugin.ts:25,118` — `transcriptExists`), `synthetic-session-end.ts:8,51,62` (copilot branch; `transcriptExists`, `recordNoTranscript`). Claude branch of synthetic end uses plain `existsSync` (:40).
- Existing wait primitives: only `sleepUnlessAborted` in `src/utils/pid-lock.ts:137` (not exported API for this use). No generic poll/sleep helper found in `src/utils`.

Purpose B: process the transcript at Stop/SessionEnd.
- `hook.ts:476-560` `performIncrementalSync`: builds `agentSessionFiles` from `transcript_paths`/`transcript_path`, then calls `sessionAdapter.processSession(file, …)` per file. No existence check or wait.
- `src/agents/core/session/utils/jsonl-reader.ts:41-46` `readJSONLTolerant`: ENOENT -> `[]`.
- `src/agents/plugins/claude/session/processors/claude.metrics-processor.ts:36` `shouldProcess` -> `messages.length > 0`.

Purpose C: who reads `correlation.status`/`agentSessionFile` (consumers of 'matched').
- `src/providers/plugins/sso/session/SessionSyncer.ts:212` — skips sync unless `matched`.
- `src/agents/core/session/delivery-budget.ts:89` — `hasUndeliveredData` returns false when not `matched` (non-matched closed records are not queued for data delivery).
- `src/cli/commands/assistants/chat/claudeUploadsDetector.ts:91` — requires `MATCHED`.
- `src/agents/core/session/stale-session-reconciliation.ts:139,361` — reads `agentSessionFile` (mtime); returns early when `status === 'failed'`.
- `next-record-start.ts`, `claude-baseline.ts`, `claude.conversations-processor.ts`, `processing-context.ts`, `analytics/aggregator.ts` read `agentSessionFile`/checkpoint path (not individually opened).
- `src/agents/core/session/ensure-session.ts:~78` — other creator of `matched` records (no path; `agentSessionId: sessionId`), outside the claim.
- `src/telemetry/runtime/desktop-session.ts:125` — another creator (`retryCount: 0`).

Other touched code: `src/agents/plugins/claude/claude.plugin.ts:222` defines `--task` option (headless); hook.ts handlers are shared by all agents (agentName from `CODEMIE_AGENT`/config).

### Decisions Already in the Code
- SessionStart creates the record already `matched` ("Create session record with correlation already matched", hook.ts:1028) — chosen so the id-based correlation needs no later match step; no recorded reason for skipping a file check.
- `.db` (shared sqlite store) transcripts are never stored as `agentSessionFile` (`isSharedTranscriptStore`, session-origin-audit.ts:50).
- Convention for absence checks: `transcriptExists` rethrows non-ENOENT errors (no-transcript-correlation.ts:27-37); "failed" status + no file is the established "no transcript" shape (`recordNoTranscript`).
- Hooks must not block the agent: SessionStart catch logs and returns (hook.ts ~1090); hook processes have bounded time (abort signal / lock deadlines in `SessionEndOptions`).
- `CorrelationResult.retryCount` exists (types.ts:30) and is initialised to 0 everywhere; no non-test code increments it (grep: only initialisers).
- SessionEnd already back-fills a missing path via `recordLocatedTranscript` (hook.ts:334), so a record without `agentSessionFile` can still be matched later.

### Task Statements Checked Against the Code
- "hook.ts ~1028/958/976/1051 sets 'matched' with no existence check": holds (lines 976, 1051; also session-record-updates.ts recordLocatedTranscript, not named).
- "readJSONLTolerant silently returns [] on ENOENT": holds (jsonl-reader.ts:41-46).
- "shouldProcess returns false when messages empty": holds in the metrics processor (path is `claude/session/processors/claude.metrics-processor.ts:36`, not `claude/claude.metrics-processor.ts`).
- "performIncrementalSync never waits": holds (hook.ts:476-560).
- "no-transcript-correlation.ts already implements existence-checking/retry logic": partly contradicted — existence check yes (`transcriptExists`); no retry/wait function in the module. Also "wired only into codex and copilot-cli": codex uses only `recordTranscriptCorrelation`; `synthetic-session-end.ts` also imports it.
- "Headless --task mode is unaffected": unverified here; hook.ts SessionStart is shared by all agents and the code does not branch on `--task`. (`ensure-session.ts` is a separate creator; which of the two paths headless uses was not traced.)
- "don't mark 'matched' if missing": keeps in place the `matched`-only consumers in Purpose C (SessionSyncer:212, delivery-budget:89, claudeUploadsDetector:91); a non-matched record is skipped by them.

### Consumers of Changed Contracts
- `correlation.status` / `agentSessionFile` of a SessionStart record: see Purpose C list. Each `matched` gate would skip a record left non-matched; the SessionEnd back-fill (`recordLocatedTranscript`) only runs when `agentSessionFile` is unset, and sets `matched` unchecked.
- `runtimeCheckpoint.transcriptPath` (hook.ts:1058-1066) is set from the same path independently of `correlation`; consumers `claude-baseline.ts`, `processing-context.ts`.
- Ownership marker/audit (hook.ts:986-993, 1073-1085): written from the path; `session-origin-audit.ts` marker lookup used by `native-loader` (analytics ownership index).
- Hook SessionStart latency: any wait runs inside the hook subprocess for every claude start (and compact re-entry).

### Architecture and Layers Affected
- CLI hook layer (`src/cli/commands/hook.ts`, `hook/session-record-updates.ts`); core session layer (`src/agents/core/session/no-transcript-correlation.ts`); plugin layer (Claude processors) only read.

### Integration Points
- Claude Code hook stdin payload (`transcript_path`, `session_id`) -> hook.ts -> SessionStore -> SessionSyncer / delivery-budget.

### Patterns and Conventions
- ESM with `.js` import extensions, `@/` alias, dynamic imports inside handlers, `logger` (not console), non-throwing hooks, specific error classes. Session-store writes under reconcile lock where concurrent (`acquirePidLock`).

---

## 3. Documentation Findings

### Guides and Architecture Docs
- `.ai-run/guides/` exists (architecture, development, testing, quality-gates, etc.); not read in depth. `docs/ARCHITECTURE-OTLP-PLUGIN.md` unrelated.

### Architectural Decisions
- None found for transcript correlation timing (comment at hook.ts:~867 notes deferred ownership marker when `transcript_path` was empty at start).

### Derived Conventions
- Correlation helpers live in `core/session/no-transcript-correlation.ts`; hook-specific record updates in `cli/commands/hook/`.

---

## 4. Testing Landscape

### Existing Coverage
- `src/cli/commands/__tests__/hook.session-origin.test.ts`, `hook.session-delivery.test.ts`, `hook.lock.test.ts`, `hook.analytics-wiring.test.ts`, `hook.legacy-metrics-gate.test.ts`, `hook.not-managed.test.ts`, `hook.auth-gate-wait.test.ts`; `src/cli/commands/hook/__tests__/`; `src/agents/plugins/codex/__tests__/codex.correlation.test.ts`; claude metrics processor tests under `claude/session/processors/__tests__/`.
- No test file for `no-transcript-correlation.ts` found by name (usage tested via codex/copilot tests).

### Testing Framework and Patterns
- Vitest; dynamic-import mocking per `.ai-run/guides/testing/testing-patterns.md`.

### Coverage Gaps
- No tests for absent-transcript SessionStart correlation; `transcriptExists` has no dedicated test.

---

## 5. Configuration and Environment

### Environment Variables
- `CODEMIE_AGENT`, `CODEMIE_SESSION_ID` (read via `getConfigValue`, hook.ts); no env var governs a transcript wait.

### Configuration Files
- None found governing it.

### Feature Flags and Deployment Concerns
- None found. Hook timeouts configured in Claude plugin hook definitions were not inspected.

---

## 6. Risk Indicators

- Speculative: `no-transcript-correlation.ts` has no retry; a bounded wait helper would be new code, and no shared sleep/poll util exists in `src/utils`.
- hook.ts SessionStart handler is shared by all agents; a Claude-only gate needs `agentName` branching (hook.ts:1058 already does this for `runtimeCheckpoint`).
- Existing mechanism kept in place: `matched`-only consumers (SessionSyncer:212, delivery-budget:89, claudeUploadsDetector:91) — see Consumers.
- `recordLocatedTranscript` (SessionEnd) and the re-entry branch (hook.ts:976) also set `matched` unchecked; the task names 958/976/1051 but not the former.
- Speculative: a record left non-matched at start must be correlated later by something (SessionEnd back-fill only fires when `agentSessionFile` is unset); otherwise delivery would skip it.
- Speculative: a wait in SessionStart delays the claude launch hook; Stop/SessionEnd have abort/deadline bounds.
- `ensure-session.ts`/`desktop-session.ts` create matched records separately; headless path unverified.
- Task wording on `no-transcript-correlation.ts` retry logic does not match the code.

---

## 7. Summary for Complexity Assessment

The change sits in the CLI hook layer (`hook.ts` SessionStart fresh and re-entry branches, possibly `session-record-updates.ts`) and reuses `transcriptExists` from the core session module. File surface is small (2-3 source files plus tests). Handlers are shared across all agents, so claude-specific gating is needed.

Technical novelty is modest: existence checking exists, but no retry/wait helper exists anywhere in the repo for this, contrary to the task text. Lateness of the transcript also interacts with several `matched`-gated consumers and the SessionEnd back-fill.

Test posture: many hook tests exist with established Vitest mocking patterns, but nothing covers missing/late transcripts. Main risks: hook latency, shared-handler blast radius, consumers skipping non-matched records.

---

## 8. External References

None named by the task
