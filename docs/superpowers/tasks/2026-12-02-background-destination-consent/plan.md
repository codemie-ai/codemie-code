# Background destination by value + per-project consent — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development or superpowers:executing-plans, task by task.

**Goal:** `proxy connect` saves one background destination by value and one consent answer per project + environment + owner; every reader uses them.
**Architecture:** Two new user-local JSON records (destination, consent answers), each with one writer module; existing readers switch to them; the consent rule lives inside `consent-store.ts` lookups. `proxy-connection.json` and `work-consent.json` keep their shape.
**Spec:** `./spec.md` (ACs referenced below). Research: `./technical-analysis.md`.
Paths under `src/`; `proxy/` = `cli/commands/proxy/`, `collection/` = `cli/commands/shared/analytics-collection/`, `evidence/` = `agents/core/evidence/`, `spool/` = `providers/plugins/sso/proxy/plugins/otlp-spool/`.

## Global Constraints

- Commit per task using the repository's existing convention; `git add` every new file (tests included) so no task leaves untracked files.
- No released flag or command removed; `cli/deprecation.ts` and `utils/tips-validator.ts` are not modified.
- No credentials, intake URL, key or daemon-start values in the stored destination. No change to session-proxy behavior, spool layout, or `work-consent.json` at upgrade.
- Both new records: tmp + rename (`atomicReplace`, `evidence/record-store.ts`) under `acquirePidLock`, as `evidence/consent-store.ts:104-107,197-205`; paths via `getCodemiePath`.
- Hook-path modules never import `connect-orchestrator` (static or transitive).
- Plain notices reuse `proxy/session-analytics-notice.ts:11-18` (stderr, silent in hooks).

## Review Focus

- An unreadable or unknown-version new record: destination → readers hold (`null`), never the recorded-profile fallback; connect refuses to overwrite and names the file; consent → `unknown` (no send), never a yes. Tests in Tasks 1, 5.
- Owner/environment compared canonically (`apiIdentity`, `ownerHash`), never raw strings. Task 2.
- A project name differing only by case/whitespace is the same key. Task 5.
- Connect declined at the change confirmation leaves destination, daemon and settings untouched. Task 4.
- A stopped session that writes again after its data was deleted is deleted again on the next tick. Task 7.

---

## Task 1: Stored destination record

Test-first: yes — `collection/__tests__/stored-destination.test.ts`: write then read round-trips; a missing file reads `none`; a corrupt or `version: 2` file reads `unreadable` and `writeStoredDestination` throws `ConfigurationError` without changing it; the written JSON has exactly `version: 1` plus the keys below.

- Create `collection/stored-destination.ts` (imports only fs, paths, pid-lock, `atomicReplace`, errors). File `getCodemiePath('background-destination.json')`, mode 0600.

```ts
export interface StoredDestination { project: string; environmentUrl: string; owner: string; loginUrl: string; savedAt: number }
export type StoredDestinationRead = { kind: 'stored'; value: StoredDestination } | { kind: 'none' } | { kind: 'unreadable' };
export function readStoredDestination(): Promise<StoredDestinationRead>;
export function writeStoredDestination(value: Omit<StoredDestination, 'savedAt'>): Promise<void>; // only caller: proxy connect
export function sameDestination(a: StoredDestination, b: Omit<StoredDestination, 'savedAt'>): boolean; // project case-insensitive, apiIdentity(env), ownerHash(owner)
```

`loginUrl` is the login-store address (the profile's `codeMieUrl`, else `baseUrl`), the pointer of AR-1.

## Task 2: Hook path reads the stored destination

Test-first: yes — `collection/__tests__/destination.test.ts`: with a stored destination, `backgroundDestination()` returns its values after the profile is edited/deleted and from another cwd; with a record and none stored it returns the recorded profile's (today's result); with neither it returns `null` (no cwd lookup). `agents/core/__tests__/hook-credentials.test.ts`: login at `loginUrl` with another API identity or another owner → `null`. `evidence/__tests__/stamp.test.ts`: a background destination with no usable login returns the pending hold; a session-proxy destination is unchanged (AC13).

