# A consent "no" stops the held sessions before the command returns (EPMCDME-18353)

## Problem

With a live proxy daemon of the CLI's own version, a stored "no" is only recorded
(`src/cli/commands/proxy/connect-consent.ts:91`); the daemon applies it on its next tick, and only while the "no" is
still the current answer (`src/providers/plugins/sso/proxy/plugins/otlp-spool/consent-refusal.ts:126-127`). A grant
inside that tick replaces the answer, the session held for `work_consent_required` gets no stop marker, and
`codemie proxy analytics resend` publishes it. This breaks AC8 of
`docs/superpowers/tasks/2026-12-02-background-destination-consent/spec.md`.

## Design

The command that stores a "no" — `codemie proxy analytics consent revoke` and a "no" at the consent question of
`codemie proxy connect`, both through `applyRefusalWithoutDaemon` — applies the refusal itself before it returns,
whatever daemon runs: one walk in `consent-refusal.ts`, the same with no daemon, an older daemon and a daemon of the
CLI's version. The selection of the affected sessions (`consent-refusal.ts:58-115`), held batches in owner-pending
included, is untouched and shared with the daemon's pass. The command gives the walk the refused project instead of
having it re-read the answers, and lists the spool strictly: a listing error is a walk that did not run, not an empty
spool. For a live daemon this replaces the parent spec's "deleted by the daemon under the session lock" and its
Design paragraph. For each session:

1. The stop `consent_revoked` is written first, outside every lock but the marker's own: no forward lock, no daemon
   lock. A session held for `work_consent_required` already carries a notice marker
   (`src/providers/plugins/sso/proxy/plugins/otlp-spool/tick-processor.ts:147-149`), so the stop takes the marker's
   short lock and can fail (`src/agents/core/evidence/stop-marker.ts:58-74`). A session whose stop is not recorded is
   not stopped, and nothing of it is deleted.
2. Its files are then deleted under its forward lock, waited for a bounded time. The forward lock excludes the proxy's
   session pass and `resend` (`tick-processor.ts:263`,
   `src/providers/plugins/sso/proxy/plugins/otlp-spool/hold-release.ts:151`). A held batch in owner-pending gets the
   stop first and is then unlinked without a lock, as today.
3. A lock still busy leaves the files in place; the session is already stopped: `resend` answers `stopped`
   (`hold-release.ts:118`) until the next tick and does not list the session after it, and the tick sends nothing
   for it.

The walk returns one outcome per session: stopped and deleted, stopped with files left, not stopped. What the command
prints — the success line of `revoke` included — follows that outcome (AC5). What a concurrent proxy write puts back
(the replay of a held batch, a later write of an open session) is never sent, and is removed by the proxy's pass while
the "no" stands, else at the held retention. The daemon's refusal pass on the tick behaves as today, as the second
line.

## Acceptance criteria

- AC1. With a live current-version daemon, `consent revoke` returns only after every affected session is stopped
  (`consent_revoked`, unless an earlier stop stands) and its held files are deleted, except as AC4 and AC5 say, and
  except what a concurrent proxy write puts back, which is never sent; no tick is needed.
- AC2. Revoke, `consent grant --yes`, `resend --yes`, all before a tick: `resend` releases none of it: the session is
  not listed (its files deleted) or is answered `stopped` (files left, before a tick); no consent reference is
  attached to its record, and no request is sent for it on any later tick.
- AC3. AC1 and AC2 hold when the "no" is given at the consent question of `proxy connect`.
- AC4. The stop is written before any file is deleted, and a stop that cannot be recorded deletes nothing and leaves
  that session reported as not stopped (AC5). With the forward lock busy past the wait, the session is stopped, its
  files are left, and AC2 still holds for it.
- AC5. The command's output follows the walk's outcome. Files left: "stopped; its held data is removed on the proxy's
  next pass or expires within 24 hours", the exit status unchanged. A session not stopped, or a walk that did not
  run: "not stopped yet: run `codemie proxy analytics consent revoke` again before granting consent", the success
  line not printed, a non-zero exit for `consent revoke` and a failed consent step for `proxy connect`. The "no" stays
  recorded in every case.
