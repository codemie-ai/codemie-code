# Plan: global config file is not a local scope when both paths are the same file

Spec: `spec.md`. Analysis: `technical-analysis.md`. Commit per task using the repository's existing convention. Line anchors from the analysis are stale (`identity-fields.ts` moved: `isGlobalConfigFile` is now ~`:266`, its use ~`:341`); re-resolve by symbol name before editing. Tests are Vitest with real temp dirs; for CODEMIE_HOME use `vi.stubEnv` or the `paths` spies already used in the target test file. Public repo: no ticket keys or private hostnames in code, tests or comments.

## Task 1 — Single local-path resolver in ConfigLoader
Files: `src/utils/config.ts`.
- Add one private static async resolver (e.g. `resolveLocalConfigPath(workingDir): Promise<string | null>`) that builds `<workingDir>/.codemie/codemie-cli.config.json` and returns `null` when it is the global file. Recompute the global path per call (use the lazy `GLOBAL_CONFIG` getter, so env and spies are honored). Compare with `isSamePathResolved` (`src/utils/paths.ts`) on the parent `.codemie` directories first (so the check does not depend on the file existing), then on the files.
- Route every read-side site that builds the local path through it: `resolveProfileName`, `resolveLocalProfileName`, `loadLocalConfigProfile`, `isLocalProfile`, `resolveWorkspace`, `loadLocalMultiProviderConfig` (null -> behaves as absent file), `hasProjectConfig`/`hasLocalConfig`, `loadWithSources`, `showWithSources`, `getConfigLocationLabel`, `listProfiles`, `getProfile`, `getActiveProfileName`, `loadConfigByScope`, `resolveLayered`/`resolveIdentityFor` (via the above). Grep `LOCAL_CONFIG` / `'.codemie'` joins in the file to confirm no inline builder remains.
- Cache only within a call chain, inside the resolver (no module-level cache), so realpath cost is bounded without staleness.
- Do not touch `loadJsonConfig` tolerance or the v2 check. `loadSkillsByScope`/`loadAssistantsByScope` stay as they are (they compare `os.homedir()` against `workingDir`, a different resource; out of Behavior 2 and AC4 here).
Test-first: yes — at `workingDir` == home (default `CODEMIE_HOME`), a global v2 file whose selected profile has an explicit project and a different legacy `workspace.codeMieProject` resolves identity to the profile's project with a non-`local` binding, `hasLocalConfig` is false, and `resolveWorkspace` ignores it (fails today with state `local` and the legacy project). Put in `src/utils/__tests__/config-per-profile-identity.test.ts`.

## Task 2 — Same-file coverage: aliases, custom CODEMIE_HOME, distinct local
Files: `src/utils/__tests__/config-per-profile-identity.test.ts`, `src/utils/__tests__/config-project-override.test.ts`.
- One test per supported variant, each creating the file: custom `CODEMIE_HOME` equal to `<dir>/.codemie`, trailing separator, relative form, symlinked home (skip with a guard where symlink creation is not permitted), Windows case variant (win32 only). Each asserts the same decision across identity, workspace, existence, and attribution (`loadWithSources`, `showWithSources`, `getConfigLocationLabel`, `listProfiles`).
- A distinct repo-local config (different dir than home) still overrides profile, workspace and identity exactly as before.
- Assert the proxy header input for AC2: the `codeMieProject` that `AgentCLI`/launch identity hands to the proxy equals the profile's own project at the collision (use the existing `launch-identity.test.ts` or `AgentCLI-project-seam.test.ts` pattern if the header is not reachable from the config tests).
Test-first: yes — each variant test fails on the pre-Task-1 behavior and passes with the resolver; a deliberately wrong comparison (raw string only) must fail the symlink and trailing-separator cases.

## Task 3 — Local-scope writes throw at the collision; setup handles it
Files: `src/utils/config.ts`, `src/cli/commands/setup.ts`.
- When the resolver reports the same file, `saveLocalMultiProviderConfig`, `initProjectConfig`, `deleteProjectConfig` and `saveConfigByScope` (LOCAL scope) throw `ConfigurationError` naming the cause (local and global config are the same file). Use the existing error class; no raw `Error`. Global-scope writers are unchanged. `switchProfile`, `deleteProfile` and `updateProfile` take no scope: at the collision they act on the global file (the only scope there), and do not throw (deviation CR-002).
- Check callers: confirm no default-scope (global) write routes through the local path at `$HOME`; fix any that do by routing them to the global writer.
- `setup.ts` (storage prompt ~`:72-205`, local `initProjectConfig` call ~`:324`): when the working dir is the collision, do not offer or select `local` storage; default to `global` with a short notice, so setup at `$HOME` never reaches the throwing path.
Test-first: yes — at the collision each listed writer rejects with `ConfigurationError` and the global file bytes are unchanged; a setup test at the collision proceeds with `global` storage and never calls `initProjectConfig`. Put writer tests in `config-project-override.test.ts`; setup test beside existing setup tests.

## Task 4 — Remove start-dir exemption and the duplicate guard in findNearestConfigDir
Files: `src/agents/core/event-fields/identity-fields.ts`, `src/agents/core/__tests__/project-parity.test.ts`.
- In `findNearestConfigDir`, use `ConfigLoader.hasLocalConfig(dir)` alone (drop `dir === startDir ||` and `!isGlobalConfigFile(dir)`), and delete `isGlobalConfigFile`. Update the nearby comment. Ancestor behavior is unchanged because `hasLocalConfig` now returns false for the global file.
- Update the assertion at `project-parity.test.ts` (~`:396-397`, "workspace root itself is the start dir") to the new behavior: with `CODEMIE_HOME=<ws>/.codemie`, `findNearestConfigDir(ws)` no longer returns `ws`. Keep the ancestor case and the distinct-local cases green.
Test-first: yes — updated parity test expects the start dir that holds the global file is skipped (fails while the exemption exists).

## Task 5 — Migrations and docs touch-up
Files: `.ai-run/guides/usage/project-config.md`, migrations `004`/`005`/`007` tests if needed.
- Add one sentence to the guide: when the computed local and global config paths are the same file (e.g. launched at home), there is no local scope and local-scope writes error.
- Verify migrations 004/005/007 at the collision see no local config (covered via `hasProjectConfig`); add a migration test only if one of them bypasses the resolver.
Test-first: no — documentation; migration behavior is covered by Task 1 existence tests.

## Negative-constraint pass
- No changes outside `codemie-code` (NG2): all tasks stay in this repo. Honored.
- No change to `loadJsonConfig` tolerant read or v2 check: Task 1 only makes the local path absent; `config.ts` v2 throw is not edited. Honored.
- No migration of other global-path readers (`statusline.ts`, `env/manager.ts`, `analytics-collection/resolve.ts`): no task touches them. Statusline local-file use is flagged for the reviewer, not changed.
- No backport work, no new CLI flags or settings: none planned. Honored.
- Local writes must not silently write or no-op: Task 3 throws. Global-scope writers unchanged.
- Skills/assistants dir scoping excluded from the same-file decision (Task 1 note).
