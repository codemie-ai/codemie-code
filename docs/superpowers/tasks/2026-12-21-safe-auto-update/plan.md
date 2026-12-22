# Safe CodeMie Update Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Updates install into `~/.codemie/versions/<v>` behind the global package. The global package becomes a stable entry that hands off to the active version. A detached, locked, retried installer replaces `npm install -g --force` on every update path.

**Architecture:** A `node:`-only `bin/handoff.js` reads an active-version pointer and imports the version folder in the same process. `src/utils/install-identity.ts` answers "which CodeMie is this" for every caller. `src/utils/self-update/*` holds the pointer, lock, failure state, installer and prune. Spec: `spec.md` in this folder.

**Tech Stack:** Node >= 20 ESM, TypeScript, Vitest, npm CLI.

## Global Constraints

- ES modules, `.js` import extensions, `@/` alias, `exec()`/`spawnDetached` from `src/utils/exec.ts`/`src/utils/processes.ts`, `logger` (never `console.log` debug), `getCodemiePath()` for every `~/.codemie` path, atomic writes (`writeAtomically`).
- `bin/handoff.js` and the static imports of every `bin/*.js` stub: `node:` built-ins only.
- The identity value is never passed through an env var. It travels in-process on `globalThis[Symbol.for('codemie.install-identity')]`.
- Pointer: `interface ActiveVersion { schema: 1; version: string; globalDir: string; installedOver: string; previous?: string }`. An unknown schema counts as no pointer. The folder is always `<versionsRoot>/<version>`, and `version` must be a valid semver segment.
- Install limit: 15 min. Rename retry: up to 60 s with backoff. Retries: 3, then the 24 h check comes back.
- `CODEMIE_AUTO_UPDATE` and `CODEMIE_UPDATE_CHECK_INTERVAL` keep their meaning.
- Commit per task using the repository's existing convention.

---

### Task 1: Active-version pointer and versions paths

**Files:**
- Create: `src/utils/self-update/active-version.ts`
- Test: `src/utils/self-update/__tests__/active-version.test.ts`

**Interfaces:**
- Produces: `versionsRoot(): string` (`getCodemiePath('versions')`), `pointerPath(): string`, `isValidVersionSegment(v: string): boolean`, `readActiveVersion(): Promise<ActiveVersion | null>`, `writeActiveVersion(p: ActiveVersion): Promise<void>` (atomic), `clearActiveVersion(): Promise<void>`, `versionDir(v: string): string`.

Test-first: yes. The failing tests cover four cases: a write followed by a read round-trips the pointer; a pointer with `schema: 2`, malformed JSON or `version: "../x"` reads as `null`; `versionDir` ignores any `dir` field in the file; the write is atomic, so no partial file is visible.

- [ ] Write the tests against a temporary `CODEMIE_HOME`. Run `npx vitest run src/utils/self-update/__tests__/active-version.test.ts` and expect FAIL (module missing).
- [ ] Implement the module, then rerun and expect PASS.

### Task 2: Install-identity module

**Files:**
- Create: `src/utils/install-identity.ts`
- Test: `src/utils/__tests__/install-identity.test.ts`

**Interfaces:**
- Consumes: `versionDir` (Task 1).
- Produces:
```ts
export interface InstallIdentity { stableEntry: string; globalRoot: string; codeRoot: string; version: string; invokedAs: string }
export const INSTALL_IDENTITY_KEY: unique symbol; // Symbol.for('codemie.install-identity')
export function installIdentity(): InstallIdentity;
export function stableEntry(): string;  // <globalRoot>/bin/codemie.js
export function codeRoot(): string;     // the folder whose code is running
export function activeVersion(): string;
```

Test-first: yes. The failing tests check two things. With the global symbol set, every getter returns the handed-off values. With it unset, they fall back to the package root of the module's own file, with `stableEntry === codeRoot/bin/codemie.js`.

