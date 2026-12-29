# Technical Research

**Task**: otlp-spool completeness-gate hooks-only
**Generated**: 2026-12-07
**Research path**: filesystem

---

## 1. Original Context

Implement Jira bug EPMCDME-17195 "[CodeMie CLI][Analytics] Hooks-only telemetry is held for 3 send cycles even when OTEL data is not expected". Full ticket (summary, root cause, conditions, expected result, acceptance criteria, critical regression tests) is verbatim in `docs/superpowers/tasks/2026-12-07-implement-jira-ticket-https-jiraeu-epam-com-browse/ticket.local.md` (see Section 8). Feature area: otlp-spool completeness-gate hooks-only.

---

## 2. Codebase Findings

### Existing Implementations

Purpose: decide whether a hooks-only session is forwarded now or held for late OTEL.
- `src/providers/plugins/sso/proxy/plugins/otlp-spool/completeness-gate.ts:33-52` `gateDecision(spool, status)`: hooks+otel -> `send`; neither -> `noop`; hooks only -> `hooks-only-force` once `status.waitTicks >= hooksOnlyWaitTicks() && hooksOnlyForwardAllowed()`, else `wait`; OTEL only -> `skip` after the same tick limit, else `wait`. Inputs are only spool stream presence and `waitTicks`; no agent input. Header INVARIANT: OTEL-only is never sent (per-project allowlist).
- `.../otlp-spool/spool-config.ts`: `sendIntervalMs()` (`OTLP_SEND_INTERVAL_MINUTES`, 2), `hooksOnlyWaitTicks()` (`OTLP_SEND_MAX_ATTEMPTS`, 3; also bounds the OTEL-only skip wait), `hooksOnlyForwardAllowed()` (`OTLP_ALLOW_HOOKS_ONLY_FORWARD`, true), `deliveryBackoffMs()` (HTTP failure backoff, separate).
- `.../otlp-spool/tick-processor.ts:233-296`: reads spool, applies evidence (`applySessionEvidenceLocked`), then project policy; `policy.sealed` (l.251) returns forward+hooksOnly immediately; l.261 `gateDecision(spool, status)`; l.264 evidence-send override only for sessions without hooks; l.274 `send`/`hooks-only-force` -> `shouldForward = pending`, `hooksOnly = decision==='hooks-only-force'`; l.277 `wait` -> `status.waitTicks += 1`, writeStatus; `skip` advances OTEL cursors.
- `.../otlp-spool/session-status.ts:33-40` `SessionStatus.waitTicks` ("Consecutive ticks a session has waited ..."), normalized at ~l.295; no agent/connector field exists in status.
- `.../otlp-spool/spool-state.ts` `readSpoolState`, `hooksGroupPresent`, `otelGroupPresent`, `hasPendingData` (stream presence = file size > 0).
- Agent identity: hook batches posted to `.../plugins/otlp.plugin.ts` carry `agentName`, validated at l.254-258 via `AgentRegistry.getAnalyticsAgent`; each spool hook line is `OtlpHookSpoolData {agentName, hookEvent(JSON string), evidence_v?}` (l.301). Spool reader/`session-project.ts:211` already `JSON.parse` hook lines. Nothing in the gate/tick reads `agentName` today.
- Adapter names: `COPILOT_CLI_OTLP_AGENT = 'copilot-cli-otlp'` (`otlp-spool/copilot-usage-enrichment.ts:23`, which already branches on agentName); `copilot-chat-otlp` (`COPILOT_CHAT_OTLP_AGENT_NAME`, `src/agents/plugins/copilot-chat-otlp/copilot-chat-otlp.plugin.ts:42`); `claude-code-otlp` (`src/agents/plugins/claude-code-otlp/`). Registry: `src/agents/registry.ts:87 getAnalyticsAgent`.
- Hooks-only connectors: `src/cli/commands/proxy/connectors/copilot-chat-otlp.ts:6`, `copilot-cli-otlp.ts:7` ("v1 scope: hooks-only ... no OTel settings") - holds.
- Other consumer of gate config: `src/cli/commands/proxy/analytics-status.ts` references `waitTicks`/wait limit.

