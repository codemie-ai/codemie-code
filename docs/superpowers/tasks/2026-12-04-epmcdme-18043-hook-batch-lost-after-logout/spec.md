# EPMCDME-18043: hook batches refused by the signed-out daemon are held, not lost

## Problem

After `codemie profile logout`, a new Claude Code session cold-starts the proxy daemon with no login. The daemon holds
its port with the awaiting-login listener, which answers 401 to every request, `/v1/analytics/hooks` included, until the
30 s watcher tick swaps the real proxy in (`src/bin/proxy-daemon.ts:152-171`, `src/cli/commands/proxy/awaiting-login-listener.ts:92-105`,
`src/cli/commands/proxy/watcher.ts:88`). The prompt that waited for the browser sign-in is stamped after the wait (it has
a login and an evidence record), is sent inside that window, gets the 401, and is dropped: only the SessionStart opts in
to hold (`claude-code-otlp.plugin.ts:296`; `OtlpAgentAdapter.ts:254-275`). The session then reaches analytics without its
first prompt (wrong prompt count, wrong first prompt).

Expected: once the daemon has the login, the prompt that waited for the sign-in and the session's SessionStart are
collected.

## What the code already does (HEAD 2bb5ebbc)

- The sender already marks a 401 "daemon did not take it" when asked (`src/agents/plugins/utils.ts:106-110`).
- `holdUndelivered` already parks such a batch in the owner-pending queue bound to the stamping login's fingerprint,
  and `processPendingOwner` replays it once the daemon has that login (`OtlpAgentAdapter.ts:456`,
  `otlp-spool/owner-pending-replay.ts`). Retention is 24 h.
- SessionStart with no login: since #956, with a stored background destination (written by `proxy connect`,
  `connect-destination.ts:449`), `stampEvidence` returns `no_credentials` with `pending` and `holdForOwner` holds the
  events for the destination's owner (`stamp.ts:121-151`, `OtlpAgentAdapter.ts:294`). The ticket's root-cause bullet 4
  ("nothing to hold") describes the code before #956 and is not true for such homes. The "evidence record unavailable
  (no_credentials)" path remains only for homes with a connection record and no stored destination.

## Approach

Only the prompt part is missing. Let `UserPromptSubmit` opt in to the existing hold-on-undelivered, without widening
`holdsUntilDelivered`, which also drives `recoverWithoutDaemon` (`claude-code-otlp.plugin.ts:156`) and the
unresolved-start hold (`OtlpAgentAdapter.ts:298`); both are start-only behaviours.

- Add a separate protected predicate on `OtlpAgentAdapter` that `deliver()` consults for the hold (`:261`). Its default
  returns `holdsUntilDelivered(input)`, so every adapter keeps today's behaviour.
- `claude-code-otlp.plugin.ts` overrides it to also return true for `UserPromptSubmit`.
- Same "certainly not taken" rule as today: only no daemon state, a refused connection or a 401 hold; a timeout, reset
  or other status never holds.
- The SessionStart half needs no new code for homes with a stored destination; it is covered by acceptance criteria
  that verify it. Homes with no stored destination are not changed (re-running `codemie proxy connect` stores one).
- Update `docs/ARCHITECTURE-OTLP-PLUGIN.md:179` for the new opt-in.

Ruled out: widening `holdsUntilDelivered` (side effects on two start-only behaviours); holding every hook with a record
(queue volume from tool hooks, not requested); making the awaiting-login listener accept and spool analytics (the
listener has no intake and no login to stamp with; the disk queue is the existing path); making the hook wait for the
daemon (blocks the prompt up to 30 s).

## Acceptance criteria

1. AC1: A `UserPromptSubmit` batch with a stamped record, refused with 401 by the awaiting-login daemon, is written to the
   owner-pending queue bound to the stamping login, and the hook counts it as accepted (exit 0, prompt not blocked).
2. AC2: After the daemon has the same login, the held prompt is appended to the spool by the normal replay with its hook-time
   facts and original event ids, so it reaches analytics once; the session's prompt count includes it.
3. AC3: A `UserPromptSubmit` batch that timed out, was reset, or got a non-401 error status is not held (no duplicates).
4. AC4: A `UserPromptSubmit` batch with no daemon state or a refused connection is held as for a SessionStart.
5. AC5: SessionStart `startup`/`clear` behaviour is unchanged, including `recoverWithoutDaemon` and the unresolved-start hold;
   those two are not enabled for `UserPromptSubmit`.
6. AC6: All hooks other than SessionStart `startup`/`clear` and `UserPromptSubmit`, and every other `OtlpAgentAdapter`
   subclass (Copilot adapters), behave as before.
7. AC7: With a stored background destination, the no-login SessionStart of a post-logout session is held for the owner and
   reaches analytics after sign-in (verify; change code only if it does not).
8. AC8: When the queue is full or unwritable the prompt is dropped as today, with the existing warning; the hook still exits 0.
9. AC9: `docs/ARCHITECTURE-OTLP-PLUGIN.md` states that a prompt opts in as well.

Verification expectations (written and run only when the user asks for tests): unit coverage of the new predicate in
`OtlpAgentAdapter.test.ts` and an end-to-end run with a real signed-out daemon and a delayed sign-in; the ticket's
`tests/integration/analytics-auth-gate-after-logout.test.ts` is absent from this branch.

## Non-goals

- Holding tool hooks (`PreToolUse`/`PostToolUse`), `Stop` or any other hook.
- Holding SessionStart for homes with a connection record and no stored destination.
- Changing the awaiting-login listener, the watcher interval or the daemon swap-in (EPMCDME-18345, EPMCDME-18347).
- Holding a batch after a timeout or reset (the daemon may have spooled it).
- Guaranteeing replay order: a held prompt is appended behind bytes a later hook already spooled (OTLP doc :179).
- Changing the owner-pending entry shape, retention, or queue cap (32 MB, `owner-pending.ts:15`).

## Decisions

- Separate hold predicate (default = `holdsUntilDelivered`) over widening `holdsUntilDelivered`: avoids changing `recoverWithoutDaemon` and the unresolved-start hold for prompts.
- Hold scope is `UserPromptSubmit` (plus the existing SessionStart) over every stamped hook: the ticket expects the prompt and the start; tool hooks stay lossy and are a non-goal.
- Hold on every "certainly not taken" cause over holding only the awaiting-login 401: the sender cannot tell the causes apart (`utils.ts:108`) and a second classifier would be a second mechanism.
- Replay through the existing owner-pending queue and `processPendingOwner` over a daemon-side intake while awaiting login: no new mechanism, the ticket says "collected once the daemon has the login".
- SessionStart left to the #956 stored-destination hold over a new hold: the ticket's premise predates #956; legacy homes without a stored destination are left as they are.

## Open risks

- Order: the held prompt replays behind later spooled bytes; whether the backend orders by hook time and shows the right first prompt and start time is unverified (backend not in this repo).
- Replay needs the daemon's later login to have the same fingerprint and `api_identity` as the stamping login (`owner-pending-replay.ts:104-105`); a different login leaves the entry to expire after 24 h.
- Whether `proxy connect --claude-otlp` always writes the stored destination, and whether a no-login SessionStart resolves it, is unverified at HEAD (AC7 checks it).
- A sign-in landing mid-send (timeout) still loses the batch, by the certainly-not-taken rule.
- Existing unit tests that assert a prompt is not held may need updating.