- [ ] Write the tests. Run them and expect FAIL.
- [ ] Implement it. Read the symbol once, and use the fallback from `import.meta.url` plus `../../package.json`. Rerun and expect PASS.

### Task 3: `bin/handoff.js` and the bin stubs

**Files:**
- Create: `bin/handoff.js`
- Modify: `bin/codemie.js:8-11` (static `../dist` imports become dynamic imports after the hand-off)
- Modify: every other `package.json` `bin` entry under `bin/` (`codemie-*.js`, `proxy-daemon.js`, `agent-executor.js`, `codemie-mcp-proxy.js`). Each calls `await handoff('<name>')` first, and its `../dist` imports become dynamic.
- Test: `tests/integration/handoff.test.ts`

**Interfaces:**
- Produces: `export async function handoff(name: string): Promise<boolean>`. It returns `true` when it imported the version folder, which means the stub must stop. It sets `INSTALL_IDENTITY_KEY` before `import()`.
- The lease file is `versions/<v>/.leases/<pid>`, written before the import and removed on `exit`.

Test-first: yes. The failing tests run against a temporary home with a fake version folder. Each condition from spec Approach › Hand-off makes `handoff` fall back to the global copy when it fails:
- `globalDir` mismatch
- Connect marker `codemie-connect.json` beside the global package
- uid 0
- folder missing `bin/<name>.js` or `package.json`
- `installedOver` differs from the global package version
- unknown schema
- symbol already set (re-entry guard)

On the happy path, `handoff` imports the folder's `bin/<name>.js`, sets the symbol and writes a lease. When the name is missing in the active folder, it imports `<folder>/bin/codemie.js` with `invokedAs = name`.

- [ ] Write the tests. Import `bin/handoff.js` directly, with no build. Run `npx vitest run tests/integration/handoff.test.ts` and expect FAIL.
- [ ] Implement `handoff.js` with `node:fs`, `node:path` and `node:url` only. The pointer path mirrors `getCodemieHome()` (`src/utils/paths.ts:397`).
  - Elevated means `process.geteuid?.() === 0`.
  - The ownership check is folder `stat.uid === process.geteuid()`.
  - On Windows (no `geteuid`), both checks are skipped.
- [ ] Convert the stubs. In `bin/codemie.js`, when `invokedAs !== 'codemie'`, print the replacement via `resolveAgentReplacement` or "command not available in version X", then exit 1. Rerun and expect PASS.

### Task 4: Move "which CodeMie is this" callers to install identity

**Files:**
- Modify: `src/cli/commands/proxy/connectors/hook-runtime.ts:14-16` (`cliEntryScript` → `stableEntry()`)
- Modify: `src/cli/commands/shared/analytics-collection/analytics-delivery-lines.ts:132-149` (`ownInstallDir` → `installIdentity().globalRoot`)
- Modify: `src/utils/cli-updater.ts:47-76` (`getCurrentCliVersion` → `activeVersion()`; `isCodemieConnectInstall` checks the marker beside `globalRoot`)
- Modify: `src/cli/commands/proxy/connect-orchestrator.ts:747-752` and `src/utils/active-cli.ts` (`findOlderCliOnPath`/`verifyActiveCli`: a PATH `codemie` that resolves to `globalRoot` counts as current, and other installs are compared against `activeVersion()`)
- Modify: `src/cli/commands/proxy/daemon-process.ts:20-22` (`daemonEntry` → `<globalRoot>/bin/proxy-daemon.js`)
- Modify: `src/utils/orca-plugin/bundled.ts:6` (`PACKAGE_ROOT` → `codeRoot()`)
- Modify: `src/utils/hook-command.ts:90-102`, `src/cli/commands/analytics/sync/scheduler/generators.ts:97-104` (use `stableEntry()` instead of `argv[1]`)
- Test: the existing `__tests__` files beside each module

**Interfaces:**
- Consumes: Task 2 getters.

