# EPMCDME-18043 (Bug) — source ticket, verbatim

URL: https://jiraeu.epam.com/browse/EPMCDME-18043
Status: In Progress · Priority: Major · Epic: EPMCDME-12917 · Labels: Horizon1, codemie-analytics, codemie_feedback
Linked (Relates): EPMCDME-18345 (proxy daemon stays in "awaiting login" after watchdog restart, dropping Claude Code telemetry), EPMCDME-18347 (CodeMie proxy discards OTLP analytics while awaiting login)

## Summary

[CLI Analytics][auth gate] After codemie profile logout, the prompt that waits for the browser sign-in is never collected, nor the session's SessionStart: the signed-out proxy daemon answers the hook spool with 401

## Precondition

* CodeMie CLI main 771e766d (includes #896 for EPMCDME-17855 and #897 for EPMCDME-17854), macOS, checked 2026-11-27
* Isolated CodeMie home, local mock CodeMie backend, proxy connected for Claude Code (claude-code-otlp), no stored login (as after codemie profile logout), no proxy daemon running
* Claude Code was stood in for: the installed hook command was fired with Claude Code's hook payloads. No model call.
* The browser sign-in was stood in for by a sign-in lock held by an idle process. It completed 3 s after the prompt: the login stored the way codemie profile login saves it, and the lock stamped as succeeded.
* Reproduced with the integration test tests/integration/analytics-auth-gate-after-logout.test.ts (codemie-code PR #877), plus probes of what the backend received.

## Description

Since EPMCDME-17855, a prompt sent after codemie profile logout starts the browser sign-in and the hook waits for it. When the sign-in completes, the prompt goes on without a re-send and the hook creates the session's evidence record. But the proxy daemon that the SessionStart hook cold-started had no credentials, so it holds the port with a listener that answers 401 to every request, the hook spool included, until its watcher sees the new login (about 27 s here). The prompt hook's batch is refused, and it is neither retried nor held: #897 holds an undelivered batch only for a fresh SessionStart with a record. The prompt that triggered the sign-in is lost. The session's SessionStart was never enqueued either (no credentials, so no record). Only the session's later prompts are collected.

## Steps to reproduce

1. codemie proxy connect --claude-otlp, sign in, then codemie profile logout. No proxy daemon running.
2. Start a new claude session and send a prompt.
3. Complete the browser sign-in while the prompt hook waits.
4. Wait until the daemon is healthy (codemie proxy status), then send a second prompt.
5. Check what the backend received for the session.

## Actual result

| Check | Result |
|---|---|
| SessionStart hook | exit 0. Log: daemon cold start, "SSO credentials not found … Holding the port until credentials are available"; "evidence record unavailable (no_credentials); event not enqueued" |
| Prompt 1 hook | waited until the sign-in completed (3 s after the prompt), exit 0, no block: the prompt continues |
| Evidence record of the session | created by the prompt 1 hook |
| Proxy daemon | healthy about 27 s after it started |
| Delivered 15 s after the daemon is healthy | nothing |
| Delivered after prompt 2 | only prompt 2 |
| Spool or owner-pending files for prompt 1 | none |

## Expected result

The prompt that waited for the sign-in, and the session's SessionStart, are collected once the daemon has the login. Signing in is what the gate asked the user to do, so the session should be complete in analytics: its first prompt, its prompt count and its start.

## Root cause

* src/bin/proxy-daemon.ts bringUp(): with no SSO credentials the daemon binds the port with the awaiting-login listener (src/cli/commands/proxy/awaiting-login-listener.ts), which answers 401 to every request, until the watcher swaps the proxy in.
* src/agents/plugins/utils.ts forwardOtlpEventsToSpool: the 401 makes it return false.
* src/agents/core/OtlpAgentAdapter.ts deliver(): an undelivered batch goes to the owner-pending queue only when holdsUntilDelivered() is true, and claude-code-otlp.plugin.ts returns true only for a fresh SessionStart (#897). A UserPromptSubmit batch does not need spool acceptance, so it is dropped.
* The SessionStart hook ran with no owner, so it has no record and nothing it could hold.

## Impact

* Every new session started after a logout, or with an expired access-token login (EPMCDME-17855's second case), loses its first prompt and its start in analytics: one prompt short, the wrong first prompt, and the wrong session start time.
* By the code, any other hook of the session in the same window before the daemon has the login (tool hooks, a quick second prompt) is lost the same way. Not run.
