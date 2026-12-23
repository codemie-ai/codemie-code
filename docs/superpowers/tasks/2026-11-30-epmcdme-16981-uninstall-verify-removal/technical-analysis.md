# Technical Research

**Task**: uninstall opencode npm BaseAgentAdapter (EPMCDME-16981)
**Generated**: 2026-11-30
**Research path**: filesystem

---

## 1. Original Context

EPMCDME-16981 (Bug, Major): "codemie uninstall reports success without verifying the target binary/package was actually removed".

Ticket: `codemie uninstall opencode` reports success, but when the OpenCode actually installed in the CodeMie npm prefix is `@opencode/cli` (V2) instead of `opencode-ai` (V1), the package and its shims (opencode / opencode2) stay, and `codemie list` still shows it as installed. Distinct from EPMCDME-16978 (OpenCode V2 support gap); this one is about uninstall never verifying removal. Ticket's suggested fix: re-check isInstalled() after uninstall and report failure (or fall back to removing whatever package provides the binary) if the binary is still resolvable.

Verified on be468cb0 (main):
- src/agents/plugins/opencode/opencode.plugin.ts: npmPackage hard-coded 'opencode-ai' (~:166); isInstalled() = commandExists(cliCommand) i.e. PATH lookup (~:599). No uninstall override.
- src/agents/core/BaseAgentAdapter.ts: uninstall() (~:273) unconditionally calls npm.uninstallGlobal(metadata.npmPackage). Only codemie-code.plugin.ts and kimi.plugin.ts override uninstall().
- src/utils/processes.ts: uninstallGlobal() (~:387) treats npm exit 0 as success and logs "<pkg> uninstalled successfully" even when never installed; listGlobal() (~:435) runs `npm ls -g` with CodeMie prefix args.
- src/cli/commands/uninstall.ts (~:89-98): isInstalled() only as pre-check; after agent.uninstall() prints success with no re-check. Framework branch below has same shape.
- `OpenCode ACP` (opencode-acp) also shows installed from same binary; check its npmPackage.
Key finding: `npm ls -g opencode-ai` exits 1 both before and after uninstall while @opencode/cli stays, so a post-check via listGlobal(metadata.npmPackage) alone would NOT catch the bug. Verify by what is really there (binary/shims in CodeMie npm prefix and/or known package names).
Proposed scope (to confirm at spec gate): 1) post-uninstall check in the CodeMie prefix, explicit error naming what remains; foreign PATH install -> warn, still succeed. 2) no "uninstalled successfully" for no-op at npm layer or CLI layer. 3) check in BaseAgentAdapter.uninstall(); codemie-code and kimi overrides out of scope. 4) OpenCode uninstall removes both opencode-ai and @opencode/cli (undecided vs EPMCDME-16978). 5) framework branch of uninstall.ts and opencode-acp are open questions.
Constraints: unit tests must mock exec/npm, platform-neutral (Windows .cmd shims), existing tests in src/agents/core/__tests__/BaseAgentAdapter.test.ts. Research only; no code changes.

---

## 2. Codebase Findings

### Existing Implementations

