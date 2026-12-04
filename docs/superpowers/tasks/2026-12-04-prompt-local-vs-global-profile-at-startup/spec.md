# Spec: Choose local or global profile at agent launch (EPMCDME-18028)

## Problem

When a managed agent (`codemie-claude`, `codemie-codex`, ...) starts in a folder whose nearest `.codemie/` selects a local profile, the CLI silently applies it: `resolveProfileName` takes the local `activeProfile` (`src/utils/config.ts:696`) and `resolveLocalProfileName` can apply a lone local profile (`config.ts:724`). `AgentCLI.handleRun` (`src/agents/core/AgentCLI.ts:260-270`) says nothing about it. Users get an unexpected profile with no warning.

The acceptance criteria below cover agent launches only. Other commands (`models`, `doctor`, `proxy`, `assistants`) keep the silent local selection.

## Behavior

A profile selection is `{name, scope}`. Scope is the profile type shown by `codemie profile` (`[Global]` or `[Local]`), not a name. The user picks one profile for the run.

1. **Trigger.** In `AgentCLI.handleRun`, before `ConfigLoader.load`, if `--profile` was not given, resolve the profile the launch would use today. Only when that profile is a local profile (the nearest `.codemie`, `findNearestConfigDir`, defines it and the loader would select it), the CLI warns that a local profile is in effect and offers the choice. One predicate beside `resolveLocalProfileName` (`config.ts:724-745`) answers it, so the trigger and the loader cannot disagree. When the current profile is global, there is no prompt and no change, even if the folder holds local profiles.
2. **Interactive choice (one prompt).** Gated by `canPromptForProject({task})`, using an inquirer `list` with an injectable prompt dependency, as in `launch-identity.ts`. The prompt is a function that returns the selection, so other launchers can reuse it. The list holds the current local profile first ("keep `<name>` [Local]", the default), then each global profile ("`<name>` [Global]"). Picking a global profile is the whole second step; there is no scope-first step. When no global profile exists, there is nothing to choose: print the warning only and continue with the local profile.
3. **Global.** The run uses the chosen global profile and ignores the local file entirely: no overlay (including a same-named local profile), no local project identity, no local values from the workspace or `.env` layers.
4. **Local.** The run keeps the current local profile through the existing layering (`config.ts:268-282`): the local profile is applied over a global base, so partial local profiles keep working. When it has no global counterpart, the base is the global active profile.
5. **Non-interactive** (`--task`, non-TTY, `CODEMIE_NO_PROMPTS=1`, `CODEMIE_AGENT`): when the current profile is local, print one stderr warning that names the profile and scope in effect and says `--profile` overrides it, then continue with today's resolution. No prompt. When the current profile is global, print nothing.
6. **Explicit `--profile <name>`:** no prompt and no warning; the existing rule (`config.ts:700`) applies.
7. **Current profile not local:** no change in behavior or output.
8. **Persistence:** none. Nothing is written to either config file; the next launch asks again.
9. The warning text and profile names are printed with `sanitizeDisplayText`.
10. **Docs:** update "Profile Resolution" in `.ai-run/guides/usage/project-config.md` to describe the launch-time choice, the skip rules and the non-interactive fallback.
11. **Scope option on the loader.** `ConfigLoader.load` accepts an optional scope next to the name. Scope `global` skips the local file, the project layer and local identity. Scope `local` keeps today's layering. The launcher exports the scope as an env value next to `CODEMIE_PROFILE_NAME`, and `loadHookConfig` (`identity-fields.ts:306-313`) reads it, so hooks and analytics of a global run report the global profile and not the declined local project. Callers that pass nothing, and runs without the env value, behave as today.

## Acceptance criteria

- AC1: When the profile the launch would use is a local profile and the launch is interactive, a warning naming it is shown and the user is offered to keep it or switch to a global profile.
- AC2: The prompt lists the current local profile and the global profiles; picking a global profile selects it directly. When no global profile exists, only the warning is shown.
- AC3: The run uses exactly the selected profile and scope (`CODEMIE_PROFILE_NAME` and the scope env value reflect it).
- AC4: Choosing a global profile yields a config containing no local-file values, including project identity, also when a same-named local profile exists, and the hook and analytics events of that run report the global profile and no local project.
- AC5: Non-interactive launches with a local current profile print one stderr warning naming the profile and scope in effect and that `--profile` overrides it, and resolve as today.
- AC6: `--profile` skips the prompt.
- AC7: When the current profile is not local, startup is unchanged: no prompt, no warning.
- AC8: The choice is not persisted.

## Non-goals

- No change to how other commands (`models`, `doctor`, `proxy`, `assistants`) select a profile: they pass no scope and keep implicit local selection until they adopt the option.
- No persistence and no "remember this folder" option; `codemie profile switch` stays the only writer of `activeProfile`.
- No change to how local profiles are created or merged.
- No blocking or erroring in non-interactive runs.

## Decisions

- Scope is agent launches only, over every command that loads a profile. — user
- Prompt only when the profile the launch would use is local, over prompting whenever the folder has local profiles. — user
- One prompt listing the current local profile and the global profiles, over a scope-first two-step choice. — user
- Global means pure global (local file ignored entirely) over keeping local project identity. — user
- Non-interactive launches warn once and keep today's behavior over defaulting to global or failing. — user
- An explicit `--profile` skips the prompt over asking anyway. — user
- The choice is per run only over remembering it in the local `activeProfile`. — user
- A selection is `{name, scope}`, where scope is the profile type (`[Global]` or `[Local]`), over a name alone. — user
- The loader gains an optional scope input and hooks read an exported scope env value, over implementing the choice only in the launch path. — user
- The user picks one profile per run, over choosing several. — user
- Keeping the current local profile applies it over a global base as today, over running it stand-alone. — user
- With no global profile the prompt is skipped and only the warning shows, over a prompt with one option.

## Risks

- A local `activeProfile` that names a global-only profile makes the current profile global, so project identity from the local file still applies silently and never prompts (by the user's trigger).
- Whether a lone local profile applied by `resolveLocalProfileName` rule 3 counts as "the current profile is local" needs the predicate to say so explicitly. Verify at planning.
- Which global base applies to a local profile with no global counterpart (the global active profile is intended) is not confirmed in code (`config.ts:268-282`). Verify at planning.
- The workspace identity and `.env` layers (`config.ts:239`, `applyWorkspaceLayers` `:284`, `:336`) must not reintroduce local values after a global skip. Not yet read; verify at planning.
- Verify at planning how `listProfiles()` (`config.ts:1201`) reports a same-named local and global profile (one entry or two); the global entries in the prompt depend on it.
- Verify at planning that nothing besides the launcher and `loadHookConfig` reads `CODEMIE_PROFILE_NAME` in a way that needs the scope.
- Other commands started from the same folder can still resolve to the local profile that the user declined for the agent, until they adopt the scope option.
