# Background Skill Sync Uses the Launch Profile - Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task.

**Goal:** The background skill sync refreshes skills with the launch's resolved configuration (named profile or JWT).

**Architecture:** `getCodemieClient` accepts an optional configuration, `getAuthenticatedClient` forwards it, and the sync takes the configuration from its callers and goes through `getAuthenticatedClient`.

**Spec:** `spec.md` next to this plan.

## Global Constraints

- Imports use `.js` or the `@/` alias. ES modules, no `any` in production code.
- Run tests only as `npx vitest run --project unit <path>`. Never `npm test`, a bare vitest run or the `agent` project.
- Commit per task using the repository's existing convention, ticket key at the end of the subject: `fix(<scope>): <what changed> (EPMCDME-18383)`.
- The token is never logged. Which skills are synced, where they are written and debug-only failure logging do not change.
- Do not change `resolveJwtToken`, the proxy commands' stored-login check, the `silentMode` gate or skill registration records.

---

### Task 1: Shared client honours the given configuration

**Files:**
- Modify: `src/utils/sdk-client.ts:29-53`
- Modify: `src/utils/auth.ts:6,46-87`
- Test: `src/utils/__tests__/sdk-client.test.ts`
- Test: `src/utils/__tests__/auth.test.ts:96-121`

**Interfaces:**
- Produces: `getCodemieClient(quiet = false, config?: CodeMieConfigOptions): Promise<CodeMieClient>`. `getAuthenticatedClient` keeps its signature.

Test-first: yes - a passed configuration drives the credential lookup, on the first attempt and on the re-auth retry.

- [ ] **Step 1: Write the failing tests**
  - `sdk-client.test.ts`, "uses the given configuration without loading the active one": `getCodemieClient(true, given)` leaves `ConfigLoader.load` uncalled, and the credential lookup receives `given`'s URL.
  - `auth.test.ts:96`: expect `[[true, mockConfig], [false, mockConfig]]`. In the retry test (`:99`), expect both calls to equal `[false, mockConfig]`.
- [ ] **Step 2: Run both files, expect FAIL**
- [ ] **Step 3: Implement**
  - `sdk-client.ts`: call `ConfigLoader.load()` only when `config` is not given.
  - `auth.ts`: pass `config` at both `getCodemieClient` calls. So that launchers importing the sync do not load the SDK at start, make line 6 `import type` and use `const { CodeMieClient } = await import('codemie-sdk')` inside the JWT branch.
- [ ] **Step 4: Run both files plus `src/utils/__tests__/auth-network-capture.test.ts`, expect PASS**

### Task 2: Sync takes the launch configuration

**Files:**
- Modify: `src/cli/commands/skills/setup/sync.ts:31-54`
- Modify: `src/agents/core/BaseAgentAdapter.ts:834-835`
- Modify: `src/cli/commands/proxy/launch-daemon.ts:27`
- Modify: `src/cli/commands/proxy/connect-orchestrator.ts:1390`
- Test: `src/cli/commands/skills/setup/__tests__/sync.test.ts`
- Test: `src/agents/core/__tests__/BaseAgentAdapter.signals.test.ts`
- Test: `src/cli/commands/proxy/__tests__/index.test.ts:589`
- Test: `src/cli/commands/proxy/__tests__/connect-orchestrator.test.ts`

**Interfaces:**
- Consumes: Task 1.
- Produces: `syncRegisteredSkills(config: CodeMieConfigOptions, cwd?: string): Promise<void>`

Test-first: yes - the sync builds its client from the launch configuration, quietly and without prompting.

- [ ] **Step 1: Write the failing tests**
  - `sync.test.ts`: mock `@/utils/auth.js` in place of `sdk-client.js`; existing cases pass a config object. Add:
    - client requested with `(config, { nonInteractive: true, quiet: true })`;
    - `authMethod: 'jwt'` with `ai-run-sso` and `bearer-auth` syncs; with `litellm` or `anthropic-subscription` no client is requested and a debug line is logged;
    - `anthropic-subscription` without `authMethod` syncs;
    - a rejecting `getAuthenticatedClient` (missing login or token) resolves and calls no skill writer.
  - `BaseAgentAdapter.signals.test.ts`, with `silentMode: false`:
    - `CODEMIE_PROFILE_CONFIG` with `name: 'work'` and a real `baseUrl`, alongside a proxy `CODEMIE_BASE_URL`: the sync receives the parsed object and `process.cwd()`;
    - variable absent, or `'not-json'`: the sync is not called and the run completes.
  - `index.test.ts:589`: expect the loaded `test-profile` configuration object and `process.cwd()`. `connect-orchestrator.test.ts`: assert the same shape for `proxy connect`.
- [ ] **Step 2: Run the four files, expect FAIL**
- [ ] **Step 3: Implement**
  - `sync.ts`: do not reload the configuration; pass `config.name ?? 'default'` to `loadSkillsByScope`. After the no-skills return, if `config.authMethod === AuthMethod.JWT` and not `isCodeMiePlatformProvider(config.provider)`, log at debug and return. Get the client with `getAuthenticatedClient(config, { nonInteractive: true, quiet: true })` inside the existing `try`.
  - `BaseAgentAdapter.ts`: parse `env.CODEMIE_PROFILE_CONFIG` only (never rebuild it from other variables). Missing or unparsable: debug log and skip, with no parse error in the log (it can quote the token). Keep the call fire-and-forget inside the `silentMode` gate.
  - Proxy callers: pass the `config` already in scope instead of `profile`.
- [ ] **Step 4: Run the four files, expect PASS**

### Task 3: `--jwt-token` wins over a custom token variable

**Files:**
- Modify: `src/agents/core/AgentCLI.ts:288-308`
- Test: `src/agents/core/__tests__/AgentCLI-jwt-token.test.ts`
- Create: `src/agents/core/__tests__/AgentCLI-jwt-token.test.ts`

**Interfaces:**
- Consumes: `JWT_TOKEN_DEFAULT_ENV_VAR` from `src/providers/plugins/jwt/jwt.utils.ts`.

Test-first: yes - with a profile whose `jwtConfig.tokenEnvVar` is custom, the launch configuration resolves the flag's token.

- [ ] **Step 1: Write the failing test**, using the harness in `AgentCLI-model-source.test.ts` and reading `CODEMIE_PROFILE_CONFIG` from the env given to `adapter.run`. Restore `process.env` afterwards.
  - With `--jwt-token flag-token` and a custom variable holding another token: `resolveJwtToken(parsed)` is `'flag-token'`, other `jwtConfig` fields are kept, and `ConfigLoader.saveProfile` is not called.
  - Without the flag: `jwtConfig` equals the profile's.
- [ ] **Step 2: Run it, expect FAIL**
- [ ] **Step 3: Implement** inside `if (options.jwtToken)`: `config.jwtConfig = { ...config.jwtConfig, tokenEnvVar: JWT_TOKEN_DEFAULT_ENV_VAR };` in memory only.
- [ ] **Step 4: Run it, expect PASS**
