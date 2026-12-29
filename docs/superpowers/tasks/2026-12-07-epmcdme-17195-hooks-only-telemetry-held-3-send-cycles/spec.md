# Spec: EPMCDME-17195 - forward hooks-only telemetry immediately when OTEL is not expected

## Problem
The OTLP spool completeness gate (`src/providers/plugins/sso/proxy/plugins/otlp-spool/completeness-gate.ts:33-52`) holds every hooks-only session for `OTLP_SEND_MAX_ATTEMPTS` (3) ticks so late OTEL can join. It has no notion of whether the session's client emits OTEL. Connectors that never do (copilot-chat-otlp, copilot-cli-otlp, Claude Desktop Cowork) wait about 6-8 minutes for nothing, and the final flush at proxy stop is gated the same way (`tick-processor.ts:261-277`).

## Behavior
- The gate gains one input, "OTEL expected for this session", supplied by the tick processor.
- Hooks-only, OTEL not expected: `hooks-only-force` on the first evaluation, with no `waitTicks` increment. This is still subject to `OTLP_ALLOW_HOOKS_ONLY_FORWARD`.
- Hooks-only, OTEL expected (claude-code-otlp): unchanged. It waits up to `hooksOnlyWaitTicks()` ticks. If OTEL arrives in that window, hooks+OTEL gives one combined `send`.
- Hooks+OTEL gives `send`. Neither stream gives `noop`. OTEL-only is never forwarded, and its skip wait is unchanged.
- OTEL expected is true only when the session's hook lines carry `agentName === 'claude-code-otlp'`. The tick processor reads `agentName` from the session's spool hook lines (`OtlpHookSpoolData`, `otlp.plugin.ts:301`). It adds no field to `SessionStatus` and changes no spool format.
- The behavior depends on tick count and not on wall-clock time, so it is the same at a 2-minute and a 0.25-minute interval.
- Update the gate-case comment (A-D) and the gate descriptions in `docs/ARCHITECTURE-PROXY.md` (~l.935-944) and `docs/HOOKS.md:582`.

## Acceptance criteria
1. A hooks-only session whose agent is not claude-code-otlp is forwarded on the first tick, at both the default interval and the 0.25-minute override.
2. A hooks-only claude-code-otlp session still waits up to `OTLP_SEND_MAX_ATTEMPTS` ticks. OTEL arriving within the wait gives one combined send.
3. OTEL-only sessions are never forwarded.
4. `OTLP_ALLOW_HOOKS_ONLY_FORWARD=false` still blocks hooks-only forwarding for every agent.
5. The final flush at proxy stop forwards an ended hooks-only non-OTEL session immediately.
6. HTTP 5xx and timeouts still follow `deliveryBackoffMs()` and are not counted as completeness waits.
7. Evidence/provenance holds (`stamp_pending`), the sealed-prefix path, and `event_id` deduplication are unchanged.
8. Existing gate and tick-processor tests are updated for the new input. New cases cover each criterion above. Tests are written only when the user asks for them (AGENTS.md).

## Non-goals
- No change to `deliveryBackoffMs()`, retry, retention, or privacy controls.
- No change to the OTEL-only invariant or the per-project allowlist.
- No new env var and no change to the defaults of the existing OTLP knobs.
- No change to the hook ingest format or to `SessionStatus`.
- No edits to connectors. Cowork code is not touched, since it is absent from this checkout.

## Decisions
- Derive OTEL expectation from `agentName` in the session's spool hook lines, over persisting an agent field in `SessionStatus` or passing it from ingest. This is the only identity already on disk, and it needs no schema or migration.
- Use an allowlist of OTEL-expecting agents (claude-code-otlp only), over a denylist of hooks-only agents. The Cowork agentName cannot be verified here, and an allowlist covers it without naming it. The cost is that a future agent that does emit OTEL must be added to the list.
- Keep the gate pure by passing a boolean input, over having the gate read the spool or the agent registry.
- A session that mixes agents is treated as OTEL-expected if any hook line is claude-code-otlp, so completeness is preferred over latency.
- Do not add a config switch for the expectation list, to avoid a second mechanism.

## Risks
- Unverified: `CoworkEventProducer.ts:301,343` and `src/telemetry/runtime/cowork/` do not exist in this checkout. The ticket cites main `9c31fd39`/v0.16.8, and this branch differs. Cowork's real `agentName` and its hooks-only claim (`claude-desktop` appears in the telemetry parsers) are unconfirmed. The allowlist makes the behavior independent of the name, but it must be confirmed on the ticket's commit.
- Connector identity derivation (read hook lines at tick time vs persist) is an implementation choice. It must be re-checked if hook lines can be rotated or truncated before the first tick, since the agent would then be unknown. An unknown agent is treated as not expected (forward), which the allowlist implies.
- Other agents that write hooks (for example plain `claude`) are assumed not to emit OTEL through this proxy. This is unverified.
- Multiple proxies sharing one spool advance `waitTicks` concurrently, which can still shorten the claude-code-otlp wait. This is existing behavior.
