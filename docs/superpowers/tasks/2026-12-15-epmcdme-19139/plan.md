# EPMCDME-19139 Worktrees follow the main checkout's prompt-reduction setting - Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A linked git worktree is reduced when the main checkout's project config has reduction on, at hook time and in every other reduction reader, and `codemie setup` in a worktree reports the main checkout's setting.

**Architecture:** One new fail-safe helper maps a linked worktree root to its main checkout root via git. `findAllConfigDirs` (reduction-only, per its doc; `identity-fields.ts:385`) appends the main root when it holds a project config, so every `isReductionOn` consumer (hook, metrics sync, skills metrics, reports, Cowork) inherits it. Setup reads the same helper for its `Current:` line.

**Tech Stack:** TypeScript ES modules, `exec()` from `src/utils/exec.ts`, `logger.debug`.

**Spec:** none (inline requirements, ticket EPMCDME-19139). Analysis: `technical-analysis.md` in this folder.

## Acceptance criteria

- With reduction on in the main checkout's project config (file git-ignored or uncommitted), a nested (`.claude/worktrees/feat`) and a sibling (`../repo-sibling`) linked worktree both reduce `agent.prompt.submit` `prompt_body`.
- `codemie setup` in such a worktree shows the main checkout's state, not only "this project (feat) off".
- Any git failure behaves exactly as today: no extra config dir, no throw.
- Normal repos (`.git` directory) spawn no git process.

## Recorded assumptions (PO confirmation pending; safe default taken)

1. Hook-level resolution, not just a warning. It only ADDS reduction (`isReductionOn` is "global or any project file on") and fails safe.
2. Setup in a linked worktree reports the main checkout's setting, as a small additive change to `ReductionContext` and the setup text.
3. `resolveProjectRoot`, `findNearestConfigDir` and the opted-in list keys are NOT changed. The documented worktree-root boundary (`.ai-run/guides/usage/project-config.md:211`, `project-parity.test.ts:599-640`) stays for profile and identity lookups.

## Global Constraints

- Tests are written and run only on explicit user request (AGENTS.md). This plan has no test tasks. Validate with `npm run typecheck`, `npm run lint` and the scripted manual repro in Task 3.
- No git commits or branches from this plan; git operations happen only on user request.
- `@/` alias, `.js` import extensions, `exec()` not `child_process`, `logger.debug` not `console.log`.
- negative-constraints: honored - no change to `findNearestConfigDir`, `resolveProjectRoot`, opted-in list keys (Tasks 1-3 touch none of them); no test tasks; helper never throws.

## Review Focus

- Git missing, timing out, or not a repo: result identical to today.
- Submodule (`.git` file, git-dir equals common-dir): not treated as a worktree.
- Bare-repo common dir (basename not `.git`): no main root, no extra dir.
- Nested worktree under the main checkout: main root appears once, not duplicated.
- Main checkout config unreadable/malformed: still read by `isReductionOn` fail-closed (on).

---

### Task 1: Main-checkout resolver

**Files:**
- Create: `src/utils/git-main-checkout.ts`

**Interfaces:**
- Produces: `resolveMainCheckoutRoot(worktreeRoot: string): Promise<string | undefined>` - absolute main checkout root when `worktreeRoot` is a linked worktree, else `undefined`. Never throws.

- [ ] **Step 1: Implement `resolveMainCheckoutRoot`**
  - `lstat(<root>/.git)`: a directory or any error returns `undefined` with no git spawn (normal repos pay nothing).
  - For a `.git` file run `exec('git', ['rev-parse', '--git-dir', '--git-common-dir'], { cwd: worktreeRoot, timeout: 2000, closeStdin: true })`. Resolve both output lines against `worktreeRoot`; if they are equal (submodule) return `undefined`; if `basename(commonDir) !== '.git'` (bare) return `undefined`; else return `dirname(commonDir)`.
  - Non-zero exit, timeout or throw: `logger.debug` (no raw paths beyond `sanitizeLogArgs` use) and return `undefined`.
  - Per-process `Map<string, string | undefined>` cache for definite answers only (linked/not linked); do not cache exec failures, so a transient git failure cannot disable reduction for a long-lived process.
- [ ] **Step 2: Validate** - `npm run typecheck && npm run lint` pass.

