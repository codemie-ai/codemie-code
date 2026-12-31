# Technical Research

**Task**: skills sync launch-profile auth
**Generated**: 2026-12-24
**Research path**: filesystem

---

## 1. Original Context

"CodeMie Code: background skill sync ignores the launch profile.
Context: syncRegisteredSkills (src/cli/commands/skills/setup/sync.ts) refreshes registered skills for every agent when a launcher starts.
Problem: The sync creates its API client with getCodemieClient(), which loads the default profile and uses SSO, even when the launch uses another profile or JWT authentication. Skills from the selected profile's backend are not refreshed, or the default backend's content replaces them.
Preconditions: registered skills exist; the launch uses a named non-default profile, or JWT authentication.
Expected: The launch passes its resolved configuration to the sync, and the sync uses the non-interactive authenticated client path that skill setup uses (getAuthenticatedClient), JWT included.
Affected areas: syncRegisteredSkills; getCodemieClient() and getAuthenticatedClient; agent launchers (resolved launch configuration).
Acceptance criteria: (1) A launch with a named profile refreshes skills from that profile's backend. (2) A JWT launch refreshes skills with the JWT token."

Run constraints: unit/cli tests run with `npx vitest run --project unit|cli` only; never `npm test`; the change should be as small as the acceptance criteria allow.

---

## 2. Codebase Findings

All paths are under `<repo>/src` unless stated.

### Existing Implementations

**Purpose A: refresh registered skills at launch**
- `syncRegisteredSkills(profileName?, cwd?)`, `cli/commands/skills/setup/sync.ts:37`. Loads global and local registrations, returns early when there are none, builds one client with `getCodemieClient()` (`:54`, no arguments, so not quiet), fetches `client.skills.get(id)` and rewrites each `agentTargets` entry (legacy default `claude`). All errors go to `logger.debug`.
- `profileName` only reaches `ConfigLoader.loadSkillsByScope`, which ignores it (`utils/config.ts:1503-1514`; registrations are per scope, not per profile). No registration records which profile or backend it came from, in the fields `sync.ts` reads.
- Callers (all three):
  - `agents/core/BaseAgentAdapter.ts:835`: agent launch, fire-and-forget, skipped for `silentMode` (ACP) adapters; passes `env.CODEMIE_PROFILE_NAME || 'default'`.
  - `cli/commands/proxy/launch-daemon.ts:27` (`prepareDaemonLaunch(config, profile)`, `:19`; used by `proxy start` and `proxy restart`): awaited; the loaded `config` is in scope.
  - `cli/commands/proxy/connect-orchestrator.ts:1390`: awaited in `proxy connect`; `config` is in scope.
- `syncPluginSkills` (`cli/commands/skills/setup/sync-plugin.ts:22`) runs beside the last two; it copies bundled files and calls no backend.

**Purpose B: build a CodeMie client for a given configuration**
- `getAuthenticatedClient(config, {nonInteractive, quiet})`, `utils/auth.ts:42`.
  - `config.authMethod === 'jwt'` (`:46-71`): token from `resolveJwtToken(config)`, API from `config.baseUrl`; throws `ConfigurationError` when either is missing.
  - Otherwise (`:73-86`): calls `getCodemieClient(quiet)` and **does not pass `config`**. `config` is used only for the re-auth prompt, which `nonInteractive` disables.
- `getCodemieClient(quiet = false)`, `utils/sdk-client.ts:36`: always calls `ConfigLoader.load()` itself (`:46`, no profile name, no overrides), then `resolveSSOAuth(config)` (stored login, cookies or SSO-issued JWT). No branch for `authMethod: 'jwt'` with an external token. Unless quiet, shows an `ora` spinner.
- `ConfigLoader.load()` with no name picks the local `activeProfile`, else the global active one (`utils/config.ts:704-719`), then overlays `CODEMIE_*` env (`:301`).
- `resolveJwtToken(config)`, `providers/plugins/jwt/jwt.utils.ts`: env var named by `jwtConfig.tokenEnvVar` (default `CODEMIE_JWT_TOKEN`), else `jwtConfig.token`.

