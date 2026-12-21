# Technical Research

**Task**: proxy analytics owner-hold doctor
**Generated**: 2026-12-21
**Research path**: filesystem

---

## 1. Original Context

Jira EPMCDME-18451 (Bug, In Progress): "[CLI Analytics] Owner-mismatch hold shows different fixes in status, restart and doctor, and a fix that cannot release the old owner's sessions".
User request: look at the ticket comment — this bug was already partly fixed (PR #977, commit cc075715, on top of #956 which introduced the hold), but some points remain. Check the comment first, reproduce locally, and only then think about fixes.

Ticket description:
Precondition: isolated HOME, loopback stand-in CodeMie backend, accounts u1 and u2 on one environment. `codemie proxy connect --claude-otlp --yes --profile p1` as u1 → destination owner = u1.
Steps: 1) Sign in as u2 on same env, `codemie proxy restart`, run plain `claude -p`. 2) `codemie proxy restart`, `proxy status`, `proxy doctor`. 3) `codemie proxy connect --claude-otlp --profile p1`, doctor again.
Expected: One fix, same in restart, status and doctor. It names the account the held data belongs to, e.g. "N sessions belong to u1@…: sign in as u1 and run codemie proxy connect --profile p1, or they are dropped after 24 h". After the owner changes, old owner's held sessions say so and do not repeat a fix that cannot work.
Recommended tests: unit for cli/commands/proxy/session-state.ts and doctor plan — same fix text naming the owner across status/restart/doctor; after stored destination owner changes, previously-held sessions get a state naming that owner and the 24h drop.

QA comment (Klim Starykau, 2026-12-17) — Status PARTIALLY FIXED after #977 (CLI 0.17.10):
- After fix: restart/status/doctor finding/doctor session line all show one fix `codemie profile login --url <E>` (wording "sign in as the destination's owner"). PASS.
- After `proxy connect` as B, A's held session in doctor: "Not sent yet — held for an earlier account or destination: the current destination cannot send it; deleted 24h after it was held unless that account's destination is restored". PASS.
- NOT MET: the fix does not name the account the held data belongs to. Restart, status and doctor finding say "the destination's owner"; A's session after connect says "an earlier account or destination". No output prints the account.
- The environment column of A's held session reads `unknown` after connect (before connect it shows the environment URL).
- #977's technical analysis claimed the previous owner's email cannot be recovered from a held entry (its folder is a hash), and that the destination owner is a stored field already shown elsewhere. No ticket decision accepts generic wording.
- What is needed: name the account where the destination's owner is known (restart, status, doctor finding), or record that the generic wording is accepted.
- QA caveat: held session was queued via daemon code (`enqueuePendingOwner`, `spoolSegment`) because a real `codemie hook` run did not queue one in their setup.
- Not checked: real hook-driven hold, several held sessions of different owners after daemon restart.

---

## 2. Codebase Findings

Repo state: branch `fix/analytics-held-session-owner-account`, up to date with `origin/main` (`1a2e09bb`); #977 = `cc075715`.

### Existing Implementations

**Purpose A — tell the user whose account the held data belongs to (current destination).**
- `StoredDestination` (`src/cli/commands/shared/analytics-collection/stored-destination.ts:21-27`): `{project, environmentUrl, owner, loginUrl, savedAt}` in `~/.codemie/background-destination.json` (path `storedDestinationPath()` :42). `owner` is the verified email of the login at connect time (`connect-destination.ts:347`). No profile name is stored.
- Already displayed: `describeDestination()` (`connect-destination.ts:367`) prints `project P on host (owner)` with `sanitizeDisplayText`; used in the connect replace prompt/`--yes` line (:427, :439-440). Docs show `<owner>` in connect access-check messages (`docs/PROXY-AND-ANALYTICS.md:92`).
- Not displayed by: `storedFindings()` (`src/cli/commands/proxy/analytics-project-report.ts:119-143`) — the single producer for restart, start, connect, `proxy status` and doctor's "Analytics connectors" finding (importers: `restart.ts:22`, `start.ts:26`, `connect-orchestrator.ts:112`, `index.ts:22`, `analytics-status.ts:200`, `doctor/destination-sections.ts:9`). Message :124 `"... no login for environment <E> is signed in as the destination's owner"`, fix reason :130 `"sign in as the destination's owner"`, command from `loginRemedy(stored.loginUrl)`. `stored.owner` is in scope there but unused.
- Doctor/status session line for the same hold: `sessionState()` (`src/cli/commands/proxy/session-state.ts:179-182`) — binding `stored_segment` → `waiting_login` + `loginRemedy(storedLoginUrl)`. `SessionFacts` (:15-31) has `storedLoginUrl` but no owner field; `lineOf()` (`session-lines.ts:212`) passes only `stored.loginUrl` though `stored` (with `owner`) is in scope.

