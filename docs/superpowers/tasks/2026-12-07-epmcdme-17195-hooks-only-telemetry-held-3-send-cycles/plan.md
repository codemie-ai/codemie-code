# EPMCDME-17195 Plan: forward hooks-only telemetry at once when OTEL is not expected

**Goal:** the otlp-spool gate forwards a hooks-only session on the first evaluation unless its hook lines come from an OTEL-emitting agent (claude-code-otlp).
**Spec:** `spec.md` (same dir). Commit per task using the repository's existing convention. Dir for spool code: `src/providers/plugins/sso/proxy/plugins/otlp-spool/` (called `spool/` below).

**Test-first policy.** AGENTS.md says tests are written only on explicit request. This plan's implementer runs TDD and spec criterion 8 requires updated and new tests, so tests in this plan are in scope. Each `Test-first: yes` line names the failing test to write before the code. Do not add tests beyond those named.

**Decisions closing the arch review.**
- AR-1: the writer (`otlp.plugin.ts:301`) always emits the `{agentName, hookEvent}` envelope. Bare lines come only from the reader's tolerance (`otlp-reader.ts:218`). A hook line with no readable `agentName` (bare or unparseable) counts as OTEL-expected, which keeps today's wait. A line with an `agentName` outside the list counts as not expected. This refines the spec's "unknown agent" wording; mention it in the digest.
- AR-2: the list is one named export, `OTEL_EXPECTING_AGENT_NAMES`, in `src/agents/plugins/claude-code-otlp/claude-code-otlp.constants.ts` beside `CLAUDE_CODE_OTLP_AGENT_NAME` (l.2). No inline literal in `tick-processor.ts`. Do not touch `copilot-usage-enrichment.ts:23`.

## Task 1 - Gate takes an `otelExpected` input
Files: `spool/completeness-gate.ts:33-52`, `spool/__tests__/completeness-gate.test.ts`.
- Change the signature to `gateDecision(spool, status, otelExpected: boolean)`.
- In the hooks-only branch: when `!otelExpected`, return `hooks-only-force` if `hooksOnlyForwardAllowed()`, else `wait`, with no tick condition. When `otelExpected`, keep the current logic. Leave the hooks+OTEL, neither and OTEL-only branches untouched.
- Update the case A-D comment to say so, and list the sealed-prefix path (`tick-processor.ts:251-255`) as the other no-wait route.
- Update existing calls in the test file to pass `true`.
- Test-first: yes — gate test: hooks-only, `waitTicks=0`, `otelExpected=false` returns `hooks-only-force`. Also: the same with `OTLP_ALLOW_HOOKS_ONLY_FORWARD=false` returns `wait`; hooks-only with `otelExpected=true` returns `wait` below the limit and `hooks-only-force` at it; OTEL-only returns `wait` then `skip` and never `send`, whichever `otelExpected` is.

## Task 2 - OTEL-expecting list and session-to-agent helper
Files: `claude-code-otlp.constants.ts`, new `spool/session-otel-expected.ts`, new `spool/__tests__/session-otel-expected.test.ts`.
- Export `OTEL_EXPECTING_AGENT_NAMES: readonly string[] = [CLAUDE_CODE_OTLP_AGENT_NAME]`.
- New function `sessionOtelExpected(sessionId: string): Promise<boolean>`. It reads the whole hooks file via `streamFile(sessionId, 'hooks')` from `spool-paths.ts`, not from the cursor, so an already-sent prefix cannot hide the agent. It parses lines as JSON and returns `true` on the first line that has no string `agentName` or has an `agentName` in the list. It returns `false` if every line has a listed-out `agentName`. A missing or empty file returns `false`. Skip blank lines.
- Cap the rescans: keep a module-level `Map<sessionId, true>` and only cache the positive result, since the wait is bounded and a positive result cannot flip back. Clear the entry when the session is removed if the sweeper has an obvious hook for it. Otherwise leave it, the entry is a few bytes.
- Test-first: yes — helper tests with real temp spool files: a claude-code-otlp line gives true; only copilot-cli-otlp lines give false; a mix gives true; a bare line with no agentName gives true; an agent line after a long non-matching prefix gives true; no file gives false.

## Task 3 - Wire the tick processor
Files: `spool/tick-processor.ts:261`, `spool/__tests__/tick-processor.test.ts` (fixtures around l.86-254), docs.
- Before `gateDecision`, compute `otelExpected = hooksGroupPresent(spool) ? await sessionOtelExpected(sessionId) : true` and pass it in. It is a read-only call, so it is safe under the session lock. Do not change l.251-255 (sealed), l.264 (evidence override), the `wait` increment, or the delivery backoff code.
- Existing hooks-only fixtures need hook lines with `agentName: 'claude-code-otlp'` to keep their wait and force expectations.
- Test-first: yes — tick-processor integration tests: a copilot-cli-otlp hooks-only session is forwarded on the first tick with `waitTicks` still 0, at the default interval and at `OTLP_SEND_INTERVAL_MINUTES=0.25`; a claude-code-otlp hooks-only session waits until `hooksOnlyWaitTicks()` ticks, and one combined send follows if OTEL arrives first; `OTLP_ALLOW_HOOKS_ONLY_FORWARD=false` blocks both agents; OTEL-only is never forwarded; the final flush at proxy stop forwards an ended non-OTEL hooks-only session at once; an HTTP 5xx leaves `waitTicks` unchanged and follows `deliveryBackoffMs()`; a `stamp_pending` hold and `event_id` dedup behave as before (existing tests stay green).

## Task 4 - Docs
Files: `docs/ARCHITECTURE-PROXY.md` (~l.935-944), `docs/HOOKS.md:582`.
- Describe the new gate input, the allowlist and where it lives, the bare-line rule, and the two immediate-forward routes (sealed prefix and not-expected agent). Keep OTEL-only never forwarded.
- Test-first: no — documentation only.

## Negative-constraint pass
- OTEL-only never forwarded: Task 1 leaves that branch untouched and tests it; Task 3 retests it.
- No new env var and no default changes: no task adds one.
- No `SessionStatus` or ingest change: Task 2 reads the spool file only.
- No connector or Cowork edits: none touched.
- No `deliveryBackoffMs`, retry or retention change: Task 3 tests that 5xx does not count as a wait and edits none of that code.
- No config switch for the list: Task 2 uses a code constant.
