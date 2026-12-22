# EPMCDME-19029 — design note (proposal for architecture review)

Status: **proposal**, not approved. Inputs: the ticket (below), `technical-analysis.md`, `reproduction.md`.

## Problem

With no `--profile` and a background connector (`--claude-otlp`, `--claude-desktop`, ...), `chooseConnectProfile()`
(`src/cli/commands/proxy/connect-destination.ts:261`) checks the profile recorded in `proxy-connection.json` before
the active profile. A user who runs `codemie profile switch A` after an earlier `proxy restart --profile B` still
connects on B, and without `--verbose` only sees `Using profile: B`. With no record, no stored destination and
several SSO profiles, connect shows a list (or, non-interactively, throws) even though the active profile is
SSO-backed. Both are reproduced in `reproduction.md`.

The recorded profile was put first on purpose (#956, v0.17.6, spec AC18): homes upgraded from an earlier version
keep the profile they already ran on, and the next connect saves it without asking.

## Hard constraint (from the user)

Existing working profile logic must not break or change: `--profile`, `profile switch`, `profile status`,
`ConfigLoader` resolution (local `.codemie/` over global), `resolveSsoProxyConfig`, `explicitSsoProxyConfig`,
`activeSsoProxyConfig`, `proxy start | restart --profile`, the record and the stored destination formats, hook cold
start (`cold-start-target.ts`), `restart` without `--profile`, and connect without a background connector
(`resolveConnectProfile(false, …)`).

## Proposed change (Option A — recommended)

Only `chooseConnectProfile` changes, plus the one profile line connect prints. When `--profile` is absent:

1. **The active profile first, when it is SSO-backed.** Resolve it once with the existing
   `ConfigLoader.getActiveProfileName(cwd)` + `ConfigLoader.load(cwd, { name })` + provider `authType === 'sso'`
   check (the code `activeSsoProxyConfig` already runs, extracted into a non-throwing helper that both use, so
   there is still one rule for "the active profile is SSO-backed").
   - No record, or the record names the same profile → use it (`profileSource: 'active'`). Nothing else changes.
   - The record names a **different** profile:
     - In a terminal without `--yes`: one list prompt, "Which profile should connect use?", the active profile
       preselected and the recorded profile as the second choice, each labelled (`active profile` /
       `used by the existing proxy connection`). Ctrl+C → `No profile was chosen. Nothing was changed.` (same as
       `promptForProfile`). Choosing the recorded one takes the existing record branch unchanged.
     - With `--yes` or non-interactive: the active profile, plus a printed line (not verbose-only):
       `Profile "A" is active; the existing proxy connection used "B". Connecting with "A". To keep "B": codemie proxy connect --profile B`.
2. **The active profile is not SSO-backed** (litellm, bedrock, jwt, anthropic-subscription, ...), or cannot be
   resolved → **today's order, untouched**: record → stored destination + active (throws as now) → `--yes` →
   the only SSO profile → list. This keeps every current outcome for non-SSO active profiles, including the
   record-of-a-gone-profile path built from the stored destination (`profileConfigOfRecord`).
3. The `--yes` without `--profile` deprecation notice stays where it is (it fires only on the path it fires on today).

Printing: the non-verbose `Using profile: X` line (`connect-orchestrator.ts:1297-1307`) gains the reason when the
profile did not come from the active profile or `--profile`, e.g. `Using profile: B (from the existing proxy
connection; to use the active profile "A", run codemie proxy connect --profile A)`. The OTLP confirmation header
(`prompts/analytics-confirmation.ts:123`) prints the same suffix.

### Effects through existing mechanisms (no new code)

- `ensureDaemon` restarts a daemon running on another profile when the chosen profile changes, as it does today
  for `--profile`. Clients routed through it reconnect.
- `finishConnect` rewrites `proxy-connection.json` with the chosen profile, so hook cold start and `restart`
  without `--profile` follow the user's choice afterwards (as they do today after `connect --profile A`).
- `fromWorkingFolder` (`connect-orchestrator.ts:1284`) depends on `profileSource === 'record'`; the active path
  returns `'active'`, so the profile folder is recorded from the working folder, as today for active.
- With a destination stored, analytics keep going to the stored destination either way (confirmation flow
  unchanged); only the daemon's upstream profile follows the choice.

### Upgraded homes (AC18)

A record and no stored destination, active == recorded: no change. Active != recorded: in a terminal the user
picks (active preselected); non-interactive takes the active profile and says so. This deliberately narrows AC18.
Spec text, tests pinning the record-first order (`connect-destination.test.ts:221`, `:534`, `:560`) and
`docs/PROXY-AND-ANALYTICS.md:86` are updated to the new order.

## Alternatives considered

- **Option B — keep the record first, only print the source without `--verbose`.** Smallest change, no behaviour
  change; fixes "silently" but not "ignores the active profile". The ticket's expected result asks for the
  active profile.
- **Option C — active first everywhere, no prompt.** Simplest code, but silently drops the recorded profile for
  upgraded homes and gives no chance to keep it.
- **Option D — prompt whenever record != active, also when the active profile is not SSO-backed.** Changes the
  error a non-SSO active profile gets today; out of scope for this ticket.

## Out of scope

Deleting `proxy-connection.json` on `proxy stop` / `disconnect`; changing `profile switch` to touch the proxy;
connect without a background connector.

---

## Decisions after the architecture review (user, 2026-12-15) — these supersede Option A above

Review: `arch-review/arch-review-brief.local.md` (request-changes; AR-1 high, AR-2..AR-4 medium).

1. **Option A′ is chosen.** Change only the recorded-profile branch of `chooseConnectProfile`. Every no-record
   branch (stored destination + active, `--yes` + deprecation notice, only SSO profile, list) stays byte-for-byte
   as today. The active profile is not moved above any branch.
2. **No record, nothing stored, several SSO profiles: keep the list** with the active profile preselected (spec AC2
   unchanged). The ticket's second symptom is not changed.
3. **Destination saved + record ≠ active: only print**, never prompt (spec AC12 "asks nothing" kept).

Resulting behaviour, only when there is no `--profile` and the record's profile ≠ the active profile and the
active profile is SSO-backed (resolved by a new non-throwing helper shared with `activeSsoProxyConfig`; that
function keeps its throws and messages):

- **Terminal, no `--yes`, no destination stored:** ask with the existing `promptForProfile` (extended with optional
  labels/message, not a second prompt), active profile preselected. Each choice names what it reports to (the
  profile's `codeMieProject`) and where it comes from (AR-2). Ctrl+C → `No profile was chosen. Nothing was changed.`
  Choosing the recorded profile follows today's record branch unchanged; choosing the active one follows the
  existing active resolution (`profileSource: 'active'`).
- **`--yes`, no terminal, or a destination stored:** keep the recorded profile (today's outcome) and always print,
  without `--verbose`, a line naming the source, the active profile and `codemie proxy connect --profile <active>`.
  With a destination stored, the line also notes analytics keep going to the saved destination.
- **Running proxy (AR-4):** if a daemon is running on the active profile, use the active profile with no question
  (nothing restarts). If a daemon runs on another profile, compare against it instead of a stale record and label it
  as the running proxy.
- **Active profile not SSO-backed or unresolvable**, or record == active: today's behaviour exactly, no new output
  except that the profile-source hint is shown only when the hinted profile is SSO-backed.
- One function builds the "where the profile came from" text, used by both print sites
  (`connect-orchestrator.ts` `Using profile` line and `prompts/analytics-confirmation.ts` header).
- After the user keeps the recorded profile in the prompt, print `codemie profile switch <recorded>` as the way to stop
  the repeated question.
- `codemie setup`'s Claude OTLP reconnect (`setup.ts:451-458`): verify it cannot hit the new prompt in a way that
  makes a privacy step pick a profile; if it can, pass it the recorded/running profile.
- Spec #956 and `docs/PROXY-AND-ANALYTICS.md`: update only the lines describing the record branch; AC2, AC3, AC12
  stay as written. Record the AC18 narrowing (terminal-only prompt when no destination is stored) as a user decision.
- Tests (to be written as part of the plan's TDD): record ≠ active in a terminal (pick active / pick recorded /
  Ctrl+C), with `--yes`, with no TTY, with a destination stored; non-SSO active + record; record == active; daemon
  running on the active profile; daemon running on a third profile. Existing tests for no-record paths must pass
  unchanged (that is the hard-constraint check).