Test-first: yes. The failing tests set the identity symbol with `codeRoot` = a version folder and `globalRoot` = the global dir, then assert:
- `cliEntryScript()`, `daemonEntry()`, the hook-command and the generator paths point into `globalRoot`
- `ownInstallDir()` equals `globalRoot`
- `verifyActiveCli` does not report "stale" for the PATH shim of `globalRoot` when the global version < active version
- `isCodemieConnectInstall` reads the marker beside `globalRoot`

- [ ] Add one failing case per caller to its existing test file. Run them and expect FAIL.
- [ ] Repoint each caller and leave all other logic alone. Rerun and expect PASS.

### Task 5: Heartbeat-and-PID update lock

**Files:**
- Create: `src/utils/self-update/update-lock.ts` (replaces `acquireUpdateLock` and `UPDATE_LOCK_STALE_MS`, `src/utils/cli-updater.ts:40-42,116-151`)
- Modify: `src/utils/cli-updater.ts:116-151,473-475` (use the new lock; release only with its own token)
- Test: `src/utils/self-update/__tests__/update-lock.test.ts`

**Interfaces:**
- Produces: `acquireUpdateLock(): Promise<UpdateLock | null>`, where `UpdateLock { token: string; release(): Promise<void>; startHeartbeat(): () => void }`; `readLockHolder(): Promise<{ pid: number; token: string; heartbeatAt: number } | null>`; `isLockLive(holder): boolean`; `waitForLockRelease(onWait: () => void): Promise<void>` (polls holder liveness).

Test-first: yes. The failing tests cover four cases:
- A lock whose PID is alive and whose heartbeat is fresh is not reclaimed, even when it is older than 10 min.
- A dead PID or a heartbeat older than 3 intervals is reclaimed.
- `release()` with a foreign token leaves the file in place.
- `waitForLockRelease` resolves when the holder dies.

- [ ] Write the tests. Run them and expect FAIL.
- [ ] Implement it: an O_EXCL file holding `{pid, token, heartbeatAt}`, a heartbeat that refreshes the mtime every 30 s, and no fixed-age rule. Rerun and expect PASS.

### Task 6: Update failure state

**Files:**
- Create: `src/utils/self-update/update-state.ts` (file `getCodemiePath('versions','update-state.json')`)
- Test: `src/utils/self-update/__tests__/update-state.test.ts`

**Interfaces:**
- Produces: `UpdateState { target: string; attempts: number; startedAt: number; lastReason?: string; noticeShownFor?: string }`, `readUpdateState()`, `recordAttemptStart(target)` (stores `attempts+1` and `startedAt`), `recordFailure(reason)`, `clearUpdateState()`, `pendingTarget(state, lockHeld: boolean): string | null` (the target while `attempts < 4`, meaning first try + 3 retries), `shouldShowNotice(state): boolean`, `markNoticeShown(target)`.

Test-first: yes. The failing tests check three things:
- `recordAttemptStart` increments the count before any result, so a killed attempt still counts.
- `pendingTarget` returns null after 3 failed retries.
- `shouldShowNotice` is true once per target.

- [ ] Write the tests. Run them and expect FAIL. Implement the module, then rerun and expect PASS.

### Task 7: Installer core (staging, verify, rename, pointer, Orca)

**Files:**
- Create: `src/utils/self-update/installer.ts`
- Modify: `src/utils/processes.ts:337` (`installGlobal` options gain `cwd`, `env` and `windowsHide`, and the `--prefix` form without `-g` is exposed as `installToPrefix(pkg, version, prefix, opts)`)
- Test: `src/utils/self-update/__tests__/installer.test.ts`

**Interfaces:**
- Consumes: Tasks 1, 5, 6; `syncAfterInstall` from `src/utils/orca-plugin/offer.ts`; `prune` (Task 8, called last).
- Produces: `runInstall(target: string, opts: { foreground: boolean; onProgress?: (line: string) => void }): Promise<InstallResult>`, where `InstallResult = { ok: true; version: string } | { ok: false; reason: string; skipped?: 'lock-held' | 'not-writable' }`; `canWriteGlobalPackage(): Promise<boolean>`; env flag `CODEMIE_VERSIONED_INSTALL=1`.

