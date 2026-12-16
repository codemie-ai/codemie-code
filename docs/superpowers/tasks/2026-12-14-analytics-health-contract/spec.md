# Spec: analytics-health contract (`codemie analytics health --json`)

**Story**: `story.md` (Approved) · **Size**: L · **Analysis**: `technical-analysis.md`

## Intent

Other programs, starting with the sdlc-factory floor band in another repo, need one fast, versioned answer with no secrets in it: are this session's analytics being delivered? codemie-code does the grading once. Consumers only map the level to a colour, so the band and `codemie doctor` never disagree.

## Approach

Add a new subcommand, `codemie analytics health --json`. It sits next to `codemie analytics sync` and covers OTEL and local mode equally. It composes signals that already exist and never throw. It makes no new decision about OTEL health:

- **Composer inputs**: the health composer takes `{collection, env, cwd, sessionId, connector}` as parameters. Only the commander action fills them: `collection` from `resolveCollection()` (`resolve.ts:24`, unchanged; it reads `process.env` itself), `env = process.env`, `cwd = process.cwd()`, `sessionId = env.CODEMIE_SESSION_ID` and `connector = env.CODEMIE_AGENT` (both exported at `BaseAgentAdapter.ts:736-737`). A later `--session` would therefore be a CLI option only.
- **Which session**: project exclusion and consent come from `cwd`. When `sessionId` is set the answer is `scope: session`. Without it the answer falls back to the folder plus the machine collection and says `scope: machine`. A held state is derived from the project's consent for `cwd` and the session's funding route, for session-proxy launches only: personal-subscription sessions are routed through the session proxy, so any other launch is never held (decided at code review, CR-008). Assumption for the plan: the per-session stop markers are keyed by `recordKey(api, ownerHash(email), sessionId)` (`record-store.ts:84`, built as in `evidence/stamp.ts:234`), with the owner from `CODEMIE_SESSION_ANALYTICS_OWNER`. If that key uses the agent's native session id instead, which the command cannot see, markers are skipped and only the consent-store answer stands.
- **Mode (root fix)**: `AnalyticsCollection` gets `kind: 'backend' | 'local'` (`backend.ts`, `local.ts`; `isLocalCollection` reads it instead of WeakSet membership, `local.ts:27-31`). `resolveCollection`'s result gets `launch: 'session-proxy' | 'none' | null`. One table in `resolve.ts` maps kind plus launch to the contract's `mode`, and doctor, `proxy status` and this command all read it. Probe per launch source:
  - `session-proxy`: `mode: otel`. Liveness probes `/health` at `CODEMIE_SESSION_ANALYTICS_URL`. Delivery is judged from the shared spool. That per-launch traffic reaches this spool is not verified; if the plan finds it does not, delivery is `unknown` with reason `unchecked`.
  - `none` (`CODEMIE_SESSION_ANALYTICS_OFF=jwt`): `mode: none`, `state: not-collected`.
  - `null` with a backend kind: `mode: otel`. Liveness probes the background daemon and delivery reads its spool.
  - `null` with a local kind: `mode: local`, local-sync signals.
- **Graders (root fix)**: extract `gradeLiveness(state)` from `contactDaemon` (`compose.ts:156-208`). It uses the shallow check only, and a foreign or missing pid is error. Extract `gradeDelivery(health)` from `verdict()` (`delivery-sections.ts:134-151`). Both return `{level, reason, fix?}` in the contract's vocabulary, and doctor renders from them, mapping `unknown` to `info` only when it draws. `verdict()` gets its first direct test.
- **Local sync per target**: a new `analytics/sync/grade.ts` sits next to `parseLastRun` (`status.ts:116`). It takes data, `{lastRun, now, period, firstDue}` per target and `{settings, jobState, keptPresence}` for the job, with `period` from the sync settings and a named 1 h `grace`. The refused-uninstall presence moves out of `printNotInstalled` (`status.ts:205-218`) into a function that returns data. Three places use the grader: this command, doctor's `jobRows`/`deliveryRows` (`local-lines.ts:128,171`) and the `analytics sync status` text (`status.ts:225`).
- **Deadline**: about 7 s overall, above the 1.5 s shallow check plus the 5 s owner probe. At the deadline the command prints, flushes stdout and exits. Scheduler `exec` calls on this path get a timeout below the deadline, as `windows.ts:114` already does.