**Purpose B — tell the user whose data an old owner's held sessions are after the destination changed.**
- Held entry shape `PendingOwnerEntry` (`src/agents/core/evidence/owner-pending.ts:20-37`): `fp, agentName, api_identity, session_id, first_at, fields (EvidenceFields minus owner_hash), cwd, project_at_cwd, undelivered, events`. No owner/email field. Folder = `fpDirName(fp)` (first 32 chars) under `~/.codemie/analytics/state/owner-pending/`.
- Background hold binding = `spoolSegment({environmentUrl, owner})` (`destination.ts:129-132`): `dest-` + sha256(JSON[canonical env, lowercased owner]) truncated to 32 hex — one-way; the comment there states the name deliberately holds no part of the email and that "the readable values live in the session's destination record (mode 0600)".
- Session destination record (`otlp-spool/session-destination.ts`, `SessionAnalyticsDestination{project, environmentUrl, owner}` in `proxy-types.ts:13-17`) — written only by `claimSessionDestination()` (session proxies, and replay via `segmentDestination`). A background hook hold (`OtlpAgentAdapter.holdForOwner`, `OtlpAgentAdapter.ts:443-468`) writes no such record.
- Classification: `bindingOf()` (`session-lines.ts:99-113`): binding == current stored segment → `stored_segment`; a `dest-` binding the session's record names → `other_destination`; any other `dest-` binding → `earlier_destination`. Text for `earlier_destination` at `session-state.ts:196-202` ("held for an earlier account or destination ..."). `other_destination` (:187-194) uses `record.environmentUrl` for a login command.
- No history of previous stored destinations exists: `writeStoredDestination()` (`stored-destination.ts:130-139`) overwrites; callers `connect-destination.ts:466` (`destinationSaver`) and `local-replacement.ts:69`. The previous value is readable just before overwrite (`confirmConnectDestination`, `old`, :425-440).

**Purpose C — show the old owner's environment for its held sessions.**
- `lineOf()` (`session-lines.ts:183-201`): environment = `record?.environmentUrl`; else from `stored` only when not `heldForEarlier` (:191). Comment :190 "An earlier destination's environment is unknown without a record: never borrow the current one". Render `'unknown'` at `session-lines.ts:331`. Before connect the binding is `stored_segment`, so :196-199 borrows `stored.environmentUrl` → URL shows; after connect it becomes `earlier_destination` with no record → `null` → `unknown`.
- The entry itself carries the environment: `fields.api_identity`/`api_identity` = `apiIdentity(stored.environmentUrl)` at hold time (`stamp.ts:130`, `OtlpAgentAdapter.ts:457`), canonical form `proto://host/path` (`api-identity.ts:7-20`). Unused by `lineOf` for environment.

**Purpose D — a real hook run queues a held batch on owner mismatch.**
- Path: `processWithPolicy` (`OtlpAgentAdapter.ts:150-260`) → `transitionGate` (claude `claude-code-otlp.plugin.ts:280-337`) → `prepareForward` (:290-310) → `stampEvidence` (`stamp.ts:204-262`) → `resolveHookCredentials` (`hook-credentials.ts:45-50`) → stored kind → `credentialsOfStoredDestination` → `usableLoginFor` (`destination-login.ts:14-35`) null for u2 (owner hash mismatch, needs `/v1/user` via `withVerifiedOwner`) → `no_credentials` + `pendingForDestination` (:122-151) → `holdBinding` (`source==='background'` and stored) → `holdForOwner` → `enqueuePendingOwner`.
- Gate facts: SessionStart with `source` `startup`/`clear` is `freshStart` (:269-272) → continues and `markOwnerlessSessionStart`; later hooks with no identity continue only if `hasPendingOwnerSession`/`hasOwnerlessSessionStart`/record (:306), else `'stop'` (nothing queued). UserPromptSubmit with no identity first runs `ensureProxyAuth()` (:795-811) and blocks the prompt when it fails.
- Things that silently drop instead of hold: `pendingForDestination` returns `{}` if `hookTimeFields` throws (e.g. `ProjectUnresolvedError`, `stamp.ts:68`); `enqueuePendingOwner` returns false past 32 MB; `isTracked` false (allowlist) returns before anything; `holdBinding` returns null when no stored destination but a connection record exists.
- Covered by unit tests: `stamp.test.ts:167` ("a stored background destination with no usable login returns the pending hold bound to its destination (AC1)"), `owner-pending.test.ts`. No integration/e2e test drives a real `codemie hook` through it. Whether QA's run failed for a code reason is unverified.

