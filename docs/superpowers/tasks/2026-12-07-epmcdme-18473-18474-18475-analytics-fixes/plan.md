# Analytics fixes EPMCDME-18473 / 18474 / 18475: Implementation Plan

**Goal:** Fix three CLI-analytics bugs in one PR. (1) An open Claude Code session survives a move of the background destination. (2) A send interrupted by daemon death is re-sent, not stopped. (3) Cowork lines written while analytics are off or the folder is excluded are never collected.

**Inputs:** `technical-analysis.md`, `decisions-clarity.md` (binding, including the user's answers), `ticket-1847{3,4,5}.local.md`.

**Conventions:** ES modules with `.js` imports and the `@/` alias, `logger` (never `console`), specific error classes, never-throw helpers that return reason codes, as in the touched modules. Each task starts RED: write the reproducing test, run it with `npx vitest run --project unit <file>`, see it fail, then implement. Commit per task using the repository's existing convention. No push and no PR.

## Acceptance criteria

- A1: After `proxy connect --profile` moves the stored destination to another environment or login, a non-SessionStart hook of an open session is not stopped as `resume_unknown`. The session gets a record for the new destination, and its later lines are sent to the new destination's project, with no `projectConflict`.
- A2: Hook bytes of that session still pending from the old destination are never sent to the new destination. They go to the owner-pending queue bound to the old destination's spool segment, are replayed only by that destination's proxy, and are dropped after 24 h.
- A3: An account change with no stored-destination move still stops the session (`claude-code-otlp.transitions.test.ts:506` stays green).
- A4: A daemon restarted after a send left `sent` without `answered` re-sends exactly the recorded byte range. The backend gets it once more, the session continues, no stop marker is written, and status does not show "Rejected by backend".
- A5: `answered` followed by a storage failure still stops with `response_unverified` (`privacy-continuity.test.ts:293` stays green). The forward lock (`tick-processor.ts:258-272`) is unchanged.
- A6: While analytics are disabled or the session's folder is excluded, every producer run moves the Cowork cursor and the orchestrator parse state to end of file. A session first seen while off starts at end of file. Exclude followed by include also skips. Corrupt preferences and `OTLP_ALLOW_HOOKS_ONLY_FORWARD=false` keep today's back-fill. Desktop chats are unchanged.
- A7: CHANGELOG `[Unreleased]` has one entry per fix, and doc statements that contradict the new behaviour are corrected.

---

### Task 1: Find a session's record made under another destination (18473)

**Files:** `src/agents/core/evidence/record-store.ts:233-255`. Test: `src/agents/core/evidence/__tests__/record-store.test.ts` (create it if missing; otherwise extend the existing record-store test).

Test-first: yes. The test seeds records for `s1` under keys `(api1, o1)` and `(api2, o2)`. `otherDestinationRecord('s1', key(api2, o2))` must return the validated `(api1, o1)` record. It returns `undefined` when only the excepted key exists, and `undefined` for a file whose content does not match its key.

- Add the symbol below. Reuse `listRecordFiles` and `validate`: the key is the file name without `.json`. Keep `recordForSession` as it is.

```ts
/** A validated record of `sessionId` under a key other than `exceptKey` (another destination's), or undefined. Never throws. */
export async function otherDestinationRecord(sessionId: string, exceptKey: string): Promise<EvidenceRecord | undefined>
```

### Task 2: The hook gate admits a moved session and flags the rebind (18473)

**Files:** `src/agents/plugins/claude-code-otlp/claude-code-otlp.plugin.ts:277-283`; `src/agents/core/session-project-pin.ts` (new read of the pin's `dest`); `src/agents/plugins/utils.ts:93` and `src/providers/plugins/sso/proxy/plugins/otlp.plugin.ts:54-62` (new optional batch field). Test: `src/agents/plugins/claude-code-otlp/__tests__/claude-code-otlp.transitions.test.ts`, using the existing `setup`, `record`, `identityMock`, `runHook`, `forwardedSessions` and `recordOf` helpers.

Test-first: yes. Steps:
1. Write a stored destination for env-2 and `await t.record()` under env-1.
2. Switch `identityMock` to env-2 (a second case uses another owner on the same env). `gate(hook())` must be `'continue'` with no stop marker. Today it is `'stop'` / `resume_unknown`.
3. Through `runHook`, the batch is forwarded, a record now exists under the env-2 key, and the batch carries `rebind.from` equal to the old pin's `dest`.
4. Further cases: an old-key record that is stopped stays `'stop'`; a case with no stored destination stays stopped (the :506 shape).

Implementation:
- In the `!found` branch, before `stopSession`, check `otherDestinationRecord(sessionId, key)`. Admit only when all three hold: `readStoredDestination()` is `stored`; the old record's key is not `isStopped`; `recordViolation(old, cwd)` is empty. A violation stops under the old record's reason, and `unknown` stops without a marker, as today.
- Before the stamp re-pins, capture the old destination's binding. Add `readPinBinding(sessionId): Promise<string | undefined>` to `session-project-pin.ts`. It returns the pin's `dest` without the `boundElsewhere` filter. When it is absent, use `NO_DESTINATION_HOLD` (`destination.ts:149`).
- Persist the rebind with a create-once marker next to the new record. Add `rebindFileName(key)` beside the other sidecar names (`record-store.ts:103-131`), holding `{ from, fields: <old record's EvidenceFields> }`. While the marker exists, every batch of the session carries `rebind: { from, fields }`. A 2xx answer deletes the marker, so a retried batch still carries the flag.
- Add `rebind?: { from: string; fields: Record<string, unknown> }` to `OtlpHookBatchRequest` next to `owner_pending`.

### Task 3: Intake moves the old destination's prefix to its owner-pending hold; the tick never sends it elsewhere (18473)

**Files:** `src/providers/plugins/sso/proxy/plugins/otlp-intake.ts:295-340` (the hooks path, next to `holdForDestinationOwner` :213-239); `src/providers/plugins/sso/proxy/plugins/otlp-spool/tick-processor.ts:162-165`; `session-status.ts` (new `rebound?: string` field and its parse at ~:398). Test: a new `src/providers/plugins/sso/proxy/plugins/otlp-spool/__tests__/destination-rebind.test.ts`, built on the real-spool harness of `owner-pending-destination.test.ts` / `privacy-continuity.test.ts`.

Test-first: yes. Steps:
1. Seed a root session: hooks lines of `Proj A` pending, `status.project = 'Proj A'`, `evidenceMarked`.
2. Create an env-2 record with project `Proj C`.
3. (a) Before any rebind batch, `processSessionTick` sends nothing. The session is held `stamp_invalid`, and `projectConflict` is unset.
4. (b) Deliver a batch with `rebind: { from: segment(env1), fields }`. The pending `Proj A` lines are now one owner-pending entry with `fp = segment(env1)`, the status cursor is past them, `status.project = 'Proj C'`, and the next tick sends only the `Proj C` lines (fetch body checked).
5. (c) `processPendingOwner(env2Login, …, segment(env2))` does not replay the entry. Past 24 h, `sweepPending` drops it.

Implementation:
- Intake, under the session lock and before the append: when `batch.rebind` is present, `isSpoolSegmentBinding(from)` holds, and `status.rebound !== from`, take three steps:
  1. Read the pending hook records `[cursor, size)` and `enqueuePendingOwner({ fp: from, agentName, api_identity: fields.api_identity, session_id, fields, events })`.
  2. Advance `cursors.hooks` to `size` with no acceptance and no loss. Clear the `stamp_invalid` session hold.
  3. Set `status.project` to the batch's project and `status.rebound = from`.

  If the enqueue fails, answer 500 and change nothing, so the hook retries. Pending OTel bytes before the boundary, if any, are recorded as a loss with `stamp_invalid` and never sent.
- Tick: at :163, when a valid record's non-blank `project` differs from a bound `status.project`, the bytes ahead belong to another destination's record. Hold `stamp_invalid` through `holdOrLose`, with no `applyProjectDecision`. Today's 24 h drop applies if no rebind ever arrives.

### Task 4: Two-phase send checkpoint (18474)

**Files:** `src/providers/plugins/sso/proxy/plugins/otlp-spool/stop-intent.ts:15-62,94-109`; `forwarder.ts:205-210,224,293` and the batch snapshot at `forwarder.ts:423-434,497`; `session-status.ts:129-130,398`; `tick-processor.ts:100-104` (use only, no change to :258-272); `sweep.ts:146,163`. Test: `privacy-continuity.test.ts`, using its `daemon()`, `seed`, `newContract`, `send`, `markerReason` and `json` helpers.

Test-first: yes. Steps:
1. `seed(d, newContract)`, then make the fetch hang so the daemon dies before the answer: write `sendCheckpoint: true` plus `sendRange` to disk, with no answered file.
2. `restarted = await daemon()`, then `processSessionTick` and `forwardSession`.
3. Expect exactly one fetch, whose body covers `[sendRange.cursor, sendRange.end)`. Expect no marker, the cursor advanced, no checkpoint left, and `deriveSessionState` (`src/cli/commands/proxy/session-state.ts`) not `rejected`.
4. Today the marker is `response_unverified` and no fetch is made. The :294-319 test must stay green unchanged.

Implementation:
- `beginSend(key, sessionId, range: { stream; cursor; end })` writes `sendCheckpoint: true` and `sendRange` in its existing single status write.
- Add `markAnswered(sessionId)`: a create-once file at `${statusFile(sessionId)}.answered` (the precedent is `forward-lock.ts:6`). Call it in `attempt()` right after `postToBackend` returns any response. It is a separate file so that it survives a failed status write.
- `endSend` removes the answered file together with the checkpoint, and so does the marker path in `stopIntentPending`.
- `owedStop`: a foreign checkpoint is `response_unverified` only when the answered file exists. Without it, the checkpoint is an interrupted send: export `interruptedRange(key, status)`.
- Forwarder: when `interruptedRange` names the stream and its `cursor` equals the snapshot's cursor, cap the snapshot at `end` so the same bytes are re-sent. Then the normal outcome processing applies.
- Add the answered file to both path lists in `sweep.ts`.
- Rewrite the module comment at `stop-intent.ts:7-12` to describe the two phases.

### Task 5: Cowork skips on observe while off or excluded (18475)

**Files:** `src/telemetry/runtime/cowork/CoworkEventProducer.ts:140,148-157,289-304`; `cowork-cursor.ts`; `src/agents/plugins/claude-code-otlp/transcript/parse-state.ts:152-180`. Test: `src/telemetry/runtime/cowork/__tests__/CoworkEventProducer.test.ts`, using `installCoworkFixture`, `newProducer`, `settle`, `spooled`, `events`, `mainPath`, `userLine`, `assistantLine` and `appendFileSync`.

Test-first: yes. Steps:
1. `settle`, then write `{enabled:false}`, append user and assistant lines, and `settle` again (nothing spooled).
2. Re-enable and `settle`: no event from the off-period lines appears.
3. Append a new line and `settle`: only it is sent.
4. Same for `excludedProjects` → included, and for a session whose first served mark appears while disabled. Today the off-period lines are sent after enable.
5. A control case keeps today's back-fill with corrupt preferences.

Implementation:
- Replace the early `return` at :140 with a skip over `this.sessions`. At :151, skip that session instead of `continue`. Leave :132-138 and :141-147 as they are.
- Add `skipToEnd(session, now)`. It reuses `readNewLines(path, offset)` for the main file and each subagent file, discards the lines, and keeps each `nextOffset` (so the newline rule is the same). It saves the cursor with those offsets and the current fingerprints, keeping `events` from a prior cursor or starting from `emptyCoworkCursor()` for a session first seen while off.
- Add `skipParseStateToEnd(sessionId, { mainOffset, subagentOffsets })` to `parse-state.ts`. Under the same lock the orchestrator passes use, it sets the offsets and clears `openRequests`, so no request opened while off is counted later.

### Task 6: CHANGELOG and docs

**Files:** `CHANGELOG.md` (`[Unreleased]`, plus the 0.17.6 lines 28-29 that the analysis flags); `docs/ARCHITECTURE-PROXY.md` §6.15 (destination move and rebind, two-phase checkpoint); `src/telemetry/runtime/DesktopTelemetryRuntime.ts:154` comment, if its wording implies Cowork back-fill.

Test-first: no. Add one `[Unreleased]` entry per fix, in the existing style. In the 18473 entry, say that the old destination's queued turn is held for that destination's proxy for 24 h. Correct any statement that now contradicts A1-A6. `docs/ARCHITECTURE-OTLP-PLUGIN.md` changes only if it describes the gate's `resume_unknown` rule.

---

## Negative-constraint pass

- No re-targeting to env-2 (18473): Task 3 moves the prefix to an env-1-bound hold, and its tick guard holds rather than sends while the record and status projects differ.
- No per-destination spool: Task 3 reuses the owner-pending queue.
- An account change under the same destination still stops: Task 2 admits only with a stored destination; the :506 case is in its test.
- No "resumed or forked" message for a move: Task 2.
- Forward lock intact: Task 4 does not edit `tick-processor.ts:258-272`.
- `answered` plus storage failure still stops: Task 4 keeps :293 green.
- Status not "Rejected by backend": Task 4 writes no marker and asserts it.
- Desktop chats unchanged: Task 5 touches only the Cowork producer.
- Corrupt preferences and hooks-only off keep back-fill: Task 5 leaves :132-147.
- No console logging, no push and no PR: Conventions header.
