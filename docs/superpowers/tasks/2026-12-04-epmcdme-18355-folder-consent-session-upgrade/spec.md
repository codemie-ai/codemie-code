# An open session keeps the folder consent it started under — Spec

**Ticket**: EPMCDME-18355 · **Date**: 2026-12-04 · **Size**: M (16/36) · **Story**: `story.md` in this folder

## Problem

A running session freezes a reference to the consent it started under; every later check asks the consent store
whether it still holds (`consentStatus`, `src/agents/core/evidence/consent-store.ts:175-195`). Today a folder consent's
reference is `revoked` for a proxy-profile project with no answer, even when the consent names that project
(`:115-120`, `:187-191`), and for every session once a "yes" is stored (`:184-186`). A session opened under CLI 0.17.5
with a folder consent is so stopped for good by the first check of the new build, though the consent is still stored
(`src/agents/core/evidence/stop-marker.ts:10-14`).

The same stop is written when nothing can be told at all. When the answers file, the consent store or the folder
cannot be read (any read error but a missing file, bad JSON, an unknown version: `:86-102`, `:192-194`,
`src/agents/core/evidence/project-consent.ts:60-77`) the re-check answers `unknown`, and `consentHolds` (`:198-200`)
folds it into "does not hold": both hooks, the replay and the send guard write the permanent `consent_revoked`, and
the replay deletes the held batch (`src/providers/plugins/sso/proxy/plugins/otlp-spool/owner-pending-replay.ts:132-136`).
Only the legacy metrics gate waits (`src/agents/core/session/legacy-metrics-gate.ts:202`).

## The re-check after the change

By the answer stored for the session's project (owner and environment as today); **bold** is new:

| Answer | Frozen reference | Verdict |
|---|---|---|
| no | any | `revoked` |
| yes | the yes's own | `holds` |
| yes | an entry still stored for the same owner and environment: all-folders, or **a folder entry, whatever project it names, in any folder** | `holds` |
| yes | anything else, or a removed entry | `revoked` |
| none | an all-folders entry still stored | `holds` |
| none | a folder entry still stored for the session's own project, **the proxy profile's project included**, covering the folder when the check knows one | `holds` |
| none | a removed entry; or, with no all-folders entry as in the last `holds` row: a folder outside the entry of the session's own project | `revoked` |
| none | **a folder entry still stored for the same owner and environment that names another project, in any folder, with no all-folders entry as in the next row** | **`unknown`: the session waits for the project's answer** |
| none | **a folder entry still stored for the same owner and environment, whatever project it names, in any folder, while an all-folders entry is stored that gives a new session of the project its consent** | `holds` |
| unreadable answers file, store or folder | any | `unknown` |

The lookup that gives a **new** session its consent (`lookupConsent`, `:138-157`) is unchanged: there a folder entry
never covers the proxy-profile project. For a session whose project came from its folder, "in any folder" is any
folder of that project: the folder-to-project comparison runs before the consent is read
(`src/agents/core/evidence/session-scope.ts:43`).

## What each path does with `unknown`

`unknown` is never a stop: no marker, no notice, nothing deleted. Each path takes the outcome it already has for
"not now" (paths under `src/`; `otlp-spool/` is `providers/plugins/sso/proxy/plugins/otlp-spool/`):

| Path | Today | After the change |
|---|---|---|
| `scopeViolation` (`agents/core/evidence/session-scope.ts:39-52`) | `consent_revoked` | a third value, neither a stop reason nor `undefined`, when either of its two reads (`:47`, `:48`) is `unknown` |
| Claude Code hook gate (`agents/plugins/claude-code-otlp/claude-code-otlp.plugin.ts:284-286`, `:326-334`) | marker and notice | the branch unreadable preferences take: `'stop'`, no marker, no notice, nothing spooled for that hook |
| Copilot CLI hook (`agents/plugins/copilot-cli-otlp/copilot-cli-otlp.plugin.ts:161-168`) | marker | `'stop'` with no marker, as at `:157-160` |
| Owner-pending replay (`otlp-spool/owner-pending-replay.ts:126-138`) | marker, batch deleted | `return false`, as at `:122`: the batch stays queued, holds back the later batches of its session (`:188`) and expires at the held retention with a recorded loss (`:44-67`) |
| Send guard (`otlp-spool/evidence-send.ts:59-62`) | marker | `false` with no stop, as at `:49` |
| Legacy gate (`agents/core/session/legacy-metrics-gate.ts:202`) | transient withhold | unchanged |

