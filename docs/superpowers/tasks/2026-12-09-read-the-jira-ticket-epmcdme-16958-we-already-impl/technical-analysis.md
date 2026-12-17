# Technical Research

**Task**: EPMCDME-16958 headless paste-back SSO login, reconciled with current main
**Generated**: 2026-12-09
**Research path**: filesystem

---

## 1. Original Context

Ticket: "Add non-interactive/device-code SSO login flow for headless machines without a local browser".
Description: There is no non-interactive authentication mode for machines with no browser (e.g. Raspberry Pi). `authenticate()` in src/providers/plugins/sso/sso.auth.ts always spawns a local HTTP callback server and opens a local browser. There is no --no-browser/headless/device-code flag (src/cli/commands/profile/auth.ts, src/bin/sso-login.ts). The OAuth redirect must land on localhost:<port> of the same machine, so printing the URL does not help on a headless box.
Requested behavior: a non-interactive authentication flow: print a URL to authenticate from any device, then accept a token pasted back on the headless machine.
References: GitHub issue codemie-ai/codemie-code#229; PR #909.

User instruction: The feature is already implemented on branch feat/EPMCDME-16958-non-browser-auth (headless paste-back login commits, e.g. c727d9f8 and later fixes 4c1abaa1, b01d4511, 27ce02cb). Since then, main changed some logic (the branch is now rebased onto current main, merge-base 37972aa7). We need to ensure the new logic works against the changed main logic and fix the tests accordingly.

Known current state: `npx vitest` on the SSO tests shows 5 failing tests in sso.auth.test.ts (line ~386 expects 'Token missing cookies field'), sso.token-parser.test.ts (lines ~120, ~125 expect /session cookies/), sso.headless-e2e.test.ts (lines ~62 and ~75 — a token typed into the real paste prompt is rejected, returns success:false). The source MISSING_CREDENTIALS = 'Token missing cookies and authorization fields' lives in sso.token-parser.ts. On main, sso.auth.ts throws 'Token missing cookies and authorization fields'. There is also one uncommitted staged change in src/providers/plugins/sso/sso.setup-steps.ts (a stray newline in a console.log string) — not part of the logic.

Repository: C:\Projects\Epam\codemie-code-dev\codemie-code. Run dir: docs/superpowers/tasks/2026-12-09-read-the-jira-ticket-epmcdme-16958-we-already-impl/ (write technical-analysis.md there; do NOT write tests or run tests in this research step, just analyze). Use the bash shell syntax only.

Research goals for technical-analysis.md:
1. Codebase Findings: the headless/paste-back flow files on this branch vs main — sso.auth.ts, sso.token-parser.ts, sso.setup-steps.ts, the paste prompt, detached login, and the CLI entry points. Identify what main changed in the SSO auth/token logic that the branch code now conflicts with (use git diff main...HEAD and git log main..HEAD / HEAD..main as needed, read-only git only).
2. Risk Indicators: list risks (auth, security of token handling, regressions in browser login).
3. Decisions Already in the Code: existing decisions (token format, error messages, cookie vs JWT handling).
4. Task Statements Checked Against the Code: for each requirement above, whether the code satisfies it, and where the failing tests disagree with the code (which side is right per the requirement).

Sections 6 and 7 must be the ones the caller reads as a digest, so make sure a clear digest is returned (≤400 words). Return the digest only.

---

## 2. Codebase Findings

### Existing Implementations

Purpose: a user on a machine with no local browser completes SSO login and the credential is stored.

- Headless paste-back login (implemented on branch, not on main):
  - `CodeMieSSO.authenticate()` branch on `config.headless` — `src/providers/plugins/sso/sso.auth.ts:52-57`. Refuses `headless && quiet` at line 47-49.
  - `authenticateHeadless()` — `sso.auth.ts:~160-200`. Prints a sign-in URL with a random fake port (49152–65151, never bound), then loops up to `HEADLESS_MAX_ATTEMPTS = 3` (`sso.auth.ts:36`) calling `promptForPastedToken` then `parseSSOToken(..., { requireLocalRedirect: true })`. Overall deadline `HEADLESS_DEFAULT_TIMEOUT_MS = 300000` (`sso.auth.ts:37`) unless `config.timeout` is set.
  - `promptForPastedToken()` — `src/providers/plugins/sso/sso.paste-prompt.ts` (no-echo raw-mode TTY read; `MAX_PASTE_LENGTH = 16 KB`; fixed messages `TIMEOUT_MESSAGE`, `ABORT_MESSAGE`, `INPUT_CLOSED_MESSAGE`, `PASTE_TOO_LONG_MESSAGE`; fails with `NO_TTY_MESSAGE` from `src/utils/interactive.ts` when stdin or stdout is not a TTY).
  - `parseSSOToken()` and `MISSING_CREDENTIALS` / `INVALID_TOKEN` — `src/providers/plugins/sso/sso.token-parser.ts:43-46` (INVALID_TOKEN), `:46` (MISSING_CREDENTIALS = 'Token missing cookies and authorization fields'), decode at `:~118-143`, `parseSSOToken` at `:156`. Consumers: `sso.auth.ts:191` (paste flow) and `sso.auth.ts:292` (browser callback).
