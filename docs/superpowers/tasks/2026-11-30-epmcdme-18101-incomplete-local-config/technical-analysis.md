# Technical Research

**Task**: config profile local-config workspace
**Generated**: 2026-11-30
**Research path**: filesystem

---

## 1. Original Context

Ticket EPMCDME-18101 (Bug, Major): Local codemie-cli.config.json without profiles or activeProfile breaks commands instead of falling back to the global profile.

Summary: A local .codemie/codemie-cli.config.json that is non-empty but lacks `profiles` or `activeProfile` (for example, a workspace-only team file) makes every config-loading command fail, even though the global profile is valid.

Description: Workspace settings were split out of profiles, so a team file that only sets the project is a realistic input. The CLI rejects it, and the error blocks agent launches and profile/diagnostic commands. --help still works because it does not read config.

Steps to reproduce: valid global profile; in a repo create .codemie/codemie-cli.config.json with {"version":2,"workspace":{"codeMieProject":"x"}}; run `codemie-claude -p hi` or `codemie profile status`.
Expected: the incomplete local config is handled gracefully, and the CLI uses the global profile.
Actual: codemie-claude fails with "Unrecognized config format at <repo>\.codemie\codemie-cli.config.json. Expected multi-provider (version 2) format."; `codemie profile status` and `codemie doctor` exit 1.
Affected areas: local config loading and profile resolution; codemie-claude, codemie profile status, codemie doctor.

Acceptance criteria:
1. A local config missing `profiles` or `activeProfile` does not cause an error; the global profile is used.
2. `codemie-claude -p`, `codemie profile status`, and `codemie doctor` succeed with a valid global profile and an incomplete local config.
3. Behavior with no local config, or with a complete valid local config, is unchanged.
4. Regression tests cover workspace-only and version-only local configs.

Prior investigation (reproduced on the built CLI with an isolated CODEMIE_HOME):
- Failing local configs: {"version":2}, {"version":2,"workspace":{...}}, {"version":2,"activeProfile":"default"}, {"version":2,"profiles":{}}.
- Working: no file, {}, {"version":2,"activeProfile":"default","profiles":{}}. {"version":2,"activeProfile":"nope","profiles":{}} exits 0 but prints "No active profile found. Run codemie setup" despite a valid global profile (adjacent edge case).
- Stack: ConfigLoader.loadLocalMultiProviderConfig (src/utils/config.ts ~809) throws ConfigurationError because isMultiProviderConfig (src/env/types.ts:241) requires version===2 && profiles && activeProfile. Called from resolveIdentityFor (~444) via applyWorkspaceLayers from resolveLayered/load(), and from resolveWorkspace (~396). Other readers (loadLocalConfigProfile, resolveProfileName, resolveLocalProfileName) tolerate the shape. Startup migrations (e.g. 007-decouple-provider-workspace-config, 004, 005) also call loadLocalMultiProviderConfig and log "✗ Error" each run.
- The throw dates from 13eb96c1 (2026-05-27); it entered load() with d2cad9b0 (2026-08-26 decouple provider config from workspace config).
Research questions: every caller of loadLocalMultiProviderConfig and isMultiProviderConfig (local and global) and how each would behave if the loader normalized a partial v2 config (fill missing profiles={} / activeProfile) instead of throwing; whether writers (saveLocalMultiProviderConfig callers, migrations, skills/assistants saves) would then persist an injected activeProfile:'default' into a workspace-only team file (undesirable side effect); whether the global loader loadMultiProviderConfig has the same issue for a partial global file; existing tests for these functions (src/utils/__tests__ etc.) and their patterns; what genuinely unrecognized formats should still throw.

---

## 2. Codebase Findings

### Existing Implementations

