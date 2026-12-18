# EPMCDME-18028 Rework: Startup Profile Choice Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Match the ticket exactly. At launch, when a global profile is configured and the nearest local `.codemie` config defines one or more profiles, warn that they are available; where prompting is possible, offer the global profile plus the local profiles in a list designed like the `codemie profile switch` list, and run with the pick.

**Architecture:** One small helper (`startup-profile-choice.ts`, in `src/agents/core/`) lists local profiles via `ConfigLoader.listProfiles`, writes the warning, and (when allowed) prompts with its own small keypress loop that renders through the already-exported profile-list renderer. `AgentCLI.handleRun` feeds the pick into the existing `cliOverrides.name`. Picking the global profile adds one `ConfigLoader.load` option, `ignoreLocalProfile`, so a same-named local profile or the local `activeProfile` overlay cannot replace it. All other first-iteration machinery is reverted. `codemie profile switch` and everything under `src/cli/commands/profile/**` is NOT changed.

**Tech Stack:** TypeScript (ES modules, `@/` alias, `.js` imports), Vitest.

**Spec:** none (requirements inline; analysis at `docs/superpowers/tasks/2026-12-09-startup-profile-choice/technical-analysis.md`).

Commit per task using the repository's existing convention.

## Acceptance criteria

- With a global profile configured and one or more profiles defined in the nearest local `.codemie` config, startup writes a warning naming those local profile(s), on every launch without `--profile`, including launches that cannot prompt.
- Where prompting is possible, a list styled like `codemie profile switch` is shown: first "Continue with <global profile name>" (tagged `[Global]`, preselected so Enter keeps the global profile), then each available local profile (tagged `[Local]`); the user can choose any of them.
- The run uses the chosen profile (nothing is persisted).
- Choosing global never loads a local profile (same name, or via the local `activeProfile`).
- No local profiles (or no global profile): startup is unchanged, no new output or prompt.
- `git diff upstream/main -- src/cli/commands/profile` is empty (profile switch untouched).

## Decisions (ticket interpretation)

- **"Available"** = every profile in the nearest local `.codemie` config (`listProfiles` rows with `source === 'local'`), not only the one a launch would use. A legacy single-provider local file is not listed by `listProfiles` and is out of scope.
- **Warning is unconditional on prompt ability** (AC1): non-prompt launches (task, `CODEMIE_NO_PROMPTS`, non-TTY, `CODEMIE_AGENT`) get the warning on stderr only, no choice, and profile resolution continues exactly as today.
- **Choice only where prompting is possible**: guards `canPromptForProject({ task })` and `!process.env.CODEMIE_AGENT`.
- **`--profile`**: assumption: the user already chose explicitly, so neither warning nor offer is shown and startup is unchanged.
- **Global profile offered** = the global `activeProfile`; exactly one global row, FIRST and preselected (Enter keeps global). Below it, the local profiles. List = that row + local profiles, nothing else.
- **No global profile configured** (global `activeProfile` absent from global profiles): precondition unmet, no warning, no offer, startup unchanged.
- **UI**: `profile switch` is only the visual reference. The helper owns a small prompt (cursor starts on the preselected row; Up/Down move, Enter confirms, Esc/Ctrl-C cancels) using `KEY`/`ANSI` from `src/cli/commands/shared/selection/constants.js`, and renders every frame with `renderProfileSelectionUI` (already exported from `src/cli/commands/profile/index.ts` on `upstream/main`, which `profile/__tests__/index.test.ts` imports) so rows look identical: name, `(provider)`, `[Local]`/`[Global]` tag, green marker on the preselected row. Importing is read-only; nothing in `profile/**` is edited or newly exported. Fallback only if `renderProfileSelectionUI` is not exported on `upstream/main`: build the rows locally with `buildSingleChoiceRow`/`buildTopLine` from `src/cli/commands/shared/selection/ui.js` (a few lines), still without touching `profile/**`. No new shared abstraction.

## Review Focus

- Local file with 2+ profiles and no usable `activeProfile`: warns and lists all of them.
- Same name locally and globally: two rows distinguished by tag and position; choosing global must not load the local one. The result is decided by which row object is returned, never by parsing the "Continue with" label.
- Esc/Ctrl-C in the prompt exits 130, no launch; stdin raw mode is restored on every exit path.
- Known limit (assumption): hook and launch-identity processes reload by `CODEMIE_PROFILE_NAME` only, so in the same-name collision case they resolve the local profile; accepted rather than adding an env var.

---

### Task 1: Revert first-iteration machinery

