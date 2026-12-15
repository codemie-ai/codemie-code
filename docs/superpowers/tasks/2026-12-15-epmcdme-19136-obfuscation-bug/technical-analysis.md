# Technical Research

**Task**: otlp-spool prompt-reduction analytics proxy-daemon (EPMCDME-19136)
**Generated**: 2026-12-15
**Research path**: filesystem

---

## 1. Original Context

User request: "https://jiraeu.epam.com/browse/EPMCDME-19136 після додавання обфускації є цей баг, якщо він валідний і має сенс його фіксити то давай фіксити" (= after adding obfuscation there is this bug; if it is valid and makes sense to fix, fix it). NOTE: the feature is called "prompt reduction" in the code and ticket ("obfuscation" is the user's word for it). Please also verify against the CURRENT code whether the bug is still valid (main is at 56ef752b, which includes #1022 and #1023 — "reduce native telemetry of reduced sessions in local-folder mode" — check whether those already change the picture).

Ticket EPMCDME-19136 (Bug, In Progress): "[CLI Analytics][prompt reduction] While an older CodeMie CLI is still running, full shell commands of a reduced session are sent to analytics"

Precondition: codemie-code main cabe67b2 (0.17.8, includes PR #898); same code on 566c0061. A codemie-claude window of CLI 0.17.7 opened before the update and still open. Prompt reduction on for the project; Claude Code with CodeMie analytics connected. Found while testing EPMCDME-17748 (case M-05, AC10).

Description: All CodeMie processes of a user share the folder ~/.codemie/proxy/otlp-spool. Claude Code's native telemetry is stored there unreduced and is reduced only when it is sent. A process of a version without prompt reduction breaks this in two ways:
1. Same environment: the old process takes the stored telemetry and sends it itself, unreduced.
2. Another environment: the old process cannot send the session, so it only marks it as held. This rewrites the session's status file without the `reduction` field. The new proxy then treats reduction as off and sends the telemetry unreduced.
Hook events are reduced correctly in both cases, so the session looks reduced.

Steps: (1) with CLI 0.17.7 start codemie-claude and leave open; (2) update CLI to build with prompt reduction, run `codemie proxy restart`, don't close old window; (3) turn reduction on for a project (`codemie setup`, step "Analytics privacy", "On for this project only"); (4) in that project run a Claude Code session calling Bash, e.g. `cat /nope/SECRET-CMD`; (5) check requests to /v1/analytics/cli-analytics/logs and /traces for the command text. Timing dependent.

Actual: full command and description in log and trace requests. Table: no old window 0/8 unreduced; old window same environment 8/13 (sent by 0.17.7); old window another environment 4/13 (sent by cabe67b2). Delivery interval shortened via OTLP_SEND_INTERVAL_MINUTES (default 2 min); with new proxy at 3s 1/10 sessions, at 21s 11/16. Also seen once in a Claude Desktop session on Preview with two 0.17.7 windows: 0.4s after an old process marked the session held, the new proxy sent its first log request (75KB) unreduced (no prompt/command, but had OS user name).

Expected (AC10): no command text of a reduced session is sent, also while an older CLI is still running.

Cause: otlp-intake.ts:438 stores native telemetry as it arrives; forwarder.ts reduces it at send time. Versions without the feature send stored records as they are. 0.17.7 keeps only the status fields it knows, so `reduction` is lost when it saves the file. `reductionFieldLocked` (otlp-spool/spool-io.ts:378) then finds `projectScanned` without `reduction` and answers "off".

Possible fix: the new version can prevent the leak: keep native telemetry of a reduced session out of the shared folder until it is reduced, e.g. reduce it before storing, or hold it in a place older versions do not read until the first hook event gives the decision. Reading the decision again from stored hook events fixes only the second way.

Impact: shell commands, arguments and descriptions from a restricted project leave the machine while the developer believes reduction is on. Workaround: after update close all CodeMie sessions, then `codemie proxy restart`.

feature_area: otlp-spool prompt-reduction analytics proxy-daemon
run_dir: docs/superpowers/tasks/2026-12-15-epmcdme-19136-obfuscation-bug/

Relevant docs to start from: AGENTS.md (OTel ingestion section), docs/ARCHITECTURE-PROXY.md, docs/ARCHITECTURE-OTLP-PLUGIN.md, src/providers/plugins/sso/proxy/ (otlp-spool/, otlp-intake.ts, forwarder.ts, spool-io.ts).

---

## 2. Codebase Findings

Paths below are relative to `src/providers/plugins/sso/proxy/plugins/` unless absolute-looking (`src/...`). Node/TypeScript ESM, Vitest (package.json 0.17.8).

### Existing Implementations

**Purpose A — a reduced session's native telemetry never leaves the machine unreduced**

- Intake, JSON path: `otlp-intake.ts:433-439` parses, masks (`maskOtlpJson`, secrets only) and appends the NDJSON line to the session's `logsJson`/`metricsJson`/`tracesJson` stream with `appendSpool(...)` at `:438`. Nothing is reduced at this point; no read of the decision. Consumers: forwarder, analytics-folder move, sweep.
- Intake, protobuf path: `otlp-intake.ts:474-484` reads `readStatus(sessionId)?.reduction`; if set the bytes are dropped (`noteProtobufDropped`), else spooled raw (`appendSpool(sessionId, signal, bytes)`). Decision read here is only what is bound at arrival.
- Decision binding at hook time: `otlp-intake.ts:358-361` passes `reduced: written.some(hookEventReduced)` into `appendSpool`; `spool-io.ts:335` (project-bound hooks append) and `:363-364` (no-project append, local mode / daemon producers) set `status.reduction = true` (and `reductionScanned`). Every stamped hook append re-asserts `reduction`. Legacy scan: `spool-io.ts:42` (`readHookReduction`, `spool-files.ts:72`, scans the whole hooks file incl. acknowledged prefix) runs only inside `resolveLegacyProjectLocked` when `!status.projectScanned` (`spool-io.ts:326-329`).
- Decision read at send time: `reductionFieldLocked` `spool-io.ts:404-409`: `reduction` -> `on`; else `projectScanned || reductionSettled` -> off (`{}`, line 406); else bounded hold `holdOrSettleReductionLocked` (`:417-437`, `unboundSince`, `heldRetentionMs()` default 24 h `spool-config.ts:48`), settling fail-closed. Used by `snapshotPendingBytes` (`:471`) and `snapshotPendingNdjsonRecords` (`:586`).
- Reduction at send time: `forwarder.ts:559-579` (`unbound` -> idle; `on` -> `reduceOtlpJsonRecord` per record, unreducible record dropped and cursor advanced); protobuf `forwarder.ts:502-509` (`unbound` -> wait; `on` -> cursor advanced, bytes dropped). Reducer: `otlp-json-reduction.ts` (keep-list walk).
- Reduction at local-folder move: `otlp-spool/analytics-folder.ts:204-210` (reduces as it copies), `folderReductionLocked` `:241-271` (reads `status.reduction`, rescans hooks via `readHookReduction` when none of `reductionScanned|projectScanned|reductionSettled` is set, `:247-252`; otherwise answers off at `:266`). Added by #1023.
- Hook-side stamping (outside the spool): `src/agents/core/reduction-decision.ts` (`decideReduction`), `src/agents/core/hook-event-keep-list.ts`, `src/agents/core/analytics-reduction.ts`.
- Rules applied: reduction is bound per session, sticky, only ever turned on by a hook stamp (or fail-closed settle); `off` is the absence of `reduction` once the hooks were scanned.

**Purpose B — status file shared between versions of the CLI**

- Status persistence is allowlist-based: `session-status.ts:344-436` `normalizeStatus` copies field by field (reduction at `:390`, `reductionSettled` `:408`, `reductionScanned` `:411`); `readStatus` `:443` returns the normalised object; `writeStatus` `:463` writes only that object (atomic, `writeJsonFileAtomic`). Every status mutation (`updateStatus`, `advanceCursor`, tick `holds` writes `tick-processor.ts:151,156,170,187,201,350,365`, `noteStreamHold`) is read-normalize-write. Unknown fields are not preserved by this version either.
- `v0.17.7` (`git show v0.17.7:.../session-status.ts`): has `projectScanned` (lines 85, 381), no `reduction`, no `reductionScanned`/`reductionSettled`. It has the `logsJson` NDJSON streams, `forwardOtelJsonStream` (forwards stored records unchanged, `v0.17.7 forwarder.ts:526`) and destination segments (`spool-paths.ts` segmentScope; `ca24ac71` is in v0.17.6). So the old process reads the same files, and writes the same status shape minus the new fields.
- Epoch file `epoch.ts` (`epoch.json`, `v:1`) is a one-time upgrade marker for pre-evidence sessions; it carries no version of the writer and is not consulted for reduction.
- Spool layout: `spool-paths.ts:11-69` — files `<sessionId>.<stream>` + `.status` in the spool root (`~/.codemie/proxy/otlp-spool`, `proxySpoolRoot()`), or in `dest-<hash>` segment subdirectories (`withSpoolSegment`); `listSessionIds` reads files only (`:150`), `listSpoolSegments` subdirectories. A proxy walks the root and its own segment only (`docs/ARCHITECTURE-PROXY.md:974`; "Records written before segments existed stay in the spool root"). Session proxy (inside each `codemie-<agent>` process, so inside the old 0.17.7 window) = segment of its destination (`inSessionSegment`, `otlp-intake.ts:205-212`); background daemon = segment of its owner on its environment.
- Process model: each SSO `codemie-<agent>` launch runs its own proxy and forwarder in the launching process (`docs/ARCHITECTURE-PROXY.md:965`), so an open old window keeps running 0.17.7 forwarder code; `codemie proxy restart` replaces only the daemon.

**Other touched code (not named above)**
- `local-analytics.plugin.ts`, `otlp.plugin.ts` — wire `createOtlpIntake` parts (`splitJsonBySession`, `sessionAnalytics`, `afterHooksWrite`); `otlp-spool/tick-processor.ts` — per-tick gate/holds; `otlp-spool/sweep.ts` — removes drained sessions; `otlp-spool/spool-files.ts:71-90`.

### Decisions Already in the Code

- Native telemetry is stored raw and reduced at send time — `otlp-intake.ts:438`, `forwarder.ts:570`; alternative: reduce at intake. Reason in code: the decision comes from a hook that may arrive later ("A decision bound later is applied at forward time, to what is already spooled", `otlp-intake.ts:475-476`); `docs/ARCHITECTURE-OTLP-PLUGIN.md:437` ("One decision per session").
- Unbound decision holds native data, bounded by `heldRetentionMs()` then fails closed — `spool-io.ts:395-437`.
- Absence of `reduction` after hooks were scanned means off ("as on `main`") — `spool-io.ts:392-393,406`; `session-status.ts:100-101`. This encodes a decision as an absent field, in a file older versions rewrite.
- Status is normalised through a field allowlist; each new field must be added to `normalizeStatus` (convention shown by `reductionSettled`, `reductionScanned` added in #898/#1023).
- Release-compat convention elsewhere in the same feature: #1022 changed the project config to a shape "released CLIs read" (`setup.ts`, `analytics-reduction-setting.ts`) — so cross-version compatibility is an established concern of this feature; no equivalent exists for the spool.
- Data direction: the decision is stored per session in `.status` (and re-derivable from stamped records in `.hooks.ndjson`, `readHookReduction`), but the send path reads only `.status`, and rescans hooks only when `projectScanned`/`reductionScanned` is not already set.

### Task Statements Checked Against the Code

- "otlp-intake.ts:438 stores native telemetry as it arrives" — holds (`otlp-intake.ts:435-438`, masking only).
- "forwarder.ts reduces it at send time" — holds (`forwarder.ts:559-579`); also keeps a mechanism in place (Purpose A, intake-raw / forward-reduce) that the ticket's "reduce before storing" option would replace; its consumers: forwarder (`:559`), analytics-folder move (`analytics-folder.ts:204`), tests in `forwarder.test.ts:1233+`, `analytics-folder.test.ts`.
- "0.17.7 keeps only the status fields it knows, so `reduction` is lost when it saves the file" — holds (v0.17.7 `normalizeStatus` has no `reduction`; allowlist copy at `:344+` pattern is the same in 0.17.7).
- "`reductionFieldLocked` (spool-io.ts:378) finds `projectScanned` without `reduction` and answers off" — holds, but the function is now at `spool-io.ts:404-409` (line 406 is the early return).
- "Reading the decision again from stored hook events fixes only the second way" — holds: way 1 is the old process reading and sending the raw `*Json` files itself (v0.17.7 `forwardOtelJsonStream`), outside any code this version controls on a running process. In the current code the stamped hook append re-sets `reduction` (`spool-io.ts:335`), so way 2 heals at the next stamped hook batch, but native records forwarded in the gap are already sent; no rescan happens while `projectScanned` is set (`spool-io.ts:326`, `:406`).
- "the new proxy sent its first log request unreduced 0.4s after an old process marked the session held" — consistent with the status-rewrite path (`holds` write in tick-processor); not reproduced here (needs two processes of different versions).
- "Hook events are reduced correctly in both cases" — holds: reduction of hooks happens in the hook process (`decideReduction`) before they reach the spool.
- "Still valid on main (56ef752b)" — holds. #1023 touched `analytics-folder.ts`, `spool-io.ts` (no-project hooks branch `:347-369`, `reductionScanned`), `session-status.ts` (+8 lines), `hook-record-format.ts`, `copilot-usage-enrichment.ts`: local-folder / no-project producers only. It did not change `otlp-intake.ts`, `forwarder.ts`, `reductionFieldLocked`'s early return, or how raw JSON is stored. #1022 changed only project config writing/reading (`setup.ts`, migration 004, `analytics-reduction-setting.ts`). Neither touches the cross-version spool. The new field `reductionScanned` is itself unknown to 0.17.7 and dropped the same way.
- Table figures (8/13, 4/13, 3s/21s) and the Desktop observation — unverified here (runtime observations; settle by running the steps with a 0.17.7 install).

### Consumers of Changed Contracts

The ticket changes (candidates): where/when native JSON is stored, what the shared status carries. Everything that depends on them:
- Raw stored `*Json` streams (`<id>.otel_{logs,metrics,traces}.ndjson`): written `otlp-intake.ts:438`; read by `snapshotPendingNdjsonRecords` `spool-io.ts:563-588` -> `forwardOtelJsonStream` `forwarder.ts:545+`; `analytics-folder.ts` move (`:204`, reduces on copy); `otlp-spool/sweep.ts` (size/removal); `otlp-record-count.ts` / delivery summary lines (`proxy analytics status`, `proxy doctor` per-session lines read root + segments); `sessionBirthMs` in `epoch.ts:79-100` (birth from stream files); tests `otlp-intake.test.ts`, `otlp.plugin.otel-json.test.ts`, `forwarder.test.ts`, `spool-io.test.ts` (JSON_SEED at `:359,:414`), `analytics-folder.test.ts`. Also a `splitJsonBySession` consumer: `local-analytics.plugin.ts`.
- Protobuf streams `.otel_*.bin`: `otlp-intake.ts:478-480`, `spool-io.ts:459-473`, `forwarder.ts:502-509`.
- Status `reduction` / `reductionScanned` / `reductionSettled` / `unboundSince`: `session-status.ts:88-102,390-412`; `spool-io.ts:42,335,355-364,404-436`; `analytics-folder.ts:204,247-271`; `otlp-intake.ts:478`; `analytics sync status` / `src/cli/commands/analytics/sync/reduction-status.ts` (reads reduction state for display — not opened in detail).
- Old-version readers of the same spool (outside the repo checkout): every running `codemie-<agent>` process of 0.17.5–0.17.7 (same environment: root + same segment; any process: `.status` rewrite via `updateStatus`/tick), unreachable by code of this version.

### Architecture and Layers Affected

Proxy plugin layer (SSO provider): intake (`otlp-intake.ts`) -> spool I/O (`otlp-spool/spool-io.ts`, `session-status.ts`, `spool-paths.ts`) -> forwarder / tick (`forwarder.ts`, `tick-processor.ts`) and local-folder mover (`analytics-folder.ts`); hook side in `src/agents/core` (decision, keep-lists). CLI layer only for status display and setup.

### Integration Points

- Daemon (`src/bin/proxy-daemon.ts`) and per-launch session proxies share `~/.codemie/proxy/otlp-spool` (+ segments) with older CLI processes; backend `/v1/analytics/cli-analytics/{logs,traces,...}`; hook client -> `POST /v1/analytics/hooks`; Claude Code OTel exporter -> `/v1/analytics/otlp/v1/*`.
- Version coupling: daemon replaced on `codemie proxy restart`; session proxies live as long as their window.

### Patterns and Conventions

- Intake/spool code writes under `withSessionLock`, status before bytes (`spool-io.ts:304-345`); fail-closed on unreadable decision (`spool-io.ts:430`); ESM, `.js` import suffix, `@/` alias, `logger` + `sanitizeLogArgs`; tests only on explicit request (AGENTS.md).

---

## 3. Documentation Findings

### Guides and Architecture Docs
- `.ai-run/guides/architecture/architecture.md` (P0 per AGENTS.md classifier) not read in detail; domain docs read: `docs/ARCHITECTURE-OTLP-PLUGIN.md:437-439` ("One decision per session", "Fail closed"), `docs/ARCHITECTURE-PROXY.md:965-974` (session proxy, background daemon, spool segments), `docs/PROXY-AND-ANALYTICS.md:135-179` (prompt reduction user doc; limits listed at `:172-176`, no mention of older running CLIs).

### Architectural Decisions
- ARCHITECTURE-OTLP-PLUGIN.md:437: decision bound in spool status, native JSON reduced at forward time, unbound -> hold. No recorded decision on coexistence with older CLI versions sharing the spool.
- Prior task analyses in the repo (`docs/superpowers/tasks/2026-12-15-epmcdme-19108-obfuscation/`, `...-19109-obfuscation-bug/`) concern #1023 / the config shape; `...-19136-obfuscation-bug/` holds only `state.local.json`.

### Derived Conventions
- New spool status fields are added to `SessionStatus` + `normalizeStatus` and documented in the interface comment; docs updated in the same PR (#1023 touched `ARCHITECTURE-OTLP-PLUGIN.md` and `PROXY-AND-ANALYTICS.md`).

---

## 4. Testing Landscape

### Existing Coverage
- `otlp-spool/__tests__/forwarder.test.ts:1233-1380` (native OTLP reduction: on/off/unbound, unreducible record, protobuf drop); `spool-io.test.ts:989-1115` (unbound hold bounded, no-project decision); `analytics-folder.test.ts` (move reduction, +214 lines in #1023); `__tests__/otlp-intake.test.ts`, `otlp.plugin.otel-json.test.ts`, `otlp.plugin.hooks.test.ts`, `local-analytics.plugin.test.ts`; `otlp-json-reduction.test.ts`; `src/agents/core/__tests__/reduction-decision.test.ts`.

### Testing Framework and Patterns
- Vitest (`npm test` = unit + cli + agent projects); forwarder tests mock `spool-io`/`session-status` modules (`snapshotPendingNdjsonRecordsMock`); spool-io tests use a temp spool root with real files (`JSON_SEED`).

### Coverage Gaps
- No test writes a status through a version-limited reader (a status file lacking `reduction`/`reductionScanned` beside `projectScanned` with stamped hooks on disk); no test of intake storing native JSON of an already-reduced session (the intake stores it raw by design). No cross-version test infrastructure.

---

## 5. Configuration and Environment

### Environment Variables
- `OTLP_SEND_INTERVAL_MINUTES` (default 2, `spool-config.ts:66`), `OTLP_HELD_RETENTION_MINUTES` (24 h, `:48`), `OTLP_SWEEP_INTERVAL_MINUTES` (15), `OTLP_ENDED_SESSION_GRACE_MINUTES` (15), `OTLP_ABANDONED_SESSION_GRACE_MINUTES` (60), `OTLP_SEND_MAX_ATTEMPTS` (3), `OTLP_ALLOW_HOOKS_ONLY_FORWARD`.

### Configuration Files
- `.codemie/codemie-cli.config.json` (`analytics.promptReduction`), global setting, `~/.codemie/analytics-reduction-projects.json` (opted-in list, read by `readOptedInProjects` `spool-io.ts:429`), `~/.codemie/proxy/otlp-spool/epoch.json`, `<id>.destination.json`.

### Feature Flags and Deployment Concerns
- No version/format field on `.status`; no flag for reduction compat. The daemon is replaced by `proxy restart`; windows of older CLIs are not. Published npm versions in the field: 0.17.5–0.17.7 hold segments + JSON streams but not reduction.

---

## 6. Risk Indicators

- Speculative: any fix that depends on a status field being kept is defeated by older processes, since `normalizeStatus` is an allowlist in every version (`session-status.ts:344+`; v0.17.7 likewise). The same applies to every field #1023 added (`reductionScanned`).
- Speculative: the way-1 leak (old process forwarding the raw `*Json` files from the shared root/segment) cannot be influenced by logic in the forwarder or status of this version; it concerns what is on disk in files an old process reads (ticket's own suggested directions; see Existing Implementations B).
- Mechanism kept in place by the ticket's reading: intake stores raw, forwarder reduces (Purpose A) — consumers listed under "Consumers of Changed Contracts"; `otlp-intake.ts:475-476` records why (decision may arrive after the telemetry).
- Spool is shared with processes that no longer receive updates; no writer-version marker exists on `.status` or `epoch.json` to detect an old writer.
- Protobuf path stores raw bytes when the decision is not yet bound (`otlp-intake.ts:478-480`); dropped only at forward time.
- Existing tests mock the spool layer in forwarder tests (`forwarder.test.ts`), so integration of intake + status + forwarder across a status rewrite is not exercised.
- Two-process timing: results depend on tick (default 2 min) vs hook arrival; reproducing needs a 0.17.7 install (not in this repo; `git show v0.17.7:` is available for reading the old code).
- Docs `PROXY-AND-ANALYTICS.md:172-176` list reduction limits without the older-CLI-window case.

---

## 7. Summary for Complexity Assessment

The bug is still valid on main 56ef752b. Everything the ticket cites checks out against the code except line numbers (`reductionFieldLocked` is at `spool-io.ts:404-409`). #1022 (config shape) and #1023 (local-folder move and no-project hooks) did not touch the intake, the forwarder's reduce-at-send path, the status allowlist (`normalizeStatus`) or the early return that answers "off" when `projectScanned` is set with no `reduction`; #1023 added one more field (`reductionScanned`) that 0.17.7 also drops.

Layers: proxy plugin (`otlp-intake.ts`), spool I/O and status (`spool-io.ts`, `session-status.ts`, `spool-paths.ts`), forwarder, local-folder mover, and docs; the hook side is not involved. The code surface for the options named in the ticket spans 4-6 source files plus tests/docs, but the defining constraint is outside the repository: processes of 0.17.5-0.17.7 read the same spool files and rewrite the same `.status`, so the observable failure is decided by what those versions do with files this version writes. Nothing in the repo exercises a mixed-version spool; the existing reduction tests mock the spool layer or use a single-version temp spool.

Risk factors: shared on-disk contract with unmaintained running versions, per-session decision that arrives later than the telemetry it governs (hook vs OTLP ordering), two delivery paths (JSON stream, protobuf stream) plus a third consumer (local-folder move), and no existing mixed-version test fixture. Reproduction of the reported ratios needs a real 0.17.7 install.

---

## 8. External References

None named by the task as a source of truth beyond repo docs (read: `docs/ARCHITECTURE-OTLP-PLUGIN.md`, `docs/ARCHITECTURE-PROXY.md`, `docs/PROXY-AND-ANALYTICS.md`). The Jira ticket body was given in `task_context`; the Jira URL itself was not opened (not reachable from the filesystem). Old-version behavior was read from git tag `v0.17.7` in this checkout.