**Purpose C: know the resolved launch configuration**
- `agents/core/AgentCLI.ts`: `ConfigLoader.load(configDir, {name: options.profile, ...})`; `--jwt-token` sets `process.env.CODEMIE_JWT_TOKEN` and `config.authMethod = 'jwt'` (`:288-307`); `ensureApiBase` is applied to `baseUrl` for SSO and bearer providers.
- `AgentCLI.ts:517`: `providerEnv.CODEMIE_PROFILE_CONFIG = JSON.stringify(config)`, then `adapter.run(agentArgs, providerEnv)` (`:616`). `run()` receives no config object, only env.
- `BaseAgentAdapter.buildProxyConfig` already parses `CODEMIE_PROFILE_CONFIG` back into `CodeMieConfigOptions` (`BaseAgentAdapter.ts:1282-1287`). `platformSourceFromEnv` also reads it (`providers/core/codemie-auth-helpers.ts:159-173`).
- By the time of `:835`, `env.CODEMIE_BASE_URL` has been rewritten to the local proxy URL for proxied launches (`BaseAgentAdapter.ts:1422`); `CODEMIE_PROFILE_CONFIG` keeps the original `baseUrl`.
- All `bin/codemie*.js` launchers and `bin/agent-executor.js` go through `AgentCLI`.

### Decisions Already in the Code
- Convention for command clients: `ConfigLoader.load(workingDir, {name})` then `getAuthenticatedClient(config[, {nonInteractive: true}])` (`cli/commands/skills/setup/index.ts:148-149,336-337`; `cli/commands/assistants/setup/index.ts:107-108,269-270`). Headless callers that report errors themselves also pass `quiet` (`cli/commands/sdk/utils/cli-utils.ts:27`).
- SSO client construction lives only in `getCodemieClient` (credential lookup, system proxy, network error capture, client marker `codemie-cli`). Reason for reloading config there: none found.
- Profile name reaches `run()` through env (`CODEMIE_PROFILE_NAME`), and the full config through `CODEMIE_PROFILE_CONFIG` ("Serialize full profile config for proxy plugins (read once at CLI level)", `AgentCLI.ts:516`).
- With an explicit profile name, env values do not override protected keys (`baseUrl`, `provider`, `codeMieUrl`, `authMethod`, ...) (`utils/config.ts:208-210,373-389`). Without a name they do.
- Stored SSO profiles never set `authMethod`; SSO is decided by provider (`AgentCLI.ts` comment above `ensureApiBase`). The bearer-auth setup writes `authMethod: 'jwt'` (`providers/plugins/jwt/jwt.setup-steps.ts:212`).
- Skill sync never fails a launch or a proxy command (`.catch`, `Promise.allSettled`).

### Task Statements Checked Against the Code
- "sync creates its client with getCodemieClient(), which loads the default profile and uses SSO": **holds** (`sync.ts:54`, `sdk-client.ts:46`). "Default" means the active profile of the cwd or global config, plus `CODEMIE_*` env. Additionally, `run()` does `Object.assign(process.env, env)` shortly after starting the sync without awaiting it, so which env the reload sees depends on timing.
- "refreshes registered skills for every agent when a launcher starts": **holds** for `agentTargets`; `silentMode` adapters do not sync. The sync also runs from `proxy start/restart/connect`.
- "getAuthenticatedClient is the non-interactive path skill setup uses": **partly holds**. Headless skill setup passes `nonInteractive: true` (`skills/setup/index.ts:337`); interactive setup does not (`:149`).
- "passing the resolved config and using getAuthenticatedClient gives the profile's backend" (Expected + criterion 1): **contradicted** for non-JWT auth: `auth.ts:74,83` drop `config`, and `getCodemieClient` reloads the active profile. Skill setup with `--profile` has the same behaviour for SSO.
- "JWT included" (criterion 2): **holds** for the JWT branch, given `config.authMethod === 'jwt'`, a `baseUrl` and a resolvable token.
- "The launch passes its resolved configuration": the agent launch currently passes a profile name only; the config is present in env as `CODEMIE_PROFILE_CONFIG`.

