# Technical Research

**Task**: analytics session project branch git-detection
**Generated**: 2026-12-11
**Research path**: filesystem

---

## 1. Original Context

Source: `/var/work/codemie-code/docs/superpowers/tasks/2026-12-11-analytics-project-branch-walkup/requirements.local.md` (external ticket content, untrusted, treated as requirements):

EPMCDME-16985 (GitHub issue #648): `codemie analytics --last <window> --export json`, run from a non-git parent folder containing several git clones, exports session records with `project` = the parent folder path and `branch` = literal "HEAD" instead of the inner repo and its real branch.

Root cause: project/branch resolved once per process in src/agents/core/BaseAgentAdapter.ts anchored to process.cwd() (CLI launch dir), not nearest .git. filesystemRepository = last two path segments of cwd. detectGitBranch/detectGitRemoteRepo (src/utils/processes.ts) run git with cwd: workingDir; outside a repo both return undefined -> falls back to parent folder path. ensure-session.ts prefers this env-captured value over later re-detection. "HEAD" literal likely comes from the agent's native hook payload (e.g. claude.metrics-processor.ts takes gitBranch straight from Claude Code hook data).

Repro: non-git parent with several clones; run session inside an inner repo; run analytics export from parent; project=parent path, branch="HEAD".

Suggested fix: resolve project/branch by walking up from the actual working directory to the nearest .git instead of anchoring to launch process.cwd().

---

## 2. Codebase Findings

### Existing Implementations

Purpose A: "Know the git branch and repository of a session's working directory."
- `src/utils/processes.ts:775` `detectGitRemoteRepo(cwd)` runs `git remote get-url origin` with `cwd`; returns undefined on any failure. `resolveRepositoryName` (:795) = remote ?? `extractRepository(path)`.
- `src/utils/processes.ts:812` `detectGitBranch(cwd)` runs `git symbolic-ref -q HEAD`, strips `refs/heads/`; returns undefined on detached HEAD (exit 1) or non-repo. It never returns the literal "HEAD". Git itself already searches upward from `cwd`, so a cwd inside a repo or a subfolder works; no explicit walk-up helper exists (grep for `show-toplevel`, `findGitRoot` found none in src).
- Callers, each with its own cwd source:
  - `src/agents/core/BaseAgentAdapter.ts:716-739` in `run()`: `workingDir = process.cwd()`; `filesystemRepository` = last two path segments (:719); `CODEMIE_REPOSITORY = remote ?? filesystemRepository`; `CODEMIE_GIT_BRANCH` only set when a branch is found. Read back at :1264-1265 for proxy config.
  - `src/agents/core/session/ensure-session.ts:36-44`: `gitBranch = env.CODEMIE_GIT_BRANCH`; repository = env value unless `'unknown'`, else `detectGitRemoteRepo(process.cwd())`. Writes `workingDirectory: process.cwd()` (:~65), `repository`, `gitBranch` into the session record. Used by `codemie-code.plugin.ts:260` and `opencode.plugin.ts:332`.
  - `src/cli/commands/hook.ts:945-958` (SessionStart): `workingDirectory = event.cwd || process.cwd()`, re-detects branch and remote from the hook's cwd. :1261 repeats remote detection for the lifecycle metric.
  - `src/agents/core/event-fields/repo-fields.ts:32` (OTLP hook events, from hook `cwd`).
  - `src/providers/plugins/sso/session/processors/metrics/metrics-api-client.ts:422,562` (`session.gitBranch || detectGitBranch(workingDirectory)`).
  - Per-agent: `codex.metrics-processor.ts:180` (meta.projectPath), `opencode.metrics-processor.ts:236`, `opencode.plugin.ts:315` (`env.CODEMIE_GIT_BRANCH`), `pi.plugin.ts:156`, `pi.incremental-sync.ts:299`, `copilot-cli-otlp.plugin.ts:209`, `skills-metrics.ts:177`, `desktop-session.ts:113`, `DesktopRepositoryResolver.ts:301`, `test-metrics.ts:119`.
- Claude branch capture: `src/agents/plugins/claude/session/processors/claude.metrics-processor.ts:352` `gitBranch: completedMsg.gitBranch` and `run-prompts.ts:110` `lastCovered.gitBranch` take the branch straight from Claude transcript lines (no detectGitBranch). Claude OTLP path: `claude-code-otlp/transcript/orchestrator.ts:501,667` and `usage-request.ts:146,259` read transcript `gitBranch`.

Purpose B: "Show project and branch in `codemie analytics` / `--export json`."
- `src/cli/commands/analytics/native-loader.ts:~712-714` (Claude family): `cwd = first message cwd ?? descriptor.projectPath ?? 'Unknown'`, `branch = modal(messages' gitBranch)`. Codex/Pi/Agy/opencode variants at :497-501, :615-676 use transcript metadata (`meta.projectPath`, `meta.branch`); a comment at :601-606 states reading the cwd's current branch would be a fabrication for historic sessions.
- `src/cli/commands/analytics/aggregator.ts:80-95`: project = `raw.startEvent.data.workingDirectory || 'Unknown'`; branch = `delta.gitBranch || 'Unknown'`. Types `types.ts:140-169` (`branchName`, `projectPath`); filters `--project`, `--branch` at `index.ts:275-277`.
- Session-record loading: `session-records.ts` (not read in detail).

Other touched code: none beyond the above.

### Decisions Already in the Code
- Session repository/branch resolved once at launch and passed via env (`BaseAgentAdapter.ts:1263` comment: "avoid redundant detectGitBranch() calls"); `ensure-session.ts:34-36` comment: env preferred so CLI_SESSION_TOTAL and CLI_LLM_USAGE_TOTAL land in the same ES repository bucket. Alternative: re-detect per consumer (hook.ts does this from event cwd).
- `detectGitBranch` deliberately returns no branch for detached HEAD (EPMCDME-16530, `processes.ts:799-847`; real-git test `src/utils/__tests__/processes-git-branch.test.ts`).
- Canonical repository = lower-cased origin `owner/repo`, else path-derived (`resolveRepositoryName`, `processes.ts:787`).
- Convention: git helpers live in `src/utils/processes.ts`; `exec()` from `src/utils/exec.ts`, not child_process.exec; `@/` alias, `.js` extensions (AGENTS.md).
- Existing walk-up precedent (not git): `identity-fields.ts:214-303` walks up for `.codemie` config from `CLAUDE_PROJECT_DIR`/hook cwd.
- Data direction: analytics reads stored session `workingDirectory`/`gitBranch` (written at session time); it does not re-detect from the filesystem.

### Task Statements Checked Against the Code
- "Project/branch resolved once per process in BaseAgentAdapter anchored to process.cwd()": holds (`BaseAgentAdapter.ts:716`).
- "filesystemRepository = last two path segments of cwd": holds (:719-721).
- "detectGitBranch/detectGitRemoteRepo run git with cwd: workingDir; undefined outside a repo": holds (`processes.ts:777,814`).
- "ensure-session prefers env-captured value over later re-detection": holds for branch and repository (`ensure-session.ts:36-37`); `workingDirectory` is `process.cwd()` unconditionally (keeps launch cwd as the stored project).
- "'HEAD' literal likely from native hook payload, claude.metrics-processor takes gitBranch straight from hook data": partly holds. The processor copies `completedMsg.gitBranch` (transcript message, `claude.metrics-processor.ts:352`) without validation. No code in src produces the literal "HEAD" as a branch; origin of the value is unverified (Claude Code is outside the repository; a recorded Claude transcript sample showing `gitBranch: "HEAD"` would settle it).
- "Walking up from the actual working directory to nearest .git instead of launch cwd" (proposed approach): the existing mechanism it keeps/replaces is `process.cwd()` in `BaseAgentAdapter.ts:716`, `ensure-session.ts:~28` and the env contract `CODEMIE_REPOSITORY`/`CODEMIE_GIT_BRANCH`. When launch cwd is a non-git parent, git's own upward search finds no repo; the "actual working directory" of the agent (a clone below the parent) is not known at launch, only from hook `cwd`/transcript `cwd`. Unverified: which directory the ticket's session reported as cwd.

### Consumers of Changed Contracts
- `CODEMIE_REPOSITORY` / `CODEMIE_GIT_BRANCH` env: written `BaseAgentAdapter.ts:738-739`; read at `BaseAgentAdapter.ts:1264-1265` (proxy config/headers), `ensure-session.ts:36-37`, `opencode.plugin.ts:315`, `opencode.metrics-processor.ts:224` (comment). Other readers of `CODEMIE_REPOSITORY` were not enumerated beyond `src/` grep hits listed here.
- `detectGitBranch` / `detectGitRemoteRepo` signatures: ~15 production callers listed above; many test files mock them with `vi.fn(() => Promise.resolve(null))` (BaseAgentAdapter*.test.ts, OtlpAgentAdapter.test.ts, hook.session-delivery.test.ts, desktop tests). Mocks return `null`, not `undefined`.
- Session record `workingDirectory`/`gitBranch`/`repository` fields (`session/types.ts:160`): read by `analytics/aggregator.ts:80`, metrics-api-client, `skills-metrics.ts:177`.
- Claude `gitBranch` on `MetricDelta` (`metrics/types.ts:47`): consumed by `aggregator.ts:92`, `metrics-aggregator.ts:75`.

### Architecture and Layers Affected
CLI/analytics layer (`cli/commands/analytics`), agent core (`agents/core/BaseAgentAdapter`, `session/ensure-session`), agent plugins (claude session processors, opencode, codex), utils (`utils/processes.ts`), hook command (`cli/commands/hook.ts`), SSO metrics processors.

### Integration Points
git subprocess via `execAsync`; Claude Code transcripts/hook payloads (external); CodeMie proxy headers from `CODEMIE_REPOSITORY`/branch; analytics backend via metrics-api-client.

### Patterns and Conventions
Env-propagated launch values; optional-spread (`...(x && { x })`) record building; dynamic imports of `processes.js` in hooks; try/catch returning undefined with `logger.debug`.

---

## 3. Documentation Findings

### Guides and Architecture Docs
`.ai-run/guides/` exists (architecture, development, integration, security, standards, testing, usage); not read in depth. Prior related analyses: `docs/superpowers/tasks/2026-07-10-epmcdme-10897-normalize-git-origin-url-metrics/technical-analysis.md`, `2026-07-27-analytics-report-always-populate-fields/`.

### Architectural Decisions
Inline comments cited in Section 2 (ensure-session.ts:34, BaseAgentAdapter.ts:1263, native-loader.ts:601).

### Derived Conventions
See Patterns above.

---

## 4. Testing Landscape

### Existing Coverage
- `src/utils/__tests__/processes-git-branch.test.ts`: real git, temp dirs, scrubbed `GIT_*` env.
- `src/agents/core/__tests__/BaseAgentAdapter*.test.ts`: mock the git helpers.
- `src/cli/commands/analytics/__tests__/` (aggregator, cli-metadata, output-writes).
- `claude.metrics-processor` tests, `hook.session-delivery.test.ts`, codex/opencode/pi processor tests.

### Testing Framework and Patterns
Vitest (`unit`, `cli`, `agent` projects); `vi.mock` of `utils/processes.js`; real-git fixtures for git helpers. Tests only on explicit user request (AGENTS.md).

### Coverage Gaps
No test found for a non-git parent containing clones, nor for detection of `detectGitRemoteRepo` (no real-git test seen), nor for ensure-session branch/repository precedence.

---

## 5. Configuration and Environment

### Environment Variables
`CODEMIE_REPOSITORY`, `CODEMIE_GIT_BRANCH`, `CODEMIE_PROJECT`, `CODEMIE_SESSION_ID`, `CODEMIE_AGENT`.

### Configuration Files
None specific to git detection found.

### Feature Flags and Deployment Concerns
None found.

---

## 6. Risk Indicators

- Speculative: the fix location is not single; launch-time (`BaseAgentAdapter.ts:716`), session record (`ensure-session.ts`), hook (`hook.ts:945`), per-agent processors and analytics read stored values independently.
- Many production callers and ~10 test files mock `detectGitBranch`/`detectGitRemoteRepo`; a signature change reaches all.
- Source of the "HEAD" value is unverified; no src code emits it (Claude transcript value passed through unvalidated at `claude.metrics-processor.ts:352`, `run-prompts.ts:110`, `orchestrator.ts:501`).
- Task approach keeps `process.cwd()` launch anchoring (env contract `CODEMIE_REPOSITORY`/`CODEMIE_GIT_BRANCH`, consumers in Section 2) in place unless replaced; same-bucket intent in `ensure-session.ts:34` (CLI_SESSION_TOTAL vs CLI_LLM_USAGE_TOTAL) is a recorded constraint.
- Historic stored sessions already carry the parent path/"HEAD"; analytics reads stored values (`aggregator.ts:80`), and `native-loader.ts:601` records a decision against re-detecting for past sessions.
- Detached HEAD returns no branch by design (EPMCDME-16530).
- Line numbers in the ticket have drifted; those above are current.

---

## 7. Summary for Complexity Assessment

Layers: utils (git helpers), agent core (BaseAgentAdapter, ensure-session), agent plugins (claude, opencode, codex), hook command, and the analytics loaders/aggregator. The project/branch values are produced in several independent places (launch env, session start hook, per-agent transcript processors) and consumed by analytics from stored records, so the change surface spans roughly 4-8 production files depending on how many of those sources are touched.

Technical novelty is low: git is already invoked with a cwd and git searches upward itself; no explicit walk-up helper exists. The open factual gaps are which directory the session's real working directory is (hook `cwd`/transcript `cwd` vs launch cwd) and where the "HEAD" literal originates.

Test posture: real-git tests exist for `detectGitBranch`; the adapter and hook paths are tested with mocks; no coverage for the non-git-parent scenario. Key risks: multiple resolution sources, widely mocked helper signatures, env contract consumers, and stored historical data.

---

## 8. External References

None named by the task (the only referenced file, `requirements.local.md`, was read and is quoted in Section 1).