Purpose: remove an agent and confirm it is gone.
- `src/agents/core/BaseAgentAdapter.ts:~273` `uninstall()`: throws if no `npmPackage`; calls `npm.uninstallGlobal(metadata.npmPackage)`; wraps `NpmError` as "Failed to uninstall X". No post-check. Inherited by all npm agents except codemie-code and kimi.
- `src/utils/processes.ts:~387` `uninstallGlobal()`: runs `npm uninstall -g <CodeMie prefix args> <pkg>`; exit 0 => `logger.success("<pkg> uninstalled successfully")`. npm exits 0 for a package not installed, so no-op is reported as success. Tested in `src/utils/__tests__/processes.test.ts:139` (asserts the success log).
- `src/utils/processes.ts:~435` `listGlobal(pkg)`: `npm list -g <prefix args> <pkg>`; true iff exit 0. Name-based only.
- `src/utils/processes.ts:28` `commandExists(cmd)`: `which` / `where.exe $PATH:cmd`; PATH-wide, so it also sees installs outside the CodeMie prefix.
- `BaseAgentAdapter.isInstalled()`: `commandExists(cliCommand)`; true for built-ins (no cliCommand). `getPathMatches()` (~:320) returns memoized PATH matches via `npm.getCommandMatches` (5000 ms deadline; null on failure). Memoized per instance, so would be stale if reused after uninstall.
- `src/utils/npm-prefix.ts`: `getCodemiePrefix`-style helpers (`getCodemieNpmPrefix()`, null in dev checkout / npm link) and `getNpmPrefixArgs()` used by npm wrappers; `getNpmBinDir(prefix, platform)` is used in BaseAgentAdapter's Windows shadow check (`checkPathShadow`, `probeNpmConfigPrefix` ~:345).
- `src/cli/commands/uninstall.ts:~83-98`: pre-check `agent.isInstalled()`; then `agent.uninstall()`; `spinner.succeed("<name> uninstalled successfully")` with no re-check. Framework branch (~:101-120) and statusline branch have the same shape.
- OpenCode: `src/agents/plugins/opencode/opencode.plugin.ts:166` `npmPackage: 'opencode-ai'`, `:167` `cliCommand: CODEMIE_OPENCODE_BIN || 'opencode'`; `isInstalled()` override `:599` uses `commandExists(metadata.cliCommand)`. No `uninstall` override. `OpenCodeAcpPluginMetadata.npmPackage` is `'opencode-ai'` (asserted in `opencode/__tests__/opencode-acp.plugin.test.ts:10`), so the ACP entry shares the package and binary.
- Existing precedent for verification: `src/agents/plugins/codemie-code.plugin.ts:515-533` `uninstall()` removes wrapper + platform package, then `resolveCodemieOpenCodeBinary()`; if still found only `logger.warn` (does not fail). `kimi.plugin.ts:244-292` removes extra files then `super.uninstall()`.
- Frameworks: `BaseFrameworkAdapter.logUninstallSuccess()` logs "uninstalled successfully" (`frameworks/core/BaseFrameworkAdapter.ts:136`); `codegraph.plugin.ts:49` calls `uninstallGlobal` then logs success. No verification.

Other touched code: none beyond the above.

### Decisions Already in the Code
- Uninstall is name-based (`metadata.npmPackage`); install state is binary/PATH-based. Mismatch is the bug: stored by package name, needed by what provides the binary.
- codemie-code precedent: verify binary after uninstall, warn only (no throw).
- npm helpers log their own success lines, and the CLI layer logs another, producing the double success output seen in repro.
- Dev checkout: `getCodemieNpmPrefix()` returns null, so "CodeMie prefix" is not always resolvable; `getNpmPrefixArgs()` handles that for npm calls.

### Task Statements Checked Against the Code
- "npmPackage hard-coded 'opencode-ai' (~:166)": holds.
- "isInstalled() = commandExists(cliCommand) (~:599)": holds.
- "No uninstall override in opencode plugin": holds.
- "uninstall() unconditionally calls npm.uninstallGlobal; only codemie-code and kimi override": holds (grep of `uninstall` in plugins).
- "uninstallGlobal treats exit 0 as success": holds.
- "uninstall.ts pre-check only; framework branch same shape": holds.
- "opencode-acp npmPackage check": `'opencode-ai'`, same as opencode.
- "listGlobal post-check by name would not catch the bug": holds, matches `evidence/reproduction-evidence.md` (npm ls exit 1 before and after).
- "@opencode/cli bins are opencode and opencode2": unverified against the real registry package (repro used a local stand-in); Windows `.cmd` shims untried.
- Scope item 3 (check in BaseAgentAdapter only; codemie-code/kimi out of scope) keeps in place the codemie-code warn-only check (`codemie-code.plugin.ts:528`) and kimi's `super.uninstall()` path, so kimi would inherit any new base check (consumers: kimi, kimi-acp).

### Consumers of Changed Contracts
- `BaseAgentAdapter.uninstall()` callers: `src/cli/commands/uninstall.ts` (agent branch). Subclasses calling `super.uninstall()`: kimi (`kimi.plugin.ts:292`). Overriders not calling it: codemie-code. Any base post-check therefore affects every npm agent plus kimi/kimi-acp.
- `uninstallGlobal()` callers: BaseAgentAdapter, `codemie-code.plugin.ts:516,521`, `frameworks/plugins/codegraph.plugin.ts:53`. Changing its logging/return affects these; test `processes.test.ts:154` asserts the success log. Mocked in `BaseAgentAdapter.test.ts:61`, codemie-code tests (`codemie-code-plugin.test.ts`, `codemie-code.config-isolation.test.ts`, `codemie-code-reasoning.test.ts`).
- `isInstalled()` readers: `uninstall.ts` pre-check, `codemie list`, others (not enumerated beyond the CLI uninstall/list path).
- `listGlobal()`: name-based; callers not enumerated.

### Architecture and Layers Affected
CLI command (`src/cli/commands/uninstall.ts`) -> agent adapter base (`BaseAgentAdapter`) -> plugin (`opencode.plugin.ts`, opencode-acp) -> utils (`processes.ts`, `npm-prefix.ts`).