**Files:** restore to `upstream/main` with `git checkout upstream/main -- <path>`. Run `git status` first and leave the unrelated modified `.codemie/codemie-cli.config.json` alone; confirm with `git diff upstream/main -- <path>` that each diff is first-iteration work only (if a file also carries unrelated upstream changes, revert only the first-iteration hunks):
- `src/utils/project-binding.ts`, `src/utils/__tests__/project-binding.test.ts`
- `src/agents/core/launch-identity.ts`, `src/agents/core/__tests__/launch-identity.test.ts`
- `src/agents/core/event-fields/identity-fields.ts`, `src/agents/core/event-fields/__tests__/identity-profile.test.ts`
- the `OtlpAgentAdapter.test.ts` under `src/agents/plugins/claude-code-otlp/` (locate with Glob)
- `src/utils/config.ts`, `src/utils/__tests__/config-partial-local.test.ts`, `src/utils/__tests__/config-project-override.test.ts`
- `src/agents/core/AgentCLI.ts`, `src/agents/core/__tests__/AgentCLI-project-seam.test.ts`
- `src/cli/commands/profile/index.ts` (and `src/cli/commands/profile/__tests__/index.test.ts` if it differs)
- `.ai-run/guides/usage/project-config.md`
- Delete: `src/cli/commands/profile/selection.ts` (first-iteration extraction; `upstream/main` has the renderer and key loop inside `profile/index.ts`), `src/agents/core/global-profile-offer.ts`, `src/agents/core/__tests__/global-profile-offer.test.ts`

Do not touch `docs/superpowers/**`. `Grep` `src` for any remaining importer of `profile/selection` (only `global-profile-offer.ts` imported it; it is deleted) and re-point or remove it.

**Interfaces:** Produces: a tree with no `ignoreLocalConfig`, `IGNORE_LOCAL_CONFIG_ENV`, `isLocalConfigIgnored`, `getLocalProfileInUse`, `offerGlobalProfileInsteadOfLocal`, `profile/selection`; no env var, identity or workspace/`.env` changes.

**Test-first:** no — pure revert; verified by the commands below.

- [ ] **Step 1:** Run the checkouts and deletions, then `Grep` `src` for `ignoreLocalConfig|IGNORE_LOCAL_CONFIG|isLocalConfigIgnored|getLocalProfileInUse|global-profile-offer|profile/selection` (expect no matches), `npm run typecheck`, and `npx vitest run src/utils/__tests__ src/agents/core src/cli/commands/profile` (expect PASS).
- [ ] **Step 2 (verification):** `git diff upstream/main -- src/cli/commands/profile` must print nothing, and `git status` must list no path under `src/cli/commands/profile`.

### Task 2: `ignoreLocalProfile` load option

**Files:**
- Modify: `src/utils/config.ts` (`load`/`resolveLayered`, around `:228-320`; interface near `:83`)
- Test: `src/utils/__tests__/config-project-override.test.ts`

**Interfaces:**
- Produces: `export interface LocalConfigLoadOptions { ignoreLocalProfile?: boolean }` and `ConfigLoader.load(workingDir, cliOverrides, envDir, loadOptions?)`.

**Test-first:** yes — local config with profile `work` and `activeProfile: 'work'`, plus a global profile `work`: `load(dir, { name: 'work' }, dir, { ignoreLocalProfile: true })` returns the global `work` values, and the same call without the option returns the local overlay. Second case: local `activeProfile: 'team'` with `{ name: 'work' }` and the option returns the global `work` values.

- [ ] **Step 1:** Write the failing tests above; run `npx vitest run src/utils/__tests__/config-project-override.test.ts -t ignoreLocalProfile` (expect FAIL).
- [ ] **Step 2:** In `resolveLayered`, when `loadOptions?.ignoreLocalProfile` is true set `localProfileName = undefined` and `localConfig = {}`. Touch nothing else (local workspace, `.env`, identity layers unchanged).
- [ ] **Step 3:** Re-run the test file (expect PASS).

### Task 3: Startup warning, choice and AgentCLI wiring

**Files:**
- Create: `src/agents/core/startup-profile-choice.ts`
- Modify: `src/agents/core/AgentCLI.ts` (the `ConfigLoader.load` call at `:270-294`)
- Modify: `.ai-run/guides/usage/project-config.md` (one short paragraph: launch warns about local profiles and offers a per-run choice, nothing saved)
- Test: `src/agents/core/__tests__/startup-profile-choice.test.ts`; `src/agents/core/__tests__/AgentCLI-project-seam.test.ts`

**Interfaces:**
- Consumes: `ConfigLoader.listProfiles(dir)`, `ConfigLoader.loadMultiProviderConfig()`, `renderProfileSelectionUI` (from `@/cli/commands/profile/index.js`, read-only import) and the `ProfileInfo` type (from `@/cli/commands/profile/display.js`), `KEY`/`ANSI` (from `@/cli/commands/shared/selection/constants.js`), `sanitizeDisplayText` (from `@/utils/project-binding.js`).
- Produces:

```ts
export interface StartupProfileChoice { name?: string; ignoreLocalProfile?: boolean }
export async function chooseStartupProfile(
  configDir: string,
  opts: { canPrompt: boolean },
  deps?: { prompt?: (message: string, rows: ProfileInfo[]) => Promise<ProfileInfo>; writeStderr?: (text: string) => void }
): Promise<StartupProfileChoice>;
```

