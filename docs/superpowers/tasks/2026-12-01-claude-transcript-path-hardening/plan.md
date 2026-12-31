# Claude Transcript Path Hardening Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** For the claude agent, never mark a session `matched` from a `transcript_path` that is not on disk (EPMCDME-16974).

**Architecture:** Add a bounded wait helper next to `transcriptExists`; the SessionStart branches in `hook.ts` use it for `claude` only and leave the record `pending` (no `agentSessionFile`) when the file never appears. SessionEnd's existing back-fill (`recordLocatedTranscript`) matches it later once the file exists.

**Tech Stack:** TypeScript (ESM, `.js` imports, `@/` alias), Vitest. No new dependency.

**Spec:** requirements inline (ticket EPMCDME-16974); research in `technical-analysis.md`.

Commit per task using the repository's existing convention.

## Acceptance criteria

- Claude SessionStart with an existing transcript behaves as today (`matched`, path stored, marker written).
- Claude SessionStart with a missing transcript waits at most ~2s, then stores `correlation.status: 'pending'`, no `agentSessionFile`, and logs a sanitized info line (not a warning: a healthy session may write the transcript after the wait). A warning is logged only at SessionEnd, if the transcript is still missing.
- A transcript that appears within the wait is `matched`.
- SessionEnd matches a `pending` claude record only when the transcript exists.
- Other agents and headless `--task` flow are unchanged.

## Global Constraints

- Gate by `agentName === 'claude'` only (not `claude-acp`; analysis names interactive claude).
- `logger` only, no `console`; no `any`; warnings via `sanitizeLogArgs` where a path is logged.
- Wait budget: 2000 ms total, 200 ms interval (assumption, SessionStart only).

## Review Focus

- Transcript missing for whole wait: record `pending`, no marker, SessionStart still completes (tested in Task 2).
- Unreadable-but-present file (EACCES): must not abort SessionStart (Task 1 test).
- Other agent with missing path: unchanged `matched` (Task 2 test).

---

### Task 1: Bounded wait helper

**Files:**
- Modify: `src/agents/core/session/no-transcript-correlation.ts` (append after `transcriptExists`, ~line 38)
- Test: `src/agents/core/session/__tests__/no-transcript-correlation.test.ts` (create)

**Interfaces:**
- Produces:
```ts
export interface WaitForTranscriptOptions {
  timeoutMs?: number;   // default 2000
  intervalMs?: number;  // default 200
  sleep?: (ms: number) => Promise<void>; // injectable; default setTimeout-based
}
export async function waitForTranscript(path: string, options?: WaitForTranscriptOptions): Promise<boolean>
```

- [ ] **Step 1: Write failing tests** (real temp dir, injected `sleep`, no real delays):
  - `present`: file exists -> `true`, `sleep` called 0 times.
  - `missing`: never created, `timeoutMs: 600, intervalMs: 200` -> `false`, `sleep` called 3 times (sum of sleeps never exceeds timeout).
  - `appears late`: `sleep` mock writes the file on its 2nd call -> `true`, `sleep` called 2 times.
  - `unreadable`: `transcriptExists` throwing EACCES (mock `fs.accessSync` via `vi.mock('fs', ...)` dynamic-import pattern) -> `true` and no throw.
- [ ] **Step 2: Run** `npx vitest run src/agents/core/session/__tests__/no-transcript-correlation.test.ts`; expect FAIL (`waitForTranscript` not exported).
- [ ] **Step 3: Implement** `waitForTranscript`: check `transcriptExists` first, then loop sleeping `intervalMs` until elapsed sleep total reaches `timeoutMs` (count by summed intervals, not wall clock, so injected sleep is deterministic). Any error other than absence is `logger.debug`-logged and treated as "exists" (`true`).
- [ ] **Step 4: Run** the same command; expect PASS.

Test-first: yes — `waitForTranscript` returns false for a never-created file and true for one created during the wait.

### Task 2: Gate SessionStart correlation (fresh and re-entry)

**Files:**
- Modify: `src/cli/commands/hook.ts:974-979` (re-entry) and `:1050-1055` (fresh record); marker blocks at `:986` and `:1073` already key off the path/`agentSessionFile`.
- Test: `src/cli/commands/__tests__/hook.transcript-correlation.test.ts` (create, modelled on `hook.session-origin.test.ts`: `vi.mock` the sso modules, `await import('../hook.js')`, call `processEvent`)

