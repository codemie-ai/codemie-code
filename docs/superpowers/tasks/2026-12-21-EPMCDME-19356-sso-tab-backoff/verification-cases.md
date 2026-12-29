# Verification scenarios — sso-tab-backoff

13 scenarios

| ID | Title | Priority | Layer | Covers |
|---|---|---|---|---|
| sso-tab-backoff_TC_001 | Idle proxy daemon with an expired session: watcher health checks open no sign-in tab | P1 | e2e_cli | AC1, AC4 |
| sso-tab-backoff_TC_002 | First background expiry opens one tab; background requests inside the 15-minute backoff open none | P1 | e2e_cli | AC2 |
| sso-tab-backoff_TC_003 | Background backoff doubles to 30 then 60 minutes and stays capped at 60 | P1 | e2e_cli | AC2, AC4 |
| sso-tab-backoff_TC_004 | After 5 unanswered sign-ins background traffic opens no tab, even a day later | P1 | e2e_cli | Decision: cap of 5 unanswered background sign-ins, Decision: no time-based reset |
| sso-tab-backoff_TC_005 | A model call through the proxy starts a sign-in at once during the backoff and at the cap, and resets the count | P1 | e2e_cli | AC3, Decision: LLM completion requests are user-initiated, Decision: count resets on a user-initiated start |
| sso-tab-backoff_TC_006 | A model call while a sign-in is running reuses it instead of opening a second tab | P2 | e2e_cli | AC3 |
| sso-tab-backoff_TC_007 | Prompt-time hook auth gate starts a sign-in at once while background sign-ins are capped | P1 | e2e_cli | AC3, Decision: prompt-time hook auth gate is user-initiated |
| sso-tab-backoff_TC_008 | `codemie profile login` opens a sign-in at once at the cap, and its completion resets the count | P1 | e2e_cli | AC3, Decision: codemie profile login is user-initiated, Decision: count resets on a completed sign-in, including codemie profile login |
| sso-tab-backoff_TC_009 | Completing the proxy-started sign-in recovers the proxy on the same port without a restart | P1 | e2e_cli | AC5 |
| sso-tab-backoff_TC_010 | Daemon holding the port without credentials applies request origin, then swaps the proxy in after sign-in | P2 | e2e_cli | AC3, AC5 |
| sso-tab-backoff_TC_011 | A lock written by an older CLI still holds background sign-ins back | P2 | e2e_cli |  |
| sso-tab-backoff_TC_012 | Two background requests arriving together after the backoff open exactly one tab | P2 | e2e_cli |  |
| sso-tab-backoff_TC_013 | JWT-auth proxy strips the health-check marker before the request goes upstream | P3 | e2e_cli |  |

### sso-tab-backoff_TC_001 — Idle proxy daemon with an expired session: watcher health checks open no sign-in tab

**Preconditions**

- proxy daemon started from the built CLI with a stored SSO cookie the upstream no longer accepts
- upstream answers every request with an oauth2-proxy redirect to /oauth2/start
- no sign-in lock on disk; browser opener stubbed and counted

1. start the proxy daemon and leave it idle for at least two watcher ticks (about 70 s) → the daemon stays up on its port
2. read the upstream request log → the watcher's deep checks reached the upstream as GET /v1/llm_models without the x-codemie-health-check header
3. count sign-in processes and browser opens → zero sign-in processes started, zero browser opens, no sign-in lock written
4. read the daemon state file → health is unhealthy and healthReason contains 'SSO session expired'; the reported symptom (a new tab every few minutes while idle) does not occur

- Verification: count spawn events from the opener stub, read the mock upstream's request log and the daemon state file
- Disposition: automate — run by verification

### sso-tab-backoff_TC_002 — First background expiry opens one tab; background requests inside the 15-minute backoff open none

**Preconditions**

- proxy daemon running against the expired-session upstream
- browser opener stubbed and counted

1. with no lock on disk, send GET /v1/llm_models through the proxy with the gateway key → 401 with the session-expired text; exactly one sign-in process and one browser open
2. replace the lock with one unanswered attempt (dead process) that failed 14 minutes ago, then send GET /v1/llm_models → 401 saying the previous sign-in did not complete; no new browser open
3. replace the lock with one unanswered attempt that failed 16 minutes ago, then send GET /v1/llm_models → 401 saying a sign-in window was opened; exactly one new browser open; the new lock carries priorUnanswered 1

- Verification: pre-written lock files with past timestamps in the scratch CODEMIE_HOME; count opener-stub events per step
- Disposition: automate — run by verification

### sso-tab-backoff_TC_003 — Background backoff doubles to 30 then 60 minutes and stays capped at 60

**Preconditions**

- proxy daemon running against the expired-session upstream
- browser opener stubbed and counted

1. lock with streak 2 (priorUnanswered 1) whose attempt started 29 minutes ago; send GET /v1/llm_models → no browser open
2. same lock started 31 minutes ago; send GET /v1/llm_models → one browser open
3. lock with streak 3 started 59 minutes ago, then 61 minutes ago; send GET /v1/llm_models each time → no open at 59 minutes, one open at 61 minutes
4. lock with streak 4 started 59 minutes ago, then 61 minutes ago; send GET /v1/llm_models each time → no open at 59 minutes, one open at 61 minutes (the wait stays 60, not 120); tabs at 0, 15, 45 and 105 minutes give at most 4 in 2 hours

- Verification: pre-written lock files with past timestamps; opener-stub event count per step
- Disposition: automate — run by verification

### sso-tab-backoff_TC_004 — After 5 unanswered sign-ins background traffic opens no tab, even a day later

**Preconditions**

- proxy daemon running against the expired-session upstream
- browser opener stubbed and counted