### Decisions Already in the Code
- Spool folder names hash the owner so no email is on a path (`destination.ts:124-128`); readable owner lives in 0600 files. Alternative (plaintext) not taken; reason recorded inline.
- Earlier destinations never borrow the current environment (`session-lines.ts:190`) and a test pins `environment: null` for that case (`session-lines.test.ts:175-182`). Reason: avoid mislabelling; the entry's `api_identity` was not considered in the comment.
- Remedy convention: one hint via `renderHint` (`utils/hint.ts:11`), command quoted by `shellArg` or prose fallback (`loginRemedy`, `session-state.ts:171-177`); all display strings from files go through `sanitizeDisplayText`.
- `--json` `sessions[]` contract (`SessionLine`, `session-state.ts:43-55`; `docs/COMMANDS.md:332`): `id, mode, project, environment, lastDeliveryAt, state, environmentIsCurrent, reason, command, action`; no owner field.
- #977 decision record (`docs/superpowers/tasks/2026-12-07-epmcdme-18450-18451-test-isolation-owner-mismatch-hint/technical-analysis.md:47,123`): previous owner not derivable from an entry; "needs another source (e.g. destination history) or stays generic". No recorded acceptance of generic wording.
- Data direction: owner is stored per destination (stored record) and per session (session record, session-proxy only), never per held entry.

### Task Statements Checked Against the Code
- "#977's analysis claimed the previous owner's email cannot be recovered from a held entry" — holds (`owner-pending.ts:20-37`, `destination.ts:129-132`); a check is possible only by hashing a candidate email and comparing segments.
- "the destination owner is a stored field already shown elsewhere" — holds (`StoredDestination.owner`; `describeDestination`).
- "Restart, status and doctor finding say 'the destination's owner'" — holds; all from `analytics-project-report.ts:124,130`.
- "environment column reads `unknown` after connect" — holds; mechanism in Purpose C.
- "a real `codemie hook` run did not queue one" — unverified; code path exists and is unit-tested (Purpose D). Candidate local causes (not confirmed): SSO credentials keyed by URL in the shared macOS keychain (`security.ts:456-477`, keytar plus `.enc` file) leak across isolated HOMEs; `codemie hook` resolving a globally installed CLI rather than the dev build; hooks written to a different `CLAUDE_CONFIG_DIR`; project allowlist; `ProjectUnresolvedError` in `hookTimeFields`.
- Expected text "run codemie proxy connect --profile p1" — the stored record has no profile name; the current fix is `codemie profile login --url <loginUrl>`.

### Consumers of Changed Contracts
- `sessionState`/`SessionFacts`/`loginRemedy`: `session-lines.ts` (:202-214), `analytics-project-report.ts:33,127`, tests `session-state.test.ts`, `session-lines.test.ts`, `analytics-project-report.test.ts:229,257`.
- `storedFindings` text: printed by restart/start/connect/status/doctor (importers above); `doctor-compose.test.ts`, `analytics-project-report.test.ts`; `docs/PROXY-AND-ANALYTICS.md:98`.
- `SessionLine` (`--json`): `analytics-status.ts`, `doctor/delivery-sections.ts:156-170` (On-hold counts by state), `docs/COMMANDS.md:323-332`.
- `PendingOwnerEntry` readers: `listPendingOwnerEntries` (session-lines), `owner-pending-replay.ts` (`replayEntry` :89-115 validates fields), `hasPendingOwnerSession`, `sweepPending` (expiry by filename).
- `writeStoredDestination` callers: `connect-destination.ts:466`, `local-replacement.ts:69`.

