# EPMCDME-19108: reduce native telemetry in local-folder mode

**Goal:** In local-folder mode (`proxy-daemon --mode local`), a reduced session's native OTLP JSON (logs/metrics/traces) is reduced before it goes into `~/.codemie/analytics/sessions/`, the same as on the project route.

**Architecture:** (1) `appendSpool` persists the hook's reduction decision for a hooks intake that binds no project (`projectNames === undefined`) and still binds no project. (2) The folder move decides reduction per session from the status, the spool hooks, or the stamp on hook records already in the folder (late arrival). (3) If none of those gives a decision, the move holds the session (`unbound`). The hold is bounded and settles fail-closed with the forwarder's rule.

**Tech:** TypeScript ESM, Vitest. Paths are relative to `src/providers/plugins/sso/proxy/plugins/` unless they start with `src/` or `docs/`. Test files are in the sibling `__tests__/`. Commit per task using the repository's existing convention.

## Acceptance criteria
- With the local folder as destination and a session whose hook stamps `analytics_reduction: true`, the folder's `*.otel_logs/metrics/traces.jsonl` contain no `full_command`, `tool_input`, `tool_parameters` values or description text. Delivery by `analytics sync run` is therefore reduced too.
- Local mode still binds no project (`local-analytics.plugin.test.ts:176` stays green).
- Native data of a reduced session that arrives after its hooks were moved (spool status deleted) is reduced too.
- Native data of a session with no reduction decision is not copied unreduced. It is held, and after `heldRetentionMs()` it settles fail-closed.
- Sessions without the stamp are copied unchanged, as today. The project route (forwarder) behaves as before.
- `docs/PROXY-AND-ANALYTICS.md` describes the actual behaviour.

## Review focus
- A hooks file left by a pre-fix daemon has stamps in the spool but no decision in the status. The first local append rescans it (`readHookReduction`).
- An unstamped hook batch arrives late, after a stamped batch was already moved. The folder stamp must still win, so the decision order is "on" first.
- A folder hooks file that does not decode must hold the session, not settle it "off".
- In local mode `otlp-intake.ts:478` now drops protobuf for reduced sessions, and `copilot-usage-enrichment.ts:133` now sees `reduction`. Both are intended: `.bin` is never moved to the folder (`analytics-folder.ts:35`), and enrichment should be reduced.
- A resumed move must repeat the decision in its marker (`marker.reduced`). It must not decide again.

---

### Task 1: Persist the reduction decision in local mode
**Files:** Modify `otlp-spool/spool-io.ts:299-355` and `otlp-spool/session-status.ts:84-97,~385-405`. Tests: `otlp-spool/__tests__/analytics-folder.test.ts:174-197`, `__tests__/local-analytics.plugin.test.ts`, `otlp-spool/__tests__/spool-io.test.ts`.
**Produces:** `SessionStatus.reductionScanned?: true`, sticky, persisted and parsed like `reductionSettled`. It means the session's hooks were scanned for the stamp without a project bind.

Test-first: yes — a hooks append with `projectNames` undefined and `reduced: true` leaves `status.reduction === true`, and the folder move then reduces native logs.

- [ ] In `analytics-folder.test.ts:183`, pass `undefined` instead of `[]` as the project names (local mode). Expect it to fail: `on.otel_logs.jsonl` contains `acme`.
- [ ] In `spool-io.test.ts`, add `appendSpool('s', 'hooks', line, undefined, { reduced: true })` and expect `status.reduction === true`, `status.reductionScanned === true` and `status.project === undefined`. Add a second case: a hooks file written before the status existed (stamped line, status deleted) gets `reduction: true` after the next local append, through the rescan.
- [ ] In `local-analytics.plugin.test.ts`, post a stamped hook event and a Claude-style log record with `tool_parameters` `{"full_command":"cat /nope/SECRET-CMD","description":"SECRET-DESC"}` through the started interceptor. Age the session and run `sweepToFolder()`. Expect the folder's `otel_logs` to contain neither `SECRET-CMD` nor `SECRET-DESC`, and the status/folder to have no `project`.
- [ ] Implement a branch in `appendSpool` for `stream === 'hooks' && projectNames === undefined`, under the same lock and status-before-bytes order as `:299-340`:
  - read or create the status;
  - when `!status.reductionScanned` and the file exists, set `reduction = true` if `readHookReduction(sessionId)` finds a stamp;
  - set `reduction = true` when `reduced`, and set `reductionScanned = true`;
  - reset `cursors.hooks` to 0 when the file was recreated;
  - write the status, then append.
  
  Do not touch project fields. Update the `AppendSpoolOptions.reduced` doc.
