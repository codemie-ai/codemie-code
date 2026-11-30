# EPMCDME-16981 uninstall verifies removal Implementation Plan

> For agentic workers: use superpowers:executing-plans. Steps use checkbox syntax.

**Goal:** `codemie uninstall <agent>` fails when a package of the agent's binary is left in the effective npm prefix, and never prints success for a no-op.

**Architecture:** `uninstallGlobal` returns `{ removed }` and stops logging success. A new uncached `getAllCommandMatches` in `processes.ts` lists all PATH matches. `classifyLeftovers` resolves them by realpath against the effective prefix packages dir. `BaseAgentAdapter.uninstall()` throws on leftovers. The CLI layer prints the single success line.

**Tech Stack:** TypeScript ESM (`@/` alias, `.js` imports), Vitest, `exec` from `src/utils/exec.ts`.

**Spec:** `docs/superpowers/tasks/2026-11-30-epmcdme-16981-uninstall-verify-removal/spec.md`

Commit per task using the repository's existing convention (Conventional Commits, ticket id in subject, subject <= 100 chars, scopes cli/agents/utils/tests, never `--no-verify`). Example: `fix(cli): EPMCDME-16981 verify uninstall actually removed the package`. No push, branch or PR.

Note: the final report must include the `npm run ci` result. Stage 7/10 owns running it; it is deliberately not a plan task.

## Global Constraints

- Tests mock `exec`/npm and `fs.realpath`; no real npm; platform-neutral (platform passed as a parameter).
- No shim-name list, no guessing `opencode2`; `getPathMatches()` unchanged; codemie-code and kimi overrides, framework branch, statusline untouched.
- Both sides of the path comparison go through `realpath` (macOS `/var` vs `/private/var`).
- Use `logger`, never `console.log` debug; specific error classes; `getCodemieOrGlobalNpmPrefix()` as is.
- Do not touch existing files in `evidence/` (see Task 5 for the one allowed, restored exception).

## Review Focus

- Broken symlink: realpath throws -> match is foreign + warn, nothing propagates (Task 2).
- Prefix itself is a symlink (`/var` vs `/private/var`): no false miss (Task 2).
- `npm ls` exit 1 with the package name in stdout means present (dependency-tree problem), not absent (Task 1).
- `which -a` exit 1 with empty output is "not found", not a failure to fall back from (Task 2).
- Neither prefix resolves: no throw, warn-only (Task 2).

---

### Task 0: RED first, AC1 test

**Files:**
- Test: `src/agents/core/__tests__/BaseAgentAdapter.test.ts` (new `describe('uninstall')`)

- [ ] **Step 1:** Write the AC1 test only: `AC1: only @opencode/cli in prefix: uninstall rejects, message names the leftover path and package '@opencode/cli' and contains an 'npm uninstall -g' hint`. Mock `exec` (`npm ls` exit 1 with empty stdout, `npm uninstall` exit 0, `which -a opencode` returning a shim path) and `fs/promises` realpath (shim resolves into `<prefix>/lib/node_modules/@opencode/cli/bin/opencode`, prefix resolves to itself). Do not mock `classifyLeftovers`. It needs the modules from Tasks 1-2 to exist, so write it against the planned import paths and the unchanged `uninstall()` call.
- [ ] **Step 2:** Run `npx vitest run src/agents/core/__tests__/BaseAgentAdapter.test.ts -t AC1` and confirm it is RED (the current `uninstall()` resolves). Keep it uncommitted until Task 3 turns it green; do not weaken it to make an earlier task pass.

Test-first: yes — AC1 test fails because the current `uninstall()` resolves although `@opencode/cli` remains.

### Task 1: `uninstallGlobal` returns `{ removed }`, no success log; adapt callers

**Files:**
- Modify: `src/utils/processes.ts:387-418` (uninstallGlobal); add a private presence check next to `listGlobal` (`:435`, which stays as is)
- Modify: `src/agents/plugins/codemie-code.plugin.ts:515-533`, `src/frameworks/plugins/codegraph.plugin.ts:~49-53` (ignore the result, keep their own logging)
- Test: `src/utils/__tests__/processes.test.ts:139-160`