- `collection/destination.ts:75-97`: stored value first; `unreadable` → `null`; `none` → existing recorded-profile path only when `readConnectionRecord()` exists.
- `agents/core/hook-credentials.ts:42-48`: for a stored destination, get the login at `loginUrl` and accept it only by the checks of `credentialsOfDestination` (`:65-90`, generalised to `background`); `urlsOfRecordedProfile` (`:97-106`) stays for record-without-destination only.
- `agents/core/event-fields/identity-fields.ts:110-129` step 2: project from the stored value first.
- `evidence/stamp.ts:115-129,194-201`: `pendingForDestination` also holds for a `background` destination and for "neither record nor destination".
- `proxy/cold-start-target.ts:50-54`: drop the `cwd` kind from `afterState`/`ColdStartTarget`; fix its consumers (`hook-credentials.ts:98`, `otlp-cold-start.ts:236`, `analytics-project-report.ts:38`) and delete `loadWorkingDirectoryProfile` if unused.

## Task 3: Daemon and CLI readers use the stored destination

Test-first: yes — `proxy/__tests__/connect-orchestrator.test.ts`: with destination X stored, `ensureDaemon` for profile Y spawns with X's `project`/`syncApiUrl`/`syncCodeMieUrl` and `daemonMatchesRequest` does not restart when the profile's own project differs. `proxy/__tests__/start.test.ts` + `restart` test: `--profile other` writes no destination and spawns with X's analytics values (AC1). `telemetry/runtime/cowork/__tests__`: producer project = stored project; disabled or excluded folder emits nothing (AC14).

- New `collection/daemon-analytics.ts`: `daemonAnalyticsOf(config, override?: Omit<StoredDestination, 'savedAt'>): Promise<{ project?: string; syncApiUrl?: string; syncCodeMieUrl?: string }>` — the `override` when given (connect only, Task 4), else the stored destination, else the profile's values. Use it in the four spawn paths (`connect-orchestrator.ts:687-699`, `buildRequestedConfig :709-724`, `proxy/start.ts:51-75,111-115`, `proxy/restart.ts`, `otlp-cold-start.ts:67-78`) and in `daemonMatchesRequest :322-333`; `ensureDaemon` and `buildRequestedConfig` take the same optional `destination` parameter and pass it through.
- The daemon's forwarding login (`spool/spool-walk.ts:14-27`): send nothing when the login's API identity/owner differ from the stored destination (same check as Task 2, one shared function).
- Cowork producer project lookup, `proxy/analytics-resend-command.ts:59-64` (`signedInSegment`): read `backgroundDestination()`.

## Task 4: Connect chooses, confirms and saves the destination

Test-first: yes — `proxy/__tests__/connect-destination.test.ts` (AC2-AC5, AC12, AC18): no record + two SSO profiles prompts, one does not; record without destination saves the record's profile, no prompt; stored + no `--profile` writes nothing and prints nothing; `--profile` to a different destination shows old/new, decline changes nothing, `--yes` replaces with one line, environment/login change adds the "queued data held up to 24 hours, then dropped" sentence; with X stored and a confirmed change to Y the daemon is spawned with Y's `project`/`syncApiUrl`/`syncCodeMieUrl`, not X's; profile without project throws `ConfigurationError` naming the fix, nothing written; `--yes` without `--profile` and nothing stored saves the active profile and calls `deprecate`. `utils/__tests__/tips-validator.test.ts`: `codemie proxy connect --claude-otlp --yes --profile work` validates ok and `retiredFlags` is unchanged.

