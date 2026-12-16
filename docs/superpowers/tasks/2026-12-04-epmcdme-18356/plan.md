# EPMCDME-18356 Same-Version Incompatible Daemon on Consent Revoke — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `consent revoke` (and connect's consent refusal) never confirms a withdrawal while a daemon that cannot enforce the project-level "no" keeps running, even when that daemon reports the same CLI version.

**Architecture:** The daemon writes a consent protocol number into `proxy-daemon.json`. `isOlderDaemon` treats a missing or lower number as "older", the same way it already treats a missing `version`, so start, connect, hook cold start and the report all replace or flag that daemon. `applyRefusalWithoutDaemon` changes too: on an older daemon it stops the daemon, applies the refusal locally, starts the current daemon from the old daemon's state, and only then returns. When stop or restart fails, the error propagates.

**Tech Stack:** TypeScript ESM (`.js` imports, `@/` alias), Vitest, `logger` + `sanitizeLogArgs`, errors from `src/utils/errors.ts`.

## Global Constraints

- User-mandated order: Task 1 is a reproducing test that runs RED on unchanged production code, and its RED output is shown before any production edit.
- The repro uses the real `readState` / `isDaemonAlive` / `isOlderDaemon` path. Only daemon replacement (`stopDaemon`, `startFromState`) is mocked, so the test can observe it.
- Failures to stop or restart the daemon are never swallowed, and the revoke success line is not printed after one.
- Accepted side effect: post-#956 daemons that are already running also lack the marker, so they restart once.
- Commit per task using the repository's existing convention.

## Acceptance criteria

- A live daemon whose state has the CLI's own version and no consent protocol marker is classified as older by `isOlderDaemon`.
- A daemon started by this CLI writes the marker into `proxy-daemon.json`, and `isOlderDaemon` reports such a state as not older.
- `codemie proxy analytics consent revoke` against that daemon stops it, deletes the project's held governed sessions locally, starts the current daemon from the old state, and only then prints the success line.
- If stopping or restarting fails, revoke exits with an error and prints no success line. Connect's consent step reports `ok: false` with the reason.
- `start`, `connect` and hook cold start replace a same-version daemon that has no marker (via the shared check).

---

### Task 1: Reproduce — revoke trusts a same-version daemon without the marker

**Files:**
- Create: `src/cli/commands/proxy/__tests__/consent-revoke-incompatible-daemon.test.ts`

**Interfaces:**
- Produces: the regression test that Tasks 2–3 turn GREEN.

Test-first: yes — on current code, revoke against a live daemon whose state has `version === getCurrentCliVersion()` and no `consentProtocol` prints success, keeps the held session, and never calls `stopDaemon` / `startFromState`.

- [ ] **Step 1: Write the test.** Copy the temp-home scaffolding from `analytics-consent-command.test.ts:12-71`: the paths mock, the `project-root`, `hook-identity` and `inquirer` mocks, `writeStoredDestination`, the console spies and the cleanup. Copy `seedHeld` from `:93`. Add `getCodemieHome: () => tempDir` to the `@/utils/paths.js` mock so `DEFAULT_STATE_FILE` (`daemon-manager.ts:68`) lands in the temp home. Do **not** mock `readState`, `isDaemonAlive` or `isOlderDaemon`. Mock `../daemon-manager.js` via `importOriginal`, overriding only `stopDaemon`: a `vi.fn` that deletes `join(tempDir,'proxy-daemon.json')`. Mock `../otlp-cold-start.js` via `importOriginal`, overriding only `startFromState`: a `vi.fn` that resolves to the state it was given plus `consentProtocol: 1`.

  To seed the daemon, write the state with the real `writeState`: `{ pid: process.pid, startedAt: daemonStartedAt(), port: 1, url: 'http://127.0.0.1:1', profile: 'default', gatewayKey: 'codemie-proxy', targetUrl: 'https://api.example.com', provider: 'ai-run-sso', version: await getCurrentCliVersion() }`. Because the pid is the test process, `isDaemonAlive` returns true for real.

  Cases:
  1. `held = seedHeld('held-1','Proj-A',id)`, then `run(['consent','revoke'])`. Expect: `stopDaemon` called once; `startFromState` called with `(expect.objectContaining({ version }), 1)`; `stopDaemon.mock.invocationCallOrder[0] < startFromState.mock.invocationCallOrder[0]`; `await held()` is `false`; the success line ("Consent withdrawn") printed; `process.exitCode` 0.
  2. Same seed, but `startFromState` rejects with `new Error('spawn failed')`. Expect: no "Consent withdrawn" in the output; `process.exitCode` non-zero; the answer is still `no`.
- [ ] **Step 2: Run** `npx vitest run src/cli/commands/proxy/__tests__/consent-revoke-incompatible-daemon.test.ts`. Expected: FAIL. Case 1 fails because `stopDaemon` is never called and the held session still exists. Case 2 fails because the success line is printed. Capture this RED output for the caller before touching production code.

### Task 2: Consent protocol marker in daemon state and the shared compatibility check

**Files:**
- Modify: `src/cli/commands/proxy/daemon-manager.ts:26-52` (`DaemonState`), `:349-361` (`isOlderDaemon` + doc comment)
- Modify: `src/bin/proxy-daemon.ts:276-294` (state write)
- Modify: `docs/ARCHITECTURE-PROXY.md` (~1175-1190, older-daemon replacement paragraph)
- Test: `src/cli/commands/proxy/__tests__/daemon-manager.test.ts:1088-1112`; `daemon-status-contract.test.ts` if it pins the field set