**Interfaces:**
- Produces: `uninstallGlobal(packageName, options?): Promise<{ removed: boolean }>`. Presence is read from `npm list -g <prefix args> <pkg>` before the uninstall: exit 0 present; exit 1 and the package name not in stdout absent; exit 1 and the name IS in stdout (dependency-tree problems) present; exit >1 or throw -> `NpmError` via `parseNpmError`. `removed` equals "was present". `npm uninstall` still runs when absent.

- [ ] **Step 1: Failing tests** (replace the old success-log assertion at `:154`): `exit 0 -> { removed: true }, no logger.success`; `exit 1 with empty stdout -> { removed: false }, npm uninstall still runs`; `exit 1 with the package name in stdout -> { removed: true }`; `exit 2 -> NpmError`; `npm uninstall non-zero -> throws`.
- [ ] **Step 2: Run** `npx vitest run src/utils/__tests__/processes.test.ts` — expect FAIL.
- [ ] **Step 3: Implement** per Interfaces; drop `logger.success` (`:413`). Update `uninstallGlobal` mocks in `codemie-code-plugin.test.ts`, `codemie-code.config-isolation.test.ts`, `codemie-code-reasoning.test.ts`, `BaseAgentAdapter.test.ts:61` to resolve `{ removed: true }`.
- [ ] **Step 4: Run** the processes test and `npx vitest run src/agents/plugins` — expect PASS.
- [ ] **Step 5: Commit** (`fix(utils): EPMCDME-16981 report real removal from uninstallGlobal`).

Test-first: yes — `uninstallGlobal` resolves `{ removed: false }` with no success log when `npm ls` exits 1 without the name in stdout; the old test at processes.test.ts:154 fails first.

### Task 2: Fresh all-matches lookup with realpath classification

**Files:**
- Modify: `src/utils/processes.ts` (add after `getCommandMatches`, `:121`)
- Create: `src/utils/uninstall-leftovers.ts`
- Test: `src/utils/__tests__/processes.test.ts`, `src/utils/__tests__/uninstall-leftovers.test.ts`

**Interfaces:**
- Produces in `processes.ts`: `getAllCommandMatches(command: string, platform?: NodeJS.Platform): Promise<{ status: 'answered'; matches: string[]; degraded: boolean } | { status: 'unanswered' }>`. POSIX runs `which -a <cmd>`; exit 1 with empty output is "not found": `answered`, `matches: []` (as `getCommandMatches`). Fall back to plain `which <cmd>` (`degraded: true`) ONLY on an option error (usage / illegal option in stderr) or a throw. Both failing -> `unanswered`. Windows runs `where.exe $PATH:<cmd>` (lists all lines). Uncached; `getCommandMatches` unchanged.
- Produces in `uninstall-leftovers.ts`:
  - `interface LeftoverReport { leftBehind: { path: string; packageName?: string }[]; foreign: string[]; unverified: boolean }`
  - `classifyLeftovers(command: string, opts?: { platform?: NodeJS.Platform; prefix?: string | null }): Promise<LeftoverReport>`; `prefix` defaults to `await getCodemieOrGlobalNpmPrefix()`. Matches are deduplicated by realpath before classification.
  - `formatLeftoverHint(report: LeftoverReport, prefix: string | null, globalPrefix: boolean): string` — `npm uninstall -g [--prefix <prefix>] <package>`; generic form (leftover paths listed, `<package>` placeholder) when no package name.
- Rules: packages dir = `<prefix>/lib/node_modules` (POSIX) / `<prefix>/node_modules` (win32); `realpath` both match and packages dir; left behind iff the resolved match is inside the resolved packages dir; win32 no-symlink case: original path inside `getNpmBinDir(prefix, 'win32')` and resolved path stays inside the prefix. `packageName` = scope-aware segment after `node_modules/`. A `realpath` throw (broken symlink) -> foreign + `logger.warn`, no propagation. `prefix` null -> every match foreign, no throw. `unanswered` -> `unverified: true`.

