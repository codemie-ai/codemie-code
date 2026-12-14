---
schema_version: 1
id: config-same-file-collision
mode: single
repository: codemie-code
children: []
---

# [ticket]: CLI reads global config as a local override when launched from $HOME

**Type**: Bug · **Priority**: Major · **Repository**: `codemie-code` (the only repo with code changes)
**Status**: Draft · **Size**: M (18/36) · **Recommended flow**: `sdlc-standard` (brainstorm first)

## Problem

When the CLI starts with `$HOME` as its working directory, the computed global path (`$HOME/.codemie/codemie-cli.config.json`) and the computed local path (`<cwd>/.codemie/codemie-cli.config.json`) are the same file. `ConfigLoader` reads that file twice, once as global and once as local. The legacy `workspace.codeMieProject` in it then overrides the selected global profile's explicit project, resolution reports a `local` binding, and the proxy sends the wrong `X-CodeMie-Project` to the EPAM endpoint. `GET /v1/models` returns 403. From a neutral directory the same profile resolves to its own project and returns 200.

Observed on v0.16.6. Per-profile identity landed in v0.16.5, so the code path exists there. Whether earlier releases are affected is not established.

## Findings (current checkout, HEAD `0c84d6ab`, package 0.17.3)

The bug is still present. This comes from reading the code; it was not run.

- `ConfigLoader` (`src/utils/config.ts`) builds the local path as `<workingDir>/.codemie/codemie-cli.config.json` in about twelve places (`config.ts:177`) and never compares it with the global path (`config.ts:171-173`). The file has no `realpath`, `isSamePath` or `samefile` use.
- The only same-file guard is `isGlobalConfigFile` (`src/agents/core/identity-fields.ts:199`), used by `findNearestConfigDir` (`:274`). It exempts the start directory, so a launch from `$HOME` still treats the global file as local. `project-parity.test.ts:396-397` asserts that exemption as expected behaviour.
- About 15 callers pass `process.cwd()` straight to `ConfigLoader` and never go through `findNearestConfigDir` (proxy start/restart, otlp-cold-start, connect-orchestrator, models, claude-models, setup and others).
- Trace at cwd=`$HOME`: `isLocalProfile` becomes true and `localProject` is the legacy workspace project. The own-project override at `config.ts:474` is skipped and the result is state `local` (`:471-481`), matching the ticket.
- `paths.ts:241,250` already has alias-aware `isSamePath` and `isSamePathResolved`; `config.ts` does not use them.
- No git history in `config.ts` addresses this. Commits `df790403`, `cea97c3c`, `cb6f52a1` on `origin/fix/profile-scope-ownership` ("never overwrite local config on write") are not in HEAD and were not examined.

## Scope

In scope (`codemie-code`):
- One file-identity decision in `ConfigLoader`: when the computed local path and the global path are the same file (including path aliases and a custom `CODEMIE_HOME`), there is no local scope.
- Apply it consistently to every local-versus-global lookup in `src/utils/config.ts`:
  - profile and layer reads: `resolveProfileName`, `resolveLocalProfileName`, `loadLocalConfigProfile`, `isLocalProfile`, `resolveProfileIdentity`, `resolveIdentityFor`, `resolveLayered`
  - workspace: `resolveWorkspace`, `applyWorkspaceLayers`, `loadLocalMultiProviderConfig`
  - existence: `hasProjectConfig`, `hasLocalConfig`
  - source attribution: `loadWithSources`, `showWithSources`, `getConfigLocationLabel`, `listProfiles`, `getProfile`, `getActiveProfileName`
  - scope dispatch: `loadConfigByScope`, `saveConfigByScope`, `loadSkillsByScope`, `loadAssistantsByScope`
- Review the local-scope write paths for the same collision: `saveLocalMultiProviderConfig`, `initProjectConfig`, `deleteProjectConfig`, `switchProfile`, `deleteProfile`, `updateProfile`. They use plain `fs.writeFile` or `unlink`, so at `$HOME` they would write or delete the global file. Data loss was not reproduced.
- Reconcile the existing start-directory exemption in `isGlobalConfigFile` / `findNearestConfigDir` with the new decision, and revisit the assertion at `project-parity.test.ts:397`.
- Regression tests (listed in the criteria).

Out of scope:
- Profile-setup and persistence logic ([ticket]), upgrade-time workspace migration ([ticket]), subfolder precedence ([ticket]), proxy restart ([ticket]) and the incomplete repo-local file case ([ticket]). These are related but distinct and stay separate.
- Changes in any other repository. The backend and UI are not involved.

## Acceptance Criteria

1. Given the computed global and local config paths identify the same file, when the CLI loads configuration, then that file is treated only as global configuration and not as a separate local scope.
2. Given the CLI is launched with `$HOME` as the working directory and the selected global profile has an explicit project while the global file also holds a different legacy `workspace.codeMieProject`, when identity is resolved, then the profile's own project is used, the binding is not `local`, and the proxy sends that project in `X-CodeMie-Project`.
3. Given a repository-local config file distinct from the global file, when the CLI loads configuration, then its overrides still apply as before.
4. Given any of the local profile, workspace, existence or source-attribution lookups, when the paths differ only by an alias (symlink, case on Windows, trailing separator, relative form) or by a custom `CODEMIE_HOME`, then they all reach the same same-file decision.
5. Given the same-file collision and a genuinely distinct local config, when the regression tests run, then both cases are covered. The local-scope write paths are reviewed for the same collision, and any that would write to or delete the global file are fixed or listed as a follow-up.

## Constraints

- Public repo: nothing tracked in `codemie-code` may carry ticket keys or private hostnames (this story's text stays in Jira and in `docs/stories/`).
- Do not break existing `findNearestConfigDir` behaviour for ancestor directories.
- The roughly fifteen raw-`process.cwd()` callers must be covered by the fix at the `ConfigLoader` level, not left to a per-caller guard.

## Decomposition

Single repository, so dev stays in this ticket. A QA subtask, [ticket], covers test design and manual and regression verification. No dev subtask and no sequence links.

## Open Questions

- Whether versions before v0.16.5 are affected is unverified. It decides whether a backport note is needed.
- The overlap with [ticket] is unverified. Both touch the tolerant read in `loadJsonConfig` (`config.ts:750-757`) and the throw in `loadLocalMultiProviderConfig` (`:825`). Confirm with its owner before merging to avoid conflicting edits.
- Should a legacy v1 global file read as local at `$HOME` be considered fixed by the same-file decision alone? Today it throws a `ConfigurationError` (`config.ts:825`).

## Sources

- Jira [ticket], comment of 2026-11-30 (related-issue review), attachment `codemie-0.16.6-root-cause.md`
- `technical-analysis.md` in this folder · codemie-code
