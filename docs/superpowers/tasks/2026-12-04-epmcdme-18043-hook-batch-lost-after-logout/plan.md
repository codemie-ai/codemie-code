# EPMCDME-18043: hold a refused UserPromptSubmit batch - Implementation Plan

**Goal:** a `UserPromptSubmit` batch that the signed-out (awaiting-login) daemon refuses with 401 is parked in the owner-pending queue and replayed after sign-in, instead of dropped. Spec: `spec.md` (approved).

**Architecture:** add one protected hold predicate on `OtlpAgentAdapter` (default delegates to `holdsUntilDelivered`) that `deliver()` consults; the Claude plugin widens only that predicate. `holdsUntilDelivered` itself stays start-only (it drives `recoverWithoutDaemon` and the unresolved-start hold).

**Conventions:** Commit per task using the repository's existing convention. ES modules, `.js` import extensions, `@/` alias, `logger.debug`, no `any`, explicit return types. Repo policy (AGENTS.md): tests are written or run only on explicit request, so no task adds or edits tests.

---

### T1 - Separate hold predicate in the core adapter

**Files:** `src/agents/core/OtlpAgentAdapter.ts`

**Test-first: no - tests only on explicit request (AGENTS.md)**

- [ ] Add after `holdsUntilDelivered` (`:484-490`) a protected method with its own doc comment:

```ts
protected holdsWhenUndelivered(input: TInput): boolean {
  return this.holdsUntilDelivered(input);
}
```

- [ ] `deliver()` at `:261`: replace `this.holdsUntilDelivered(hookInput)` with `this.holdsWhenUndelivered(hookInput)`. Leave `:298` (unresolved-start hold) on `holdsUntilDelivered`. Do not touch the "certainly not taken" logic at `:262-273` (AC3).
- [ ] Reword the `holdsUntilDelivered` comment (`:484-487`) to say it now drives only the start-only behaviours (`recoverWithoutDaemon`, unresolved-start hold) and that the hold on a refused batch is `holdsWhenUndelivered`. Point the `PreparedForward.stamped` comment (`:56`) and the `deliver` doc (`:248-253`) at the new name.
- [ ] Plan note (held start inside a held prompt): read `:231`, `:329-334`, `:456-474` and confirm that a prompt batch carrying `heldStart` events is held whole (`batch.events` includes them, so the owner-pending entry replays the start with the prompt) and that `clearUnresolvedStart` after a held (accepted) batch therefore loses nothing. Change code only if the held entry does not carry them.

### T2 - Claude plugin opts UserPromptSubmit in

**Files:** `src/agents/plugins/claude-code-otlp/claude-code-otlp.plugin.ts` (`:156`, `:295-299`)

**Test-first: no - tests only on explicit request (AGENTS.md)**

- [ ] Move the `SessionStart` + `source` `startup`/`clear` check at `:296-299` into `private isFreshStart(hookInput: HookInput): boolean`.
- [ ] `holdsUntilDelivered` returns `this.isFreshStart(hookInput)` (behaviour unchanged, so `:156` `recoverWithoutDaemon` stays start-only, AC5).
- [ ] Add `protected override holdsWhenUndelivered(hookInput: HookInput): boolean` returning `this.isFreshStart(hookInput) || hookInput.hook_event_name === 'UserPromptSubmit'`, with a one-line comment: the first prompt waits for the sign-in and is sent inside the daemon's 401 window.
- [ ] The Copilot adapters inherit the default and are not edited (AC6).

### T3 - Document the opt-in (AC9)

**Files:** `docs/ARCHITECTURE-OTLP-PLUGIN.md:179`

**Test-first: no - tests only on explicit request (AGENTS.md)**

- [ ] In the `accepted` paragraph, state that a hook opts in to hold a refused batch through `holdsWhenUndelivered` (Claude Code: fresh `SessionStart`, and `UserPromptSubmit`), and that `holdsUntilDelivered` alone sets `recoverWithoutDaemon` and the unresolved-start hold. Keep the "certainly did not take" definition and the replay-order sentence as they are.
- [ ] Add one sentence naming the awaiting-login 401 window as the case the prompt opt-in covers.

---

## Plan notes and open decisions for the plan gate

- **Existing tests (no task added):** none asserting "a prompt is not held" were found by name (`OtlpAgentAdapter.test.ts`, `claude-code-otlp.transitions.test.ts`). A test that sends a `UserPromptSubmit` with a stamped record and a forward mock reporting `undelivered` would now see an owner-pending entry; the Stage 7 gate will show any. Decision for the user: update such tests, or leave them failing until tests are requested.
- **AC7 (stored-destination SessionStart):** verified by reading, not coded: `stamp.ts:217-219`, `holdBinding` `:138-151`, `OtlpAgentAdapter.ts:294`, pinned by `stamp.test.ts:167-201`. No task; revisit only if the end-to-end run disproves it.
- **AR-1 (replay order):** the held prompt (login folder) replays before the held start (segment folder) (`owner-pending-replay.ts:183-188,219-221`). Whether the backend orders by event time is unverified; if the end-to-end run shows arrival order matters, a follow-up changes `processPendingOwner`, not this plan.
- **AR-2:** accepted by the user as a documented non-goal (homes with no stored destination stay lossy; re-run `codemie proxy connect`).
- **AR-3:** replay needs the same fingerprint and `api_identity` at the daemon's later login; unmeasured.
- **Queue size note:** measure one enqueue with a few thousand entries and bytes per held prompt only if the 32 MB cap looks close; AC8 (queue full: dropped as today, exit 0) is the existing `holdUndelivered` behaviour, unchanged.
