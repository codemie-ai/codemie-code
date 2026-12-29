# Opt-in gate for the startup profile choice

## Problem

The startup profile choice is committed on this branch. When a global profile is configured and the nearest local `.codemie` config defines profiles, an agent launch without `--profile` prints a warning on stderr. Where prompting is possible, it also asks which profile to use for the run (`src/agents/core/startup-profile-choice.ts`, called from `src/agents/core/AgentCLI.ts:275-291`). That changes the launch experience for existing users, including users whose scripts read stderr. The feature has to be opt-in. Until a user turns it on, the CLI must behave exactly as it did before the feature.

## Behavior

1. `codemie profile startup-profile-choice on|off` stores the setting. It prints a one-line confirmation of the new state.
2. `codemie profile startup-profile-choice` with no argument prints the current state (`on` or `off`) and changes nothing. The read does not write the config file.
3. Any other argument prints an error naming the accepted values and exits non-zero. Nothing is written.
4. The default is off: an absent setting, a config file that does not exist, and a config file that cannot be read all count as off.
5. Off means no launch code path added by the feature runs:
   - no local-profile warning and no prompt in `AgentCLI.handleRun`;
   - `ConfigLoader.load` is called without `loadOptions` and without a pick-derived `name`, as before the feature;
   - `CODEMIE_IGNORE_LOCAL_PROFILE` is not exported to the agent environment. It is not exported as `''` either, because the unset state is the pre-feature state;
   - hook reload (`loadHookConfig`, `identity-fields.ts:311-320`) therefore sees no marker and takes its pre-feature branch.
6. On means the feature works as committed, with no change to its prompt, warning, `--profile` precedence or non-interactive guards (`canPromptForProject`, `CODEMIE_AGENT`).

## Design

**Persistence.** A new optional top-level boolean `startupProfileChoice` on `MultiProviderConfig` (`src/env/types.ts:214`), in the global `~/.codemie/codemie-cli.config.json`. It sits next to the other top-level settings (`userEmail`, `workspace`). The setting is cross-profile, so it does not go in a profile. `loadMultiProviderConfig` returns the parsed file as is, so an extra field survives a read-modify-write.

Two `ConfigLoader` statics follow the `saveUserEmail` pattern (`src/utils/config.ts:955`):
- `isStartupProfileChoiceEnabled(): Promise<boolean>` reads the global config and returns `startupProfileChoice === true`. Any read error is logged at debug level and returns false.
- `setStartupProfileChoice(enabled: boolean): Promise<void>` loads, sets the field, and calls `saveMultiProviderConfig`.

A local `.codemie` config never turns the feature on. The flag is read from the global file only. A repository must not be able to switch a user's startup prompt on.

**Subcommand.** Add `startup-profile-choice [state]` to `createProfileCommand()` in `src/cli/commands/profile/index.ts`, beside `switch`, `delete` and `rename`. It uses the same chalk output and error handling as those commands.

**Gate in the launcher.** In `AgentCLI.handleRun`, the existing condition `options.profile ? {} : await chooseStartupProfile(...)` becomes "no `--profile` and the setting is on". Otherwise the choice is `{}`, the value `chooseStartupProfile` already returns for "nothing to choose". The gate is evaluated once, before the choice. The existing conditions that read `startupChoice.ignoreLocalProfile` (the `ConfigLoader.load` 4th argument at `AgentCLI.ts:291`, the env export at `:480`) are already inert for `{}`. The export is the one exception. It writes `''` for `{}`, so it must be skipped when the setting is off. `chooseStartupProfile` itself is not changed; the gate stays in its caller.

**Everything else the feature touched is inert when off.** `ConfigLoader.load`'s `ignoreLocalProfile` option (`config.ts:84,274,284`) is reached only through a pick. The `identity-fields.ts` reload branch is reached only when the marker equals `'1'`, and only a global pick exports that. Neither needs a code change.

**Docs.**
- `.ai-run/guides/usage/project-config.md:65`: the "Startup profile choice" paragraph says the feature is opt-in and names the command.
- `docs/COMMANDS.md`: add the command to both profile command lists (around lines 765 and 1704), with one line on what it does.

## Acceptance criteria

1. `codemie profile startup-profile-choice on` persists `startupProfileChoice: true` in the global config. `off` persists `false`. Both confirm the new state.
2. Called without an argument, the command prints the current state, `off` when never set, and does not modify the config file.
3. An invalid argument exits non-zero with a message listing `on` and `off`, and writes nothing.
4. With the setting off or unset, an agent launch in a directory that has local profiles and a global profile prints no warning, shows no prompt, and loads config exactly as before the feature.
5. With the setting off or unset, `CODEMIE_IGNORE_LOCAL_PROFILE` is absent from the launched agent's environment, and hook config reload takes its pre-feature path.
6. With the setting on, the launch warning, prompt, per-run pick and hook reload behave as committed, including `--profile` skipping the choice and the non-interactive guards.
7. A missing or unreadable global config counts as off and does not break the launch.
8. The two docs above describe the setting and the command.

## Non-goals

- No redesign of the choice flow, its prompt, its wording or its non-interactive behavior.
- No environment variable or per-project override of the setting. No reading of the flag from a local `.codemie` config.
- No change to `ConfigLoader.load`, `identity-fields.ts` or `listProfiles` logic.
- No tests, per the repository rule for this task, and no git operations.
- No migration or default-on rollout plan. The default stays off until a separate decision.

## Decisions

- Store the flag as a top-level `startupProfileChoice` field in the global config over a per-profile field or a separate settings file: it is a user-wide preference, and `MultiProviderConfig` already holds such fields.
- Read the flag from the global config only over honoring a local `.codemie` value: a repository must not enable a prompt for its users.
- Gate in `AgentCLI.handleRun` over gating inside `chooseStartupProfile`: the setting is read at the launch seam, and the committed module and its tests stay untouched.
- Skip the `CODEMIE_IGNORE_LOCAL_PROFILE` export when off over exporting `''`: off then matches the pre-feature environment exactly.
- Treat an unreadable config as off over failing the launch: a settings read must not block an agent start.
- Print the state when the command has no argument over printing help: a status read-out was requested.
- Use `on|off` as a positional argument over `--enable/--disable` flags: it is the form requested.

## Open risks

- A user who turned the feature on and later runs an old build sees the unknown `startupProfileChoice` field. Existing code ignores unknown top-level fields, so this is believed harmless but is not verified.
- Legacy-format global configs are migrated in memory on read. `on|off` writes the migrated v2 form, the same side effect `saveUserEmail` already has.