## Approach

The re-check gets no second matching predicate. The `proxyProject` condition moves out of `scopeMatches` (`:115-120`)
into the filter of `lookupConsent` (`:148`), the one place that decides for a new session; `scopeMatches` stays the
single statement of what an entry grants (owner, environment, project, the Latin-1 rule of the all-folders entry) for
both. Under a "yes", and with no answer beside an all-folders entry that matches the scope, the re-check accepts a
folder entry of the same owner and environment whatever its project. No consumer is edited for the rule, each already
takes the store's verdict: `scopeViolation`
(`src/agents/core/evidence/session-scope.ts:39-52`: both hooks, the owner-pending replay), `sendGuard`
(`src/providers/plugins/sso/proxy/plugins/otlp-spool/evidence-send.ts:59`), the legacy metrics gate
(`src/agents/core/session/legacy-metrics-gate.ts:200`).

The consumers are edited for one thing only, what they do with `unknown` (the table above). `scopeViolation` and
`sendGuard` read `consentStatus`; `consentHolds`, left with no reader, is removed. The wait of a session under another
project's folder consent is that same `unknown`: no fourth verdict and no second mechanism.

## Acceptance criteria

- AC1: A session opened under 0.17.5 with a folder consent for its own project, the project having no answer: after the upgrade its activity inside the consented folder is sent and the session is not stopped. (story AC1)
- AC2: A session open under a folder consent keeps sending once a "yes" is stored for its project, whatever project the folder consent names and in whatever folder the session is; a session whose project came from its folder: in any folder of that project; a session stopped before the "yes" stays stopped.
- AC3: A "no" stored for the session's project, or the removal of the folder consent, stops the session; it sends nothing more. (story AC3)
- AC4: A session open under a folder consent for another project than its own, its project having no answer and no "all repositories" agreement that gives a new session of it its consent, sends nothing and is not stopped, in whatever folder it is. Once a "yes" is stored for its project it sends (AC2); a "no", or the removal of the folder consent, stops it (AC3).
- AC5: A new session of the proxy profile's project gets consent only from the project's answer or an earlier "all repositories" agreement, never from a folder consent, as now. (story AC5)
- AC6: For a project with no answer and folder consents on the machine, the consent line of the doctor and of the analytics status says that folder consents no longer cover the project for new sessions, which wait for consent. (story AC6)
- AC7: A session already stopped before the fix was installed stays stopped. (story AC7)
- AC8: AC1-AC4 and AC12 give the same verdict on every re-check path: both hooks, the replay, the send guard, the legacy gate. The folder is checked only where the path knows one, as now (hooks and replay: the live folder; legacy gate: the start folder; send guard: none).
- AC9: With no answer, a session that leaves the consented folder is stopped with the existing `folder_changed` on the hook and replay paths (`session-scope.ts:46-48`).
- AC10: Any unreadable input gives `unknown`, never `holds`; the re-check writes neither consent file.
- AC11: Every comment and doc line under Texts states the rule as it now holds, with no change history.
- AC12: With no answer, while an "all repositories" agreement stored for the same owner and environment gives a new session of the project its consent, a session open under a folder consent keeps sending, whatever project that consent names and in any folder (a session whose project came from its folder: in any folder of that project). The removal of the folder consent stops it; once the agreement is removed, AC1, AC4 and AC9 decide.
- AC13: A consent that cannot be told (an unreadable answers file, consent store or folder, or the wait of AC4) stops no session on any path: no stop marker is written, no notice is queued and no held batch is deleted. While it lasts nothing of the session is sent: a hook spools nothing, the replay leaves the batch queued, the send guard refuses the send, the legacy gate withholds as now. From the first check that can tell the consent, the verdict of the table decides.

