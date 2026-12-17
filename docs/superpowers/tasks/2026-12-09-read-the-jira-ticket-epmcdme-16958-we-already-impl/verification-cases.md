# Verification scenarios — read-the-jira-ticket-we

4 scenarios

| ID | Title | Priority | Layer | Covers |
|---|---|---|---|---|
| read-the-jira-ticket-we_TC_001 | Headless paste login with a valid token stores credentials | P1 | e2e_cli |  |
| read-the-jira-ticket-we_TC_002 | Headless paste login rejects a token that does not decode | P2 | e2e_cli |  |
| read-the-jira-ticket-we_TC_003 | Headless paste login rejects a token without cookies or authorization | P2 | e2e_cli |  |
| read-the-jira-ticket-we_TC_004 | Browser login (no --no-browser) still starts the browser flow | P2 | e2e_cli |  |

### read-the-jira-ticket-we_TC_001 — Headless paste login with a valid token stores credentials

**Preconditions**

- no browser available (headless flow)
- CodeMie base URL answers at the configured local URL

1. run `codemie profile login --no-browser --url <base_url>` in a pseudo-terminal → a sign-in URL is printed and a hidden paste prompt appears
2. paste a token that carries session cookies at the hidden prompt → exit code 0 and 'SSO authentication successful' with 'Credentials stored securely'

- Verification: exit code and success message of the CLI run; the run uses an isolated HOME so the host profile is untouched
- Disposition: automate — critical path of the headless login

### read-the-jira-ticket-we_TC_002 — Headless paste login rejects a token that does not decode

**Preconditions**

- no browser available (headless flow)

1. run `codemie profile login --no-browser` and paste a value that is not a token three times → each attempt prints 'Invalid login token. Copy the full address from the browser and try again.'
2. after the third attempt → exit code 1 and 'SSO authentication failed' with the same message; no credentials stored

- Verification: exit code and the fixed invalid-token message; the pasted value is never echoed
- Disposition: automate — rejection path named by the feature

### read-the-jira-ticket-we_TC_003 — Headless paste login rejects a token without cookies or authorization

**Preconditions**

- no browser available (headless flow)

1. run `codemie profile login --no-browser` and paste a base64 token whose JSON has neither cookies nor authorization three times → each attempt prints 'Token missing cookies and authorization fields'
2. after the third attempt → exit code 1 and 'SSO authentication failed'; no credentials stored

- Verification: exit code and the fixed missing-credentials message, per the parser's contract
- Disposition: automate — cookie-less token rejection named by the feature

### read-the-jira-ticket-we_TC_004 — Browser login (no --no-browser) still starts the browser flow

**Preconditions**

- a desktop browser is available on the machine

1. run `codemie profile login --url <base_url>` without --no-browser → the spinner 'Launching SSO authentication...' appears and the browser login flow starts; no paste prompt

- Verification: the browser launch is the observable effect; it opens a real browser window on the host machine
- Disposition: automate — browser path must stay unchanged; run only where a browser may open

