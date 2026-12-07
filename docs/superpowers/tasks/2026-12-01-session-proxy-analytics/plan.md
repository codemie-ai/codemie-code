# Session-Proxy Analytics (slice 1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task.

**Goal:** A CodeMie-inference agent launch sends its OTel and hooks to its own session proxy, which spools and forwards with the launch profile's login and project.

**Architecture:** One `AnalyticsDestination` value (project, environment address, login owner) is resolved once per hook invocation and once per proxy; every site that reads daemon state today takes its part from it. The session proxy guards `/v1/analytics/*` with a per-launch key and spools into a subdirectory per environment and owner that only a matching proxy walks.

**Tech Stack:** TypeScript (ESM, `.js` imports, `@/` alias), Vitest projects `unit`/`cli`/`agent`, dynamic-import mocking.

**Spec:** `docs/superpowers/tasks/2026-12-01-session-proxy-analytics/spec.md` (Behaviour N / ACn below refer to it). Research: `technical-analysis.md` beside it.

## Global Constraints

- Commit per task using the repository's existing convention.
- No feature flag; no released flag or command removed or renamed (AC12).
- No stored spool record or consent entry is rewritten; destination-less records stay in the spool root.
- The launcher never writes `~/.claude/settings.json` (AC4).
- The destination carries no credentials; the per-launch key never appears in a log line.
- Paths below are under `src/`; `plugins/` = `providers/plugins/sso/proxy/plugins/`.

## Review Focus

- Session id with path separators or an owner/environment that is not filename-safe: the subdirectory name must be an encoded, collision-free segment (Task 4).
- Session proxy killed by signal before its final flush: data stays for the next matching proxy, nothing is half-written (Task 8).
- Two launches of one profile at once: both proxies match the same subdirectory; a session is sent once (Task 4).
- Child process of the agent running `codemie hook` with the inherited key after the proxy exited: the hook fails within its 3 s budget and never falls back to the daemon (Task 5).
- A v0.17.5 daemon on the same home: lists only root files and leaves subdirectories untouched (Task 4, Task 11).

---

## Task 1: Step 0 — recorded Claude Code run that selects the OTel mechanism

Test-first: no — a recorded real run, not code.

Files: create `docs/superpowers/tasks/2026-12-01-session-proxy-analytics/step0-precedence.local.md` (plus raw captures as `step0-*.local.*`).

- [ ] On a home where `codemie proxy connect --claude-otlp` wrote `CLAUDE_CODE_ENABLE_TELEMETRY`, `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_EXPORTER_OTLP_PROTOCOL` into `~/.claude/settings.json`, run real Claude Code with different values for all four in the process environment, then again with them in a per-launch `--settings` file (`agents/plugins/claude/claude.plugin.ts:540-555`). Point each value at a distinct local listener and record which one receives. In the same runs record (a) whether the shipped plugin's hooks (`agents/plugins/claude/plugin/hooks/hooks.json`) and the connector's hooks both fire for one event, (b) whether `--resume` keeps the session id.
- [ ] Write the result per variable and the selected mechanism: `env` when the environment wins for all four; `settings-file` when user settings win for any and the per-launch file wins; **stop and report, no redesign** when neither beats user settings. Tasks 6 and 7 read this file.

## Task 2: `AnalyticsDestination` value and its two builders

Test-first: yes — `cli/commands/shared/analytics-collection/__tests__/resolve.test.ts`: "returns the launch destination when the session-proxy env is set, without reading daemon state" and "builds the same shape from coldStartTarget on the background path".

Files: create `cli/commands/shared/analytics-collection/destination.ts`; modify `collection/types.ts:76-100`, `collection/resolve.ts:40-63`, `collection/backend.ts`.

```ts
export interface AnalyticsDestination {
  project: string;
  environmentUrl: string;      // analytics API base of the launch profile
  owner: string;               // login owner; no credentials
  source: 'session-proxy' | 'background';
  intake?: { url: string; key: string }; // session proxy only
}
export function destinationFromEnv(env: NodeJS.ProcessEnv): AnalyticsDestination | null;
export function spoolSegment(d: Pick<AnalyticsDestination, 'environmentUrl' | 'owner'>): string;
```

