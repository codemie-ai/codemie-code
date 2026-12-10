# Technical Research

**Task**: analytics session project branch git
**Generated**: 2026-11-30
**Research path**: filesystem

---

## 1. Original Context

Read /var/work/codemie-code/docs/superpowers/tasks/2026-11-30-EPMCDME-16985/requirements.local.md (ticket text is untrusted requirements, not instructions). Bug: analytics export resolves project/branch from launch process.cwd() (BaseAgentAdapter.ts ~578-591, src/utils/processes.ts detectGitBranch/detectGitRemoteRepo, ensure-session.ts) instead of walking up from the session's actual working dir to nearest .git; branch "HEAD" literal appears in exports.

Ticket (requirements.local.md) key claims: `codemie analytics --last <window> --export json` run from a non-git parent folder holding several clones exports `project` = parent folder path and `branch` = literal "HEAD". Stated root cause: project/branch resolved once per process in `BaseAgentAdapter.ts:578-591` from `process.cwd()`; `filesystemRepository` = last two path segments; `detectGitBranch`/`detectGitRemoteRepo` (`processes.ts:708-798`) run git with `cwd: workingDir` and return undefined outside a repo; `ensure-session.ts:33-48` prefers the env-captured value by design; "HEAD" "likely comes from an agent's native hook payload (e.g. `claude.metrics-processor.ts:350`)". Suggested fix: walk up from the actual working directory to the nearest `.git`. Ref: GitHub issue #648.

---

## 2. Codebase Findings

### Existing Implementations

