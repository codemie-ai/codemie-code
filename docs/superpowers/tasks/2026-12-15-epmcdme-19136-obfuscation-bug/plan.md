# EPMCDME-19136: native telemetry of a reduced session never reaches files older CLIs read — Implementation Plan

> **For agentic workers:** use superpowers:subagent-driven-development or superpowers:executing-plans; steps are tracked per task.

**Goal:** No command text of a reduced session is sent while a 0.17.5-0.17.7 CLI is running (AC10), for both ways in the ticket, for JSON and protobuf native telemetry.

**Architecture:** Two on-disk additions old versions ignore (their `listSessionIds` matches only the known suffixes, `normalizeStatus` is an allowlist, nothing else is read):
1. A durable decision marker `<id>.reduction` beside `.status`. Old processes rewrite `.status` without `reduction`; the marker survives, and `readStatus` restores the flag from it (way 2).
2. Held native telemetry `<id>.<stream-ext>.held` (e.g. `<id>.otel_logs.ndjson.held`). Native telemetry reaches the normal stream file, the one old forwarders read, only when the decision is known: reduced first when on, as is when off. While the decision is unbound it waits in the `.held` file until a hook binds it or the existing bounded hold settles it (way 1).
The forwarder's send-time reduction stays unchanged as the final safeguard. Reduction should be idempotent on already reduced records (placeholders and keep-listed values map to themselves): confirm this reading `otlp-json-reduction.ts` and `analytics-reduction.ts` before Task 2; if a path is not, say so in the digest instead of weakening the safeguard.

**Tech Stack:** TypeScript ESM (`.js` import suffix, `@/` alias, `logger.debug`, `getCodemiePath()`, no `any`), Node fs.

**Spec:** none (inline requirements); research in `technical-analysis.md` of this folder.

## Global Constraints

- Tests are not requested in this run (AGENTS.md): no test tasks; verify with typecheck, build and lint only.
- Commit per task using the repository's existing convention (when the calling flow commits).
- Paths below are under `src/providers/plugins/sso/proxy/plugins/` unless stated.

## Review Focus

- A session whose first hook arrives after its first native telemetry (held, then released reduced).
- A status rewritten by an old process (`reduction` and `reductionScanned` lost, `projectScanned` kept).
- A session with no hook ever: held files must settle at `heldRetentionMs()` or be swept, never leak or block the sweep forever.
- Crash between appending held data to the stream file and unlinking it (duplicates, never loss).
- Local-folder mode and no-project hook appends (decision bound by `reductionScanned` only).

## Acceptance criteria

- A reduced session's native logs/traces (JSON and protobuf) never sit unreduced in a file named like a stream file (`<id>.otel_*.ndjson|bin`) of the spool root or a segment.
- Native telemetry that arrives before the session's decision is held where older CLIs do not read, then reduced and released (or dropped for protobuf) once a hook stamps reduction, sent as before when the hooks decided off.
- A status file rewritten by an older CLI without `reduction` still yields reduction on for a session whose hook stamped it.
- A session whose decision never arrives is settled by the existing bounded hold (`heldRetentionMs`, fail-closed); nothing is lost silently and the sweep removes the held files with the session.
- Sessions of unreduced projects behave as before once their hooks arrived (no extra latency).
- Typecheck, build and lint pass.

## Task 1: Durable decision marker (way 2)

**Files:** `otlp-spool/spool-paths.ts` (add `reductionMarkerFile(sessionId): string` = `spoolRoot()/<id>.reduction`; do NOT add it to `ALL_SUFFIXES`, so an orphan marker is never listed as a session), `otlp-spool/session-status.ts:441-470`, `otlp-spool/sweep.ts:170-172`.

**Interfaces:** Produces `reductionMarkerFile`; `readStatus` / `readStatusState` return `reduction: true` whenever the marker exists.

- [ ] `writeStatus`: after the atomic write, when `status.reduction` is true create the marker if missing (`writeFile(..., { flag: 'wx', mode: 0o600 })`, ignore `EEXIST`, `logger.debug` any other failure with `sanitizeLogArgs`).
- [ ] `readStatus` and `readStatusState`: when the parsed status lacks `reduction` and the marker exists, set `status.reduction = true`. Every consumer (`reductionFieldLocked`, `folderReductionLocked`, intake) then sees the decision without further change.
- [ ] `deleteSession`: add the marker path to `paths`.

Test-first: no — tests only on explicit user request.

## Task 2: Held native telemetry in the spool layer (way 1)

**Files:** `otlp-spool/spool-paths.ts`, `otlp-spool/spool-io.ts` (producers section `:259-386`), `otlp-spool/spool-state.ts:22-82`, `otlp-spool/sweep.ts:151-172`.

**Interfaces:** Produces `heldFile(sessionId: string, stream: OtelStream | OtelJsonStream): string`, and in `spool-io.ts`:

