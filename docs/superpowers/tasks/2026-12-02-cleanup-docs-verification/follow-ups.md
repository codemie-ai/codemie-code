# Follow-ups — slice 3c (cleanup, review triage, docs, verification)

## Carry into the pull request checklist

- **Copilot own-login question** — open. The proposal's question of whether a Copilot session should be attributed to the
  Copilot user's own login is not answered on this branch; behaviour is kept as today.
- **Folder-root refusal dropped** — `src/cli/commands/proxy/consent-project.ts` was removed (no product caller), and with
  it its private `assertConnectableFolder`, the only place that refused to connect a filesystem root, the home directory
  or one of its parents ("Refusing to connect a filesystem root, …"). That refusal had no live call site before the
  removal, so behaviour is unchanged; if a folder-scoped connect is added again, it needs re-homing at that call site.
- **Connection record (`proxy-connection.json`) reads kept** — no record read is removed in this slice. By class (line
  numbers as of `a6675b169`, as the spec lists them; slice 3c's removal moved `identity-fields.ts:208` to :198):
  - Serve only a home upgraded from v0.17.5 (record, no stored destination); removable after the next release:
    `destination.ts:88-89`, `stamp.ts:149`, `hook-credentials.ts:113-121` (the `recordedProfile` option and its two
    callers), `analytics-project-report.ts:167`.
  - Also serve a home that never stores a destination; re-check at that removal, not removed with the rest:
    `identity-fields.ts:208`, `daemon-analytics.ts:51`.
  - Not fallbacks; stay: the hook cold start (`startTargetOf` → `afterState`), the port / clientType / telemetryMode
    readers, `analytics-project-report.ts:82`, `connect-destination.ts:219`, `restart.ts:40`, `launch-daemon.ts:42`,
    `local-switch.ts:93`.
- **Deprecation tables** — the tips validator (`checkDeprecationTables`, `src/utils/tips-validator.ts`) accepts the union
  of the two marked deprecation tables (`CHANGELOG.md` and `docs/PROXY-AND-ANALYTICS.md`) as one set: a registry entry
  needs a row in at least one of them, so either table alone may be incomplete without the check failing.
- **Help texts corrected** (this slice's review, CR-007) — fixed, wording only: the `analytics sync` and
  `analytics sync install` descriptions said the local mode is for "a machine with no CLI profile" (the install
  follows a connected client, slice 3a), and `proxy connect --include-personal-subscriptions` named the folder
  scopes (consent is one answer per project, slice 2). Test: `analytics-sync-cli.test.ts` (the `install`
  description).
- **`sync install --task-name` boots out the default job label** — needs a product decision. Reproduces
  (`verification-report.md` section 10, F1): an install under a name of its own also runs `launchctl bootout` for
  the default label `com.epam.codemie.analytics-sync`, because the install replaces every job name it owns
  (`snapshotPreviousInstall` → `ownedNames`, `sync/install-job.ts`). "Installing replaces an existing job with the
  same identity" is the documented rule (`docs/ANALYTICS-REPORT.md`); whether a custom-named install should leave
  a default-named job of the same user in place is stated by no spec, so the behaviour is kept.

## Slice 1 (S1) findings — `2026-12-01-session-proxy-analytics/code-review-final.json`, 25 findings

Line format: `slice | id | disposition | reason`.

- S1 | CR-030 | needs a product decision | Reproduces: a non-proxy CodeMie launch keeps the parent SSO session's intake env. No spec states the outcome for a nested CodeMie launch, and slice 1 Behaviour 4 intends child processes to inherit the key; the JWT half is already covered (the off marker wins over an inherited intake).
- S1 | CR-031 | unfixed (hypothetical) | Unbounded login lookup on launch; reachability unconfirmed, no trigger built.
- S1 | CR-032 | fixed | An SSO launch with a session proxy now drops an inherited `CODEMIE_SESSION_ANALYTICS_OFF=jwt` before exporting its intake, so its hooks report to its own session proxy. Test: `BaseAgentAdapter.test.ts` "S1 CR-032: an SSO launch started from a JWT session's shell reports its analytics to its own session proxy". Outcome stated by: slice 1 spec Behaviour 3 (for an SSO launch with a session proxy all hooks go to that session proxy) and Behaviour 9 (only a JWT launch is not reported).
- S1 | CR-033 | unfixed (hypothetical) | Orphan destination records at the spool root for sessions never spooled; small files, no data or user outcome.
- S1 | CR-034 | unfixed (test-only) | Test state reset in the test body and a shared temp directory; no product behaviour.
- S1 | CR-035 | unfixed (hypothetical) | Routing proof built from env without a liveness check; reachability unconfirmed, no trigger built.
- S1 | CR-036 | needs a product decision | Reproduces on an unwritable temp dir, but the fallback the review proposes (route Claude's OTel through the connected home's background daemon for a session-proxy launch) is a new routing no spec states.
- S1 | CR-037 | unfixed (performance) | A process start per hook event that then stands down; no behaviour consequence.
- S1 | CR-038 | needs a product decision | The launcher's Copilot hook file has no heal or uninstall counterpart; adding one is new behaviour on the connector/uninstall paths, and a stale entry fails open.
- S1 | CR-039 | needs a new mechanism | A failed session-proxy batch is dropped by design (`forwardOtlpEventsToSpool` never holds it); keeping it needs a recovery sender, a slice 1 non-goal.
- S1 | CR-040 | unfixed (hypothetical) | URL-only vs URL-and-key predicates differ only for a half-set env the launcher never produces.
- S1 | CR-041 | needs a product decision | The note states a standing rule that is true whatever the command did; no spec says it prints only on success. Keep released behaviour.
- S1 | CR-042 | needs a product decision | `resend` walks the background destination's segment only; releasing other environments' segments needs a login per environment and a choice of scope no spec states.
- S1 | CR-043 | unfixed (hypothetical) | A third adapter's hook inheriting the session env; narrow trigger, no reproduction built.
- S1 | CR-044 | unfixed (hypothetical) | A session-proxy launch on a local-mode machine; what it means there is a design question, no reproduction built.
- S1 | CR-045 | unfixed (hypothetical) | `endpoint.profile` undefined for segment sessions; no consumer traced.
- S1 | CR-046 | moot | Slice 3b's per-session status lines (`session-lines.ts`, printed by `proxy analytics status`, the project report and doctor) list every session of the spool root and of every destination segment with its state, so held session-proxy sessions are reported.
- S1 | CR-047 | fixed | The session destination record is published through the evidence store's temp-file + hard-link `publish` (strict), so a reader never sees a partial record and an interrupted write leaves no record that holds the session for good. Where the spool root's filesystem has no hard links (`link` answers EPERM, ENOTSUP, EOPNOTSUPP or ENOSYS) the temp file is renamed into place instead, only when no record file exists, so the destination is still recorded once there, as the exclusive create it replaces did; that rename is atomic but not exclusive, so two first posts at the same instant on such a filesystem can both write and each answers what it reads back. A record damaged by other means still splits intake (configured) and forwarder (hold): left as is. Outcome stated by: slice 1 spec Behaviour 2 and AC15 (a session keeps its first destination). Tests: `otlp-spool/__tests__/session-destination.test.ts` "S1 CR-047: destination record survives an interrupted write", "CR-009: a spool root without hard links still records the destination once" and "CR-009: without hard links an unreadable record is left as it is".
- S1 | CR-048 | fixed | The sweep and `pendingSpoolSessionIds` now count the undelivered sessions of every destination segment as pending, so their shared evidence records are not evicted. Tests: `otlp-spool/__tests__/sweep.test.ts` "S1 CR-048: an undelivered session in another segment keeps its evidence record" and "S1 CR-048: a new record's eviction pass also keeps the record of an undelivered session in another segment". Outcome stated by: slice 1 spec Behaviour 5 and AC7 (what a proxy leaves unsent in a destination segment is sent later by the next matching proxy, so its evidence record has to be there).
- S1 | CR-049 | needs a new mechanism | The idle-segment delete races the owning proxy, another process; the session lock is single-process, so no existing lock is taken by both parties (decided in the spec).
- S1 | CR-050 | unfixed (performance) | Hooks spool parsed at stop for every session with hooks; no behaviour consequence shown.
- S1 | CR-051 | fixed | A background daemon computes its own segment again when a re-login changes the verified owner, so it walks the new login's segment and stops walking the previous one. Test: `otlp.plugin.owner-refresh.test.ts` "S1 CR-051: after a re-login as another user the daemon walks the new login's segment, not the previous one". Outcome stated by: slice 1 spec Behaviour 5 (only a proxy signed in as that owner to that environment walks the owner's segment).
- S1 | CR-052 | unfixed (hypothetical) | Final-flush rule on a background daemon stop; narrow timing, no reproduction built.
- S1 | CR-053 | fixed | The sweep resolves the proxy's own segment itself; a session proxy knows it from its config, so a sweep before the first successful tick no longer applies the idle-removal rule to its own undelivered sessions. Test: `otlp.plugin.segments.test.ts` "S1 CR-053: a sweep before the first successful tick keeps the undelivered sessions of the proxy's own segment". Outcome stated by: slice 1 spec Behaviour 5 and AC7 (a proxy delivers its own sessions; an undelivered one is kept until a matching proxy sends it).
- S1 | CR-054 | unfixed (hypothetical) | `beforeSessionTicks` called once per walked part; no lifecycle consequence traced.

## Slice 2 (S2) findings — `2026-12-02-background-destination-consent/code-review-final.json`, 33 findings

Line format: `slice | id | disposition | reason`. The 17 critical and major findings (CR-001 to CR-017) were resolved or decided in slice 2 and are not part of the 113.

- S2 | CR-018 | keep released behaviour | Question: whether a launcher's legacy metrics gate follows the stored destination; before the change the same step answered with the proxy profile's project, so the shape is not new.
- S2 | CR-019 | needs a product decision | Reproduces (a yes is stored and found for a non-Latin-1 project), but refusing it at connect adds a refusal and a message no spec states; such a project's sessions stop at send time (`consent_project_unsupported`) and the project report already says no consent covers it.
- S2 | CR-020 | keep released behaviour | Question: all-or-nothing read of `project-consent.json`; the answer store refuses on doubt by design (spec: nothing is deleted or sent on doubt).
- S2 | CR-021 | moot | Since slice 3a a local-mode machine's hooks run under `LocalPolicy`, which gives no evidence inputs, so `stampEvidence` and `holdBinding` are never reached there; `holdBinding` is unchanged (AC2 freeze).
- S2 | CR-022 | needs a product decision | The in-session notice by contract never carries a project name (`claude-code-otlp.notice.ts`); naming the session's project and the connect command is new wording no spec states, for a narrow trigger (a session pinned earlier to another project).
- S2 | CR-023 | fixed in Task 1 | The test seeds now name `background-destination.json`; no `analytics-destination.json` remains under `src/`.
- S2 | CR-024 | needs a product decision | Display only: how the `Consented folders:` row of `proxy analytics status` should mark legacy entries is not stated (the slice 2 spec states it for `consent list` only).
- S2 | CR-025 | unfixed (test-only) | Command-level status test gap; no product behaviour.
- S2 | CR-026 | keep released behaviour | Question: confirmation before a revoke deletes held data; the breadth is slice 2's AC10.
- S2 | CR-027 | already fixed | `revokeConsent` now removes the old folder agreements first and stores the "no" after, so a failing removal reports a failure with nothing stored.
- S2 | CR-028 | needs a product decision | Reproduces, but a stored "no" now wins over every old entry for that project, so the released "still authorized by" lines would be untrue for it; which entries to name, if any, is not stated.
- S2 | CR-029 | needs a product decision | Reproduces (a stored destination with no record and no daemon state reports ok while nothing starts), but the warn finding and its fix command are new text no spec states; slice 3b's per-session lines show the held sessions.
- S2 | CR-030 | moot | The count now comes from slice 3b's per-session lines (`projectSessionLines`), which cover the spool root and every destination segment; the line names no project, and each session line names its environment.
- S2 | CR-031 | needs a product decision | The flag's plain notice states what the form means (slice 2: a form that stays with a new meaning prints its notice), not that this run recorded; with an unreadable answers file the next line already says nothing is recorded.
- S2 | CR-032 | keep released behaviour | Question: whether the consent question should say a decline deletes held sessions; storing the "no" is slice 2's stated behaviour.
- S2 | CR-033 | keep released behaviour | Question: whether any revoke ends the all-folders carry-over; slice 2 states the carry-over rule.
- S2 | CR-034 | fixed | Closing the profile list (Ctrl+C) at `proxy connect` now stops with "No profile was chosen. Nothing was changed." instead of a raw prompt error. Test: `connect-destination.test.ts` "S2 CR-034: a profile list closed with Ctrl+C (%s) says no profile was chosen and nothing changed". Outcome stated by: slice 2 AC2 (connect asks which profile; choosing writes nothing) and released behaviour: a connect that stops says "Nothing was changed." (the wording of the released stops in `connect-destination.ts`); the new text reuses it and adds no outcome.
- S2 | CR-035 | keep released behaviour | Question: connect stops without a verified login; slice 2 requires a stored destination to have an owner.
- S2 | CR-036 | fixed | A profile with no login address now gets the hint `codemie setup` instead of `codemie profile login --url ` with an empty address. Test: `connect-destination.test.ts` "S2 CR-036: a profile with no login address names codemie setup, not a login command without an address". Outcome stated by: released behaviour: `codemie profile login --url <address>` needs an address, and a profile that lacks a value set at setup is sent to `codemie setup` (the no-project hint of the same function); the new hint reuses that command.
- S2 | CR-037 | needs a product decision | A login-address-only change is the same destination (project, environment, owner) under slice 2's rule, which asks only on a different destination; printing a line for it is a new notice.
- S2 | CR-038 | unfixed (test-only) | Scope/consent note has no test; no product behaviour.
- S2 | CR-039 | unfixed (hypothetical) | No input found that leaves `connectDestination` unset for a Claude Code connect; reachability unconfirmed.
- S2 | CR-040 | needs a product decision | Slice 2 states that the destination's owner is the owner of the answer; skipping the question when another account is signed in is a new rule no spec states.
- S2 | CR-041 | not reproducible | For an SSO profile the daemon's sync URL and the login's API URL name the same API identity; no input was found where they differ, so the daemon's segment matches the hooks'.
- S2 | CR-042 | unfixed (test-only) | Failed destination save has no test; no product behaviour.
- S2 | CR-043 | needs a product decision | Reproduces on a failing store write, but what connect should do with a daemon already started on the unsaved destination (restart on the stored one, or keep) is not stated; the run exits non-zero and names the failure.
- S2 | CR-044 | keep released behaviour | Question: whether a corrupt analytics record should stop the proxy start; slice 2 states readers never fall back on an unreadable record.
- S2 | CR-045 | unfixed (hypothetical) | Undefined keys spread into spawn options; reachability unconfirmed, no consumer that overwrites a derived value traced.
- S2 | CR-046 | fixed | `proxy analytics status` on a local-mode daemon beside a leftover `background-destination.json` (readable or not) no longer prints a background destination, as the report's own contract says for a local-mode daemon. The hook-path readers (`backgroundDestination`, `resolveHookCredentials`) are moot: since slice 3a a local machine's hooks resolve their destination through the local collection (`destination: async () => null`) and stamp nothing; `backgroundDestination` is unchanged (AC2 freeze), so no hook p95 rerun. Test: `analytics-project-report.test.ts` "S2 CR-046: a local-mode daemon beside a leftover %s destination file reports no destination". Outcome stated by: this slice's spec section 1 (a home in local-mode state beside a leftover stored destination: "as today unless S2 CR-021 or CR-046 is fixed") and the report's released contract ("the local mode prints none", `docs/PROXY-AND-ANALYTICS.md`, "What the commands print").
- S2 | CR-047 | fixed | A stored destination with a blank project, environment, owner or login address reads as unreadable (named by its file, never a fallback), and the writer refuses to save one. Test: `stored-destination.test.ts` "S2 CR-047: stored destination with an empty project is rejected" (and the three other fields). Outcome stated by: slice 2 (a stored destination is a project, an environment and the owner of a login; readers never fall back on an unreadable record, see S2 CR-035 and CR-044 above); the refusal reuses the released "record is unreadable" text.
- S2 | CR-048 | not reproducible | Session-proxy sessions spool under their destination segment, not at the spool root, so the root pass meets no session-proxy session; no input was found that spools one at the root.
- S2 | CR-049 | needs a new mechanism | The refusal pass and a CLI grant or a release run in two processes with no shared lock (the session lock is single-process); decided in the spec.
- S2 | CR-050 | unfixed (performance) | Refusal pass rewalks the spool on each tick while a "no" exists; no behaviour consequence.

## Slice 3a (S3a) findings — `2026-12-02-local-mode-coexistence/code-review-final.json`, 16 findings

Line format: `slice | id | disposition | reason`. The 19 critical, major and decision findings (CR-001 to CR-019) were resolved or decided in slice 3a and are not part of the 113.

- S3a | CR-020 | fixed in docs, Task 6 | No launcher code changed. Trace: `bin/codemie-copilot.js:202` `launchAgent('copilot-cli', …)` → `src/cli/launch-agent.ts:21` `AgentCLI.run` → `src/agents/core/BaseAgentAdapter.ts:683` `run` → `:1377` `new CodeMieProxy(config).start()`, the launch's own in-process session proxy (SSO launch); the managed Copilot launcher starts no background daemon. The background daemon is spawned only by `spawnDaemon` (`otlp-cold-start.ts:76`, `connect-orchestrator.ts:647`, `launch-daemon.ts:56` for `proxy start`/`restart`) or `spawnLocalDaemon`; a launch reaches it only through a collection's `launcher`: the hooks (`hook.ts:1726` `resolveCollection()` → `:1735` → `OtlpAgentAdapter.ts:186`, background destination only) and the Claude pre-spawn refresh (`claude.plugin.ts:717`). On a local machine that launcher is `ensureLocalOtlpProxy` (`local.ts:348`), which starts the local daemon; settings that do not load resolve to the backend `ensureOtlpProxy` (`backend.ts:30`, see CR-021). The docs sentence is corrected in Task 6.
- S3a | CR-021 | needs a product decision | Reproduces: with sync settings that do not load, `resolveCollection()` answers the backend collection, so the Claude pre-spawn refresh and every hook (`hook.ts:1726`) run `ensureOtlpProxy`. Fixing the pre-spawn alone leaves the hooks doing the same; no spec states which collection runs launches and hooks on such a machine (slice 3a item 6 only says launches run), and the hook path is frozen in this slice.
- S3a | CR-022 | unfixed (test-only) | Program tests parse with the real home; test isolation, no product behaviour.
- S3a | CR-023 | not reproducible | Every non-zero install path after the settings step undoes its steps, which restore the earlier settings (no `local`); a re-install of a local machine gets no profile line. The line prints only when `local: true` survived (an undo that itself failed and was reported), i.e. the mode is on, so it is not false.
- S3a | CR-024 | unfixed (hypothetical) | Flag keys vs member names; triage built no input where they differ.
- S3a | CR-025 | needs a product decision | Reproduces on a backend machine with an unreadable `analytics/sessions` and no report: the run fails with the folder's error. Failing is not wrong output (the folder holds unsent files and the marker stays); turning it into a warning is a choice no spec states.
- S3a | CR-026 | unfixed (hypothetical) | Connector read documented as never throwing; the reader catches per client and no throwing input was found.
- S3a | CR-027 | needs a product decision | Reproduces: an errored connector check counts as connected and the note advises `proxy disconnect`. The conservative count is kept; a note naming the file and the error is a new message no spec states.
- S3a | CR-028 | fixed | `proxy connect --yes` on a local machine now prints "Local analytics folder replaced by the project connection." from `finish`, once a client is wired; a connect that wires nothing prints only "Nothing was connected: …". Tests: `analytics-collection/__tests__/local.test.ts` "S3a CR-028: --yes line is printed after the replacement, not before" and "S3a CR-028: a --yes connect that wires nothing never says the folder was replaced"; `proxy/__tests__/index.test.ts` failing-connect case updated. Outcome stated by: slice 3a spec item 3 and AC7 (`--yes` prints one line for the replacement; a connect that connects nothing leaves the machine local).
- S3a | CR-029 | keep released behaviour | Question: a machine that left the local mode by `proxy connect` keeps `localSwitchTried` and `localJob`; it is never switched back by a scheduled run, only by `sync install`.
- S3a | CR-030 | needs a new mechanism | The connect's restore and the other writers of `analytics-sync.json` (the scheduled switch, the notice clear, `sync install`) run in different processes and none of the others takes the daemon lock; a lock only the restore takes would not close the race.
- S3a | CR-031 | already fixed | At head the leave writes the settings last inside the lock and removes the spool and the exclusion marks only in `finish`; an error inside the lock leaves the settings local and the marks and spool in place, and the next hook starts the local daemon again.
- S3a | CR-032 | unfixed (hypothetical) | Lock held for the whole final sweep; the hook side's wait budget fails open, and no large-spool trigger was built.
- S3a | CR-033 | needs a new mechanism | The notice clear and a scheduled run, install or connect writing the same file are two processes with no lock both take; decided in the spec.
- S3a | CR-034 | not reproducible | No input was found that loses the notice: it prints on stderr only when stdout and stderr are terminals; a failed clearing write leaves the field set, so the notice waits for the next command. Printing first would repeat it on every command while the write fails, against slice 3a's "once".
- S3a | CR-035 | unfixed (hypothetical) | Unguarded dynamic import of a module of the same build; no input makes it fail.

## Slice 3b (S3b) findings — `2026-12-02-session-status-connect-rules/code-review-final.json`, 39 findings

Line format: `slice | id | disposition | reason`. The 20 critical, major and decision findings (CR-001 to CR-020) were resolved or decided in slice 3b and are not part of the 113.

- S3b | CR-021 | keep released behaviour | Question: whether the deprecation rows land in slice 3b or 3c; Task 7 moves the four rows under `[Unreleased]`.
- S3b | CR-022 | keep released behaviour | Question: the notice period; `DEPRECATION_REMOVE_ON` stays `2026-12-31` (slice 3b spec states the 29 days).
- S3b | CR-023 | fixed in Task 7 | The `--claude-code-otlp` row of the deprecation table is reworded so it no longer recommends `--claude-otlp` for routing the apps.
- S3b | CR-024 | unfixed (performance) | The pending queue is parsed whole; capped by `OWNER_PENDING_MAX_BYTES`, a malformed entry is listed with an unknown project.
- S3b | CR-025 | fixed in Task 1 | `countPendingOwnerSessions` and its test mocks are removed.
- S3b | CR-026 | unfixed (test-only) | Process-wide test state (spool root, stderr spy); no product behaviour.
- S3b | CR-027 | unfixed (test-only) | Unreadable-destination held count untested; no product behaviour.
- S3b | CR-028 | fixed | `proxy analytics resend` lists, asks about, releases and counts a session held in both the spool root and the signed-in segment once. Test: `analytics-resend-command.test.ts` "S3b CR-028: a session held in two places is counted once". Outcome stated by: slice 3b spec item 8 (Confirm releases only the session ids shown) and AC1 (one line per session).
- S3b | CR-029 | needs a product decision | Reproduces: a Decline prints only "Nothing was released."; slice 3b states that Decline releases nothing, not what else it prints, so listing the kept sessions there is a new output.
- S3b | CR-030 | needs a product decision | Reproduces when a proxy pass clears a hold between the list and the Confirm; the summary's count is then true, and a "no longer held" line is new text no spec states.
- S3b | CR-031 | unfixed (style) | `confirmReplace` imported from `connect-destination.ts`; import graph only, no behaviour.
- S3b | CR-032 | not reproducible | `isNonInteractiveEnvironment()` is `!process.stdin.isTTY` (`src/utils/interactive.ts:15`), so a piped stdin always takes the unattended branch and never opens the prompt.
- S3b | CR-033 | unfixed (style) | Return shape of an exported helper; the type checker covers every caller.
- S3b | CR-034 | needs a product decision | Slice 3b stops connect on a 401, a 403 or a redirect and lets "an answer without the project arrays" go on as not checked; a 200 HTML page is such an answer, and treating it as a refused login is a rule no spec states. No deployment answering 200 with a sign-in page was found.
- S3b | CR-035 | unfixed (style) | Order of the access check and the replace question; nothing is saved either way.
- S3b | CR-036 | unfixed (hypothetical) | No path routes the apps without the aggregate; reachability unconfirmed.
- S3b | CR-037 | needs a product decision | Reproduces on a dispatch failure after the plan; the notice is about the form the user typed, and whether a failed run should stay silent about it is not stated (slice 3b: a run in which it routes the apps prints it).
- S3b | CR-038 | not reproducible | The unlisted, unconfigured Claude Desktop run removes nothing and prints "Claude Desktop: nothing to disconnect." (`disconnectClaudeDesktop`), the same line the plan prints for a member with nothing to remove.
- S3b | CR-039 | unfixed (hypothetical) | Routing the extension while the prompt is open; a rare interleaving, workaround: run again.
- S3b | CR-040 | needs a product decision | Slice 3b item 9 asks before removing the apps' routes with no exception for an app also named by its own flag; leaving them out of the question is a new rule.
- S3b | CR-041 | needs a product decision | Adding the question to other removal paths changes released paths; decided in the spec.
- S3b | CR-042 | keep released behaviour | Question: a Decline leaves the whole run unchanged, as slice 3b AC15 states.
- S3b | CR-043 | keep released behaviour | Question: session lines stay informational in the doctor's result.
- S3b | CR-044 | unfixed (performance) | Session lines read up to three times per doctor run.
- S3b | CR-045 | not reproducible | The only group holding `sessions` is "Analytics delivery", whose first id `delivery` always has an empty-group line (`emptyGroupSection`), so the group always gets its own line.
- S3b | CR-046 | unfixed (style) | Import placement of `sessionCountsByState`; no behaviour.
- S3b | CR-047 | needs a product decision | Reproduces: an id in two spool places reports the first place's facts; which facts or state win when they are merged is not stated (slice 3b AC1 states one line per session).
- S3b | CR-048 | unfixed (hypothetical) | No stream that stays queued unsent was found; reachability unconfirmed.
- S3b | CR-049 | needs a product decision | Signed out, the stop marker cannot be read, and slice 3b's table maps "an unreadable marker" to "Not sent yet"; a separate "could not be read" text is new.
- S3b | CR-050 | unfixed (style) | Duplicated command literals and state union; no behaviour.
- S3b | CR-051 | not reproducible | The stored login URL is written by connect from the profile; no URL with shell characters was found, and every released login hint prints the URL unquoted.
- S3b | CR-052 | unfixed (test-only) | EACCES branch of the folder read untested (CR-053's test now covers it).
- S3b | CR-053 | fixed | On a local-folder machine, an analytics folder that cannot be read (for example EACCES) no longer empties the session list: the local spool's sessions are still listed as `local folder, not moved yet`. Test: `local-doctor.test.ts` "S3b CR-053: an analytics folder that cannot be read still lists the local spool sessions". Outcome stated by: slice 3b spec item 4 and AC8 (a session in the local spool shows `local folder, not moved yet`).
- S3b | CR-054 | unfixed (hypothetical) | No handler compares `error.name` with `ConfigurationError`; reachability unconfirmed.
- S3b | CR-055 | needs a product decision | Slice 3b's assumptions accept that an admin-only grant outside both arrays stops connect; whether `isAdmin` counts as a member is not known.
- S3b | CR-056 | needs a product decision | Slice 3b's assumptions accept that a letter-case mismatch stops connect; whether the backend treats project names case-insensitively is not known.
- S3b | CR-057 | needs a product decision | Reproduces: a session whose consent is already attached is answered "released" again until the proxy's next pass; an "already released" outcome text is new wording no spec states.
- S3b | CR-058 | unfixed (performance) | Per-session `includes` scan and dry run before the status pre-filter.
- S3b | CR-059 | needs a new mechanism | Acknowledgements of one session are written in order under its forward lock; only a clock stepping back moves the time backwards, and an order that survives it needs a counter the acknowledgement does not carry.
