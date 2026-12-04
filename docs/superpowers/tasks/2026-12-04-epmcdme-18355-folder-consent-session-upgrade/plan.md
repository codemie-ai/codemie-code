# An open session keeps its folder consent (EPMCDME-18355) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The re-check of a running session's frozen consent holds for a folder consent that is still stored, and a consent that cannot be told stops no session.

**Architecture:** The rule changes once, in `consentStatus`; the `proxyProject` condition moves from `scopeMatches` into the filter of `lookupConsent`, so a new session gets its consent as before. The consumers change only in what they do with `unknown`: each takes the "not now" outcome it already has. `consentHolds` goes with its last reader.

**Tech Stack:** TypeScript, vitest, real store files under a temporary `CODEMIE_HOME`.

**Spec:** `docs/superpowers/tasks/2026-12-04-epmcdme-18355-folder-consent-session-upgrade/spec.md`. Its verdict table and its `unknown` table are the contract: read both before a task.

Paths: `ev/` = `src/agents/core/evidence/`, `spool/` = `src/providers/plugins/sso/proxy/plugins/otlp-spool/`, `proxy/` = `src/cli/commands/proxy/`. Line numbers are those of the branch base. Commit per task using the repository's existing convention. Every test-first task is red-green: after the tests step run the task's test files (`npx vitest run --maxWorkers=2 <files>`) and see the assertion of its `Test-first` line fail; after the implement step run them again and see all pass.

## Global Constraints

- `lookupConsent` / `resolveConsent` answer as today for every input. `consentToCheck` and the code of `src/agents/core/session/legacy-metrics-gate.ts` are not edited (comment `:70` only).
- `unknown` writes no marker, queues no notice, deletes nothing; an unreadable input is never `holds`.
- No new stop reason, notice, notice text, hold reason, retention or backoff. No stopped session resumes, no stop marker is cleared.
- Nothing writes or migrates `work-consent.json` or `project-consent.json`. `package.json`, `tests/e2e/subscription-analytics/drive.mjs`, the wire and the folder-to-project comparison `ev/session-scope.ts:43` stay as they are.
- Tests use only vitest, real store files, `ev/__tests__/work-consent-seed.ts` and `writeAnswer`. A folder reference is frozen the way an older CLI froze it: `resolveConsent` of a non-proxy scope that names the entry's project, in the entry's folder. "Garbage store" = `work-consent.json` overwritten with text that is not JSON.
- Comments and docs say what holds now: no history, no ticket or decision numbers, no references from code to docs.

## Review Focus

1. No answer, an all-folders entry stored, a project name that is not Latin-1, another project's folder reference: that entry gives the project no consent, so `unknown`, not `holds` (Task 1).
2. Under a "yes", a folder entry of another owner or another environment: `revoked` (Task 1).
3. `work-consent.json` deleted (missing, not unreadable) with a folder reference frozen: `revoked`, with and without a "yes" (Task 1).
4. A frozen reference checked with no folder: `folder_changed` as today, decided before any consent read, a garbage store included (Task 2).
5. A session stopped earlier whose reference holds again: still refused, its marker untouched (Task 3).

---

### Task 1: The re-check rule in the consent store

**Files:** Modify `ev/consent-store.ts:12-22, 53-58, 110-120, 147-149, 168-195` · Test `ev/__tests__/consent-store.test.ts`

**Interfaces:** Produces `consentStatus(ref, scope, cwd?)`, same signature, verdicts of the spec table. `consentHolds` stays until Task 3.

Test-first: yes — for a proxy scope with no answer, a folder reference of that scope's own project is `holds` inside its folder (today `revoked`).

- [ ] **Step 1: Tests.** Turn every `consentHolds` assertion (`:89-308`) into `consentStatus`: `true` is `'holds'`, `false` is `'revoked'`, except `:118` `'unknown'` (the store is unreadable there) and `:308` `'holds'`; `:306` stays; retitle `:303`. At `:372-374` the folder reference holds under the "yes", `'0'.repeat(16)` stays `revoked`. New cases, `proxy` = a scope with `proxyProject: true`:
  - no answer, own project: `holds` in the folder, below it and with no `cwd`; `revoked` outside it and after `disconnectFolder`;
  - under a "yes": the folder reference `holds` for the own project, another project, another folder, no `cwd`, proxy and non-proxy scope; `revoked` once the entry is removed, and after a "no";
  - no answer, another project's folder reference: an all-folders entry stored, `holds` in any folder and with no `cwd`; that entry removed, `unknown` likewise, then `holds` after a "yes" and `revoked` after a "no"; in a second sequence `unknown`, then `revoked` once the folder entry is removed;
  - upgrade sequence: entry seeded, reference frozen; `lookupConsent(proxy, folder)` is `{ kind: 'none' }` while `consentStatus(ref, proxy, folder)` is `holds` (a resumed session re-checks the reference its record kept); after a "yes", `holds` in any folder;
  - garbage store, a folder reference, with and without a "yes": `unknown`; both files byte-identical after the reads (extend `:404`);
  - Review Focus 1-3.