### Consumers of Changed Contracts
`getCodemieClient` (searched by name over `src`, `tests`, `bin`):
- Production: `utils/auth.ts:74,83` and `sync.ts:54` only.
- Tests: `utils/__tests__/{sdk-client,sdk-client.api,sdk-client-network-capture,network-error-sdk,auth,auth-network-capture}.test.ts`; `tests/integration/agent-{assistant,hosted-apps,skills,sso-jwt-auth}.test.ts`; `tests/setup/agent-build-setup.ts:131`. They call it with `quiet` or nothing.
- `utils/__tests__/auth.test.ts:96` asserts `getCodemieClient.mock.calls` equals `[[true], [false]]`, so an extra argument changes what it sees.

`getAuthenticatedClient` (any change to its SSO branch reaches these):
- `cli/commands/assistants/chat/index.ts:91` (config from `ConfigLoader.load(workingDir)`, no name).
- `cli/commands/assistants/setup/index.ts:108,270` and `cli/commands/skills/setup/index.ts:149,337` (named profile; today SSO ignores the name).
- `cli/commands/sdk/utils/cli-utils.ts:27` (`sdk` commands; config with no name).
- Mocked in `cli-utils.test.ts`, the assistants and skills setup `headless.test.ts` files.

`syncRegisteredSkills` signature:
- The three production callers above.
- `cli/commands/proxy/__tests__/index.test.ts:589` asserts `toHaveBeenCalledWith('test-profile', process.cwd())`.
- `cli/commands/skills/setup/__tests__/sync.test.ts` calls it `('default', dir)` and mocks `getCodemieClient` and `ConfigLoader.loadSkillsByScope`.
- Module mocks that do not check arguments: `BaseAgentAdapter.test.ts:80`, `BaseAgentAdapter.signals.test.ts:91`, `copilot-cli.spawn-boundary.test.ts:19`, proxy `start`, `restart`, `analytics-destination`, `connect-orchestrator` and `bedrock-gate` tests (the last checks call order only).

### Architecture and Layers Affected
- CLI command layer: `skills/setup/sync.ts`, `proxy/launch-daemon.ts`, `proxy/connect-orchestrator.ts`.
- Agent core: `BaseAgentAdapter.runSession`.
- Utils: `auth.ts`, `sdk-client.ts`.

### Integration Points
- CodeMie backend `skills.get` through `codemie-sdk`.
- Credential store through `resolveSSOAuth` (`providers/plugins/sso/auth/resolver.ts:67-91`): tries the profile's `baseUrl` then `codeMieUrl` for CodeMie providers, `codeMieUrl` only for others, and ignores credentials issued for a different host than the profile URL.

### Patterns and Conventions
- `@/` alias or relative imports with `.js`; errors are `ConfigurationError` / `SignInRequiredError`; diagnostics through `logger.debug`.

---

## 3. Documentation Findings

### Guides and Architecture Docs
`<repo>/.ai-run/guides/` exists; relevant: `testing/testing-patterns.md`, `security/security-practices.md`, `usage/project-config.md`, `quality-gates.md`. A search for the sync function name in the guides found nothing. `openwiki/architecture/cli-surface.md:126` states `proxy start` attempts skill sync without making failure fatal.

### Architectural Decisions
No ADR found for skill sync authentication.

### Derived Conventions
See Decisions in Section 2.

---

## 4. Testing Landscape

### Existing Coverage
- `sync.test.ts`: per-target and per-scope rewriting, no-registration early return, one failing fetch.
- `auth.test.ts`: re-auth and non-interactive behaviour of `getAuthenticatedClient`; `auth-network-capture.test.ts`: JWT branch.
- `sdk-client.test.ts`: credential lookup with mocked `ConfigLoader.load`.

### Testing Framework and Patterns
Vitest, projects `unit` (`src/**/*.test.ts`) and `cli` (`tests/integration/**`). `vi.mock` of modules, dynamic imports in some tests.

### Coverage Gaps
- No test of which profile or auth method the sync uses.
- No test asserting what `BaseAgentAdapter.run()` passes to the sync.
- `connect-orchestrator` sync arguments are not asserted.

---

## 5. Configuration and Environment