Other touched code: none beyond above.

### Decisions Already in the Code
- OTEL-only never forwarded (completeness-gate.ts header; `docs/ARCHITECTURE-PROXY.md:935`, `docs/HOOKS.md:582`) - constrains any change.
- `hooksOnlyWaitTicks()` is a shared tick limit for both hooks-only wait and OTEL-only skip (spool-config.ts comment).
- Agent identity is stored per hook line inside the spool NDJSON (not in status, not in filename); the gate currently receives only stream sizes. Needed direction: session -> agent name; today only line-> agent.
- HTTP failure backoff (`deliveryBackoffMs`) is independent of `waitTicks`.

### Task Statements Checked Against the Code
- Line refs in spool-config/gate/tick-processor/otlp.plugin/connectors: hold (gate l.33-52, tick l.278, otlp.plugin l.254-258, connectors l.6/7 verified; spool-config line numbers approximately).
- "`CoworkEventProducer.ts:301,343` writes only hooks stream": unverified - `src/telemetry/runtime/cowork/` and any file named *Cowork* do not exist in this checkout (`src/telemetry/runtime` has Desktop* files; `src/cli/commands/proxy/connectors/desktop.ts` exists). Ticket references main `9c31fd39`/v0.16.8; branch is based on a different commit. Cowork agentName is therefore unknown here; `claude-desktop` appears in `src/telemetry/clients/claude-desktop/claude-desktop.parser.ts`.
- "waitTicks never reset; starts at 0": holds (session-status normalization; no reset found in tick-processor).
- `policy.sealed` is only no-wait path for hooks: holds (tick-processor l.251).
- Existing mechanism kept in place: the wait/`hooks-only-force` path is retained for claude-code-otlp (ticket requirement) - consumers: tick-processor, analytics-status.ts, tests.

### Consumers of Changed Contracts
`gateDecision` signature: `tick-processor.ts:261`, `__tests__/completeness-gate.test.ts`, `__tests__/tick-processor.test.ts` (uses `hooksOnlyWaitTicks()` to seed `waitTicks`, lines ~86-254). `hooksOnlyWaitTicks`/`waitTicks`: `analytics-status.ts`, `session-status.ts`. Docs describing the gate: `docs/ARCHITECTURE-PROXY.md` (~l.935-944), `docs/HOOKS.md:582`, `docs/COMMANDS.md`.

### Architecture and Layers Affected
Provider plugin (SSO proxy) -> otlp-spool tick/gate layer; agent plugin layer supplies adapter names; CLI status command reads wait config.

### Integration Points
otlp.plugin (hook ingest) -> spool files -> tick-processor -> gate -> forwarder -> analytics API. AgentRegistry used for agentName validation.

### Patterns and Conventions
Pure functions in gate with env-driven config in `spool-config.ts` (`envCount`, `envBoolean`, `envMinutesMs`); ES modules with `.js` import suffix; session-locked tick code must not call non-reentrant status helpers (tick-processor comments).

---

## 3. Documentation Findings

### Guides and Architecture Docs
`.ai-run/guides/` exists (architecture, development-practices, testing-patterns referenced by AGENTS.md); `docs/ARCHITECTURE-PROXY.md` section on the spool/gate; `docs/ARCHITECTURE-OTLP-PLUGIN.md`.

### Architectural Decisions
OTEL-only invariant (see Section 2). No ADR on hooks-only wait rationale beyond the `hooksOnlyWaitTicks` comment (~60s exporter flush + one interval).

### Derived Conventions
Gate cases documented A-D in code comment; update with any new case.

---

## 4. Testing Landscape