Approaches ruled out: adding JSON to `codemie doctor` (it would make doctor's whole report a contract), placing the command under `codemie proxy analytics` (local mode is not proxy-owned), and copying doctor's grading rules into the command (the copies would drift).

## Contract shape (new)

```json
{
  "schema": 1,
  "scope": "session | machine",
  "mode": "otel | local | none",
  "state": "collected | not-collected | held",
  "level": "ok | warn | error | unknown",
  "reason": "<reason>",
  "fix": { "text": "<display text>", "command": "<codemie command>?" },
  "signals": [
    { "signal": "proxy | otel-delivery | local-sync", "target": "webhook | git?",
      "level": "ok | warn | error | unknown", "reason": "<reason>", "fix": { "text": "…", "command": "…?" } }
  ]
}
```

`fix` is optional everywhere. The top-level `level` is the worst signal level, ordered error > warn > unknown > ok. The list carries only the signals that apply to `mode`. `not-collected` carries no signals and no error level; a gate fault (corrupt preferences or scope, unresolved allowlist) is `not-collected`, level warn, reason `other` (decided at code review, CR-007). `held` lists its mode's signals, and its level is the worse of `warn` and theirs. In `held`, `reason` is the hold reason and `fix` is the consent fix.

**Closed vocabulary**: `reason` is a closed union per signal, exported with the schema. The serialiser writes any other value as `other`.
- top level: `ok`, `collection_disabled`, `project_excluded`, `hooks_not_installed`, `not_configured`, `work_consent_required`, or the worst signal's reason
- `proxy`: `ok`, `down`, `unauthorized`, `upstream_error`, `foreign_process`, `outdated`, `watcher_unhealthy`, `unchecked`, `timeout`, `other`
- `otel-delivery`: `ok`, the six `DeliveryReason` codes (`delivery-health.ts:13-19`), `unchecked`, `timeout`, `other`
- `local-sync`: `ok`, `skipped`, `stale`, `not_run_yet`, `failed`, `not_installed`, `disabled`, `refused`, `unchecked`, `timeout`, `other`

`fix` comes only from a fixed table keyed by reason. `text` is display text that is never run. `command` is a literal `codemie …` command from the table, never built from runtime data such as `storedLoginUrl` or backend text. The work-consent fix is one exported `WORK_CONSENT_FIX` constant in `session-state.ts`, and `HOLD_REASONS` (`delivery-sections.ts:48`) imports it too.

## Acceptance Criteria

- AC1: Asked for machine-readable output in a codemie-managed session, the command answers with one result carrying a schema version, the mode codemie resolved for that session (OTEL, local, not collected), and per signal (proxy liveness, OTEL delivery, local sync per target) a level ok / warn / error / unknown, a short reason word and, where one exists, the fix command. (story AC1)
- AC2: In OTEL mode, healthy delivery with the proxy up is ok. Unhealthy grades as doctor does today (error with a local fix, warn without). Unknown stays unknown. (story AC2)
- AC3: In local mode, a target is ok while its last sent run, or its last run that found no sessions in its window, is at most `period` (24 h) + 1 h grace old. These are warn: any other skipped last run, an older last run (`stale`), and no recorded run past the target's first scheduled time. Before that first scheduled time a target with no run is `unknown`, reason `not_run_yet`.
- AC4: In local mode, these are error: a failed last run of any target (including a partial send, `fail export … (sent …)`), and a sync job the OS definitely reports as not installed, removed, disabled or refused (confirmed with `exists()`). This includes a machine set to the local folder with no sync settings (parent D12). A job the OS could not be asked about (exec threw, timed out, no bus or permission) is `unknown`, reason `unchecked`. `codemie doctor` and `codemie analytics sync status` show the same level per target.
- AC5: When collection is off on purpose for this session (disabled, project excluded, hooks not installed) or nothing is configured, the result says not collected with the reason and no error level. (story AC5)
- AC6: A session billed to a personal Claude subscription whose project has not consented is held, level warn, with the consent command. (story AC6)
- AC7: For any input, the output never contains the gateway key, the per-launch intake key, a webhook URL, credentials, an unredacted git remote, or free text from the backend. A test feeds backend detail, an unknown hold code and a URL-bearing command through every signal and asserts that every output value is in the closed vocabulary or the fix table.
- AC8: A slow upstream check or an unreadable spool still gets an answer within about 7 s overall. Any signal unfinished by then is `unknown` with reason `timeout`. The command flushes, exits 0 whenever it prints a result, and never shows a stack trace.
- AC9: The shape and its vocabulary are documented as a stable contract in `docs/` (linked from `docs/PROXY-AND-ANALYTICS.md` and `docs/ANALYTICS-SYNC.md`). The `--help` of `proxy status --json`, `proxy analytics status --json` and `proxy doctor --json` points to it. The document states the evolution rules:
  - Adding a value or a field keeps `schema`.
  - Consumers ignore unknown fields, treat an unknown `signal`, `target` or `reason` as opaque, and treat an unknown `level` as `unknown`.
  - `schema` changes only when an existing field's meaning changes.

## Non-goals

- Any floor or band change. (story NG1)
- Changing how OTEL delivery health or its six reasons are decided, including the 5 s `/v1/user` probe. (story NG2)
- Fixing delivery automatically. (story NG3)
- A JSON output for `analytics sync status` or a `--session` flag.

## Decisions

- D1: Grading lives in codemie-code; consumers only map level to colour — user (parent D10)
- D2: Local mode is graded by the last run per target and its age against the schedule — user (parent D2)
- D3: A failed local sync run and a missing sync job are both error — user (parent D12)
- D4: Off on purpose / not configured → not collected; personal-subscription session without consent → held (warn) — user (parent D11)
- D5: The session's mode is the one codemie resolves; consumers never work it out — proposed by PO: parent D7
- The command is `codemie analytics health --json` over a proxy subcommand or doctor JSON — product-owner stand-in
- The session comes from the inherited environment and current directory, with a `scope: session | machine` field that shows a fallback, over a `--session` flag — user, answers AR-1
- Stale means more than 24 h + 1 h grace since the last sent run over tolerating one missed day (48 h) — product-owner stand-in
- The contract has an `unknown` level while doctor keeps rendering it as `info`, over adding `unknown` to doctor
- The overall level is the worst signal (error > warn > unknown > ok) over a separate overall rule
- Only mode-relevant signals are listed over listing the other mode's signals as unknown
- `reason` is a closed vocabulary per signal with unknown values written as `other`, over free reason words
- `fix` is `{text, command?}` from a fixed reason table over strings built at runtime
- `mode` (otel | local | none) is split from `state` (collected | not-collected | held) over one mixed `mode` field
- A held session lists its mode's signals over hiding them behind the consent fix
- The collection carries `kind` and the resolver carries `launch`, mapped by one table in `resolve.ts`, over a fourth mode guess in the command
- Liveness and delivery are graded by extracted `gradeLiveness` / `gradeDelivery` that doctor renders from, over copying doctor's rules
- One ~7 s overall deadline reporting `timeout` that covers the owner probe, over 3 s with some logins reading unknown
- Exit 0 whenever a result prints over encoding the level in the exit code
- A disabled job is error over warn
- A job the OS could not be queried about is unknown `unchecked` over error
- No recorded run is unknown `not_run_yet` before the first scheduled time and warn after it, over warn from install
- A local-folder machine with no sync settings is error `not_installed` (parent D12) over not collected
- The connector graded is `CODEMIE_AGENT` at session scope, and at machine scope not collected only when no connected connector collects for the folder, over grading every connector at both scopes
- `analytics sync status` gains per-target levels in its text and no JSON over a second machine output

## Constraints and risks

- Regrading a failed run to error makes `codemie doctor` exit 1 for those local-mode users (`doctor/checks/ProxyCheck.ts:27`). The tests `local-lines.test.ts:165`, `doctor-compose.test.ts:454` and `analytics-command.test.ts:289` change with it.
- `collection_disabled` / `scope_excluded` have no fix command string today. The plan either adds one or leaves `fix` absent (AC1 says "where one exists").
- "Refused by the OS" is observable only on the not-installed path (`status.ts:205`). Assumption: that path's `present|absent|unknown` presence result is enough to detect it.
- Whether the floor host's process runner passes Claude Code's environment to a spawned command is checked in the floor repo. The sibling story verifies that it receives `scope: session`.
- The `kind`/`launch` change touches `backend.ts`, `local.ts`, `resolve.ts` and `resolve.test.ts:153-165`. Extracting the graders touches `delivery-sections.ts`, `compose.ts` and their tests.