## Non-goals

- A session open under a folder consent for its own project waiting for consent until the project is answered: it keeps sending (AC1).
- A folder consent for another project covering the proxy profile's project while it has no answer and no "all repositories" agreement gives a new session of it its consent: nothing of that session is sent before the answer.
- Resuming stopped sessions; clearing stop markers. (story NG3)
- The other findings on this build: a fresh session stopped by a hook event before its start event; a session held with no destination record; a session lost when the background destination moves to another environment. (story NG4)
- Stopping a session that stayed silent through a whole "no" and whose user agreed again before its next activity. (story NG5)
- Any change of the backend or of the wire. (story NG6)
- The legacy metrics feed's own second consent look-up at send time. (story NG7)
- The legacy gate's look-up for a session whose start could not read the store (`consentToCheck`, `src/agents/core/session/legacy-metrics-gate.ts:166-182`): it stays on the rule for new sessions.
- A new stop reason, a new notice, a changed notice text.
- A hold reason, a held retention or a backoff for a session whose consent cannot be told, and a reason for it in `doctor` / `status`.
- Keeping or replaying the events of a hook skipped while the consent cannot be told.
- A change of what the legacy gate does with `unknown`.
- The folder-to-project comparison of a session whose project came from the folder (`session-scope.ts:43`): moved to a folder of another project it is still stopped, under a "yes" or an "all repositories" agreement too.
- Any write, migration or clean-up of `work-consent.json` or `project-consent.json`.
- A change of the CLI version (`package.json:3`); an automatic replacement of a running proxy daemon of the unfixed build.
- `tests/e2e/subscription-analytics/drive.mjs`.

## Decisions

- D1: With no answer an open session keeps sending when its folder consent names its own project and it stays in the consented folder, over being stopped — user
- D2: Once a "yes" is stored the session keeps sending whatever project the folder consent names, in any folder, over requiring the same project or folder — user
- D3: A session already open keeps the consent it started under, over waiting for consent like a session that starts after the upgrade — user
- D4: A "no" followed by a new "yes" for a silent session is left as it is, over closing that case — user
- We decided that a session under a folder consent granted for another project waits for the project's answer, nothing of it sent and no stop written, over the stop "as it is now" of the story's D5 and the ticket's criterion 4, which this replaces: such a session has no consent for the project it sends to, so it must not send, but it withdrew nothing, so it must not be stopped for good — user
- D6: The legacy metrics feed's send-time look-up is not changed, over aligning it: for a session opened under 0.17.5 it does not run, the session file and the evidence record holding the same project and origin (`src/cli/commands/hook.ts:1060` at the tag `v0.17.5`) — user, answers AR-2
- We decided one exception to the wait for the project's answer: with no answer, while an "all repositories" agreement stored for the same owner and environment gives a new session of the project its consent, a folder consent's reference holds whatever project it names, in any folder, over the wait: the consent for the project exists, a new session there is sent, and holding the open one back would protect nothing — user, answers AR-3
- We decided that the fix holds only with a proxy daemon started by the fixed build, with `codemie proxy restart` as its precondition on a machine that ran the unfixed build, over a version above the unfixed build's that would replace the daemon: the version is not changed by this fix — user, answers AR-1
- We decided to narrow AC2 for a session whose project came from its folder to any folder of that project, over "in whatever folder the session is": the content of another project's folder is not covered by this project's "yes" — user, answers AR-4
- The two lines printed when a "yes" is stored and the comment of the scope check are corrected under Texts, over leaving them as non-goals: they say a "yes" applies to new sessions only, which D2 makes untrue — user, answers AR-5
- The `proxyProject` condition moves from `scopeMatches` into the filter of `lookupConsent`, over a second matching predicate for the re-check: `scopeMatches` stays the single statement of what an entry grants, and AC5 holds because the new-session lookup keeps the condition — user
- We decided that a consent verdict that cannot be told is not a stop, over the permanent `consent_revoked` that both hooks, the replay and the send guard write for it today: an unreadable file is not a withdrawal, and each path already has an outcome for "not now" that writes no marker — user
- We decided that the wait for the project's answer is the store's existing `unknown`, over a verdict or a mechanism of its own: the outcome it needs is the one an unreadable store gets — user
- We decided to accept that a wait is recorded nowhere on the send path (no hold, no held retention, no backoff, no reason in `doctor` / `status`) and that the events a skipped hook builds from its own input are lost, over a hold reason of its own — user
- We decided one real-store test case per consumer for an unreadable store, asserting that no stop is written, over asserting the permanent stop those paths write today — user
- The rule changes once in the consent store, over an exception in each of the five consumers.
- Folder consents are not turned into project answers at upgrade, over a migration: a folder consent is not a "yes" for the project.
- The "yes" row covers every session, proxy-profile project or folder's project, over proxy-profile sessions only: AC2 names no origin.
- Under a "yes" a folder reference holds only while its entry is stored for the same owner and environment, over any earlier reference: what "removed" means in AC3.
- Leaving the consented folder with no answer stops with the existing `folder_changed`, over a new reason or no stop.
- The report line reads `Consent for project <P>: not answered; folder consents no longer cover it for new sessions, which wait for consent`, over a second line: the prefix its tests pin stays.
- The `[Unreleased]` consent entry of `CHANGELOG.md` is amended, over a new "Fixed" entry: the defect was never released.
- The table is proven on real store files and each consumer group once against the real store, over mocked verdicts alone.
- The wait under another project's folder consent does not depend on the folder the session is in, over a `folder_changed` stop outside that entry's folder: the "yes" it waits for holds in any folder (D2).
- `unknown` on either of `scopeViolation`'s two reads is the wait, over a stop decided by the other read.
- `consentHolds` is removed with its last reader, over keeping a boolean that folds `unknown` into "does not hold".

