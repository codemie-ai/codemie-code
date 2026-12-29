# Spec: codemie uninstall must verify removal (EPMCDME-16981)

Status: proposal. Open questions O1-O3 are decided by the user (see Decisions).

## Problem

`codemie uninstall opencode` prints success even when the OpenCode in the CodeMie npm prefix is `@opencode/cli` (V2). Uninstall is name-based (`metadata.npmPackage = 'opencode-ai'`, `opencode.plugin.ts:166`) while "installed" is binary-based (`commandExists`, `opencode.plugin.ts:599`). npm exits 0 for a package that is not installed (`processes.ts` `uninstallGlobal` ~:387), so a no-op is reported as success. The package and its shims stay and `codemie list` still shows it installed. `npm ls -g opencode-ai` exits 1 before and after, so a name-based `listGlobal` post-check cannot catch it (reproduction-evidence.md). Distinct from EPMCDME-16978 (V2 support).

## Proposed behavior

1. After `BaseAgentAdapter.uninstall()` removes the package, it does a fresh lookup of all PATH matches for the agent's effective `cliCommand` (`which -a` / `where`). Each match is classified as "left behind" or foreign by this narrow rule (not "anywhere under the prefix root", which would count Homebrew binaries under `/opt/homebrew` as ours):
   - left behind: the match's `realpath` lies inside the npm packages directory of the effective prefix (`<prefix>/lib/node_modules` on POSIX, `<prefix>/node_modules` on Windows);
   - or, Windows without symlinks: the original path is in `getNpmBinDir(prefix)` and its realpath does not leave the prefix;
   - everything else, including a symlink into Homebrew Cellar, is foreign.
   No hand-written shim-name list; `opencode2`-style names are not guessed. Anything left behind fails the uninstall (AC1, AC9).
2. Foreign matches: uninstall logs a warning naming the location and still succeeds (AC3, AC11).
3. Effective prefix = the prefix the uninstall really ran against: `getCodemieNpmPrefix() ?? getGlobalNpmPrefix()`, which is exactly the existing `getCodemieOrGlobalNpmPrefix()` (`npm-prefix.ts:168`); use it as is. A null CodeMie prefix (dev checkout / npm link) and a shared prefix (`getNpmPrefixArgs()` is `[]`) take one branch, with the global prefix as the effective one and the same narrow rule above. If neither prefix resolves (null), classification is impossible: no throw, every match is treated as foreign (warn-only).
4. The fresh lookup is a new uncached function in `processes.ts`; `getPathMatches()` (memoized, ~:320) is not changed. Building block: `getCommandMatches` (`processes.ts:95`) is uncached and returns all stdout lines, but runs plain `which <cmd>` (first match only on most systems) and returns unresolved paths. Needed: an all-matches mode (`which -a` on POSIX; `where.exe` already lists all) and the `realpath` step. Implement as a separate function or an optional parameter defaulting to current behavior; existing callers stay unchanged. Fallback: if `which -a` is unsupported or fails (non-zero exit with an option error, or throw), retry plain `which <cmd>` and use its first match. What degrades: only the first PATH match is seen, so a leftover shadowed by an earlier foreign binary can be missed and the result is the weaker "warn or succeed". If both fail the lookup is `unanswered` and uninstall warns that removal could not be verified, without failing.
5. Hint package name: derived from the realpath of a left-behind match, the segment after `node_modules/`, scope-aware (`@opencode/cli`, not `@opencode`). Where there is no symlink to resolve (Windows without symlinks) the realpath yields no `node_modules` segment, and the hint is generic (`npm uninstall -g --prefix <prefix> <package>` with the leftover path listed); no package name is guessed.
6. No-op honesty: `uninstallGlobal` no longer logs success. It returns `{ removed: boolean }`, with `removed` determined via `listGlobal` BEFORE the uninstall. Exit code 1 from `npm ls -g` is read as "package not present" (`removed: false`), not as an error; exit code above 1 or a throw is an error. An unconfirmed removal (post-check finds a left-behind match) is an exception from `BaseAgentAdapter.uninstall()`. Only the CLI layer (`commands/uninstall.ts`) prints the single success line. With `removed: false` and nothing left, the CLI prints a "not installed" notice, exit 0, no success line. With `removed: false` and a foreign binary on PATH, the CLI prints "not found in the CodeMie prefix, found a foreign one: <path>", exit 0, no success line (AC10). Callers to adapt: `codemie-code.plugin.ts` override (~:528), codegraph (framework branch), kimi path (via `super.uninstall()`), and `processes.test.ts:154`, which asserts the old logging contract.
7. The check lives in `BaseAgentAdapter.uninstall()`, so every agent that uses the base uninstall gets it. `codemie-code` overrides `uninstall()` without `super.uninstall()` and does not get the check (see Risks).

## Acceptance criteria

