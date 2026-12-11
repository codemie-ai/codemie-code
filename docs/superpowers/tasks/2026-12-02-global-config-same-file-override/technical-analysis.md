# Technical Research

**Task**: config ConfigLoader global local profile workspace codeMieProject CODEMIE_HOME getCodemiePath realpath ([ticket])
**Generated**: 2026-12-01
**Research path**: filesystem
**Workspace**: `C:/code/codemie-dev`; repository `codemie-code` (`C:/code/codemie-dev/codemie-code`), branch `main`, HEAD `0c84d6ab` (2026-11-28), package.json 0.17.3. Read-only; no source modified.

---

## 1. Original Context

[ticket] (Bug, Major): CodeMie CLI reads global config as a local override when launched from $HOME, selecting the wrong project.

Summary: When the CLI starts with $HOME as its working directory, its computed global and local configuration paths can identify the same file. The global configuration is then interpreted as a local override, allowing a legacy shared workspace project to replace the selected global profile's explicit project.

Description: This can send requests for the selected EPAM profile with a different client's project identity, causing authorization failures. Confirmed against CodeMie v0.16.6; first affected release not established. Investigation involved no repository source changes or test runs.

Preconditions: v0.16.6 uses default home config path $HOME/.codemie/codemie-cli.config.json. The selected global profile has an explicit project, while the global file also contains a different legacy workspace.codeMieProject. The provider process starts with $HOME as its working directory.

Steps: 1. Select global EPAM profile (epam-gpt). 2. Launch provider process with $HOME as cwd. 3. Inspect resolved profile, project, binding, proxy request. 4. Compare with a launch from a neutral directory where local and global config paths differ.

Expected: The global file is read only as global configuration. The selected global profile's project is used unless a distinct local configuration legitimately overrides it.

Actual: At $HOME the file is also read as local configuration. Resolution reports a `local` binding and selects the legacy Burberry workspace project despite CODEMIE_PROFILE_NAME=epam-gpt. The proxy sends that project to the EPAM endpoint, GET /v1/models returns HTTP 403. From a neutral directory the EPAM project is selected and the request returns HTTP 200.

Affected areas: CLI global/local config loading and profile/workspace resolution in src/utils/config.ts; launch identity and proxy project header (X-CodeMie-Project); local-scope path handling including a review of write paths (no write failure reproduced).

Acceptance criteria:
1. When computed global and local paths are the same file, the file is not treated as a separate local configuration scope.
2. The selected global profile retains its intended project in the $HOME launch case; a legacy shared workspace project does not override it through false local-scope detection.
3. Distinct repository-local configurations continue to provide their intended overrides.
4. Local profile, workspace, existence, and source-attribution lookups apply a consistent file-identity decision, including path aliases and custom CODEMIE_HOME.
5. Regression tests cover the same-file collision and a genuinely distinct local configuration. Review local-scope write paths for the same collision.

Related (not duplicates): [ticket] (distinct incomplete repo-local file, In Progress), [ticket], [ticket], [ticket], [ticket] (all Closed).

EXTRA ASKS for this run: (a) State explicitly whether the bug is STILL PRESENT in the current checkout of codemie-code (HEAD) or looks already fixed (cite file:line, e.g. any same-file/realpath/samefile check in src/utils/config.ts and git log hits). This is an "already-solved" check, so give evidence either way. (b) List every function in the config module that does a local-vs-global lookup (profile, workspace, existence, source attribution, write paths) so the dev can apply one consistent file-identity decision. (c) List existing tests covering config.ts and where regression tests would go. (d) Note any overlap with [ticket]'s area if visible in code or git log. Do not modify any source files; read-only research. Search only inside codemie-code.

---

## 2. Codebase Findings

### Impact by repository
- `codemie-code`: **affected** (all evidence below). No other repository searched (task limits search to it).

