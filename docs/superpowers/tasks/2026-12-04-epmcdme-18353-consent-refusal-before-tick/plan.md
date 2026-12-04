# Consent "no" Applied Before the Command Returns (EPMCDME-18353) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The command that stores a consent "no" stops the held sessions of that project and deletes their held data before it returns, whatever daemon runs, so a grant before the next proxy tick releases none of them.

**Architecture:** A second walk in `consent-refusal.ts`, `refuseProject`, shares the selection of the daemon's pass, is given the refused project, writes the stop outside every lock, deletes under the session's forward lock with one deadline for the whole walk, and returns one outcome per session. One function in `connect-consent.ts`, `refuseConsent`, stores the "no" and runs that walk; `consent revoke` and the connect consent step call it and print from its report. The daemon's pass (`applyRefusals`) is unchanged.

**Tech Stack:** TypeScript, vitest (`unit` project), real files under a temp `CODEMIE_HOME`.

**Spec:** `docs/superpowers/tasks/2026-12-04-epmcdme-18353-consent-refusal-before-tick/spec.md`

Prefixes: `PROXY/` = `src/cli/commands/proxy/`, `SPOOL/` = `src/providers/plugins/sso/proxy/plugins/otlp-spool/`, `EVID/` = `src/agents/core/evidence/`. Commit per task using the repository's existing convention. Targeted run: `npx vitest run --project unit --maxWorkers=2 <test file>`. The live re-run of the ticket's steps and the PR text (AC10) belong to the flow's later stages.

## Global Constraints

- The stop takes no forward lock and no daemon lock; a stop that is not recorded deletes nothing.
- Session files are deleted only under the forward lock; a busy lock leaves them and does not fail the command.
- The walk reads neither the answers file nor the daemon's state; only the older-daemon hint reads the state.
- `applyRefusals` (signature, lenient listing, `withSessionLock`, returned count) and the selection rules `SPOOL/consent-refusal.ts:43-68` do not change; its existing tests are not edited.
- Not touched: `EVID/project-consent.ts` and its readers, `grantConsent` and its output, what `resend` does for a session that is not stopped, `isOlderDaemon`, anything of EPMCDME-18356.
- The "no" is written before the walk and stays recorded whatever the walk returns.
- Tests go into the three existing test files; no new harness, dependency or test mechanism.
- Comments say what the code does now, without history.

## Review Focus

1. A segment session with a busy lock: the lock is taken in the segment's scope — Task 2, test b.
2. The project given as `'  WORK '` matches a record's `Work` — Task 2, test a.
3. One session both at the root and in owner-pending: one result, the worst outcome — Task 2, test f.
4. A daemon state that cannot be read: the report is unchanged — Task 3, last test.
5. An empty or missing spool: `[]`, and the command prints only today's lines — Task 2, test e; `PROXY/__tests__/connect-consent.test.ts:87` stays green unedited.

---

### Task 1: One function takes the forward lock

**Files:** Create `SPOOL/forward-lock.ts`; modify `SPOOL/tick-processor.ts:263`, `SPOOL/hold-release.ts:151`.

**Produces:** `acquireForwardLock(sessionId: string, options: PidLockOptions): Promise<PidLock | null>`.

Test-first: no — a refactor with no behaviour change; `SPOOL/__tests__/tick-processor.test.ts`, `hold-release.test.ts` and `work-consent-publication.test.ts` stay green.

- [ ] **Step 1:** Create the module below and call it at both sites with their present options (`{ mode: 'try' }`; `{ mode: 'wait', budgetMs: LOCK_BUDGET_MS }`); drop imports left unused. It is its own module because tests replace `statusFile` through a `spool-paths.js` mock: a helper inside `spool-paths.ts` would lock under the real spool root.

```ts
import { acquirePidLock, type PidLock, type PidLockOptions } from '@/utils/pid-lock.js';
import { statusFile } from './spool-paths.js';

/** The cross-process lock of one session in the current spool scope (the root, or a segment entered with `withSpoolSegment`). */
export function acquireForwardLock(sessionId: string, options: PidLockOptions): Promise<PidLock | null> {
  return acquirePidLock(`${statusFile(sessionId)}.forward.lock`, options);
}
```

