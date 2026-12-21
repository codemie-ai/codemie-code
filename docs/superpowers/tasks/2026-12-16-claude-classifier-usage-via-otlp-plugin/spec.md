# Count Claude Code auto-mode safety-check spend in session analytics

**Ticket**: EPMCDME-18309 (Cause 1). **Requirements**: `docs/stories/2026-12-16-claude-classifier-usage-via-otlp-plugin/story.md`. **Research**: `technical-analysis.md` beside this file.

## Intent

In auto mode Claude Code makes a billed safety-check call per tool decision. The call is not in the transcript (shown for one captured call), so session analytics misses it. The per-launch SSO proxy sees the call and also receives the session's hook events, so it records the usage itself.

## Design

- **Scope**: session proxies of CodeMie CLI Claude Code launches only. The background daemon records nothing.
- **Recognise**: a request where any system block starts with `You are a security monitor for autonomous AI coding agents.` and which has no tools. Quoting the sentence elsewhere does not match. The request is never altered.
- **Observe**: only recognised calls, from a copy of the response (plain, gzip, br, deflate; JSON or streamed). What the client receives is untouched. A partial body (client disconnect), an upstream error or an error event records nothing. Completeness is judged from the body, because a client disconnect only stops the chunk loop (`src/providers/plugins/sso/proxy/sso.proxy.ts:559-562`) and `onResponseComplete` still runs afterwards (`sso.proxy.ts:401-403`).
- **Bounds**: the collected response bytes and the decoded output are each capped at 1 MiB, and held records are capped per session and overall. On overflow the data is dropped and logged; the client's response is unaffected.
- **Identifiers**: a request with a missing or unsafe (`isSafeSessionId`) session header, or a response with no message id, makes no record. The reason and request id are logged, never content.
- **Hold and write**: usage is held in memory per Claude session, keyed by `x-claude-code-session-id`. No new plugin: the analytics plugin's hook lifecycle gains this behaviour. It is written from the lifecycle's existing `beforeSessionTicks` step (`src/providers/plugins/sso/proxy/plugins/otlp.plugin.ts:304-305`), which runs before each delivery tick, including the final one at proxy stop. That step runs for both the spool root and the proxy's own segment, which concurrent session proxies can share. Claude usage is written only in the call where `currentSpoolSegment()` (`plugins/otlp-spool/spool-paths.ts:62`) is this proxy's segment, and only for held session ids in that call's list, plus held ids whose stamped hook line it has already read (a swept session is never listed again; its destination record is written again with the row). Ids this proxy does not hold are left alone, so one proxy never writes for a session another proxy owns. It is written once the session has a spooled, stamped hook line, taking identity, project and reduction from those lines. There is no other write path. Claude and Copilot lifecycles are composed (the single slot is Copilot's today, `plugins/index.ts:62`); Copilot's step still runs on both calls and its `skipAppend` behaves as before. A record is written once; a failed write keeps it held.
- **Record**: the existing `agent.usage.request` event with `is_classifier_call: true`, the upstream message id, a non-empty `stop_reason` (`end_turn` if absent) and an empty `agent_id`. Its timestamp is taken when the response is observed, held with the usage and never replaced. It copies the same common fields as the existing daemon-side producer's template list (`TEMPLATE_FIELDS` in `src/agents/plugins/copilot-cli-otlp/copilot-cli-otlp.usage.ts:215-218`, one shared constant) plus the reduction stamp, and is reduced before it is written when the session is reduced.

## Acceptance criteria

- **AC1**: When the check allows a tool and the turn ends, analytics receives one usage record per safety-check call with the session's next delivery, also for resumed sessions. It carries the session's project and identity, model, input, output, cache-read, 5-minute and 1-hour cache-write tokens and the safety-check marker, and is reduced like the session's other records. Control Plane shows it once a hook event of the session is ingested with or after it. Without one, it still shows for sessions started today or yesterday; for older sessions only after a later hook event or a forced harvest. Correction to the story's AC1.
- **AC2**: A denied tool or an unfinished turn still delivers on the next delivery or at proxy stop. A record can be lost only by a hard kill, by the limits in AC13, or by a proxy stop while the session's hook events are still held for the owner or there is no login to forward with.
- **AC3**: A compressed response is counted and the client receives the same body as today. (story AC3)
- **AC4**: A failed call records nothing. (story AC4)
- **AC5**: Token logins and launches with no resolved owner record and send nothing. A record still unwritten at stop is discarded and logged with its reason: no hook events for the session, hook events still held for the owner, or no forwarding login.
- **AC5a**: Safety-check records follow their session. They are sent even if the folder is excluded or `proxy analytics disable` was run, because session-proxy launches ignore both (`docs/ARCHITECTURE-PROXY.md` §6.15). Agreed correction to the story's AC5 wording.
- **AC5b**: With consent not yet given, records wait with the session's other data, are sent if consent is given, and are deleted after retention. Agreed correction to the story's AC5 wording.
- **AC6**: The same call delivered twice is counted once: the event id derives only from the session id and upstream message id, never the clock. (story AC6)
- **AC7**: The safety-check model is never changed; title-generation model forcing is unchanged. (story AC7)
- **AC8**: A session with no safety-check calls sends data identical to today's. (story AC8)
- **AC9**: A safety-check record is never merged into an ordinary request or takes the telemetry record an incomplete request needs. (story AC9)
- **AC10** (post-release): for one real auto-mode session, the safety-check model's token total rises by those calls, Claude Code's own request count is unchanged, a non-zero priced cost appears in daily cost and both AI Attribution views, and each record's message id matches a billed ledger request. (story AC10)
- **AC11**: Regression tests cover recognition (not title-generation or ordinary calls), usage from plain, compressed and streamed responses, failed calls, identity and project stamping, untracked sessions, and a stable id on duplicates. (story AC11)
- **AC12**: Every other response, from any client, passes through unchanged, not held or buffered. (story AC12)
- **AC13**: An oversized response or too many held records drop and log usage, without affecting the client.
- **AC14**: A missing or unsafe session header, or a missing message id, records nothing and logs the reason and request id only.