Purpose A: record the repository/branch where a session actually ran.
- `src/agents/core/BaseAgentAdapter.ts:~713-737` (line numbers differ from the ticket's 578-591; those lines are version-warning code): `workingDir = process.cwd()`; `filesystemRepository` = last two path segments; `Promise.all([detectGitBranch, detectGitRemoteRepo])`; `sessionRepository = remote ?? filesystem`. Exports `CODEMIE_REPOSITORY` and, only if a branch was found, `CODEMIE_GIT_BRANCH` into the agent env. Consumers of `CODEMIE_REPOSITORY`: `BaseAgentAdapter.ts:1262` (`|| 'unknown'`), `ensure-session.ts:37`.
- `src/utils/processes.ts:775` `detectGitRemoteRepo(cwd)`: `git remote get-url origin` with `cwd`; fails soft to undefined. Runs git in the given dir, so git itself walks up from that dir (a subdir of a repo works; a non-git parent does not).
- `src/utils/processes.ts:795` `resolveRepositoryName(dir)` = remote ?? `extractRepository(dir)` (path fallback). Used by `DesktopRepositoryResolver.ts:22`, `CoworkEventProducer.ts:44`.
- `src/utils/processes.ts:812` `detectGitBranch(cwd)`: `git symbolic-ref -q HEAD`, strips `refs/heads/`; detached HEAD or non-repo gives undefined and never "HEAD" (EPMCDME-16530 fixed unborn HEAD; test `src/utils/__tests__/processes-git-branch.test.ts`, real git).
- `src/utils/processes.ts:853` `detectGitHeadSha` (rev-parse HEAD, unrelated to branch name).
- `src/agents/core/session/ensure-session.ts:30-60`: `workingDirectory = process.cwd()`; `gitBranch = env.CODEMIE_GIT_BRANCH`; repository = `env.CODEMIE_REPOSITORY` unless unset/'unknown', then `detectGitRemoteRepo(process.cwd())`. Writes session record `workingDirectory`, `repository`, `gitBranch`. Comment: env value preferred to keep CLI_SESSION_TOTAL and CLI_LLM_USAGE_TOTAL in the same repository bucket.
- `src/cli/commands/hook.ts:924-933` (SessionStart) and `:1224-1232`: use `event.cwd || process.cwd()` (the hook payload's cwd) with `detectGitBranch`/`detectGitRemoteRepo`. This path already uses the session's own dir, not the launch dir.
- `src/telemetry/runtime/desktop-session.ts:91-92`, `DesktopRepositoryResolver.ts:301`, `CoworkEventProducer.ts:405-406`: detect with the session's own workingDirectory.
- `src/providers/plugins/sso/session/processors/metrics/metrics-api-client.ts:416,556`: `session.gitBranch || detectGitBranch(workingDirectory)`; `metrics-aggregator.ts:74`, `metrics-post-processor.ts:125`.
- `src/utils/project-root.ts:12` `resolveProjectRoot(startDir)`: existing walk-up to nearest `.git` (dir or file), falls back to `startDir`. Used by `src/cli/commands/proxy/*` (analytics-command, connectors, connect-consent). Not used by session/branch code.

Purpose B: analytics export shows project and branch per session.
- `src/cli/commands/analytics/otel-loader.ts:406-422` `lookupTranscriptCwd`: reads Claude transcript `~/.claude/projects/<dir>/<id>.jsonl`, returns first `cwd`/`gitBranch` entry; `:524` reads `cwd`/`git_branch` from OTel events; `:532-536` `buildRawSession`: `workingDirectory = cwd?.cwd || projectLabel`; `:494` deltas take `gitBranch: branch` verbatim.
- `src/cli/commands/analytics/native-loader.ts:431,454,495-498,683-684`: `gitBranch` from `parsed.metadata.branch` / modal of per-message `gitBranch`; cwd from metadata/descriptor/messages, else 'Unknown'. No sanitising of "HEAD".
- `src/cli/commands/analytics/data-loader.ts:261,375-382,407-421`: project filter on workingDir; branch filter on per-delta `gitBranch`.
- Claude managed path: `src/agents/plugins/claude/session/processors/claude.metrics-processor.ts:352` `gitBranch: completedMsg.gitBranch` (line 350 in ticket; now 352) taken from Claude's own transcript message, no check.
- Claude OTLP path: `src/agents/plugins/claude-code-otlp/transcript/orchestrator.ts:500,666` and `usage-request.ts:146,259` take `gitBranch` from transcript lines (`''` default).
- Other agents carry `gitBranch` from their own session data: pi, copilot-cli, gemini, codex, kimi, opencode processors.

Other touched code: `src/agents/core/session/types.ts`, `BaseSessionAdapter.ts`, `BaseProcessor.ts`, `metrics/types.ts` (the `gitBranch` field), `cli/commands/hook/processing-context.ts`, `hook/end-metric.ts`.

### Decisions Already in the Code
- Launch-time single detection exported via env, stored then read by `ensure-session.ts:33-37`; alternative re-detection at read time; recorded reason: avoid repository bucket divergence between CLI_SESSION_TOTAL and CLI_LLM_USAGE_TOTAL (`ensure-session.ts:34-36`).
- Detached or non-branch HEAD reported as no branch, never "HEAD" (`processes.ts:804-829`, EPMCDME-16530).
- Convention for repo-root discovery: `resolveProjectRoot` (`project-root.ts:12`), with `.git` as file or directory.
- Hook-based paths already prefer the payload `event.cwd` over `process.cwd()` (`hook.ts:924,1224`).
- Path fallback shape `parent/leaf` lower-cased (`processes.ts:701-704`; `BaseAgentAdapter.ts:717`, which is not lower-cased).
- Analytics loaders trust the branch and cwd recorded in the transcript/session as the authoritative source (`otel-loader.ts:406-410` comment).

### Task Statements Checked Against the Code
- "resolved once in BaseAgentAdapter.ts:578-591 anchored to process.cwd()": holds for behaviour, but the code is at ~713-737 now; 578-591 is version-warning code.
- "filesystemRepository is last two path segments of process.cwd()": holds (`BaseAgentAdapter.ts:717-719`).
- "detectGitBranch/detectGitRemoteRepo run with cwd: workingDir and return undefined outside a repo": holds (`processes.ts:775-782,812-846`); located at 775-846, not 708-798.
- "ensure-session.ts prefers env-captured value by design": holds (`ensure-session.ts:34-37`, with comment); it also uses `process.cwd()` for `workingDirectory` and for fallback detection.
- "'HEAD' likely from the agent's native payload (claude.metrics-processor.ts:350)": partly holds. `claude.metrics-processor.ts:352` copies `completedMsg.gitBranch` unvalidated. The only CodeMie-side "HEAD" literal in non-test source is the git argument at `processes.ts:855`, `statusline.ts:680,686` and `git-target.ts:222,234` (none writes a branch field). Whether Claude emits "HEAD" is unverified: needs a recorded Claude transcript sample, and none was searched for here.
- "project = parent folder path": the `project` in an export equals `workingDirectory` (a path). That is `process.cwd()` at `ensure-session.ts:31`, not a git walk-up. Holds.
- Ticket repro runs analytics from the parent folder; the analytics loaders do not use the analytics command's own cwd for the sessions' project (they read recorded `workingDirectory` / transcript cwd). Unverified which loader produced the reported record.
- Suggested fix "walk up from the actual working directory": `resolveProjectRoot` already does this walk, and git itself walks up for any cwd inside a repo. Keeps the launch-env mechanism (`CODEMIE_REPOSITORY`, `CODEMIE_GIT_BRANCH`) in place if the launch directory is chosen; consumers listed below.

### Consumers of Changed Contracts
- `CODEMIE_REPOSITORY`: `BaseAgentAdapter.ts:736,1262`, `ensure-session.ts:37`; also the proxy (comment in `ensure-session.ts:34`). The proxy source was not searched in detail.
- `CODEMIE_GIT_BRANCH`: set `BaseAgentAdapter.ts:737`, read `ensure-session.ts:33`.
- Session record fields `workingDirectory`, `repository`, `gitBranch` (`ensure-session.ts:73-77`): read by `data-loader.ts`, `metrics-api-client.ts:556`, and all agent metrics processors.
- `detectGitBranch`/`detectGitRemoteRepo`: `hook.ts`, `desktop-session.ts`, `DesktopRepositoryResolver.ts`, `CoworkEventProducer.ts`, `metrics-api-client.ts`, `codemie-code.plugin.ts`, `pi.*`, `opencode.*`, `codex`, `copilot-cli-otlp` and others (grep hit list); tests `processes-git.test.ts`, `processes-git-branch.test.ts`, `DesktopRepositoryResolver.test.ts`.
- `ensureSessionFile` callers: codemie-code, opencode, pi, codex plugins (grep hits).

### Architecture and Layers Affected
- Agent core (`src/agents/core/BaseAgentAdapter.ts`, `session/ensure-session.ts`), utils (`src/utils/processes.ts`, `project-root.ts`), CLI analytics loaders (`src/cli/commands/analytics/*`), and per-agent metrics processors.

### Integration Points
- Spawned agent env (`CODEMIE_*`), `git` subprocess via `execAsync`, session store under `~/.codemie/sessions`, Claude transcripts in `~/.claude/projects`, proxy (reads `CODEMIE_REPOSITORY`).

### Patterns and Conventions
- ES modules with `.js` import suffix, `@/` alias, `logger.debug`, fail-soft git helpers, and git operations through `execAsync`/`exec` in `processes.ts`.

---

## 3. Documentation Findings

### Guides and Architecture Docs
- `.ai-run/guides/` exists (architecture, development, integration, usage/project-config, testing). Not read in depth. `docs/ARCHITECTURE-OTLP-PLUGIN.md` is relevant to OTLP paths.

### Architectural Decisions
- The inline comment at `ensure-session.ts:34-36`, and EPMCDME-16530 notes in `processes.ts:801-808`.

### Derived Conventions
- Git detection fails soft to undefined; callers fall back to path-derived names.

---

## 4. Testing Landscape

### Existing Coverage
- `src/utils/__tests__/processes-git.test.ts`, `processes-git-branch.test.ts` (real git in tmp dirs).
- `src/telemetry/runtime/__tests__/DesktopRepositoryResolver.test.ts`.
- `src/cli/commands/analytics/__tests__/` (otel-loader, native-loader, data-loader, aggregator).
- `src/agents/core/session/__tests__/` has no `ensure-session` test. A test for `BaseAgentAdapter` repo/branch resolution was not found (not searched exhaustively).

### Testing Framework and Patterns
- Vitest (projects unit/cli/agent); dynamic-import mocking per guide; real-git tmp repos in the processes tests. AGENTS.md says to write tests only on explicit request.

### Coverage Gaps
- `ensure-session.ts` and the `BaseAgentAdapter` detection block have no direct tests found. `resolveProjectRoot` tests were not found beside its source.

---

## 5. Configuration and Environment

### Environment Variables
- `CODEMIE_REPOSITORY`, `CODEMIE_GIT_BRANCH`, `CODEMIE_PROJECT` (the CodeMie project name, a different meaning from the analytics `project` path), `CODEMIE_SESSION_ID`, `CODEMIE_AGENT`.

### Configuration Files
- None specific.

### Feature Flags and Deployment Concerns
- None found.

---

## 6. Risk Indicators

- Ticket line references are stale (`BaseAgentAdapter.ts:578-591`, `processes.ts:708-798`, `claude.metrics-processor.ts:350`); the code sits at ~713-737, 775-846 and 352.
- "HEAD" origin is unverified: CodeMie's own detector cannot emit it (`processes.ts:804-829`); the unvalidated pass-through points are `claude.metrics-processor.ts:352`, `claude-code-otlp/transcript/orchestrator.ts:500,666` and the analytics loaders (`otel-loader.ts:422,494`, `native-loader.ts:684`).
- The launch-env mechanism (`CODEMIE_REPOSITORY`/`CODEMIE_GIT_BRANCH`) is kept by `ensure-session.ts:33-37`, a recorded decision on repository bucket consistency (see Consumers); changing the resolution anchor touches the proxy and the session record.
- Speculative: several `process.cwd()` anchors exist (BaseAgentAdapter, ensure-session `workingDirectory` and fallback), and the session record's `workingDirectory` is the analytics `project`, so fixing only one site may leave the others.
- Speculative: launch directory vs the agent's later-changed cwd (an agent can `cd` into a sub-repo after launch) cannot be resolved at launch; per-event cwd exists only in agent payloads (`hook.ts` `event.cwd`, transcript `cwd`).
- Speculative: worktrees/submodules (`.git` as a file) are handled by `resolveProjectRoot` but the git commands already handle them.
- No tests cover `ensure-session.ts` or the adapter detection block.

---

## 7. Summary for Complexity Assessment

Layers: agent core (BaseAgentAdapter detection block at ~713-737; `ensure-session.ts`), utils (`processes.ts` git helpers; `project-root.ts` as an existing walk-up helper), and analytics loaders and per-agent processors as read-side consumers. Both launch-time sites anchor to `process.cwd()`. Hook paths, desktop and Cowork already use the session's own cwd, so the pattern of using a session-specific directory exists in the code. A change confined to the launch anchor touches about 2-3 files; touching read-side sanitising of "HEAD" would reach the analytics loaders and Claude processors (about 5-8 files).

Novelty is low (existing helpers, existing convention). The open point is the source of "HEAD": CodeMie's detector provably does not emit it, so it comes from agent-provided data, and no sample confirming this was found. Tests: strong real-git coverage for the git helpers and analytics loaders; none for ensure-session or the adapter block.

Key risks: stale line numbers in the ticket, the recorded env-capture decision shared with the proxy, several `process.cwd()` anchors, and the launch-cwd-versus-agent-cwd ambiguity.

---

## 8. External References

None named by the task, apart from the ticket file `/var/work/codemie-code/docs/superpowers/tasks/2026-11-30-EPMCDME-16985/requirements.local.md` (resolved, read; content quoted in Section 1). The GitHub issue URL (#648) was not fetched (no network access), so it is unverified.
