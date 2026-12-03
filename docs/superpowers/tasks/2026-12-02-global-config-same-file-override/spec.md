# Spec: global config file is not a local scope when both paths are the same file

## Problem

With `$HOME` as working directory and the default home, the computed global path (`getCodemiePath('codemie-cli.config.json')`, `src/utils/config.ts:171-173`) and the computed local path (`<workingDir>/.codemie/codemie-cli.config.json`, `config.ts:177`) are one file. `ConfigLoader` reads it twice. The global file's legacy `workspace.codeMieProject` then wins over the selected profile's own project (`resolveIdentityFor`, `config.ts:471-481`), the binding reads `local`, and the proxy sends the wrong project header. Present at HEAD: `config.ts` has no same-file check, and the one guard (`isGlobalConfigFile`, `identity-fields.ts:199-202`) exempts the start dir (`:274`) and only covers `findNearestConfigDir` callers. About 15 callers pass raw `process.cwd()` (see analysis, Existing Implementations).

## Behavior

1. `ConfigLoader` decides once, per working dir, whether the local file and the global file are the same file. The comparison is alias-aware: symlinks, Windows case, trailing separators, relative forms, custom `CODEMIE_HOME`. It reuses the existing `isSamePathResolved` (`src/utils/paths.ts:250`) and recomputes the global path on each call, so `CODEMIE_HOME` changes and test spies are honored.
2. When they are the same file, there is no local scope. Every local-vs-global lookup behaves as if no local file exists: profile and layer resolution, workspace, existence (`hasProjectConfig`/`hasLocalConfig`), source attribution (`loadWithSources`, `showWithSources`, `getConfigLocationLabel`, `listProfiles`, `getProfile`, `getActiveProfileName`), and scope dispatch (`loadConfigByScope`, `loadSkillsByScope`, `loadAssistantsByScope`).
3. The decision lives in `ConfigLoader`, so the raw-`process.cwd()` callers and the migrations that go through its local API are covered without per-caller guards.
4. Local-scope writes at the collision (`saveLocalMultiProviderConfig`, `initProjectConfig`, `deleteProjectConfig`, `saveConfigByScope` with LOCAL scope; `switchProfile`, `deleteProfile` and `updateProfile` take no scope and are covered by the deviation note below) must not write to or delete the global file through the local path. They fail with a clear `ConfigurationError` naming the cause (local and global config are the same file). Global-scope writers are unchanged.
5. The start-dir exemption in `findNearestConfigDir` is removed. A launch at `$HOME` no longer treats the global file as the config dir. Ancestor behavior is unchanged. The assertion at `src/agents/core/__tests__/project-parity.test.ts:396-397` is updated to the new behavior.
6. A legacy v1 global file read at `$HOME` is covered by the same-file decision alone: it is never loaded as local, so the `ConfigurationError` at `config.ts:825` is not reached through this path.

## Acceptance criteria

1. When the computed global and local paths are the same file, `ConfigLoader` treats it only as global configuration. (story AC1)
2. Launched at `$HOME` with a selected global profile that has an explicit project and a different legacy `workspace.codeMieProject` in the global file, identity resolves to the profile's own project, the binding is not `local`, and the proxy header carries that project. (story AC2)
3. A repository-local config distinct from the global file keeps its overrides unchanged. (story AC3)
4. All lookups listed in Behavior 2 reach the same decision for symlink, case, trailing-separator, relative-form and custom `CODEMIE_HOME` variants. (story AC4)
5. Regression tests cover the same-file collision (identity, workspace, existence, attribution, one alias variant, custom `CODEMIE_HOME`), a distinct local config, and each write path at the collision. Likely homes: `config-per-profile-identity.test.ts`, `config-project-override.test.ts`, `project-parity.test.ts`. (story AC5)

## Non-goals

- Profile setup and persistence, upgrade-time workspace migration, subfolder precedence, proxy restart, and the incomplete repo-local file case stay separate. (story NG1)
- No changes outside `codemie-code`. (story NG2)
- No change to the `loadJsonConfig` tolerant read or the v2 check, beyond what Behavior 6 follows from.
- No migration of other readers of the global path (`statusline.ts:34-36`, `env/manager.ts:11`, `analytics-collection/resolve.ts:52`).
- No backport work and no new CLI flags or settings.

## Decisions

- One same-file decision inside `ConfigLoader` over per-caller guards, because the story requires covering raw `process.cwd()` callers.
- Reuse async `isSamePathResolved` over extending the sync `isGlobalConfigFile`, because every affected lookup is already async.
- Same file means no local scope over treating it as local-only, because the global profile must keep its project.
- Scope-taking local writes at the collision throw a `ConfigurationError` over silently writing to the global file or silently no-op, because a silent success would hide a misdirected write.
- Remove the start-dir exemption in `findNearestConfigDir` over keeping it, because it reproduces the bug for launches through the walk.
- Legacy v1 global file at `$HOME` is fixed by the same-file decision alone over adding separate v1 handling.
- Versions before v0.16.5 are not examined and no backport note is written, over investigating them, because that is unverified and out of scope.
- Overlap with the incomplete repo-local file work is left as merge-time coordination over resolving it in code.

## Risks

- Overlap with the incomplete repo-local file work in `loadJsonConfig` and `loadLocalMultiProviderConfig` is unverified; coordinate edits before merge.
- Realpath calls add filesystem access to each lookup; the result may need caching per call chain.

**Deviation (CR-003, by design, no follow-up):** `switchProfile`, `deleteProfile` and `updateProfile` take no scope, so at the collision they act on the global file as the only scope there is, instead of throwing. Nothing is written through a local path. Covered by a regression test.
