# EPMCDME-18101: Tolerate an incomplete local config

## Intent

Workspace settings now live outside profiles, so a team can commit a `.codemie/codemie-cli.config.json` that only sets the project, for example `{"version":2,"workspace":{"codeMieProject":"x"}}`. Today every command that loads config fails in that repo with `Unrecognized config format at <path>. Expected multi-provider (version 2) format.`. The failing commands include `codemie-claude`, `codemie profile status` and `codemie doctor`. With this change, the CLI uses the user's global profile and still applies the file's workspace. Saving to that file must never change which profile it selects.

## Current behaviour (from technical-analysis.md)

- `ConfigLoader.loadLocalMultiProviderConfig` (`src/utils/config.ts:809-826`) returns a complete v2 object as is. For a missing file, bad JSON or `{}` it returns `{version:2, activeProfile:'default', profiles:{}}`. Any other shape throws `ConfigurationError`. A complete v2 object is what `isMultiProviderConfig` accepts (`src/env/types.ts:241`): `version === 2` and truthy `profiles` and `activeProfile`.
- On the read path it is called by `resolveWorkspace` (`:396`) and `resolveIdentityFor` (`:444`). Both read only `.workspace`, and they are reached from `load()`, `loadWithSources()` and `resolveProfileIdentity()`.
- On the write path every local writer loads through it and saves through `saveLocalMultiProviderConfig` (`:832`): migrations 004 (`:26-29`), 005 (`:46-51`) and 007 (`:56-59`), skills/assistants project-scope saves via `loadConfigByScope`/`saveConfigByScope` (`:188-200`), and `updateProfile` (`:1213-1217`). Migrations 004 (`004…:69-74`) and 007 (`007…:127-131`) save spread copies of the loaded object.
- Three writers do not go through that pair: `switchProfile` (`:1074-1092`), `deleteProfile` (`:1010-1035`, which writes `activeProfile: ''` after it removes the last local profile) and `initProjectConfig` (`:1335`). This change leaves them as they are.
- The other local readers already read raw JSON and fall back to the global profile when the file is not a complete v2 object (`:619`, `:661`, `:690`, `:1105`, `:1175`, `:1262`). `resolveProfileName` honours a local `activeProfile` naming a global-only profile only for a complete file (`:657-677`). `resolveIdentityFor` already handles a local workspace alongside a global profile (`:483-497`).

## Design

1. **Classification.** One private classification of the raw local file, shared by the loader, the save step and `updateProfile`, has four kinds. *Empty* is a missing file, bad JSON or `{}`. *Complete* is a file that passes `isMultiProviderConfig`. *Partial* is a non-empty object with `version === 2` that is not complete; a missing or empty `profiles`/`activeProfile` counts as not set. *Unrecognised* is anything else.
2. **Loader.** `loadLocalMultiProviderConfig` accepts a partial file. In memory, a `profiles` that is not set becomes `{}` and an `activeProfile` that is not set becomes a neutral "not set" value (`''`), never `'default'`. As a result, reads fall back to the global profile and the file's `workspace` keeps its current whole-object override.
3. **Save.** `saveLocalMultiProviderConfig` re-reads the file at save time. Only when the file on disk is partial, a `profiles` or `activeProfile` key whose in-memory value is still the placeholder (empty `profiles`, or not-set `activeProfile`) is written as it is on disk, and a key absent on disk stays absent. If a writer set a real value, the key is written. An empty or complete file is saved as today, with `profiles: {}`. This rule sits only in the load/save pair, as one helper. Individual migrations do not change.
4. **`updateProfile`.** It edits a local profile only when the local file on disk is complete. Otherwise it edits the global profile.
5. **Unchanged.** A missing file and `{}` still load as `activeProfile:'default', profiles:{}`. A complete v2 local file is handled exactly as today. Any other non-empty local file still throws today's `ConfigurationError` with the same message: no `version`, a legacy `provider`/`baseUrl` file, or anything else unrecognized.