- [ ] **Step 1: Failing tests** (mock `exec` and `fs/promises` realpath): `which -a exit 1 + empty output -> answered, []`; `which -a option error -> falls back to plain which, degraded`; `which -a throws and plain which throws -> unanswered`; `match resolving into <prefix>/lib/node_modules/@opencode/cli is left behind, packageName '@opencode/cli'`; `prefix /var/x vs match under /private/var/x/lib/node_modules is left behind`; `two PATH entries resolving to the same realpath are reported once`; `broken symlink: realpath rejects -> foreign, warn called, resolves`; `symlink into /opt/homebrew/Cellar under shared prefix is foreign (AC11)`; `win32: .cmd in bin dir without node_modules segment is left behind, packageName undefined`; `null prefix: all foreign, no throw`; `unanswered -> unverified`; hint tests (scoped name, global prefix without `--prefix`, generic).
- [ ] **Step 2: Run** `npx vitest run src/utils/__tests__/uninstall-leftovers.test.ts src/utils/__tests__/processes.test.ts` — expect FAIL.
- [ ] **Step 3: Implement** both modules per Interfaces.
- [ ] **Step 4: Run** same command — expect PASS.
- [ ] **Step 5: Commit** (`feat(utils): EPMCDME-16981 classify uninstall leftovers by realpath`).

Test-first: yes — `which -a` exit 1 with empty output yields `answered, []`, and a match resolving under `<prefix>/lib/node_modules/@opencode/cli` is left behind (modules do not exist yet).

### Task 3: `BaseAgentAdapter.uninstall()` verifies removal (Task 0 goes green)

**Files:**
- Modify: `src/agents/core/types.ts:854` (`AgentAdapter.uninstall(): Promise<void>` becomes `Promise<UninstallOutcome | void>`; define and export `UninstallOutcome` here)
- Modify: `src/agents/core/BaseAgentAdapter.ts:273-286`
- Modify: `src/agents/plugins/opencode/__tests__/opencode-acp.plugin.test.ts` (one inheritance test)
- Test: `src/agents/core/__tests__/BaseAgentAdapter.test.ts` (same `describe('uninstall')` as Task 0)

**Interfaces:**
- Consumes: `uninstallGlobal` (Task 1), `classifyLeftovers`, `formatLeftoverHint` (Task 2).
- Produces: `export interface UninstallOutcome { removed: boolean; foreign: string[] }`. After `uninstallGlobal(npmPackage)`, call `classifyLeftovers(effective cliCommand)`. Any `leftBehind` -> throw `CodeMieError` from `src/utils/errors.ts` (constructor `(message: string)`; `AgentInstallationError` is not used because its fixed text reads "Failed to install agent ..."). Message: "Failed to uninstall <name>: still present: <paths>. <hint>". `foreign` -> `logger.warn` naming each path. `unverified` -> `logger.warn('could not verify removal')`. Otherwise return the outcome. Existing `NpmError` wrapping stays.
- The `codemie-code` and `kimi` overrides are unchanged and keep returning void; the CLI prints success for them as before (kimi inherits the check through `super.uninstall()` but its own override still returns void).

- [ ] **Step 1: Add the remaining failing tests** next to the Task 0 test: `AC2 removed, nothing on PATH -> resolves {removed:true}, no success log` (does NOT mock `classifyLeftovers`; mocks only `exec`/realpath); `AC3 foreign opencode only -> resolves, warn names path`; `AC4 removed:false, nothing on PATH -> {removed:false}`; `AC10 removed:false + foreign -> {removed:false, foreign:[path]}`; `AC6 unanswered lookup -> warn, no throw`; in the opencode-acp test file exactly one: `inherits the base uninstall check (rejects on leftover)`.
- [ ] **Step 2: Run** `npx vitest run src/agents/core/__tests__/BaseAgentAdapter.test.ts` — expect FAIL (the Task 0 AC1 test is still RED).
- [ ] **Step 3: Implement** per Interfaces, using the adapter's effective `metadata.cliCommand` (honors `CODEMIE_OPENCODE_BIN`).
- [ ] **Step 4: Run** `npx vitest run src/agents` and `npx tsc --noEmit` — expect PASS, AC1 green, existing codemie-code and kimi tests unchanged (AC8).
- [ ] **Step 5: Commit** (`fix(agents): EPMCDME-16981 fail uninstall when package remains in prefix`), including the Task 0 test.

