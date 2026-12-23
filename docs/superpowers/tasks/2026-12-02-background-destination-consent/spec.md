# Spec — slice 2 of 3: background destination stored by value, per-project consent

Paths are under `src/`; `proxy/` = `cli/commands/proxy/`. "Analysis" = `technical-analysis.md` in this folder; "review" = `arch-review/arch-review.local.json`.

## Why

Background sessions (native Claude Code, Copilot, Claude Desktop collected by the proxy daemon) are reported to whatever a profile *name* resolves to at each hook (`cli/commands/shared/analytics-collection/destination.ts:75-97`, `proxy/cold-start-target.ts:30-66`). A profile edit, a profile switch or a connect from another folder silently moves them (analysis P1). Consent is per folder, positive-only, and a "no" is asked again on the next connect (analysis P3).

## Behavior

**Stored destination.** `codemie proxy connect` with any background connector saves one background destination by value: project, environment address, login owner, and its own login pointer (the login's address in the login store; no credentials, no daemon-start values). `proxy connect` is its only writer. The pointer is its own field, not the connection record's `profile`; `proxy-connection.json` keeps its shape and `profile` keeps meaning "the daemon's upstream profile". `proxy start --profile` and `proxy restart --profile` choose that upstream only; the daemon's analytics project, sync address and forwarding login come from the stored destination. All background connectors share it. It survives a daemon stop and is the single source for every reader that derives the destination today: `backgroundDestination`, `resolveAnalyticsProject` step 2, the background branch of `resolveHookCredentials`, the four daemon spawn paths, `daemonMatchesRequest`'s project comparison, the Cowork producer's project lookup, `signedInSegment` in resend, the analytics project report line (review AR-1).

A login is usable only when the login found through the pointer has the stored environment's API identity and the stored owner. Otherwise nothing is sent: a background hook without a usable login holds its batch, up to the existing 24-hour bound, status and doctor show the held sessions with the fix, and sending resumes after `connect --profile`. This covers a profile edited to another environment, a re-login as another account, and a deleted profile after the daemon has stopped.

A session already open keeps its project when the stored destination changes to another project on the same environment and login. When the environment or login changes, what an open session had queued and unsent is held up to 24 hours for a daemon of the old environment, then dropped; the rest of that session goes to the new destination.

**No destination stored.** With a connection record and no stored destination (every upgraded home), hooks, `proxy start` and the daemon behave as today through the recorded profile, and status, doctor and `proxy start` say the destination is not saved yet and that `proxy connect` saves it. With neither, the working-directory fallback (`proxy/cold-start-target.ts:30-66`, last step) is removed: a background hook holds its batch and status and doctor say to run connect.

**Choosing it.** With no destination stored: `--profile` wins; else the connection record's profile, when there is one, is saved without asking (narrowed 2026-12-15, EPMCDME-19029: when it differs from an SSO-backed active profile, a terminal run with nothing stored and no `--yes` asks between the two, and every other run keeps it and says which profile is active); else one SSO-backed profile is used without asking; several prompt for one; `--yes` without `--profile` uses the active profile as today (`proxy/connect-orchestrator.ts:342-411`) and prints a deprecation notice. With a destination stored, connect without `--profile` keeps it and prints nothing. `connect --profile` naming a different project, environment or login shows old and new and asks to confirm; with `--yes` it replaces and prints one line. A profile with no project stops connect with how to set one; nothing is saved.

**Consent.** The answer governs only the sessions that need consent today: Claude Code sessions classified personal or unknown with a subscription (`providers/plugins/sso/proxy/plugins/otlp-spool/classification.ts:106-112`). Work-funded Claude Code, Copilot and Claude Desktop background sessions report with no question and no gap. One answer, yes or no, per project + environment + login owner, valid in every folder; the destination's owner is the owner of the answer. Asked once at connect when no answer exists for the chosen destination. A stored "no" is never asked again and is changed only by `proxy analytics consent grant`. It is enforced where consent is enforced today, at stamping and at sending, not in the collection policy: a "no" does not stop collection, `analytics disable` and exclusions do.

Answers live in a record older CLIs ignore. An answer there always wins. An old "all folders" entry in `work-consent.json` is read only while the new record has no answer for that owner, environment and project; it counts as a yes for any project chosen on that owner and environment, and connect then writes that yes into the new record without asking, after which the old entry is never read for that key. Folder-only entries do not count for the chosen project. A stored "no" is checked before any `work-consent.json` entry at stamp time and at send time. The rule lives inside the consent store's lookups (`agents/core/evidence/consent-store.ts:132-160`) with their signatures unchanged; readers are not edited, and for a project other than the chosen one the lookups, and so the legacy metrics gate, behave as today. A "yes" in the new record carries an incarnation id, so the session's consent reference exists and changes on re-grant. `consent list` shows the new record's answers and the old entries, marking an old entry as in effect only while the fallback reads it. With no answer, governed sessions are held, not sent, up to the 24-hour bound.

**A "no" or a withdrawal.** A revoke stores a "no" and still removes the `work-consent.json` entries it removes today. The CLI records the answer; the daemon reads it on its tick, stops each affected session and deletes its held data under the session lock; the CLI deletes itself only under the daemon lock when no daemon is alive. The affected set is the held governed background sessions whose evidence record, or owner-pending fields, name this project, environment and owner. No segment directory is removed. A session open at the "no" is stopped, and agreeing again does not restart it. Session-proxy sessions and other projects' sessions are untouched.

**Disconnect** keeps the stored destination and the consent answer.

**Off-switches.** Folder exclusions and `analytics disable` apply to background sessions only, as slice 1 left them (analysis P4). `--scope project` (folder allowlist) limits Claude Code and Copilot background sessions; the Claude Desktop producer reads no allowlist and is not limited by it.

**Notices.** Forms that stay with a new meaning print slice 1's plain notice (`proxy/session-analytics-notice.ts:11-18`: no registry entry, no removal date). Only `--yes` without `--profile` is registered in `cli/deprecation.ts`. The registry is not extended.

## Acceptance criteria

- AC1. After connect, editing or switching the profile, connecting from another folder without `--profile`, or `proxy start|restart --profile other`, leaves background sessions reported to the same project and environment; status and doctor show that destination. A profile edited to another environment, or a re-login as another account, sends nothing until `connect --profile` confirms. After the profile is deleted and the daemon has stopped, sessions are held up to 24 hours, shown in status and doctor with the fix, and resume after `connect --profile`.
- AC2. With several SSO-backed profiles, no connection record and no stored destination, interactive connect asks which one; with exactly one it does not ask.
- AC3. `connect --yes` without `--profile` and no stored destination stores the active profile's destination, succeeds, and prints a registered deprecation notice that `--profile` will be required. With a destination stored it prints no notice and changes nothing.
- AC4. `connect --profile X` against a different stored destination asks to confirm showing both; when the environment or login differs, the confirmation says open sessions' queued data is held up to 24 hours and then dropped; declining changes nothing; `--yes` replaces and prints one line.
- AC5. Connect with a profile that has no project exits with an error naming the fix and writes no destination.
- AC6. Consent is asked once per project + environment + login owner. After a "no", an interactive connect does not ask, wires the hooks, and says personal-subscription sessions are not reported for this project, with the grant command.
- AC7. `--include-personal-subscriptions` after a stored "no" records no consent and prints a notice naming the stored "no" and the grant command.
- AC8. After a stored "no" or a revoke, governed sessions of that project, environment and owner send nothing, a session open at that moment is stopped, and their held data is deleted. A session open under an "all folders" agreement sends nothing after the revoke. A session-proxy session of the same project held at that moment, another project's sessions and work-funded sessions are still there afterwards.
- AC9. An upgraded home with an "all folders" agreement sends without a new question. One with folder-only agreements holds its governed sessions up to 24 hours; status, doctor and the existing in-session notice (`agents/plugins/claude-code-otlp/claude-code-otlp.notice.ts:14`) show them as waiting for consent with the command to answer, and the next connect or `proxy analytics consent grant` answers it. The upgrade itself leaves `work-consent.json` byte-identical. Work-funded sessions are sent throughout.
- AC10. `consent grant [path]`, `grant --all` and `grant --project <chosen>` record a yes for the whole chosen project; `grant --project <other>` records nothing and names the chosen project; `revoke [path]` and `revoke --all` withdraw the whole project's consent; each prints a plain notice that the path or `--all` part is ignored. The product's own hints that print a changed form are reworded (`claude-code-otlp.notice.ts:14`, `proxy/analytics-resend-command.ts:50`, `printEnableLaterHint` in `proxy/connect-consent.ts:58-62`).
- AC11. `--scope project` still limits Claude Code and Copilot background collection to that repo, and says consent now covers the whole project.
- AC12. `disconnect` leaves the stored destination and consent answer; a following connect without `--profile` neither asks for a profile nor for consent.
- AC13. A session-proxy (SSO launch) session is unaffected by the stored destination, the consent answer, exclusions, `--scope` and disable.
- AC14. `analytics disable` stops Claude Code, Copilot and Claude Desktop background sessions; a folder exclusion stops all three for that folder (Desktop: `telemetry/runtime/cowork/CoworkEventProducer.ts:151`, `telemetry/runtime/DesktopTelemetryRuntime.ts:32`).
- AC15. Every v0.17.5 form listed in the analysis ("Task Statements Checked", released flags) still parses and runs. `--yes` without `--profile` is the only new entry in `cli/deprecation.ts`, at the shared date 2026-12-31, and appears in the CHANGELOG deprecation table; CHANGELOG `[Unreleased]` has lines for the stop on a missing project, the disconnect rule, per-project consent and the stored destination.
- AC16. With a destination stored, no code path derives the background destination from a profile name; the recorded-profile lookup remains only for a home with a connection record and no stored destination. The "ask again after a no" path is gone; an older CLI on the same home can still read `proxy-connection.json` and `work-consent.json`.
- AC17. AC1, AC6, AC8 and AC12 are shown on real Claude Code sessions in an isolated HOME / `CLAUDE_CONFIG_DIR`, without touching the user's `~/.claude/settings.json`, running daemons or global installs.
- AC18. With a connection record and no stored destination, a hook and `proxy start` report as before the upgrade, and status, doctor and `proxy start` say the destination is not saved and name `proxy connect`; the next connect saves the recorded profile's destination without a prompt — except, since 2026-12-15 (EPMCDME-19029), in a terminal without `--yes` when the recorded profile differs from an SSO-backed active profile: connect then asks which of the two to use, the active one preselected. With neither, a background hook sends nothing, holds its batch, and status and doctor say to run connect.

## Decisions

- Keep `--yes` without `--profile` working on the active profile with a deprecation notice over requiring `--profile` now; only when no destination is stored — user
- Confirm a change of the stored destination interactively, `--yes` replaces and says so, over replacing silently or refusing under `--yes` — user
- Stop connect on a profile with no project over warning and continuing; no network access check — user
- Carry over only "all folders" agreements as a yes over widening folder-only agreements or asking everyone; no migration at upgrade, the waiting state visible in status and doctor — user
- Folder forms of consent grant/revoke keep working with whole-project meaning over a second folder-level consent layer; `--scope project` keeps the folder allowlist — user
- A stored "no" stands against `--yes` and `--include-personal-subscriptions` over treating the flag as a fresh yes; the flag prints a notice — user
- A "no" or withdrawal deletes held data now over letting it expire under the 24-hour hold — user
- Disconnect keeps the stored destination and the consent answer over clearing them — user
- All background connectors share one stored destination over one per connector — user
- Connect without `--profile` keeps a stored destination over re-resolving the active profile — user
- The consent answer governs only personal-subscription sessions, enforced at stamping and sending, over a per-project collection switch for every background session — user, answers AR-5
- After the profile is deleted and the daemon has stopped, sessions are held and shown over a destination that carries daemon-start values — user, answers AR-7
- Plain notices for consent forms that stay with a new meaning, the registry at 2026-12-31 only for `--yes` without `--profile`, over registry entries for every form or a registry extension — user, answers AR-8
- A revoke still removes the `work-consent.json` entries it removes today over leaving the old store untouched in every case — user, answers AR-3
- The stored destination has its own login pointer and `proxy connect` as its only writer over the connection record's profile name as the pointer; `start|restart --profile` choose the upstream only (answers AR-1)
- The deleted unit is the session, by its evidence record, deleted by the daemon under the session lock, over the destination segment directory deleted by the CLI (answers AR-2)
- An answer in the new record wins and the rule lives inside the consent store's lookups over a rule in each of the seven readers (answers AR-3)
- Consent is keyed with the login owner over project + environment alone (answers AR-4)
- Open sessions keep their project only across a project change on the same environment and login over a per-session destination record for background sessions (answers AR-6)
- An "all folders" agreement counts for any project chosen on that owner and environment, written into the new record at connect, over counting for the first project only
- With a connection record and no stored destination, today's recorded-profile lookup stays until the next connect over holding every upgraded home until it reconnects
- The working-directory fallback is removed in this slice over keeping it for homes with neither a record nor a destination
- A connection record's profile is saved at the next connect without a prompt over prompting an upgraded home
- User decision, 2026-12-15 (EPMCDME-19029): the prompt above is narrowed — when the recorded profile differs from an SSO-backed active profile, connect asks in a terminal with nothing stored and no `--yes`; with `--yes`, no terminal or a stored destination it keeps the recorded profile and prints which profile is active
- `grant --project <other>` records nothing over recording a yes for a project the user did not name
- `--scope project` does not limit Claude Desktop sessions in this slice over adding an allowlist reader to the Desktop producer
- Consent answers go in a record older CLIs ignore over a new entry shape in `work-consent.json`, because one unknown entry makes that store unreadable for every reader (`agents/core/evidence/consent-store.ts:72-102`)
- A single SSO-backed profile is used without a prompt over always prompting (proposal: "Only profile … Used")
- `--scope project` and `--include-personal-subscriptions` get a plain notice, not a registry entry, over registering them, because neither form is being removed
- The file location and field names of the stored destination and the consent record are left to the plan, bounded by the rules above, AC16, and: both written by tmp + rename under a store lock; hook-path readers do not import the connect machinery

## Non-goals

- Checking the user's access to the project at connect — slice 3
- "`--claude-otlp` never adds app inference" — slice 3
- "`resend` shows the destination and asks first" — slice 3
- Whether Copilot on its own GitHub login is treated like a subscription for turning off and consent — slice 3; an open product question slice 3 must put to the requester. The enforcement point it would use is the one fixed here.
- Launchers / `--task` / `setup` on local-mode machines, a profile coexisting with `analytics sync install`, connect asking before a project replaces the local folder, per-session status, docs, final clean-up (including the recorded-profile lookup AC16 leaves), whole-target real-session verification including slice 1's deferred AC3 and AC7 — slice 3
- Changing session-proxy behavior, the spool layout or the analytics API contract
- Migrating or rewriting `work-consent.json` records at upgrade
- Removing any released flag or command
- Storing credentials, intake URL, key or daemon-start values with the destination
- Extending the deprecation registry or its matcher
- A command that forgets the stored destination

## Open risks

- The `--yes` without `--profile` entry at 2026-12-31 fails main/tag/release builds after that date until the form is removed or the date is moved (`cli/deprecation.ts:42-57`); accepted by the user. The registry matches by prefix or last flag (`utils/tips-validator.ts:55-83`) and cannot express "without `--profile`", so the plan must pick an entry form that does not flag the product's own `connect --yes --profile` examples, without extending the registry.
- An older CLI or daemon on the same home does not know a stored "no" given at connect and may still send under an old folder agreement; status and doctor should name a running older daemon (`isOlderDaemon`).
- An older CLI's connect rewrites `profile` in `proxy-connection.json` and keeps the unknown fields (`proxy/daemon-manager.ts:221-233`); with the pointer in its own field this changes the upstream only.
- A home with neither a connection record nor a stored destination stops reporting through the active profile until it runs connect.
- Unmeasured: the per-session deletion walk on a large spool root; hook p95 with the added reads; whether owner-pending capacity covers 24 hours of held batches.
- `connect-orchestrator.test.ts` asserts the active-profile fallback and the current consent flow.