- Browser login (main behaviour, kept on branch):
  - Local callback server `startLocalServer()` and `waitForCallback()` in `sso.auth.ts`; `authenticateViaBrowser()` opens `explorer.exe` on win32 or `open()` elsewhere (`sso.auth.ts:~112-135`).
  - Browser callback decode: `CodeMieSSO.handleCallback()` — `sso.auth.ts:276-~305`. Pre-checks `token`/`auth`/`data` params (keeps `'Missing token parameter in OAuth callback'`), then delegates to `parseSSOToken(url.href, { unboundedFetch: true, onDecodeError: <parser's own error> })`.
  - Callback HTML: `src/providers/plugins/sso/sso.callback-pages.ts` (`callbackResultPage`, `callbackErrorPage`), extracted from `sso.auth.ts` on branch commit 27ce02cb. Main had these inline.
- Credential storage (shared by both flows): `storeIfSuccessful()` in `sso.auth.ts` calls `storeSSOAuth()` (`src/providers/plugins/sso/auth/resolver.ts:112`), which picks cookie vs JWT via strategies and clears the other slot.
- Entry points:
  - `src/cli/commands/profile/auth.ts:12-28` (login: `--no-browser`, alias `--headless`), `:63-64` (refresh), `handleLogin` at `:77`, `sso.authenticate` at `:92`; `process.exitCode = 1` on failure when headless (`:113`, `:119`).
  - Setup: `src/providers/plugins/sso/sso.setup-steps.ts:166` (`getCredentials(_isUpdate, options.headless)`), choice `paste` at `:327`, `sso.authenticate` at `:340`.
  - Detached re-auth hint: `src/providers/plugins/sso/sso.detached-login.ts:415` (HEADLESS_HINT appended).
  - `src/bin/sso-login.ts:22` calls `authenticate()` with no headless option (no flag on this bin entry).
  - `src/providers/core/codemie-auth-helpers.ts:96` calls `sso.authenticate` (no headless).
- None found for: a headless flag on `src/bin/sso-login.ts` (searched `headless|no-browser|argv` in that file).

Distance from purpose: the paste-back path exists end to end on the branch; the only failing parts are test expectations and the test mock (see Section 4).

### Decisions Already in the Code

- Token format: base64 of JSON `{ cookies?: Record<string,string>, authorization?: string }`. Decoded by `decodeToken()` in `sso.token-parser.ts` (`:~118-143`); main decoded the same way in `sso.auth.ts` (`main:src/providers/plugins/sso/sso.auth.ts:~278-290`). Branch adds `safeDecodeURIComponent` and `' '` to `'+'` normalisation (`sso.token-parser.ts` decode). Alternative not chosen: none recorded.
- Error text: the fixed `MISSING_CREDENTIALS` string is the main browser-callback text, reused by the paste flow (`sso.token-parser.ts:43-46`). Recorded reason in code comment: "Same text the browser callback always returned, so both flows report it identically" (`sso.token-parser.ts:44`). Browser path keeps its original texts (`sso.auth.ts` handleCallback comment, "The browser path keeps its original failure texts").
- Cookie vs JWT: cookies preferred. `decodeToken` sets cookies only when `hasUsableCookies` AND every value is a string (`sso.token-parser.ts`, decode). `authorization` is trimmed and `Bearer ` stripped to a raw JWT. `storeSSOAuth` picks one strategy and clears the other (`resolver.ts:112-129`). `firstAcceptedOffer` only probes when a second offer exists (`resolver.ts:140-150`).
- Config fetch: `parseSSOToken` fetches `config.js` with a 5000 ms timeout (`fetchTimeoutMs` default) on the paste flow; the browser callback passes `unboundedFetch: true` to keep main's unbounded fetch.
- Redirect host allow-list for paste: `localhost`, `127.0.0.1`, `[::1]` (`sso.token-parser.ts` LOCAL_CALLBACK_HOSTS), enforced only when `requireLocalRedirect` is true (paste flow only).
- Bounded paste: 3 attempts (`sso.auth.ts:36`), 16 KB line limit (`sso.paste-prompt.ts` MAX_PASTE_LENGTH), no-echo via raw mode.
- `quiet` is refused with headless (`sso.auth.ts:47-49`) because the URL must be printed.
- Cancellation: browser path uses AbortError; paste path uses `ConfigurationError(ABORT_MESSAGE)`; `mapAuthError()` maps both to 'Authentication cancelled by user' (`sso.auth.ts`, `mapAuthError`).