Behavior: return `{}` silently when there are no local rows, or the global `activeProfile` is not among the global profiles. Otherwise write a yellow warning to stderr naming the local profile(s) (names through `sanitizeDisplayText`; swallow stderr write errors). If `!canPrompt` return `{}`. Else call the prompt (default: the helper's own private keypress loop, about 30 lines, rendering each frame with `renderProfileSelectionUI({ message, profiles: rows, cursorIndex })`; cursor starts on the `active` row) with the warning text as `message` and rows in this order:
1. the global row: `{ name: 'Continue with <global activeProfile>', active: true, profile: <that global profile>, source: 'global' }` (preselected, so Enter remains on global);
2. one row per local profile exactly as `listProfiles` returns it, with `active: false` and `source: 'local'`.

Result, decided by which row object comes back (never by the label): the global row gives `{ name: <global activeProfile>, ignoreLocalProfile: true }`; a local row gives `{ name: <local name> }`. Esc/Ctrl-C: restore stdin (raw mode off, pause, remove the data listener), write a newline and `process.exit(130)`.

AgentCLI: `const choice = options.profile ? {} : await chooseStartupProfile(configDir, { canPrompt: canPromptForProject({ task: options.task }) && !process.env.CODEMIE_AGENT })`; pass `name: (options.profile as string | undefined) ?? choice.name` and, when set, `{ ignoreLocalProfile: true }` as the fourth `load` argument.

**Test-first:** yes — helper tests (stubbed `prompt`/`writeStderr`, temp config dir or mocked `ConfigLoader`); none of them touches `profile switch`:
(a) two local profiles, no `activeProfile`, global configured, can prompt: the warning names both; the rows passed to `prompt` are, in order, the global row (`name` `Continue with <global>`, `source: 'global'`, `active: true`, the only active row) then both local rows (`source: 'local'`, `active: false`); nothing else;
(b) returning a local row gives `{ name: 'L' }` only;
(c) returning the global row gives `{ name: G, ignoreLocalProfile: true }`, also when a local profile is named `G` (two rows, global wins by object identity);
(d) `canPrompt: false`: warning written, prompt not called, `{}`;
(e) no local profiles, or no global profile: `{}`, nothing written, prompt not called;
(f) the default prompt with a fake stdin: Enter immediately returns the global row (preselected), Down then Enter returns the first local row, Esc exits 130, and raw mode is restored.
Seam tests: `--profile` skips the helper; a pick reaches `ConfigLoader.load` as `name` (+ option for global); `canPrompt` is false for task mode, `CODEMIE_AGENT`, `CODEMIE_NO_PROMPTS` and non-TTY.

- [ ] **Step 1:** Write the tests above.
- [ ] **Step 2:** Run `npx vitest run src/agents/core/__tests__/startup-profile-choice.test.ts src/agents/core/__tests__/AgentCLI-project-seam.test.ts` (expect FAIL).
- [ ] **Step 3:** Implement the helper, the AgentCLI wiring and the guide paragraph. Confirm first that `renderProfileSelectionUI` is exported from `src/cli/commands/profile/index.ts` on `upstream/main`; if not, use the local-rows fallback in Decisions.
- [ ] **Step 4:** Re-run both files (expect PASS), then `npm run typecheck` and `npm run lint`.
- [ ] **Step 5 (verification):** `git diff upstream/main -- src/cli/commands/profile` prints nothing.

### Task 4: Hook reload and copilot launch resolve the chosen profile

**Files:**
- Test: `src/agents/core/event-fields/__tests__/identity-profile.test.ts`
- Check, change only if needed: `src/agents/plugins/copilot-cli/copilot-cli.launch-env.ts:14` and its caller

**Test-first:** yes — characterization, expected to pass with no source change (`identity-fields.ts:308-318` loads by name): in a managed launch env, `CODEMIE_PROFILE_NAME` set to a local-only profile makes `loadHookConfig` return that profile; set to a global profile with no local counterpart while the local `activeProfile` names another, it returns the global profile.

- [ ] **Step 1:** Add the two tests; run `npx vitest run src/agents/core/event-fields/__tests__/identity-profile.test.ts` (expect PASS; on FAIL make the smallest fix in `identity-fields.ts`).
- [ ] **Step 2:** `Grep` callers of `loadCopilotLaunchEnv`; if its `overrides` lack the chosen `name`, pass `choice.name` (no new options); otherwise change nothing. Add a test only if a change was made.
- [ ] **Step 3:** Run `npm run typecheck` and `npx vitest run src/agents` (expect PASS).

### Task 5: Remove the superseded first-iteration task directory (run last)

**Files:** delete `docs/superpowers/tasks/2026-12-04-prompt-local-vs-global-profile-at-startup/` (`git rm -r`, then commit). Do not touch `docs/superpowers/tasks/2026-12-09-startup-profile-choice/`.

**Test-first:** no — file removal.

- [ ] **Step 1:** After all code tasks pass, run `git rm -r docs/superpowers/tasks/2026-12-04-prompt-local-vs-global-profile-at-startup`, check `git status` shows only that directory staged, and commit.

## Notes (not tasks)

- `docs/superpowers/reviews/2026-12-09-profile-prompt-delta/` holds first-iteration review artifacts; the user decides whether to keep or remove it.
