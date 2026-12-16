# Slice 3b: Per-Session Status and Connect / Resend / Disconnect Rules — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Status and doctor list every queued session with project, environment, last delivery and one state; connect checks project access; `resend` and `disconnect --claude-otlp` show what they touch and ask first.

**Architecture:** One `sessionLines()` member on the collection's `DoctorPlan` (project and local implementations) is the only producer of session lines; one typed table maps a session's facts to (state, command); held totals become counts over that list. The last delivery is a new stored field written inside the acknowledging `advanceCursor` write.

**Tech Stack:** TypeScript (ES modules, `.js` imports, `@/` alias), Vitest with `vi.mock` + dynamic import, commander, inquirer.

**Spec:** `docs/superpowers/tasks/2026-12-02-session-status-connect-rules/spec.md` (Behaviour item N = "B-N" below). Research: `technical-analysis.md` in the same folder; its "Facts Added by Review" section is the current one.

Paths: `px/` = `src/cli/commands/proxy/`, `ac/` = `src/cli/commands/shared/analytics-collection/`, `spool/` = `src/providers/plugins/sso/proxy/plugins/otlp-spool/`. Tests sit in the module's `__tests__/`. Commit per task using the repository's existing convention.

## Global Constraints

- Removal date for every new deprecation: `DEPRECATION_REMOVE_ON` (`2026-12-31`), entries declared as constants and registered at module load (pattern: `px/connect-destination.ts:38-46`).
- No change to hold reasons, retention, retry, the sweep, or intake (no destination record for background sessions).
- No session lines in `proxy status` or after start/restart/connect: those print totals only.
- `--claude-otlp` keeps its members and its 0.17.x routing; `routeBillingLine` (`px/connect-orchestrator.ts:204-206`) and `DELIVERY_REASONS` (`px/delivery-health.ts:51-61`) stay.
- Not removed here: `px/consent-project.ts`, the recorded-profile lookup, `backgroundDestination`'s fallback. New code must not add a reader of that fallback.
- Model-request attribution headers keep their source (AC18); Copilot gets no consent question or state (AC16). Existing tests pin both; do not edit them.
- No docs, guides or CHANGELOG edits (slice 3c), except user-facing strings in code that describe folder consent or `--all`.
- Project rules: `ConfigurationError` + `renderHint` for stops, `logger.debug` not `console.log` for diagnostics, `sanitizeDisplayText` on printed project/owner/host, `isNonInteractiveEnvironment()` gates prompts.

## Review Focus

- Older daemon rewriting a status drops `lastDeliveryAt` (it keeps known fields only): lines must read `unknown` + `codemie proxy restart`, never `no delivery recorded` (Task 3 test).
- A session present in the pending queue and the spool: one line, queue state wins (Task 3 test).
- A `publication_stopped` hold whose marker cannot be read under this account: `not_sent`, not `rejected` (Task 2 test).
- A session held between resend's listing and Confirm: not released (Task 7 test).
- A VS Code edition whose route check throws at disconnect: listed as `could not be checked`, asked about, then removed (Task 8 test).

---

## Task 1: Store the last accepted delivery in the session status

Test-first: yes — `spool/__tests__/session-status.test.ts`: `advanceCursor` with `acceptedAt` sets `lastDeliveryAt`; a following `markSessionEnded` keeps it; a call with a discard and no `acceptedAt`, or with neither, leaves it unset; a status file without the field parses with it undefined. `spool/__tests__/forwarder.test.ts`: an accepted hooks batch and a partly rejected batch set it, a fully rejected batch and the no-request alignment paths do not.