### Task Statements Checked Against the Code

- "There is no --no-browser/headless/device-code flag in src/cli/commands/profile/auth.ts": contradicted by the current tree. `profile/auth.ts:27-28` and `:63-64` define `--no-browser` and `--headless`. `src/bin/sso-login.ts:22` still has no flag (holds for that file only).
- "authenticate() always spawns a local HTTP callback server and opens a local browser": holds for `main`; contradicted on the branch, where `authenticateViaBrowser()` runs only when `headless` is not set (`sso.auth.ts:52-57`).
- "Print a URL to authenticate from any device, then accept a token pasted back": holds on branch (`sso.auth.ts`, `authenticateHeadless`; `sso.paste-prompt.ts`). The URL points at a fake, unbound localhost port, which the ticket's redirect model requires.
- "The OAuth redirect must land on localhost:<port>": holds; the paste flow accepts only `localhost`, `127.0.0.1`, `[::1]` redirects (`sso.token-parser.ts` LOCAL_CALLBACK_HOSTS, `requireLocalRedirect`).
- Test expectation `'Token missing cookies field'` (`src/providers/plugins/sso/__tests__/sso.auth.test.ts:386`): contradicted by the code. Code and main both emit `'Token missing cookies and authorization fields'` (`sso.token-parser.ts:46`; `main:sso.auth.ts:289`). The requirement for browser login is main's behaviour ("keeps the original missing-cookies text" per the test's own title), so the code side is the one the requirement supports. The test is wrong.
- Test expectations `/session cookies/` (`src/providers/plugins/sso/__tests__/sso.token-parser.test.ts:120,125`): contradicted. The string "session cookies" appears in no `src/` error message (grep of `src/`). The parser throws `MISSING_CREDENTIALS` for non-string cookie values and empty cookies (`sso.token-parser.ts` decode). The test is wrong.
- e2e test expectation `success: true` after typing a token into the real prompt (`src/providers/plugins/sso/__tests__/sso.headless-e2e.test.ts:~62,~75`): contradicted by the test's mock, not by the code. See Consumers below.
- Behaviour change on the browser callback (not stated by the ticket): cookies whose values are not all strings are now rejected with `MISSING_CREDENTIALS` when no JWT is present (`sso.token-parser.ts` decode). Main passed such a payload to `hasUsableCookies`, which only checks the header build, so non-string values were stringified (`String(value)`) into the Cookie header.

### Consumers of Changed Contracts

Changed contract A: `MISSING_CREDENTIALS` text and the browser-callback error text.
- `sso.auth.test.ts:294` expects `'Token missing cookies and authorization fields'`: holds.
- `sso.auth.test.ts:386` expects `'Token missing cookies field'`: does not hold (see Section 4).
- `sso.token-parser.test.ts:120,125` expect `/session cookies/`: does not hold.

Changed contract B: `storeSSOAuth` / credential strategies, reached on every successful login (`sso.auth.ts` `storeIfSuccessful`).
- `src/providers/plugins/sso/auth/strategies/jwt.strategy.ts:41-50` `clear(url)` calls `store.clearJWTCredentials(url)` and `store.retrieveJWTCredentials(undefined, ...)`.
- `sso.headless-e2e.test.ts:12-19` mocks `CredentialStore.getInstance()` with only `retrieveSSOCredentials`, `clearSSOCredentials`, `storeSSOCredentials`. The JWT methods are absent. Because a cookie-only callback has no alternative offer, `storeSSOAuth` skips the probe, saves the cookie, then calls the JWT strategy's `clear(url)` (`resolver.ts:123-126`), which throws a TypeError on the missing method. `authenticateHeadless` returns that as `success: false` via `mapAuthError` (`sso.auth.ts`). This is the cause of the e2e failures and is inferred from reading the code, not from a test run.