**Purpose A - recognise a local config file and turn it into a `MultiProviderConfig`**
- `isMultiProviderConfig` `src/env/types.ts:241` - true only for `version===2 && profiles && activeProfile` (truthy; `activeProfile: ''` fails). `isLegacyConfig` `:250` - no `version` and one of `provider|baseUrl|apiKey`.
- `loadLocalMultiProviderConfig` `src/utils/config.ts:809-826` - returns raw when v2-complete; `{version:2, activeProfile:'default', profiles:{}}` when the parsed object has zero keys (also missing file / bad JSON: `loadJsonConfig` `:750` returns `{}` on any error); otherwise throws `ConfigurationError`. A legacy local file also throws here.
- Shape-tolerant local readers (read raw via `loadJsonConfig`, treat non-v2 as "no local profile"): `loadLocalConfigProfile` `:619` (partial -> `{}`), `resolveProfileName` `:661` (-> `undefined`), `resolveLocalProfileName` `:690` (-> selected name), `listProfiles` `:1105`, `getProfile` `:1175`, `getActiveProfileName` `:1262` (non-v2 local -> falls to global).
- Precedent for partial-file tolerance inside this class: `loadMultiProviderConfig` `:779-807` (global) never throws - non-v2/non-legacy -> fresh `{version:2, activeProfile:'default', profiles:{}}`, discarding any `workspace`, `codemieSkills`, `codemieAssistants`, `userEmail` in the file. `loadGlobalConfigProfile` `:575` returns `{}` for such a file.

**Purpose B - fall back to the global profile when the local scope has none**
- `resolveLayered` `:224-291`: global profile layer `:253`, local overlay `:258`, then `applyWorkspaceLayers` `:269` -> `resolveIdentityFor` `:438`. The only local-scope calls that throw are `resolveIdentityFor` `:444` and `resolveWorkspace` `:396`; both read only `localMulti.workspace` from the result.
- `resolveIdentityFor` already handles "local scope has workspace but no profile" (`isLocalProfile:false` path `:483-497`, `workspaceScope` `:465`); covered by test `config-project-override.test.ts:803` "isLocalProfile: false for a global profile beside a linked workspace-only .codemie" - but that fixture is a complete v2 file (`writeLocal('other', …)` + `workspace`), not a partial one.

**Purpose C - write the local file without changing its meaning**
- `saveLocalMultiProviderConfig` `:832` - plain `fs.writeFile` of the object (not atomic, no `refuseUnparsable`, unlike `saveGlobalConfig` `:763-774`).
- Local writers via `loadLocalMultiProviderConfig`: `updateProfile` `:1212-1219` (only writes when a named local profile exists); `saveSkillsToProjectConfig` `:1407` and `saveAssistantsToProjectConfig` `:1342` through `loadConfigByScope`/`saveConfigByScope` `:188-200` (write back the whole loaded object, always); migrations 004 `:24-31`, 005 `:44-53`, 007 `:54-62`.
- Local writers via raw read: `switchProfile` `:1074-1092` - a non-v2 local file is **replaced** by `{version:2, activeProfile:<name>, profiles:{}}` (drops `workspace`, skills, assistants); `deleteProfile` `:1014-1035` - throws "Local config is not in multi-provider format". `switchProfile` is called from `setup.ts:350,376` and the `profile switch` command.

### Decisions Already in the Code
- The throw was added by `13eb96c1` "fix(skills): resolve code review issues — migration guard, config safety, type cleanup (#280)", which also added migrations 004/005 and skills/assistants scope saves. No inline reason; the commit title ties it to "config safety", i.e. not writing a loaded-then-defaulted object over an unrecognised file. No ADR found.
- Default `activeProfile` for an empty file is the literal `'default'` (`:819`, `:796`, `:804`).
- Global write path guards unparsable files (`writeJsonFileAtomic … refuseUnparsable` `:768`); local write path has no such guard.
- `workspace` whole-object override: `workspace != null` on the local scope wins entirely over global (`:397`, `:445`); an explicit `workspace: null` falls back (test `config-project-override.test.ts:626`). Migration 007 deliberately does not write an empty `workspace` (`007…migration.ts:120-130`).
- Migrations are tracked once per user in `~/.codemie/migrations.json`, run from `bin/codemie.js:58-79` against `process.cwd()`; a thrown migration is not recorded and retries on every start-up (`runner.ts:85-92`).