- [ ] `destinationFromEnv` reads `CODEMIE_SESSION_ANALYTICS_URL`, `CODEMIE_SESSION_ANALYTICS_KEY`, `CODEMIE_PROJECT`, `CODEMIE_SYNC_API_URL` and the launch owner from `CODEMIE_SESSION_ANALYTICS_OWNER`; returns `null` when URL or key is absent. `spoolSegment` is a filename-safe hash-suffixed segment.
- [ ] Add `destination(): Promise<AnalyticsDestination | null>` to `AnalyticsCollection`; `resolveCollection()` returns a collection whose destination is the env one when present, else the backend collection builds it from `coldStartTarget` (`cli/commands/proxy/cold-start-target.ts:30-54`). The same object answers the gate policy: `source: 'session-proxy'` is always tracked (Behaviour 8, 11 — bypass in the policy object, not at call sites).

## Task 3: Session proxy hands out address and key; intake requires the key

Test-first: yes — `plugins/__tests__/otlp-intake.test.ts`: "session proxy rejects an analytics post without the launch key and spools nothing", "accepts and spools with the key, destination taken from proxy config not the body", "a session id with a recorded destination keeps it and is spooled into that destination's segment"; `plugins/__tests__/gateway-key.plugin.test.ts`: "model request without the analytics key is still served", "analytics key is absent from every log call".

Files: modify `agents/core/BaseAgentAdapter.ts:1268-1287,1302-1331`, `plugins/otlp-intake.ts:161-164,272-275`, `plugins/gateway-key.plugin.ts:17-49`, proxy config type.

- [ ] `buildProxyConfig` adds `analyticsKey` (32 random bytes, hex) and `analyticsDestination` in their own config fields — not `gatewayKey`, so the key never reaches `gateway-key.plugin.ts:17-23,40-49` log lines and model routes stay open as today.
- [ ] `setupProxy` sets `CODEMIE_SESSION_ANALYTICS_URL`, `CODEMIE_SESSION_ANALYTICS_KEY` and `CODEMIE_SESSION_ANALYTICS_OWNER` on `env` at `:1322-1326` for SSO launches only. This is the single place: Codex, Copilot and Kimi call `setupProxy` early, so plugins add only agent-specific variables afterwards.
- [ ] Intake on a proxy with `analyticsKey` compares the request key in constant time, refuses requests carrying a browser `Origin`, and stamps the session's destination from config only for a session id with no recorded destination; otherwise it keeps the recorded one and spools into its segment (AC15).

## Task 4: Spool subdirectory per environment and owner; matching-only walk

Test-first: yes — `plugins/otlp-spool/__tests__/forwarder.test.ts`: "sends each session in the matching subdirectory to its recorded project", "non-matching proxy leaves another destination's status file byte-identical", "JWT proxy walks no subdirectory", "root listing ignores subdirectories and sends a destination-less v0.17.5 record as before", "unmatched session survives 24 h and is removed after the evidence idle limit", "two matching proxies send one session once".

Files: modify `plugins/otlp-spool/spool-paths.ts:9-27,68-75,94-108`, `forwarder.ts`, `tick-processor.ts`, `classification.ts:139-167`, `spool-config.ts:33-34`, `plugins/otlp.plugin.ts:82-91`.

- [ ] A session with a destination is written under `<spool root>/<spoolSegment>/`; the record keeps project, environment and owner.
- [ ] Each proxy computes its own segment from its login and environment once at start; tick and sweep walk the root (destination-less records, daemon only as today) plus that one segment. `resolveAnalyticsEndpoint` uses the record's destination and skips the daemon-state read for it. Of the other spool-root readers, hold release (`resend`) and `otlp-spool/consent-hold-releaser.ts` run inside that walk and so cover the proxy's segment; `cli/commands/proxy/delivery-health.ts` and doctor stay root-only until slice 3.
- [ ] The 24-hour hold limit is counted only inside a walked segment; the sweep of any proxy, session or background, removes sessions in unwalked segments, measuring idleness by the segment files' mtime against `CODEMIE_EVIDENCE_RECORD_IDLE_DAYS` (90 by default) without opening them or the evidence record. Missing login holds only that session (AC7).