Changed contract C: `CodeMieSSO.authenticate()` signature and result shape.
- Callers: `src/cli/commands/profile/auth.ts:92`, `src/providers/plugins/sso/sso.setup-steps.ts:340`, `src/bin/sso-login.ts:22`, `src/providers/core/codemie-auth-helpers.ts:96`. None pass `quiet` together with `headless`. Existing callers unchanged on the non-headless path.

Changed contract D: `handleCallback` (browser) now delegates to `parseSSOToken`. Test `sso.auth.test.ts` exercises it via `CallbackHandler` cast (`sso.auth.test.ts` ~370-390).

### Architecture and Layers Affected

- CLI: `src/cli/commands/profile/auth.ts`, `src/cli/commands/setup.ts` (branch diff: `--no-browser` threaded to setup), `src/bin/sso-login.ts`.
- Provider plugin (SSO): `sso.auth.ts`, `sso.token-parser.ts`, `sso.paste-prompt.ts`, `sso.callback-pages.ts`, `sso.setup-steps.ts`, `sso.detached-login.ts`.
- Credential layer: `src/providers/plugins/sso/auth/resolver.ts`, `auth/strategies/cookie.strategy.ts`, `auth/strategies/jwt.strategy.ts`, `src/utils/security.ts` (`CredentialStore`).
- Other provider: `src/providers/plugins/anthropic-subscription/anthropic-subscription.setup-steps.ts` (branch diff adds headless guidance).

### Integration Points

- Backend: `${apiUrl}/config.js` GET (5 s timeout on paste, unbounded on browser callback) with cookie or Bearer header.
- Analytics: `clearAnalyticsAuthStatus()` after successful store (`sso.auth.ts` storeIfSuccessful); `withVerifiedOwner()` (`src/providers/core/credential-owner.js`).
- OS: `process.stdin.setRawMode` in the paste prompt; `process.once('SIGINT'/'SIGTERM')` in `authenticate()`.

### Patterns and Conventions

- Fixed error strings, no echo of pasted input (`sso.token-parser.ts` header comment; `sso.paste-prompt.ts` header).
- `ConfigurationError` for user-facing parser/prompt errors; generic `Error` on the browser callback path (main convention, kept).
- Strategy pattern for credential storage (`STRATEGIES` in `auth/`).

---

## 3. Documentation Findings

### Guides and Architecture Docs