## Required before plan approval

One live run: Claude Code 2.1.281 in auto mode through an SSO session proxy with debug logging, with a tool check, then `--resume` and another. If it fails, revisit the design.

1. The 2.1.281 call is recognised by the rule above; record whether it is streamed or two-stage.
2. In the resumed session, the safety-check call's session header id equals the `session_id` on the session's hook events.

Evidence so far (reported at the gate): one main-thread 2.1.345 call's id equals `agent_session` on the legacy SessionStart, Stop and SessionEnd hooks, and ordinary-call header ids equal `session_id` on spooled OTLP hook lines, subagent events included.

## Required before release

If any check fails, stop and revisit the design.

1. Records arrive for a resumed session.
2. A helper agent's safety check carries an id that pairs with the session, and an empty `agent_id` leaves its totals correct.
3. Control Plane and CodeMie's AI Attribution both show a price for the safety-check model (`claude-sonnet-5` in the capture; the CLI price file has it), in a session whose main model differs.
4. A safety-check call from Claude Code 2.1.269 is recognised.
5. Control Plane behaves as AC1 states for a record delivered with no later hook event, in a session that started at least two UTC days before that delivery (for example a resumed session). Newer sessions prove nothing, since today and yesterday are always re-read.

## Non-goals

- Any backend change, ledger column, unmatched-spend totals or EPMCDME-18839 backfill. (story NG1)
- Control Plane's pricing difference. (story NG2)
- Recovering spend from before the release. (story NG3)
- Changing auto mode or enabling server-side safeguards. (story NG4)
- Launches the proxy cannot pair with hooks: native providers, native Claude Code with the OTLP option, token logins, unresolved owner, local-folder daemon. (story NG5)
- Claude Code in VS Code through the daemon. (story NG6)
- An alert for a reworded prompt or for Claude Code reporting the call itself. (story NG7)

## Decisions

- Should safety-check records obey folder exclusions and `analytics disable`? → Send like the rest of the session, over holding back only these records or changing all session-proxy launches. — user
- What happens without consent? → Wait like the rest of the session, over deleting at once. — user
- Proceed before every prerequisite is confirmed? → Continue, with hook-event id, resumed session, helper agent and Control Plane price as release checks (partly replaced by the next two). — user
- When are the hook-event id and 2.1.281 checked? → Before plan approval, over release checks (replaces that part of the previous answer). — user
- Which checks block plan approval? → Only the 2.1.281 recognition capture and the resumed-session id match; the helper-agent check stays a release check, over blocking on it. — user
- What if a record is delivered with no later hook event? → Narrow AC1 for Control Plane, over guaranteeing the write lands before a hook line. — user
- How much is held and decoded? → Capped, with drop and log, over unbounded collection. — user
- What if the session header or message id is missing? → No record and a content-free log, over recording it unpaired. — user
- D1: No 1–3 Dec 2026 figure is needed. — user
- D3: VS Code through the daemon is a later follow-up. — user
- D4: Extend the CLI proxy, over backend spend reconciliation. — user
- D5: Cover only launches where the proxy carries both model calls and hooks. — user
- D8: Counting each safety-check call as an API call is acceptable. — user
- D6: Verify session id and prompt text on a capture, and log records dropped for no matching session.
- Unfinished turns deliver with the next delivery or at proxy stop, accepting a named loss at stop (hook events still held, or no forwarding login) over adding a durable store for held usage.
- What releases held usage? → The delivery tick's step, once a stamped hook line is spooled, over the accepted-batch event and a separate write at stop.
- Read a copy of the response, over replacing it with a decoded one.
- Derive the event id from session and message id, over the content hash used for transcript rows.
- Take identity, project and reduction from hook events, over resolving them again in the proxy.
- Require both the leading prompt sentence and no tools, over matching the sentence anywhere.
- Rely on backend pricing, over attaching CLI price information to these rows (the latest price list of a session replaces the earlier one, `src/utils/price-meta-coverage.ts:4-8`).

## Risks and assumptions

- One call was captured (not streamed, CLI 2.1.345). Streamed, fast and two-stage shapes, and the prompt on supported versions 2.1.269–2.1.281, are unverified. A reworded prompt stops counting silently.
- Backend pairing, deduplication (keyed also by day), pricing of rows without CLI price information, Control Plane's day re-read rule (it follows hook events, not usage rows) and the ledger match cannot be checked in this repo.
- Records still held are lost on a hard kill, or when the proxy stops in the cases AC2 names.