Test-first: yes. The failing tests mock `exec` and use a temporary versions root:
- npm runs with `cwd = versionsRoot`, `--prefix <versions>/.staging-<pid>-<rand>`, no `--ignore-scripts`, the env flag, `windowsHide: true` and a 900000 ms timeout.
- A verify failure (version mismatch, missing entry, keytar not loadable, opencode binary not resolvable) deletes staging and leaves the pointer alone.
- The rename retries EPERM/EBUSY for up to 60 s.
- An existing complete target is reused, and an incomplete one is moved aside.
- The pointer is written as `{schema:1, version, globalDir, installedOver, previous}` before the Orca sync. An Orca throw still returns `ok: true`.
- Staging folders of dead owners are swept under the lock.
- A non-writable global package returns `skipped: 'not-writable'` without npm.

- [ ] Write the tests. Run them and expect FAIL.
- [ ] Implement steps 1-5 of spec Approach › Installer in order, plus `recordAttemptStart` before npm and `clearUpdateState` on success.
  - The verify step loads keytar via `createRequire(<staging>/node_modules/...)` in a child `node -e`.
  - It resolves the opencode platform binary from the staging tree.
  - Rerun and expect PASS.

### Task 8: Prune by install order, with leases

**Files:**
- Create: `src/utils/self-update/prune.ts`
- Test: `src/utils/self-update/__tests__/prune.test.ts`

**Interfaces:**
- Consumes: `readActiveVersion` (Task 1), the daemon state reader used by `isOlderDaemon` (`src/cli/commands/proxy/daemon-process.ts`).
- Produces: `pruneVersions(): Promise<void>`. It never throws, and it logs failures with `logger.debug`.

Test-first: yes. The failing tests check four rules:
- The active and `previous` folders survive, even when a lower semver than another folder.
- A folder with a lease whose PID is alive survives, and a dead-PID lease does not protect it.
- A folder whose version matches the running daemon's state survives.
- An `rm` error is swallowed.

- [ ] Write the tests. Run them and expect FAIL. Implement it, then rerun and expect PASS.

### Task 9: postinstall drops the pointer on a hand install

**Files:**
- Modify: `scripts/postinstall.mjs:48-75`
- Test: `tests/integration/postinstall.test.ts`

Test-first: yes. The failing tests run the script with a temporary `CODEMIE_HOME` and a stub `npm` on PATH:
- With `npm_config_global=true`, the pointer is deleted, also when the global version equals `installedOver`.
- With `CODEMIE_VERSIONED_INSTALL=1` and no global flag, the pointer stays, the shell rc stays untouched and the Orca sync is not called.

- [ ] Write the tests. Run them and expect FAIL.
- [ ] Add the pointer delete to the global branch (`node:` only, same home rule as Task 3). Make `CODEMIE_VERSIONED_INSTALL=1` exit before the Orca and PATH steps. Rerun and expect PASS.

### Task 10: Automatic path starts a detached installer and drops the relaunch

**Files:**
- Create: `src/utils/self-update/installer-main.ts` (the detached process entry: `runInstall(target, {foreground:false})`, then `recordFailure` on error)
- Modify: `src/utils/cli-updater.ts:389-475` (`checkAndPromptForUpdate`)
- Modify: `bin/codemie.js:96-112` (remove `relaunch` and `updated`, keep `consumeRelaunchMarker`)
- Modify: `bin/relaunch.js` (delete `relaunch()`, and add a comment that `consumeRelaunchMarker` goes after the release following this one)
- Modify: `docs/COMMANDS.md:1759-1807`, `docs/CONFIGURATION.md:215-216`
- Delete: `tests/integration/cli-startup-update-relaunch.test.ts`, `tests/integration/codemie-bin-relaunch-contract.test.ts`
- Modify: `tests/integration/relaunch.test.ts` (marker-only cases)
- Test: `src/utils/__tests__/cli-updater.test.ts`