- [ ] **Step 2: Implement.**
  - `scopeMatches`: drop `s.proxyProject !== true &&`. `lookupConsent` filter (`:148`): add `(e.all_folders === true || scope.proxyProject !== true)`.
  - `consentStatus`, after the store is loaded (`:176-183` stay): `mine` = the entries of the scope's owner and environment; `entry` = the one in `mine` whose `consentRef` is `ref`; none: `revoked`. An all-folders `entry`: `scopeMatches(entry, scope)` ? `holds` : `revoked`. A folder `entry` under a "yes": `holds`. A folder `entry` with no answer, in this order: an all-folders entry in `mine` that `scopeMatches` the scope: `holds`; `sameProject(entry.project, scope.project)`: `holds` when `cwd` is undefined or `coversFolder`, else `revoked`; otherwise `unknown`.
  - Rewrite the four comments (`:12-22`, `:53-58`, `:110-114`, `:168-173`); `:53-58` says the flag decides the new-session lookup alone.
  - Also green: `src/agents/core/session/__tests__/legacy-metrics-gate.test.ts`, `spool/__tests__/publication-wire.test.ts`.

### Task 2: `scopeViolation` waits on `unknown`; hooks and replay stop nothing

**Files:** Modify `ev/session-scope.ts:2, 32-52` · `src/agents/plugins/claude-code-otlp/claude-code-otlp.plugin.ts:233-237, 284-286, 301-310, 326-334` · `src/agents/plugins/copilot-cli-otlp/copilot-cli-otlp.plugin.ts:126-129, 161-168` · `spool/owner-pending-replay.ts:124-138` · Test `ev/__tests__/session-scope.test.ts`, `src/agents/plugins/claude-code-otlp/__tests__/claude-code-otlp.transitions.test.ts`, `src/agents/plugins/copilot-cli-otlp/__tests__/copilot-cli-otlp.funding.test.ts`, `spool/__tests__/owner-pending-scope.test.ts`

**Interfaces:** Consumes Task 1's `consentStatus`. Produces, in `ev/session-scope.ts`:

```ts
/** `unknown`: the consent cannot be told now. Not a stop: the caller sends nothing and writes no marker. */
export type ScopeVerdict = StopReason | 'unknown' | undefined;
export async function scopeViolation(record: EvidenceRecord, facts: ScopeFacts): Promise<ScopeVerdict>
```

Test-first: yes — with a garbage store and a folder reference under a "yes", `scopeViolation` answers `'unknown'` (today `consent_revoked`) and no path leaves a stop marker.

- [ ] **Step 1: Tests.** Every real-store case uses a record with `po: 'p'` and a folder reference of its own project.
  - `session-scope.test.ts`: mock `consentStatus` in place of `consentHolds`, passing through to the real one by default (the pattern of `src/agents/core/session/__tests__/legacy-metrics-gate.test.ts:13-22`); `:31` answers `cwd === undefined ? 'holds' : 'revoked'`, `:37` `'holds'`; retitle `:36`. Mocked: first read `unknown` gives `'unknown'`; first `revoked` and second `unknown` gives `'unknown'`; both `revoked` gives `consent_revoked`. Real store: no answer, `undefined` inside the folder and `folder_changed` outside it; garbage store under a "yes", `'unknown'`; Review Focus 4.
  - Claude Code: "yes" stored, garbage store: `t.gate(hook(...))` and `recordGate` (`:224`) answer `'stop'`, `isStopped` is false, the names in `evidenceFiles()` are the same before and after; store restored: `'continue'`.
  - Copilot CLI: the same record seeded before the hook: `spooled` stays empty, `isStopped` is false.
  - Replay: `m.existing({ po: 'p', consent_ref })`, `m.hold(1, 'work')`, garbage store under a "yes": after `m.run()` `isStopped` is false, `queued()` is 1, `hooksBytes()` is 0; store restored, `m.run()`: `queued()` is 0, bytes above 0.
- [ ] **Step 2: Implement.**
  - `scopeViolation` (`:46` stays): read `consentStatus(ref, scope, facts.cwd)`; `unknown` returns `'unknown'`; `revoked` reads again with no `cwd`: `unknown` returns `'unknown'`, `holds` returns `folder_changed`, else `consent_revoked`.
  - Claude Code: `recordViolation` returns `ScopeVerdict`, and unreadable preferences return the same `'unknown'` (it replaces `'unreadable'` at `:285`, `:302-304`, `:328`): one branch for what cannot be told.
  - Copilot CLI (`:166`): `if (violation === 'unknown') return 'stop';` before `writeStop`.
  - Replay (`:132`): `if (violation === 'unknown') return false;` before the stop branch.
  - Comments: `ev/session-scope.ts:32-38`, the plugin doc comments named under Files, `spool/owner-pending-replay.ts:124-125`.

