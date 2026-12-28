# Technical Research

**Task**: prompt-reduction worktree project-config setup
**Generated**: 2026-12-15
**Research path**: filesystem

---

## 1. Original Context

Ticket EPMCDME-19139 (pasted by the user because Jira was unreachable):

Precondition: codemie-code main cabe67b2 (reports 0.17.8, includes PR #898), installed from a local npm pack; macOS, Node 24.1.0. Repeated on main 56ef752b with the same result. Reduction off globally; .codemie/ in .gitignore, or the config file not committed yet. Found while testing EPMCDME-17748 (case S-11, AC2).

Description: "On for this project only" is saved in the main checkout's .codemie/codemie-cli.config.json. A git worktree of the same repository has no copy of a file that is ignored or not committed, so the CLI treats the worktree as a separate project with reduction off and sends its prompts in full.

Steps to reproduce: In a repository with .codemie/ in .gitignore, run `codemie setup` and choose "On for this project only". Create two worktrees: `git worktree add .claude/worktrees/feat -b feat` and `git worktree add ../repo-sibling -b sib`. Send a Claude Code prompt with the CodeMie hooks connected from the main checkout and from each worktree. Compare prompt_body in the agent.prompt.submit events.

Actual result: main checkout -> prompt_body "Chatted with the agent"; .claude/worktrees/feat -> the full prompt text; ../repo-sibling -> the full prompt text. `codemie setup` in the worktree shows "Current: global off · this project (feat) off". Nothing warns that the main checkout has reduction on.

Expected result: A worktree follows the setting of its repository: reduction is on if it is on in the main checkout. The story does not mention worktrees, so this needs confirmation with the PO. At the least, setup should warn that worktrees are not covered until the file is committed.

Impact: A developer who turned reduction on for a restricted project leaks prompts as soon as they work in a worktree, which Claude Code can create by itself under .claude/worktrees. Workaround: commit the config file before creating the worktree (checked: such a worktree is reduced), or turn reduction on for all projects. The committed file needs CLI 0.17.6 or later for the whole team, see EPMCDME-19109.

Focus notes from caller: where project config path / project identity is resolved, where the reduction decision is made at hook time and in setup (`Current:` line), how sibling worktrees could be mapped to the main checkout (git common dir / `git worktree list`), how the local-folder / proxy daemon path resolves the project; minimal fix options (a) resolve project config from the main worktree when the local file is absent, (b) at least warn in setup.

---

## 2. Codebase Findings

### Existing Implementations

**Purpose A: decide whether a prompt is reduced, for the folder a hook/session runs in.**
- `src/utils/analytics-reduction-setting.ts:69` `isReductionOn({configDirs})` - on if the global `~/.codemie/codemie-cli.config.json` or any given project dir's `.codemie/codemie-cli.config.json` has `analytics.promptReduction === true`. Missing file/key = off (`:44-56`); unreadable or malformed = on (fail closed, one warning). Never cached. Reads files only; knows nothing of git.
- `src/agents/core/event-fields/identity-fields.ts:385` `findAllConfigDirs(startDir)` - every dir with a project config from `startDir` up to the **nearest `.git` marker** (`gitWorktreeRoot`, `:337`, `lstat` of `.git`, file or dir; no git metadata read). Returns `[startDir]` when none. Walk never leaves the worktree root, so for a linked worktree it never reaches the main checkout, even when the worktree sits physically inside it (`.claude/worktrees/feat`). Outside any git root it walks to the filesystem root.
- Hook time (the path in the ticket): `src/agents/core/OtlpAgentAdapter.ts:~585` `decideReduction(cwd, sessionId)` - `findAllConfigDirs` of `CLAUDE_PROJECT_DIR` and of the hook `cwd`, then `isReductionOn`; sticky per session (`markReducedSession` / `isReducedSession`). The decision feeds `buildEvent` (`~:610`: `prompt_body` -> `reducePromptBody`/`reducePrompt`, then `reduceEvent`). No opted-in-list consult here.
- Daemon / spool: the daemon does not re-decide from a folder; it reads the hook's decision (`otlp-spool/spool-io.ts:42,335,357` `readHookReduction` -> `status.reduction`; `forwarder.ts:502,559`; `analytics-folder.ts:204,247`). Only when no hook settled it (`spool-io.ts:417-433` `holdOrSettleReductionLocked`) does it use "any project opted in or global on".
- `src/agents/core/reduction-decision.ts:15` `isReductionOnForDirectory(dir)` - same `findAllConfigDirs` + `isReductionOn`; a directory that no longer exists reduces when any project opted in. Consumers: `cli/commands/skills/lib/skills-metrics.ts:184`, `cli/commands/analytics/report/redact.ts:143` (`isReportReductionOn`), `branchToSend` (`reduction-decision.ts:33`).
- `providers/plugins/sso/session/processors/metrics/metrics-api-client.ts:48-70` `reduceMetric` - `findAllConfigDirs(workingDirectory)` + `isReductionOn`; falls back to "any project opted in" only when the dir is missing/not given.
- `telemetry/runtime/cowork/cowork-events.ts:345` `resolveCoworkReduction` - `findAllConfigDirs` + `isReductionOn`, **then** the opted-in list: reduced when the working dir `isWithin` an opted-in root (`:302-340`, lexical and realpath comparison). A worktree nested in the main checkout (`.claude/worktrees/feat`) matches lexically; a sibling worktree does not.

**Purpose B: a machine-level record of which projects opted in.**
- `analytics-reduction-setting.ts:187-228` `readOptedInProjects` / `addOptedInProject` / `removeOptedInProject` - `~/.codemie/analytics-reduction-projects.json`, JSON array of absolute project paths. Written by setup at `setup.ts:613` with `ctx.projectDir` (the path `resolveProjectRoot` gave). Documented as "used by the background proxy and Claude Desktop (Cowork) because they cannot see a project's config" (`docs/CONFIGURATION.md:337`).
- Readers: `spool-io.ts:429`, `metrics-api-client.ts:64`, `reduction-decision.ts:18`, `redact.ts:92,137`, `reduction-status.ts:21`, `cowork-events.ts:357`, `setup.ts:435` (`printProjectsStillOn`). Every reader except Cowork uses the list only as "non-empty means some project opted in" (fail-closed fallback), never as a path match.

**Purpose C: show the developer the current setting and write it (`codemie setup`).**
- `src/cli/commands/setup.ts:531` `readReductionContext` - `projectDir = resolveProjectRoot(process.cwd())`; `projectState = readReductionFlag(<projectDir>/.codemie/codemie-cli.config.json)`.
- `setup.ts:545` `printCurrentReduction` - prints `Current: global off · this project (<basename>) off|on`; `off` is shown for a missing file. No worktree awareness. `reductionChoices` (`:566`) defaults to `off` when `projectState === 'off'`.
- `setup.ts:596-625` `applyReductionChoice` - writes the project flag (`writeProjectReductionFlag`), adds the dir to the opted-in list, optionally turns global off; prints "Saved in .codemie/codemie-cli.config.json (commit it to apply for your team; teammates need CodeMie CLI 0.17.6 or later)". No mention of worktrees or `.gitignore`.
- `src/utils/project-root.ts:12` `resolveProjectRoot` - walks up to the first `.git` entry (comment says file for worktree/submodule); in a linked worktree returns the **worktree dir**, not the main checkout. Other callers: `analytics-consent-command.ts:180,205`, `analytics-command.ts:90,163`, `claude-code-otlp-flow.ts:109`, connectors `claude-code-otlp.ts:406,605`, `copilot-cli-otlp.ts:163,203`, `copilot-chat-otlp.ts:285,369` (project allowlists keyed by that root).

**Git primitives already in the repo (none resolve a worktree's main checkout):** `exec('git', [...], {cwd, timeout})` in `src/utils/exec.ts:72` (the sanctioned runner, per AGENTS.md); `detectGitBranch` and `rev-parse HEAD` in `src/utils/processes.ts:~805,856`; `src/workflows/detector.ts:23` (`--is-inside-work-tree`); `analytics/sync/targets/git-client.ts`. Searched `common-dir`, `commondir`, `worktree list`, `--git-dir`: no hit in non-test source. Environment fact for the mapping: in this checkout `git rev-parse --git-common-dir` = `/Users/yevhen_slyva/codemie-dev/codemie-code/.git`, `--git-dir` = `.../.git/worktrees/epmcdme-19139`; the `.git` file in a linked worktree holds `gitdir: <main>/.git/worktrees/<name>`.

**Other touched code:** `ConfigLoader.hasLocalConfig` (`src/utils/config.ts:1602`, alias of `hasProjectConfig`), which `findAllConfigDirs` uses per dir. `findNearestConfigDir` (`identity-fields.ts:363`) is the profile/identity walk, also bounded by the worktree root.

### Decisions Already in the Code

- **Reduction is a "can only turn on" setting read from files, global OR any project file** (`analytics-reduction-setting.ts:69`; `docs/CONFIGURATION.md:326`; `ARCHITECTURE-CONFIGURATION.md:21`). Alternative: profile-style priority. Reason recorded: privacy fail-closed.
- **The config walk stops at the git worktree root** (`identity-fields.ts:337-371`, tested in `project-parity.test.ts:599-640` and `config-boundary-fs-error.test.ts:34`; documented in `.ai-run/guides/usage/project-config.md:211`: "A `.codemie` above the repo root is ignored ... a config planted in a parent or shared directory is never picked up"). Alternative: follow to the main checkout. Reason recorded: do not pick up planted parent configs. Reduction's own variant (`findAllConfigDirs`) relaxes this only for non-git paths, never across worktrees.
- **Project identity for setup is the `.git`-marker directory, not the repository** (`project-root.ts:12`; `setup.ts:531`). The opted-in list therefore stores the directory setup ran in; a worktree gets its own key.
- **The project file is meant to be committed** (`setup.ts:622`, `CONFIGURATION.md:316`); the sharing mechanism for other checkouts is git itself. `.codemie` is in this repo's `.gitignore:65`.
- **Hook decision is authoritative for the daemon** (see Purpose A); the daemon has no folder-based re-resolution.
- **Convention for repo-level process calls:** `exec()` from `src/utils/exec.ts`, not `child_process` directly (AGENTS.md pitfalls table). The reduction readers are file-only and run per call on hot paths (every hook), uncached by design (`reduction-decision.ts:4`).
- Data in the direction needed: the opted-in list stores main-checkout paths (absolute); the need (worktree -> main) is the reverse lookup, and the list is read as a path match only in Cowork (`cowork-events.ts:357`).

### Task Statements Checked Against the Code

- "A git worktree ... has no copy of a file that is ignored or not committed, so the CLI treats the worktree as a separate project with reduction off": **holds**. `findAllConfigDirs` ends at the worktree's `.git` file (`identity-fields.ts:385-400`); missing file reads `off` (`analytics-reduction-setting.ts:46`).
- "`.claude/worktrees/feat` -> full prompt; `../repo-sibling` -> full prompt" (hook path): **holds** by the same walk; the nested worktree is not special-cased at hook time (`OtlpAgentAdapter.ts:~585`). Not run here.
- "`codemie setup` in the worktree shows 'Current: global off · this project (feat) off'": **holds** (`setup.ts:545-553`; `projectName = basename(projectDir)`).
- "Nothing warns that the main checkout has reduction on": **holds**; no worktree/common-dir logic anywhere in `setup.ts` or `analytics-reduction-setting.ts`.
- "Workaround: commit the config file first, such a worktree is reduced": **holds** by construction (worktree checkout contains the tracked file at its root, found by `findAllConfigDirs` at `dir === root`).
- "Workaround: turn reduction on for all projects": **holds** (global file read for every call, `isReductionOn:70`).
- "The committed file needs CLI 0.17.6 or later": **holds** per `analytics-reduction-setting.ts:102-105` and `CONFIGURATION.md:328` (EPMCDME-19109 itself not in reach).
- "Claude Code can create worktrees by itself under `.claude/worktrees`": unverified (outside this repository; Claude Code docs would settle it). The repo's own tree shows `.claude/worktrees/*` in `git worktree list`.
- "Expected: a worktree follows the setting of its repository" / "story does not mention worktrees": the EPMCDME-17748 task docs under `docs/superpowers/tasks/2026-11-24-epmcdme-17748-prompt-reduction/` contain no "worktree" hit (searched `spec.md`, `story.md`, `plan.md`, `technical-analysis.md`); PO confirmation is outside the repo (unverified).
- Option (a) "resolve config from the main worktree when the local file is absent" **keeps in place** the worktree-root boundary (Decisions above) for profile/identity lookups and the file-based walk for the reduction readers listed under Consumers; option (b) keeps all of Purpose A as is.

### Consumers of Changed Contracts

Candidate contracts a fix would touch, with every dependent found by name search:
- **`findAllConfigDirs`** (`identity-fields.ts:385`): `OtlpAgentAdapter.ts:593`, `reduction-decision.ts:25`, `metrics-api-client.ts:54`, `cowork-events.ts:351`. All use it only to feed `isReductionOn`; all fall back to `[startDir]` on error. Tests: `find-all-config-dirs.test.ts` (non-git dirs), `project-parity.test.ts:599-640`.
- **`isReductionOn`** (`:69`): the four above plus `spool-io.ts:430`, `redact.ts:92`, `reduction-status.ts:18`, `cowork-events.ts:356`, `reduction-decision.ts:17`, `metrics-api-client.ts:60`. Contract: takes dirs, reads files only, async, fail-closed.
- **`isReductionOnForDirectory`**: `skills-metrics.ts:184`, `redact.ts:143`, `reduction-decision.ts:35` (`branchToSend`; callers of `branchToSend` not enumerated).
- **`resolveProjectRoot`** (`project-root.ts:12`): setup reduction step plus the proxy/analytics connectors listed under Purpose C. Changing its result for worktrees would also change the allowlist keys written by `claude-code-otlp.ts:406`, `copilot-cli-otlp.ts:163`, `copilot-chat-otlp.ts:285`, and `analytics-command.ts:90,163`.
- **`~/.codemie/analytics-reduction-projects.json`** entries and semantic: readers listed in Purpose B; `setup.ts:435-445` (`printProjectsStillOn`) calls `readReductionFlag(join(dir,'.codemie',...))` on each entry, so entries must be project roots.
- **`printCurrentReduction` / `reductionChoices`** text and default: asserted in `src/cli/commands/__tests__/setup-reduction.test.ts` (e.g. line 38 default off, 49 project choice, 174 projectIsGlobal).

### Architecture and Layers Affected

- Utils/settings: `src/utils/analytics-reduction-setting.ts`, `src/utils/project-root.ts`.
- Agent core (hook path): `src/agents/core/OtlpAgentAdapter.ts`, `event-fields/identity-fields.ts`, `reduction-decision.ts`.
- CLI layer: `src/cli/commands/setup.ts` (reduction step), analytics report/sync readers.
- Proxy daemon/spool and Cowork: consumers via the hook's stored decision and the opted-in list.

### Integration Points

- Hook process -> `decideReduction` -> `buildEvent` -> spool -> daemon `readHookReduction` -> forwarder / analytics-folder (local-folder mode uses the same `status.reduction`, `analytics-folder.ts:204,247`).
- `~/.codemie/` files: `codemie-cli.config.json`, `analytics-reduction-projects.json`, background destination record.
- Git CLI is the only available source for worktree -> main mapping (`git rev-parse --git-common-dir`, `git worktree list --porcelain`); or parse the `.git` file `gitdir:` line and the `commondir` file. The repo reads the `.git` marker by `lstat` only, never its contents.

### Patterns and Conventions

- ES modules, `@/` alias, `.js` import extensions; `exec()` for processes; `logger.debug` / `sanitizeLogArgs`; specific `ConfigurationError`.
- Reduction code paths are fail-closed and per-call; lazy dynamic import of `identity-fields.js` to avoid a module cycle (`reduction-decision.ts:23`, `metrics-api-client.ts:53`).
- Setup messaging uses `chalk.dim` hint lines after the success line (`setup.ts:622`).

---

## 3. Documentation Findings

### Guides and Architecture Docs
- `.ai-run/guides/usage/project-config.md:211` - config lookup bounded by the Git worktree root (identity/profile side).
- `docs/CONFIGURATION.md:311-340` - reduction setting, committed-file note, opted-in list purpose.
- `docs/ARCHITECTURE-CONFIGURATION.md:21`, `docs/PROXY-AND-ANALYTICS.md`, `docs/ANALYTICS-SYNC.md`, `docs/ARCHITECTURE-OTLP-PLUGIN.md` mention reduction; none documents worktree behaviour for it.
- `.ai-run/guides/security/security-practices.md:66` - branch detection must use `detectGitBranch()` with worktree handling (precedent that worktrees are a known git case).

### Architectural Decisions
- Prior task folder `docs/superpowers/tasks/2026-11-24-epmcdme-17748-prompt-reduction/` (spec, plan, story): no worktree decision recorded. Other task folders `2026-12-15-epmcdme-19108/19109` cover the project-file `version: 2` shape.

### Derived Conventions
- Project scope = nearest `.git` marker directory; sharing across checkouts = committing `.codemie/`.

---

## 4. Testing Landscape

### Existing Coverage
- `src/utils/__tests__/analytics-reduction-setting.test.ts`, `config-project-override.test.ts` - flag read/write, opted-in list.
- `src/agents/core/__tests__/reduction-decision.test.ts` - dir decision incl. subfolder-to-root and missing dir.
- `src/agents/core/__tests__/reduced-session.test.ts`, `OtlpAgentAdapter.test.ts`, `project-parity.test.ts` (`.git` dir and `.git` file styles, lines 119, 611), `config-boundary-fs-error.test.ts`, `event-fields/__tests__/find-all-config-dirs.test.ts` (non-git temp dirs).
- `src/cli/commands/__tests__/setup-reduction.test.ts` - `runAnalyticsReductionStep` text and writes.
- `metrics-api-client.reduction.test.ts`, `local-analytics.plugin.test.ts`, `analytics-folder.test.ts`, cowork tests for other readers.

### Testing Framework and Patterns
- Vitest ^4.1.5; real temp dirs and real `ConfigLoader` in config-walk tests; `.git` simulated by `mkdir .git` or a `.git` file; setup tests mock inquirer and capture `console.log`. AGENTS.md: tests only on explicit user request.

### Coverage Gaps
- No test builds a real linked worktree (`git worktree add`) or a `.git` file with a `gitdir:` pointing to a main checkout; no test for a worktree's reduction decision or for setup output in a worktree. No code resolves common dir, so no tests exist for it.

---

## 5. Configuration and Environment

### Environment Variables
- `CLAUDE_PROJECT_DIR` - the session's fixed project dir, one of two starts in `decideReduction`. `CODEMIE_PROJECT` is project attribution, unrelated to reduction.

### Configuration Files
- `~/.codemie/codemie-cli.config.json` (global flag), `<project>/.codemie/codemie-cli.config.json` (project flag; ignored via `.gitignore:65` in this repo), `~/.codemie/analytics-reduction-projects.json`, `~/.codemie/analytics-event-key`.

### Feature Flags and Deployment Concerns
- No feature toggle; `analytics.promptReduction` is the setting. Released CLI 0.17.6-0.17.8 read a project file only if versioned (`analytics-reduction-setting.ts:102-105`).

---

## 6. Risk Indicators

- Existing mechanism for the same purpose kept by the task: the worktree-root boundary in `findAllConfigDirs`/`findNearestConfigDir` (Decisions) and the per-directory opted-in list (Purpose B). See Task Statements, last bullet.
- Leak surface is wider than the hook: every `findAllConfigDirs` consumer (hook, metrics sync, skills metrics, reports/sync redaction, Cowork) resolves a worktree as an unconfigured project; only Cowork also checks the opted-in list by path.
- Speculative: any change to `resolveProjectRoot` alters keys written by the three proxy connectors and `analytics-command` (Consumers); a change confined to the reduction readers or setup avoids that.
- Speculative: a worktree-to-main lookup adds git I/O (or `.git`-file parsing) to a per-call, hot hook path; failure behavior must stay fail-closed like the rest of the setting; `.git` file/`commondir` can be unreadable, bare repos and submodules (also `.git` files, `gitdir: .../modules/...`) use the same marker.
- Speculative: the "only turns on" rule (`isReductionOn`) means mapping a worktree to the main checkout can only add reduction, never remove it, consistent with the existing walk comment (`identity-fields.ts:380`).
- Speculative: for setup, the main checkout path is already in the opted-in list; a worktree's setup could tell "main checkout (<path>) has it on" from facts available without new storage, but showing/writing for a worktree changes `ReductionContext` and the `setup-reduction.test.ts` expectations.
- PO confirmation of scope is open per the ticket; the story docs give no answer.
- Windows path/case handling exists in `isGlobalConfigFile` and Cowork `isWithin`; any new path comparison would need the same.

---

## 7. Summary for Complexity Assessment

The decision is made in a small number of places that all share one function pair: `findAllConfigDirs` (walk to the nearest `.git` marker) feeding `isReductionOn` (file reads, global OR project, fail-closed). At hook time `OtlpAgentAdapter.decideReduction` calls it for `CLAUDE_PROJECT_DIR` and `cwd`; the daemon and local-folder path only follow the hook's stored decision, falling back to "any opted-in project" when none exists. Setup resolves the project as `resolveProjectRoot(cwd)` (the worktree dir in a linked worktree) and reads only that dir's file, so it shows `off` and writes the opted-in list with the dir it ran in. Nothing in the repo resolves a linked worktree's main checkout (no `git-common-dir`, `worktree list`, or `.git`-file parsing); the git runner (`exec`) exists.

Surface: roughly 2 source files for a setup-only warning (`setup.ts`, plus a helper) or 3-5 for hook-level resolution (`identity-fields.ts` and/or `analytics-reduction-setting.ts`, a new git helper, `setup.ts`), with six to eight reader call sites inheriting any change to the shared functions. Technical novelty is low-moderate (new git lookup in a fail-closed hot path); the main design unknowns are scope (PO-pending) and which readers get the new behaviour. Test posture: strong unit coverage of the walk and setup text with mocks and temp dirs, but none with real linked worktrees, so new fixtures would be needed.

Key risk factors: the worktree-root boundary is a documented, tested security decision; `resolveProjectRoot` is shared by proxy connectors; per-call git I/O on the hook path; fail-closed semantics must be kept; readers differ in how they use the opted-in list.

---

## 8. External References

None named by the task. (Jira EPMCDME-19139, EPMCDME-17748 and EPMCDME-19109 were not reachable; only the pasted text and the repository's own 17748 task docs were used.)