### Integration Points
npm CLI via `exec` (`src/utils/exec.ts`); `which`/`where.exe`; CodeMie npm prefix (`getNpmPrefixArgs`).

### Patterns and Conventions
Specific error classes (`NpmError` via `parseNpmError`); `logger` not console; `@/` alias and `.js` extensions; plugin override of `uninstall()` for extra cleanup; async/await.

---

## 3. Documentation Findings

### Guides and Architecture Docs
`.ai-run/guides/` exists per AGENTS.md (architecture, development-practices, testing-patterns, external-integrations); not read in depth here. `evidence/reproduction-evidence.md` read; repro covers macOS only.

### Architectural Decisions
Inline comments only (codemie-code and kimi uninstall docblocks: base uninstall removes only the wrapper package).

### Derived Conventions
Agent-specific cleanup lives in the plugin's `uninstall()` override.

---

## 4. Testing Landscape

### Existing Coverage
`src/agents/core/__tests__/BaseAgentAdapter.test.ts` (mocks `utils/processes.js` incl. `uninstallGlobal`, `exec`; no `uninstall` describe block found), `BaseAgentAdapter.path-shadow.test.ts`, `src/utils/__tests__/processes.test.ts` (uninstallGlobal, listGlobal), `opencode/__tests__/opencode-acp.plugin.test.ts` (metadata only), codemie-code plugin tests.

### Testing Framework and Patterns
Vitest; module-level `vi.mock` of processes/logger; dynamic imports after setup.

### Coverage Gaps
No test of `BaseAgentAdapter.uninstall()`, of `commands/uninstall.ts`, or of OpenCode uninstall. No Windows-shim coverage for uninstall.

---

## 5. Configuration and Environment

### Environment Variables
`CODEMIE_OPENCODE_BIN` overrides OpenCode `cliCommand` (affects isInstalled and any binary-based post-check).

### Configuration Files
None specific. npm prefix comes from `getNpmPrefixArgs()` / `npm-prefix.ts`.

### Feature Flags and Deployment Concerns
None found.

---

## 6. Risk Indicators

- Existing mechanism kept in place: name-based `listGlobal`/`uninstallGlobal` cannot see `@opencode/cli`; PATH-based `commandExists` sees foreign installs (see Existing Implementations).
- Speculative: a base-class check also reaches kimi/kimi-acp via `super.uninstall()` and every other npm agent; behavior change surface is wider than OpenCode.
- Speculative: `commandExists` is PATH-wide, so distinguishing CodeMie-prefix leftovers from foreign installs needs the prefix bin dir (`getCodemieNpmPrefix()` is null in dev/npm link) and Windows `.cmd` handling.
- `getPathMatches()` memoization is stale after uninstall within one adapter instance.
- Duplicate success output: npm layer (`processes.ts`) and CLI layer both claim success; codegraph and codemie-code also call `uninstallGlobal`.
- opencode-acp shares `npmPackage` and binary with opencode; uninstalling one affects the other's state.
- Real `@opencode/cli` bin names and Windows shims unverified; EPMCDME-16978 overlap on package identity undecided.
- No existing tests for `uninstall()` paths.

---

## 7. Summary for Complexity Assessment

The change lives in the adapter base (`BaseAgentAdapter.uninstall`), the npm helper (`uninstallGlobal` success logging), the CLI command (`uninstall.ts`) and possibly the OpenCode plugin (package list). Realistic surface is 3-5 source files plus tests. Callers of `uninstallGlobal` (codemie-code, codegraph) and subclasses via `super.uninstall()` (kimi) widen the blast radius.

No new technology is involved; it follows existing patterns (binary re-check as in codemie-code, `NpmError`). Novelty is limited to deciding what "what really remains" means: PATH lookup vs the CodeMie prefix bin dir, platform-neutral shim names, and a null prefix in dev checkouts.

Test posture is thin: no tests of `uninstall()` in the base adapter or the CLI command; the base test file already mocks `processes.js` and `exec`, so adding cases is straightforward. Main risks are the cross-agent behavior change, Windows shim handling, and the unresolved scope decision on OpenCode package identity vs EPMCDME-16978.

---

## 8. External References

None named by the task. Local evidence read: `docs/superpowers/tasks/2026-11-30-epmcdme-16981-uninstall-verify-removal/evidence/reproduction-evidence.md` (reproduced on macOS with a stand-in `@opencode/cli`; `npm ls -g opencode-ai` exits 1 before and after; real package and Windows shims not tested; `opencode-acp` uninstall not run).