### Task 3: `sendGuard` refuses without a stop; `consentHolds` removed; the legacy gate pinned

**Files:** Modify `spool/evidence-send.ts:9, 34-39, 59-62` · `ev/consent-store.ts` (delete `consentHolds`) · `src/agents/core/session/legacy-metrics-gate.ts:70` (comment) · Test `spool/__tests__/publication-wire.test.ts`, `spool/__tests__/forwarder-contract.test.ts:23, 81, 123, 329`, `src/agents/core/session/__tests__/legacy-metrics-gate.test.ts`, `ev/__tests__/consent-store.test.ts` (import)

**Interfaces:** Consumes `consentStatus`. `sendGuard(key, record): Promise<boolean>` keeps its signature.

Test-first: yes — with a garbage store and a folder reference under a "yes", `sendGuard` is `false` and `isStopped(key)` stays false (today a `consent_revoked` marker is written).

- [ ] **Step 1: Tests.**
  - `publication-wire.test.ts`, records with `po: 'p'`: a folder reference of the own project, no answer: `true`, not stopped; garbage store under a "yes": `false`, not stopped, and `true` once restored; a readable store, another project's folder reference, no answer: `false`, not stopped, then `true` after a "yes", then `false` and stopped after a "no"; Review Focus 5 (`writeStop(key, 'consent_revoked', …)` first).
  - `forwarder-contract.test.ts`: mock `consentStatus` alone, `'holds'` at `:123`, `'revoked'` at `:329`.
  - `legacy-metrics-gate.test.ts`, beside `:263-270`: a session built by hand with `analyticsProject: 'proxy-p'`, `analyticsProjectOrigin: 'proxy'` and `legacyMetricsConsent` holding the folder reference, its record `stamp('proxy-p', true)`: `align(s)` keeps `legacyMetricsConsent.ref`, and after `accept(NATIVE_ID, 'proxy-p')` the verdict is `{ publish: true }`. Garbage store under a "yes": `UNAVAILABLE`, and `markerState` of the session's key is not `'stop'`.
- [ ] **Step 2: Implement.** `sendGuard`: read `consentStatus(record.consent_ref, scopeOf(record))`; `unknown` returns `false` with no stop, `revoked` writes the stop as today. Delete `consentHolds` and its import in `consent-store.test.ts`; no `consentHolds` is left under `src/`. Rewrite the comments `spool/evidence-send.ts:34-39` and `legacy-metrics-gate.ts:70`.

### Task 4: The lines the CLI prints

**Files:** Modify `proxy/analytics-project-report.ts:269-277, 321` · `proxy/connect-consent.ts:120` · `proxy/analytics-consent-command.ts:117` · Test `proxy/__tests__/index.test.ts:1874-1883`, `proxy/__tests__/analytics-project-report.test.ts:151`, `proxy/__tests__/doctor-compose.test.ts:318`, `proxy/__tests__/connect-consent.test.ts:81`

Test-first: yes — the three report tests expect a line that contains `folder consents no longer cover it for new sessions, which wait for consent`, and `connect-consent.test.ts:81` expects the new line.

- [ ] **Step 1: Tests.** Change the four assertions and the three report test titles.
- [ ] **Step 2: Implement.** Exact copy:
  - `:321`: `Consent for project ${project}: not answered; folder consents no longer cover it for new sessions, which wait for consent`
  - `connect-consent.ts:120`: `✓ Analytics from personal Claude subscriptions will be sent for this project, in every folder.`
  - `analytics-consent-command.ts:117`: `✓ Consent recorded for project ${project}.`
  - The doc comment `:269-277` says the same as `:321`.

### Task 5: Docs and the remaining comment

**Files:** Modify `src/agents/core/session/types.ts:196-199` · `docs/ARCHITECTURE-OTLP-PLUGIN.md:117, 303, 304` · `docs/PROXY-AND-ANALYTICS.md:103, 107` · `docs/COMMANDS.md:1998` · `CHANGELOG.md:26`

Test-first: no — text only.

- [ ] **Step 1:** Each line states the rule as it holds: a new session of the proxy profile's project gets its consent from the project's answer or the all-folders agreement, never from a folder consent (`ARCHITECTURE-OTLP-PLUGIN.md:304`: the flag decides that lookup alone); an open session keeps a folder consent that is still stored, as the spec table reads; a "no" or the removal of the folder consent stops it; a consent that cannot be told stops nothing and sends nothing (`:303`). `CHANGELOG.md:26`: amend the `[Unreleased]` consent entry, no new entry.
