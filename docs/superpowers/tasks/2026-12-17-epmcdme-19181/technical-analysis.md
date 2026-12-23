# Technical Research

**Task**: proxy connect inquirer sigint
**Generated**: 2026-12-17
**Research path**: filesystem

---

## 1. Original Context

Jira EPMCDME-19181 (Sub-Bug of EPMCDME-19029), to be fixed on the current branch EPMCDME-19029 (PR https://github.com/codemie-ai/codemie-code/pull/1028).
Summary: Proxy connect: Ctrl+C at the profile list exits silently

Steps to reproduce
1. Precondition: PR #1028 built (dist/ present); isolated CODEMIE_HOME and HOME; profile "work" active; profile "prod" recorded in proxy-connection.json; no saved background destination; no live SSO login.
2. In a terminal (TTY), run: ./bin/codemie.js proxy connect --claude-otlp
3. Wait for the list "Which profile should connect use?" (shows "work - active profile, reports to work-proj").
4. Press Ctrl+C.

Expected: connect stops and prints "No profile was chosen. Nothing was changed." (AC-3 of EPMCDME-19029; the message the PR defines at src/cli/commands/proxy/recorded-profile-choice.ts:100). proxy-connection.json, the saved destination and the client configuration stay unchanged.

Actual: The process exits silently: output ends at the list render and nothing is printed after Ctrl+C. Files stay unchanged (nothing is written before the prompt), so only the message is missing.

Cause: recorded-profile-choice.ts uses the default inquirer import (inquirer 9.3.8). Inquirer 9 does not reject on Ctrl+C: node_modules/inquirer/lib/ui/baseUI.js:21-22 binds readline SIGINT to onForceClose, which (:30-32) closes the prompt and calls process.kill(process.pid, 'SIGINT'). ExitPromptError / AbortPromptError do not exist in inquirer 9, so the catch at recorded-profile-choice.ts:97-101 is unreachable. The connect path registers no SIGINT handler (only temp-config.ts:41-51 when temp configs are written, and sso.auth.ts:74 for SSO login), so the process is killed. The PR's original unit test passed only because it mocked the prompt to reject with ExitPromptError.

Suggested fix point: a prompt-scoped SIGINT listener in promptForProfile, as launch-project-prompt.ts:62-95 does, mapped to the same ConfigurationError.

Tests marked it.fails for this defect (remove it.fails once fixed):
- tests/integration/proxy-connect-recorded-profile.test.ts - "Ctrl+C at the list stops connect and changes nothing"
- src/cli/commands/proxy/__tests__/connect-destination.test.ts - "the list closed with Ctrl+C (SIGINT re-raised, prompt never settles): no profile was chosen, nothing changed"

Evidence: docs/superpowers/qa-tasks/2026-12-16-epmcdme-19029 (failure-evidence.md section TC-015) — may be absent locally.

---

## 2. Codebase Findings

### Existing Implementations

**Purpose A — Ctrl+C at connect's profile list stops connect with "No profile was chosen. Nothing was changed."**
- `promptForProfile` — `src/cli/commands/proxy/recorded-profile-choice.ts:78-104`. Non-interactive → `ConfigurationError` (multi-profile hint). Interactive → `inquirer.prompt` `type: 'list'`; catch at `:97-101` maps `error.name === 'ExitPromptError' | 'AbortPromptError'` to `ConfigurationError('No profile was chosen. Nothing was changed.')`, rethrows otherwise. Registers no SIGINT listener. Added on this branch (file is new in `main...HEAD`, 173 lines).
- Two callers, both reach the same function:
  - `chooseOverRecordedProfile` — `recorded-profile-choice.ts:165` (message "Which profile should connect use?", labels, `preselect: active.name`) — the bug's path.
  - `resolveConnectDestination` fallback — `src/cli/commands/proxy/connect-destination.ts:300` (`promptForProfile(names, example)`, several SSO profiles, no destination stored) — same unreachable catch, same silent exit.
- Error surfacing: `printProxyError` — `src/cli/commands/proxy/connect-orchestrator.ts:468-479` prints `✗ <message>` in red for `ConfigurationError`, then `process.exit(1)`.

**Purpose B — prompt-scoped SIGINT ownership around inquirer 9 prompts (existing mechanism for the same problem)**
- `promptProfileProject` — `src/providers/core/launch-project-prompt.ts:62-157`: `process.on('SIGINT', onSigint)` before the prompt, `onSigint` writes `\n` and calls injectable `exit(130)`; ref'd `setInterval(() => undefined, 1 << 30)` keep-alive (comment `:94-96`: inquirer re-raises SIGINT asynchronously and signal handles are unref'd, so without it the loop can drain → exit 13); `finally` clears interval and `removeListener`. Prompt injectable via `deps.prompt`.
- `askSwitchOrCancel` — `src/agents/plugins/claude/cloud-provider-conflict/prompt.ts:112-156`: SIGINT listener resolves an `interrupted` promise; `Promise.race([asked, interrupted])`; same keep-alive and `finally` cleanup; a rejected prompt also maps to cancel. This shape maps Ctrl+C to a value instead of exiting.
- Inquirer 9.3.8 behaviour confirmed: `node_modules/inquirer/lib/ui/baseUI.js` binds `rl.on('SIGINT', onForceClose)`; `onForceClose` calls `close()` then `process.kill(process.pid, 'SIGINT')`; the prompt promise never settles.