## Task 5: Hook path takes the destination; daemon-state reads removed for these sessions

Test-first: yes — `agents/core/__tests__/hook-credentials.test.ts`: "uses the destination's environment and owner"; `agents/core/__tests__/project-parity.test.ts`: "session-proxy hook stamps the launch project with readState stubbed to throw and posts to the session proxy" (AC14), "resume under another profile keeps the first destination" (AC15); `agents/plugins/claude-code-otlp/__tests__/claude-code-otlp.gate.test.ts`: "excluded folder, project scope and disabled analytics still track a session-proxy session" (AC8).

Files: modify `agents/plugins/utils.ts:32-81`, `agents/core/hook-credentials.ts:30-42`, `agents/core/event-fields/identity-fields.ts:101-119`, `agents/core/OtlpAgentAdapter.ts:136`, `agents/plugins/copilot-cli-otlp/copilot-cli-otlp.plugin.ts:140`, `agents/plugins/claude-code-otlp/event-fields/local-proxy.ts:12`, `claude-code-otlp.plugin.ts:172`, `cli/commands/hook.ts:1694`.

- [ ] `hook.ts` resolves the destination once and passes it down; each listed site takes its part from it and reaches `readState()` only when `source === 'background'`. With `intake` present the sender posts there with the key and never starts the daemon.
- [ ] The frozen evidence record (`agents/core/evidence/stamp.ts:154`) stores the destination at first hook; a later hook of the same session id reuses it.
- [ ] Update tests that assert the reversed behaviour.

## Task 6: Claude launcher — per-process telemetry, own hooks, connector stand-down

Test-first: yes — `agents/plugins/claude/__tests__/claude.plugin.otlp-preflight.test.ts`: "SSO launch sets the four OTel values by the Task 1 mechanism and leaves user settings untouched", "settings file carrying the key is created 0600 with exclusive create", "pre-spawn daemon block runs only for launches without a session proxy", "connector hook stands down when the session-proxy env is present", "shipped OTLP hook sends nothing and starts no daemon when the session-proxy env is absent".

Files: modify `agents/plugins/claude/claude.plugin.ts:311-313,540-555,628-644`, `agents/plugins/claude/plugin/hooks/hooks.json`.

- [ ] Read `step0-precedence.local.md`; set telemetry on, `http/json`, endpoint `<session proxy>/v1/analytics/otlp` and the key header for that process only, by `env` or by the per-launch settings file (mode 0600, flag `wx`).
- [ ] In the shipped plugin's `hooks.json` an OTLP entry running `codemie hook --agent claude-code-otlp` is added beside the existing `codemie hook` entries, which stay as they are. It carries a marker that distinguishes it from the connector's entry and exits without sending when `CODEMIE_SESSION_ANALYTICS_URL` is absent, so launches without a session proxy keep today's path. A hook invoked from the connector's user-settings entry exits without sending when `CODEMIE_SESSION_ANALYTICS_URL` is set, so each event is sent once.
- [ ] First confirm whether `:628-644` runs for launches without a session proxy; keep it (hook-path repair and endpoint refresh included) for those and skip it only when a session proxy exists.

## Task 7: Copilot launcher — hook file in the managed home

Test-first: yes — new `agents/plugins/copilot-cli/__tests__/copilot-cli.plugin.session-hooks.test.ts`: "SSO launch writes the hook file into the managed home with and without the connector's file", "connector hook stands down under the session-proxy env".

Files: modify `agents/plugins/copilot-cli/copilot-cli.plugin.ts:47-77,419-441`. Hooks only, no OTel.

## Task 8: Final delivery on session-proxy stop