- [ ] Run `npx vitest run` on the three test files. All pass, including `local-analytics.plugin.test.ts:176`.

### Task 2: Late native data takes the stamp from the folder hooks
**Files:** Modify `otlp-spool/hook-record-format.ts:198-238` and `otlp-spool/analytics-folder.ts:229-259`. Tests: `hook-record-format.test.ts`, `analytics-folder.test.ts`.
**Produces:**
- `decodeHookRecord` returns `analytics_reduction?: true` (only when it is true). It is true for a top-level attribute `analytics_reduction` with `boolValue: true`, or for that key inside the `raw` attribute's `kvlistValue`, mirroring `hookEventReduced`.
- `async function folderReductionLocked(sessionId: string, status: SessionStatus, spool: SpoolState, now: number): Promise<'on' | 'off' | 'unbound'>` in `analytics-folder.ts`.

Test-first: yes — after a stamped session is moved and its status deleted, a later `logsJson` append for that session is reduced in the folder.

- [ ] Test (`hook-record-format.test.ts`): `decodeHookRecord(encodeHookRecord({type, analytics_reduction: true}, …))` has `analytics_reduction: true`. The same for the stamp under `raw`. An unstamped record has no such key.
- [ ] Test (`analytics-folder.test.ts`):
  - Move a stamped local session, so the spool is empty.
  - Append `native` (`:175`) as `logsJson` only, then age, past and sweep.
  - Expect the second `otel_logs` line to have no `acme`.
  - Variant: also append an unstamped hook batch locally before the second sweep. The result is still reduced.
- [ ] Implement `folderReductionLocked` in this order:
  1. Return `on` if `status.reduction` is set or any `readFolderHookRecords(sessionId)` record has `analytics_reduction`.
  2. Return `off` if `reductionScanned`, `projectScanned` or `reductionSettled` is set.
  3. If the spool has hooks (`spool.streams.hooks.size > 0`), use `readHookReduction`: persist `reduction`/`reductionScanned` and return `on`/`off`.
  4. Return `off` if the folder hooks decoded to at least one record.
  5. Otherwise return `unbound`. For now, treat it as `on`; Task 3 replaces this.
  
  In `startMove` (`:256`), set `reduced: decision === 'on'`. `copy()` stays as is.
- [ ] Run the two test files plus `analytics-folder.test.ts`. They pass.

### Task 3: Hold a session with no decision, settle fail-closed, and update the docs
**Files:** Modify `otlp-spool/spool-io.ts:376-394`, `otlp-spool/analytics-folder.ts` (`startMove`), `docs/PROXY-AND-ANALYTICS.md:166,176` and `docs/ARCHITECTURE-OTLP-PLUGIN.md` §10 (`:420-439`). Tests: `analytics-folder.test.ts`, `spool-io.test.ts`.
**Produces:** `export async function holdOrSettleReductionLocked(sessionId: string, status: SessionStatus, now?: number): Promise<'on' | 'off' | 'unbound'>`. It is the current `unboundSince` / `heldRetentionMs()` / settle tail of `reductionFieldLocked`, extracted. `reductionFieldLocked` calls it and maps the result back. Forwarder behaviour does not change.

Test-first: yes — a session whose only folder hooks line does not decode, with native JSON in the spool, is not moved. It moves reduced once `heldRetentionMs()` passes and a project is opted in.

- [ ] Tests (`analytics-folder.test.ts`):
  - (a) Folder hooks file = one garbage line; the spool has `native` logs. After the sweep, the `otel_logs` folder file is absent, the spool still holds the session and `unboundSince` is set.
  - (b) Advance past `heldRetentionMs()` with a non-empty opted-in list. The move is reduced.
  - (c) The same with the global setting off and no opted-in projects. The data is copied whole.
  
  `spool-io.test.ts:982` (unbound hold) stays green.
- [ ] Implement:
  - `folderReductionLocked` step 5 returns `holdOrSettleReductionLocked(...)`.
  - In `startMove`, return `null` (no marker, session kept) when the decision is `unbound`.
  - Log the hold with `logger.debug` and `sanitizeLogArgs`.
  - Cite EPMCDME-19108 in the comments.
- [ ] Docs:
  - `PROXY-AND-ANALYTICS.md:166,176`: native OTLP in the local folder is reduced at the move. Late data uses the folder hook stamp. A session with no decision is held, then settled fail-closed. Files already delivered are not rewritten.
  - `ARCHITECTURE-OTLP-PLUGIN.md` §10: the decision is also bound in local mode without a project, and the folder move is a second consumer.
- [ ] Run `npx vitest run src/providers/plugins/sso/proxy/plugins`. All pass.