### Architecture and Layers Affected
- CLI reporting: `cli/commands/proxy/session-state.ts`, `session-lines.ts`, `analytics-project-report.ts`, `doctor/*`, `connect-destination.ts`.
- Hook/agent core: `agents/core/OtlpAgentAdapter.ts`, `evidence/stamp.ts`, `evidence/owner-pending.ts`, `hook-credentials.ts`.
- Daemon spool: `otlp-spool/owner-pending-replay.ts`, `session-destination.ts`.
- Shared: `shared/analytics-collection/destination.ts`, `stored-destination.ts`.

### Integration Points
- `/v1/user` owner verification (`credential-owner.ts:85-91`) decides usability of a login for the destination; needs a backend (real or stand-in).
- Credential store: keytar + encrypted files under CODEMIE_HOME (`utils/security.ts`).

### Patterns and Conventions
- `Record<HoldReason, HoldRow>` exhaustive tables in `session-state.ts`; pure `sessionState(facts)`.
- Atomic writes (tmp+rename / `publish` strict) for all state files; never-throw readers returning `null`.
- `getCodemiePath()` for paths; `sanitizeDisplayText` on file-derived text.

---

## 3. Documentation Findings

### Guides and Architecture Docs
- `.ai-run/guides/architecture/architecture.md`, `testing/testing-patterns.md` (Vitest, dynamic-import mocking). `docs/COMMANDS.md:323-332` (session-line states and fixes), `docs/PROXY-AND-ANALYTICS.md:98` (status wording incl. "signed in as the destination's owner"), `docs/ARCHITECTURE-PROXY.md` §6.15.

### Architectural Decisions
- #977 task folder (above) and inline comments in `destination.ts:124-128`, `session-lines.ts:190`, `session-state.ts:184-186`.

