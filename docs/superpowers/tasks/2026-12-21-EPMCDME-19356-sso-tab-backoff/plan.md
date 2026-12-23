# SSO Sign-in Tab Backoff (EPMCDME-19356) Implementation Plan

> **For agentic workers:** Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Stop the proxy daemon from opening a new SSO sign-in tab every ~2.5 min while nobody answers, without delaying sign-ins the user asks for.

**Architecture:** The watcher's deep check carries a marker header; the session-expiry plugin strips it and answers 401 without a sign-in. `startDetachedSsoLogin` gets an origin (`'user' | 'background'`); background callers are refused (`'cooldown'`) during a backoff counted from the last unanswered attempt. The unanswered streak lives in the shared lock as an additive field.

**Tech Stack:** TypeScript (ESM, `.js` imports, `@/` alias), Vitest.

**Spec:** inline requirements (Jira EPMCDME-19356) + `technical-analysis.md` in this folder.

## Acceptance criteria

- [ ] Watcher health check on an expired session starts no sign-in; daemon state `healthReason` still contains "SSO session expired".
- [ ] After an unanswered sign-in, background requests open no tab for 15 min; the wait doubles per further unanswered attempt, capped at 60 min.
- [ ] Prompt gate, `codemie profile login` and LLM completion requests through the proxy start a sign-in at once during a backoff (or reuse the one in progress).
- [ ] 2 h idle with an expired session opens at most 4 tabs.
- [ ] A completed sign-in recovers the proxy on the same port without restart.
- [ ] Unit tests cover watcher, session-expiry plugin and login lock as above.

## Global Constraints

- Lock file `~/.codemie/sso-login.lock` is shared with older CLI installs: fields are additive only; an old reader must parse a new lock, a new reader must accept an old one.
- `DetachedLoginOutcome` gets no new value: background refusal reuses `'cooldown'` (its `describeLogin` text already points to `codemie profile login`).
- Backoff: `BACKOFF_BASE_MS = 15 * 60_000`, `BACKOFF_MAX_MS = 60 * 60_000`, `STREAK_RESET_MS = 2 * BACKOFF_MAX_MS`. Existing `COOLDOWN_MS`, `LOCK_MAX_AGE_MS`, 120 s child timeout unchanged.
- `codemie profile login` (`src/cli/commands/profile/auth.ts`) already bypasses the lock and stays unchanged.
- Never-throw contracts of detached-login and health-check functions stay.
- Working tree has unrelated uncommitted changes. Stage only the files of the task by path; never `git add -A`, `-u` or `.`. If a file to modify shows as deleted in `git status`, read it with `git show HEAD:<path>` and stop to report rather than restoring it. Commit per task using the repository's existing convention.

## Review Focus

1. Lock written by an older CLI (no `priorUnanswered`) whose attempt ended unanswered: still backs off 15 min, never throws (Task 2 test).
2. Two background requests arriving together just after a backoff ends: one tab, the other gets `'in-progress'` (Task 2 test).
3. `/v1/messages/count_tokens` and `/v1/chat/completions?x=1`: background vs user respectively (Task 1 test).
4. JWT profile (no-op interceptor): marker header is still stripped, never forwarded upstream (Task 3 test).
5. Watcher check right after the user signed in elsewhere: superseded-credential replay still runs and the check turns healthy (Task 3 test).

---

### Task 1: Request origin helper and marked watcher health check

**Files:**
- Create: `src/providers/plugins/sso/proxy/request-origin.ts`
- Test: `src/providers/plugins/sso/proxy/__tests__/request-origin.test.ts`
- Modify: `src/cli/commands/proxy/health-check.ts:31-38,126-130`
- Modify: `src/cli/commands/proxy/watcher.ts:96-100`
- Test: `src/cli/commands/proxy/__tests__/health-check.test.ts`
- Test: `src/cli/commands/proxy/__tests__/watcher.test.ts`

**Interfaces — Produces:**

```ts
export type SignInOrigin = 'user' | 'background';
/** Lower-case; set by the proxy watcher's deep check, stripped by the session-expiry plugin. */
export const HEALTH_CHECK_HEADER = 'x-codemie-health-check';
/** 'user' for model-call paths (query ignored), else 'background'. */
export function signInOriginOfPath(path: string): SignInOrigin;
```

Model-call path = ends with `/messages`, `/chat/completions`, `/completions`, `/responses`, `/responses/compact`, `:generateContent` or `:streamGenerateContent`. No imports in this module (hooks load the lock code it will feed).

