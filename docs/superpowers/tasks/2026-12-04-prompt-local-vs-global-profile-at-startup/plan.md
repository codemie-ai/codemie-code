# Plan: choose local or global profile at agent launch (EPMCDME-18028)

Spec: `spec.md`. Commit per task using the repository's existing convention (`<type>(<scope>): <subject>`, scope from commitlint's allowed list); put `EPMCDME-18028` in the commit body footer, per `.ai-run/guides/standards/git-workflow.md`. Tests only where a task says `Test-first: yes`.

**Deliberate narrowing of the approved spec.** The spec's Behavior 11 describes a `{name, scope}` selection and a `global|local` scope option. At the plan gate the user chose a simpler shape with the same user-visible behavior: keeping the local profile needs no new input (it is today's resolution), so the only new information is "ignore the local file". That is one optional boolean on `ConfigLoader.load` (`ignoreLocalConfig`) and one env flag (`CODEMIE_IGNORE_LOCAL_CONFIG=1`). No new types or enums. Every caller and run that does not set the flag behaves exactly as today.

## Engineering constraints (every task)

- **Names say the intent.** `ignoreLocalConfig` (loader option), `CODEMIE_IGNORE_LOCAL_CONFIG` (env flag), `isLocalConfigIgnored` (env reader), `getLocalProfileInUse` (predicate), `offerGlobalProfileInsteadOfLocal` (prompt). No `current`, `choose`, `handle` or `scope` names.
- **Single responsibility.** The prompt, the predicate, the loader option, the env export and the env reader are separate small functions; the prompt never loads config layers and the loader never prompts.
- **No duplicated logic (DRY).** Reuse `isLocalProfile`, `loadMultiProviderConfig`, `canPromptForProject`, `sanitizeDisplayText`. The env flag is interpreted in exactly one place, `isLocalConfigIgnored(env)`, used by both `loadHookConfig` and `resolveLaunchIdentity`.
- **Simplest design that works (KISS).** One boolean, one env flag, no new types, enums or classes. Loader skips are early returns with a one-line WHY comment.
- **Injected dependencies.** The prompt and stderr writer are injectable, as in `launch-identity.ts`.
- **Backward compatible.** Every new parameter is optional and absent means today's behavior.

## Planning findings (spec "verify at planning" items)

- **Predicate exists.** `ConfigLoader.isLocalProfile(workingDir)` (`config.ts:577-582`) already mirrors the loader: it is false when the selected name differs from the resolved local name. So an `activeProfile` naming a global-only profile, with one lone local profile (rule 3, `config.ts:748`), counts as global: no prompt, as the spec's trigger intends. A lone local profile with no `activeProfile` counts as local. Task 2 exposes the name beside it; it adds no second definition.
- **Global base for keep-local.** `loadGlobalConfigProfile(name)` returns `{}` for a name that is not a global profile (`config.ts:624-627`) and uses the global `activeProfile` when no name is selected. Keep-local runs today's path unchanged; no code change.
- **Workspace and `.env` layers do reintroduce local values.** `applyWorkspaceLayers` -> `resolveIdentityFor` reads the local workspace (`config.ts:459-463`, `workspaceScope` `:480`), and `loadDotenv(envDir)` (`:292`) loads `<cwd>/.env`. The flag must bypass both (Task 1).
- **`listProfiles()` reports a same-named pair as ONE entry** with `source: 'local'` (`config.ts:1233-1240`). The prompt's global entries come from `loadMultiProviderConfig().profiles`, not `listProfiles()`.
- **`promptProfileSelection` is module-private** (`profile/index.ts:344`, merged list). Task 3 is a small separate prompt with an injectable prompt function.
- **Other identity readers at launch.** `resolveLaunchIdentity` calls `ConfigLoader.resolveProfileIdentity(configDir, config.name)` (`launch-identity.ts:83`) and would re-apply the local layer after a global pick (Task 4). Other `CODEMIE_PROFILE_NAME` readers only display or log the name (`hook.ts:242`, statusline, adapters); `hooks/executor.ts:514` spreads `process.env`, so an exported flag reaches hook children.

## Task 1 - Loader option `ignoreLocalConfig` and env reader (`config`)