- Create `proxy/connect-destination.ts`: `resolveConnectDestination(opts: { profile?: string; yes: boolean }): Promise<{ config; destination: Omit<StoredDestination,'savedAt'>; changed: boolean }>` implementing spec "Choosing it"; prompt via inquirer `list` (pattern `proxy/prompts/analytics-confirmation.ts:99`). Call it from `connectTargets` in place of `resolveSsoProxyConfig` (`connect-orchestrator.ts:1231`); `connectTargets` passes the resolved `destination` to `ensureDaemon`/`buildRequestedConfig` (`:1326-1327`) as the override of `daemonAnalyticsOf`'s stored read (Task 3's optional parameter), so the daemon comes up on the new destination; write the destination where the connection record is written (`:1407-1414`), before consent.
- Registry entry in `proxy/index.ts` via `registerDeprecation` (option stays visible): `{ kind: 'deprecated', old: 'codemie proxy connect --yes without --profile', replacement: 'codemie proxy connect --yes --profile <name>' }`. The word `without` makes both matcher forms (`tips-validator.ts:56-83`) miss every real command line, and both flags are still offered, so nothing is flagged or retired.
- `CHANGELOG.md`: row in the deprecation table (`:138-157`, first cell = `old` verbatim) and `[Unreleased]` lines for the stored destination and the stop on a missing project.

## Task 5: Consent answers record and lookup rule

Test-first: yes — `evidence/__tests__/project-consent.test.ts` + `consent-store.test.ts`: a stored `no` makes `lookupConsent` `none` and `consentStatus` `revoked` even with an all-folders entry; a `yes` returns a ref that changes on re-grant, and the old ref is `revoked`; no answer + `proxyProject` scope: all-folders entry `found`, folder-only entry `none`; no answer + non-proxy scope: as today (existing cases pass unedited except the proxyProject describe (consent-store.test.ts:289-312), rewritten to the new rule); another owner on the same project gets no answer; unreadable answers file → `unknown`; the written JSON has exactly `version: 1` plus an `answers` array of the keys below; `work-consent.json` bytes unchanged by any read.

- Create `evidence/project-consent.ts`, file `getCodemiePath('project-consent.json')`:

```ts
export interface ConsentAnswer { owner_hash: string; api_identity: string; project: string; answer: 'yes' | 'no'; id: string; answered_at: number }
export type AnswerKey = Pick<ConsentAnswer, 'owner_hash' | 'api_identity' | 'project'>;
export function readAnswer(key: AnswerKey): Promise<ConsentAnswer | 'none' | 'unreadable'>;
export function writeAnswer(key: AnswerKey, answer: 'yes' | 'no'): Promise<ConsentAnswer>; // new id on every yes
export function listAnswers(scope: Omit<AnswerKey, 'project'>): Promise<ConsentAnswer[] | 'unreadable'>;
export function answerRef(a: ConsentAnswer): string; // 16 hex, distinct domain from consentRef
```

- `evidence/consent-store.ts:132-184`: `lookupConsent`/`consentStatus` consult `readAnswer` first (signatures unchanged, no reader edited); in `scopeMatches :115-119` a `proxyProject` scope no longer matches folder entries. Update the header comment `:12-16` (plan note).

## Task 6: Connect consent flow, consent commands, notices

Test-first: yes — `proxy/__tests__/connect-consent.test.ts`, `analytics-consent-command.test.ts`, `connect-orchestrator.test.ts` (AC6, AC7, AC10, AC11, AC12): question asked only with no answer; decline writes `no`; next interactive connect does not ask, wires hooks, prints the "not reported for this project" line with the grant command; all-folders entry + no answer writes `yes` without asking (also under `--yes`); `--include-personal-subscriptions` with no answer writes `yes` for the destination in either scope, with a stored `no` writes nothing and prints the notice; `--yes` alone writes no answer; `grant`, `grant <path>`, `grant --all`, `grant --project <chosen>` write `yes`; `grant --project other` writes nothing and names the chosen project; `revoke`/`revoke <path>`/`revoke --all` write `no` and remove the entries they remove today; path/`--all` forms and `--scope project` print the plain notice.

