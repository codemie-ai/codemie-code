# EPMCDME-16958 Headless Login Test Reconciliation Implementation Plan

**Goal:** Make the branch's headless paste-back SSO login tests agree with the current code (which already matches main's changed auth/token logic), and cover the browser-callback behaviour the branch changed in shared parsing.

**Architecture:** The feature code is already on the branch and stays as is. All edits are to three test files under `src/providers/plugins/sso/__tests__/`, plus one added browser-callback test block in `sso.auth.test.ts`. No file under `src/` changes.

**Tech Stack:** TypeScript, Vitest (`vi.mock`, `vi.hoisted`, `vi.stubGlobal`).

**Spec:** None. The requirements are inline; see Acceptance criteria.

Commits, if any, follow the repository convention. This plan prescribes none; the caller owns git.

## Global Constraints

- Edit test files only: `src/providers/plugins/sso/__tests__/*.test.ts`.
- Do not touch `src/providers/plugins/sso/sso.setup-steps.ts` (staged, out of scope).
- Shell commands use bash syntax.

## Review Focus

- Browser callback with non-string cookie value must fail, not stringify into the Cookie header. Owned by Task 4.
- Base64 token containing `+` pasted raw into a browser callback query must decode intact (no space substitution). Owned by Task 4.
- Empty cookies object must fail on the paste path. Owned by Task 2 (existing test, wording only).
- Token with only `authorization` and no cookies on the browser callback must not be rejected with a cookie-specific message. Owned by Task 1 (characterized by the existing missing-cookies test).
- Paste of a full redirect URL with an encoded token must store credentials once. Owned by Task 3 (existing second e2e test).

---

## Acceptance criteria

- `sso.auth.test.ts` browser missing-cookies test expects the text the code emits, `Token missing cookies and authorization fields`.
- `sso.token-parser.test.ts` hardening tests for non-string and empty cookies expect the `MISSING_CREDENTIALS` text.
- `sso.headless-e2e.test.ts` paste tests store credentials for a cookie-only token and return `success: true`.
- `sso.headless-e2e.test.ts` `CredentialStore` mock provides the JWT store methods used by the credential strategies.
- Browser-callback tests cover non-string cookie rejection and `+` restoration.
- All five previously failing tests pass, and no previously passing test regresses.
- No file under `src/` is changed; `sso.setup-steps.ts` is unchanged.

---

### Task 1: Browser missing-cookies wording

**Files:**
- Modify: `src/providers/plugins/sso/__tests__/sso.auth.test.ts:386`

**Interfaces:**
- Consumes: `CallbackHandler` cast and `handleCallback` (existing in the file).
- Produces: none.

Test-first: yes — "keeps the original missing-cookies text on the browser callback" fails because it expects `Token missing cookies field`.

- [ ] **Step 1: Run the file and confirm the failure**

Run: `npx vitest run src/providers/plugins/sso/__tests__/sso.auth.test.ts -t "missing-cookies"`
Expected: FAIL, received `Token missing cookies and authorization fields`.

- [ ] **Step 2: Change the expected error string at line 386 to `'Token missing cookies and authorization fields'`**

Keep the assertion shape and test name. Only the string changes.

- [ ] **Step 3: Run the same command**

Expected: PASS.

---

### Task 2: Parser hardening wording

**Files:**
- Modify: `src/providers/plugins/sso/__tests__/sso.token-parser.test.ts:120,125`

**Interfaces:**
- Consumes: `parseSSOToken` (`src/providers/plugins/sso/sso.token-parser.ts:156`); `MISSING_CREDENTIALS` text at `sso.token-parser.ts:46`.
- Produces: none.

Test-first: yes — "rejects a cookies object with a non-string value" and "rejects an empty cookies object" fail because they match `/session cookies/`, which no source message contains.

- [ ] **Step 1: Run the file and confirm both fail**

Run: `npx vitest run src/providers/plugins/sso/__tests__/sso.token-parser.test.ts -t "hardening"`
Expected: FAIL on both `/session cookies/` assertions.

- [ ] **Step 2: Replace `/session cookies/` at lines 120 and 125 with a pattern matching `Token missing cookies and authorization fields`**

Keep the rejects assertion and both test names.

- [ ] **Step 3: Run the same command**

Expected: PASS.