`ProxyHealthOptions` gains `noSignIn?: boolean`: when true the deep request adds `[HEALTH_CHECK_HEADER]: '1'`. Only the watcher sets it; doctor and connect deep checks stay unmarked (background, subject to the Task 2 backoff).

Test-first: yes — `signInOriginOfPath('/v1/chat/completions?x=1')` is `'user'`, `'/v1/messages/count_tokens'` and `'/v1/llm_models?include_all=true'` are `'background'`; deep `checkProxyHealth({..., deep: true, noSignIn: true})` sends the header and without `noSignIn` does not; watcher calls `checkProxyHealth` with `noSignIn: true`.

- [ ] Write the three failing tests, run `npx vitest run <files>`, expect FAIL (module/option missing).
- [ ] Implement; re-run, expect PASS. Commit.

### Task 2: Background backoff in the login lock

**Files:**
- Modify: `src/providers/plugins/sso/sso.login-lock.ts:7-51`
- Modify: `src/providers/plugins/sso/sso.detached-login.ts:101-116,165-192,225-251,339-392`
- Modify: `src/providers/plugins/sso/sso.auth-gate.ts:174`
- Modify: `src/providers/plugins/sso/proxy/plugins/sso-session-expiry.plugin.ts:240`
- Modify: `src/bin/proxy-daemon.ts:214`
- Modify: `docs/AUTHENTICATION.md`
- Test: `src/providers/plugins/sso/__tests__/sso.detached-login.test.ts`
- Test: `src/providers/plugins/sso/__tests__/sso.auth-gate.lock.test.ts`
- Test: `src/providers/plugins/sso/__tests__/sso.auth-gate.test.ts`
- Test: `src/providers/plugins/sso/__tests__/sso.auth-gate.marker.test.ts`
- Test: `src/providers/plugins/sso/proxy/plugins/__tests__/sso-session-expiry.plugin.test.ts`
- Test: `src/bin/__tests__/proxy-daemon.test.ts`