Test-first: yes — AC1: with only `@opencode/cli` left in the prefix, `uninstall()` must reject; written and seen RED in Task 0.

### Task 4: CLI layer prints the single success line

**Files:**
- Modify: `src/cli/commands/uninstall.ts:94-103` (agent branch only)
- Test: `src/cli/commands/__tests__/uninstall.test.ts` (create; mock `AgentRegistry`, `ora`, `process.exit`)

**Interfaces:**
- Consumes: `UninstallOutcome | void` from Task 3. Outcome absent (codemie-code/kimi override) or `removed: true` -> `spinner.succeed("<name> uninstalled successfully")`. `removed: false` with no foreign -> `spinner.stop()` plus a "`<name>` is not installed in the CodeMie prefix" notice, exit 0. `removed: false` with foreign -> "not found in the CodeMie prefix, found a foreign one: <path>", exit 0, no success line. A throw -> `spinner.fail`, rethrow into the existing outer catch (`uninstall.ts:148-174`), which prints `✗ Uninstallation failed: ...` and calls `process.exit(1)`. That is the mechanism the exit-code test asserts.

- [ ] **Step 1: Failing tests**: `AC2 removed:true -> succeed called once`; `void result (override) -> succeed called`; `AC4 removed:false -> succeed never called, not-installed notice`; `AC10 removed:false + foreign -> message contains the path, succeed never called, process.exit not called`; `AC9 uninstall rejects -> spinner.fail called, error text printed via console.error, process.exit called with 1` (spy on `process.exit` so it does not terminate the runner; run the command through commander `parseAsync`).
- [ ] **Step 2: Run** `npx vitest run src/cli/commands/__tests__/uninstall.test.ts` — expect FAIL.
- [ ] **Step 3: Implement** in the agent branch only; framework and statusline branches untouched.
- [ ] **Step 4: Run** same command, then `npx tsc --noEmit` — expect PASS.
- [ ] **Step 5: Commit** (`fix(cli): EPMCDME-16981 verify uninstall actually removed the package`).

Test-first: yes — with `removed: false` the CLI must not call `spinner.succeed` (it currently always does), and a rejected uninstall must end in `process.exit(1)`.

### Task 5: Re-run the reproduction (evidence, not a quality gate)

**Files:**
- Create: `evidence/repro-run-before.txt`, `evidence/repro-run-after.txt` (new files only)
- Temporarily overwritten, then restored: `evidence/repro-run.txt`

- [ ] **Step 1:** In `evidence/`, run `cp repro-run.txt repro-run-before.txt`.
- [ ] **Step 2:** Run `repro.sh` as documented in `reproduction-evidence.md`; save the new output as `repro-run-after.txt`.
- [ ] **Step 3:** Restore `repro-run.txt` from `repro-run-before.txt` (`cp repro-run-before.txt repro-run.txt`). No other existing evidence file is touched.
- [ ] **Step 4:** Expected after the fix: non-zero exit and a message listing the leftovers (path and `@opencode/cli`) with the manual removal hint. Record any deviation in the final report.

Test-first: no — evidence capture only, no code change.

---

## Self-review notes

- negative-constraints: honored. No shim-name list (Task 2 uses realpath only); no `@opencode/cli` removal (Task 3 error + hint only); framework, statusline, codemie-code and kimi overrides untouched (Tasks 1, 3 and 4 adapt callers and types only); `getPathMatches()` unchanged; no foreign removal (foreign only warns); `isInstalled()` and `codemie list` unchanged; existing evidence files untouched apart from the restored `repro-run.txt`.
- Coverage: AC1/AC9 Tasks 0, 3, 4; AC2-AC4 Tasks 3-4; AC5/AC6/AC11 Task 2; AC7 Tasks 1-2; AC8 Task 3; AC10 Tasks 3-4.