### Derived Conventions
- User-visible wording is documented in `docs/COMMANDS.md`/`PROXY-AND-ANALYTICS.md`; changes to wording in code are mirrored there (as #977 did).

---

## 4. Testing Landscape

### Existing Coverage
- `cli/commands/proxy/__tests__/session-state.test.ts`, `session-lines.test.ts` (:160 earlier-destination action, :175 env null, :213-243 other-destination), `analytics-project-report.test.ts:229,242,257`, `doctor-compose.test.ts`.
- `agents/core/evidence/__tests__/stamp.test.ts:167-206`, `owner-pending.test.ts:362-374`, `OtlpAgentAdapter.test.ts:1155-1160`, `otlp-spool/__tests__/owner-pending-*.test.ts`.

### Testing Framework and Patterns
- Vitest; `session-lines.test.ts` uses real spool/queue/stored files in a temp CODEMIE_HOME with `vi.hoisted` stand-ins for daemon state, identity, record store (lines 13-60). Real-home guard: `tests/setup/real-home-guard.ts`, `tests/setup/unit-client-home.ts` (#977).
- Integration helpers: `tests/helpers/isolated-cli.ts` (private CODEMIE_HOME + user home, spawns real CLI), `sso-auth.ts` (writes SSO profile; real backend). No loopback stand-in CodeMie backend (`/v1/user`, analytics API) exists in the repo or in `~/.codemie-release-kit`.

### Coverage Gaps
- No test drives a real `codemie hook` (claude-code-otlp) through the stored-owner-mismatch hold end to end.
- No test with several held sessions of different earlier owners after daemon restart.
- No test asserts owner naming in any surface (none exists).

---

## 5. Configuration and Environment

### Environment Variables
- `CODEMIE_HOME` (state root, `utils/paths.ts:371-390`), `CLAUDE_CONFIG_DIR`, `OTLP_HELD_RETENTION_MINUTES` (held retention, default 24h), `CODEMIE_SESSION_ANALYTICS_*` (session-proxy destination, `destination.ts:51-64`), `CODEMIE_DEBUG`.

### Configuration Files
- `~/.codemie/background-destination.json` (stored destination), `~/.codemie/analytics/state/owner-pending/<binding>/<first_at>-<id>.json` (held entries), spool destination records (`spool-paths.ts` `destinationRecordFile`), `~/.claude/settings.json` hooks written by `proxy connect --claude-otlp`.

### Feature Flags and Deployment Concerns
- Credentials: keychain (keytar, service-wide, not HOME-scoped) plus encrypted files; keychain entries survive an isolated HOME.

---

## 6. Risk Indicators

- Owner email on CLI output: already printed by connect (`describeDestination`), but `--json` and doctor output may be shared in bug reports; spool paths deliberately avoid emails (`destination.ts:124-128`).
- Speculative: naming an earlier owner needs a readable owner kept beside held entries or a destination history, since entries and segment names hold only a hash; any new file joins the 0600/atomic-write conventions and `sweepPending` expiry.
- `session-lines.test.ts:175` pins `environment: null` for earlier destinations; changing it reverses a #977 decision recorded at `session-lines.ts:190`.
- Ticket's expected fix names `connect --profile p1`; stored destination has no profile field — wording vs data mismatch.
- Real hook-driven hold unverified; local repro risk from the shared macOS keychain and from a global `codemie` binary resolving the hook instead of the dev build.
- No stand-in backend in repo: `/v1/user` verification (`credential-owner.ts:85`) is required for both u1 and u2 in a faithful repro.
- Docs `COMMANDS.md:323-332` and `PROXY-AND-ANALYTICS.md:98` quote current wording and must stay in step.

---

## 7. Summary for Complexity Assessment

All user-visible wording for this hold comes from two places: `storedFindings()` in `analytics-project-report.ts` (restart, start, connect, status and the doctor finding) and `sessionState()` in `session-state.ts` fed by `lineOf()` in `session-lines.ts` (status/doctor session lines and `--json`). For the current destination, the owner email is already in scope at both sites (`StoredDestination.owner`) and is unused. For an earlier owner's held sessions, nothing on disk names the owner: held entries (`PendingOwnerEntry`) carry no owner, their folder is a one-way hash of (environment, owner), and background holds write no session destination record. The entry does carry `api_identity`, which is the earlier environment; `lineOf` ignores it by a recorded #977 choice, which is why the environment column turns `unknown` after connect.

The surface is the CLI reporting layer (3–4 files) plus, depending on design, the hook/hold layer (`owner-pending.ts`, `OtlpAgentAdapter.holdForOwner`, `stamp.ts`) and docs. Patterns are established (pure state tables, sanitized display, atomic 0600 writes). Unit coverage of the reporting and stamp paths is good. No end-to-end test runs a real hook through the stored-owner-mismatch hold, and the repo has no stand-in backend.

The real-hook hold path exists and is unit-tested (`stamp.test.ts:167`). QA's report that nothing was queued is unverified; plausible environmental causes are the shared keychain, a global CLI binary, the hook config directory, the allowlist, or project resolution throwing. Local repro recipe: (1) Unit-level: in a temp `CODEMIE_HOME`, `writeStoredDestination({owner:u1,...})`, `enqueuePendingOwner({fp: spoolSegment({environmentUrl:E, owner:u1}), api_identity: apiIdentity(E), ...})`, render `projectSessionLines()`, then rewrite the stored destination with owner u2 and render again; `analytics-project-report` with `resolveHookCredentials` → null. This mirrors `session-lines.test.ts:160-182`. (2) End to end: `CODEMIE_HOME`, `HOME` and `CLAUDE_CONFIG_DIR` in a temp dir; the dev build linked first on PATH (`npm run build && npm link` or `node bin/codemie.js`); a loopback HTTP stand-in answering `/v1/user` with u1/u2 by cookie and accepting the analytics POSTs; a loopback URL so keychain entries do not collide with real ones; `CODEMIE_DEBUG=true` to see `[owner-pending]`, `[destination-login]` and `[<agent>] owner not resolved yet` logs; then list `~/.codemie/analytics/state/owner-pending/`.

---

## 8. External References

None named by the task as a source of truth beyond the Jira ticket text (quoted in Section 1). Related prior analysis: `docs/superpowers/tasks/2026-12-07-epmcdme-18450-18451-test-isolation-owner-mismatch-hint/technical-analysis.md` (lines 32, 47, 123: owner email not derivable from a held entry; "needs another source (e.g. destination history) or stays generic").
