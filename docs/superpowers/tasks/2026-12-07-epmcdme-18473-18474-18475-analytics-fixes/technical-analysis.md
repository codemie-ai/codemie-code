# Technical Research

**Task**: analytics otlp-spool claude-code-otlp cowork
**Generated**: 2026-12-07
**Research path**: filesystem

---

## 1. Original Context

Fix three Major CLI-analytics bugs in one PR (repo: codemie-code, branch freshly cut from origin/main). The full ticket texts (verbatim Jira: steps to reproduce, actual/expected, root cause by code reading, recommended tests) are in these files — read them first:
- docs/superpowers/tasks/2026-12-07-epmcdme-18473-18474-18475-analytics-fixes/ticket-18473.local.md — open Claude Code session stopped as resume_unknown ("resumed or forked") when the background destination moves to another environment/login (`codemie proxy connect --profile`); evidence-record key (api_identity, owner_hash, session_id) of the CURRENT destination (claude-code-otlp.plugin.ts ~268-282) misses after the move → stopSession(key,'resume_unknown'); pin rule in identity-fields.ts ~110-112 never reached. Expected: rest of the session goes to the new destination's project; old queued turn held for an env-1 proxy and dropped after 24 h.
- ticket-18474.local.md — proxy daemon restart/kill while a hook batch is in flight: new daemon finds the previous process's sendCheckpoint and stops the session with response_unverified (owedStop() in stop-intent.ts); status says "Rejected by backend". Expected at-least-once: re-send the interrupted batch (backend dedupes by event id), session continues, status doesn't blame backend. Note EPMCDME-17233 fixed the same stop for two concurrent processes — find that fix and keep its protection (true concurrent senders) intact while distinguishing a dead previous process.
- ticket-18475.local.md — CoworkEventProducer.run() (src/telemetry/runtime/cowork/CoworkEventProducer.ts ~140) returns early while preferences disabled (and for an excluded folder) without advancing the session's read offset, so after enable it back-fills. Expected: lines recorded while disabled/excluded are never collected (offset moves to end).

(Caller also asked: reproduce each bug before fixing; confirm root cause with file:line; list neighbouring tests/helpers; describe the minimal failing test; list open design decisions.)

---

## 2. Codebase Findings

All three bugs were **reproduced** with temporary vitest files (5 assertions, all passed against current code `cb973a1a`; files deleted afterwards, tree unchanged).

### Existing Implementations

