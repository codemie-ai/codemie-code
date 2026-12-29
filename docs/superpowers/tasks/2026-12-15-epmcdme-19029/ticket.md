# EPMCDME-19029 (Bug) — [CLI] codemie proxy connect ignores the active profile and silently reuses the profile from an earlier proxy connection record

User instruction: first reproduce the issue and run an architecture review before implementation. It is crucial not to break or affect existing working logic for profiles.

## Environment
- @codemieai/code 0.17.7 (main, commit 9ccf5cc5), macOS
- Several SSO-backed profiles; ~/.codemie/proxy-connection.json left by an earlier proxy start / restart --profile / connect

## Steps to reproduce
1. Have two SSO profiles, A and B. Run a proxy command with B once (e.g. codemie proxy restart --profile B), so ~/.codemie/proxy-connection.json records "profile": "B"
2. codemie profile switch A
3. codemie proxy connect --claude-otlp (no --profile)

## Actual result
Connect runs on profile B, the one saved in proxy-connection.json, not the active profile A. Without --verbose it only prints "Using profile: B", with no hint why. With --verbose the source is shown as "proxy connection". Switching the active profile has no effect on connect until the record is removed or --profile is passed.
Confirmed with an isolated CODEMIE_HOME: activeProfile = project-prod, proxy-connection.json profile = prod-router-renamed -> chooseConnectProfile() returns prod-router-renamed, profileSource 'record'.
When there is no record and no stored destination, and several SSO profiles exist, connect instead asks the user to pick from a list rather than using the active SSO profile.

## Expected result
With no --profile, connect uses the active profile when it is SSO-backed (this is what codemie profile status shows and what the user just switched to). If a different profile is recorded from an earlier connection, connect tells the user and asks (or at least prints, without --verbose, that the profile comes from the existing proxy connection and how to change it).

## Root cause
chooseConnectProfile() (src/cli/commands/proxy/connect-destination.ts) resolves the profile in this order: --profile, then readConnectionRecord().profile, then the stored destination + active profile, then --yes active, then the only SSO profile, then promptForProfile() list. The active profile is consulted only after the record, and with no record and several SSO profiles it is only the preselected item of a list.

## Impact
Background analytics and client routing go to a different profile, project and environment than the one the user selected, with no visible warning.