**Other touched code**
- None beyond the two failing tests (Section 4).

### Decisions Already in the Code
- Codebase convention, documented in both reference implementations: "installed inquirer re-raises SIGINT instead of rejecting, so a prompt-scoped SIGINT listener owns it" (`launch-project-prompt.ts:59-62`, `cloud-provider-conflict/prompt.ts:113-115`).
- Two outcomes exist for Ctrl+C: hard exit 130 (`launch-project-prompt.ts`) vs. resolve to a value and continue normal flow (`cloud-provider-conflict/prompt.ts`). The task expects the message, which requires the second (throw `ConfigurationError` to reach `printProxyError`, exit code 1).
- Ref'd keep-alive interval during the prompt — used by both references; reason recorded at `launch-project-prompt.ts:94-96`.

### Task Statements Checked Against the Code
- "inquirer 9.3.8 … does not reject on Ctrl+C … process.kill(process.pid, 'SIGINT')" — holds (`node_modules/inquirer/package.json` version 9.3.8; baseUI.js lines quoted above).
- "catch at recorded-profile-choice.ts:97-101 is unreachable" — holds for real inquirer; reachable only under mocks.
- "The connect path registers no SIGINT handler (only temp-config.ts … sso.auth.ts:74)" — holds for `src/cli/commands/proxy/`; grep of `SIGINT` in non-test `src/` finds no listener in connect-destination / recorded-profile-choice / connect-orchestrator.
- "message the PR defines at recorded-profile-choice.ts:100" — holds.
- "Suggested fix point: … as launch-project-prompt.ts:62-95 does" — that reference exits 130 without a message; `cloud-provider-conflict/prompt.ts` is the existing shape that converts SIGINT into a returned outcome. Both exist; no verdict.
- "nothing is written before the prompt" — consistent with `recorded-profile-choice.ts` header comment ("nothing here writes").

### Consumers of Changed Contracts
- `promptForProfile` (exported): callers `recorded-profile-choice.ts:165`, `connect-destination.ts:300`; imported/re-exported at `connect-destination.ts:38-40`. Its contract (returns a name or throws `ConfigurationError`) is unchanged by a SIGINT listener; both callers propagate the throw to `printProxyError`.
- Unit tests mock `inquirer` as `{ default: { prompt: vi.fn() } }` (`connect-destination.test.ts:29`); existing tests at `:145-159` (mocked `ExitPromptError`/`AbortPromptError` rejections) and `:373` exercise the catch branch and keep passing as long as the catch stays.

### Architecture and Layers Affected
- CLI layer: `src/cli/commands/proxy/recorded-profile-choice.ts` (`promptForProfile`); error print in `connect-orchestrator.ts`.

### Integration Points
- `inquirer` 9.3.8 (readline SIGINT → process signal). Process-level `SIGINT` listeners: test harness listeners in vitest; `temp-config.ts` teardown signals; `sso.auth.ts:74` (`process.once`) during SSO login (not concurrent with the list).

### Patterns and Conventions
- Listener + keep-alive + `finally` cleanup (`process.removeListener`, `clearInterval`); dependency injection of `prompt`/`exit` for tests in `launch-project-prompt.ts` (promptForProfile has no deps param; tests mock the `inquirer` module).

---

## 3. Documentation Findings

### Guides and Architecture Docs
- `.ai-run/guides/development/development-practices.md` (error handling, process patterns) and `.ai-run/guides/testing/testing-patterns.md` apply; not specific to inquirer SIGINT.

### Architectural Decisions
- Inline rationale comments in `launch-project-prompt.ts:59-62, 94-96` and `cloud-provider-conflict/prompt.ts:113-115` are the only recorded decision on this behaviour.

### Derived Conventions
- Ctrl+C handling in prompts lives at the prompt function, scoped to the prompt's lifetime, never a global handler.

---

## 4. Testing Landscape

