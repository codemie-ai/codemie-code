# EPMCDME-18121 Implementation Plan

**Goal:** `refreshPolicy` never reports a policy it (or a concurrent refresh) just saved as unusable. Spec: `spec.md` in this directory.

**Conventions:** Commit per task using the repository's existing convention. ES modules, `.js` import extensions, `@/` alias. Vitest; the user explicitly requested the test in this run.

## Task 1 — Regression test: concurrent refresh with a later fetchedAt

**Files:** modify `src/providers/plugins/sso/proxy/plugins/otlp-spool/__tests__/policy-cache.test.ts` (existing `describe('policy-cache')`, helpers `ns`, `auth`, `json`, temp `CODEMIE_HOME` at lines 11-24).

- Add one test calling `refreshPolicy(ns, { baseUrl, headers: auth, fetchImpl })` WITHOUT `now` (a test injecting `now` is not accepted, spec AC 6). `fetchImpl` returns `{organizations: [], version: 'v1', publication_contracts: ['1']}`.
- It must deterministically reproduce a concurrent save landing between this call's save and its readback. Suggested mechanism: `vi.mock` of `@/agents/core/evidence/record-store.js` keeping the real exports but wrapping `atomicReplace` so that, after the first real write, it advances the clock (`vi.useFakeTimers({ toFake: ['Date'] })` + `vi.setSystemTime`) and rewrites the policy file with a later `fetchedAt` (same schema-1 shape, `capability: 'evidence'`, same policy). Keep the hook inert for other tests in the file (flag set only inside this test). Fall back to two overlapping calls with delayed `fetchImpl` only if the hook is not feasible, but then it must still fail before the fix.
- Assert the result `toMatchObject({ usable: true, capability: 'evidence', policy: { version: 'v1' } })`; add a second case (or `it.each`) with `needContract: true` (spec AC 2).
- Existing `getPolicyState` negative-age behaviour stays untested-by-change; optionally assert a file with later `fetchedAt` is still unusable via `getPolicyState({ now })` (AC 4).

Test-first: yes — concurrent save with a later `fetchedAt` between a refresh's save and readback makes `refreshPolicy` return `policy: null, usable: false` with the current code; the test fails until Task 2.

## Task 2 — Fresh-time readback in `refreshPolicy`

**Files:** modify `src/providers/plugins/sso/proxy/plugins/otlp-spool/policy-cache.ts:208`.

- Change the final `return getPolicyState(id, { now, needContract })` to use a time taken at readback: `now: input.now ?? Date.now()`. Keep the early `now` (:176) for backoff comparisons and for `fetchedAt`/`probedAt`/`backoffUntil` written to the file. Apply the same fresh-time readback to the two backoff early returns (:180, :182). Do not touch `getPolicyState`, the :128 rule, or any consumer. Add a one-line comment saying why the readback re-reads the clock (a concurrent refresh may have saved a later `fetchedAt`).

Test-first: no — covered by the Task 1 regression test, which must pass after this change; the existing injected-`now` tests in the same file must stay green.

## Self-review

- Coverage: AC 1, 2, 6 via Tasks 1-2; AC 3, 4 hold because injected `now` and `getPolicyState` are unchanged; AC 5 follows from AC 1 (no consumer change).
- negative-constraints: honored. No single-flight or lock (no task adds one); no change to `atomicReplace` last-writer-wins or the `unknown` branch; no negative-age tolerance in `getPolicyState`; no edit to `tick-processor.ts`, `publication-mode.ts`, or constants; `tests/integration/hook-proxy-start-failure.test.ts` not recreated; no test injecting `now` as the regression test.
- plan_notes from arch review: none.