## Acceptance criteria

1. Local files `{"version":2}`, `{"version":2,"workspace":{...}}`, `{"version":2,"activeProfile":"default"}`, `{"version":2,"profiles":{}}`, `{"version":2,"activeProfile":"","profiles":{},"workspace":{...}}` and `{"version":2,"profiles":{"x":{...}}}` do not throw from `load()`, `resolveWorkspace()` or `resolveProfileIdentity()`, and the global profile is the one used. For a partial file whose `activeProfile` names a different profile, the user's global active profile still runs.
2. With a workspace-only local file, the resolved workspace is the local file's `workspace` (whole-object override), and identity resolution reports a global profile (`isLocalProfile: false`).
3. `codemie-claude -p`, `codemie profile status` and `codemie doctor` exit 0 with a valid global profile and any file from AC1.
4. Saving through `saveLocalMultiProviderConfig` a partial file loaded by the loader (including runs of migrations 004/005/007 and skills/assistants project-scope saves) does not add `activeProfile` or `profiles` to it, and keeps its other fields. In particular, migrations 004 and 007 add neither key to a workspace-only or a version-only file.
5. A missing local file, `{}`, and a complete valid v2 local file behave as before, including what a save writes into them.
6. A non-empty local file without `version: 2` still fails with `Unrecognized config format at <path>. Expected multi-provider (version 2) format.`. `CoworkEventProducer.test.ts:419-439` passes unchanged.
7. Regression tests cover workspace-only and version-only local configs through `load()`/`resolveWorkspace()`/`resolveProfileIdentity()`, the save round-trip from AC4, and `updateProfile` from AC8.
8. `updateProfile` beside a partial local file that has `profiles` updates the global profile and leaves the local file unchanged.

## Non-goals

- A partial global config file losing `workspace`, skills, assistants or `userEmail` on the next global save (`loadMultiProviderConfig` `:801-806`). Follow-up.
- A local `activeProfile` that names a profile that does not exist overriding a valid global one (`:1161`, `:1271`). This includes the existing case where a newly created local file gets `activeProfile: 'default'`. Follow-up.
- Legacy local files (no `version`, with `provider`/`baseUrl`) breaking `load()` through the same throw. Follow-up.
- Changing the `isMultiProviderConfig` type guard or its truth table (`src/env/__tests__/types.test.ts`).

## Decisions

- Readers and writers both accept a partial v2 local file, over fixing reads only or filling defaults on load. — user
- A missing `activeProfile` loads as a neutral "not set" value, over the literal `'default'`. — user
- The "don't write placeholders" rule lives in `saveLocalMultiProviderConfig`, over changes in each migration or writer. — user
- Only version 2 files fall back to the global profile; other unrecognized non-empty files keep the `ConfigurationError`. — user
- A missing file and `{}` keep today's `activeProfile:'default'` placeholder, over making them neutral too. — user
- `isMultiProviderConfig` stays unchanged, over widening it, because the raw readers use it to decide whether a local file counts at all (its profiles, or its selection of a global profile).
- One private classification of the raw local file shared by the loader, the save step and `updateProfile`, over each of them deciding the file's kind on its own.
- An empty `profiles` or `activeProfile: ''` counts as not set, over only an absent key, because `deleteProfile` writes `activeProfile: ''`.
- The save step re-reads the file on disk, over carrying its shape from load, because migrations 004 and 007 save spread copies.
- `updateProfile` beside a partial file edits the global profile, over writing into local profiles that no reader uses.
- A partial file's `activeProfile` is ignored and the global active profile runs, over honouring it as for a complete file, per the ticket's "the global profile is used". Adding `profiles: {}` to the file makes the same name select.

## Left to the builder

- Where the new tests go. The fixtures in `config-project-override.test.ts:18-54`, `config-update-profile.test.ts` and the per-migration tests are the patterns to follow.