1. lock with streak 5 (priorUnanswered 4) whose attempt started 24 hours ago; send GET /v1/llm_models → 401, no browser open
2. send POST /v1/messages/count_tokens through the proxy → 401, no browser open (token counting is background traffic)

- Verification: pre-written lock file; opener-stub event count
- Disposition: automate — run by verification

### sso-tab-backoff_TC_005 — A model call through the proxy starts a sign-in at once during the backoff and at the cap, and resets the count

**Preconditions**

- proxy daemon running against the expired-session upstream
- browser opener stubbed and counted

1. lock with streak 1 that failed 2 minutes ago (backoff active); send POST /v1/messages → 401 saying a sign-in window was opened; one browser open; new lock has priorUnanswered 0
2. lock with streak 5 started 24 hours ago (cap reached); send POST /v1/chat/completions?x=1 → one browser open at once; new lock has priorUnanswered 0

- Verification: pre-written lock files; opener-stub event count and the lock written after each request
- Disposition: automate — run by verification

### sso-tab-backoff_TC_006 — A model call while a sign-in is running reuses it instead of opening a second tab

**Preconditions**

- proxy daemon running against the expired-session upstream
- a sign-in process started by the proxy is still waiting for its callback

1. send POST /v1/messages while the sign-in process is alive → 401 saying a browser sign-in is already in progress; no new browser open

- Verification: opener-stub event count before and after; 401 message text
- Disposition: automate — run by verification

### sso-tab-backoff_TC_007 — Prompt-time hook auth gate starts a sign-in at once while background sign-ins are capped

**Preconditions**

- stored SSO cookie for the mock CodeMie URL
- the expired-session marker written by the proxy
- lock with streak 5 (cap reached)
- browser opener stubbed and counted

1. run `codemie hook` with a UserPromptSubmit event for an SSO session on the mock URL → exit code 2 (prompt blocked) with stderr saying a sign-in window was opened
2. count browser opens and read the lock → one browser open; the lock was replaced with priorUnanswered 0

- Verification: CLI exit code and stderr; opener-stub count; lock file
- Disposition: automate — run by verification

### sso-tab-backoff_TC_008 — `codemie profile login` opens a sign-in at once at the cap, and its completion resets the count

**Preconditions**

- lock with streak 5 from a finished attempt
- browser opener stubbed and counted
- upstream accepts the fresh cookie the callback delivers

1. run `codemie profile login --url <mock>` → 'Opening browser for authentication' printed and one browser open at once
2. deliver the sign-in callback with a fresh cookie → exit 0 with 'SSO authentication successful'
3. read the lock and the streak record → priorUnanswered 0 and startedAt 0 in the lock; no streak record file
4. expire the session again and send a background GET /v1/llm_models through a proxy daemon → one browser open (background sign-ins are no longer held back)

- Verification: CLI output and exit code; lock and streak files; opener-stub count
- Disposition: automate — run by verification

### sso-tab-backoff_TC_009 — Completing the proxy-started sign-in recovers the proxy on the same port without a restart

**Preconditions**

- proxy daemon running against the expired-session upstream
- browser opener stubbed and counted

1. send POST /v1/messages so the proxy starts a sign-in → 401 and one browser open
2. deliver the sign-in callback with a fresh cookie the upstream accepts → the sign-in process exits 0 and the lock records succeededAt
3. send POST /v1/messages again on the same port → 200 from the upstream; daemon pid and port unchanged
4. wait for the next watcher tick and read the state file → health is ok again

- Verification: HTTP status through the proxy; daemon pid/port from the state file; lock file
- Disposition: automate — run by verification

### sso-tab-backoff_TC_010 — Daemon holding the port without credentials applies request origin, then swaps the proxy in after sign-in

**Preconditions**

- proxy daemon started with no stored SSO credentials (awaiting-login listener)
- lock with streak 1 that failed 2 minutes ago
- browser opener stubbed and counted

1. send GET /v1/llm_models with the gateway key → 401, no browser open
2. send POST /v1/analytics/events with the gateway key → no browser open
3. send POST /v1/messages with the gateway key → 401 saying a sign-in window was opened; one browser open
4. deliver the sign-in callback with a fresh cookie and wait for the watcher → the real proxy answers on the same port: POST /v1/messages returns 200

- Verification: HTTP status and text; opener-stub count; same port before and after
- Disposition: automate — run by verification

### sso-tab-backoff_TC_011 — A lock written by an older CLI still holds background sign-ins back

**Preconditions**

- proxy daemon running against the expired-session upstream
- browser opener stubbed and counted

1. write an old-format lock (no priorUnanswered, dead process) started 3 minutes ago; send GET /v1/llm_models → 401, no browser open
2. write the same lock started 16 minutes ago; send GET /v1/llm_models → one browser open

- Verification: plan Review Focus 1; pre-written old-format lock; opener-stub count
- Disposition: automate — run by verification

### sso-tab-backoff_TC_012 — Two background requests arriving together after the backoff open exactly one tab

**Preconditions**

- proxy daemon running against the expired-session upstream
- lock with streak 1 that failed 16 minutes ago

1. send two GET /v1/llm_models requests concurrently → both get 401; exactly one browser open; one answer says a window was opened, the other that a sign-in is already in progress

- Verification: plan Review Focus 2; opener-stub count; 401 texts
- Disposition: automate — run by verification

### sso-tab-backoff_TC_013 — JWT-auth proxy strips the health-check marker before the request goes upstream

**Preconditions**

- proxy daemon started with --auth-method jwt and a stored JWT for the mock URL

1. send GET /v1/llm_models with the gateway key and the x-codemie-health-check header → the upstream request log shows the request without the x-codemie-health-check header

- Verification: plan Review Focus 4; mock upstream request log
- Disposition: automate — run by verification

