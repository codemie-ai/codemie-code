# AC4–AC6 Post-Deployment Verification Runbook

**Ticket**: EPMCDME-18309 · **Story**: Spend Reconciliation — Cause B (auto-mode classifier)

**Purpose**

This runbook guides the post-deployment verification of two acceptance criteria that require live production traffic and backend coordination unavailable from this repository:

- **AC4**: Cost-recomputation accuracy within 5% — validates that the proxy's own token-extraction and pricing arithmetic are correct for a real session's classifier spend.
- **AC6**: Backend cost_daily confirmation + ticket comment — validates that the new `is_classifier_call`-marked records actually reach the backend's cost rollup and frames the EPMCDME-18309 ticket comment appropriately, including a critical cost_usd-vs-token-priced caveat.

Both steps require a live deployment, real classifier traffic, and coordination with the codemie-dev/backend owner. Neither can be completed from this repository or simulated locally.

---

## Prerequisites

1. The fix (Tasks 1–7 from `plan.md`, plus the post-#956 fix-up — see `plan.md`'s "Fix-up Addendum") has been committed and deployed to production.
2. Claude Code has been running for at least one complete session with auto-mode classifier traffic on the `ai-run-sso` provider.
3. Access to:
   - CodeMie Insights (LiteLLM billing) to retrieve a session's billed classifier spend.
   - The analytics backend (via backend owner coordination) to query `cost_daily` and inspect `is_classifier_call` marker persistence.
   - EPMCDME-18309 ticket for posting the final comment.
4. **No daemon restart is needed or expected for the common case.** Since #956, an `ai-run-sso` session with a
   resolved owner runs as a *session proxy*: its own hooks/OTEL, including this fix's classifier records, go
   through that same per-launch proxy process, not the shared background daemon — there is no daemon step in
   this runbook to restart or re-verify. Confirm this is the launch under test (Step 0 below) before reading
   anything else here as evidence.

---

## Step 0: Confirm the launch is a session proxy, and that records land in its destination segment

Before AC4/AC6 below: pick a real `ai-run-sso` session with classifier traffic (same session Step 1 of AC4 uses
is fine) and confirm, from the client machine that ran it:

1. The launch had a resolved owner at proxy start (an SSO login, not a JWT launch, and not one whose owner
   lookup failed before the proxy started — `BaseAgentAdapter.ts:1372-1376`). A JWT launch sends no hooks/OTEL at
   all and this fix intentionally records nothing for it (Behaviour 9); an SSO launch whose owner never resolved
   falls back to the pre-#956 root-spool, cwd-gated path, which this step does not apply to.
2. The session's classifier `agent.usage.request` record (`is_classifier_call: true`) is present in the spool
   **segment matching this launch's own destination** (`<spool>/<spoolSegment(destination)>/<session-id>.hooks.ndjson`),
   not at the spool root — the same segment the session's other, ordinary hook records (e.g. `agent.session.start`)
   are in. Finding the classifier record only at the root, or in a different segment than the session's other
   hooks, is a regression of this fix-up, not a backend issue.
3. The record reaches the **launch profile's own CodeMie project** (`ProxyConfig.analyticsDestination.project`
   at launch time) once it is ingested — not some other project the session happened to also touch.

Only once this step confirms the delivery mechanism itself is working does a result from AC4/AC6 below mean
anything: a correct-looking cost recomputation (AC4) against a record that never actually reached the right
segment or project would be a false positive.

---

## AC4 Procedure: Cost-Recomputation Accuracy

**Goal**: Confirm that recomputing a real session's classifier spend from the proxy's own extracted token counts and pricing matches the LiteLLM-billed cost within 5%.

### Step 1: Identify a Real Session with Classifier Traffic

- Query the analytics backend (coordinate with the codemie-dev/backend owner) for sessions containing one or more `agent.usage.request` records with `is_classifier_call: true`.
- Pick a session with at least one complete, non-errored classifier call. This validates both the detection mechanism and the happy-path usage extraction.
- **Record the session id:** `[SESSION_ID]`

### Step 2: Extract Proxy-Recorded Token Counts