### Task Statements Checked Against the Code
- "loadLocalMultiProviderConfig throws because isMultiProviderConfig requires version/profiles/activeProfile" - holds (`config.ts:813-825`, `types.ts:241-245`).
- "Called from resolveIdentityFor (~444) via applyWorkspaceLayers… and from resolveWorkspace (~396)" - holds; additional callers: `updateProfile` `:1213`, `loadConfigByScope` `:191` (skills/assistants load+save), migrations 004/005/007.
- "Other readers tolerate the shape" - holds for `loadLocalConfigProfile`, `resolveProfileName`, `resolveLocalProfileName`, `listProfiles`, `getProfile`, `getActiveProfileName`; `deleteProfile` throws and `switchProfile` overwrites (see Purpose C).
- "Working: {}" - holds for reads; but `{}` loads as a fresh default object, so migration 004 (`migrate` returns a new object whenever `codemieSkills`/`codemieAssistants` are undefined, `004…:37-74`) and 007 (new object whenever `workspace` undefined, `:127-131`) would write `{version:2, activeProfile:'default', profiles:{}, codemieSkills:[], codemieAssistants:[]}` into it on their first run in that directory.
- Would normalising (fill `profiles`/`activeProfile`) persist injected fields? Per writer: 004 - yes, for any partial file lacking `codemieSkills`/`codemieAssistants` (a workspace-only file); 007 - writes only when `workspace` is undefined (version-only file yes, workspace-only file no); 005 - only when skills need re-slugging; skills/assistants saves - yes, always (they write the whole object); `updateProfile` - no (`profiles` empty -> falls to global). No writer strips filled defaults before saving.
- "Does the global loader have the same issue?" - not the throw; `loadMultiProviderConfig` silently returns an empty structure for a partial global file, dropping its `workspace`/skills/assistants/`userEmail` from reads, and every global writer (`saveUserEmail` `:846`, `saveProfile` `:900`, `switchProfile` `:1095`, migrations) would then overwrite the file without them. `loadFull` `:552` falls to `load()` for such a file.
- "{"version":2,"activeProfile":"nope","profiles":{}} prints No active profile found" - holds: `listProfiles`/`getActiveProfileName` prefer the local `activeProfile` even when no profile of that name exists anywhere (`:1161`, `:1271`), then `profile/index.ts:144-146`. This repo's own working-tree `.codemie/codemie-cli.config.json` has `activeProfile: "sub"` with only `epm-cdme` locally (uncommitted, unrelated to the ticket).
- "What genuinely unrecognized formats should still throw" - the only existing test pinning the throw is `src/telemetry/runtime/cowork/__tests__/CoworkEventProducer.test.ts:419-439`, which uses `{ synthetic: true }` (no `version`) and asserts the exact message `Unrecognized config format at … Expected multi-provider (version 2) format.`. A legacy-shaped local file also throws today; no test covers that.

### Consumers of Changed Contracts
Contract: return value / throw behaviour of `loadLocalMultiProviderConfig` (searched `loadLocalMultiProviderConfig`, `loadConfigByScope`).
- `resolveWorkspace` `:396` - reads `.workspace` only. Callers: none outside config.ts found by `resolveWorkspace(` search.
- `resolveIdentityFor` `:444` - reads `.workspace` only; reached by `load()`/`loadWithSources()`/`resolveProfileIdentity()`/`isLocalProfile`. `ConfigLoader.load(` has ~35 callers (AgentCLI `:262`, doctor `AIConfigCheck.ts:38`, `JWTAuthCheck.ts:21`, profile status `profile/index.ts:35`, proxy start/restart/connect, skills/assistants setup, hook config `identity-fields.ts:222`, Cowork producer `CoworkEventProducer.ts:392`, `desktop-session.ts:94`, sdk-client …); `resolveProfileIdentity(` callers: `launch-identity.ts:83`, `profile/index.ts:19`, `evidence/stamp.ts:100`, `identity-fields.ts:163`, `CoworkEventProducer.ts:396`, `config.ts:1650`.
- `updateProfile` `:1213` - reads `.profiles[name]`; caller `claude-models.ts:177`.
- `loadSkillsByScope`/`loadAssistantsByScope` (LOCAL) - read `.codemieSkills`/`.codemieAssistants`; callers `skills/setup/index.ts:147,319`, `skills/setup/sync.ts:24` (`.catch(()=>[])`), `assistants/setup/index.ts:256`, `assistants/chat/index.ts:81` and `config.ts:1851` (`.catch`).
- `saveSkillsToProjectConfig`/`saveAssistantsToProjectConfig` (LOCAL) - write the full loaded object; callers `skills/setup/index.ts:209,336`, `assistants/setup/index.ts:321`.
- Migrations 004/005/007 `up()` - load, `migrate`, save when the object identity changes.
Contract: `isMultiProviderConfig` (searched the name) - local raw readers above; global: `loadFull` `:558`, `loadGlobalConfigProfile` `:579`, `loadMultiProviderConfig` `:783`; migrations `001…:178`, `010…:79`; test `src/env/__tests__/types.test.ts:16-80,161-164` (pins `{}`, missing-field cases as `false`).