- Add `lastDeliveryAt?: number` to `SessionStatus` (`spool/session-status.ts:40`) and parse it in `normalizeStatus` (`:317`).
- `advanceCursor` (`:471`) gains a trailing `acceptedAt?: number`, written in the same `updateStatus` callback.
- `acknowledge` (`spool/forwarder.ts:305`) passes `Date.now()` when `o.kind === 'ok'` and at least one record was accepted (no `reason`, or `o.rejected` below the batch's record count; pass the count in from the call sites `:443,:493,:538`). `kind: 'discarded'` never passes it. Do not touch `:421,:518`, `spool/reopen-hold.ts:325` or the other cursor writers.

Produces: `SessionStatus.lastDeliveryAt`.

## Task 2: The reason-to-state table

Test-first: yes — `px/__tests__/session-state.test.ts`: one case per row of the spec's B-3 table, in table order, including first-match precedence (pending entry beats a hold; hold beats `endingDiscard`), the three pending bindings, the four backend stop codes vs `collection_disabled` vs an unreadable marker, and `nothing unsent → state null`.

- Create `px/session-state.ts` with the types below and `sessionState(facts)`. The hold rows are a `Record<HoldReason, …>` over `HOLD_REASONS` (`spool/session-project.ts:6-23`) so a missing reason fails to compile; same for the pending failure reasons (`:31`).
- Commands: `codemie proxy connect`; `codemie profile login --url <storedLoginUrl>`; consent = `codemie proxy analytics consent grant` (then `codemie proxy analytics resend`); mismatch doctor text = `codemie proxy restart`.

```ts
export type SessionStateId = 'waiting_login' | 'waiting_consent' | 'rejected' | 'not_sent';
export interface SessionFacts {
  pending?: { binding: 'no_destination' | 'stored_segment' | 'other' };
  holdReason?: HoldReason;
  stopCode?: StopReason;            // undefined = marker unreadable
  endingDiscardReason?: string;
  failure?: { reason: DeliveryLossReason; detail?: string; nextAt?: number };
  hasUnsent: boolean;
  project: string | null;
  storedLoginUrl?: string;
}
export interface SessionVerdict {
  state: SessionStateId | null;
  reason?: string;        // hold reason, stop code, HTTP code or backend text
  command?: string;       // printed by status and doctor
  doctorDetail?: string;  // printed by doctor only
}
export function sessionState(facts: SessionFacts): SessionVerdict;
export interface SessionLine { /* exactly the spec's B-5 interface */ }
/** What a plan's `sessionLines()` answers. `olderDaemon`: the running daemon is older than the CLI (always false in local mode). */
export interface SessionReport { lines: SessionLine[]; olderDaemon: boolean }
```

## Task 3: Project-mode producer of session lines

Test-first: yes — `px/__tests__/session-lines.test.ts` on a temp spool root (`useSpoolRoot`): a root session, a segment session with a destination record, and a pending entry yield three lines, waiting first; the same id in queue and spool yields one line with the queue's state; a pending entry under the folder of `NO_DESTINATION_HOLD` gets `codemie proxy connect`, one under the folder of the stored segment gets the sign-in command; project falls back record → `status.project` → evidence record → pending `fields.project` → `null`; a root session has the stored environment with `environmentIsCurrent: true`; a segment other than the stored one has `environment: null`; missing `lastDeliveryAt` gives `null` and renders `no delivery recorded`; with an older daemon running the report has `olderDaemon: true`, every line has `lastDeliveryAt: null`, each line's `command` is still the one `sessionState` gave (a waiting-for-login line keeps its sign-in command), and the rendered last-delivery column reads `unknown (codemie proxy restart)`. Renderer: 51 lines print 50 then `… and 1 more`; `doctor: false` omits `doctorDetail`; a local line prints `local folder, not moved yet` / `local folder, moved <time>`.

- Add `listPendingOwnerEntries(): Promise<Array<PendingOwnerEntry & { binding: string }>>` to `src/agents/core/evidence/owner-pending.ts` (walk `pendingOwnerDir()`; never throws). `binding` is the folder name, i.e. the truncated binding (`fpDirName`, `:44-46`); Task 3 classifies it by comparing with `fpDirName(NO_DESTINATION_HOLD)` (`no_destination`) and `fpDirName(spoolSegment(stored))` (`stored_segment`), anything else is `other`.
- Export the per-session facts reader from `spool/delivery-summary.ts` (`summarizeSession`, `:118`) or add a sibling that returns hold reason, pending failure, unsent bytes and `endingDiscard` for one id.
- Create `px/session-lines.ts`: `projectSessionLines(): Promise<SessionReport>` reading the root, each `listSpoolSegments()` under `withSpoolSegment`, and the pending queue; stop code via `stopReason(recordKey(...))` with `currentEvidenceIdentity()` (failure = undefined). Stored destination via `readStoredDestination` only. Older daemon via `isOlderDaemon` as in `px/analytics-project-report.ts:165-168`: it sets `olderDaemon` and nulls every line's `lastDeliveryAt`; `command` always stays `sessionState`'s. `--json` therefore carries `lastDeliveryAt: null` for such lines and no extra key.
- `renderSessionLines(report: SessionReport, opts: { doctor: boolean; limit?: number }): string[]` in `px/session-lines.ts` (`limit` defaults to 50; then `… and N more`). Columns for `mode: 'project'`: id, project (`unknown`), environment (`(current destination)` suffix), last delivery (`no delivery recorded`, or `unknown (codemie proxy restart)` when `report.olderDaemon`), state text, command; `doctorDetail` only with `doctor: true`. For `mode: 'local'`: id, then `local folder, not moved yet` or `local folder, moved <movedAt>` in place of the project, environment and state columns.
- Add `sessionLines(): Promise<SessionReport>` to `DoctorPlan` (`px/doctor/plan.ts`); wire it in `px/doctor/backend-plan.ts`. Never rejects (empty list on failure).

Consumes: Task 1 field, Task 2 `sessionState`. Produces: `DoctorPlan.sessionLines`, `projectSessionLines`, `renderSessionLines`.

## Task 4: Local-folder producer

Test-first: yes — `ac/__tests__/local-doctor.test.ts`: a session in the local spool gives `mode: 'local'`, `movedAt: null`; a folder session whose newest file is 1 hour old gives that mtime as `movedAt`; one 25 hours old is absent; `analytics sync status` prints `local folder, not moved yet` and `local folder, moved <time>`, and the per-target last-delivery rows (`deliveryRows`, `ac/local-doctor.ts:153`) are unchanged.

- Implement `sessionLines` in `localDoctorPlan` (`ac/local-doctor.ts:205`): local spool ids (root from `ac/local.ts:133`) plus folder sessions (listing as `folderRows`, `:67`) within 24 h; `state: null`, `project`/`environment`/`lastDeliveryAt`: `null`; `olderDaemon: false`.
- Print them from the local `extraSections` and from `statusLines` (`ac/local.ts:48`) through Task 3's `renderSessionLines`.

Consumes: `SessionReport`, `renderSessionLines` (Task 3).

## Task 5: Print the lines; derive the totals from them

Test-first: yes — `px/__tests__/analytics-status.test.ts`: `--json` has a top-level `sessions` array with the daemon stopped and with no connector (`[]` when empty), and `delivery`, `connectors`, `consentedFolders` are byte-equal to before; text prints the rendered lines with state + command and no `doctorDetail`. `px/__tests__/doctor-compose.test.ts`: the analytics section prints the same lines with `doctorDetail`. `px/__tests__/analytics-project-report.test.ts`: held counts equal the counts of lines by state for a fixture with one root, one segment and one pending session.

- `showStatus` (`px/analytics-command.ts:250-282`): print `renderSessionLines(report, { doctor: false })` after `destinationRows()`; add `sessions` (= `report.lines`) to the JSON document at `:266`.
- Doctor: a section with its own id, emitted from each plan's `extraSections` so `proxy status` output does not change.
- `analyticsProjectFindings` (`px/analytics-project-report.ts:82,92,106,247`) and the `On hold` rows (`px/doctor/delivery-sections.ts:56-66`) take their session counts from `plan.sessionLines()` grouped by state; byte totals stay on `collectDeliveryHealth`.
- Reword `HOLD_REASONS.work_consent_required.fix` (`px/doctor/delivery-sections.ts:45`) to the table's consent command; delete the "run in this repository, or add --all" wording and its test expectations.

## Task 6: Project access check at connect

Test-first: yes — `src/providers/core/__tests__/codemie-auth-helpers.test.ts`: `projectMembership` answers `member`, `not_member`, and `unknown` when the arrays are absent. `px/__tests__/connect-destination.test.ts`: a non-member throws `ConfigurationError` naming project and login with `codemie setup`, with and without `yes`, before the replace question and with nothing saved; a 401/403 or a 3xx throws with `codemie profile login --url <loginUrl>`; a network error returns the destination and prints one "access was not checked" line; the stored destination kept without `--profile`, or an identical one, makes no request.

- `projectMembership(userInfo: CodeMieUserInfo, project: string): 'member' | 'not_member' | 'unknown'` beside `accountProjects` (`src/providers/core/codemie-auth-helpers.ts:348`); use it at `launch-project-prompt.ts:86`.
- `fetchCodeMieUserInfo` (`:317-322`): throw a typed error (subclass of `ConfigurationError` carrying `statusCode`) so callers can tell 401/403/3xx from the rest; messages unchanged.
- `destinationOfProfile` (`px/connect-destination.ts:258`) also returns the verified credentials; `confirmConnectDestination` (`:332-337`) runs the check right after it, skipped when `sameDestination` and the login URL are unchanged. Call with `{ timeout: 5000, maxRetries: 0, followRedirects: false }`.
- Local-folder machine: no reordering; the throw reaches slice 3a's undo (`ac/local.ts:255-272`). Extend `ac/__tests__/local.test.ts` to assert the settings are restored and the message says the machine stays local when the connect after `beforeConnect` throws this error.

## Task 7: `resend` shows, asks, and releases only what it showed

Test-first: yes — `spool/__tests__/hold-release.test.ts`: `dryRun` returns verdicts with `project`/`folder` and writes nothing; `sessionIds` limits the run. `px/__tests__/analytics-resend-command.test.ts`: terminal run prints the header (stored environment and owner; none stored names `codemie proxy connect`) and each session with project and folder (`unknown folder`), releases on Confirm, nothing on Decline; `--yes` asks nothing; a session held after the listing is not released; unattended without `--yes` releases and writes the deprecation notice; with no stored destination the segment `signedInSegment` resolves today is still walked (AC14: the released set equals 0.17.5's); nothing releasable prints no question.

- `px/confirm-action.ts`: `confirmAction(opts: { show: string[]; question: string; yes: boolean; unattended: DeprecationEntry }): Promise<boolean>` — prints `show`; `yes` → true; non-interactive → `deprecate(entry)` and true; else `confirmReplace(question)`.
- `HoldReleaseOptions` (`spool/hold-release.ts:53`) gains `dryRun?: boolean` and `sessionIds?: readonly string[]`; `HoldReleaser` gains a read-only `check(ctx)` that `release` builds on (`spool/consent-hold-releaser.ts:15-28`); `HoldReleaseResult` gains `project?`, `folder?` from the evidence record.
- `resendHeld` (`px/analytics-resend-command.ts:66`): dry run → header → `confirmAction` → real run with the shown ids. The header alone reads `readStoredDestination()`; `signedInSegment` (`:59-64`) is left exactly as it is, so which sessions are walked does not change. Add `--yes`. Register `RESEND_UNATTENDED_DEPRECATION` (`old: 'codemie proxy analytics resend without --yes in a non-interactive run'`, `replacement: 'codemie proxy analytics resend --yes'`).
- `KEPT_TEXT` (`:16-20`): drop the folder and `consent grant --all` wording.

## Task 8: `disconnect --claude-otlp` lists routed apps and asks

Test-first: yes — `px/__tests__/disconnect-orchestrator.test.ts`: with Desktop routed and the stable extension routed, both are listed and one question is asked; Decline changes no client file and resolves true; an edition whose `isConnected()` throws is listed as `could not be checked` and removed on Confirm; no app in the plan asks nothing; `--yes` asks nothing; unattended without `--yes` proceeds and writes the notice; the stored destination and consent files are untouched; `--claude-desktop` alone asks nothing.

- Turn `dropAggregateMembers` + the checks inside `disconnectExtensionEditions` (`px/disconnect-orchestrator.ts:273-318`) into one `planAggregateDisconnect(opts)` returning targets, editions and per-app `'routed' | 'unchecked'`; `disconnectExtensionEditions` consumes the plan and no longer calls `isConnected()` itself.
- In `disconnectTargets` (`:349`), when `opts.aggregates` includes `claude-otlp` and the plan has an app, call `confirmAction` before the first change. Add `--yes` to `proxy disconnect` (`px/index.ts`, near `:475`). Register `DISCONNECT_CLAUDE_OTLP_UNATTENDED_DEPRECATION`.

Consumes: `confirmAction` (Task 7).

## Task 9: `connect --claude-otlp` deprecation notice for app routing

Test-first: yes — `px/__tests__/connect-orchestrator.test.ts`: a `--claude-otlp` run that routes or refreshes Desktop or the extension writes one `Deprecated:` line naming `--claude-desktop` and `--vscode-claude-code`; a run with those explicit flags, or one that routes neither app, writes none; routing outcomes equal today's.

- Register `CLAUDE_OTLP_APP_ROUTING_DEPRECATION` (`old: 'codemie proxy connect --claude-otlp routing Claude Desktop and the VS Code extension'`, `replacement: '--claude-desktop / --vscode-claude-code'`) and call `deprecate()` once after `resolveClaudeRoutes` / `dropDeclinedClaudeRoutes` (`px/connect-orchestrator.ts:1138,1272`) when the final plan routes a member not set by `explicitRoutes`. Remove no route code or text.

## Task 10: Real-session verification in an isolated home (AC19)

Test-first: no — a recorded run, not code. With `HOME`, `CODEMIE_HOME` and `CLAUDE_CONFIG_DIR` pointed at a fresh temp directory and the branch build run as `node <repo>/bin/codemie.js`, show AC1 (lines for queued sessions, `--json` `sessions`), AC2 (time after an accepted batch, kept after session end), AC12 (notice on `connect --claude-otlp`) and AC14 (unattended `resend`); write commands and output to `<task_dir>/ac19-evidence.local.md`. Never touch the real `~/.claude/settings.json` or `~/.codemie`, stop no running daemon, install nothing globally. Every step that needs the user's sign-in is listed in that file under "Gaps for 3c" as a question, not attempted.

---

negative-constraints: every Non-goal and "does not / never / without" clause of the spec was matched to the Global Constraints above or to the task that honours it (Task 1: discard and no-request paths never set the time; Task 5: no lines in `proxy status`; Task 6: `--yes` does not bypass, no check when the destination is kept, no reorder ahead of the leave; Task 7: no new `backgroundDestination` reader, releases only shown ids; Task 8: destination and consent stay; Task 9: no route removed). No task violates one.