**Interfaces:**
- Produces: `export const DAEMON_CONSENT_PROTOCOL = 1` and `DaemonState.consentProtocol?: number` (comment: "Consent protocol the daemon enforces; absent in state files from older daemons"). `isOlderDaemon(state: Pick<DaemonState, 'version' | 'consentProtocol'>): Promise<boolean>`.

Test-first: yes — `isOlderDaemon({ version: own })` with no `consentProtocol` returns `true`; `{ version: own, consentProtocol: 0 }` returns `true`; `{ version: own, consentProtocol: DAEMON_CONSENT_PROTOCOL }` returns `false`.

- [ ] **Step 1:** Extend the `isOlderDaemon` table (`daemon-manager.test.ts:1088-1112`) with the three rows above. Add `consentProtocol: DAEMON_CONSENT_PROTOCOL` to the existing rows so their semver expectations stay unchanged (row `['0.17.0','0.17.0',false]` at `:1094` keeps `false` only with the marker). Run it and confirm FAIL.
- [ ] **Step 2:** Add the constant and the field. In `isOlderDaemon`, after the `version === undefined` line, add: a `consentProtocol` that is not a number, or is below `DAEMON_CONSENT_PROTOCOL`, means older. Leave the semver rules untouched. In `proxy-daemon.ts`, add `consentProtocol: DAEMON_CONSENT_PROTOCOL` next to `version` in the `persistState` call (import it from the existing `daemon-manager.js` import). Update the contract test if it lists fields. Add one sentence to ARCHITECTURE-PROXY.md: a daemon whose state lacks the consent protocol marker, or has a lower one, counts as older even at the same version.
- [ ] **Step 3:** Run `daemon-manager.test.ts` and the contract test and confirm PASS. Run the Task 1 test: it still fails (the held session is now deleted, but no stop/restart happens). That is expected.

### Task 3: Replace an incompatible daemon before confirming a refusal

**Files:**
- Modify: `src/cli/commands/proxy/connect-consent.ts:57-109` (`daemonRefusalStep`, `applyRefusalWithoutDaemon` + doc comments)
- Test: `src/cli/commands/proxy/__tests__/connect-consent.test.ts:126-141`, `analytics-consent-command.test.ts:262-272`, the Task 1 file

**Interfaces:**
- Consumes: `isOlderDaemon` (Task 2), `stopDaemon` / `readState` / `isDaemonAlive` (`daemon-manager.ts`), `startFromState(state: RestartableState, port: number)` and `isRestartableState` (`otlp-cold-start.ts:43,65`), `ToolExecutionError('proxy-daemon', reason)`.
- Produces: `applyRefusalWithoutDaemon(key): Promise<void>`, which now **throws** when an incompatible daemon cannot be replaced. Callers are unchanged: `refuseConsent` lets the error reach `withErrorHandling`, so no success line; `recordConnectConsent` already turns a throw into `{ ok: false, error }`.

Test-first: yes — with an older daemon alive (existing mocks), revoke and connect's "no" call `stopDaemon` and then `startFromState(state, state.port)`, delete the held session, and print no `codemie proxy restart` hint. When `startFromState` rejects, the error propagates.

- [ ] **Step 1:** Rewrite the two existing "older daemon → restart hint" cases (`connect-consent.test.ts:126-141`, `analytics-consent-command.test.ts:262-272`) to expect the replacement. In each file, mock `stopDaemon` and `startFromState` the way Task 1 does, give the mocked state `targetUrl` and `provider`, and add one rejection case. In `connect-consent.test.ts` the rejection case expects `{ ok: false }`. Run them and confirm FAIL.
- [ ] **Step 2:** Have `daemonRefusalStep` return the state together with the step. Inside `withDaemonLock`, when the step is `older`:
  1. `await stopDaemon()`, then re-read the state. If a daemon is still alive, throw `ToolExecutionError('proxy-daemon', 'the running proxy daemon could not be stopped, so the withdrawal is not enforced yet')`.
  2. Run `applyRefusals(...)` as today.
  3. If `isRestartableState(state)`, run `await startFromState(state, state.port)` (dynamic import, matching the module's lazy-load pattern) and wrap a failure in `ToolExecutionError('proxy-daemon', 'the refusal was applied but the proxy daemon did not start again: <message>; run codemie proxy start')`. Otherwise, print a yellow `renderHint` saying the daemon was stopped, with the command `codemie proxy start`.

  Delete the old "older CLI" restart hint. Restructure the `try/catch` so best-effort `logger.debug` swallowing covers only the `none` path (no daemon). Errors on the `older` path, including a daemon-lock timeout, propagate. Update the doc comments at `:57-60` and `:82-88`.
- [ ] **Step 3:** Run `connect-consent.test.ts`, `analytics-consent-command.test.ts` and the Task 1 file. Expected: all PASS. Task 1 is now GREEN.

---

## Self-review notes

- negative-constraints:
  - "runs the REAL isOlderDaemon, not a mock" → Task 1 mocks only `stopDaemon` / `startFromState`.
  - "show RED before any production change" → Task 1 Step 2.
  - "do not swallow failures silently / no unconditional success" → Task 3 Step 2 (errors propagate on the `older` path) and the Task 1 / Task 3 rejection cases.
  - No task violates these constraints.
- Out of scope: exposing the marker in `/health`. The requirements make it optional, and the state file is the only thing `isOlderDaemon` reads.
- The other `isOlderDaemon` callers (`start.ts:82,96`, `connect-orchestrator.ts:615`, `otlp-cold-start.ts:134`, `analytics-project-report.ts:194`, `session-lines.ts:67`) pass a full `DaemonState` and inherit the new rule with no edit. Their tests mock `isOlderDaemon`, so they are unaffected.