### Task 2: The command's walk, `refuseProject`

**Files:** Modify `SPOOL/consent-refusal.ts`, the comment at `SPOOL/tick-processor.ts:224-228`; test `SPOOL/__tests__/consent-refusal.test.ts`.

**Consumes:** `acquireForwardLock` (Task 1). **Produces:**

```ts
export type RefusalOutcome = 'deleted' | 'files_left' | 'not_stopped';
export interface RefusalResult { sessionId: string; outcome: RefusalOutcome }
export interface ProjectRefusalOptions extends RefusalOptions { lockWaitMs?: number }
export const REFUSAL_LOCK_WAIT_MS = 5_000;
/** `undefined`: a listing failed, the walk did not run to its end. Never throws. */
export async function refuseProject(identity: EvidenceIdentity, project: string, options?: ProjectRefusalOptions): Promise<RefusalResult[] | undefined>;
```

Test-first: yes — `refuseProject` does not exist; a new `describe('refuseProject')` on the file's `setup()` fails on import.

- [ ] **Step 1: Write the tests**
  - a. Seeds of the test at `:122`, `writeNotice(keyOf('held-root'), 'work_consent_required', 'held-root')`, the stored answer a yes (`agree()`). `refuseProject(identity, '  WORK ', { segment })` returns `deleted` for `held-root`, `held-seg`, `held-pend` and nothing else; each stop reason is `consent_revoked`; their files are gone; the untouched set is byte-identical; then `releaseHeldSessions(identity, { segment })` returns no entry for any of the three.
  - b. The test holds `acquireForwardLock` of `held-root` and, inside `withSpoolSegment(segment, …)`, of `held-seg`. With `lockWaitMs: 50` both are `files_left`, files present, `isStopped` true. After `agree()`, `releaseHeldSessions` answers `stopped` for both and neither record has a `consent_ref`.
  - c. `../forward-lock.js` mocked to return `null` and record its options: two held sessions get the same `deadlineMs`.
  - d. `writeStop` mocked to reject: `[{ sessionId: 'held-root', outcome: 'not_stopped' }]`, files present, `isStopped` false.
  - e. A file where `spoolRoot()` should be a directory: `undefined`. No spool root at all: `[]`.
  - f. `both` held at the root and in owner-pending: exactly one result for it, `deleted`.
- [ ] **Step 2:** Run the file; the new tests fail, the existing ones pass.
- [ ] **Step 3: Implement.** `refuseListed` (`:71-90`) and `refusePending` (`:93-115`) keep their selection and take the listing and the per-session action as parameters; `applyRefusals` passes today's. `refuseProject` passes `new Set([projectKey(project)])`, `listSessionIdsStrict`, a `readdir` where only `ENOENT` is empty, and this action:
  1. `writeStop(key, 'consent_revoked', sessionId)` with no lock; a rejection is `not_stopped` and ends the session's handling.
  2. Spool session: `acquireForwardLock(sessionId, { mode: 'wait', budgetMs: lockWaitMs, deadlineMs })`, `deadlineMs = Date.now() + (options.lockWaitMs ?? REFUSAL_LOCK_WAIT_MS)` computed once at the walk's start. `null` is `files_left`. Else `withSessionLock(sessionId, () => deleteSession(sessionId))`, released in `finally`: `deleted`, a throw is `files_left`.
  3. Owner-pending batch: `unlink(path)` without a lock: `deleted`; a failure other than `ENOENT` is `files_left`.

  One result per session id, the worst kept (`not_stopped`, then `files_left`, then `deleted`). A selection error skips the session as today; a listing error makes the whole result `undefined`. Rewrite the header comment `:17-24` and `tick-processor.ts:224-228`: the command that stores a "no" applies it; the daemon's pass repeats it each tick while the "no" stands.
- [ ] **Step 4:** Run the file; all pass.

### Task 3: One function stores the "no" and applies it; the output follows the walk

**Files:** Modify `PROXY/connect-consent.ts:57-65,82-125`, `PROXY/analytics-consent-command.ts:20,124-132,160-162`; tests `PROXY/__tests__/connect-consent.test.ts`, `PROXY/__tests__/analytics-consent-command.test.ts`.

