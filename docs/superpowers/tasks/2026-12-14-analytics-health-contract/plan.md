# Analytics-Health Contract Implementation Plan

> **For agentic workers:** steps use checkbox (`- [ ]`) syntax. Commit per task using the repository's existing convention.

**Goal:** `codemie analytics health --json` prints one versioned, secret-free health result per session; local sync is graded once and shown identically by the command, `codemie doctor` and `analytics sync status`.

**Architecture:** A contract module owns the closed vocabulary, fix table and serialiser. Pure graders (`gradeLiveness`, `gradeDelivery`, local `grade.ts`) return contract levels; doctor renders from them (mapping `unknown`→`info` only when drawing). A composer takes `{collection, env, cwd, sessionId, connector}` as parameters, filled only by the commander action, and runs under one ~7 s deadline.

**Tech Stack:** TypeScript, commander, Vitest 4.x (co-located `__tests__`, injected deps).

**Spec:** `docs/superpowers/tasks/2026-12-14-analytics-health-contract/spec.md` (Contract shape, vocabulary and AC1–AC9 are normative; not repeated here).

## Global Constraints

- `schema: 1`; level order error > warn > unknown > ok; top-level level = worst signal.
- `reason` outside the per-signal union serialises as `other`; `fix` only from the fixed reason table, `command` a literal `codemie …`.
- Stale = last sent run older than `period` (from sync settings, 24 h) + `GRACE_MS` = 1 h.
- Overall deadline `HEALTH_DEADLINE_MS = 7000`; scheduler exec timeout on this path below it (e.g. 3000, as `windows.ts:114`).
- Exit 0 whenever a result prints; never a stack trace.

## Review Focus

- Foreign pid answering on the proxy port → proxy `error`/`foreign_process`, not `ok` (Task 3).
- `systemctl --user` with no bus → job `unknown`/`unchecked`, not `error` (Task 4).
- Fresh install before first scheduled time → `unknown`/`not_run_yet`, not warn (Task 4).
- No `CODEMIE_SESSION_ID` in env → `scope: machine`, never silently `session` (Task 6).
- Owner probe hanging past the deadline → `otel-delivery` `unknown`/`timeout`, process still exits (Task 7).

---

### Task 1: Contract module

**Files:** Create `src/cli/commands/analytics/health/contract.ts`; Test `src/cli/commands/analytics/health/__tests__/contract.test.ts`

**Interfaces — Produces:**
- `type Level = 'ok'|'warn'|'error'|'unknown'`; `type SignalName = 'proxy'|'otel-delivery'|'local-sync'`
- `PROXY_REASONS`, `DELIVERY_REASONS_CONTRACT`, `LOCAL_SYNC_REASONS`, `TOP_REASONS` as `as const` arrays (values from spec "Closed vocabulary"; delivery reuses the six `DeliveryReason` codes, `delivery-health.ts:13-19`)
- `interface Fix { text: string; command?: string }`; `interface Grade { level: Level; reason: string; fix?: Fix }`
- `interface SignalResult extends Grade { signal: SignalName; target?: 'webhook'|'git' }`
- `interface HealthResult { schema: 1; scope: 'session'|'machine'; mode: 'otel'|'local'|'none'; state: 'collected'|'not-collected'|'held'; level; reason; fix?; signals: SignalResult[] }`
- `FIX_TABLE: Record<string, Fix>` keyed by reason (mutable registry; Task 3 adds `work_consent_required`); `HOOKS_FIX: Record<ConnectorId, Fix>` keyed by the closed connector set; `fixFor(reason: string, connector?: ConnectorId): Fix | undefined` — `hooks_not_installed` looks up `HOOKS_FIX[connector]` (absent when no connector), every other reason `FIX_TABLE[reason]`; `worstLevel(levels: Level[]): Level`; `serializeHealth(r: HealthResult, connector?: ConnectorId): HealthResult` (closes `reason` per signal to `other`, replaces `fix` by `fixFor(reason, connector)`, drops unknown fields).