- `src/utils/project-binding.ts:16`: add `export const IGNORE_LOCAL_CONFIG_ENV = 'CODEMIE_IGNORE_LOCAL_CONFIG'` and `export function isLocalConfigIgnored(env: NodeJS.ProcessEnv = process.env): boolean` (true only when the flag is `'1'`) beside the existing output-only env constant, with a short comment: the launcher sets it to `1` after the user declines the local profile; hooks need it because they reload config by profile name alone and would otherwise re-apply the declined local file. This reader is the only place the flag is interpreted.
- `src/utils/config.ts:221` `load()` and `:239` `resolveLayered()`: add an optional 4th param `{ ignoreLocalConfig?: boolean }` (absent = unchanged). When true: the profile name comes only from `cliOverrides.name`, else the global active profile (skip the local `activeProfile` in `resolveProfileName`); `localProfileName` is undefined; no `loadLocalConfigProfile`; `applyWorkspaceLayers` gets `isLocalProfile: false` and `ignoreLocal: true`; `loadDotenv` is skipped. Comment each skip with one line saying it keeps local-file values out.
- `resolveIdentityFor` (`:453`): when `ignoreLocal`, use the empty config that `loadLocalMultiProviderConfig` returns for no file (`:881`) instead of reading the local file.
- `resolveProfileIdentity` (`:441`) and `isLocalProfile` (`:577`): add the same optional boolean and forward it; with it set, `isLocalProfile` is false.
- Test-first: yes - `isLocalConfigIgnored` is true only for `'1'`; with a local profile of the same name as a global one that carries `codeMieProject`, plus a `.env` value, `load(dir, {name}, dir, {ignoreLocalConfig: true})` returns the global values and no local project identity or `.env` value, while the same call without the option still returns the local overlay.
- Tests extend `src/utils/__tests__/config-project-override.test.ts`.

## Task 2 - Local profile in use predicate (`config`)

