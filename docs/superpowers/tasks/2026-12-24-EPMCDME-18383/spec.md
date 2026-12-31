# Background skill sync uses the launch profile

Ticket: EPMCDME-18383

## Problem

`syncRegisteredSkills` (`src/cli/commands/skills/setup/sync.ts:37-71`) builds its client with `getCodemieClient()`, which loads the active profile and uses SSO (`src/utils/sdk-client.ts:36-69`). A launch with another profile or with JWT refreshes nothing from its own backend, or writes the other backend's content. `getAuthenticatedClient` alone does not fix this: it honours the given configuration only for JWT and drops it for SSO (`src/utils/auth.ts:72-87`).

## Design

**Shared client.** `getCodemieClient` accepts an optional resolved configuration and loads the active one only when none is given. `getAuthenticatedClient` passes its configuration to it, both on the first attempt and on the retry after re-authentication.

**Sync.** `syncRegisteredSkills` takes the launch's resolved configuration instead of a profile name, does not reload it, and obtains its client from `getAuthenticatedClient` with both `nonInteractive` and `quiet`. On a JWT launch the token is used only for a CodeMie platform provider (`isCodeMiePlatformProvider`, `src/providers/core/codemie-auth-helpers.ts:119-121`: `ai-run-sso`, `bearer-auth`); with any other provider the sync is skipped with a debug log. This skip applies to JWT launches only: a launch without JWT on another provider (for example `anthropic-subscription` with a stored CodeMie login) keeps syncing with the stored SSO login. Which skills are synced, where they are written, and the rule that failures are only logged at debug level do not change.

**Callers.**
- Agent launch (`src/agents/core/BaseAgentAdapter.ts:835`): the configuration comes from `CODEMIE_PROFILE_CONFIG` (`src/agents/core/AgentCLI.ts:517`), never rebuilt from other variables, since `CODEMIE_BASE_URL` holds the local proxy URL by then. When it is missing or unreadable, the sync is skipped with a debug log; it never falls back to the active profile. The existing headless gate on this call stays.
- `codemie proxy start`/`restart` (`src/cli/commands/proxy/launch-daemon.ts:27`) and `proxy connect` (`src/cli/commands/proxy/connect-orchestrator.ts:1390`) are not covered by that gate and pass the profile configuration they already loaded.

**Flag token.** `resolveJwtToken` reads the variable named by `jwtConfig.tokenEnvVar` first (`src/providers/plugins/jwt/jwt.utils.ts:21-25`), so a custom variable or stored token would beat `--jwt-token`. In the existing `if (options.jwtToken)` block of `AgentCLI` (`src/agents/core/AgentCLI.ts:288-308`), set `jwtConfig.tokenEnvVar` to `JWT_TOKEN_DEFAULT_ENV_VAR`, keeping the other `jwtConfig` fields. This changes the in-memory launch configuration only and is never saved to the profile. The sync receives no separate token. The token is never logged.

## Acceptance criteria

Criteria 1 and 2, the two from the ticket, apply to interactive launches.

1. A launch with a named SSO profile refreshes registered skills from that profile's backend with that profile's login, while another profile is active.
2. A JWT launch on a CodeMie platform provider refreshes registered skills from the profile's `baseUrl` with the JWT token. A JWT launch on any other provider skips the sync with a debug log. A launch without JWT on another provider syncs with the stored SSO login.
3. With `--jwt-token` and a profile that has a custom `jwtConfig.tokenEnvVar`, the sync uses the flag's token, and the saved profile is unchanged. Without the flag, token lookup is unchanged.
4. The sync never prompts and shows no spinner or status lines; a missing login or token leaves the launch and the skill files as they were.
5. Skill setup and assistant setup with `--profile` use the named profile's backend; without `--profile` they use the active profile. A re-authentication retry there uses the same configuration.
6. `proxy start`, `restart` and `connect` sync with the configuration of the profile they run for.

Unit tests cover criteria 1-5 at the sync, launch and client level. Existing exact-argument assertions (`src/utils/__tests__/auth.test.ts:96`, `src/cli/commands/proxy/__tests__/index.test.ts:589`) follow the new signatures.

## Non-goals

- JWT support in the stored-login check of `proxy start`/`restart`/`connect` (`connect-orchestrator.ts:411-432`).
- Recording which profile or backend each registered skill came from, or filtering skills by profile.
- Changing `resolveJwtToken` precedence, or how setup, chat and `sdk` commands look up JWT tokens.
- Syncing on headless agent launches: `--task`, `--silent`, `--print-config`, piped input or output, and ACP (`silentMode`, `AgentCLI.ts:253-263`).
- Surfacing sync failures to the user.

## Decisions

- Fix the shared client so that sync, skill setup and assistant setup all use the named profile, over fixing only the background sync — user
- `getCodemieClient` uses the resolved launch configuration and the sync does not reload it, over calling `getAuthenticatedClient` alone, whose SSO branch reloads without the profile name — user
- On JWT launches, sync only for CodeMie platform providers, over using the JWT on `authMethod` alone; a JWT launch on a LiteLLM-style provider not refreshing is accepted — user, answers AR-1
- Keep skipping headless launches and state the ticket criteria for interactive launches, over syncing on every non-ACP launch — user, answers AR-2
- With `--jwt-token`, point the in-memory `jwtConfig.tokenEnvVar` at the default variable, over handing the token to the sync explicitly with a flag mark — user, answers AR-3
- The background sync stays quiet and non-interactive; sign-in prompts remain for interactive setup only — user
- Skip the sync when the launch configuration is unavailable, over loading the default profile
- Keep JWT support in proxy credential verification out of scope, over including it: the ticket covers agent launchers

## Risks

- `sdk` commands and assistant chat also go through `getAuthenticatedClient`, so their SSO client is now built from the configuration they loaded rather than a second load.
- A profile with no stored login for its host now gets no refresh, where it previously received the active profile's content.
- `proxy start`, `restart` and `connect` on a JWT-marked profile need the token in the environment or profile to refresh skills, even though they have just verified a stored login.