- [ ] **Step 1:** Tests: `worstLevel(['ok','unknown','warn'])==='warn'`, `worstLevel([])==='ok'`; `serializeHealth` turns proxy reason `'ECONNREFUSED 127.0.0.1:4000'` into `'other'`, replaces a `fix.command` of `'open https://x/login'` with the table entry (or drops it), and keeps every vocabulary word; `fixFor('hooks_not_installed','claude')` and `fixFor('hooks_not_installed','copilot')` differ, `fixFor('hooks_not_installed')` is undefined.
- [ ] **Step 2:** Run `npx vitest run src/cli/commands/analytics/health/__tests__/contract.test.ts` → FAIL (module missing).
- [ ] **Step 3:** Implement. `FIX_TABLE` reuses literals already rendered by doctor for the same condition (proxy restart `compose.ts:156-208`, delivery `DELIVERY_REASONS[*].command`, sync install/run hints in `local-lines.ts`). `HOOKS_FIX` holds one literal per connector, the `codemie proxy connect --<connector>` command `analytics-status.ts:70` renders (built once per closed connector id, never from runtime input). `collection_disabled`, `project_excluded`, `not_configured`: no entry (`fix` absent). `work_consent_required` is added in Task 3.
- [ ] **Step 4:** Re-run → PASS.

Test-first: yes — `serializeHealth` maps free text and URL-bearing commands to `other` / table fixes.

### Task 2: Collection `kind`, resolver `launch`, one mode table

**Files:** Modify `shared/analytics-collection/types.ts:65` (add `kind`), `backend.ts`, `local.ts:27-31` (`isLocalCollection` reads `kind`, WeakSet removed), `resolve.ts:24-33`; Test `shared/analytics-collection/__tests__/resolve.test.ts` (update :153-165).

**Interfaces — Produces:** `AnalyticsCollection.kind: 'backend'|'local'`; `resolveCollection()` result gains `launch: 'session-proxy'|'none'|null` (signature unchanged, still reads `process.env`); `collectionMode(kind, launch): 'otel'|'local'|'none'` in `resolve.ts` (session-proxy→otel, none→none, null+backend→otel, null+local→local).

- [ ] **Step 1:** Tests: the four `collectionMode` rows; a local machine with a session-proxy launch resolves `launch:'session-proxy'`, `kind` preserved, `isLocalCollection` follows `kind`.
- [ ] **Step 2:** Run `npx vitest run src/cli/commands/shared/analytics-collection` → FAIL.
- [ ] **Step 3:** Implement; switch `analytics-command.ts:300-301` and `compose.ts:197` local detection to `collectionMode` where they decide mode.
- [ ] **Step 4:** Re-run plus `src/cli/commands/proxy` tests → PASS.

Test-first: yes — `collectionMode` table and launch on a local-folder machine.

### Task 3: Extract `gradeLiveness` / `gradeDelivery`; `WORK_CONSENT_FIX`

**Files:** Modify `proxy/doctor/compose.ts:156-208`, `proxy/doctor/delivery-sections.ts:45-48,134-151`, `proxy/session-state.ts:85-88`, `analytics/health/contract.ts` (`FIX_TABLE` entry); Create `proxy/doctor/graders.ts`; Test `proxy/__tests__/graders.test.ts`, existing `doctor-compose.test.ts`, `session-state.test.ts:41`, `analytics-status.test.ts:340`, `contract.test.ts`.

**Interfaces — Consumes:** `Fix`, `Grade`, `FIX_TABLE` (Task 1). **Produces:** `gradeLiveness(contact: {reply, expectedPid, watcherUnhealthy, outdated}): Grade` (shallow check only; foreign/missing pid → `error`/`foreign_process`); `gradeDelivery(health: DeliveryHealth): Grade` (healthy→ok; unhealthy→error if the reason has a command else warn; unknown→unknown); `export const WORK_CONSENT_FIX: Fix` in `session-state.ts`, imported by `HOLD_REASONS`.

- [ ] **Step 1:** Tests: `gradeDelivery` for healthy, each of the six reasons, unknown (first direct test of the old `verdict()` rule); `gradeLiveness` for ok, no answer→`down`, 401→`unauthorized`, foreign pid→`error`/`foreign_process`, older daemon→`warn`/`outdated`; doctor output for unknown delivery still renders `info`; `fixFor('work_consent_required')` equals `WORK_CONSENT_FIX`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Move the rules into `graders.ts`; `verdict()` and `contactDaemon` render from them, mapping `unknown`→`info` at draw time. `collectDeliveryHealth` is untouched. Export `WORK_CONSENT_FIX`, then add `FIX_TABLE.work_consent_required = WORK_CONSENT_FIX` in `contract.ts`.
- [ ] **Step 4:** Run `npx vitest run src/cli/commands/proxy src/cli/commands/analytics/health` → PASS, existing doctor expectations unchanged.