- AC6. Session-proxy sessions of the same project, other projects' sessions, work-funded sessions and sessions not
  classified yet are still there afterwards.
- AC7. A session that starts after the grant is sent as today; the output of `consent grant` does not change.
- AC8. With no daemon or an older daemon the same walk runs; the stop does not wait for the daemon lock; an older
  daemon gets the `codemie proxy restart` hint.
- AC9. A "no" left in effect until the tick ends as today: stop `consent_revoked`, files removed, nothing sent.
- AC10. Unit tests in the area's existing test files cover AC1–AC5, the not-stopped outcome and a session that
  already carries a notice marker among them; the two that assert the deferral
  (`src/cli/commands/proxy/__tests__/connect-consent.test.ts:114`,
  `src/cli/commands/proxy/__tests__/analytics-consent-command.test.ts:252`) assert the new behaviour. The ticket's
  steps are re-run on an isolated configuration with a loopback receiver, the result in the PR; the PR states the
  limit of the first non-goal as decided, with its reason.
- AC11. `docs/PROXY-AND-ANALYTICS.md` and `docs/COMMANDS.md` say a revoke takes effect before the command returns for
  the sessions the proxy already holds for consent, and that a session begun since the proxy's last pass is not
  stopped by it.

## Decisions

We decided:

- The command that stores a "no" applies the refusal itself before it returns, whatever daemon runs, over leaving it
  to a live current-version daemon's next tick; who stops the sessions held at a revoke — user
- The stop is written first, then the files are deleted under the session's forward lock, waited for, over deleting
  under the in-process session lock alone; how a command deletes beside a live daemon — user
- A forward lock still busy leaves the files to the daemon's tick, the stop already written, over failing the
  command or deleting without the lock; what a busy session gets — user
- The daemon's refusal pass on the tick stays as the second line over removing it — user
- A failure of the command-side walk is told to the user over a debug log alone — user
- A "no" at the connect consent question is fixed together with `consent revoke` over revoke alone — user
- The command deletes the files over "the command writes only the stop, the daemon deletes on its tick whatever the
  answer then": a daemon rule on every tick, and the data on disk up to a tick — user
- A stop at the revoke over a refusal time remembered in the answers file: an older CLI erases the field when it
  writes an answer, and the store, the tick and `resend` would all change — user
- The "no" is applied where it is stored over a grant that first applies a pending "no" — user
- The "no" is applied where it is stored over a grant refused or made to wait until the "no" is applied — user
- A session not classified yet at the revoke stays a known limit over remembering the refusal to catch it — user
- Files left and a session not stopped get different lines over one line for both: the first is safe against a
  grant, the second is the ticket's defect still open — user, answers AR-1
- A session not stopped, or a walk that did not run, prints no success line and fails the command over an exit status
  unchanged: a script that runs revoke, grant and resend in a row has to tell it from a clean revoke — user,
  answers AR-1
- One walk in `consent-refusal.ts` whatever daemon runs, its selection shared with the daemon's pass, over today's
  walk under the daemon lock for no daemon or an older one beside a second walk for a live one — user, answers AR-1
- The walk is given the refused project over re-reading the answers file, which a grant from another shell can
  change between the write and the walk — user, answers AR-1
- The stop waits for no lock but the marker's own over a stop inside the daemon lock, where a concurrent proxy start
  or stop leaves every session unstopped — user, answers AR-1
- The walk returns one outcome per session over a count; what the command can know of it — user, answers AR-1
- The limit for a session not classified yet stays out of this change at its real width, up to two tick periods,
  over keeping the time of a replaced "no" in the answers entry now — user, answers AR-2
- A held batch in owner-pending gets the stop first and is unlinked without a lock, as today, over a forward lock no
  other process takes there — user, answers AR-4
- The walk does not read the daemon's state, only the older-daemon hint does, over a helper that keeps its branch on
  that state; what EPMCDME-18356 has to edit — user
- Proof is unit tests plus a re-run of the ticket's steps over a new integration harness: AC17 of the parent spec
  already asks AC8 to be shown live