**Interfaces — Consumes:** `SignInOrigin` (Task 1). **Produces:**
- `LoginLock.priorUnanswered?: number` — consecutive unanswered attempts before this lock's own; `readLock` parses it when a non-negative integer.
- `unansweredStreak(lock: LoginLock | null, now: number): number` (in `sso.login-lock.ts`) — 0 when null, `succeededAt` set, or `now - (failedAt ?? startedAt) >= STREAK_RESET_MS`; else `(priorUnanswered ?? 0) + (startedAt > 0 ? 1 : 0)`.
- `backoffMs(streak: number): number` — 0 for 0, else `min(BACKOFF_BASE_MS * 2 ** (streak - 1), BACKOFF_MAX_MS)`.
- `startDetachedSsoLogin(codeMieUrl: string, origin: SignInOrigin = 'user'): Promise<DetachedLoginOutcome>` (default keeps the existing detached-login tests' meaning; every production caller passes it explicitly).

Change: `blockingOutcome` keeps its succeeded / in-progress / 30 s cooldown rules, then for `origin === 'background'` returns `'cooldown'` while `now - (failedAt ?? startedAt) < backoffMs(unansweredStreak(existing, now))`. Replacing a lock (`tryCreateLock`), the post-spawn rewrite (:385) and `discardAttempt` write `priorUnanswered = unansweredStreak(replaced)` when > 0. `releaseLoginLockOnSuccess` drops it, so a success resets the streak. `sameLock` and `describeLogin` unchanged. Callers: gate passes `'user'`; plugin passes `'background'` (refined in Task 3); daemon `promptSignIn` passes `'user'` (today's behaviour, refined in Task 4); update existing `toHaveBeenCalledWith` assertions in the gate, plugin and daemon tests for the extra argument. `AUTHENTICATION.md`: one short paragraph on the backoff and that a prompt or `codemie profile login` bypasses it.

Test-first: yes — with fake timers and a real temp lock: background attempt whose child failed (`failedAt` stamped) gets `'cooldown'` at +14 min and `'started'` at +16 min; second unanswered → blocked at +29 min, allowed at +31; third and fourth → 60 min cap; `'user'` origin gets `'started'` at +1 min after a failure; old-format lock (no `priorUnanswered`, dead pid, age 3 min) blocks background; two concurrent background calls after the backoff give one `'started'` and one `'in-progress'`; a lock with `succeededAt` resets the streak. `sso.auth-gate.lock.test.ts`: with an active background backoff in the real lock, the prompt gate still starts a sign-in.

- [ ] Write failing tests, run `npx vitest run src/providers/plugins/sso/__tests__`, expect FAIL.
- [ ] Implement, update callers and existing assertions, add the doc paragraph; re-run the listed test files, expect PASS. Commit.

**Amendment (user, 2026-12-21):**
- Hard cap: `MAX_UNANSWERED_BACKGROUND = 5`. Once a lock's `unansweredStreak` reaches 5 (5 unanswered sign-ins, its own included), background callers get `'cooldown'` indefinitely, whatever the elapsed time. The 15 → 30 → 60 min backoff between attempts is unchanged.
- `STREAK_RESET_MS` and the "2 h since the last attempt resets the streak" rule are removed; `unansweredStreak(lock)` no longer takes `now`.
- The streak resets only when the user acts or a sign-in completes: a `'user'`-origin lock replacement writes no `priorUnanswered` (its own attempt counts 1 if it goes unanswered); a completed sign-in clears it. Detached child: `releaseLoginLockOnSuccess` (unchanged). Every other browser sign-in, `codemie profile login` / `profile refresh` / setup / interactive re-auth included: `CodeMieSSO.authenticate` calls the new `clearUnansweredStreak()` (in `sso.detached-login.ts`) once credentials are stored, next to the existing `clearAnalyticsAuthStatus`. It drops `priorUnanswered`; a finished attempt is rewritten with `startedAt: 0` (the `discardAttempt` shape, so it adds nothing), a live one keeps its start. Never throws.
- Extra files: `src/providers/plugins/sso/sso.auth.ts`, `src/providers/plugins/sso/__tests__/sso.auth.test.ts`.
- Tests: 6th background call refused after 5 unanswered even 24 h later; a user call after the cap starts at once and resets the count; `clearUnansweredStreak` clears a capped streak and keeps the sign-in record; a completed `authenticate` calls it.

### Task 3: Session-expiry plugin honours the marker and request origin

**Files:**
- Modify: `src/providers/plugins/sso/proxy/plugins/sso-session-expiry.plugin.ts:35-37,168-174,187-252`
- Test: `src/providers/plugins/sso/proxy/plugins/__tests__/sso-session-expiry.plugin.test.ts`

**Interfaces — Consumes:** `HEALTH_CHECK_HEADER`, `signInOriginOfPath` (Task 1); `startDetachedSsoLogin(url, origin)` (Task 2).

Change: both interceptors (including the JWT no-op one) get `onRequest(ctx)` that deletes `ctx.headers[HEALTH_CHECK_HEADER]` and sets `ctx.metadata.healthCheck = true` when present. In `onUpstreamResponse`, after the superseded-credential replay (:216) and before the loop guard (:218): a `healthCheck` request drains the body, calls `markAnalyticsAuthInvalid`, and returns the synthetic 401 without touching `rejected401` or calling `startDetachedSsoLogin`. Other requests pass `signInOriginOfPath(context.url)`. Update the header comment (:35-37): an ignored tab is retried on user action or after the backoff, not on every rejection.

Test-first: yes — marked request + oauth2 redirect → 401, `startDetachedSsoLogin` not called, header absent from `ctx.headers` after `onRequest`; JWT-profile interceptor also strips it; marked request whose replay with fresh credentials succeeds returns the replayed 200; unmarked `/v1/messages` → called with `'user'`, `/v1/llm_models` → `'background'`.

- [ ] Write failing tests, run `npx vitest run src/providers/plugins/sso/proxy/plugins/__tests__/sso-session-expiry.plugin.test.ts`, expect FAIL.
- [ ] Implement; re-run, expect PASS. Commit.

### Task 4: Awaiting-login listener passes the request origin

**Files:**
- Modify: `src/cli/commands/proxy/awaiting-login-listener.ts:36-40,100-106`
- Modify: `src/bin/proxy-daemon.ts:210-218`
- Test: `src/cli/commands/proxy/__tests__/awaiting-login-listener.test.ts`
- Test: `src/bin/__tests__/proxy-daemon.test.ts`

**Interfaces — Consumes:** `signInOriginOfPath`, `SignInOrigin` (Task 1). **Produces:** `onSignInRequest?: (origin: SignInOrigin) => Promise<string>`; `promptSignIn(origin: SignInOrigin)` forwards it to `startDetachedSsoLogin`. The `/v1/analytics/` exemption stays.

Test-first: yes — listener calls `onSignInRequest('user')` for `POST /v1/messages` and `('background')` for `GET /v1/llm_models`; daemon's `promptSignIn` passes the origin to `startDetachedSsoLogin`.

- [ ] Write failing tests, run `npx vitest run <files>`, expect FAIL.
- [ ] Implement; re-run, expect PASS. Commit.
