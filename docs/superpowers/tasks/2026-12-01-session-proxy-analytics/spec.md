# Spec — slice 1 of 3: session-proxy analytics for CodeMie-inference agents

## Intent

An agent launched on CodeMie inference (`codemie-claude`, `codemie-copilot` on an SSO profile) reports its analytics to the project and environment that pay for it, with no extra command. Today the hook sender, hook login, forward endpoint and Claude's OTel settings all point at the single background proxy (technical-analysis.md P1), so the launch's own project and login are not used. The session proxy registers both intake routes and runs the forwarder (`plugins/otlp.plugin.ts:82-91,220-233`), but its intake rejects every analytics request today because it has no key (`plugins/otlp-intake.ts:161-164,272-275`, `gateway-key.plugin.ts:34,73`); this slice makes it the only path for these sessions.

Source: technical-analysis.md Section 8, Case 1. "Session proxy" = the per-launch proxy started by `BaseAgentAdapter.setupProxy`; "background proxy" = the daemon.

## Behaviour

1. **Step 0, before other work.** Record a real Claude Code run on a home where the connector has written endpoint, headers, protocol and the telemetry switch into `~/.claude/settings.json`, with different values in the process environment. The same run records whether hooks from the per-launch source and the connector's hooks both fire for one event, and whether `--resume` keeps the session id. If the process environment wins for all four variables, the launcher sets OTel there. If user settings win for any, the launcher passes all four in its per-launch settings file (`claude.plugin.ts:540-555`); a file that carries the key is created owner-only (mode 0600, exclusive create). If neither beats user settings, stop and report; do not redesign.
2. **Destination.** The launch profile's project and environment address (`--profile`, else repo active, else global active), fixed for the session at first use. Background proxy state has no effect on it. A resumed session keeps its first destination.
3. **Transport.** For a launch with a session proxy and SSO login, Claude's OTel (`http/json`) and all hooks go to that session proxy; Copilot sends hooks only. No user settings file is written by the launcher. Telemetry is switched on for that process only. The hooks come from the launch itself: for Claude the plugin the launcher already ships (`agents/plugins/claude/plugin/hooks/hooks.json`) runs the `claude-code-otlp` adapter; for Copilot the launcher writes the hook file into the managed home it prepares (`copilot-cli.plugin.ts:47-77`) whether or not the connector's file exists. When the connector's hooks are also installed, they stand down in a process that carries a session-proxy destination, so each event is sent once.
4. **Key.** A session proxy's `/v1/analytics/*` routes require a random per-launch key; its model routes stay as today. Other local users and web pages are refused; processes the agent starts inherit the key. The session's destination is written by the proxy from its own launch configuration, never from the request body.
5. **Destination value, spool and sending.** The destination is one value — project, environment address, login owner; no credentials — resolved once per hook invocation and once per proxy. The hook sender, the hook login, the project resolver, the daemon-start launcher and the gate policy all take their part from it. `resolveCollection()` returns it for a launch that has a session proxy; the background path builds the same value from `coldStartTarget`. A session with a destination is spooled in a subdirectory of the spool root named by environment and login owner. Only a proxy signed in as that owner to that environment walks that subdirectory, and it sends each session to its recorded project; any other proxy, a JWT session proxy included, reads and writes nothing there. A session's own proxy delivers it before exit when it can: on stop it sends an ended hooks-only session without the three-tick wait (`otlp-spool/completeness-gate.ts:45-48`) and waits, bounded, for a pending Copilot usage enrichment before its final tick. Whatever is left is sent by the next matching proxy on the machine, session or background. Retention: the existing 24-hour hold limit is counted only by a matching proxy; a session no proxy matches is kept until its evidence record's idle limit (90 days by default, `otlp-spool/spool-config.ts:33-34`), then removed.
6. **Missing login** holds only that session.
7. **Old records.** Spool records without a destination stay in the spool root, readable, and are sent as today. No stored data is rewritten.
8. **Off switches.** Folder exclusions, `--scope project` and analytics disable no longer apply to these sessions. `proxy analytics disable`, `proxy analytics exclude <folder>` and `proxy connect --scope project` keep working for all other sessions and print one stderr line saying CodeMie-inference agent sessions are always reported to the project that pays. The line is a plain notice: no "Deprecated:" wording, no removal date, no registry entry; its function reuses only the `cli/deprecation.ts` silence rule (silent in hooks and scheduled runs). `proxy analytics status` shows the same fact. CHANGELOG gets an entry.
9. **JWT launches.** The user is told once at launch that detailed analytics are not sent for token logins. Session sync keeps reporting. No new login code.
10. **Unchanged paths.** Launches without a session proxy (Bedrock, LiteLLM, API key, subscription) and apps (Desktop, VS Code, plain `claude`) keep today's background path. Session sync keeps running beside OTel.
11. **Clean-up.** These sessions do not reach the daemon-state reads: `agents/plugins/utils.ts:42`, `hook-credentials.ts:32`, `classification.ts:141`, `OtlpAgentAdapter.ts:136`, `identity-fields.ts:101-119`, `copilot-cli-otlp.plugin.ts:140`, `claude-code-otlp/event-fields/local-proxy.ts:12`. The daemon start on launch (`claude.plugin.ts:628-639`) is removed only for launches that have a session proxy. The gate is bypassed in the policy object, not at call sites. Tests asserting the reversed behaviour are updated.

## Acceptance criteria