## Tests

Only what the repository already uses: vitest, real files under a temporary `CODEMIE_HOME`, entries seeded through
`src/agents/core/evidence/__tests__/work-consent-seed.ts`, answers through `writeAnswer`.

- `src/agents/core/evidence/__tests__/consent-store.test.ts`: every table row. `:308` reverses, `:306` stays
  (`lookupConsent` gives none), the claim at `:372` reverses. New: a folder reference under a "yes" (own project,
  another project, another folder, entry removed, then a "no"); a folder reference of another project with no answer
  (an all-folders entry stored: holds in any folder; that entry removed: `unknown` in any folder, then `holds` after a
  "yes", `revoked` after a "no", `revoked` once the folder entry is removed); an upgrade sequence (an entry as
  0.17.5 wrote it, the reference frozen, re-check with no answer, then after a "yes"), with a re-check for a session
  whose record and frozen reference are reused on a resume (`src/agents/core/evidence/stamp.ts:235-240`): it still
  holds with no answer. The `consentHolds` assertions (`:89-308`) become `consentStatus` assertions.
- One real-store case each, a proxy-origin record with a folder reference, failing under the old rule:
  `scopeViolation`, `sendGuard`, the legacy gate with `analyticsProjectOrigin: 'proxy'`. The legacy case enters through
  `alignLegacyMetricsProject` and then `legacyMetricsVerdict`, as every sender does, with a session file and an
  evidence record holding the fields 0.17.5 wrote, and asserts that the frozen folder reference is kept.
- One real-store case per consumer of an unreadable `work-consent.json`, a folder reference under a "yes", each
  asserting that no stop marker exists afterwards: `scopeViolation` answers its third value; the Claude Code hook gate
  and the Copilot CLI hook answer `'stop'` and spool nothing; the replay answers false and the batch file is still
  there; `sendGuard` answers false; the legacy gate waits (`legacy-metrics-gate.ts:202`). One of them repeats with a
  readable store and another project's folder reference with no answer.
- The mocks of `consentHolds` follow its removal: `src/agents/core/evidence/__tests__/session-scope.test.ts:8-9`,
  `:31-42`; `src/providers/plugins/sso/proxy/plugins/otlp-spool/__tests__/forwarder-contract.test.ts:81`, `:123`, `:329`.
