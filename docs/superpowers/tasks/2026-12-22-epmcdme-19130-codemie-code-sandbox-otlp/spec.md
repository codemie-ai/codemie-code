# Credential-less, arg-driven `proxy connect --claude-otlp` (EPMCDME-19130, codemie-code)

## Goal

A caller with no CodeMie login (the CodeMinions runtime, as the `agent` user, in the minion's workspace folder, before `claude-agent-acp` spawns Claude) runs one command and gets the existing local mechanism: Claude's OTLP and hooks go to a local daemon, the spool and forwarder send them to an explicit ingest base URL. codemie-code knows nothing about sandboxes: behaviour is chosen only by explicit command arguments (no env switch, no env fallback). A run without the new arguments behaves exactly as today.

## Backend preconditions (final backend contract; not changed here)

- `POST <ingest>/logs|/metrics|/traces` (OTLP/HTTP, protobuf or JSON) and `/event-hooks` (ndjson). Statuses: 200, 400, 413, 415, 503 (retry), 401 (no live sandbox credential), 404 (analytics off).
- `GET <ingest>/classification-policy`: same body and semantics as `/v1/analytics/cli-analytics/classification-policy` (organizations, version, organization_encodings, publication_contracts); 401 and 404 as above. No other GET exists: no `/v1/user`, membership or consent endpoint.
- The server de-duplicates resends of all four streams (AC6 depends on it, including OTLP ranges that carry no client event id). The server takes owner, project and logical session from the trusted chat context only: client project and owner values (body fields, Project header) are ignored, not rejected (D9). A consent answer has no platform effect. A 409 `stale_policy` stays as today: refetch, reclassify, resend.

## Arguments: `codemie proxy connect --claude-otlp --yes --credential-less --ingest-url <url> [--project <id>] [--consent yes|no] [--receiver-assigns-owner] [--ingest-header "<Name>: <value>"]... [--flush-interval-seconds <seconds>]`

- `--ingest-url <url>`: the one base for all streams and the policy fetch. Routes are one base plus one suffix map (`logs`, `metrics`, `traces`, `event-hooks`, `classification-policy`) beside the existing `CODEMIE_ENDPOINTS` (`sso.http-client.ts:34-37`), not a second literal set.
- `--credential-less`: no Authorization, cookie, owner, project or session header, except the static headers given explicitly with the repeatable `--ingest-header "<Name>: <value>"` (credential-less with `--ingest-url` only, no env fallback; stored in the ingest record, sent on every request of the sender, policy fetch included; names validated, Cookie/Set-Cookie/Host/Content-Length/Transfer-Encoding/Content-Type and `X-CodeMie-*` reserved protocol/attribution names refused; values never printed or logged, status/doctor show names only; the runtime uses it to send a placeholder `Authorization` that the sandbox egress replaces, D1); the non-identity headers local sends stay (client type, routed-via-codemie, publication contract; exact set derived from `classification.ts` `authHeadersFor` and `evidence-send.ts` at plan time).
- `--project <id>`: marks the connect folder as a tracked project through the existing one-folder-one-project binding and project allowlist (`--scope project` mechanism, `identity-fields.ts` `resolveProjectAtCwd`). The id is a local binding value; the platform ignores it. The "OTEL-only sessions are never forwarded" rule (`completeness-gate.ts`, `tick-processor.ts`) is strictly enforced with no ingest bypass (matching local launch).
- `--consent yes|no`: the non-interactive answer of the existing work-consent mechanism (`project-consent.ts`, `claude-code-otlp-flow.ts:105`), in place of the prompt; it is stored in the ingest record because the login-keyed answer store needs an owner. Without the argument the prompt works as today (`--yes` alone records no answer).
- `--receiver-assigns-owner`: send without the local owner stamp (`hook-identity.ts`, evidence `owner_hash`).
- `--flush-interval-seconds <seconds>`: optional positive integer in `[5, 3600]` (accepted only with `--credential-less` and `--ingest-url`; persisted in the ingest record as `flushIntervalSeconds` and shown in the effective-mode line, status and doctor). When set, starting the ingest daemon passes `OTLP_SEND_INTERVAL_MINUTES = String(flushIntervalSeconds / 60)` and (unless `OTLP_SEND_MAX_ATTEMPTS` is already set) `OTLP_SEND_MAX_ATTEMPTS = String(Math.max(3, Math.ceil(360 / flushIntervalSeconds)))` so the ~6-minute hooks-only wait window is preserved. When omitted, local launch and ingest keep the 120-second default unchanged.
- Funding-route classification (codemie, corporate, personal) stays on and unchanged (AC1); its policy comes from `<ingest>/classification-policy`.
- Rejected before anything is written (exit 1): `--ingest-url` without `--credential-less` or the reverse; `--project`, `--consent`, `--receiver-assigns-owner`, `--ingest-header` or `--flush-interval-seconds` without both; `--project` without `--receiver-assigns-owner` (without an owner nothing would be collected); no `--yes`; `--profile`; another connect target; a URL with userinfo, `?` or `#` (including bare trailing `?`/`#`), or not http(s); a `--flush-interval-seconds` outside integer `[5, 3600]`. Every connect prints the effective mode (sender, ingest URL, tracked project or "none: nothing will be sent", consent, owner mode, header names if any, flush interval if set).

## One mode, one record, one sender

- **Record:** a third kind of the background destination record (`src/agents/core/analytics-destination/stored-destination.ts`, version 3, kind `ingest`: `ingestUrl`, `project?`, `consent?`, `receiverAssignsOwner`, `ingestHeaders?`, `flushIntervalSeconds?`, `savedAt`; atomic, no secrets; imported downward by both `providers/` and `cli/commands/` alongside `spool-segment.ts` and `ingest-headers.ts` with no circular dynamic imports), beside the CodeMie-project and local-folder kinds. `backgroundCollection()` resolves it into an ingest collection with its own hook policy (built like `LocalPolicy`: no identity or resume gate, authorization allowed, no owner evidence), launcher, daemon, `doctorSections()` and `teardown()`, so status, doctor, analytics status and disconnect see it, and a dead daemon is restarted from the record by the hook launcher. Existing kinds and their readers are unchanged; nothing to migrate. A plain `connect`, `analytics sync install` or `connect --profile` replaces the record (and so resets the mode). An unreadable record sends nothing.
- **Daemon:** a new daemon mode `ingest` (own `DaemonState.mode`): gateway key and OTLP interceptor, spool tick and forwarder; no upstream, no SSO provider (`proxy-daemon.ts` today accepts only `--mode local`, which runs no forwarder). Readers of `mode` that must handle it: `isLiveLocal`, `localIntake`, `removeLocalLeftovers`, `adoptLiveDaemon`, `proxy status`; adoption must not seed a login connection record from it.
- **Sender:** the forward path takes one polymorphic sender value per tick (`routeBase`, `headers`, `identity`, `segment`, `onAuthFailure`, `isStale`, `boundProjectAccepted`, `prepareAttributionHeaders`, `resolveEndpoint`) so `forwarder.ts` and `classification.ts` never branch on `sender.kind`. The login sender is today's behaviour; the ingest sender gives the ingest URL, strips client project headers, guarantees `X-CodeMie-Session-Id`, retries on every auth failure and fetches policy from the same base. Ingest sessions use their own spool segment keyed by ingest URL, project, owner mode (`receiverAssignsOwner`), and sorted lowercase header names (never secret header values, so rotating a credential token or changing `--flush-interval-seconds` keeps the same segment), and each session's `.destination.json` records its collection kind. An ingest daemon walks only its own segment (`{ root: false }`), never the spool root, and root-spooled sessions belong to login daemons, so a mode switch in either direction never sends a backlog under the other mode or drops post-switch events; reconnecting to a different ingest segment warns with the count of pending sessions left in the previous segment.
- **Unbound session:** in this collection a session without a project name is sent without a Project header and never discarded locally as `no_project`; with `--project` the folder binding supplies one. The allowlist applies as today: a folder not tracked collects nothing, which the effective-mode line states.

## Runtime contract

- Exit codes: exit 0 only when the settings are merged and the daemon answers `GET http://127.0.0.1:<port>/health` (url and port from `codemie proxy status --json`); exit 75 (`EXIT_CODE_DAEMON_SLOW_START` / `EX_TEMPFAIL`) when daemon startup (`DaemonStartTimeoutError`) or `/health` times out so callers do not scrape English stderr prose; exit 1 with a one-line reason on all other rejections or failures.
- Versioned status JSON (`codemie proxy status --json`): emits `schemaVersion: 1`, `status` (`"healthy" | "unhealthy" | "stopped"`), `destination` (`{ kind: "ingest" | "profile" | "local-folder" | "none", ingestUrl?, project?, receiverAssignsOwner?, flushIntervalSeconds? }` — never secret header values), and `claudeOtlp` (`{ hooksInstalled: boolean, maxHookTimeoutSec: number | null, otelEndpointConfigured: boolean }`) for both running and stopped states while preserving all existing top-level keys (`apiKey`, `url`, `port`, `profile`, `project?`, `version`, `uptimeSec`).
- Settings: merged into the user-level `~/.claude/settings.json` (existing `env` keys: `CODEMIE_ENV_FIXED_VALUES`, `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS` with the local gateway key, `CODEMIE_ANALYTICS_PROJECT_FILTER`; the 16 `HOOK_EVENTS` hooks, each with timeout <= 10 s under `--credential-less`), preserving unrelated keys and foreign hook entries. `proxy disconnect` removes them.
- Hooks: a session with no local record (restored snapshot, same native id) or a new native id after resume continues and is sent under that id (no `resume_unknown`). `UserPromptSubmit` never runs the auth check or blocks; a down daemon never blocks a prompt (the hook exits 0).
- Spool: `<CODEMIE_HOME>/proxy/otlp-spool`, bounds are the existing `OTLP_*` tunables (with `--flush-interval-seconds` overriding `OTLP_SEND_INTERVAL_MINUTES` and scaling `OTLP_SEND_MAX_ATTEMPTS` on the ingest daemon). Stop and flush: existing `codemie proxy stop` (final flush bounded to 5 s, `otlp.plugin.ts:25`).
- Release: new public arguments, so the next minor npm version; the runtime image must install it.

## Response handling

Today a 2xx acks; 503 and other non-2xx are failures with backoff and a retention clock (`delivery-state.ts:149`); 401/403/302 repeat once, then `auth-expired` marks credentials stale and stops sending until a login store refresh (`forwarder.ts:152-155,221-223,664-687`), which this mode lacks. In the ingest sender every auth failure (401, 403, 302) makes one attempt, never marks stale, and is a delivery failure with backoff at the tick interval and the existing retention bound; data resends after recovery. 404 follows the existing failed path. A server HTTP 200 discard (including `cli_analytics_disabled`) is always a final discard/ack (never rewritten to a retryable hold on the client), matching local launch. Login mode is unchanged.

## Acceptance criteria

1. With the arguments, connect needs no login, TTY or prompt, and exits 0 only with a healthy daemon.
2. End to end, a minion session's three OTLP streams and hook events are acknowledged at `<ingest>` with no identity headers (not only a healthy daemon) and with the same non-identity headers and payload fields as local (AC1).
3. Without the new arguments connect behaves as today, and a plain connect replaces the ingest record (AC2).
4. `--project <id>` (with `--receiver-assigns-owner`) makes the folder's sessions collected through the existing allowlist; `--project` without `--receiver-assigns-owner` is rejected upfront (exit 1, writes nothing); without `--project` the folder collects nothing and the printed mode says so; an OTEL-only session is never forwarded.
5. `--consent yes|no` records the answer without a prompt; without it the prompt works as before.
6. `--receiver-assigns-owner` sends without the local owner stamp, and is accepted only with `--credential-less` and `--ingest-url`.
7. Each rejected combination exits 1 and writes nothing.
8. Classification is identical to local; the policy is fetched from `<ingest>/classification-policy`; a 409 `stale_policy` refetches and resends; no other GET is made.
9. Hooks never block a prompt and send under a new or unrecorded native id (AC5).
10. Resending one acknowledged OTLP JSON range whose cursor was not persisted leaves the backend totals unchanged (AC6, precondition above).
11. Every auth failure (401, 403, 302) neither loops nor stops sending; data resends after recovery.
12. Status, doctor and disconnect report and remove the ingest mode; disconnect leaves no CodeMie env keys or hooks in `settings.json`; a dead ingest daemon is restarted from the record.
13. A wrong `--ingest-url` path that answers 2xx is covered by a test (a legacy send acks any 2xx).
14. Two homes run two daemons with separate spools; one home keeps sessions apart per native id (AC7).

## Non-goals

- No sandbox-specific mode, name or env var in codemie-code.
- No change to the backend contract, to local launch (`codemie-claude` session proxy), Copilot connectors or login-mode behaviour and responses.
- No fallback to a stored login, no tolerant parsing, no silently skipped local check.
- No new flush command and no new spool bound.
- No runtime-repo changes (image install, agent home, plugin entries).

## Decisions

- Explicit command arguments over a sandbox env switch — user.
- One argument per local check over a skip-all flag; each check replaced explicitly, runs without them unchanged — user.
- Ingest base plus one suffix map over per-stream URLs — user, backend contract final.
- Continue under a new or unrecorded native id over `resume_unknown` — user.
- One explicit connect call at start over an env switch — user.
- Classification stays on, policy fetched from the ingest base, over skipping it.
- A third kind of the background record plus an ingest collection over a separate sender file.
- A new daemon mode `ingest` over reusing `--mode local`, which runs no forwarder.
- One sender value per tick over mode branches at each forward site.
- Per-session collection kind in `.destination.json` over a global mode read per tick.
- Every auth failure retained and backed off over the stale-credentials stop.
- Consent answer stored in the ingest record over the owner-keyed store.
- Reuse `--yes` over a new non-interactive flag.

## Open risks and verification

- Unverified: adapter 0.108.0 passes user-settings `env` and hooks to Claude; `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` does not suppress OTLP; whether `session.id` changes after ACP `session/load`; what the egress returns for a missing context (401, 403 or 302). Run in the sandbox image.
- Classification and the work-consent hold are owner-keyed today; with a receiver-assigned owner their keys need a non-owner form, found at plan time. If none fits without touching login-mode keys, the change grows.
- The 5 s stop flush may leave data for the next start; the spool is restored with `CODEMIE_HOME`.
- The EPMCDME-19144 shared contract file is not in this repo; changes here are add-only.