- `src/utils/config.ts:577`: add `static async getLocalProfileInUse(workingDir): Promise<string | undefined>` returning the local profile name the loader would apply as the profile in use, else undefined. Rewrite `isLocalProfile` on top of it so the two cannot drift; keep its signature and explicit-name parameter. Comment: this is the single answer to "would a launch silently use a local profile".
- Test-first: yes - returns the name for a local `activeProfile` defined locally and for a lone local profile with no `activeProfile`; returns undefined for an `activeProfile` naming a global-only profile with one lone local profile (the repo's own config shape), for no local file, and for an explicit global-only name.
- Tests extend `src/utils/__tests__/config-partial-local.test.ts`.

## Task 3 - Offer a global profile instead of the local one (`agents`)

- New `src/agents/core/global-profile-offer.ts` (symbol does not exist yet). The return value is the global profile name the user picked; `undefined` means "run as today" (keep local, no local profile, or no prompt possible). No new types beyond the injectable deps.

```ts
export interface GlobalProfileOfferDeps {
  prompt?: (items: { name: string; value: string | undefined }[]) => Promise<string | undefined>;
  writeStderr?: (text: string) => void;
}
export async function offerGlobalProfileInsteadOfLocal(
  args: { configDir: string; canPrompt: boolean },
  deps?: GlobalProfileOfferDeps
): Promise<string | undefined>
```

- Behavior: `getLocalProfileInUse(configDir)` undefined -> return undefined, no output. Interactive with global profiles (keys of `loadMultiProviderConfig().profiles`): warn that a local profile is in effect, then one inquirer `list`, first entry "keep `<name>` [Local]" (default, value undefined), then "`<name>` [Global]". Interactive with no global profile: warning only. Non-interactive: one stderr warning naming the profile and `[Local]` and saying `--profile` overrides it. Printed names go through `sanitizeDisplayText`. Follow `launch-identity.ts` (lazy inquirer import, safe stderr write, Ctrl-C exits 130).
- Test-first: yes - with injected prompt and stderr: local profile in use + interactive lists local first then globals and returns the picked global name (or undefined for keep); no global profile prints the warning and shows no prompt; non-interactive prints exactly one warning containing the name, `[Local]` and `--profile`; a global profile in use prints nothing.
- New test file `src/agents/core/__tests__/global-profile-offer.test.ts`.

## Task 4 - Launch identity honors the flag (`agents`)

- `src/agents/core/launch-identity.ts:35,83`: add optional `ignoreLocalConfig?: boolean` to `LaunchIdentityOptions`; the effective value is `options.ignoreLocalConfig ?? isLocalConfigIgnored()` and is passed to `ConfigLoader.resolveProfileIdentity(options.workingDir, config.name, effective)`. Comment: identity is resolved a second time here, so it must see the same local-file decision as `load()`; the launcher passes the option explicitly because its env flag is not exported yet, while the hook cold start picks the flag up from the environment. Callers that pass nothing with no flag in the environment are unchanged.
- Test-first: yes - with the option set (and separately with the env flag set) and a same-named local profile that has a project, the resolved state and profile name come from the global profile; without either the result is unchanged.
- Extend `src/agents/core/__tests__/launch-identity.test.ts`.

## Task 5 - Wire the offer into the launcher (`agents`)

- `src/agents/core/AgentCLI.ts:260-270` (`handleRun`): after `findNearestConfigDir`, when `options.profile` is unset call `offerGlobalProfileInsteadOfLocal({configDir, canPrompt: canPromptForProject({task: options.task}) && !process.env.CODEMIE_AGENT})` (hoist the dynamic `canPromptForProject` import from `:353`). A returned name becomes `name` and `{ignoreLocalConfig: true}` the 4th `load` argument; `undefined` leaves both exactly as today.
- `:389` pass `ignoreLocalConfig` to `resolveLaunchIdentity`; `:457` set `providerEnv[IGNORE_LOCAL_CONFIG_ENV]` to `'1'` on a global pick and `''` otherwise, so a nested launch never inherits a stale flag.
- Test-first: yes - with a mocked `offerGlobalProfileInsteadOfLocal`: a global pick loads with that name and `ignoreLocalConfig: true` and exports `CODEMIE_IGNORE_LOCAL_CONFIG=1`; `--profile` never calls the offer; an `undefined` result loads with no extra option and exports an empty flag.
- Extend `src/agents/core/__tests__/AgentCLI-project-seam.test.ts`.

## Task 6 - Hooks read the flag (`agents`)

- `src/agents/core/event-fields/identity-fields.ts:306-313` `loadHookConfig`: when the profile comes from a managed launch (`launched`, no `opts.profile`) and `isLocalConfigIgnored()`, pass `{ignoreLocalConfig: true}` as the 4th `ConfigLoader.load` argument (also in the `envDir !== configDir` branch). Comment: hooks run in a separate process and reload config by profile name alone, so without the flag every hook event would report the local project the user declined.
- Test-first: yes - managed launch env with `CODEMIE_PROFILE_NAME=<global name>` and the flag, plus a local file for the same name with another project, yields the global project; without the flag it yields the local one.
- Extend the existing `identity-fields` tests.

## Task 7 - Guide update (`config`)

- `.ai-run/guides/usage/project-config.md:32-63` "Profile Resolution": add a "Launch-time choice" subsection: trigger (local profile in use, no `--profile`), the one-prompt list, global pick means the local file is ignored entirely (`ignoreLocalConfig`, `CODEMIE_IGNORE_LOCAL_CONFIG`, output-only, read by hooks), keep-local is unchanged, non-interactive single stderr warning, nothing persisted, other commands unchanged.
- Test-first: no - documentation only, no behavior to fail.

## Negative-constraint pass

- No persistence / no config write (AC8, Non-goal 2): Tasks 3 and 5 only read config; nothing calls `switchProfile` or a save method.
- Other commands unchanged (Non-goal 1) and non-breaking: Tasks 1, 2 and 4 add optional inputs only; no existing caller passes them, and without the flag every code path is as before.
- No local profile creation/merge change (Non-goal 3): keep-local passes no input.
- No blocking or erroring non-interactive (Non-goal 4): Task 3 warns and returns undefined; Task 5 then changes nothing.
- Global means the local file is ignored entirely: Task 1 (profile, project layer, workspace layer, `.env`), Task 4 (launch identity), Task 6 (hooks).
- No prompt when a global profile is in use or `--profile` is given: Tasks 2, 3, 5.
- Names printed with `sanitizeDisplayText`: Task 3.
