# Proxy-profile analytics project — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development or superpowers:executing-plans. Steps use `- [ ]`.

> **Superseded in part (PR #939 review).** The record marker shipped as `po: 'p'`, not `project_origin: 'proxy'`.
> Tasks 9 and 11: a folder consent for another project now covers proxy-project sessions (`ConsentScope.proxyProject`);
> the CLI lists such folders as information and prints no `consent grant --project` command. The report is shown only
> with an analytics connector connected. spec.md is the current description.

**Goal:** OTLP analytics sessions take their CodeMie project from the proxy profile's global record (spec.md), frozen in the session pin and record. The cwd chain stays as the fallback.

**Architecture:** One global-only rule `ConfigLoader.analyticsProjectOf(name)` plus one extracted target selector `coldStartTarget()` feed `resolveAnalyticsProject()` (pin → proxy → env/cwd). Its `origin` travels unchanged through pin → pending fields → record (`project_origin: 'proxy'`, local-only). The folder check, owner-pending replay, Cowork and the CLI read that value.

**Tech stack:** TypeScript ESM (`.js` imports, `@/` alias), Vitest (`vi.hoisted` + `vi.mock`, then `await import`).

## Global constraints
- `DaemonState.project`, `header-injection.plugin.ts:168` and launcher `CODEMIE_PROJECT` export stay unchanged (LLM attribution).
- No new `project_source` value. Proxy origin stamps `'profile'`. `project_origin` is never sent (`evidence-send.ts:76-92` untouched).
- A profile that exists only in a repo never yields an analytics project.
- Never-throw resolvers: return `undefined`/`''` and log with `logger.debug`.
- Commit per task using the repository's existing convention.

---

### Task 1: `ConfigLoader.analyticsProjectOf`
**Files:** Modify `src/utils/config.ts` (next to `resolveIdentityFor` `:483-537`). Test: `src/utils/__tests__/config-per-profile-identity.test.ts`.
**Produces:** `static async analyticsProjectOf(profileName: string | undefined): Promise<string | undefined>`

Test-first: yes — cases: global `own` → its project; `unowned` and `not-applicable` → `workspace.codeMieProject` of the global file; `none` → undefined; name missing from the global profiles → undefined (unlike `:486`, which gives shared); a repo-local profile of the same name with project epm-cdme is ignored (AC2, AC12, AC11).
- [ ] Write the failing cases and run them (FAIL: not a function).
- [ ] Implement it from `loadMultiProviderConfig()` only: look up `profiles[name]`, use `classifyGlobalProfile` + `globalProfileIdentity(record, state, pickIdentity(global.workspace)).codeMieProject`. Never read the local config. Return undefined for a blank name.
- [ ] Run the suite (PASS).

### Task 2: Extract `coldStartTarget()`
**Files:** Create `src/cli/commands/proxy/cold-start-target.ts`. Move `isRestartableState` there from `otlp-cold-start.ts:48` and re-export it from `otlp-cold-start.ts` so `start.ts:24` and `copilot-cli-otlp.plugin.ts:23` keep their imports. Modify `otlp-cold-start.ts:228-243` (`ensureOtlpProxy`) and `src/agents/core/hook-credentials.ts:45-54` (`urlsOfRecordedProfile`). Test: new `src/cli/commands/proxy/__tests__/cold-start-target.test.ts`. Guard suites: `hook-cold-start.test.ts`, `hook-credentials.test.ts`, `tests/integration/hook-proxy-cold-start-profile.test.ts`.
**Produces:**
```ts
export type ColdStartTarget =
  | { kind: 'state'; profile: string; state: RestartableState | DaemonState }
  | { kind: 'record'; profile: string }
  | { kind: 'cwd'; profile: string | undefined };
export async function coldStartTarget(cwd?: string): Promise<ColdStartTarget | undefined>; // undefined = local-mode daemon
```
Test-first: yes — a live non-local state → `state`. A dead restartable state → `state`. A dead non-restartable state with a record → `record`. No record → `cwd` with `getActiveProfileName(cwd)`. A `mode: 'local'` state → undefined (AC5).
- [ ] Write the failing tests (mock `daemon-manager.js` `readState`/`readConnectionRecord`/`isDaemonAlive`, and `ConfigLoader.getActiveProfileName`).
- [ ] Implement the selector. In `ensureOtlpProxy`, keep both adopt branches and switch on the target after them: `state` → `startFromState`, otherwise `coldStartOnRecord`. Keep the behaviour byte-equivalent. In `urlsOfRecordedProfile`, switch on the target: `record` → `resolveColdStartProfile(profile).config`, `cwd` → `loadWorkingDirectoryProfile()`, `state` → the state's URLs. Keep the lazy import.
- [ ] Run the new suite and the guard suites (PASS).

### Task 3: Pin carries `origin`
**Files:** Modify `src/agents/core/session-project-pin.ts`. Test: `src/agents/core/__tests__/session-project-pin.test.ts`.
**Produces:** `PinEntry { project; pinnedAt; origin?: 'proxy' }`. `readPinnedProjectName(id): Promise<PinnedProject | undefined>` and `pinProjectName(id, project, origin?): Promise<PinnedProject>`, where `PinnedProject = { project: string; origin?: 'proxy' }`.

Test-first: yes — a legacy entry without `origin` reads as `{project}`. A `proxy` pin read at 23h has its `pinnedAt` refreshed and still reads at 30h. A non-proxy pin still expires at 24h. A writer that loses the `wx` race gets the winner's `origin`. An unknown `origin` value reads as absent.
- [ ] Write the failing tests. Implement them: validate `origin === 'proxy'`. On a proxy read, best-effort rewrite `{...entry, pinnedAt: Date.now()}` (errors go to `logger.debug`).
- [ ] Run the suite (PASS).

### Task 4: `resolveAnalyticsProject()` and its three consumers
**Files:** Modify `src/agents/core/event-fields/identity-fields.ts:98-130`, `src/agents/core/evidence/stamp.ts:50`, `src/cli/commands/proxy/consent-project.ts:21`. Tests: `src/agents/core/event-fields/__tests__/identity-fields.test.ts`, `src/cli/commands/proxy/__tests__/consent-project.test.ts`.
**Consumes:** Tasks 1–3. **Produces:** `export async function resolveAnalyticsProject(cwd: string, sessionId: string | undefined, policy?: ProjectPolicy): Promise<PinnedProject>`. `resolveSessionProject` is removed; its env → cwd body becomes the private fallback.

Test-first: yes — a pin wins first, with its origin. With no pin, `analyticsProjectOf(coldStartTarget()?.profile)` = P gives `{P, 'proxy'}` and pins it, even with `CODEMIE_PROJECT` set and a repo config of epm-cdme (AC1). With no proxy project, or local mode (target undefined), today's env → cwd result is returned and pinned with no origin (AC3). Unstamped events (`resolveIdentityFields`) get P. `resolveConsentProject(folder)` defaults to P, and `--project` overrides it (AC7).
- [ ] Write the failing tests (mock `cold-start-target.js` and `ConfigLoader.analyticsProjectOf`).
- [ ] Implement it. `resolveProjectName` returns `.project`. In `stamp.ts`, keep the resolver result in a local variable for Task 5. `consent-project.ts` calls it with `sessionId` undefined.
- [ ] Run both suites (PASS).

### Task 5: Record field `project_origin` and stamp source
**Files:** Modify `src/agents/core/evidence/record-store.ts:26-56,151-176` and `stamp.ts:41-70`. Tests: `src/agents/core/evidence/__tests__/record-store.test.ts`, new `src/agents/core/evidence/__tests__/stamp.test.ts`.
**Produces:** `EvidenceFields.project_origin?: 'proxy'` (local-only, documented "never sent"). `PendingFields` inherits it.

Test-first: yes — `validate` accepts `project_origin: 'proxy'` and rejects any other value. A proxy-origin stamp writes `project: P`, `project_source: 'profile'`, `project_origin: 'proxy'`. A cwd-origin stamp keeps `projectSource()` and has no marker. `evidenceHeaders` output is unchanged by the marker. A record at project 256 / profile 128 with the marker and a realistic folder still keeps `session_folder` and passes `recordFits` (AC1, AC10).
- [ ] Write the failing tests. Add the validate line (`r.project_origin !== undefined && r.project_origin !== 'proxy'` → undefined). In `hookTimeFields`, set `project_source: origin === 'proxy' ? 'profile' : await projectSource(...)` and spread `project_origin` only for proxy. `resolveConsent` keeps using `hookFields.project` (AC7).
- [ ] Run the suites (PASS).

### Task 6: Folder check and owner-pending for proxy-origin records
**Files:** Modify `src/agents/core/evidence/session-scope.ts:41`, `src/agents/core/OtlpAgentAdapter.ts:288,317`. Tests: new `src/agents/core/evidence/__tests__/session-scope.test.ts`, `src/agents/core/__tests__/OtlpAgentAdapter.test.ts`, `src/agents/plugins/claude-code-otlp/__tests__/claude-code-otlp.transitions.test.ts`.

Test-first: yes — `scopeViolation` on a proxy record with a different `projectAtCwd` → no `folder_changed`. Its consent coverage branch still returns `folder_changed` for an uncovered folder. A cwd record is still compared. A held entry for a proxy origin stores `project_at_cwd === fields.project`. Plan-note path: the first hook pins from the proxy with no owner (`no_owner`, held), a later hook signs in and stamps, and the result is `project_source 'profile'`, the marker set and no `folder_changed` (AC1, AC6).
- [ ] Write the failing tests. Guard the `:41` comparison with `record.project_origin !== 'proxy'`. At both enqueue sites, use `fields.project_origin === 'proxy' ? (fields.project ?? '') : await resolveProjectAtCwd(...)`. The callers in `claude-code-otlp.plugin.ts:302-326` and `copilot-cli-otlp.plugin.ts:158-160` need no change.
- [ ] Run the suites (PASS).

### Task 7: Session ids for unstamped adapters
**Files:** Modify `src/agents/plugins/copilot-chat-otlp/copilot-chat-otlp.plugin.ts:50-55` (add `sessionId` from `session_id`), `src/agents/plugins/copilot-cli-otlp/copilot-cli-otlp.plugin.ts:122` (always pass `sessionId`). Tests: `copilot-chat-otlp/__tests__/copilot-chat-otlp.plugin.test.ts`, `copilot-cli-otlp.flow.test.ts`.

Test-first: yes — two hooks of one Copilot Chat session with the proxy target switching from profile A (P) to B (Q) between them both emit `codemie_project_name: P`. The same holds for Copilot CLI with no evidence inputs (AC4).
- [ ] Write the failing tests, implement them, run the suites (PASS). Confirm that `context.sessionId` without `evidenceInputs` triggers no stamp (`OtlpAgentAdapter.ts:222`).

### Task 8: Cowork producer uses the daemon profile's analytics project
**Files:** Modify `src/telemetry/runtime/cowork/CoworkEventProducer.ts:390-399`. Test: `CoworkEventProducer.test.ts`.

Test-first: yes — with `options.profile` whose global record owns P, a session in a repo of epm-cdme pins `{project: P, projectSource: 'profile'}`. With no analytics project, today's `ConfigLoader.load`-based result applies (AC8).
- [ ] Write the failing test. Call `ConfigLoader.analyticsProjectOf(this.options.profile)` first, and on undefined fall through to the existing body. Read no daemon state file. The spool-bound branch `:377-379` stays.
- [ ] Run the suite (PASS).

### Task 9: Analytics-project report helper
**Files:** Create `src/cli/commands/proxy/analytics-project-report.ts`. Test: new `__tests__/analytics-project-report.test.ts`.
**Produces:** `export async function analyticsProjectLines(opts?: { profile?: string }): Promise<string[]>`. It returns `Analytics project: <P> (profile <p>)`, or a warning that sessions fall back to the folder's project, or (when there is no state and no record) the hint `codemie proxy connect --profile <yours>`. It also returns one line per consented folder whose project ≠ P (`listConsents` for the `resolveHookCredentials()` owner and api identity), with `codemie proxy analytics consent grant --project <P>`.

Test-first: yes — one case for each of the four outputs. A repo-only profile gives the warning (AC9, AC11).
- [ ] Write the failing tests, implement them with `coldStartTarget` + `analyticsProjectOf`, run them (PASS).

### Task 10: Wire the report into start, connect, restart, status, doctor
**Files:** Modify `src/cli/commands/proxy/start.ts`, `restart.ts`, `connect-orchestrator.ts` (after a successful start or reuse), `index.ts:314-326` (status text plus the not-running branch), `doctor/backend-plan.ts:59` / `doctor/compose.ts`. Tests: `index.test.ts`, `doctor-compose.test.ts`, `connect-orchestrator.test.ts`.

Test-first: yes — status, doctor and connect output contain the analytics line, or the warning, or the hint. A mismatched consent prints the grant command. `Project:` (DaemonState) is still printed unchanged (AC9).
- [ ] Write the failing assertions, wire `analyticsProjectLines({ profile })` with `console.log` where each command prints today, run the suites (PASS).

### Task 11: Docs
**Files:** `docs/ARCHITECTURE-OTLP-PLUGIN.md:100,118-120,303-309`, `docs/COMMANDS.md:2000-2038`.

Test-first: no — docs only. Rewrite the project-resolution rule (pin → proxy profile global record → env/cwd), the `project_origin` local-only field, the folder-check skip and the Cowork rule. In COMMANDS.md, document the consent default (analytics project, `--project` override), the new status/doctor lines, and that consents granted earlier for the cwd project do not cover proxy-project sessions.