```ts
/** 'stored' (normal stream), 'held' (.held file), 'dropped' (reduced session: protobuf, or an unreducible JSON record). */
export async function appendNativeTelemetry(
  sessionId: string, stream: OtelStream | OtelJsonStream, data: string | Buffer
): Promise<'stored' | 'held' | 'dropped'>;
/** Moves held data of a decided session into its stream files; the caller holds the session lock. */
export async function settleHeldNativeLocked(sessionId: string, status: SessionStatus, now?: number): Promise<void>;
```

- [ ] `spool-paths.ts`: `heldFile` = `streamFile(...) + '.held'` for the six native streams; add the held suffixes to `ALL_SUFFIXES` so the new version lists, ticks and sweeps a session that has only held data. Older versions do not match them.
- [ ] `spool-io.ts`: move the tail of `appendSpool` (`:371-383`: append, create status, reset a stale cursor) into a module-private `appendNativeLocked` used by both.
- [ ] `appendNativeTelemetry`, under the session lock: `readOrCreateEpoch`, `mkdir`, read status, run `settleHeldNativeLocked` first (keeps order), then decide. On (`status.reduction`): JSON goes through `reduceOtlpJsonRecord` (`undefined` is dropped, as the forwarder does) and is stored; protobuf is dropped. Off (`projectScanned || reductionScanned || reductionSettled`, no `reduction`): stored as is. Unbound: append to the `.held` file and write `createStatus()` when no status exists (so the tick and sweep see the session).
- [ ] `settleHeldNativeLocked`: no `.held` file means return. Same decision; unbound goes through the existing `holdOrSettleReductionLocked` (`:417`), which records `unboundSince` and settles fail-closed past `heldRetentionMs()`; still unbound means return. Otherwise append each held file to its stream file (reduce JSON lines when on; when on, drop protobuf and call `noteProtobufDropped()` from `protobuf-drop.ts`), reset a stale cursor as `appendSpool` does, then unlink the held file (append before unlink: a crash duplicates, never loses).
- [ ] In `appendSpool`, call `settleHeldNativeLocked` after the hooks bytes are appended, in both hooks branches (`:343` and `:367`): the hook that binds the decision releases what waited for it.
- [ ] `spool-state.ts`: add optional `heldBytes?: number` to `SpoolState` (sum of held file sizes, mtimes folded into `latestWriteMs`); `hasPendingData` and `isSessionDrained` count it. Do not add it to `streams[*].size` (cursors are offsets into the stream file; the tick's skip branch copies sizes into cursors).
- [ ] `sweep.ts`: `deleteSession` and the mtime list of `removeIdleSessions` include the held paths.

Test-first: no — tests only on explicit user request.

## Task 3: Route intake, tick and folder move through it

**Files:** `otlp-intake.ts:433-439` and `:474-484`, `otlp-spool/tick-processor.ts:291-295`, `otlp-spool/analytics-folder.ts:282-283`.

**Interfaces:** Consumes `appendNativeTelemetry` and `settleHeldNativeLocked` from Task 2.

- [ ] JSON intake: call `appendNativeTelemetry(lineSession, OTEL_JSON_STREAM_BY_SIGNAL[signal], line + '\n')` inside the existing `inSessionSegment` (masking stays first, unchanged).
- [ ] Protobuf intake: replace the `readStatus` check and `appendSpool` with `appendNativeTelemetry(sessionId, signal, bytes)`; `'dropped'` calls `noteProtobufDropped()`. Remove the comment at `:475-476` that says the decision is only applied at forward time.
- [ ] `processLockedTick`: right after `if (!status) return;` call `settleHeldNativeLocked(sessionId, status)` so a hookless session is released or settled by the retention bound.
- [ ] `startMove`: after reading `status`, call `settleHeldNativeLocked` before `readSpoolState`.
- [ ] Leave `forwarder.ts` and `reductionFieldLocked` untouched: send-time reduction is the final safeguard.

Test-first: no — tests only on explicit user request.

## Task 4: Documentation

**Files:** `docs/ARCHITECTURE-PROXY.md` (spool layout, near `:974`), `docs/ARCHITECTURE-OTLP-PLUGIN.md` ("One decision per session", `:437`), `docs/PROXY-AND-ANALYTICS.md` (limits, `:172-176`).

- [ ] State the two artifacts (`<id>.reduction`, `*.held`) and why they are named so older CLIs ignore them, the intake rule (reduce when on, hold when unbound, store as is when off), that send-time reduction remains, and that native records stored before the update remain readable by a still-running older CLI. A short paragraph per file.
- [ ] Run typecheck, build and lint from `.ai-run/guides/quality-gates.md`; all must pass.

Test-first: no — documentation only.

## Negative-constraint pass

- Ticket: re-reading hook events alone is not enough -> Task 2 removes raw storage (way 1), Task 1 makes the decision durable (way 2).
- "Older CLIs cannot be changed" -> neither mechanism needs an old process to cooperate; both use names and fields the old code ignores.
- Not requested: tests, git operations -> no test task, no commit blocks.
- No task places unreduced native telemetry of a reduced or undecided session in a name old readers match.