- `docs/AUTHENTICATION.md` (+26 lines on the branch) and `docs/COMMANDS.md` (+7 lines) describe the `--no-browser` flow.
- `.ai-run/guides/` not checked in this run (task scope is the SSO module; the repo's AGENTS.md routes SSO to external-integrations.md).

### Architectural Decisions

- `docs/superpowers/tasks/2026-11-24-implement-epmcdme-16958/` holds the branch's spec.md, plan.md, technical-analysis.md and decisions.jsonl (not re-read here).

### Derived Conventions

- Browser and headless flows share `parseSSOToken` (after the branch change) and `storeSSOAuth`.
- Tests mock `CredentialStore.getInstance()` per file; the e2e mock is incomplete relative to the strategies it exercises.

---

## 4. Testing Landscape

### Existing Coverage

- `sso.auth.test.ts` (browser callback + headless hardening, branch adds ~174 lines).
- `sso.token-parser.test.ts` (branch adds 183 lines; hardening describe at ~line 113).
- `sso.paste-prompt.test.ts` (branch adds 180 lines).
- `sso.headless-e2e.test.ts` (branch adds 93 lines; real paste prompt, stubbed store/fetch).
- `sso.detached-login.test.ts`, `sso.setup-steps.test.ts`, `profile/__tests__/auth.test.ts`, `setup-headless.test.ts`, `anthropic-subscription.headless.test.ts`.

### Testing Framework and Patterns

- Vitest; `vi.hoisted` + `vi.mock('@/utils/security.js')`; `vi.stubGlobal('fetch', ...)`; `Object.defineProperty(process.stdin, 'isTTY' ...)` for TTY fakes.

### Coverage Gaps

- No test in the SSO set covers a cookie-plus-JWT callback through `storeSSOAuth` with a complete CredentialStore mock.
- The non-string-cookie rejection on the browser callback path has tests only in the token-parser file (hardening describe), not in sso.auth.test.ts.

---

## 5. Configuration and Environment

### Environment Variables

- None in the SSO headless path. `process.stdin` / `process.stdout` TTY state is the only runtime input besides the pasted value.

### Configuration Files

- `config.example.json` and `.codemie/` not relevant to this change.

### Feature Flags and Deployment Concerns

- No feature flag. `--no-browser` / `--headless` are CLI options only (`profile/auth.ts:27-28,63-64`).
- Secrets: the pasted value is a credential; no-echo raw mode (`sso.paste-prompt.ts`). The printed sign-in URL is not secret; the redirect address after sign-in carries the token (printed warning at `sso.auth.ts` authenticateHeadless).
- Working tree: `src/providers/plugins/sso/sso.setup-steps.ts` is staged (index differs from HEAD only by removing the newline inside the `chooseProject` console.log string at about line 140). Working tree equals index.

---

## 6. Risk Indicators

- Test/mock drift: the e2e mock of `CredentialStore` omits `storeJWTCredentials`, `clearJWTCredentials`, `retrieveJWTCredentials`; the cookie-only path reaches the JWT clear and fails (`sso.headless-e2e.test.ts:12-19`, `jwt.strategy.ts:41-50`, `resolver.ts:123-126`).
- Stale test wording: `sso.auth.test.ts:386` and `sso.token-parser.test.ts:118-125` assert strings that the code does not emit (see Section 2, Task Statements Checked Against the Code).
- Browser-path behaviour change: non-string cookie values are now rejected on the browser callback (`sso.token-parser.ts` decode); main stringified them. Covered only in token-parser tests.
- Browser-path behaviour change: base64 `+` restoration and percent-decoding now run on the browser callback too (`sso.token-parser.ts` decode). Main used URLSearchParams without `+` restoration. This is a fix for tokens containing `+`, but it changes browser-path inputs.
- Token exposure: the redirect address carries the token and printed guidance tells the user to clear history. Anything listening on the fake local port can read it. A non-localhost redirect is rejected only by `requireLocalRedirect` on the paste flow; it is not applied to browser callbacks (where the server is local anyway).
- Quiet/headless exclusion is enforced by a return before handlers are registered (`sso.auth.ts:47-49`); a caller combining the two gets an error, not a hang.
- Random fake port (`sso.auth.ts`, `fakePort`) is never bound: a real localhost listener on that port would receive the token. Pre-existing risk class, noted in the printed guidance.
- Paste prompt TTY dependence: fails fast without TTY (`sso.paste-prompt.ts` assertCanPrompt). No CI path exercises the real prompt except the e2e test that fakes TTY.
- The staged `sso.setup-steps.ts` change is unrelated to the logic and should be committed or dropped with the same change set.
- Ticket references (GitHub #229, PR #909) were not reachable from this filesystem run; their content is unverified.

---

## 7. Summary for Complexity Assessment

The change touches the CLI (`profile/auth.ts`, `setup.ts`, `sso-login.ts`), the SSO provider plugin (`sso.auth.ts`, `sso.token-parser.ts`, `sso.paste-prompt.ts`, `sso.callback-pages.ts`, `sso.setup-steps.ts`, `sso.detached-login.ts`), and the credential resolver and strategies (`auth/resolver.ts`, `auth/strategies/*`). The branch diff against main is 14 files, 1475 insertions and 266 deletions, and the feature code is already present. The remaining work is test reconciliation: three test assertions use wording the code does not emit, and one e2e mock omits the JWT store methods that a cookie-only login now reaches through the strategy clear step.

Technical novelty is moderate: a no-echo raw-mode prompt and a fake-port printed URL are new in this codebase; the token format and credential storage are existing. Test coverage is broad (about 680 lines of new tests) but one mock is incomplete and the token-parser and callback message assertions are stale. The browser-callback path changed on the branch (shared parser, non-string cookie rejection, `+` restoration), so browser-login regression risk is real even though the failing tests are all headless or wording tests.

Key risks: browser callback behaviour drift from main, token exposure via the printed redirect and any listener on the fake port, and an incomplete e2e mock that masks the real credential path.

---

## 8. External References

- GitHub issue codemie-ai/codemie-code#229 and PR #909: named by the task. Not reachable from the filesystem; no network lookup was made in this run. Status: unresolved (no local copy). Facts from them are unverified here.
- No local paths named by the task.