Test-first: no — tests not requested (repo policy: tests only on explicit user request)

### Task 2: Hook-level resolution via `findAllConfigDirs`

**Files:**
- Modify: `src/agents/core/event-fields/identity-fields.ts:385-399` (`findAllConfigDirs`) and its doc comment (`:375-384`).

**Interfaces:**
- Consumes: `resolveMainCheckoutRoot` (Task 1), `ConfigLoader.hasLocalConfig`, existing `gitWorktreeRoot`.
- Produces: unchanged signature `findAllConfigDirs(startDir): Promise<string[]>`.

- [ ] **Step 1: Append the main checkout** - after the walk, when `root` is defined, `resolveMainCheckoutRoot(root)` returns a path that is not already in the result and `ConfigLoader.hasLocalConfig(mainRoot)` is true, append `mainRoot` (after the `[startDir]` fallback is applied, so the fallback entry stays first). Wrap in try/catch; on any error keep today's result. Update the doc comment to say a linked worktree also sees its main checkout's project config, and that `findNearestConfigDir` keeps the boundary.
- [ ] **Step 2: Validate** - `npm run typecheck && npm run lint` pass. No change to `OtlpAgentAdapter.ts:589` (`decideReduction`), `reduction-decision.ts`, `metrics-api-client.ts` or `cowork-events.ts`; they call `findAllConfigDirs` already.

Test-first: no — tests not requested (repo policy: tests only on explicit user request)

### Task 3: Setup text in a linked worktree, docs, manual repro

**Files:**
- Modify: `src/cli/commands/setup.ts:494-502` (`ReductionContext`), `:530-542` (`readReductionContext`), `:544-557` (`printCurrentReduction`).
- Modify: `docs/CONFIGURATION.md` near `:311-340` (one or two sentences).

**Interfaces:**
- Consumes: `resolveMainCheckoutRoot` (Task 1), `readReductionFlag`.
- Produces: optional `ReductionContext.mainCheckout?: { dir: string; state: Awaited<ReturnType<typeof readReductionFlag>> }`.

- [ ] **Step 1: Read the main checkout** - in `readReductionContext`, call `resolveMainCheckoutRoot(projectDir)`; when it returns a dir other than `projectDir`, set `mainCheckout` with `readReductionFlag(<dir>/.codemie/codemie-cli.config.json)`. Do not touch `projectDir`, `resolveProjectRoot` or what `applyReductionChoice` writes.
- [ ] **Step 2: Print it** - in `printCurrentReduction`, when `mainCheckout` exists append ` · main checkout on|off` to the `Current:` line (`unreadable` counts as on, like `projectState`). When the main checkout is on and this project is off, add a `chalk.dim` hint: prompts are already hidden here through the main checkout (`<dir>`), and choosing Off here does not change that; run setup there to turn it off. `reductionChoices` default stays as is.
- [ ] **Step 3: Docs** - in `docs/CONFIGURATION.md` state that a linked worktree also follows its main checkout's project setting (on if either is on), and that the main checkout's file is read in place, so committing it is not needed for worktrees.
- [ ] **Step 4: Validate** - `npm run typecheck && npm run lint`, then a scripted repro in a temp dir (not committed): `git init`, add `.codemie/` to `.gitignore`, write a project config with `analytics.promptReduction: true` and `version: 2` (via `codemie setup` or by hand), `git worktree add .claude/worktrees/feat -b feat` and `git worktree add ../repo-sibling -b sib`. From each worktree run a small `tsx`/node script calling `findAllConfigDirs` + `isReductionOn` (expect `true`), run `codemie setup` and check the `Current:` line shows the main checkout state. Then remove the temp dir.

Test-first: no — tests not requested (repo policy: tests only on explicit user request)

## Follow-up for the user (not tasks)

- `src/cli/commands/__tests__/setup-reduction.test.ts` asserts `Current:` text and defaults; it runs from the repo cwd, which can itself be a linked worktree, so expectations may shift. Revisit if tests are requested.
- Suggested new tests when requested: real `git worktree add` fixture for `resolveMainCheckoutRoot` and `findAllConfigDirs` (nested and sibling), submodule and git-failure cases.
- Confirm the scope with the PO (ticket says so); `reduceMetric` and other readers inherit the change.