### Existing Coverage
- `src/cli/commands/proxy/__tests__/connect-destination.test.ts:1095-1130` — `it.fails` unit: spies `process.kill` to deliver SIGINT only to listeners added in the test, prompt mock never settles; expects `ConfigurationError` with exact message within 1s via `chooseConnectProfile({ yes: false })`.
- `tests/integration/proxy-connect-recorded-profile.test.ts:286-308` (TC-015) — `it.fails` PTY test: writes `\x03` at the list, expects "No profile was chosen. Nothing was changed." within `CTRL_C_WAIT_MS = 5_000`, then asserts record file, destination, `proxy-daemon.json` and user home unchanged. Runs built `dist/` (`./bin/codemie.js`).
- `connect-destination.test.ts:145-159` — mocked rejection path (both `resolveConnectDestination` and catch).
- References: `src/providers/core/__tests__/launch-project-prompt.test.ts:136-150` (emits SIGINT, asserts exit 130 and listener count restored); `cloud-provider-conflict/__tests__/prompt.test.ts`.

### Testing Framework and Patterns
- Vitest; `vi.mock('inquirer')`, dynamic imports after mocks, `process.listenerCount('SIGINT')` before/after checks.

### Coverage Gaps
- `connect-destination.ts:300` path (several SSO profiles, no record) has no SIGINT-based test; only the mocked-rejection test at `:145`.
- No test asserts the SIGINT listener is removed after `promptForProfile` settles.

---

## 5. Configuration and Environment

### Environment Variables
- `CODEMIE_HOME`, `HOME` isolation in the integration test; `isNonInteractiveEnvironment()` gates the prompt.

### Configuration Files
- `proxy-connection.json` (recorded profile), `~/.codemie/background-destination.json` — read only before the prompt.

### Feature Flags and Deployment Concerns
- None. Integration test depends on a fresh `npm run build`.

---

## 6. Risk Indicators

- Same unreachable `ExitPromptError` catch in sibling prompts on the connect path: `confirmReplace` (`connect-destination.ts:379-398`, "closed prompt counts as Decline"), `askConfirm` (`prompts/analytics-confirmation.ts:95-116`, branch-modified), and `src/cli/commands/analytics/index.ts:390`. Ctrl+C there also kills the process silently; outside this ticket's scope but same defect class.
- Speculative: a SIGINT listener without a ref'd keep-alive can let the event loop drain before the re-raised signal is delivered (exit 13), per `launch-project-prompt.ts:94-96`.
- Speculative: after Ctrl+C inquirer has already closed readline, but the abandoned prompt promise stays pending; the listener must be removed in `finally` so later prompts/handlers are unaffected (unit test checks only the error, not listener count).
- Second caller `connect-destination.ts:300` shares the defect; fixing inside `promptForProfile` covers both.
- Integration test runs `dist/`; a stale build masks the fix.

---

## 7. Summary for Complexity Assessment

The defect is confined to one CLI-layer function, `promptForProfile` in `src/cli/commands/proxy/recorded-profile-choice.ts` (new on this branch), whose Ctrl+C handling relies on inquirer rejecting with `ExitPromptError` — behaviour inquirer 9.3.8 does not have (it re-raises SIGINT on the process and leaves the promise pending). Both callers (`chooseOverRecordedProfile` and the multi-profile fallback in `connect-destination.ts:300`) go through this one function and already propagate `ConfigurationError` to `printProxyError`, which prints the message and exits 1.

No novelty: the codebase already has two prompt-scoped SIGINT implementations for this exact inquirer behaviour (`launch-project-prompt.ts` exits 130; `cloud-provider-conflict/prompt.ts` races the prompt with a SIGINT-resolved promise, plus a ref'd keep-alive and `finally` cleanup). The expected behaviour (message, nothing written) matches the second shape.

Test posture is strong: two `it.fails` tests (unit with a `process.kill` spy, PTY integration TC-015) encode the expected behaviour and need only `.fails` removed. Key risks: event-loop drain without keep-alive, listener cleanup, and sibling Confirm/Decline prompts on the same path with the same unreachable catch (out of scope).

---

## 8. External References

- `docs/superpowers/qa-tasks/2026-12-16-epmcdme-19029/failure-evidence.md` — unresolved: directory absent locally (as the task anticipated). The defect is fully reproduced by the two `it.fails` tests instead.
- `node_modules/inquirer/lib/ui/baseUI.js` (inquirer 9.3.8) — resolved: `this.rl.on('SIGINT', this.onForceClose)`; `onForceClose() { this.close(); process.kill(process.pid, 'SIGINT'); console.log(''); }`.