- AC1. The step 0 run is recorded in the task folder with its result for all four variables, both hook sources and the resume session id, and the launcher uses the mechanism that result selects.
- AC2. A `codemie-claude` SSO launch delivers OTel and hooks to its launch profile's project while the background proxy is stopped, and while it runs on a different profile; on a home where `proxy connect` was never run, and on one where it was, where each event is delivered once.
- AC3. A `codemie-copilot` SSO launch delivers hooks the same way on both homes, including the session's final usage summary for a session shorter than six minutes.
- AC4. A launch leaves `~/.claude/settings.json` byte-identical.
- AC5. On a session proxy, an analytics post without the launch's key is rejected and spools nothing; a post with the key is accepted and spooled; a model request without the key is still served. On the settings-file branch the file's mode is 0600.
- AC6. Two sessions with different destinations: each is sent only to its own project; a proxy with a non-matching environment or user sends its own and leaves the other session's status file unchanged, as does a v0.17.5 daemon on the same home.
- AC7. A session with no valid login is held; other sessions keep sending; after sign-in a later matching proxy sends it to its recorded project, including when sign-in comes more than 24 hours and less than 90 days later with a non-matching proxy running meanwhile.
- AC8. A session launched in an excluded folder, with `--scope project` set elsewhere, or with analytics disabled, is still sent.
- AC9. The three commands in Behaviour 8 exit as before, still affect non-CodeMie-inference sessions, and print the notice once per run with no removal date; hooks and scheduled runs print nothing; `proxy analytics status` shows the fact; CHANGELOG has the entry.
- AC10. A JWT launch prints the notice once, sends no hooks or OTel, and session sync still reports.
- AC11. A destination-less record written by v0.17.5 is sent as before.
- AC12. Every flag and command released up to v0.17.5 (technical-analysis.md, "Task Statements", first bullet) still parses and runs.
- AC13. AC2, AC3, AC7 and AC8 are shown on real sessions, with the evidence saved in the task folder. The same runs check whether the backend double-counts session sync and OTel; if it does, stop and report.
- AC14. A session-proxy hook run with the daemon-state read stubbed to throw still stamps the launch's project and delivers.
- AC15. A session resumed under another profile with unsent data present: old and new activity go to the first destination and nothing is discarded.

## Decisions

- Verify settings-versus-environment precedence on a real run first, with the per-launch settings file as the alternative, over assuming the environment wins or falling back to one background proxy. — user
- Stop and report if neither mechanism beats user settings, over redesigning inside the slice. — user
- Random per-launch key on session-proxy analytics routes over no key. — user
- No feature flag, old path removed, over an off-switch or a default-off flag. — user
- Login, route and sender ship together in this slice over staged release. — user
- Released off-switch commands keep working and print a notice now over a silent change or waiting for the legal check. — user
- The notice is a plain stderr line reusing only the deprecation kit's silence rule over a registered deprecation with a removal date. — user, answers AR-9
- JWT launches get a one-time notice over a new JWT hook login or keeping the background path. — user
- Session sync stays beside OTel, overlap checked on real sessions, over one source per metric now. — user
- Stop and report on backend double-counting over fixing it in this slice. — user
- Leftover data is sent by any later proxy with the same environment and user over same-profile launches only or a recovery sender. — user
- Sessions with a destination are spooled in a subdirectory per environment and login owner over one shared root with a pointer in the status file. — user, answers AR-2
- A resumed session keeps its first destination in this slice over sending new activity to the new project. — user, answers AR-4
- Destination is the launch profile, fixed per session, over the background proxy's profile.
- Copilot sends hooks only over adding OTel for it.
- Launches without a session proxy stay on the background path until slice 2 over giving them a proxy here.
- Destination-less records stay in the spool root and are sent as today over migrating them.
- The daemon start on launch is removed for launches with a session proxy over kept as a fallback.
- One destination value taken by every site over a session-proxy check at each site. (AR-1)
- The key guards only `/v1/analytics/*` over the proxy-wide gateway-key convention.
- Hooks come from the launch itself and the connector's hooks stand down over relying on `proxy connect` or sending twice.
- The session proxy flushes ended hooks-only sessions and waits for Copilot usage enrichment on stop over leaving short sessions to the next launch.
- An unmatched session is kept for the evidence record's idle limit (90 days) over the 24-hour hold limit or no limit.
- Step 0 measures all four OTel variables on a connector-installed home over the address alone.

## Non-goals

- Background-proxy destination stored by value, profile prompt, per-project consent and subscription consent (slice 2).
- Deprecating flags whose meaning changes for background sessions; `--claude-otlp` membership (slice 2).
- Local folder beside launchers, per-session status and doctor output, docs (slice 3). Only the one status line in Behaviour 8 is in scope.
- Proposal "Left out": per-session destinations in the background proxy, session copies and prompt blocking after `/resume`, payer-change detection, blocking an agent on project access.
- Splitting a resumed session between projects by launch; recorded as a later change.
- A recovery sender that signs in per destination.
- JWT hook or OTel login.
- One source per metric between hooks and session sync.
- Rewriting existing spool records or the consent store.
- Removing or renaming any released flag or command.

## Open risks

- Step 0 can end the slice early (Behaviour 1).
- Backend deduplication of session sync and OTel is unverified.
- The proposal's legal check on sending from excluded folders is open; the user accepted this.
- Mixed-version homes: the subdirectory layout rests on a v0.17.5 proxy listing only files in the spool root (`otlp-spool/spool-paths.ts:94-108` on HEAD, not checked on the tag); AC6 checks it.
- Whether Claude Code fires hooks from the shipped plugin beside user-settings hooks is outside the repository; step 0 measures it.
- A session's last data waits for the next matching launch when the final flush does not complete.
- Deprecation entries due 2026-12-31 fail release builds after that date.