### Verdict on extra ask (a): bug is STILL PRESENT at HEAD (partially mitigated, not fixed)
- `src/utils/config.ts` has no same-file check: `grep` for `isSamePath|realpath|samefile|homedir` finds only `os.homedir()` at `config.ts:1363,1387` (skills/assistants dirs, unrelated). The path of the local file is always `path.join(workingDir, '.codemie/codemie-cli.config.json')` (`config.ts:177` + 11 call sites below), the global one `getCodemiePath('codemie-cli.config.json')` (`config.ts:171-173`). With cwd=$HOME and default home these are the same string.
- The only same-file guard in the repo is `isGlobalConfigFile(dir)` at `src/agents/core/event-fields/identity-fields.ts:199-202` (compares `path.resolve`, lowercased on win32 only; no realpath), used once, in `findNearestConfigDir` at `identity-fields.ts:274`: `hasLocalConfig(dir) && (dir === startDir || !isGlobalConfigFile(dir))`. The `dir === startDir` clause exempts the launch dir, so a launch at $HOME still returns $HOME as the config dir. The guard only protects ancestors reached by the Git-worktree walk (`identity-fields.ts:269-280`).
- The test at `src/agents/core/__tests__/project-parity.test.ts:396-397` asserts that "The workspace root itself is the start dir: ordinary behavior, unchanged" (`findNearestConfigDir(ws)` returns `ws` while `CODEMIE_HOME=ws/.codemie`). This is the reported collision, recorded as expected behavior.
- Callers that skip `findNearestConfigDir` pass `process.cwd()` straight to `ConfigLoader` with no guard: `cli/commands/proxy/start.ts:51`, `restart.ts:40,120`, `otlp-cold-start.ts:111,119,171,188`, `connect-orchestrator.ts:359,385`, `claude-models.ts:53`, `models.ts:76`, `cli/commands/setup.ts:70` (`hasLocalConfig()` default cwd), `loadRegisteredAssistants` (`config.ts:1848-1851`), skills/assistants setup (`workingDir` = cwd).
- Git history: `git log -- src/utils/config.ts` shows no commit about same-file/home collisions (top hits `7e166023`, `a8a0ac03`, `7ea4304b`, `916710fb` per-profile identity, `2a6b473a`). `git log --grep` for 18101/15411/16519/16908/16321/"same file"/"home dir" finds nothing relevant. `findNearestConfigDir` + `isGlobalConfigFile` were introduced in `7ea4304b` (#782, 2026-11-10, first in tag v0.16.8). Per-profile identity `own/none/unowned/local` states came with `2a6b473a`/`916710fb` (#753/#758, both first in tag v0.16.5, so present in the reporter's v0.16.6). Reporter's v0.16.6 predates #782, so there the launch used `ConfigLoader.load(process.cwd())` with no walk at all.
- Reproduction path by reading the code (not executed): at cwd=$HOME, `resolveProfileName` (`config.ts:661`) returns the explicit name; `resolveLocalProfileName` (`:690`) sees global file as local; if the global file is v2 and has a profile named `epam-gpt`, `localName` = `epam-gpt`; `loadLocalConfigProfile` (`:619`) returns the same profile so `isLocalProfile` = true (`:432`/`:272`); `resolveIdentityFor` (`:471-481`) then takes the `isLocalProfile` branch: `localProject = localMulti.workspace?.codeMieProject` (the legacy workspace project) is truthy, so the same-named-global `own` override at `:474` is skipped and `finish('local', pickIdentity(workspace), 'linked_folder', 'project', ...)` returns the legacy workspace project with state `local`. Matches the ticket's "`local` binding".

### Existing Implementations
Purpose A: "Do not treat the global file as a local scope when both paths are the same file."
- Ancestor-only guard: `identity-fields.ts:199-202` (`isGlobalConfigFile`), consumed by `findNearestConfigDir` (`identity-fields.ts:269-280`); `findNearestConfigDir` consumers: `AgentCLI.ts:261`, `hook-auth-profile.ts:71`, `copilot-cli.launch-env.ts:14`, `cli/commands/profile/index.ts:84,~35`, and identity-fields internally (`:222`). Rules: exempts start dir; win32 lowercase compare; no realpath; no `CODEMIE_HOME`-relative alias handling beyond `getCodemiePath`.
- Generic path helpers already in repo: `src/utils/paths.ts:241` `isSamePath` (relative()==='' with platform case rules) and `:250` `isSamePathResolved` (async `realpath.native` both sides, fallback to raw path). Used by `utils/active-cli.ts:250`, `agents/core/BaseAgentAdapter.ts:399`; tests `utils/__tests__/paths.test.ts:375-409`. Not used by `config.ts`.
- Other realpath use: `utils/atomic-write.ts:23` (`writeJsonFileAtomic` resolves symlink target; used by `saveGlobalConfig` `config.ts:768` with `refuseUnparsable`).

Purpose B: "Local-vs-global lookups in the config module" (extra ask b). All derive the local path as `path.join(workingDir, this.LOCAL_CONFIG)`; none compares it to `GLOBAL_CONFIG`.
- Profile/layer resolution (reads): `resolveProfileName` `config.ts:661-677` (local activeProfile); `resolveLocalProfileName` `:690-721`; `loadLocalConfigProfile` `:619-652`; `loadGlobalConfigProfile` `:575-613`; `resolveLayered` `:224-291` (applies global then local; `applyProjectOnly` `:262`; `isLocalProfile` `:272`); `isLocalProfile` `:541-546`; `resolveProfileIdentity` `:426-435` and `resolveIdentityFor` `:438-498` (calls `loadLocalMultiProviderConfig` `:444`, `isLocalProfile` branch `:471`).
- Workspace: `resolveWorkspace` `:391-403` (local `workspace != null` else global); `applyWorkspaceLayers` `:321-342` (labels scope `project`/`global` from `resolution.workspaceScope` `:465`, identity from `identitySource`); `loadLocalMultiProviderConfig` `:809-826` (throws `ConfigurationError` on non-v2 non-empty file).
- Existence: `hasProjectConfig` `:1463-1471` (`fs.access`), `hasLocalConfig` `:1476` (alias), `hasGlobalConfig` `:1449`.
- Source attribution: `loadWithSources` `:1624-1632` (`hasLocalConfig` from `hasProjectConfig`, sources from `resolveLayered`), `showWithSources` `:1637-1647` (prints "Using local config: <path>" at `:1644`), `getConfigLocationLabel` `:182-186`, `listProfiles` `:1105-1169` (`source: 'local'|'global'` `:1127-1155`), `getProfile` `:1175-1191`, `getActiveProfileName` `:1262-1278`, `createLayerMerge` `:293-311`.
- Scope dispatch: `loadConfigByScope` `:188-192`, `saveConfigByScope` `:194-200`; `loadSkillsByScope` `:1352-1376`, `loadAssistantsByScope` `:1378-1405` (use `os.homedir()` for GLOBAL, `workingDir` for LOCAL: at $HOME both read the same `.claude/`); `loadRegisteredAssistants` `:1846-1851`.
- Write paths: `saveLocalMultiProviderConfig` `:832-837` (plain `fs.writeFile`, no atomic/unparsable guard); `initProjectConfig` `:1300-1340` (unconditional `fs.writeFile` of a fresh config at `<workingDir>/.codemie/codemie-cli.config.json`, called from `cli/commands/setup.ts:324` with `process.cwd()`); `deleteProfile` `:1010-1054` (local branch `:1016-1032`); `switchProfile` `:1061-1099` (local branch rewrites to an empty-profiles config when the file is not v2 `:1085-1091`); `updateProfile` `:1199-1229`; `deleteProjectConfig` `:1434-1444` (`fs.unlink` of `<workingDir>/.codemie/codemie-cli.config.json`); `saveAssistantsToProjectConfig` `:1342`, `saveSkillsToProjectConfig` `:1407` via `saveConfigByScope`; `saveProjectConfig` `:1283-1294` writes `.codemie/config.json` (a different file, no collision). Global writers for contrast: `saveGlobalConfig` `:763-774` (atomic), `saveProfile` `:900`, `saveProfileIdentity` `:988`, `renameProfile` `:1234`, `deleteGlobalConfig` `:1420`.
- Out-of-module local-path users: migrations `004` (`:24-29`), `005` (`:44-51`), `007` (`:54-59`) call `hasProjectConfig`/`load...Local.../save...Local...` with `workingDir`; `cli/commands/profile/index.ts:87,141,370,419`; `AgentCLI.ts:279`; `launch-identity.ts:83` (`resolveProfileIdentity(options.workingDir, ...)`, where `workingDir: configDir` `AgentCLI.ts:390`); `otlp-cold-start.ts:111` (`loadLocalConfigProfile(cwd, name).name === name` decides scope `local`).
- Separate global-path readers not via ConfigLoader: `env/manager.ts:11`, `analytics-collection/resolve.ts:52`, `claude/plugin/statusline.ts:34-36` (own `CODEMIE_HOME || ~/.codemie` computation).

Purpose C: "Selected global profile keeps its project" — `classifyGlobalProfile` `config.ts:507`, `globalProfileIdentity` `:515-538`, `own` state; only reached when `isLocalProfile` is false (`:483-497`). Identity precedence is therefore decided by `isLocalProfile`, which is derived from the local file read.

Other touched code: `src/agents/core/launch-identity.ts` (`resolveLaunchIdentity` `:83`), proxy header `X-CodeMie-Project` is fed from `config.codeMieProject` that `AgentCLI.load` (`AgentCLI.ts:262`) returns (not traced further).

### Decisions Already in the Code
- Local config is located only at `<cwd-or-config-dir>/.codemie/codemie-cli.config.json`; the global path is `getCodemieHome()` = `$CODEMIE_HOME` raw string else `homedir()/.codemie` (`paths.ts:387-393`), not normalized or realpath'd. Reason: none found.
- Lazy getters `GLOBAL_CONFIG`/`GLOBAL_CONFIG_DIR` with test-only setters (`config.ts:153-176`) so `vi.spyOn(paths, ...)` is honored. Convention to keep when computing the global path in a new check.
- Managed agents read config from the nearest `.codemie` within the Git worktree, never beyond (`identity-fields.ts:260-280`; `AgentCLI.ts:258-261`); recorded in `.ai-run/guides/usage/project-config.md` (commit `7ea4304b` touched it).
- Guard decision (existing): the launch dir is always allowed to be local even if it is the global file (`identity-fields.ts:274`); alternative (no exemption) not taken; reason none found; test `project-parity.test.ts:396-397` pins it.
- Existing equality convention: `isSamePath`/`isSamePathResolved` in `paths.ts` (async, realpath.native, raw-path fallback). `isGlobalConfigFile` is a second, weaker local copy (sync, `path.resolve` + win32 lowercase).
- Local-file read failures yield `{}` (`loadJsonConfig` `config.ts:750-757`), so a missing and an unparsable file are indistinguishable on read paths; writes to the global file use `refuseUnparsable`, local writes do not.
- Data direction: `hasLocalConfig` is a sync-looking boolean per `workingDir`; there is no stored notion of "which file" (callers pass dirs, not file paths).

### Task Statements Checked Against the Code
- "computed global and local paths can identify the same file" at cwd=$HOME: holds (`config.ts:171-177`, `paths.ts:387-407`).
- "global config is then interpreted as a local override ... `local` binding ... legacy workspace project replaces explicit profile project": holds by code reading (`config.ts:432,445-449,471-481`); not executed here.
- "first affected release not established": release facts in the code history: `findNearestConfigDir` guard added in v0.16.8 (#782) and left the start-dir exemption; per-profile `own` identity in `2a6b473a`/`916710fb`. Whether v0.16.0-v0.16.5 behaved the same is unverified (not examined).
- AC1 "not treated as a separate local scope": contradicted at HEAD for the start dir (`identity-fields.ts:274`), and absent in `config.ts` entirely.
- AC3 "distinct repo-local configurations continue to override": keeps in place `project-parity.test.ts` cases and `config-per-profile-identity.test.ts` "AC9 - local profiles and repo-local workspace are unchanged" (`:273-319`), consumers listed below.
- AC4 "path aliases and custom CODEMIE_HOME": existing `isGlobalConfigFile` handles only case (win32) and `path.resolve`; `getCodemieHome()` returns env raw, no realpath. Aliases (symlink, 8.3, macOS case-insensitive FS, trailing slash) are not handled by it; `isSamePathResolved` is the repo's existing alias-aware comparison.
- AC5 "review write paths": no write failure reproduced per ticket; code review above shows `initProjectConfig`, `deleteProjectConfig`, `switchProfile`, `deleteProfile`, `updateProfile` take `workingDir` and operate on `<workingDir>/.codemie/codemie-cli.config.json` with no same-file check; with cwd=$HOME and default home this is the global file (non-atomic `fs.writeFile`/`unlink`, vs the atomic global writer).
- "Investigation involved no repository source changes or test runs": unverified here, outside code.

### Consumers of Changed Contracts
Contract: "is there a local config at `workingDir` / what does it contain" (`hasProjectConfig`, `hasLocalConfig`, `loadLocalConfigProfile`, `loadLocalMultiProviderConfig`, `isLocalProfile`, `resolveWorkspace`, `resolveProfileIdentity`). Consumers (all receive a dir, none can tell global from local today):
- `AgentCLI.ts:261-279,390` (config dir, `hasNoConfig` JWT gate), `hook-auth-profile.ts:71-72`, `identity-fields.ts:163,222,274` + `evidence/stamp.ts:100` (`projectOrigin`), `launch-identity.ts:83`, `copilot-cli.launch-env.ts:14`.
- `cli/commands/profile/index.ts:19,35,84-87,141,184,370,419` (status/list/switch: `sourceIndicator` and `source` labels), `cli/commands/setup.ts:70-124` (existing-config prompt, `storageLocation`), `proxy/otlp-cold-start.ts:111`, `proxy/start.ts:51`, `restart.ts`, `connect-orchestrator.ts:359,385`, `models.ts:76`, `claude-models.ts:53`.
- `migrations/004,005,007` (local branch writes to `workingDir`; would run twice over the same file at $HOME).
- `skills/setup/sync.ts:24`, `assistants/chat/index.ts:81`, `assistants/setup/index.ts:95,252`, `skills/setup/index.ts:145,317`, `getConfigLocationLabel` callers (`skills/setup/index.ts:271`, `assistants/setup/index.ts:203,288`).
- Statusline duplicates global path logic (`statusline.ts:34-36`); `statusline.ts:697,761` document that they mirror `resolveProfileIdentity()`; a change to identity precedence there is mirrored by hand (not verified for local handling).

### Architecture and Layers Affected
CLI command layer (`cli/commands/*`) -> agent core (`agents/core/AgentCLI.ts`, `identity-fields.ts`, `launch-identity.ts`) -> utils config (`utils/config.ts`, `utils/paths.ts`) -> filesystem. Proxy header derives from resolved `config.codeMieProject`.

### Integration Points
- `ConfigLoader` <-> `utils/paths.ts` (`getCodemieHome`, `getCodemiePath`, `isSamePath*`); `ConfigLoader` <-> `utils/atomic-write.ts`; `AgentCLI`/hooks <-> `findNearestConfigDir`; migrations <-> `ConfigLoader` local API.
- `MultiProviderConfig`, `StorageScope` in `src/env/types.ts`.

### Patterns and Conventions
- Static-class `ConfigLoader` with private lazy getters; ES modules with `.js` import suffix; `@/` alias; `getCodemiePath()` instead of hardcoded `~/.codemie` (AGENTS.md pitfalls table).
- Layer merge with per-key source labels (`createLayerMerge`, `config.ts:293`).

---

## 3. Documentation Findings

### Guides and Architecture Docs
- `.ai-run/guides/usage/project-config.md` (profiles, ConfigLoader, local vs global, binding states `own/none/unowned`, line 23-26, 56, 63): covers the area. No statement about global==local.
- `AGENTS.md` task classifier maps `config|profile|env|setup` to `project-config` P0.

### Architectural Decisions
- None recorded for global==local. Inline comment at `identity-fields.ts:~262-266` ("An ancestor whose `.codemie` config is the global config file is not a local override") records the ancestor-only decision.

### Derived Conventions
- Equality of paths done by helper functions in `paths.ts`; tests isolate `CODEMIE_HOME` via temp dirs (see `utils/__tests__/vitest-codemie-home-isolation.test.ts`).

---

## 4. Testing Landscape

### Existing Coverage
- `src/utils/__tests__/config-project-override.test.ts` (980 lines): project-level override/priority, `initProjectConfig`; mocks `paths.getCodemieHome/getCodemiePath` to `TEST_DIR/.codemie`, local at `TEST_DIR/project/.codemie` (different dirs, so no collision case).
- `src/utils/__tests__/config-per-profile-identity.test.ts` (484 lines): [ticket] binding states `own/none/unowned/local`, "AC9 - local profiles and repo-local workspace are unchanged" `:273-319`, `showWithSources` `:321-360`.
- `src/utils/__tests__/config-update-profile.test.ts` (76), `config.migration.test.ts`, `mcp-config.test.ts`; `paths.test.ts` (`isSamePath` `:375`, `isSamePathResolved` `:393`).
- `src/agents/core/__tests__/project-parity.test.ts`: `findNearestConfigDir` incl. global-file ancestor case `:383-398` (the one that pins the start-dir exemption), uses `vi.stubEnv('CODEMIE_HOME', ...)` `:91`; `config-boundary-fs-error.test.ts`; `launch-identity.test.ts`, `identity-resolver.test.ts`, `AgentCLI-project-seam.test.ts`; `cli/commands/profile/__tests__/index.test.ts`; `cli/commands/proxy/__tests__/hook-cold-start.test.ts`; `migrations/__tests__/migrations-001-004.migration.test.ts`.
- No test sets `process.cwd()`/workingDir equal to the dir holding the global file with a profile and a different `workspace.codeMieProject` (grep for `same file`/homedir-as-workingDir in these tests: no hits).

### Testing Framework and Patterns
- Vitest; real temp dirs with `fs`, `vi.spyOn(paths, 'getCodemieHome'|'getCodemiePath')` (config-project-override) or `vi.stubEnv('CODEMIE_HOME')` (project-parity); `vi.spyOn(process, 'cwd')` for launch tests (`project-parity.test.ts:407`). Dynamic-import mocking per `.ai-run/guides/testing/testing-patterns.md`.

### Coverage Gaps (facts)
- Same-file collision at `ConfigLoader` level (no test), at `findNearestConfigDir` start dir (test asserts the opposite, `:397`), alias cases (symlink/case/trailing slash/8.3), and write paths at the collision (`initProjectConfig`, `deleteProjectConfig`, `switchProfile`, `updateProfile`, `deleteProfile`).
- Candidate locations (where similar tests live): `src/utils/__tests__/config-per-profile-identity.test.ts` (identity/binding at `workingDir` == home), `src/utils/__tests__/config-project-override.test.ts` (distinct local keeps override; write paths), `src/agents/core/__tests__/project-parity.test.ts` (start-dir launch case, update `:396-397` expectation if behavior changes), `src/utils/__tests__/paths.test.ts` if a path helper is added or changed.

---

## 5. Configuration and Environment

### Environment Variables
- `CODEMIE_HOME` (`paths.ts:387`): relocates the global config dir; read raw each call. Also read separately in `statusline.ts:34`.
- `CODEMIE_PROFILE_NAME` (ticket's launch env): selects profile; `CODEMIE_PROJECT`, `CODEMIE_URL`, `CODEMIE_INTEGRATION_ID` are read by `loadFromEnv`/`envLayer` (`config.ts:350-368`; own/none profiles ignore inherited URL/integration).

### Configuration Files
- Global: `$CODEMIE_HOME` or `~/.codemie`/`codemie-cli.config.json` (`config.ts:171`). Local: `<dir>/.codemie/codemie-cli.config.json` (`config.ts:177`). `<dir>/.codemie/config.json` is a separate legacy project file (`saveProjectConfig`).

### Feature Flags and Deployment Concerns
- None found. No Docker/CI references to this path logic searched beyond `src`.

---

## 6. Risk Indicators

- Bug present at HEAD (see Section 2 verdict): no same-file check in `config.ts`; the only guard (`identity-fields.ts:274`) exempts the start dir and is tied to `findNearestConfigDir` callers only.
- Existing test pins the start-dir behavior (`project-parity.test.ts:396-397`); an existing mechanism for the same purpose (ancestor-only `isGlobalConfigFile`) is kept in place by AC1 only if the fix stays outside `ConfigLoader`: consumers listed in "Existing Implementations / Purpose A".
- Two near-duplicate equality implementations exist (`isGlobalConfigFile` vs `isSamePath(Resolved)`); alias coverage differs (AC4).
- `ConfigLoader` read methods are async and take a dir; `isSamePathResolved` is async and falls back to the raw path, `isGlobalConfigFile` is sync. Speculative: a sync call site of the check in `ConfigLoader` (none of the lookups above is sync today: all are async) would need no signature change.
- Local-scope writes at the collision use non-atomic `fs.writeFile`/`unlink` on the global file (`config.ts:832-837,1032,1083,1091,1335,1437`): potential data loss, not reproduced.
- `loadLocalMultiProviderConfig` throws `ConfigurationError` for a non-v2 non-empty file (`config.ts:825`); if the global file is legacy v1 and treated as local, this path is reached from `resolveWorkspace`/`resolveIdentityFor`.
- Speculative: lookups in 15+ call sites pass raw `process.cwd()` (list in Section 2); a fix limited to `findNearestConfigDir` would leave them uncovered.
- Statusline (`statusline.ts:34-36`), `env/manager.ts:11`, `analytics-collection/resolve.ts:52` compute the global path separately.
- Overlap with [ticket] (distinct incomplete repo-local file): no commit or code comment references it (`grep 18101` in `src`, `docs`, `.ai-run`: no hits). Shared area if it exists: `loadJsonConfig` returns `{}` for unreadable/partial files (`config.ts:750-757`), `loadLocalMultiProviderConfig` throw at `:825`, `resolveLocalProfileName` fallbacks (`:703-720`) and `resolveIdentityFor` `localProject` check (`:448,474`). Ticket status/diff of 18101 not visible in the repository (unverified).
- Untracked `.ai-run/tasks/` directory exists in the checkout (`[ticket]`); not part of this task.
- Historical commits `df790403`, `cea97c3c`, `cb6f52a1` ("never overwrite local config on write", "update profiles in the scope that defines them") exist only on `origin/fix/profile-scope-ownership` (not an ancestor of HEAD); not present in `main` `config.ts` (`saveLocalMultiProviderConfig` has no such guard at HEAD). Not examined in detail.

---

## 7. Summary for Complexity Assessment

The defect is still reproducible by code reading at HEAD (`0c84d6ab`, 0.17.3). `ConfigLoader` (`src/utils/config.ts`) derives the local path as `<workingDir>/.codemie/codemie-cli.config.json` in about twelve independent places and never compares it to the global path. The only same-file guard, `isGlobalConfigFile`, lives in `src/agents/core/event-fields/identity-fields.ts:199`, covers only ancestors in `findNearestConfigDir`, and explicitly exempts the start dir; an existing test pins that exemption. Resulting resolution at cwd=$HOME: `isLocalProfile` true, `localProject` taken from the global file's legacy `workspace.codeMieProject`, binding state `local`.

Surface: one core module (about 25 local-vs-global functions: reads, existence, source attribution, six write paths) plus the launch seam (`identity-fields.ts`, `AgentCLI.ts`, `launch-identity.ts`), about 15 call sites passing raw `process.cwd()`, and three migrations that write through the local API. No new dependency or schema is evidenced; the repo already has alias-aware comparison helpers (`paths.ts:241,250`), an async one and a sync one. Novelty is low; the weight is breadth (every lookup must make the same decision, write paths included) and the interaction with the identity-state machine.

Test posture: strong existing coverage of config identity and launch parity (three config test files, `project-parity.test.ts`), none for the collision or aliases, one test asserting current start-dir behavior. Key risks: breadth of call sites, alias semantics (symlink/case/8.3/custom CODEMIE_HOME), destructive local-scope writes at $HOME, mirrored global-path logic outside `ConfigLoader`, unknown overlap with [ticket].

---

## 8. External References

None named by the task (Jira keys are identifiers only; none were opened, no Jira access used).
