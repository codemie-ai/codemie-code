# Ctrl+C at the proxy connect profile list (EPMCDME-19181) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ctrl+C at "Which profile should connect use?" stops `codemie proxy connect` with "No profile was chosen. Nothing was changed." instead of exiting silently.

**Architecture:** inquirer 9.3.8 re-raises SIGINT via `process.kill` and leaves the prompt pending, so the `ExitPromptError` catch in `promptForProfile` never runs. Add a prompt-scoped SIGINT listener inside `promptForProfile` in the shape of `askSwitchOrCancel` (`src/agents/plugins/claude/cloud-provider-conflict/prompt.ts:117-156`): race the prompt with a SIGINT-settled promise, hold a ref'd keep-alive interval, clean up in `finally`. Both callers (`chooseOverRecordedProfile`, `connect-destination.ts:300`) get the fix.

**Tech Stack:** TypeScript (ES modules), inquirer 9.3.8, Vitest, PTY integration tests against `dist/`.

Commit per task using the repository's existing convention (`.ai-run/guides/standards/git-workflow.md`; Conventional Commits with the ticket, e.g. `fix(proxy): ... (EPMCDME-19181)`).

## Acceptance criteria

- [ ] AC-1: Ctrl+C at the profile list prints `✗ No profile was chosen. Nothing was changed.` via `printProxyError` and connect exits 1.
- [ ] AC-2: `proxy-connection.json`, the saved background destination and the client configuration are unchanged after Ctrl+C.
- [ ] AC-3: The SIGINT listener exists only while the list is shown; it and the keep-alive are removed in `finally` on answer, Ctrl+C and error; the event loop cannot drain before the handler runs.
- [ ] AC-4: The fix lives in `promptForProfile`, so both callers get it.
- [ ] AC-5: The two `it.fails` tests for this defect pass as plain `it`.

## Global Constraints

- Scope: profile list only. Do NOT change `confirmReplace` (`connect-destination.ts`), `askConfirm` (`prompts/analytics-confirmation.ts`) or `src/cli/commands/analytics/index.ts:390`.
- Do not add a shared helper: the two existing SIGINT prompt implementations have different outcomes (exit 130 vs. a value), and extracting one would mean touching out-of-scope files.
- ES modules with `.js` imports, `@/` alias, `logger` not `console.log`, `ConfigurationError` from `@/utils/errors.js`.

---

### Task 1: Prompt-scoped SIGINT handling in promptForProfile

**Files:**
- Modify: `src/cli/commands/proxy/recorded-profile-choice.ts:78-104`
- Test: `src/cli/commands/proxy/__tests__/connect-destination.test.ts:1099`
- Test: `tests/integration/proxy-connect-recorded-profile.test.ts:290`

**Interfaces:**
- Consumes: none.
- Produces: `promptForProfile(names, commandExample, options)` signature and contract unchanged (returns a name or throws `ConfigurationError`).

Test-first: yes — the unit test "the list closed with Ctrl+C (SIGINT re-raised, prompt never settles): no profile was chosen, nothing changed" fails today: the prompt never settles and no `ConfigurationError` arrives within 1s.

- [ ] **Step 1: Turn the defect tests into ordinary tests.** Change `it.fails(` to `it(` at `connect-destination.test.ts:1099` and `proxy-connect-recorded-profile.test.ts:290`. No other edits to either test.
- [ ] **Step 2: Confirm the unit test fails.** Run `npx vitest run src/cli/commands/proxy/__tests__/connect-destination.test.ts -t "closed with Ctrl+C"`. Expected: FAIL (timeout / no error thrown).
- [ ] **Step 3: Implement.** In `promptForProfile`, after the non-interactive check and the `active` lookup: create an `interrupted` promise whose resolver is captured as `onSigint`; `process.on('SIGINT', onSigint)`; start `const keepAlive = setInterval(() => undefined, 1 << 30)`. In `try`, build the `inquirer.prompt` call exactly as today (`:87-95`) as `asked`, then `Promise.race` it against `interrupted`; when the interrupt wins, throw `new ConfigurationError('No profile was chosen. Nothing was changed.')`, otherwise return the profile. Keep the existing `catch` (`:97-103`) unchanged so the mocked `ExitPromptError`/`AbortPromptError` tests (`connect-destination.test.ts:145-159`) still pass. Add `finally { clearInterval(keepAlive); process.removeListener('SIGINT', onSigint); }`. Update the JSDoc at `:74-77` with one sentence: installed inquirer re-raises SIGINT instead of rejecting, so a prompt-scoped listener owns Ctrl+C, with a ref'd keep-alive so the loop cannot drain first.
- [ ] **Step 4: Unit tests pass.** Run `npx vitest run src/cli/commands/proxy/__tests__/connect-destination.test.ts`. Expected: all PASS, including the Ctrl+C test and the mocked-rejection tests.
- [ ] **Step 5: Integration test passes against a fresh build.** Run `npm run build`, then `npx vitest run tests/integration/proxy-connect-recorded-profile.test.ts -t "Ctrl+C at the list"`. Expected: PASS (message printed; record file, destination, `proxy-daemon.json` and home unchanged). A stale `dist/` masks the fix, so do not skip the build.

---

## Negative-constraint pass

- "Do NOT change confirmReplace, askConfirm, analytics/index.ts:390" — Task 1 touches only `recorded-profile-choice.ts` and the two test files; honored.
- "registered only while the list is shown / removed in finally" — Task 1 Step 3 registers after the non-interactive early throw and removes in `finally`; no global handler.
- "process must not drain/exit before the handler runs" — ref'd keep-alive in Step 3.
- "do not over-engineer" / no duplication where a helper fits cleanly — no helper exists that fits without touching out-of-scope files; inline, about 10 lines.
- "nothing changed" (AC-2) — the throw happens before any write; no task adds a write before the prompt.