### Existing Coverage
`otlp-spool/__tests__/completeness-gate.test.ts` (pure gate cases, `spool()` helper, env restore), `tick-processor.test.ts` (waitTicks increment, force at limit, sealed, evidence), `delivery-retention.test.ts`, `evidence-lifecycle.test.ts`, `hold-lifecycle.test.ts`, `forwarder*.test.ts`, `copilot-usage-enrichment.test.ts`.

### Testing Framework and Patterns
Vitest; fixtures write real spool files and status via `writeStatus`/`createStatus`; dynamic imports of `spool-config.js`.

### Coverage Gaps
No test of agent-aware gating (feature does not exist); existing tests seed hooks lines possibly without a realistic `agentName`, so fixtures may need an agent. Per AGENTS.md tests are written only on explicit request.

---

## 5. Configuration and Environment

### Environment Variables
`OTLP_SEND_INTERVAL_MINUTES` (2), `OTLP_SEND_MAX_ATTEMPTS` (3), `OTLP_ALLOW_HOOKS_ONLY_FORWARD` (true), `OTLP_HELD_RETENTION_MINUTES`, `OTLP_SWEEP_INTERVAL_MINUTES`, `OTLP_ENDED_SESSION_GRACE_MINUTES`.

### Configuration Files
`src/providers/plugins/sso/proxy/plugins/otlp-spool/spool-config.ts`.

### Feature Flags and Deployment Concerns
Shared daemon ticks all sessions on a shared spool; `sendIntervalMs()` read once at proxy start (otlp.plugin l.81).

---

## 6. Risk Indicators

- Gate has no agent input and status has no agent field; agentName lives only inside spool NDJSON lines (otlp.plugin.ts:301). Speculative: deriving agent for a session means reading spool lines or persisting a field.
- Cowork producer and its agent name are not in this checkout; ticket line refs for it are unverified.
- Existing mechanism kept in place for claude-code-otlp: wait/force path (Section 2, Task Statements).
- Shared tick limit couples hooks-only wait and OTEL-only skip; changing the former must not alter the OTEL-only invariant.
- Mixed-agent or mixed sessions (hooks from multiple agents under one session id) undefined today.
- Existing tick-processor tests seeding `waitTicks` for hooks-only sessions will change meaning for hooks-only connectors.
- Docs (ARCHITECTURE-PROXY.md, HOOKS.md) describe the gate and would drift.

---

## 7. Summary for Complexity Assessment

The change sits in the otlp-spool gate layer: `completeness-gate.ts` (pure function), its call site in `tick-processor.ts` (l.261), and possibly `spool-config.ts`/`session-status.ts`. The gate currently sees only stream presence and `waitTicks`; connector identity is available only as `agentName` on each spool hook line and at ingest in `otlp.plugin.ts`. Surface is roughly 3-5 source files plus tests and two docs.

Technical novelty is low (extends a pure function and existing config patterns), but the session-to-connector derivation is a new input path. Test coverage of the gate and tick processor is substantial and well-patterned (Vitest, real spool fixtures), so regression risk is manageable; no agent-aware cases exist yet.

Key risks: the OTEL-only invariant, retention of wait for claude-code-otlp, multi-process shared spool, an unverifiable Cowork reference, and delivery-failure paths staying separate.

---

## 8. External References

Named by the task: `/Users/alex95/Documents/work/codemie-code/docs/superpowers/tasks/2026-12-07-implement-jira-ticket-https-jiraeu-epam-com-browse/ticket.local.md` - resolved and read. Key facts: expected result - non-OTEL connectors (copilot-chat-otlp, copilot-cli-otlp, Cowork) forward hooks-only on the first evaluation; claude-code-otlp keeps waiting up to `OTLP_SEND_MAX_ATTEMPTS` with one combined send if OTEL arrives; `OTLP_ALLOW_HOOKS_ONLY_FORWARD=false` still blocks; OTEL-only never forwarded; HTTP 5xx/timeouts follow `deliveryBackoffMs()`; `stamp_pending` holds and `event_id` dedup unchanged; tests at unit (gate), tick-processor integration (2 min and 0.25 min intervals) and final-flush levels.