### Architecture and Layers Affected
- Utils/config layer: `ConfigLoader` (`src/utils/config.ts`), type guards (`src/env/types.ts`).
- Migrations layer: `src/migrations/004…`, `005…`, `007…`, runner `src/migrations/runner.ts`, start-up `bin/codemie.js`.
- CLI layer (consumers only): `profile/index.ts` status, `doctor/checks/AIConfigCheck.ts`, `agents/core/AgentCLI.ts`, skills/assistants setup.

### Integration Points
- `findNearestConfigDir` `identity-fields.ts:270` - picks the nearest dir with a `.codemie/codemie-cli.config.json` (existence only, any shape), so a partial file becomes the config dir for profile status and hooks.
- Hook paths catch loader errors: `loadHookConfig` `identity-fields.ts:225` returns `undefined`; `projectFromHookConfig` `:164` withholds the project.
- `src/agents/plugins/claude/plugin/skills/codemie-analytics/scripts/analytics-cli.js:201-219` - standalone script; uses the local file instead of the global one when it exists, and treats non-`profiles` files as having no active profile (independent of ConfigLoader).

### Patterns and Conventions
- Errors: `ConfigurationError` from `src/utils/errors.js`.
- Tests stub the global home with `vi.spyOn(paths, 'getCodemieHome' | 'getCodemiePath')` and real temp dirs (`config-project-override.test.ts:18-54`), helpers `writeGlobal`/`writeLocal`.

---

## 3. Documentation Findings

### Guides and Architecture Docs
- `.ai-run/guides/usage/project-config.md` - local/global precedence (`:23-63`), troubleshooting (`:268-271`). Its "Minimal local override" example (`:112-125`) still puts `codeMieProject`/`codeMieIntegration` inside `profiles.default`, not in `workspace` (pre-007 shape); it documents no workspace-only local file.

### Architectural Decisions
- Whole-object workspace override and identity binding states: `config.ts:385-435` doc comments (EPMCDME-15411). Migration 007 non-empty `workspace` guard comment `007…:120-124`. No ADR on local-file validation.

### Derived Conventions
- Readers that only need one field read raw JSON and degrade to "absent"; full-object loaders are used where a writer follows.

---

## 4. Testing Landscape

### Existing Coverage
- `src/utils/__tests__/config-project-override.test.ts` - load priority, local/global workspace resolution, `workspace: null`, linked workspace-only folder with a complete v2 file.
- `src/utils/__tests__/config-update-profile.test.ts` - `updateProfile` local/global.
- `src/utils/__tests__/config.migration.test.ts` - 004-style migrate logic (pure `migrate`).
- `src/migrations/__tests__/007-…test.ts`, `005-…test.ts`, `migrations-001-004.migration.test.ts`, `migration-runner-ordering.test.ts`.
- `src/env/__tests__/types.test.ts` - `isMultiProviderConfig` truth table.
- `CoworkEventProducer.test.ts:419-439` - asserts the throw message for `{synthetic:true}`.

### Testing Framework and Patterns
- Vitest; temp dirs under `process.cwd()/tmp-test-config`, spies on `paths`, `vi.restoreAllMocks()` in `afterEach`.