**Purpose A (18473): a session open across a destination move keeps publishing, to the new destination's project.**
- `ClaudeCodeOtlpPlugin.transitionGate` — `src/agents/plugins/claude-code-otlp/claude-code-otlp.plugin.ts:240-301`. Key = `recordKey(id.api_identity, id.owner_hash, sessionId)` (:279), `id` from `currentEvidenceIdentity(this.destination)` (:242). Rules: stopped → stop (:280); `stamp_invalid` record → `resume_unknown` (:286); **no record + not `SessionStart` startup/clear + no pending-owner/ownerless marker → `stopSession(key,'resume_unknown')` (:288-293)**. Root cause **holds**: after the move `id` names env-2/owner-2, key misses. Reproduced: record under `(api, owner, s1)`, identity switched to env-2 → `'stop'`, marker reason `resume_unknown`; same for another owner on the same env.
- `currentEvidenceIdentity` — `src/agents/core/evidence/hook-identity.ts:15-28`: identity from `resolveHookCredentials({destination})`, i.e. the *current* stored destination's login.
- `recordKey` / `readRecord` / `hasRecordForSession` / `recordForSession` — `src/agents/core/evidence/record-store.ts:84, 205, 234, 249-257`. `recordForSession(sessionId, apiIdentity?)` already scans all record files by `session_id` (cap `evidenceRecordMaxFiles()` = 20 000, `spool-config.ts:38-41`). Today used only on the ownerless branch (`plugin.ts:262`) and `frozenProfileOf`.
- Session project pin — `src/agents/core/session-project-pin.ts:22-28,109-143`; `analyticsProjectOr` — `src/agents/core/event-fields/identity-fields.ts:166-185`: a `proxy` pin stores `binding = spoolSegment(storedDestination)`; a pin under another binding is ignored and re-pinned to the new destination's project. Covered only at pin level (`event-fields/__tests__/identity-fields.destination-pin.test.ts`), never end-to-end through the gate.
- `stampEvidence` — `src/agents/core/evidence/stamp.ts:204-260`: `createOrRead` under the current key; if the gate let the hook through, it would create a second record for the session under env-2 with the newly resolved project.
- Daemon side: background hook batches are spooled at the **spool root** (`otlp-intake.ts:197-206`, segment only for session proxies). `applySessionEvidenceLocked` (`tick-processor.ts:93-113`) reads the record at `forwarderIdentity(credentials)` (daemon's current login); a marked session with no record there → `stamp_invalid` hold (`session-project.ts:112-113`), lost after `heldRetentionMs()` = 24 h (`spool-config.ts:48-49`). This is the ticket's "30 sessions held stamp_invalid".
- Project binding per root session — `decideProject`/`applyProjectDecision` (`session-project.ts:160-198`): a second distinct `codemie_project_name` in the same session's hooks → `projectConflict`, sealed prefix of the first project flushed hooks-only, rest discarded (`evaluateProjectPolicy`, :267-300).

**Purpose B (18474): a send interrupted by daemon death is retried, not stopped.**
- `owedStop` — `src/providers/plugins/sso/proxy/plugins/otlp-spool/stop-intent.ts:23-25`: `status.sendCheckpoint && !inflight.has(key)` → `'response_unverified'`. `inflight` is a per-process `Set` (:17). Root cause **holds**.
- `beginSend`/`endSend` — `stop-intent.ts:31-62`; called by forwarder `attempt()` for new-contract sends only (`forwarder.ts:208`) and after outcome (`forwarder.ts:291`, `keep = stopUnrecorded`).
- Consumers of `owedStop`: `applySessionEvidenceLocked` (`tick-processor.ts:100-104`, writes marker via `tryStop`, then `stopped:` true at :110) and `stopIntentPending` (`stop-intent.ts:96-109`) called from `sendGuard` (`evidence-send.ts:42`).
- Concurrency protection (the EPMCDME-17233 fix, inferred): `processSessionTick` holds a cross-process pid lock `<status>.forward.lock` (`acquireForwardLock`, `forward-lock.ts:5`; `tick-processor.ts:258-272`) "so a live send cannot be mistaken for an interrupted one by another tick". Introduced in `67cd158d` (#806, commit names EPMCDME-17142; replaced an in-memory `currentlyForwarding` set). No commit or doc names 17233. Stale lock reclaimed only when holder pid is dead (`src/utils/pid-lock.ts:75-80`). `processSessionTick` is the only caller of `forwardSession` (`tick-processor.ts:372-373`; entry `otlp.plugin.ts:311`).
- Reproduced: seeded new-contract session, `sendCheckpoint: true` on disk, fresh module graph (restart) → `processSessionTick` + `forwardSession` → marker `response_unverified`, **zero fetches**.
- Status rendering: `BACKEND_STOP_CODES` includes `response_unverified` → `state: 'rejected'` (`src/cli/commands/proxy/session-state.ts:60, 82-85`) → label "Rejected by backend" (`session-lines.ts:28`). User notice text `claude-code-otlp.notice.ts:18`.

**Purpose C (18475): Cowork lines written while disabled/excluded are never collected.**
- `CoworkEventProducer.run` — `src/telemetry/runtime/cowork/CoworkEventProducer.ts:118-167`: `if (!preferences.value.enabled) return;` (:140) and `if (await isProjectExcluded(...)) continue;` (:151), both before `runSession`; corrupt prefs (:132-138) and `!hooksOnlyForwardAllowed()` (:141-147) also return early. Root cause **holds** for disabled and (ticket said "not run") **excluded**: reproduced both — nothing spooled while off, the off-period lines spooled after the switch reopened.
- Two independent read positions per session: producer cursor `offsets` (`cowork-cursor.ts:13-20`, `process()` :300-347) **and** the transcript orchestrator parse state used by `openMainTranscriptPass`/`openSubagentPass`/`openSessionEndPass` (`claude-code-otlp/transcript/orchestrator.ts:1197, 1549, 1613`, `loadParseState`), which yields the usage/summary events.
- A session first seen while off has no cursor; first processing reads from 0 with the 7-day backfill window (`process()` :324, `desktopAnalyticsBackfillDays`). Sessions are listed only with a served mark or cursor (`listSessions` :207-209).

**Other touched code**: `writeStop`/`isStopped`/`STOP_REASONS` (`src/agents/core/evidence/stop-marker.ts:16-20,84`); `holdOrLose` (`session-project.ts:61-69`).

### Decisions Already in the Code

- Record key is destination-specific by construction (`recordKey(api, owner, session)`); stop markers, verdicts, publication mode, accepted markers are all keyed by it (`record-store.ts:113-130`). Alternative (destination-independent key) not found.
- **Deliberate guard against a second record mid-session**: test `claude-code-otlp.transitions.test.ts:506-521` "a later change of account cannot create a second one mid-session" (account change without destination move → no second record). Any 18473 fix that admits "some record exists for this session" must keep this test.
- Pin binding = `spoolSegment(stored destination)` (`identity-fields.ts:172`): a durable fact of which destination a session's project was taken under — the one existing place that records "session opened under destination X".
- Background sessions live at the spool root; the daemon judges every root session by its *current* login (`tick-processor.ts:93`); segments exist only for session proxies (ARCHITECTURE-PROXY §6.15).
- Leftover checkpoint ⇒ stop is a **privacy-conservative** choice (`stop-intent.ts:7-12, 22`): it is also the only durable trace when an unverified answer arrived but neither marker nor status could be written (`endSend(..., keep=true)`). Test `privacy-continuity.test.ts:293-319` asserts exactly that disk state (checkpoint, no intent) → `response_unverified` after restart. A killed-mid-flight daemon leaves the **identical** disk state.
- Cowork: comment `DesktopTelemetryRuntime.ts:154` (from #846, EPMCDME-17411) — "Analytics off: only the Cowork producer runs, which applies the switch itself. What Desktop writes meanwhile is sent after enable".
- Claude Code hooks: every enable/disable bumps `collectionGeneration` (`analytics-targets.ts:107`), so an open recorded session stops as `generation_changed`; an excluded known session gets a `scope_excluded` marker "so returning cannot backfill" (`plugin.ts:340-354`).

### Task Statements Checked Against the Code

- 18473 "key of the CURRENT destination misses → resume_unknown": **holds** (plugin.ts:279-293; reproduced).
- 18473 "pin rule identity-fields.ts:110-112 never reached": **holds** — doc at :107-112, logic at :166-185; reached only from the stamp, after the gate.
- 18473 CHANGELOG 0.17.6 (line 28) "takes the new destination's project for the rest of the session": **contradicted** end-to-end; holds at pin level only.
- 18473 Expected "turn queued for env-1 is held for an env-1 proxy and dropped after 24 h": **contradicted** — root-spooled; the env-2 daemon holds it `stamp_invalid` (then `publication_stopped` once a marker exists) and drops it after 24 h; no proxy ever "holds it for env-1". The "within 24 h" retention part holds (`spool-config.ts:48`).
- 18474 "owedStop() finds previous process's checkpoint": **holds** (reproduced). "17233 fixed two concurrent processes": the forward lock (`tick-processor.ts:264`) **holds** as the protection; the ticket id is **unverified** in repo history.
- 18474 "status says Rejected by backend": **holds** (`session-state.ts:60`).
- 18475 root cause (disabled): **holds**; excluded: **holds** (reproduced).
- 18475 "Claude Code hooks and Desktop chat metrics of the same period are correctly never sent": hooks **hold**; **Desktop chats contradicted** — `DesktopTelemetryRuntime.test.ts:3066-3103` asserts "sends what a tracked chat gained while off once analytics are enabled" and "sends a chat opened while off in full once analytics are enabled"; `:3105` "leaves the chat's record to be delivered after enable".
- `disable` description "Stop all analytics collection … covers hooks, Cowork and Claude Desktop chats" (`analytics-command.ts:304`, `analytics-hints.ts:113`): wording; not a statement about back-fill.

### Consumers of Changed Contracts

- `owedStop`: `tick-processor.ts:100,110`; `stopIntentPending` → `evidence-send.ts:42`. `holdsCheckpoint`: `tick-processor.ts:103`. `SessionStatus.sendCheckpoint`: `session-status.ts:130,398`; tests `privacy-continuity.test.ts:223,273-318`, `session-status-atomic.test.ts`.
- `transitionGate` record lookup: `recordGate` (`plugin.ts:313-334`), `onUntrackedHook` (:345-354) use the same current-identity key; `hasRecordForSession` (`plugin.ts:262`).
- `response_unverified` stop code: `session-state.ts:60,112`, `notice.ts:18`, `delivery-state.ts:199`, `session-project.ts:35`.
- Cowork early-return: tests `CoworkEventProducer.test.ts:450-462` (AC14), `:487-500`, `:1166-1174` assert "nothing appended" only — none asserts the cursor stays put.

### Architecture and Layers Affected

- Agent plugin layer: `claude-code-otlp.plugin.ts` (gate); core evidence (`record-store.ts`, `hook-identity.ts`, `session-project-pin.ts`).
- Proxy daemon / otlp-spool: `stop-intent.ts`, `tick-processor.ts`, `forwarder.ts`, possibly `session-project.ts`, `classification.ts`.
- Telemetry runtime: `cowork/CoworkEventProducer.ts`, `cowork-cursor.ts`, orchestrator parse state.
- CLI reporting: `session-state.ts` (status/doctor wording).

### Integration Points

- Stored destination `~/.codemie/background-destination.json` (`readStoredDestination`) feeds hook identity, pin binding, daemon forwarding login (`spool-walk.ts:43-56`).
- Backend dedup by `event_id` (assumed by ticket 18474; **unverified** in repo).

### Patterns and Conventions

- `OtlpAgentAdapter` gate → stamp → `recordGate` flow (`OtlpAgentAdapter.ts:179-321`); never-throw helpers returning reason codes; atomic create-once markers (`publish`, `record-store.ts:262`); per-session lock (`withSessionLock`) + cross-process forward lock.

---

## 3. Documentation Findings

### Guides and Architecture Docs
- `docs/ARCHITECTURE-PROXY.md` §6.15: background vs session proxy, spool segments; background sessions at root.
- `docs/ARCHITECTURE-OTLP-PLUGIN.md`: adapter dispatch contract (not changed by these bugs).
- `.ai-run/guides/testing/testing-patterns.md`: Vitest, dynamic import after mocks.

### Architectural Decisions
- CHANGELOG 0.17.6 (now released, `[Unreleased]` is empty): line 28 (destination move), line 29 (24 h held batches), line 46 (held hook events sent after sign-in).
- `stop-intent.ts:7-12` module comment (stop durability); `tick-processor.ts:262-263` (forward lock rationale); `DesktopTelemetryRuntime.ts:154`.

### Derived Conventions
- Each fix ships with a unit test in the existing harness and a CHANGELOG `[Unreleased]` line.

---

## 4. Testing Landscape

### Existing Coverage
- `src/agents/plugins/claude-code-otlp/__tests__/claude-code-otlp.transitions.test.ts` — gate; helpers `setup()` (`gate`, `key`, `record`), `identityMock`, `signInAs`, `runHook`, `forwardedSessions`, `recordOf` (:46-55, :272-309). **Repro for 18473**: `await t.record(); identityMock.mockResolvedValue({api_identity:'https://two.example.com', owner_hash: owner}); expect(await t.gate(hook())).toBe('stop')` + marker reason `resume_unknown` (fails after fix). End-to-end variant via `runHook` + `forwardedSessions`.
- `src/agents/core/event-fields/__tests__/identity-fields.destination-pin.test.ts` — pin binding (`store(project, env, owner)` helper).
- `src/providers/plugins/sso/proxy/plugins/otlp-spool/__tests__/privacy-continuity.test.ts` — real spool/forwarder/tick; `daemon()` = restart (:115-126), `seed`, `newContract`, `send`, `markerReason`, `json`, `io.failStop/failStatus`. **Repro for 18474**: `seed(d,newContract)`; write `sendCheckpoint:true`; `restarted = await daemon()`; `processSessionTick` → marker `response_unverified`, `fetchMock` not called. Must coexist with :293-319.
- `tick-processor.test.ts`, `forwarder-contract.test.ts:253-259`, `consent-refusal.test.ts:270-364` (forward-lock mocking pattern).
- `src/telemetry/runtime/cowork/__tests__/CoworkEventProducer.test.ts` — temp HOME/CODEMIE_HOME + `installCoworkFixture`; helpers `newProducer`, `settle`, `spooled`, `events`, `mainPath`, `userLine`, `assistantLine`, `appendFileSync`. **Repro for 18475**: `settle` → write `{enabled:false}` (or `{excludedProjects:[home]}`) → append user+assistant lines → `settle` (nothing) → reopen → `settle` → new events appear.
- `src/telemetry/runtime/__tests__/DesktopTelemetryRuntime.test.ts:3066-3120` — Desktop chats back-fill after enable (by design).

### Testing Framework and Patterns
- Vitest 4.1 (`--project unit`), `vi.hoisted` mocks, `vi.resetModules()` per test, fake `Date`, temp dirs.

### Coverage Gaps
- No test of a destination move through the gate or daemon; no test of a killed-mid-flight daemon distinct from storage failure; no Cowork test asserting cursor position across disable/exclude.

---

## 5. Configuration and Environment

### Environment Variables
- `OTLP_HELD_RETENTION_MINUTES` (default 1440), `CODEMIE_EVIDENCE_RECORD_MAX_FILES` (20 000), `CODEMIE_EVIDENCE_RECORD_IDLE_DAYS` (90), `CODEMIE_DESKTOP_ANALYTICS_BACKFILL_DAYS`, `OTLP_ALLOW_HOOKS_ONLY_FORWARD`.

### Configuration Files
- `~/.codemie/claude-analytics.json` (`enabled`, `excludedProjects`, `collectionGeneration`); `~/.codemie/background-destination.json`; `analytics/state/evidence/*.json|.stop.json`; `analytics/state/<id>.cowork.json`.

### Feature Flags and Deployment Concerns
- None specific; daemon restart is triggered by `connect --profile`.

---

## 6. Risk Indicators

- 18473: the pin binding/CHANGELOG promise cannot be met by the gate alone. Speculative: once the gate admits the session, the env-2 hook lines (proj-c) land in the same root spool session as proj-a → `projectConflict` (`session-project.ts:160-198`), discarding proj-c lines and flushing the proj-a sealed prefix (incl. the env-1 queued turn) via the env-2 daemon.
- 18473: the env-1 queued turn has no "held for env-1" mechanism at root; today it is held `stamp_invalid` by the env-2 daemon. Keeping it for env-1 needs per-destination separation not present for background sessions.
- 18473: guard test `transitions.test.ts:506` (no second record after account change) constrains a scan-by-session fix.
- 18474: a leftover checkpoint is the only durable stop trace in the storage-failure case (`privacy-continuity.test.ts:293`); a re-send could publish one more batch to a backend whose earlier answer was unverified. Privacy-sensitive (CHANGELOG marks attribution changes CRITICAL).
- 18474: a re-send after restart may cover a larger range than the interrupted one (bytes appended since) unless the range is recorded.
- 18475: two read positions (cowork cursor + orchestrator parse state) both must move; a session first seen while off has no cursor and would otherwise be read from 0 with 7-day backfill.
- 18475: fixing Cowork makes it differ from Desktop chats, which back-fill after enable by design (`DesktopTelemetryRuntime.test.ts:3066-3103`, comment `:154`); the ticket's statement about Desktop chats is contradicted.

Open design decisions (for the user):
1. 18473 old-destination queued batch: hold/stamp for env-1 (needs per-destination root separation or a range-level destination stamp) vs re-target to env-2 vs drop.
2. 18473 old-record lookup: scan by `session_id` across keys (`recordForSession` exists) vs a destination-independent session index vs using the pin's stored `binding` to tell "destination moved" from "account changed under the same destination" (needed to keep test :506).
3. 18473 project conflict at root when the new project differs: split, re-bind, or accept the conflict.
4. 18474 dead vs live previous sender: forward-lock already excludes live concurrent ticks; options — pid/start-time stored in the checkpoint, daemon generation id, or a two-phase checkpoint (`sent`/`answered`) so only a pre-answer death re-sends; and what to do when storage failed after an unverified answer.
5. 18474 re-send scope: exact interrupted range vs whatever is pending; status wording for an interrupted send.
6. 18475: skip at disable time vs at enable time (producer only observes state per run; a daemon down across the switch sees neither); exclude→include also skip; corrupt prefs / hooks-only-off — keep back-fill or skip; a session started entirely while off — skip whole session (incl. `session.start`) or only lines.

---

## 7. Summary for Complexity Assessment

Three independent fixes in three layers. 18474 (otlp-spool `stop-intent.ts`, touching `tick-processor.ts`/`forwarder.ts`/`session-state.ts`) and 18475 (`CoworkEventProducer.ts`, plus the orchestrator parse state) are localised: each root cause is confirmed at a single line (`stop-intent.ts:24`; `CoworkEventProducer.ts:140,151`) and reproduced with an existing harness (`privacy-continuity.test.ts`, `CoworkEventProducer.test.ts`). 18473 is the large one: the gate miss (`claude-code-otlp.plugin.ts:288-293`) is confirmed and reproduced, but the documented outcome also depends on daemon-side behaviour — root-spooled background sessions are judged by the daemon's current login (`tick-processor.ts:93`) and a second project in one session triggers the project-conflict path (`session-project.ts:160-198`) — so the fix surface likely spans the plugin, evidence store and spool.

Test posture is strong: rich real-filesystem harnesses exist for all three, with helpers ready for the reproducing tests; gaps are exactly the three scenarios. Existing tests encode deliberate counter-decisions that the fixes must reconcile: no second record after an account change (`transitions.test.ts:506`), checkpoint-after-restart ⇒ stop for storage failure (`privacy-continuity.test.ts:293`), and Desktop chats back-filling after enable (`DesktopTelemetryRuntime.test.ts:3066`).

Key risks: privacy trade-off in 18474 (re-send vs conservative stop), destination separation for root-spooled background sessions in 18473, and cross-client consistency in 18475. Six open design decisions are listed in Section 6.

---

## 8. External References

- `docs/superpowers/tasks/2026-12-07-epmcdme-18473-18474-18475-analytics-fixes/ticket-18473.local.md` — resolved. Precondition main `6dc5335b`/`2296b181`. Actual: `resume_unknown`, hold `publication_stopped`, nothing sent to either env, status `proj-a · <environment 2> (current destination) · Not sent yet`; background sessions spooled under env-1 held `stamp_invalid` (30 in one run); same-env project change works. Expected: rest to new destination's project; env-1 turn held for an env-1 proxy, dropped after 24 h; no "resumed or forked" message. Tests: unit gate (old-key record, env move and owner move → not stopped, stamped for new destination); unit old batch held, dropped after 24 h, never `resume_unknown`; integration.
- `ticket-18474.local.md` — resolved. Not a #956 regression (0.17.5 same; `stop-intent.ts`, #766, 2026-11-07). Actual: new daemon finds `sendCheckpoint` → `response_unverified`, marker written, nothing more sent, status "Rejected by backend (response_unverified)" though backend logged 200. Expected: at-least-once re-send (backend dedupes by event id), session continues, status does not blame backend. Tests: unit stop-intent/tick (previous process's checkpoint → re-send); integration restart during slow send, all events once.
- `ticket-18475.local.md` — resolved. Code from 2026-11-12 (`8c37711a`). Actual: off-period turn sent within a minute of `enable` (4 event lines); a session run entirely while off sent after enable + restart. Expected: what is recorded while disabled is never collected. Tests: unit lines appended while disabled skipped (offset to end), only post-enable sent; same for exclude→include. Related EPMCDME-17411, EPMCDME-17128.