- The report line: `src/cli/commands/proxy/__tests__/index.test.ts:1883`, `analytics-project-report.test.ts:151`,
  `doctor-compose.test.ts:318`. The line printed at a "yes": `src/cli/commands/proxy/__tests__/connect-consent.test.ts:81`.

## Texts

`src/agents/core/evidence/consent-store.ts:12-22`, `:53-58`, `:110-114`, `:168-173`;
`src/agents/core/session/legacy-metrics-gate.ts:70`; `src/agents/core/session/types.ts:196-199`;
`src/cli/commands/proxy/analytics-project-report.ts:269-277`, `:321`; `docs/ARCHITECTURE-OTLP-PLUGIN.md:117`, `:304`;
`docs/PROXY-AND-ANALYTICS.md:103`, `:107`; `docs/COMMANDS.md:1998`; `CHANGELOG.md:26`;
`src/cli/commands/proxy/connect-consent.ts:120`; `src/cli/commands/proxy/analytics-consent-command.ts:117`;
`src/agents/core/evidence/session-scope.ts:36-37`.

`consent-store.ts:53-58` and `docs/ARCHITECTURE-OTLP-PLUGIN.md:304` say that the `proxyProject` flag decides the
new-session lookup alone.

For `unknown` and the wait: `src/agents/core/evidence/session-scope.ts:32-38`;
`src/providers/plugins/sso/proxy/plugins/otlp-spool/evidence-send.ts:34-39`;
`src/providers/plugins/sso/proxy/plugins/otlp-spool/owner-pending-replay.ts:124-125`;
`src/agents/plugins/claude-code-otlp/claude-code-otlp.plugin.ts:233-237`, `:301`;
`src/agents/plugins/copilot-cli-otlp/copilot-cli-otlp.plugin.ts:126-129`; `docs/ARCHITECTURE-OTLP-PLUGIN.md:303`.

## Compatibility and risks

- Nothing on the wire changes: every deployed backend works with the fixed CLI. Both consent files keep their format,
  so a 0.17.5 CLI on the same machine reads them as before.
- The change loosens a check that decides whether personal-subscription data leaves the machine: a wrong `holds` sends
  without consent, a wrong `revoked` is a permanent stop.
- The fix holds only with a proxy daemon started by the fixed build: the send guard and the replay run in the daemon,
  a running daemon is taken for older only by a lower version or none (`src/cli/commands/proxy/daemon-manager.ts:354-361`),
  and the unfixed build and the fix both carry `0.17.5` (`package.json:3`), so nothing replaces it and a stop it writes
  stays. On a machine that ran the unfixed build, `codemie proxy restart` right after installing and before any
  activity in an open session is a precondition of the fix and a step of how it is verified.
- Accepted: on the send path a wait is recorded nowhere. A refused guard returns with no hold, no held retention and
  no backoff, and the tick asks again every pass
  (`src/providers/plugins/sso/proxy/plugins/otlp-spool/forwarder.ts:620-624`, `:629-632`); `doctor` / `status` show the
  session as `Not sent yet` with no reason (`src/cli/commands/proxy/session-state.ts:137`). A session whose project is
  never answered keeps its unsent data with no recorded loss.
- Accepted: a hook skipped during a wait builds nothing (`src/agents/core/OtlpAgentAdapter.ts:179-180`, `:321`). The
  events it builds from its own input (prompts, tool calls, the session's start and end) are lost; those Claude Code
  derives from the transcript are derived again by the next hook that passes, the transcript cursor moving only on an
  accepted send (`src/agents/plugins/claude-code-otlp/transcript/orchestrator.ts:21-22`).
- A batch the replay leaves queued shows in `doctor` / `status` as waiting for login
  (`src/cli/commands/proxy/session-state.ts:122-127`), and its loss at the held retention is recorded under the reason
  of an unresolved owner or an undelivered batch (`owner-pending-replay.ts:26-27`, `:60`), not of a consent.
- Deleting an unreadable `work-consent.json`, as the store's error message suggests, removes the folder entries and
  stops the sessions that froze them.