---

### Task 3: E2E credential mock and paste tests

**Files:**
- Modify: `src/providers/plugins/sso/__tests__/sso.headless-e2e.test.ts:12-19` (mock factory)
- Verify against: `src/providers/plugins/sso/auth/strategies/jwt.strategy.ts:41-50`, `src/providers/plugins/sso/auth/resolver.ts:112-129`

**Interfaces:**
- Consumes: `CredentialStore.getInstance()` methods used by `storeSSOAuth` and the JWT strategy `clear(url)`.
- Produces: none.

Test-first: yes — "stores credentials from a token typed into the real prompt" and "accepts a full redirect address and stores credentials once" fail with `success: false`.

- [ ] **Step 1: Run the file and capture the failure reason**

Run: `npx vitest run src/providers/plugins/sso/__tests__/sso.headless-e2e.test.ts`
Expected: FAIL with `success: false`. The root cause is inferred from code reading and is not yet confirmed. Confirm that the failure is a TypeError on a missing JWT store method. If it is anything else, stop and report to the caller. Do not edit `src/`.

- [ ] **Step 2: Add `storeJWTCredentials`, `clearJWTCredentials`, and `retrieveJWTCredentials` as `vi.fn()` in the mock factory at lines 12-19**

Keep the existing three methods and the `storeSSOCredentials` hoisted spy.

- [ ] **Step 3: Run the same command**

Expected: PASS for all tests in the file, including the invalid-token test.

---

### Task 4: Browser-callback characterization for shared parsing

**Files:**
- Modify: `src/providers/plugins/sso/__tests__/sso.auth.test.ts` (add two `it` blocks in the browser-callback describe, near lines 370-390)
- Verify against: `src/providers/plugins/sso/sso.token-parser.ts` decode (non-string cookie rejection; `+` and space normalisation); `sso.auth.ts` `handleCallback` (~276-305)

**Interfaces:**
- Consumes: `CallbackHandler` cast and `handleCallback` (existing); `CodeMieSSO` with `codeMieUrl` set.
- Produces: none.

Test-first: no — these characterize browser behaviour the branch already implements; they should pass on first run. If one fails, report the failure to the caller rather than changing `src/`.

- [ ] **Step 1: Add a test that a callback token whose cookies contain a non-string value returns `{ success: false, error: 'Token missing cookies and authorization fields' }`**

Use a base64 JSON payload like the one at line 384 but with a nested object value.

- [ ] **Step 2: Add a test that a base64 token containing `+` passed unencoded in the callback query decodes to the expected cookies**

Pick a cookie value whose base64 form contains `+`, check that it does, and put the token into the URL without `encodeURIComponent`. Assert `success: true` and the expected `cookies`.

- [ ] **Step 3: Run the file**

Run: `npx vitest run src/providers/plugins/sso/__tests__/sso.auth.test.ts`
Expected: PASS.

---

### Task 5: Final targeted run

Test-first: no — verification only, no new behaviour.

- [ ] **Step 1: Run the three named test files together**

Run: `npx vitest run src/providers/plugins/sso/__tests__/sso.auth.test.ts src/providers/plugins/sso/__tests__/sso.token-parser.test.ts src/providers/plugins/sso/__tests__/sso.headless-e2e.test.ts`
Expected: all tests PASS, with no failures.

- [ ] **Step 2: Confirm no `src/` change**

Run: `git status --short src/`
Expected: only `M  src/providers/plugins/sso/sso.setup-steps.ts` (pre-existing staged change, untouched).

---

## Negative constraints

- Do not change `src/` logic to fit tests. Honoured by Tasks 1-5, which edit only test files. Task 3 Step 1 stops and reports if the failure is not the expected TypeError.
- Do not touch `sso.setup-steps.ts`. Honoured by Task 5 Step 2, which checks it is unchanged.
- Do not alter assertion intent, only the wording. Honoured by Tasks 1 and 2, which change only the expected strings.
- Keep the browser path's original failure texts. Honoured by Tasks 1 and 4, which assert the code's existing browser messages.
- Do not commit or push. No task performs git write operations.
- Do not write tests beyond the requested reconciliation and the Task 4 characterization. Honoured by Task 4's scope.

negative-constraints: 5 stated (listed above); each has an honouring task.