Test-first: yes — foreign pid grades `error`; unknown delivery grades `unknown` and renders `info`.

### Task 4: Local sync grader `analytics/sync/grade.ts`

**Files:** Create `analytics/sync/grade.ts`; Modify `analytics/sync/status.ts:205-218` (extract `keptPresence(deps, raw): Promise<'present'|'absent'|'unknown'>` returning data), scheduler query path `analytics/sync/scheduler/index.ts:254-276` (exec timeout; report "could not ask" distinctly); Test `analytics/sync/__tests__/grade.test.ts`.

**Interfaces — Produces:**
- `GRACE_MS = 3_600_000`
- `firstDueAfter(at: string /* settings.at HH:MM local */, installedAt: Date): Date` — the first local `at` strictly after `installedAt`. `installedAt` is the sync settings file's mtime (`stat` of the settings path; the sync code stores no install time, and install/re-install rewrites that file). The caller passes `firstDue = firstDueAfter(settings.at, installedAt) + GRACE_MS`; unreadable mtime → `firstDue` undefined → a target with no run is `unknown`/`not_run_yet`.
- `gradeTarget({lastRun, now, period, firstDue}): Grade` — sent ≤ period+grace → ok; older → warn `stale`; skip → warn `skipped`; fail (incl. partial `fail export … (sent …)`, `run-sync.ts:267`) → error `failed`; none before `firstDue` → unknown `not_run_yet`, after → warn `stale`.
- `gradeJob({settings, jobState, keptPresence}): Grade | null` — no settings on local machine → error `not_installed`; definite disabled/absent (confirmed by `exists()`) → error `disabled`/`not_installed`; kept by refused uninstall → error `refused`; query failed/timed out → unknown `unchecked`; enabled → null.
- `period` read from sync settings (24 h for the daily `settings.at`).