**Interfaces:**
- Consumes: Tasks 5-7.
- Produces: `checkAndPromptForUpdate(): Promise<void>`. It no longer returns a boolean.

Test-first: yes. The failing tests check four behaviours:
- With a due check and a newer version, it calls `spawnDetached(process.execPath, [<codeRoot>/dist/utils/self-update/installer-main.js, target], {windowsHide:true})` and returns without awaiting the install.
- With a pending target in the state, it skips `npm view`. If the lock is held, it starts nothing.
- The check time is saved only on success or after 3 failed retries.
- The failure notice with the `codemie doctor` hint prints once per target.

The "update available" prompt path (`CODEMIE_AUTO_UPDATE=false`) runs `runInstall(target,{foreground:true})` instead of `updateCli` and `process.exit(0)`.

- [ ] Write and adjust the tests. Run them and expect FAIL.
- [ ] Implement the changes, delete `updateCli`'s in-place install, and update the docs ("installs in the background; the next command uses it"). Rerun and expect PASS.

### Task 11: Manual paths use the installer in the foreground

**Files:**
- Modify: `src/cli/commands/self-update.ts:62`
- Modify: `src/cli/commands/update.ts:255-275` (only the built-in agent's CodeMie package branch)
- Test: `src/cli/commands/__tests__/self-update.test.ts`, `src/cli/commands/__tests__/update.test.ts`

**Interfaces:**
- Consumes: `runInstall`, `readLockHolder`, `waitForLockRelease`.

Test-first: yes. The failing tests check three behaviours:
- `self-update` with a live lock holder prints "An update is already installing…", waits, then reports the result.
- Progress lines are forwarded.
- `codemie update` for the built-in agent calls `runInstall` and never `installGlobal('@codemieai/code', {force:true})`.

- [ ] Write the tests. Run them and expect FAIL. Implement the changes, then rerun and expect PASS.

### Task 12: Doctor reports failed updates and missing shims

**Files:**
- Create: `src/cli/commands/doctor/checks/SelfUpdateCheck.ts`
- Modify: `src/cli/commands/doctor/checks/index.ts`, `src/cli/commands/doctor/index.ts:10-23`
- Test: `src/cli/commands/doctor/checks/__tests__/doctor-checks.test.ts`

**Interfaces:**
- Consumes: `readUpdateState`, `readActiveVersion`, `installIdentity`.

Test-first: yes. The failing tests check three outputs:
- A state with `lastReason` yields a warn row with the target version and the reason.
- An active version whose `package.json` `bin` has a name with no file in `<globalRoot>/bin` yields a row with the hint `npm install -g @codemieai/code`.
- With no state and no gap, the check passes.

- [ ] Write the tests. Run them and expect FAIL. Implement the check, then rerun and expect PASS. Do not add an "install in progress, skip hook checks" branch anywhere.

---

## Spec coverage notes

- `plan_notes` from the architecture review:
  - Hand-off before the static dist imports: Task 3.
  - Keep `consumeRelaunchMarker` for one release: Task 10.
  - `windowsHide`: Tasks 7 and 10.
  - npm cwd = versions root: Task 7.
- Negative constraints:
  - Identity is never an env var: Tasks 2 and 3.
  - Stubs statically import no `dist`: Task 3.
  - Never prune by semver or prune the active, previous or leased folders, and a prune failure never fails the install: Task 8.
  - Lock staleness never comes from a fixed age, and only the owner releases the lock: Task 5.
  - No `--ignore-scripts`: Task 7.
  - The `--prefix` run never deletes the pointer: Task 9.
  - An Orca failure never rolls back the install: Task 7.
  - Hook writers never pin a version folder: Task 4.
  - No hook-file migration, no new PATH shims, no change to what's-new or to third-party agent updates, and no re-sending of old events: no task touches them.
  - Doctor never hides real breakage during an install: Task 12.
  - No command waits for an install and reruns: Task 10.
