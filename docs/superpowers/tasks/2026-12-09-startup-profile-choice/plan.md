# Opt-in Startup Profile Choice Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Gate the committed startup profile choice behind a global opt-in setting toggled by `codemie profile startup-profile-choice on|off`, default off.

**Architecture:** A top-level `startupProfileChoice` boolean in the global config, read and written by two `ConfigLoader` statics. A new `profile` subcommand toggles it. `AgentCLI.handleRun` reads it once and skips the choice and the env export when off.

**Tech Stack:** TypeScript (ES modules, `.js` import suffix), commander, chalk, Vitest.

**Spec:** `docs/superpowers/tasks/2026-12-09-startup-profile-choice/spec.md`

Commit per task using the repository's existing convention.

## Global Constraints

- Flag is read from the global `~/.codemie/codemie-cli.config.json` only, never from a local `.codemie` config.
- Absent setting, missing config, unreadable config all mean off; a read error is logged at debug level and never fails a launch.
- Off means `CODEMIE_IGNORE_LOCAL_PROFILE` is not exported at all (not `''`), and `ConfigLoader.load` gets no pick-derived `name` or `loadOptions`.
- No change to `chooseStartupProfile`, `ConfigLoader.load`, `identity-fields.ts` or `listProfiles`.
- No env var or per-project override. No tests (not requested, AGENTS.md).

## Code Style and Patterns

Every implementation task must follow this note. Code must read easily for both human and AI engineers.

- Avoid complex one-line ternaries and chained or compound statements. Use intermediate named variables.
- Prefer early returns over nested conditionals.
- Extract small named helpers when a block does more than one thing.
- Follow the existing patterns in the files touched: `saveUserEmail`-style `ConfigLoader` statics, the existing profile subcommand structure (`createRenameCommand`), `canPromptForProject`-style gates.
- Follow AGENTS.md conventions: `.js` import extensions, `@/` alias over deep relative imports, `logger.debug` instead of `console.log` for diagnostics, explicit return types on exports, no `any`.

## Review Focus

- Launch with config file missing or unparsable: treated as off, launch proceeds.
- `startup-profile-choice` with no argument: prints state and must not write the config file.
- Invalid argument (e.g. `maybe`, `ON`-style mismatches): exit non-zero, nothing written.
- `--profile` given while setting is on: still skips the choice.
- Legacy-format global config: `on|off` writes migrated v2 form (same as `saveUserEmail`).

---

### Task 1: Persisted setting in the config layer

Follow "Code Style and Patterns".

**Files:**
- Modify: `src/env/types.ts:219` (add `startupProfileChoice?: boolean;` to `MultiProviderConfig` beside `userEmail`)
- Modify: `src/utils/config.ts:955-959` (add two statics after `saveUserEmail`)

**Interfaces:**
- Produces: `ConfigLoader.isStartupProfileChoiceEnabled(): Promise<boolean>`, `ConfigLoader.setStartupProfileChoice(enabled: boolean): Promise<void>`

- [ ] **Step 1: Add the optional field** with a one-line doc comment saying it is a user-wide, global-only opt-in.
- [ ] **Step 2: Implement `isStartupProfileChoiceEnabled`.** Call `loadMultiProviderConfig()` in try/catch; return `config.startupProfileChoice === true`; on error `logger.debug(...)` and return false. Must not write the file.
- [ ] **Step 3: Implement `setStartupProfileChoice(enabled)`** following `saveUserEmail`: load, set field, `saveMultiProviderConfig`.

Test-first: no — tests not requested (AGENTS.md)

### Task 2: `profile startup-profile-choice [state]` subcommand

Follow "Code Style and Patterns".

**Files:**
- Modify: `src/cli/commands/profile/index.ts` (new `createStartupProfileChoiceCommand(): Command` after `createRenameCommand` at line ~500; register with `.addCommand(...)` after line 73)

**Interfaces:**
- Consumes: Task 1 statics.

- [ ] **Step 1: Implement the command** named `startup-profile-choice` with optional `[state]` argument, same chalk and `logger.error` + `process.exit(1)` style as `createRenameCommand` (`index.ts:482-500`). Behavior:
  - `on` / `off`: call `setStartupProfileChoice(true|false)`, print one line, e.g. `✓ Startup profile choice: on`.
  - no argument: print `Startup profile choice: on|off` from `isStartupProfileChoiceEnabled()`; no write.
  - anything else: print an error naming `on` and `off` (chalk.red), `process.exit(1)`, no write. Validate before any config call.
- [ ] **Step 2: Register** the command in `createProfileCommand()` chain.

Test-first: no — tests not requested (AGENTS.md)

### Task 3: Gate the choice in `AgentCLI.handleRun`

Follow "Code Style and Patterns".

**Files:**
- Modify: `src/agents/core/AgentCLI.ts:275-291` and `:480`

**Interfaces:**
- Consumes: `ConfigLoader.isStartupProfileChoiceEnabled()`.

- [ ] **Step 1: Read the setting once** before `startupChoice` (line 278): `const startupChoiceEnabled = !options.profile && await ConfigLoader.isStartupProfileChoiceEnabled();`. Do not use a ternary: declare `let startupChoice: StartupProfileChoice = {};` (use the existing result type), then `if (startupChoiceEnabled) { startupChoice = await chooseStartupProfile(...); }`, or move it into a small named helper with an early return, whichever reads clearest in the file. Keep `canPrompt` argument unchanged. Update the comment above to mention opt-in.
- [ ] **Step 2: Gate the export at line 480.** Make the `CODEMIE_IGNORE_LOCAL_PROFILE` assignment run only when `startupChoiceEnabled`, so off leaves the variable unset. Keep the existing `'1' : ''` value logic when on. Ensure `startupChoiceEnabled` is in scope at line 480 (hoist if needed, same function).

Test-first: no — tests not requested (AGENTS.md)

### Task 4: Docs

Follow "Code Style and Patterns" where it applies (match each file's existing format).

**Files:**
- Modify: `.ai-run/guides/usage/project-config.md:65` ("Startup profile choice" paragraph: state it is opt-in, default off, enabled with `codemie profile startup-profile-choice on`, global config only)
- Modify: `docs/COMMANDS.md` (both profile command lists, near lines 765 and 1704: add `codemie profile startup-profile-choice [on|off]` with one line: turns the local-profile warning and per-run profile prompt at agent launch on or off, no argument shows the state)

- [ ] **Step 1: Edit both files** as above, matching each list's existing format.

Test-first: no — tests not requested (AGENTS.md)

---

negative-constraints: honored — local config never read (Task 1 uses global load only); export skipped not `''` (Task 3 step 2); no change to `chooseStartupProfile`/`ConfigLoader.load`/`identity-fields.ts` (no task touches them); no env/per-project override (none added); no tests or git tasks.