- [ ] **Step 1:** Tests for every row above with fixed `now`, including the partial-send log line and the no-bus `systemctl` throw; `firstDueAfter('18:00', 2026-12-14T09:00 local)` → same day 18:00, `firstDueAfter('08:00', 2026-12-14T09:00 local)` → 2026-12-15 08:00.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement as pure functions over data; no I/O in `grade.ts` (the mtime `stat` lives with the callers' deps, Tasks 5 and 7).
- [ ] **Step 4:** Run `npx vitest run src/cli/commands/analytics/sync` → PASS.

Test-first: yes — partial send is `error`; query failure is `unknown`/`unchecked`; pre-first-run is `not_run_yet`.

### Task 5: Doctor and `sync status` grade from `grade.ts`

**Files:** Modify `shared/analytics-collection/local-lines.ts:128,171`, `analytics/sync/status.ts:184-225`; Test `local-lines.test.ts:165`, `doctor-compose.test.ts:454`, `analytics-command.test.ts:289`, `status.test.ts`.

**Interfaces — Consumes:** `gradeTarget`, `gradeJob`, `keptPresence`, `firstDueAfter` (Task 4).

- [ ] **Step 1:** Update tests: failed last run → doctor row `error` (was `warn`) and `ProxyCheck` failing; `sync status` text prints the same level word per target; `printTargets` grades git from `parseLastRun` (not `parseLastFailure`).
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** `jobRows`/`deliveryRows` and `printTargets`/`printNotInstalled` render from the graders (unknown→`info` in doctor). Add a settings-mtime read to `StatusDeps` for `firstDue`. Text only; no JSON for `sync status`.
- [ ] **Step 4:** Run the four suites → PASS.

Test-first: yes — failed run is `error` in both doctor and `sync status`.

### Task 6: Session state (scope, not-collected, held)

**Files:** Create `analytics/health/session.ts`; Test `analytics/health/__tests__/session.test.ts`.

**Interfaces — Produces:** `sessionCollectionState({mode, env, cwd, sessionId, connector}, deps): Promise<{scope, state, reason, fix?}>`.
- `scope = sessionId ? 'session' : 'machine'`.
- `mode:'none'` → not-collected `collection_disabled`; connector (`CODEMIE_AGENT`) disabled / project excluded for `cwd` / hooks not installed → not-collected with that reason (`analytics-status.ts:102/152`, `copilot-analytics-preferences.ts:197`); at machine scope not-collected only when no connected connector collects for the folder.
- Stop markers read via `recordKey(api, ownerHash(env.CODEMIE_SESSION_ANALYTICS_OWNER), sessionId)` (`record-store.ts:84`); a missing marker or owner is skipped, consent store still answers.
- Personal-subscription funding + no project consent for `cwd` → held `work_consent_required`, fix `WORK_CONSENT_FIX`.

- [ ] **Step 1:** Tests: no session id → `machine`; jwt off → not-collected; excluded project; hooks missing; held with consent fix; marker unreadable → falls back to consent store.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement with injected deps. **Step 4:** Run → PASS.

Test-first: yes — missing `CODEMIE_SESSION_ID` yields `scope: machine`.

### Task 7: Composer, deadline, `codemie analytics health --json`

**Files:** Create `analytics/health/compose.ts`, `analytics/health/command.ts`; Modify `analytics/index.ts:124` (register next to sync); Test `analytics/health/__tests__/compose.test.ts`, `command.test.ts`.

**Interfaces — Consumes:** Tasks 1–6. **Produces:** `composeHealth(input: {collection, env, cwd, sessionId, connector}, deps, deadlineMs = HEALTH_DEADLINE_MS): Promise<HealthResult>`.
- Signals by mode: otel → `proxy` (session-proxy launch probes `/health` at `CODEMIE_SESSION_ANALYTICS_URL`, else the daemon) + `otel-delivery` from `collectDeliveryHealth` (session-proxy: first check the CodeMieProxy analytics write path; if it does not reach the shared spool, `unknown`/`unchecked`); local → one `local-sync` per configured target plus job grade; not-collected → none.
- Each signal raced against the deadline; unfinished → `unknown`/`timeout`. Held level = worse of `warn` and signals.
- Command action fills inputs from `process.env`/`process.cwd()`, prints `JSON.stringify(serializeHealth(r, connector), null, 2)`, flushes stdout, then `process.exit(0)`; any thrown error still prints an `unknown` result. No `--session` flag.

- [ ] **Step 1:** Tests: AC2 grid; local AC3/AC4 via stubbed graders' inputs; a stalled delivery stub resolves within deadline with `timeout`; AC7 — stub deps returning gateway key, intake key, webhook URL, git remote with credentials, backend `detail`, unknown hold code and a `storedLoginUrl` command; assert the JSON contains none of them and every `reason`/`fix` is in the vocabulary/table; command exits 0 with parseable JSON.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS.

Test-first: yes — secret-bearing stubs produce output with only vocabulary words; stalled signal reports `timeout`.

### Task 8: Contract documentation and help pointers

**Files:** Create `docs/ANALYTICS-HEALTH.md`; Modify `docs/PROXY-AND-ANALYTICS.md`, `docs/ANALYTICS-SYNC.md` (link), `--help` of `proxy status --json` (`proxy/index.ts:324`), `proxy analytics status --json` (`analytics-command.ts:313`), `proxy doctor --json` (`proxy/doctor/command.ts:77`).

- [ ] **Step 1:** Document shape, per-signal vocabulary, fix table, level order, scope, deadline, and the three evolution rules from AC9; add one-line pointers in the three help texts and two docs.

Test-first: no — documentation and help text only.

---

## Coverage notes

- Plan notes: grader in `analytics/sync/grade.ts` with data inputs and `keptPresence` extracted → Task 4; `printTargets` reads `parseLastRun` → Task 5; `WORK_CONSENT_FIX` → Task 3; `period` from settings + named grace → Task 4; partial-send test → Task 4.
- Negative constraints: NG1 no floor/band change — no task touches another repo. NG2 OTEL decision and 5 s probe unchanged — Task 3 moves grading only, Task 7 wraps with a 7 s deadline and never shortens the probe. NG3 no auto-fix — command is read-only; `fix.text` never run. NG4 no `sync status` JSON / no `--session` — Tasks 5 and 7. AC5 not-collected carries no error level — Task 6/7. AC7 no secrets / backend text — Tasks 1 and 7.
