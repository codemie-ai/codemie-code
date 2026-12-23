# EPMCDME-19029 — reproduction

Branch `EPMCDME-19029` from `origin/main`, built with `tsc && tsc-alias`. Isolated `CODEMIE_HOME=/tmp/repro-19029/home`
(the real `~/.codemie` is not touched). `chooseConnectProfile({ yes: false })` from
`dist/cli/commands/proxy/connect-destination.js` is called directly, with `CI=1` and stdin closed.

Global config: `version: 2`, `activeProfile: profile-a`, two SSO profiles `profile-a` and `profile-b`
(`provider: ai-run-sso`). No `background-destination.json`.

| # | State | Active profile | Result |
|---|---|---|---|
| 1 | `proxy-connection.json` = `{"profile":"profile-b"}` | `profile-a` | chosen `profile-b`, `profileSource: "record"`. **Bug reproduced**: the record wins over the active profile. |
| 2 | no record, no stored destination | `profile-a` | non-interactive: `ConfigurationError "Several SSO-backed profiles can report background analytics: profile-a, profile-b."` In a terminal the same branch shows a list (`promptForProfile`) with the active profile preselected. **Bug reproduced**: the active SSO profile is not used. |