- AC1: With only `@opencode/cli` installed in the prefix, `opencode` uninstall (default `opencode-ai` removal) does not report success; the error names the remaining package/binary paths. (First failing test.)
- AC2: Package fully removed and nothing on PATH: success, one success message (printed by the CLI layer only).
- AC3: Something removed, nothing left behind, foreign `opencode` still on PATH: success plus a warning naming the foreign location.
- AC4: Package not present (`removed: false`), nothing on PATH: no "uninstalled successfully" at the npm or CLI layer; "not installed" notice, exit 0.
- AC5: Effective prefix is `getCodemieOrGlobalNpmPrefix()`. Null CodeMie prefix (dev checkout / npm link) and shared prefix behave identically, using the narrow rule of item 1: a match whose realpath is inside `<prefix>/lib/node_modules` (POSIX) or `<prefix>/node_modules` (Windows) fails as in AC1; anything else only warns. Neither prefix resolvable: no throw, all matches foreign, warn-only.
- AC6: Verification uses a fresh uncached all-matches lookup with realpath, not `getPathMatches()`; `getPathMatches()` is unchanged. If `which -a` is unsupported/fails, plain `which` first match is used; both failing yields a "could not verify" warning, not a failure.
- AC7: Tests mock `exec`/npm (no real npm), run platform-neutral, cover Windows `.cmd` paths and the Windows no-symlink rule via a platform parameter; `processes.test.ts:154` is updated to the new contract (`uninstallGlobal` returns `{ removed }`, no success log; `npm ls` exit 1 means not present).
- AC8: Existing codemie-code and kimi uninstall tests still pass; exactly one new test proves `opencode-acp` inherits the base check.
- AC9: In the AC1 scenario the command exits non-zero, the spinner shows fail, and the error lists what remains plus a hint with the manual removal command (`npm uninstall -g --prefix <prefix> <package>`, omitting `--prefix` when the prefix is global); the package name comes from the realpath (scope-aware), and is omitted (generic hint) when it cannot be derived.
- AC10: `removed: false` plus a foreign binary on PATH: no "uninstalled successfully"; message "not found in the CodeMie prefix, found a foreign one: <path>"; exit code 0.
- AC11: A symlink in the effective prefix's bin dir whose realpath is outside its `node_modules` (e.g. Homebrew Cellar under a shared `/opt/homebrew` prefix) is foreign: warning, success, not "left behind".

## Decisions

- Verify by realpath classification of fresh `which -a`/`where` matches over a hand-written shim-name list or `listGlobal(metadata.npmPackage)`, which cannot see `@opencode/cli`.
- "Left behind" means realpath inside the prefix's npm packages directory (plus the Windows no-symlink bin-dir case), over "anywhere under the prefix root" or the bin dir, which would misclassify Homebrew/Cellar binaries in a shared prefix.
- Effective prefix is `getCodemieOrGlobalNpmPrefix()` with one branch for null-CodeMie and shared prefix, over a warn-only branch for a null prefix.
- Hint package name derived from the realpath, over guessing names (generic hint where it cannot be derived).
- `which -a` failure falls back to plain `which` first match over failing the uninstall.
- `npm ls -g` exit 1 means "package not present" over an error.
- Fail when a left-behind match remains, over warn-only (the codemie-code precedent, `codemie-code.plugin.ts:528`), because the user asked to remove it and "success" is the reported bug.
- Foreign PATH install warns and succeeds, over failing, since CodeMie cannot remove what it did not install.
- `removed: false` with a foreign binary exits 0 with a "found a foreign one" message and no success line, over failing or a silent success.
- Check lives in `BaseAgentAdapter.uninstall()` over per-plugin overrides.
- codemie-code override stays untouched; kimi inherits the base check through `super.uninstall()` (kimi, kimi-acp covered by a regression test).
- `uninstallGlobal` returns `{ removed }` and the CLI layer prints the single success line, over logging success at the npm layer.
- New uncached function in `processes.ts` over changing `getPathMatches()`.
- OpenCode removing both `opencode-ai` and `@opencode/cli` is out of scope (stays with EPMCDME-16978); the error names the leftover package and gives the manual removal command — user, answers AR-2
- Framework (codegraph) branch of `uninstall.ts` is out of scope; no verification added there — user
- opencode-acp inherits the base check with no plugin change, covered by exactly one test — user

## Non-goals

- No OpenCode V2 install/detect/run support, and no removal of `@opencode/cli` by `codemie uninstall opencode` (EPMCDME-16978).
- No verification added to the framework (codegraph) branch of `uninstall.ts`.
- No changes to `codemie-code` or kimi `uninstall()` overrides.
- No removal of foreign (not in the effective prefix's packages dir) installs.
- No change to install flow, `codemie list`, `isInstalled()` semantics, or `getPathMatches()`.
- No real-npm or Windows-runner tests; real `@opencode/cli` bin names are unverified and not assumed.
- Statusline branch of `uninstall.ts` untouched.

## Risks

- Base check widens behavior to every agent using the base uninstall, including kimi/kimi-acp and opencode-acp; mitigated by AC8.
- Residual: `codemie-code` overrides `uninstall()` without `super.uninstall()`, so it does not get the check and keeps the false-success risk.
- Side effect: the no-op logic change in `processes.ts` partially fixes codegraph's success message (no npm-layer success line when nothing was removed), though codegraph gets no leftover verification.
- Windows resolved paths (`.cmd`/`.ps1`, no symlinks) are unverified; tested only via platform-parameter fixtures, and the hint is generic there.
- `which -a` fallback to first match can miss a leftover shadowed by an earlier foreign binary.
- `CODEMIE_OPENCODE_BIN` overrides `cliCommand`; the check uses the effective value.
- Residual: with a null CodeMie prefix or shared prefix, a user's own npm-global package of the same name in the same packages dir is still "left behind" (it is indistinguishable from ours there); Homebrew/Cellar binaries are no longer flagged (AC11).
- `uninstallGlobal` signature change touches codemie-code and codegraph callers and their mocks.
