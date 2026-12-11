# Verification scenarios — spend-reconciliation-otlp-model-name

2 scenarios

| ID | Title | Priority | Layer | Covers |
|---|---|---|---|---|
| spend-reconciliation-otlp-model-name_TC_001 | A real auto-mode classifier call through the ai-run-sso proxy emits exactly one marked usage record | P1 | e2e_api | AC3 |
| spend-reconciliation-otlp-model-name_TC_002 | A classifier call already recorded is never recorded twice | P2 | e2e_api | AC3 |

### spend-reconciliation-otlp-model-name_TC_001 — A real auto-mode classifier call through the ai-run-sso proxy emits exactly one marked usage record

**Preconditions**

- developer is logged into the lab SSO profile (ai-run-sso provider) via an active local session
- the local SSO proxy daemon is running for that session

1. cause Claude Code's client-side auto-mode classifier to fire a real verdict call for an active session → the request transits the local SSO proxy and is detected as a classifier call
2. after the call completes, read back the session's hooks spool → exactly one agent.usage.request record is present for that call, carrying is_classifier_call: true, the session id, model, model_raw and all token counts

- Verification: read the session's hooks spool (ndjson) after the call and assert on the new record's fields
- Disposition: automate — critical path for AC3

### spend-reconciliation-otlp-model-name_TC_002 — A classifier call already recorded is never recorded twice

**Preconditions**

- developer is logged into the lab SSO profile (ai-run-sso provider) via an active local session
- a classifier call for the session has already produced a marked usage record (TC_001)

1. trigger re-resolution for the same session (e.g. send another proxied request for the same session while the prior call's record already exists) → no second agent.usage.request record is appended for the same call
2. read back the session's hooks spool → still exactly one is_classifier_call record for that call's request id

- Verification: read the session's hooks spool (ndjson) and count records matching the call's request id
- Disposition: automate — edge case for AC3 (idempotency / no double-counting)

