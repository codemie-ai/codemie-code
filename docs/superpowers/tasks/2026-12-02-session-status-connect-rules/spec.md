# Spec — slice 3b: per-session status and the connect, resend and disconnect rules

Size L (23). Source: `requirements.local.md` "Slice 3b scope"; target state: proposal cards "Status shows where each session's data went", case 2 table, case 3 check; details steps 6 and 9.

## Why

Status and doctor report sums (`px/analytics-project-report.ts:247`, `spool/delivery-summary.ts:162`), so a developer cannot see where one session went or what it waits for. Connect stores a project the login may not reach (`px/connect-destination.ts:258-278`). `--claude-otlp` can move an app's model traffic to CodeMie (`px/connect-orchestrator.ts:226-265`). `resend` and `disconnect --claude-otlp` act without showing what they touch (`px/analytics-resend-command.ts:66-80`).

Paths: `px/` = `src/cli/commands/proxy/`, `ac/` = `src/cli/commands/shared/analytics-collection/`, `spool/` = `src/providers/plugins/sso/proxy/plugins/otlp-spool/`.

## Behaviour

1. **Per-session lines.** `codemie proxy analytics status` and the doctor's analytics section list every session the queue still holds, waiting ones first. Each line: session id, project, environment, last delivery time, and at most one state.
   - *One producer.* The lines come from one member of the collection's doctor plan (`px/doctor/plan.ts:38-59`), with one implementation for the project mode and one for the local folder. The project one reads the spool root, every destination segment and the owner-pending queue, and keys by session id: a session in both the queue and the spool is one line, and the queue's state wins.
   - *Totals.* The held counts in the destination findings (`px/analytics-project-report.ts:82,92,106,247`) and the doctor's `On hold` rows (`px/doctor/delivery-sections.ts:56-66`) become counts by state over that same list and scope. `proxy status` and start/restart/connect print those totals and no session lines.
   - *Project*: the session's destination record (`spool/session-destination.ts`), else the session's own recorded project (its status, its evidence record where readable under the signed-in account, a pending entry's `fields.project`), else `unknown`.
   - *Environment*: the destination record, else the stored destination's environment for a pending entry or a segment whose name equals the stored destination's segment; a root session shows the stored destination's environment marked `current destination`; else `unknown`.
   - Text output prints at most 50 session lines, then how many more there are; `--json` carries all.
2. **Last delivery.** A new per-session time in the session status (`spool/session-status.ts:40`), written in the same status write that advances a cursor for a batch the backend accepted, on any stream, hooks included. An answer that accepts some records and rejects others counts; one that accepts none, a discard, or a cursor moved with no request (`spool/forwarder.ts:421,518`, `spool/reopen-hold.ts:325`) does not. The older session-metrics sync never sets it. A session without the field shows `no delivery recorded`. While the running daemon is older than the CLI (`px/analytics-project-report.ts:164-172`), every line shows the last delivery as `unknown` with `codemie proxy restart`.
3. **States.** One table from a session's facts to (state, command), used by both commands and by the totals. Inputs: a pending-queue entry and its binding, the session hold reason, the stop code of a `publication_stopped` hold, `endingDiscard`, a pending delivery failure. First match wins, in this order:

   | Fact | State | Command or text |
   |---|---|---|
   | Pending entry, binding = no destination saved | Waiting for login | `codemie proxy connect` |
   | Pending entry, binding = the stored destination's segment | Waiting for login | `codemie profile login --url <stored login address>` |
   | Pending entry, any other binding | Waiting for login | `codemie proxy connect` |
   | Hold `work_consent_required` | Waiting for consent | the consent grant command; `resend` once a yes stands |
   | Hold `publication_stopped`, stop code `contract_unsupported`, `consent_invalid`, `requires_session` or `response_unverified` | Rejected by backend | project and the stop code |
   | Hold `publication_stopped`, any other code or an unreadable marker | Not sent yet | doctor: the code |
   | Hold `analytics_endpoint_mismatch` | Not sent yet | doctor: `codemie proxy restart` |
   | Hold `stamp_pending`, `stamp_invalid`, `evidence_capacity`, `personal_not_forwardable`, `verdict_unavailable`, `classification_unresolved`, `session_mismatch`, `session_id_absent`, `organization_encoding_unsupported`, `project_conflict`, `otlp_unparseable`, `otlp_entry_too_large`, `publication_contract_unavailable` | Not sent yet | doctor: the reason |
   | `endingDiscard` set | Rejected by backend | project and the backend's reason text |
   | Pending failure `delivery_rejected` | Rejected by backend | project and the HTTP code |
   | Pending failure `destination_unavailable`, `destination_hold`, `response_unverified`, `delivery_failed` | Not sent yet | doctor: the reason and the next retry |
   | Unsent data, none of the above | Not sent yet | — |
   | Nothing unsent | no state | — |

   Status prints the state and its command; the `doctor:` texts appear in doctor only. The doctor's consent remedy text (`px/doctor/delivery-sections.ts:45`) is reworded to the table's.
4. **Local-folder machines.** The local implementation lists the sessions in the local spool as `local folder, not moved yet`, plus the folder sessions whose newest file was written in the last 24 hours as `local folder, moved <time>`. The moved time is derived, the newest mtime of the session's folder files; nothing new is stored. The 50-line bound of item 1 applies. Last delivery stays one line per target (`ac/local-doctor.ts:153`). Shown by the local doctor and `analytics sync status` (`ac/local.ts:48`).
5. **JSON.** `proxy analytics status --json` gains a top-level `sessions` key, always present (an empty array when there is none), whatever the daemon's state and with no connector; existing keys do not change.

   ```ts
   interface SessionLine {
     id: string;
     mode: 'project' | 'local';
     project: string | null;            // null = unknown
     environment: string | null;
     environmentIsCurrent?: true;       // root session: the stored destination's
     lastDeliveryAt: string | null;     // ISO time; project mode
     movedAt?: string | null;           // local mode; null = not moved yet
     state: 'waiting_login' | 'waiting_consent' | 'rejected' | 'not_sent' | null;
     reason?: string;                   // hold reason, stop code, HTTP code or backend text
     command?: string;
   }
   ```
6. **Access check at connect.** When connect is about to save a destination, it fetches the signed-in account's projects (`fetchCodeMieUserInfo`, `accountProjects`, `src/providers/core/codemie-auth-helpers.ts:298,348`). Project not in the list: connect stops, saves nothing, and says which project and login, with `codemie setup` as the fix; `--yes` does not bypass it. A 401, a 403 or a redirect to the sign-in page also stops connect, with the sign-in command. A network failure or an answer without the project arrays: connect goes on and prints one line that access was not checked. A connect that keeps the stored destination does not check. On a local-folder machine the stop comes after slice 3a's leave (`px/index.ts:404-421`), so it is followed by 3a's undo (`ac/local.ts:255-272,304-309`): the settings are written back, the spool, exclusion marks and clients' entries were not taken away, the local daemon is started again by the next hook, and the message says the machine stays local.
7. **`--claude-otlp` at connect.** Until 2026-12-31 it keeps routing Claude Desktop and the VS Code extension as in 0.17.x. A run in which it routes or refreshes either app prints a registered deprecation notice (`src/cli/deprecation.ts`) naming `--claude-desktop` and `--vscode-claude-code`; routing by `--claude-otlp` stops on the removal date. No route code or text is removed in this slice.
8. **`resend`.** The header shows the environment and owner of the stored destination only; with none stored it says so and names `codemie proxy connect`. The sessions shown are the releaser's own verdict without the write (`spool/hold-release.ts:78-126`), each with the project and folder of its record (`unknown folder` where the record has none or cannot be read under this account). It then asks with the Confirm/Decline list (`px/connect-destination.ts:298`); Confirm releases only the session ids shown. `--yes` (new) skips the question. Unattended without `--yes`: it still sends, prints the header, and prints a registered deprecation notice (removal 2026-12-31); after that date it stops as connect does. Nothing to release: no question. `KEPT_TEXT` loses its folder and `--all` wording.
9. **`disconnect --claude-otlp`.** One plan of what the run will remove is computed once; the list and the removal both use it. Before any change it lists the apps whose CodeMie proxy route it will remove and asks; an app whose check failed is listed as `could not be checked` and counts as routed. `--yes` skips; unattended without `--yes` proceeds with a registered deprecation notice (2026-12-31) and stops after that date. No app in the plan: no question. It still removes those routes, including ones an earlier `connect --claude-otlp` added. The stored destination and the consent answer stay.

## Acceptance criteria

- AC1 Status and doctor show one line per queued session with project, environment and last delivery; waiting sessions come first; a session in both the pending queue and the spool is one line; a background (`--claude-otlp`) session shows its own project; the held totals equal the counts of the lines by state.
- AC2 After the backend accepts a batch of a session, hooks-only or partly accepted included, its line shows that time, and the time is still there after a later, unrelated status write; a discard alone or the session-metrics sync does not change it.
- AC3 A session with no usable login shows "Waiting for login" with the sign-in command; with no saved destination, with `codemie proxy connect`.
- AC4 A governed session with no consent answer shows "Waiting for consent" with the consent command.
- AC5 A session the backend refused shows "Rejected by backend" with the project and the backend's reason where one was recorded, else the error code; a session stopped by the machine itself (collection off, consent revoked, folder excluded) does not show it.
- AC6 A session held for any other reason shows "Not sent yet" in status and the technical reason in doctor only.
- AC7 A status written before this slice shows `no delivery recorded`, a session without a known project shows `unknown`, and while an older daemon runs the last delivery shows `unknown` with `codemie proxy restart`.
- AC8 On a local-folder machine a session in the local spool shows `local folder, not moved yet`, a folder session written in the last 24 hours shows its moved time, and an older one is not listed; targets keep one last-delivery line each.
- AC9 `--json` carries `sessions` in the shape of Behaviour 5, also with the daemon stopped; every earlier key is unchanged.
- AC10 Connect with a project the account does not hold, or with an expired login, stops, with and without `--yes`; the stored destination, daemon and clients are unchanged. On a local-folder machine the settings are restored, the spool and the clients' local entries are still in place, and the message says the machine stays local.
- AC11 Connect proceeds with the one-line note when the project list cannot be fetched for a network failure.
- AC12 `connect --claude-otlp` routes Claude Desktop and the VS Code extension as in 0.17.5 and prints the registered deprecation notice naming `--claude-desktop` and `--vscode-claude-code`.
- AC13 `resend` in a terminal shows the header and the sessions with project and folder and releases only after Confirm; Decline releases nothing; `--yes` asks nothing; a session held after the list was printed is not released by that Confirm.
- AC14 `resend` unattended without `--yes` releases as in 0.17.5 and prints the deprecation notice.
- AC15 `disconnect --claude-otlp` lists routed apps and asks; Decline changes nothing; an app that could not be checked is listed and asked about; unattended without `--yes` proceeds with the notice; destination and consent remain.
- AC16 Copilot sessions on a GitHub login are reported as before, with no consent question.
- AC17 No code, text or test remains for folder-consent wording in resend or in the doctor's consent remedy.
- AC18 The project sent on proxied model requests has the same source as before.
- AC19 Real sessions in an isolated home show AC1, AC2, AC12 and AC14; steps needing the user's sign-in are returned as questions.

## Decisions

- A session outside the three states shows "Not sent yet" in status, its reason in doctor only, over a fourth named state; the requester can overturn it: details step 9 says to show the hold reason in both commands, the main proposal says three states, and the main proposal was followed — user
- Any accepted batch counts as a delivery, hooks included, over OTel streams only; question: Copilot sends hooks only — user
- Status lists sessions still in the queue over a new store of delivered sessions — user
- Local-folder machines get per-session lines in this slice over leaving them to 3c — user
- `disconnect --claude-otlp` shows and asks in this slice over leaving it as is — user
- `disconnect --claude-otlp` still removes app routes over no longer touching them; question: upgraded machines hold routes the old connect added — user
- No Copilot consent model over treating a GitHub login like a subscription — user
- `connect --claude-otlp` keeps routing Claude Desktop and the VS Code extension until 2026-12-31 with a registered deprecation notice over stopping the routing in this slice; question: how "never adds app inference" meets "do not break released flags" — user
- One producer of session lines per mode, a member of the doctor plan, with the totals as counts over its list, over totals and lines on separate readers; question: who owns the rule from hold reason to state and command.
- The full reason table lives in this spec over leaving it to the plan.
- `analytics_endpoint_mismatch` is "Not sent yet" with `codemie proxy restart` in doctor, the same for a root and a segment session, over "Waiting for login"; question: its existing remedy (`px/delivery-health.ts:54-57`).
- A pending session bound to the stored destination gets the sign-in command for its login address, any other gets `codemie proxy connect`, over one command for all.
- The last delivery is a stored field over deriving it from cursors; question: a cursor also advances on a discard.
- A partly accepted batch counts as a delivery over not counting; question: data arrived.
- Old records show `no delivery recorded` and `unknown` over a guessed value (details step 9).
- A session's project is its own recorded one over the currently stored destination's; question: sessions queued before a connect to another project.
- A root session's environment is the stored destination's, marked as current, over `unknown`; question: a root session records none.
- A `publication_stopped` hold is "Rejected by backend" only for the backend's stop codes (`contract_unsupported`, `consent_invalid`, `requires_session`, `response_unverified`) over for every stop; any other code or an unreadable marker is "Not sent yet".
- A pending `delivery_rejected` shows the HTTP code over being left out of the state while retried.
- The local list is the local spool plus folder sessions of the last 24 hours over every folder session; question: the folder is not a queue.
- The moved time is derived from file mtimes over a new stored value.
- A non-member stops connect over a warning; question: what "checks access" does.
- An expired login (401, 403, sign-in redirect) stops connect over passing as "not checked".
- A network failure lets connect go on with a note over blocking (details step 6).
- The access check runs only when a destination is saved over on every connect.
- On a local-folder machine the access check stays after 3a's leave, followed by its undo, over moving the profile choice ahead of the leave question.
- `resend` shows the stored destination's environment and owner and each session's own project over the background-destination lookup's project; question: 3c removes the recorded-profile fallback.
- `resend` releases only the session ids it showed over a second listing at release.
- Unattended `resend` without `--yes` keeps sending until 2026-12-31 with a notice over stopping at once; question: released in 0.17.3 (`CHANGELOG.md:80`).
- After 2026-12-31 unattended `resend` and `disconnect --claude-otlp` without `--yes` stop, as connect does, over proceeding silently.
- `disconnect --claude-otlp` computes one plan for the list and the removal over two checks.
- `personal_not_forwardable` shows "Not sent yet" over "Waiting for consent"; question: no consent answer releases it.

## Non-goals

- Listing a session after it left the queue (sent and past its grace); a history of delivered sessions.
- A Copilot consent or subscription model.
- Stopping an agent before inference when access cannot be confirmed.
- Per-session lines in `proxy status` or after start/restart/connect.
- Changing hold reasons, retention, retry or the sweep; recording a destination for background sessions at intake.
- Changing which targets `--claude-otlp` implies, the route it adds before 2026-12-31, or the explicit `--claude-desktop` / `--vscode-claude-code` behaviour.
- Removing slice 1-2 dead code (`consent-project.ts`, recorded-profile lookup), review triage, docs and CHANGELOG (3c).
- Changing the source of model-request attribution headers.
- Touching the real `~/.claude/settings.json` or `~/.codemie`, running daemons, global installs, push or PR.

## Notes for the plan

- `/v1/user` at connect with a 5 s timeout and no retries, as `src/providers/core/launch-project-prompt.ts:14,43`; one three-valued membership function (member, not a member, unknown) beside `accountProjects`, which `launch-project-prompt.ts:86` can share.
- One helper beside `confirmReplace` for "show, ask, `--yes`, no terminal" with the unattended rule as a parameter; `resend` and `disconnect --claude-otlp` use it.
- `acknowledge` (`spool/forwarder.ts:305`) passes an explicit accepted time into the same `advanceCursor` write; "no discard" is not the signal. The field is parsed in `normalizeStatus` (`spool/session-status.ts:317`).
- The reason table is a full record over the hold reasons, so a missing reason does not compile (as `px/delivery-health.ts:51`).
- `routeBillingLine` (`px/connect-orchestrator.ts:204-206`) stays.
- `DELIVERY_REASONS` (`px/delivery-health.ts:51-61`) stays for machine-wide verdicts that are not per session.

## Assumptions and risks

- Assumption, unverified: the backend refuses analytics for a project the account does not hold; such sessions then show "Rejected by backend". The access check is advisory where it cannot run, and a destination saved before this slice is never checked.
- Not traced: whether a stop marker can be read for a session recorded under another account (treated as unreadable); whether `SessionStatus.project` is set for every root session that has sent; whether `isMemberConfigured('claudeDesktop')` means "holds a CodeMie route" (`px/disconnect-orchestrator.ts:280-281`); whether the analytics folder is pruned after the daily job.
- Assumption: "CLI Insights" in the proposal is the older session-metrics and conversation sync.
- Assumption: a profile's project appears in `/v1/user` with the same text for a member (setup picks from that list); a mismatch in letter case or an admin-only grant outside both arrays stops a member with no way past.
- A root session queued before the destination's environment changed shows the current environment.
- The moved time of a resumed session is its last move.
- The time of a full status read on a large spool was not measured.
- The two unattended deprecations give 29 days of notice.