Test-first: yes — `plugins/otlp-spool/__tests__/completeness-gate.test.ts`: "on stop an ended hooks-only session is sent without the three-tick wait"; `plugins/__tests__/otlp.plugin.hooks.test.ts`: "stop waits, bounded, for a pending Copilot usage enrichment before the final tick", "a stop interrupted mid-flush leaves the session sendable by the next proxy".

Files: modify `plugins/otlp-spool/completeness-gate.ts:45-48`, `plugins/otlp.plugin.ts` stop path, `plugins/otlp-spool/copilot-usage-enrichment.ts`. Bound the wait inside the existing 5 s final flush.

## Task 9: JWT launch notice

Test-first: yes — `agents/core/__tests__/BaseAgentAdapter.test.ts`: "JWT launch prints the analytics notice once, sets no session-analytics URL or key, and session sync config is unchanged" (AC10); `agents/core/__tests__/project-parity.test.ts`: "JWT launch hook sends nothing and starts no daemon".

Files: modify `agents/core/BaseAgentAdapter.ts:1302-1331`, `cli/commands/shared/analytics-collection/destination.ts`. No login code. `setupProxy` marks a JWT launch with `CODEMIE_SESSION_ANALYTICS_OFF=jwt`; with the marker the collection's `destination()` resolves to a do-not-send value (`source` gains `'none'`), so the hook neither posts nor reaches `readState()` or the daemon start, on a connector-installed home too. Trace whether a JWT proxy's forwarder can match any owner; Task 4 already makes it walk nothing.

## Task 10: Off-switch notice, status line, CHANGELOG

Test-first: yes — `cli/commands/proxy/__tests__/analytics-command.test.ts`: "`analytics disable`, `analytics exclude <folder>` and `connect --scope project` exit as before and print the notice once", "silent in hooks and scheduled runs", "`analytics status` shows the fact"; `cli/__tests__/deprecation.test.ts`: "notice adds no registry entry and no removal date", "every flag released up to v0.17.5 still parses" (AC12).

Files: modify `cli/deprecation.ts:60-65` (export the silence rule), `cli/commands/proxy/analytics-command.ts:279-310`, `cli/commands/proxy/analytics-status.ts`, `cli/commands/proxy/connect-orchestrator.ts`, `CHANGELOG.md` `[Unreleased]`.

- [ ] Copy: `CodeMie-inference agent sessions are always reported to the project that pays; this setting applies to other sessions.` No "Deprecated:" wording.

## Task 11: Real-session verification (AC13)

Test-first: no — real sessions, evidence only.

Files: create `docs/superpowers/tasks/2026-12-01-session-proxy-analytics/ac13-*.local.*`.

- [ ] Show AC2 (daemon stopped; daemon on another profile; never-connected and connected homes, one delivery per event), AC3 (Copilot session under six minutes, final usage summary), AC7 and AC8 on real `codemie-claude` / `codemie-copilot` SSO sessions. Capture `proxy status`, spool listings, `.status` files and `CODEMIE_DEBUG` logs; diff `~/.claude/settings.json` before and after (AC4). Also run a v0.17.5 daemon on the same home and capture that the segment's status files are unchanged (AC6).
- [ ] From the debug logs of a long streaming turn, record the hook timeout rate against the 3 s budget and the share of final 5 s flushes that complete.
- [ ] Check whether the backend double-counts session sync and OTel for one session; if it does, **stop and report**.

## Negative constraints

- No user settings written by the launcher — Tasks 6, 11. No credentials in the destination, key out of logs — Tasks 2, 3.
- Destination never from the request body — Task 3. No call-site gate bypass — Task 2. No "Deprecated:", date or registry entry in the notice — Task 10.
- No rewrite of stored records; non-matching proxy reads and writes nothing in another segment, with one exception: the mtime-based removal of sessions idle past the limit — Task 4.
- Non-goals untouched: no background destination by value, profile prompt, consent change, local-folder change, per-session status, recovery sender, JWT login, split resume, metric de-duplication, docs.