**Interfaces:**
- Consumes: `waitForTranscript(path, options?)` (Task 1), imported dynamically inside the handler.

- [ ] **Step 1: Write failing tests** with `waitForTranscript` mocked via `vi.mock('@/agents/core/session/no-transcript-correlation.js', ...)` (partial, keep other exports):
  - claude + helper resolves `true` -> saved record has `correlation.status === 'matched'` and `agentSessionFile === transcript_path`.
  - claude + helper resolves `false` -> `status === 'pending'`, `agentSessionFile` undefined, `agentSessionId` kept, `logger.info` called and `logger.warn` NOT called, no ownership marker written. SessionEnd back-fill with a still-missing claude transcript calls `logger.warn`.
  - appears-late is covered by Task 1; here one case asserting the helper is called with a path and the default (short) budget.
  - non-claude agent (e.g. `codex`) + missing file -> `matched`, helper not called.
  - re-entry (live record, claude, helper `false`) -> status not set to `matched`, existing `agentSessionFile` untouched.
- [ ] **Step 2: Run** `npx vitest run src/cli/commands/__tests__/hook.transcript-correlation.test.ts`; expect FAIL.
- [ ] **Step 3: Implement** in `hook.ts`: before the re-entry correlation spread and before building the fresh `session`, compute `transcriptReady` = `true` unless `agentName === 'claude'` and `event.transcript_path` is set and not `isSharedTranscriptStore`, in which case `await waitForTranscript(event.transcript_path)`; on `false` `logger.info` (path via `sanitizeLogArgs`) that the transcript is not written yet and correlation stays pending until SessionEnd (the warning is raised at SessionEnd, in `recordLocatedTranscript`, only if the file is still missing). Use `transcriptReady ? 'matched' : 'pending'` for status and omit `agentSessionFile` (and the re-entry marker write) when false. Leave `runtimeCheckpoint` unchanged.
- [ ] **Step 4: Run** the test file plus `hook.session-origin.test.ts`; expect PASS.

Test-first: yes — claude SessionStart with a transcript that never appears yields `pending` and no `agentSessionFile`.

### Task 3: Gate SessionEnd back-fill

**Files:**
- Modify: `src/cli/commands/hook/session-record-updates.ts:46-50` (`recordLocatedTranscript`)
- Test: `src/cli/commands/hook/__tests__/session-record-updates.test.ts` (extend if present, else create)

- [ ] **Step 1: Write failing tests**: record `agentName: 'claude'`, no `agentSessionFile`, path missing -> record not saved/stays `pending`; path present -> saved `matched` with path; `agentName: 'codex'` + missing path -> still `matched` (unchanged).
- [ ] **Step 2: Run** the test file; expect FAIL.
- [ ] **Step 3: Implement**: for `record.agentName === 'claude'`, return early (debug log) unless `transcriptExists(transcriptPath)` (no wait; SessionEnd is already bounded). Import from `@/agents/core/session/no-transcript-correlation.js`.
- [ ] **Step 4: Run** the test file; expect PASS.

Test-first: yes — claude SessionEnd with a missing transcript leaves the record un-matched.

## Verification (negative constraints)

negative-constraints honored: headless `--task` and other agents untouched (Tasks 2/3 agent gate and tests); no new dependency (Task 1); no `git commit` text beyond header convention.

## Assumptions

- Wait budget 2000 ms / 200 ms at SessionStart; gate is `agentName === 'claude'` (excludes `claude-acp`).
- Unmatched-record recovery: SessionEnd back-fill matches `pending` records (it only skips when `agentSessionFile` is set, which stays unset). Gap, not fixed: between start and SessionEnd a `pending` record is skipped by `matched`-only consumers (`SessionSyncer.ts:212`, `delivery-budget.ts:89`), so mid-run delivery waits for SessionEnd. Stop/SessionEnd processing reads `event.transcript_path` directly, so metrics are unaffected.
- `runtimeCheckpoint.transcriptPath` stays set from the event path (independent of correlation).
- `ensure-session.ts` / `desktop-session.ts` creators and headless path not traced; not modified.
