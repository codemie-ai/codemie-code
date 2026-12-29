# EPMCDME-19110 Setup reduction wording Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** In `codemie setup`, "Analytics privacy" step, the `Current:` line says the global setting applies to this project when prompt reduction is on globally.

**Architecture:** Wording-only change inside `printCurrentReduction` (CLI command layer). Choices, write behaviour and the settings layer are untouched.

**Tech Stack:** TypeScript (ES modules, `.js` import extensions, no `any`), chalk, `console.log`.

Commit per task using the repository's existing convention.

## Acceptance criteria

- Global on, project has no own setting, not the global directory: prints `Current: on for all projects, including this one (<projectName>)`.
- The same sentence is printed when `projectState` is `off`, `on` or `unreadable`; "this project (<name>) off" is never printed any more.
- Global on and `projectState === 'on'`: the sentence is followed by ` · this project also has its own setting`.
- Global on and `projectIsGlobal`: output stays `Current: on for all projects` with no project part.
- Global-off branches (`Current: global off`, `Current: global off · this project (<name>) on|off`) and the dim `projectIsGlobal` note are unchanged.
- `reductionChoices`, `applyReductionChoice`, `readReductionFlag` and every file other than `src/cli/commands/setup.ts` are unchanged.

Negative-constraints pass: no tests written or run (AGENTS.md policy), no doc edits, no changes outside `printCurrentReduction`'s globalOn branch; Task 1 honors all of them.

### Task 1: Reword the globalOn branch of `printCurrentReduction`

**Files:**
- Modify: `src/cli/commands/setup.ts:544-547` (the `if (ctx.globalOn)` branch only)

Test-first: no — project policy (AGENTS.md): tests only on explicit user request

- [ ] **Step 1: Edit the globalOn branch**
  - Replace the `projectPart` computation (:546) so that:
    - `projectIsGlobal` gives an empty project part (unchanged behaviour);
    - otherwise the sentence is `, including this one (${ctx.projectName})`, for every `projectState`;
    - when `ctx.projectState === 'on'` (and not `projectIsGlobal`), append ` · this project also has its own setting` after that sentence.
  - The final `console.log(chalk.white(...))` at :547 keeps the `\nCurrent: on for all projects` prefix followed by the project part.
  - Replace the comment at :545 with one line stating that the project's own flag outlives a later global switch-off, so it is still noted when set.
  - Leave :548-555 (global-off branches and the `projectIsGlobal` dim note) byte-identical.

- [ ] **Step 2: Verify**
  Run `npm run typecheck` and lint on the changed file (`npx eslint src/cli/commands/setup.ts`). Expected: no errors or warnings. Do not run tests.
