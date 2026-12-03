# EPMCDME-18121: false "analytics backend is not ready" notice on daemon start

## Problem

On a cold policy cache the proxy daemon ticks every session with pending data concurrently (`otlp.plugin.ts:199-225`, `Promise.all`). Each tick reaches `refreshPolicy` through `tickPolicyState` and `sessionPolicyState` (`tick-processor.ts:51-63`, `classification.ts:42-58`).

`refreshPolicy` (`policy-cache.ts:175-209`) takes `now` before the request. It stamps the file it writes with that `now` (`fetchedAt`, `probedAt`, `backoffUntil`). After saving, it re-reads the cache through `getPolicyState(id, { now })` with the same early `now`.

A concurrent refresh may already have replaced the file with a later `fetchedAt`. The age is then negative, and `getPolicyState` treats the policy as unusable (`policy-cache.ts:128`). The call returns `policy: null` while `capability` is `evidence` and contract 1 is advertised.

For a record with `negotiate_publication`, `publicationMode` then has no mode (`publication-mode.ts:33-36`). `tick-processor.ts:124-138` holds the session as `publication_contract_unavailable` and writes `hold_contract_unavailable` on the first hold. The user sees "the analytics backend is not ready for this client yet" (`claude-code-otlp.notice.ts:21`), although the next tick delivers the data.

The same early-`now` readback exists on the two backoff early returns (`policy-cache.ts:180`, `:182`): a concurrent successful write between `load` and the readback could give the same negative age there. This spec does not fix it; see Non-goals and Open risks.

The code matches the ticket's root cause on current main (analysis section 2). The ticket's reproduction script reports 2 of 600 refreshes affected.

## Goal

A refresh never reports a policy that it fetched, or that a concurrent refresh fetched, as unusable at the end of its fetch. No "not ready for this client" notice appears from that path while the backend advertises the contract.

## Approach

Apply the ticket's fix only. At the end of `refreshPolicy`, the final `getPolicyState` readback (`policy-cache.ts:208`) uses a time taken at the moment of the readback, `input.now ?? Date.now()` evaluated again. The early `now` stays for the backoff comparisons and for the values written to the file. The two backoff early-return readbacks (`:180`, `:182`) are not changed.

Why this is enough for the final readback: any file visible there was written, by this or another refresh, before the readback. Its `fetchedAt` is that writer's pre-request wall time, so it is not later than the readback time. The age cannot be negative on one machine clock.

When a caller injects `now`, which is only tests, the final readback keeps using the injected value, so existing tests are unchanged. The change is a few lines in `policy-cache.ts` and touches no consumer. Consumers are `tick-processor.ts`, `publication-mode.ts`, `evidence-send.ts:144` and `delivery-health.ts:88`.

## Deliverables

- The fix in `policy-cache.ts` as described above.
- A concurrent-refresh regression test, added to the existing `__tests__/policy-cache.test.ts` next to `policy-cache.ts` (the user explicitly asked for it, which satisfies the repo's tests-on-explicit-request rule).

## Acceptance criteria

1. With no policy cache and two or more concurrent `refreshPolicy` calls on the same identity, against a backend that advertises contract 1, every call returns `policy` non-null and `usable: true`. This holds when another call saves a later `fetchedAt` between a call's start and its final readback.
2. The same holds for `needContract: true` when the policy advertises contract 1.
3. Sequential behaviour with an injected `now` is unchanged: the usability window, backoff, legacy re-probe wait and `needContract` backoff give the same results as today (`__tests__/policy-cache.test.ts`).
4. `getPolicyState` is unchanged. A file whose `fetchedAt` is later than the `now` passed to it is still not usable.
5. The proxy daemon starting with data of several sessions and a cold cache, with a backend that advertises contract 1, writes no `hold_contract_unavailable` notice because of this race.
6. A concurrent-refresh regression test exists in `__tests__/policy-cache.test.ts`. It calls `refreshPolicy` without `now` (real clock or fake timers), uses a delayed `fetchImpl` so concurrent calls overlap, and all probes succeed. It fails before the fix and passes after. A test that injects `now` is not accepted, because the fix does not apply to an injected value.

## Non-goals

- No change to the two backoff early-return readbacks (`policy-cache.ts:180`, `:182`). The ticket's fix covers the final readback only; the early-return race is left as a residual risk (see Open risks).
- No single-flight or lock for policy refresh, in process or across processes. Concurrent ticks may still each probe the backend.
- No change to last-writer-wins `atomicReplace`. A concurrent `unknown` outcome can still overwrite a good file written by another refresh.
- No tolerance for negative age in `getPolicyState` and no change to the rule at `policy-cache.ts:128`. Real clock skew or future-dated files still count as not usable.
- No change to the hold or notice logic in `tick-processor.ts` and `publication-mode.ts`.
- No change to the 24 h, 5 min, 1 h and 10 s constants.
- `tests/integration/hook-proxy-start-failure.test.ts` is not in this checkout (PR #877). It is neither recreated nor edited.

## Decisions

- Re-read the cache with a fresh `input.now ?? Date.now()` at the final readback over tolerating negative age in `getPolicyState`: it keeps the clock-skew guard and changes no consumer.
- Keep the early `now` for backoff checks and written timestamps over using the late time there: the stored values keep their meaning of "time the request started".
- Fix only the final readback (`:208`) over also changing the two backoff early returns (`:180`, `:182`): the user chose the ticket's narrower fix, and where the user's wishes and the reporter's conflict the ticket wins — user.
- Single-flight and cross-process locking are out of scope over adding them here: the bug is a wrong readback, not duplicate fetches. Extra probes are harmless and the last writer wins with equivalent data — user.
- The `unknown`-overwrites-good-evidence case is out of scope over fixing it: it yields `hold_state_unknown`, not the false contract notice. It needs its own decision on merge semantics — user.
- The ticket's reporter fix is adopted as written over a broader redesign, because the size is S.
- The concurrent-refresh regression test is in scope and a deliverable over leaving it to a later request: the user explicitly asked for it — user.

## Open risks

- Early-return race: on a backoff early return (`policy-cache.ts:180`, `:182`) the readback still uses the early `now`. If a concurrent refresh saves a policy with a later `fetchedAt` between that call's `load` and its readback, the age is negative and the same false `hold_contract_unavailable` notice is possible. Needs an existing backoff entry plus a concurrent successful write; not reproduced. Left out on purpose to keep the ticket's fix narrow. A follow-up would apply the same fresh-time readback there.

## Assumptions

- Writers on one machine share one wall clock. A backwards clock step between a write and the readback can still make the age negative, and that is the unchanged non-goal above.
- The `negotiate_publication` first-selection path is the only one that false-holds, per analysis section 2 (`publication-mode.ts:29-36`).
- The early-return window (`:180`, `:182`) is reasoned from the code at `policy-cache.ts:176-183`, not reproduced.