**Consumes:** `refuseProject` (Task 2). **Produces:**

```ts
export type RefusalReport = 'stopped' | 'files_left' | 'not_stopped';
/** Stores the "no" for `key`, then stops and deletes what it refuses. Throws only when the answer cannot be written. */
export async function refuseConsent(key: AnswerKey): Promise<RefusalReport>;
```

Test-first: yes — the two deferral tests are rewritten and fail: with a daemon alive the held file is still there.

- [ ] **Step 1: Write the tests.** Both `seedHeld` helpers also call `writeNotice(key, 'work_consent_required', sessionId)`.
  - `connect-consent.test.ts:114` becomes "with a daemon alive a no stops and deletes the held sessions before it returns": `ok` true, answer `no`, `held()` false, `stopReason(key)` is `consent_revoked`.
  - `analytics-consent-command.test.ts:252` becomes the same for `revoke`: exit 0, answer `no`, `held()` false.
  - New, daemon alive: `consent revoke`, `consent grant --yes`, `resend --yes` in a row: the output has `Nothing to resend`, `held()` false, `isStopped(key)` true.
  - New, `refuseProject` mocked, in both files. `files_left`: exit 0 / `ok` true, the output has `stopped; its held data is removed on the proxy's next pass or expires within 24 hours`, and for `revoke` the `Consent withdrawn` line. `not_stopped` and `undefined`: exit 1 / `ok` false, no `Consent withdrawn`, the output has ``not stopped yet: run `codemie proxy analytics consent revoke` again before granting consent``, answer still `no`.
  - New: `daemon.readState` rejects: exit 0, `held()` false.
- [ ] **Step 2:** Run both files; the rewritten and new tests fail.
- [ ] **Step 3: Implement.**
  - `daemonRefusalStep` becomes `olderDaemonAlive(): Promise<boolean>` (state present, alive, `isOlderDaemon`; `false` on any error).
  - `applyRefusalWithoutDaemon` becomes the module's own `applyRefusal(key: AnswerKey): Promise<RefusalReport>`: `refusalSegment(key)`, then `refuseProject({ owner_hash, api_identity }, key.project, segment ? { segment } : {})` through the present dynamic import. No `withDaemonLock`, no state read before the walk. It prints one yellow line per session that is not `deleted`, the id through `sanitizeDisplayText` — `  <id>: ` plus the spec's sentence for `files_left` or for `not_stopped` (the command from `REVOKE_COMMAND`) — and `  Held sessions of this project: ` plus the `not_stopped` sentence when the walk returned `undefined` or threw. Report: `not_stopped` for that or for any such session, else `files_left` for any, else `stopped`. Then the `codemie proxy restart` hint when `olderDaemonAlive()`.
  - `refuseConsent`: `writeAnswer(key, 'no')`, then `applyRefusal(key)`. The local one in `analytics-consent-command.ts:124-132` is deleted and this one imported.
  - `recordConnectConsent`: the "no" branch calls `refuseConsent(key)`, then `printStoredNoLine()`, and on `not_stopped` returns `{ label: WORK_CONSENT_LABEL, ok: false, error: 'held sessions were not stopped' }`; the yes branch keeps its own `writeAnswer`.
  - `revokeConsent` `:160-162`: on `not_stopped` set `process.exitCode = 1` and print neither closing line; otherwise as today.
  - Doc comments at `connect-consent.ts:57-60,82-88,111-115` say the command applies the "no" itself.
- [ ] **Step 4:** Run both files; all pass.

### Task 4: Documentation

**Files:** Modify `docs/PROXY-AND-ANALYTICS.md:105`, `docs/COMMANDS.md:2027`.

Test-first: no — prose only.

- [ ] **Step 1:** Both places say: a revoke stops the sessions the proxy already holds for consent and deletes their held data before the command returns; a session begun since the proxy's last pass is not stopped by it; a busy session is stopped and its held data goes on the proxy's next pass or within 24 hours; a session that could not be stopped makes the command exit non-zero and ask for a second run before any grant.