### Environment Variables
`CODEMIE_PROFILE_CONFIG`, `CODEMIE_PROFILE_NAME`, `CODEMIE_AUTH_METHOD`, `CODEMIE_JWT_TOKEN` (or the profile's `jwtConfig.tokenEnvVar`), `CODEMIE_BASE_URL`, `CODEMIE_URL`, `CODEMIE_INSECURE`.

### Configuration Files
Global `codemie-cli.config.json` in the CodeMie home and project `.codemie/codemie-cli.config.json`: profiles, active profile, `codemieSkills`.

### Feature Flags and Deployment Concerns
None found for this area.

---

## 6. Risk Indicators

- `getAuthenticatedClient` ignores `config` for non-JWT auth (Section 2, Task Statements). Speculative: switching `sync.ts` to it alone would not meet criterion 1.
- The SSO branch is shared with skills setup, assistants setup/chat and `sdk` commands (Section 2, Consumers), so behaviour there is affected by any change to it.
- `getCodemieClient` shows a spinner unless quiet, and the sync calls it non-quiet today, in the background of a launch. The default `getAuthenticatedClient` options can also prompt for re-auth.
- `CODEMIE_BASE_URL` in env is the local proxy URL after `setupProxy`; rebuilding config from env, rather than from `CODEMIE_PROFILE_CONFIG` or the loaded object, would pick it up.
- `--jwt-token` sets only `CODEMIE_JWT_TOKEN`; for a profile with a custom `jwtConfig.tokenEnvVar`, `resolveJwtToken(config)` reads the custom variable or stored token instead of the flag value.
- `proxy start/restart/connect` run `verifySsoCredentials` before the sync, with no JWT branch (`connect-orchestrator.ts:401-430`): a JWT profile without a stored login exits before syncing.
- Profiles with no stored login for their host (for example a non-CodeMie provider without `codeMieUrl`) get no client; the failure is visible only in debug logging.
- `run()` without `CODEMIE_PROFILE_CONFIG` in env (as unit tests may call it) has no launch config to pass.

---

## 7. Summary for Complexity Assessment

The change touches the CLI command layer (`sync.ts` and its three callers), agent core (one call in `BaseAgentAdapter.runSession`), and, because of how the client is built, the shared auth utilities (`utils/auth.ts`, `utils/sdk-client.ts`). The expected surface is small, about three to five production files plus their tests. The resolved configuration already exists at every call site: as an object in the two proxy paths and as `CODEMIE_PROFILE_CONFIG` in the agent launch.

There is no technical novelty. The one non-obvious point is that the client path the ticket names, `getAuthenticatedClient`, uses the passed configuration only for JWT; its SSO branch reloads the active profile through `getCodemieClient`. That function has two production consumers, while `getAuthenticatedClient` has several more, so the fix for criterion 1 reaches code shared with other commands.

Test posture is moderate: the sync, auth and SDK client modules have unit tests, but none checks profile or auth selection, and two existing assertions depend on exact call arguments (`proxy/__tests__/index.test.ts:589`, `utils/__tests__/auth.test.ts:96`). Main risks are the shared SSO branch, silent failure hiding a wrong backend, and keeping the background path quiet and non-interactive.

---

## 8. External References

None named by the task.

## Facts Added by Review

Researched for the names the spec relies on, after the analysis above was written. Read like the facts layer; where a line here contradicts one above, this one was read later.

- Production consumers: `auth.ts:74,83` and `sync.ts:54` only.
- `auth.ts:6` imports `CodeMieClient` from `codemie-sdk` as a value (eager load), unlike `sdk-client.ts`.
- Production consumers: `assistants/chat/index.ts:91`, `assistants/setup/index.ts:108,270`, `skills/setup/index.ts:149,337`, `sdk/utils/cli-utils.ts:27` (all under `src/cli/commands/`).
- Consumers seen: `auth.ts:47`, `AgentCLI.ts:403-408` (launch identity). `loadStoredJwtToken` in the same file reads the stored credential and is not used by `resolveJwtToken`.
- **Bearer-auth profiles** carry `authMethod: 'jwt'` (`jwt.setup-steps.ts:176,212`).
- **The launch hands the adapter env vars, not the config object**: `this.adapter.run(agentArgs, providerEnv, ...)` (`AgentCLI.ts:616`). The config travels as `providerEnv.CODEMIE_PROFILE_CONFIG = JSON.stringify(config)`; `CODEMIE_PROFILE_NAME = config.name || 'default'`.