- From the analytics backend, fetch all `agent.usage.request` records for the session where `is_classifier_call === true`.
- For each classifier call, record:
  - `request_id` (stable per-call identifier)
  - `model` (the routed model, e.g., `bedrock/eu.anthropic.claude-sonnet-4-6` from the proxy's `x-litellm-model-name` header read in `onUpstreamResponse`)
  - `input_tokens` (called `inputTokens` in the proxy's parsed usage object)
  - `output_tokens`
  - `cache_read_input_tokens` (proxied as `cacheReadTokens`)
  - `cache_creation_input_tokens` (proxied as `cacheCreation1hTokens`, `cacheCreation5mTokens` summed)
  - `timestamp`

**Expected source**: The proxy emits these exact fields via `buildClassifierUsageEvent` in Task 3, which uses the `x-litellm-model-name` header as the routed model and parses the response `usage` block according to `routing-header-injector.plugin.ts`'s template.

### Step 3: Recompute Cost from Token Counts and Pricing

For each extracted classifier call:

1. **Identify the model's pricing** (e.g., `claude-sonnet-4-6` on Bedrock):
   - Look up the model in CodeMie's or the backend's known pricing table, or coordinate with the backend owner for the exact pricing applied to that session's classifier calls.
   - Expected: input, output, and cache-token pricing (input cache read, ephemeral cache creation at 5m and 1h windows).
2. **Compute the cost per token type:**
   - `cost_input = input_tokens × price_input_per_1k_tokens / 1000`
   - `cost_output = output_tokens × price_output_per_1k_tokens / 1000`
   - `cost_cache_read = cache_read_input_tokens × price_input_per_1k_tokens / 1000 × cache_read_discount` (typically 10% of input price)
   - `cost_cache_creation_1h = cache_creation_input_tokens × price_input_per_1k_tokens / 1000 × cache_creation_discount` (typically 25% of input price)
3. **Sum the per-call cost:**
   - `total_classifier_cost_per_call = cost_input + cost_output + cost_cache_read + cost_cache_creation_1h`
4. **Sum all calls in the session:**
   - `total_session_classifier_cost = sum of total_classifier_cost_per_call across all classifier calls`

### Step 4: Retrieve LiteLLM-Billed Classifier Cost

- Access CodeMie Insights (LiteLLM billing data) for the same session.
- Filter for classifier-related charges. These may appear as:
  - Calls on the main model from the `ai-run-sso` provider that have no matching transcript entry (unpaired calls).
  - Or, if the backend/billing system already annotates them: records explicitly marked as classifier traffic.
- **Record the total billed classifier cost for the session:** `[LITELLM_BILLED_COST]`

**Note**: This step validates that LiteLLM itself correctly recorded and billed the classifier traffic. If LiteLLM's recorded usage differs from the proxy's extraction, that is a signal that the proxy's recording differs from what LiteLLM received, not that the proxy's arithmetic is wrong.

### Step 5: Compute Percentage Difference

- `percentage_diff = abs(total_session_classifier_cost - LITELLM_BILLED_COST) / LITELLM_BILLED_COST × 100`

### Step 6: Record Result

Fill in the **Results** section below with:
- Session id
- Number of classifier calls in the session
- Proxy-computed cost
- LiteLLM-billed cost
- Percentage difference
- Approval (within 5% ✓ or flag for investigation)

### Step 7: Approve or Investigate

- **Within 5%**: AC4 is satisfied. Proceed to AC6.
- **Outside 5%**: Flag for investigation. Likely causes:
  - Proxy missed or miscounted a token type (e.g., cache-creation tokens).
  - Pricing applied by LiteLLM differs from the nominal model pricing (e.g., volume discounts, regional pricing).
  - LiteLLM's own usage recording differs from the proxy's extraction (indicates a broader issue in proxy parsing or LiteLLM's usage capture).

---

## AC6 Procedure: Backend Cost_daily Confirmation + Ticket Comment

**Goal**: Confirm that the new `is_classifier_call`-marked records have reached the backend's `cost_daily` cost rollup, and draft the EPMCDME-18309 ticket comment.

### Step 1: Identify a Real Session with Classifier Records

- Use the same session from AC4, or pick a different one if AC4 is still pending.
- Ensure the session contains at least one `agent.usage.request` record with `is_classifier_call: true`.
- **Record the session id:** `[SESSION_ID_AC6]`

### Step 2: Coordinate with the Backend Owner

- Contact the codemie-dev/backend owner (typically the person owning `codemie-dev`'s `rollups.py` and `otlp.py`).
- Ask them to confirm:
  1. That the session's classifier `usage_requests` row(s) with `is_classifier_call: true` have been ingested by the backend.
  2. That the row(s) have been deduplicated correctly (no double-counting).
  3. That the row(s) have reached the `cost_daily` / `session_usage` rollup (reference: `rollups.py:635–656` for the unpaired-row conversion, `otlp.py:600–623` for the `is_classifier_call` marker persistence in `attrs` jsonb).
  4. The confirmed **dollar amount** that the classifier spend contributed to the session's total cost.

**Key coordination points**:
- The marker field `is_classifier_call` must be present and queryable in the backend's logs or staging tables.
- The row must have successfully passed through the dedup pipeline without being dropped or duplicated.
- The cost must have been correctly attributed to the session.
- **New since #980 ("price CLI usage from LiteLLM and send `price_meta`"): ask whether the backend now expects
  `price_meta` on every `agent.usage.request` row to price it, or still falls back to token-based pricing for a
  row that has neither `price_meta` nor an OTel `cost_usd`.** This classifier record is built and forwarded
  standalone, outside the normal transcript-processing pass that attaches `price_meta` to the first usage row of
  a batch (`price-meta-attach.ts`), so it carries neither field. If the backend now requires `price_meta` to price
  a row at all (rather than falling back to tokens as Task 0(b) found), the classifier row may be recorded but
  priced as $0 even in AI Attribution/Control Plane — not just in `cost_daily.cost_usd` as the Cost Attribution
  Note below already expects. Confirm which is true before posting the comment; if `price_meta` turns out to be
  required, that is a follow-up fix, not something this runbook can resolve.

### Step 3: Determine Comment Scenario

Depending on whether the backend owner has confirmed the classifier rows reached `cost_daily`:

- **Scenario A — Confirmed before the comment is posted**: The backend owner has confirmed the classifier rows in `cost_daily`. Proceed to draft the comment below with actual figures.
- **Scenario B — Not yet confirmed (billing-cycle delay)**: The backend has not yet completed the cost rollup for this billing cycle, or the confirmation is pending. Proceed to draft the comment below with projection language.

### Step 4a: Draft Ticket Comment — Scenario A (Confirmed)

**Use this language when the backend owner has confirmed the classifier rows reached `cost_daily`:**

---

**Comment Template (Scenario A — Confirmed):**

> EPMCDME-18309 Cause B: Auto-mode classifier spend attribution — RESOLVED
>
> **Summary**: The fix has been deployed. Claude Code's billed-but-untracked auto-mode classifier calls are now recorded as `agent.usage.request` analytics events with an `is_classifier_call` marker, closing the Insights-vs-AI-Attribution spend gap for this cause.
>
> **Verification**:
> - **AC4 (cost-recomputation accuracy)**: Recomputed the classifier spend for session `[SESSION_ID_AC4]` from the proxy's extracted token counts and pricing. Result: proxy-computed cost $[PROXY_COST], LiteLLM-billed cost $[LITELLM_COST], difference [PERCENTAGE_DIFF]% — within the 5% threshold ✓
> - **AC6 (backend ingestion)**: Coordinated with the backend owner to confirm that the classifier records reached `cost_daily`. Confirmed: `[SESSION_ID_AC6]` now shows $[CONFIRMED_CLASSIFIER_SPEND] attributed to classifier traffic.
>
> **Cost Attribution Note**: The classifier records added to `cost_daily` carry no OTel `cost_usd` field (they are "transcript-only" rows, unpaired with an `api_request`), so they add $0 directly to `cost_daily.cost_usd` itself — the backend's "source cost" total computed from OTel-reported costs. However, **AI Attribution and Control Plane pricing are computed from token counts**, so their reported figures **do** include the classifier spend recovered by this fix. This distinction is important when cross-referencing the two systems' reported totals.
>
> **Next Steps**: The Insights-vs-AI-Attribution gap for Cause B is now closed operationally. Any remaining discrepancy is attributable to other causes (e.g., Cause A: model routing/pricing).

---

**Key elements to include**:
- Confirm the fix is deployed.
- State the proxy's cost recomputation result and that it is within 5%.
- Confirm the backend owner's verification that the classifier rows reached `cost_daily`.
- **State the cost_usd-vs-token-priced caveat explicitly**, in the comment language itself, so the reader understands why `cost_daily.cost_usd` does not reflect the recovered spend but AI Attribution and Control Plane's figures do.

### Step 4b: Draft Ticket Comment — Scenario B (Projection Pending Next Cycle)

**Use this language when the backend owner has not yet confirmed the classifier rows reached `cost_daily` (e.g., due to billing-cycle delay):**

---

**Comment Template (Scenario B — Projection Pending Confirmation):**

> EPMCDME-18309 Cause B: Auto-mode classifier spend attribution — FIX DEPLOYED, CONFIRMATION PENDING
>
> **Summary**: The fix has been deployed as of [DEPLOYMENT_DATE]. Claude Code's billed-but-untracked auto-mode classifier calls are now recorded as `agent.usage.request` analytics events with an `is_classifier_call` marker. Backend ingestion confirmation is pending the next billing cycle.
>
> **Verification Status**:
> - **AC4 (cost-recomputation accuracy)**: Recomputed the classifier spend for session `[SESSION_ID_AC4]` from the proxy's extracted token counts and pricing. Result: proxy-computed cost $[PROXY_COST], LiteLLM-billed cost $[LITELLM_COST], difference [PERCENTAGE_DIFF]% — within the 5% threshold ✓
> - **AC6 (backend ingestion)**: Backend owner coordination is in progress. The backend's `cost_daily` rollup has not yet completed for this billing cycle. Expected confirmation: next cycle (approximately [EXPECTED_DATE_RANGE]).
>
> **Projected Outcome**: Based on AC4's recomputation, the classifier spend recovered by this fix is approximately $[PROJECTED_CLASSIFIER_AMOUNT] for the sampled session(s), and the cumulative Insights-vs-AI-Attribution gap for Cause B is expected to close by that amount once the backend confirms ingestion.
>
> **Cost Attribution Note**: The classifier records will carry no OTel `cost_usd` field when they reach `cost_daily` (they are "transcript-only" rows, unpaired with an `api_request`), so they will add $0 directly to `cost_daily.cost_usd` itself — the backend's "source cost" total computed from OTel-reported costs. However, **AI Attribution and Control Plane pricing are computed from token counts**, so their reported figures **do** include the classifier spend recovered by this fix. This distinction is important when cross-referencing the two systems' reported totals.
>
> **Next Steps**: Backend confirmation will close AC6 in the next billing cycle. Any remaining Insights-vs-AI-Attribution discrepancy at that time is attributable to other causes (e.g., Cause A: model routing/pricing).

---

**Key elements to include**:
- Confirm the fix is deployed and the deployment date.
- State the proxy's cost recomputation result and that it is within 5%.
- Note that AC6's backend ingestion confirmation is pending the next billing cycle, with an expected timeline.
- Provide a projected dollar amount based on AC4's recomputation, so stakeholders understand the expected magnitude of the gap recovery.
- **State the cost_usd-vs-token-priced caveat explicitly**, in the comment language itself, clarifying that `cost_daily.cost_usd` itself will not reflect the recovery but AI Attribution and Control Plane's figures will.

### Step 5: Post the Comment

- Copy the appropriate comment template (Scenario A or B) from above.
- Adapt the placeholders (`[SESSION_ID]`, `[PROXY_COST]`, etc.) with actual values.
- Post the comment on EPMCDME-18309.

---

## Results

**AC4 — Cost-Recomputation Accuracy:**

| Field | Value |
|-------|-------|
| Session ID | `TBD — pending a real post-deployment session with classifier traffic` |
| Number of classifier calls | `TBD` |
| Proxy-computed cost | `TBD` |
| LiteLLM-billed cost | `TBD` |
| Percentage difference | `TBD` |
| Within 5% threshold | `TBD (pending execution)` |

**AC6 — Backend Cost_daily Confirmation:**

| Field | Value |
|-------|-------|
| Session ID | `TBD — pending backend owner coordination` |
| Backend confirmation status | `NOT YET CONFIRMED — pending coordination with codemie-dev/backend owner` |
| Confirmed classifier spend | `TBD` |
| Ticket comment posted | `No — awaiting AC4 and AC6 results` |

---

## Open Items

1. **AC4 execution**: Steps 1–7 require a live deployment and a real session with classifier traffic. No session data is available in this repository. Mark as `TBD — pending post-deployment production traffic` once the fix is deployed.

2. **AC6 backend coordination**: Steps 1–5 require active coordination with the codemie-dev/backend owner to confirm that the new `is_classifier_call`-marked records have reached `cost_daily`. This cannot be verified from this repository and cannot be simulated locally. Mark as `NOT YET CONFIRMED` until the backend owner provides confirmation.

3. **Ticket comment**: The final EPMCDME-18309 comment will be drafted once AC4 and AC6 results are available, using the appropriate template (Scenario A or B) above. The comment will include the **explicit cost_usd-vs-token-priced caveat** in the comment language itself to avoid misinterpretation of the two systems' reported cost totals.

---

## Appendix: Reference Materials

- **Task 0 findings**: `task0-findings.md` (the real-traffic capture that established the classifier-detection signal and confirmed backend costing mechanism; see its "Superseded by #956" note for the architecture correction behind Step 0 above)
- **Spec**: `spec.md` (AC4 and AC6 requirements; see its "Fix-up addendum (post-#956)" note)
- **Plan**: `plan.md` (Tasks 1–7 implementation details; see its "Fix-up Addendum (post-#956)" for the applied session-proxy delivery fix and the #980/`price_meta` open question above)
- **Backend coordination contacts**: codemie-dev repo owner, `rollups.py` and `otlp.py` maintainers
- **Pricing reference**: CodeMie's model pricing table and cache-token discount rates (coordinate with backend owner for the exact values applied to `ai-run-sso` sessions)