## Non-goals

- A session the proxy has not classified at the revoke: the walk skips it, and so does the proxy's next refusal pass,
  which runs before the walk that classifies
  (`src/providers/plugins/sso/proxy/plugins/otlp.plugin.ts:288,291`). Until the proxy's second refusal pass after the
  revoke — up to two tick periods, 4 minutes at the default — a grant leaves it releasable. Known limit.
- Any change to the answers file (`project-consent.json`), its format or its readers.
- Any change to what `consent grant` or `resend` do for a session that is not stopped.
- The daemon's refusal pass behaves as today.
- Restarting a stopped session; deleting a busy session's left files after a later grant.
- A CLI released before this change beside a daemon that has it: that CLI still only records the answer.
- A new integration-test harness.
- Anything of EPMCDME-18356.

## Neighbour

EPMCDME-18356 (open, planned in another run) changes the same helper: the daemon's state gets a `consentProtocol`
marker, `isOlderDaemon` treats a daemon without it as older, and `consent revoke` replaces an incompatible daemon
before it confirms. Nothing of it is implemented here; both changes touch `applyRefusalWithoutDaemon` and are
reconciled at merge. Once the walk no longer reads the daemon's state, the neighbour adds its replace step before the
walk and edits nothing of this change; its spec is given the helper's new name.

## For the plan

- Name the wait for the forward lock and make it one deadline for the whole walk: the tick takes every session's
  forward lock at once and holds it across a 10-second policy fetch and 20-second requests, and the walk is
  sequential, so a per-session wait multiplies by the busy sessions. `acquirePidLock` takes `deadlineMs`; `resend`
  waits 5 seconds per session.
- One function stores the "no" and applies it: `refuseConsent`
  (`src/cli/commands/proxy/analytics-consent-command.ts:129-132`) and the connect branch
  (`src/cli/commands/proxy/connect-consent.ts:118-124`) each pair the two calls themselves, and a "no" stored without
  the walk is the ticket's defect for that writer.
- One function builds and takes the forward lock, used by the tick, `resend` and the walk: the path is written out at
  `tick-processor.ts:263` and `hold-release.ts:151` and resolves per segment scope, so a third copy taken in the
  wrong scope locks a file nobody else takes.
- Rename `applyRefusalWithoutDaemon` and correct the comments that state the deferral
  (`connect-consent.ts:57-65,82-88`, `analytics-consent-command.ts:124-127`, `consent-refusal.ts:17-20`,
  `tick-processor.ts:224-228`).
- The success line of `revoke` (`analytics-consent-command.ts:160-161`) is printed whatever the helper did; it needs
  the walk's result.
- Tests the criteria do not name: no, then yes, then `resend` with a live current-version daemon before a refusal
  pass; the seeded held session carries the notice marker the tick writes, so the stop goes through the upgrade path.
- The command's walk and the daemon's pass meeting on one session is harmless: a second stop over a stop changes
  nothing and both deletes ignore a missing file (`stop-marker.ts:64-67`,
  `src/providers/plugins/sso/proxy/plugins/otlp-spool/sweep.ts:164-170`). Whether the daemon lock is also taken with
  no daemon is the plan's choice, as long as the stop does not wait for it.

## Risks left standing

- Busy forward lock, then a grant before the tick: the session stays stopped and unsendable, but its files remain
  until the held-retention bound (`OTLP_HELD_RETENTION_MINUTES`, 24 hours by default): the daemon's pass deletes only
  while a "no" is current.
- The proxy's writers take no forward lock: the replay of a held batch
  (`src/providers/plugins/sso/proxy/plugins/otlp-spool/owner-pending-replay.ts:98-160`) and the intake of an open
  session can put data back after the command deleted it, with no line printed. It is never sent; it is removed by
  the proxy's pass while the "no" stands, else at the same bound.
- A session reported not stopped stays releasable until `consent revoke` is run again and succeeds.
- No follow-up ticket is named for the limit of the first non-goal; it has to land before held sessions are released
  on every tick (`hold-release.ts:12-13`), which would publish such a session without a command.