### Coverage Gaps
- No test for `loadLocalMultiProviderConfig` directly, nor for `{version:2}`, `{version:2,workspace}`, `{version:2,activeProfile}`, `{version:2,profiles}` local files through `load()`, `resolveWorkspace`, `profile status`, doctor.
- No test that migrations 004/007 leave a partial or `{}` local file unchanged; none for `switchProfile` on a non-v2 local file; none for a partial global file.

---

## 5. Configuration and Environment

### Environment Variables
- `CODEMIE_HOME` (via `getCodemieHome`) relocates the global file; `CODEMIE_PROFILE_NAME` selects the hook profile for managed launches (`identity-fields.ts:218`).

### Configuration Files
- Global `~/.codemie/codemie-cli.config.json`; local `<repo>/.codemie/codemie-cli.config.json` (`config.ts:177`); migration ledger `~/.codemie/migrations.json`.

### Feature Flags and Deployment Concerns
- None found.

---

## 6. Risk Indicators

- Local writers persist whatever `loadLocalMultiProviderConfig` returns: migrations 004 (`004…:24-31`) and skills/assistants scope saves (`config.ts:1342,1407`) would write filled-in `profiles`/`activeProfile` into a workspace-only team file; 007 does so for a version-only file. Speculative: a fix that fills defaults in the loader would need writers to avoid saving them, or the readers to use a non-throwing path separate from the writers.
- `switchProfile` `config.ts:1085-1092` already replaces a non-v2 local file wholesale, dropping `workspace` - reachable from `codemie setup` (`setup.ts:350,376`) and `profile switch`.
- `{}` local file is rewritten today by migrations 004/007 on first run in that directory (see Task Statements).
- Partial global file: `loadMultiProviderConfig` `:801-806` discards `workspace`/skills/assistants/`userEmail`; next global save loses them.
- `CoworkEventProducer.test.ts:431` pins the exact throw message for a no-`version` object; changing which shapes throw affects it.
- Adjacent: a local `activeProfile` naming a non-existent profile overrides a valid global one in `listProfiles`/`getActiveProfileName` (`:1161`, `:1271`) -> "No active profile found".
- Migrations that throw retry on every start-up and print `✗ Error` (`runner.ts:85-92`).
- Guide `project-config.md:112-125` shows a pre-007 local schema.

---

## 7. Summary for Complexity Assessment

The defect sits in one utility class: `ConfigLoader.loadLocalMultiProviderConfig` (`src/utils/config.ts:809`) throws for any non-empty local file that is not a complete v2 object, and since `d2cad9b0` it is on the hot path of every `load()` through `resolveIdentityFor` (`:444`) and `resolveWorkspace` (`:396`), both of which only need `.workspace`. Every other local reader in the class already reads raw JSON and treats a partial file as "no local profile", and `resolveIdentityFor` already handles a local workspace with a global profile, so the fallback behaviour exists; only the throwing entry point blocks it. Touched layers: utils/config (primary), env type guards, migrations 004/005/007 (callers), with ~35 `load()` consumers in the CLI layer unaffected in signature.

The non-trivial part is the writers. The same loader feeds migrations 004/005/007 and the local skills/assistants save path, which write back the whole loaded object; migration 004 rewrites any local file lacking `codemieSkills`/`codemieAssistants`, and 007 any file lacking `workspace`. The throw originally came in with those writers (`13eb96c1`, "config safety"). `switchProfile` already overwrites a non-v2 local file and drops its `workspace`, and the global loader silently drops fields of a partial global file - adjacent, pre-existing behaviours in the same contract.

Test posture: good fixture patterns in `config-project-override.test.ts` (temp dirs, `paths` spies), migration tests per migration, and a type-guard truth table; but no direct test of `loadLocalMultiProviderConfig`, no partial-local-file cases, no migration-writes-partial-file cases. One existing test (`CoworkEventProducer.test.ts:419-439`) pins the throw message for a no-`version` object. No novel patterns, no external services, no config/flags.

---

## 8. External References

None named by the task.