- `proxy/claude-code-otlp-flow.ts:79-123`: take the answer key; ask iff `readAnswer` is `none` and no carry-over; drop `canAskWorkConsent` and the project-scope `resolveConsentProject` pre-check (`:96-98`).
- `proxy/connect-consent.ts:33-62`: `recordConnectConsent(key, answer)` writes the answer; replace `printEnableLaterHint` with the stored-no line; one grant command, `codemie proxy analytics consent grant`.
- `proxy/analytics-consent-command.ts:65-160`: key = `backgroundDestination()` (stored, else recorded profile; none → error naming `proxy connect`) + `currentEvidenceIdentity()`; `list` shows answers and old entries, an old all-folders entry marked "in effect" only while no answer exists.
- Reword `agents/plugins/claude-code-otlp/claude-code-otlp.notice.ts:12-14`, `proxy/analytics-resend-command.ts:50`; `CHANGELOG.md` `[Unreleased]`: per-project consent, disconnect rule. Confirm disconnect touches neither record (test).

## Task 7: A "no" stops and deletes held governed sessions

Test-first: yes — `spool/__tests__/consent-refusal.test.ts` (AC8): after a `no`, a held governed session (`funding_route` set) of that project/environment/owner gets stop `consent_revoked` and its spool files are gone; a later write is deleted on the next pass; a following `yes` does not release or restart it; a session-proxy segment session of the same project, another project's session and a work-funded session are byte-identical; no `dest-*` directory removed.

- Create `spool/consent-refusal.ts`: `applyRefusals(identity): Promise<number>` — walk root sessions and owner-pending, match evidence records to `no` answers, `writeStop` (`evidence-send.ts:60`) then `deleteSession` (`sweep.ts`) under `withSessionLock`. Call it from the tick (`spool/tick-processor.ts`, before hold release).
- CLI (`revoke`, connect decline): when `isDaemonAlive` is false, run `applyRefusals` under `withDaemonLock`; otherwise only record the answer.

## Task 8: Status, doctor and start say what is stored and what waits

Test-first: yes — `proxy/__tests__/analytics-project-report.test.ts` + doctor plan test (AC1, AC9, AC18): stored → "Analytics project: X (environment E)"; record only → "destination not saved yet — run codemie proxy connect"; neither → "run codemie proxy connect"; login not usable → held + `connect --profile` fix; governed sessions waiting for consent → count + grant command; running older daemon named (`isOlderDaemon`).

- `proxy/analytics-project-report.ts:35-62,108-133` (drop the `cwd` warning and rewrite `carriedConsents`), `proxy/doctor/backend-plan.ts:41-48`, `proxy/analytics-status.ts`, `proxy/start.ts` output.

## Task 9: Real-session verification (AC17)

Test-first: no — verification on real Claude Code sessions, no product code.

- Build locally (`npm run build`) and run `node bin/codemie.js` with a fresh `HOME` and `CLAUDE_CONFIG_DIR` under the scratch dir and a daemon port other than 4001, following slice 1's isolated-home recipe (`docs/superpowers/tasks/2026-12-01-session-proxy-analytics/`). Show AC1 (profile edit / other folder / `start --profile other` keep the destination), AC6 (asked once, `no` not re-asked), AC8 (held data deleted, session stopped), AC12 (disconnect then connect asks nothing). Save commands and outputs as `ac17-*.local.*` in this folder; a leg that cannot be shown goes in `ac17-gaps.local.md` with the reason. Record the p95 of `codemie hook --agent claude-code-otlp` on `PostToolUse` in the same isolated home, before (the branch point of this slice) and after, in `ac17-hook-p95.local.md`. Never touch the real `~/.claude/settings.json`, never stop a daemon this run did not start, no `npm i -g` / `npm link`.

---

negative-constraints: registry/matcher not extended (Task 4 entry form); no flag removed (Tasks 4, 6 keep every form); no credentials or daemon-start values stored (Task 1 keys); `work-consent.json` untouched at upgrade, changed only by revoke (Tasks 5, 6); no segment directory removed, session-proxy sessions untouched (Tasks 2, 7); a "no" is not a collection switch — enforced in lookups and the spool, not in `collection-policy.ts` (Tasks 5, 7); `connect` is the destination's only writer (Tasks 1, 3); no forget-destination command, no access check, no resend confirmation, no Desktop allowlist reader (absent by design).
