# Technical Research

**Task**: analytics session project branch git-detection (EPMCDME-16985)
**Generated**: 2026-12-10
**Research path**: filesystem

---

## 1. Original Context

Source: `/var/work/codemie-code/docs/superpowers/tasks/2026-12-10-epmcdme-16985/requirements.local.md` (untrusted requirements). Verbatim ticket content:

> Type: Bug. Jira status: Closed (Cannot Reproduce); a comment says it may already be addressed by PR #933 (codemie-ai/codemie-code). Treat that as a hint to verify against the code on main, not as fact.
> `codemie analytics --last <window> --export json`, run from a non-git parent folder containing several separate git clones, exports session records with `project` = the parent folder path and `branch` = the literal "HEAD", instead of the actual inner git repo and its real branch.
> Root cause reported: project/branch are resolved once per process in `BaseAgentAdapter.ts` (~578-591) anchored to `process.cwd()` (the CLI launch dir), not a walk-up to the nearest `.git`. `filesystemRepository` falls back to the last two path segments of `process.cwd()`. `detectGitBranch`/`detectGitRemoteRepo` (`src/utils/processes.ts` ~708-798) run git with `cwd: workingDir`; if the launch dir is outside any repo both return undefined, so sessionRepository falls back to the parent path. `ensure-session.ts` (~33-48) prefers this env-captured value over later re-detection. The literal "HEAD" likely comes from an agent's native hook payload (e.g. `claude.metrics-processor.ts` ~350 takes `gitBranch` from Claude Code hook data).
> Steps: multi-repo workspace layout (non-git parent, several clones); run a session inside an inner repo; run the analytics export from the parent; observe project=parent path, branch="HEAD".
> Suggested fix: resolve project/branch by walking up from the actual working directory to the nearest `.git`, rather than anchoring to the CLI launch `process.cwd()`.
> Reference: GitHub issue #648.

---

## 2. Codebase Findings

### Existing Implementations

Purpose A: the session's project (working directory) and branch/repo are those of the git repo the session actually ran in.

- Launch-time resolution, still anchored to the launch dir: `src/agents/core/BaseAgentAdapter.ts:715-739`. `workingDir = process.cwd()`; `filesystemRepository` = last two path segments (717-721); `detectGitBranch` and `detectGitRemoteRepo` both run on `workingDir` (723-726); `sessionRepository = remoteRepository ?? filesystemRepository`; exported as `CODEMIE_REPOSITORY` and, if defined, `CODEMIE_GIT_BRANCH` (738-739). Line numbers differ from the ticket (~578-591). Consumers: `ensure-session.ts:36-37`, `BaseAgentAdapter.ts:1264-1265` (metrics header/repository), `opencode.plugin.ts:315`, `opencode.metrics-processor.ts:224`.
- Session file writer: `src/agents/core/session/ensure-session.ts:30-69`. `workingDirectory = process.cwd()` (31), `gitBranch` taken only from `env.CODEMIE_GIT_BRANCH` (36), repository from `env.CODEMIE_REPOSITORY` unless it is 'unknown' (37-38), else `detectGitRemoteRepo(process.cwd())`. Never re-detects the branch. It is used for the opencode / codemie-code path (Base adapter passes its env).
- Hook-time resolution, uses the payload cwd: `src/cli/commands/hook.ts:948-958` (SessionStart: `event.cwd || process.cwd()` then `detectGitBranch` + `detectGitRemoteRepo`), refreshes `existing.gitBranch`/`repository` on re-entry (992-996), writes `workingDirectory` (1068) and `gitBranch` (1071). Also `hook.ts:1254-1262` (repository only).
- OTLP hook path: `src/agents/core/event-fields/repo-fields.ts:28-47` `resolveRepoFields` runs `detectGitBranch(cwd)` / `detectGitRemoteRepo(cwd)` on the hook's `cwd` (not process.cwd()); empty string when it fails. `OtlpAgentAdapter.ts:65,636-660` lets an event's own non-empty `git_branch` override the common field (`OVERRIDABLE_FIELD_KEYS`). `OtlpAgentAdapter.ts:569` stamps `cwd: extractRepository(ctx.cwd)`.
- Other per-session cwd users: `desktop-session.ts:112-117,160-171`, `DesktopRepositoryResolver.ts:301`, `CoworkEventProducer.ts:407-413` (each detects from the session's own working directory; Cowork fix #821 `869307da`), `metrics-api-client.ts:422,562` (`session.gitBranch || detectGitBranch(workingDirectory)`), `pi.incremental-sync.ts:299` (ledger cwd).
- Git primitives: `src/utils/processes.ts:775-780` `detectGitRemoteRepo(cwd)`, `812-846` `detectGitBranch(cwd)` (`git symbolic-ref -q HEAD`, strips `refs/heads/`; detached HEAD or non-repo returns undefined; never returns the literal "HEAD"; #729 `2fb00777`). Git itself discovers the repo by walking up from `cwd`, so these resolve correctly whenever `cwd` is inside the inner repo. `processes.ts:796` `resolveRepositoryName` = remote ?? `extractRepository(path)`. `src/utils/paths.ts:435-452` `extractRepository` = last two path segments (or 'Cowork').
- Existing walk-up helper: `src/utils/project-root.ts:12-27` `resolveProjectRoot(startDir=process.cwd())` walks up for `.git`, falls back to `startDir`. Used only by `proxy/analytics-consent-command.ts:180,205`, `proxy/analytics-command.ts:90,163`, `proxy/claude-code-otlp-flow.ts:14,109`, `proxy/connectors/copilot-chat-otlp.ts`. Not used by any session or analytics-export code.

Purpose B: `codemie analytics ... --export json` shows each session's project and branch (reader side).

- `src/cli/commands/analytics/aggregator.ts:80` project = `raw.startEvent.data.workingDirectory || 'Unknown'`; branch = `delta.gitBranch || 'Unknown'` (92). Aggregator does not itself consult git.
- Managed sessions: `data-loader.ts` reads `~/.codemie/sessions/*.json` (workingDirectory from `SessionMetadata`, `session-records.ts:15`) and deltas' `gitBranch` (stored per delta; data-loader.ts:125 comment, filter at 359-361). So the export reflects whatever was stored at write time by the writers above.
- Native (untracked) Claude-family sessions: `native-loader.ts:713-714` `cwd = first message .cwd ?? descriptor.projectPath ?? 'Unknown'`, `branch = modal(message.gitBranch)` (modal at 336). `gitBranch` is copied verbatim from transcript lines; no normalisation or filter of the literal "HEAD" anywhere in `src/cli/commands/analytics` (grep for `'HEAD'` finds only git-target.ts `ls-remote`).
- OTEL path: `otel-loader.ts:406-425` `lookupTranscriptCwd` returns the first transcript line with `cwd` or `gitBranch` (verbatim); fallback `pluginCwdMap` from `claude.session.start` events (`git_branch` attr, 524); `buildRawSession` (532-536) `workingDirectory = cwd?.cwd || projectLabel`.

### Decisions Already in the Code

- Env-captured value wins over later detection: `ensure-session.ts:30-38`, comment "Independent re-detection can diverge from the proxy's CODEMIE_REPOSITORY value, causing CLI_SESSION_TOTAL and CLI_LLM_USAGE_TOTAL to land in different ES repository buckets." Alternative: re-detect per session cwd. This is a recorded reason.
- Branch/repo detection is delegated to git run at a given cwd (no explicit `.git` walk-up in `processes.ts`); hook paths pass the payload cwd, launch path passes `process.cwd()`.
- Fallback labels are path-based (`extractRepository` / last two segments), never a git walk-up.
- Branch is stored per delta (`MetricDelta.gitBranch`), session-level `gitBranch` is also on the record; aggregator groups by delta branch (`aggregator.ts:92`).
- Convention for similar fixes: detect from the session's own working directory (Cowork #821, Desktop, hook paths).

### Task Statements Checked Against the Code

- "PR #933 may already address this": unverified, nothing for #933 in reach. `git log --all` has no commit or subject referencing #933 (neighbours #932 `aadb6452`, #935 `eed7c41a`, #936 `d7affa33`, #939 `57c894ec` are present). The nearest related merged fixes (#821 Cowork branch, #729 unborn-HEAD branch, #638/#662 repository naming, #883) do not touch the launch-cwd path. Current main contains no fix for the reported scenario.
- "Resolved once per process in BaseAgentAdapter anchored to process.cwd()": holds (`BaseAgentAdapter.ts:717-739`; line numbers shifted from ~578-591).
- "filesystemRepository falls back to last two segments of process.cwd()": holds (`BaseAgentAdapter.ts:718-721`).
- "detectGitBranch/detectGitRemoteRepo run git with cwd, undefined outside any repo": holds (`processes.ts:775-780, 812-846`; now also at line ~708-798 is `repoKeyFromRemote`/`getRawGitOrigin`, shifted).
- "ensure-session.ts prefers env-captured value": holds (`ensure-session.ts:36-38`); the branch is never re-detected there.
- "Literal HEAD comes from native hook payload / claude.metrics-processor.ts ~350": partly unverified. `claude.metrics-processor.ts` was not located at that path; the only consumers of transcript/hook `gitBranch` found are `native-loader.ts:714`, `otel-loader.ts:422,494`, and `claude-code-otlp/transcript/orchestrator.ts:500,666`, all pass it through unfiltered. `detectGitBranch` itself cannot return "HEAD". Settling it needs a recorded Claude Code transcript with a detached/unusual `gitBranch`.
- "Suggested fix: walk up from the actual working directory to the nearest .git": keeps `detectGitBranch`/`detectGitRemoteRepo` in place (git already walks up). `resolveProjectRoot` exists as a separate mechanism (consumers listed above).
- Repro precondition (session started in the inner repo, export from parent): the hook paths and OTLP path already resolve from payload cwd; the launch-dir anchoring bites only when the agent is launched via `BaseAgentAdapter` from the parent folder (and the agent then works in an inner repo), or when the analytics reader takes a transcript cwd/branch verbatim.

### Consumers of Changed Contracts

If `CODEMIE_REPOSITORY` / `CODEMIE_GIT_BRANCH` / session `workingDirectory` / `gitBranch` semantics change, readers of them:
- `CODEMIE_GIT_BRANCH`: `BaseAgentAdapter.ts:739,1265`, `ensure-session.ts:36`, `opencode.plugin.ts:315`, `opencode.metrics-processor.ts:224`.
- `CODEMIE_REPOSITORY`: `BaseAgentAdapter.ts:738,1264`, `ensure-session.ts:37`; proxy side per the ensure-session comment (CLI_SESSION_TOTAL vs CLI_LLM_USAGE_TOTAL bucket agreement).
- Session `gitBranch`/`repository`: `metrics-aggregator.ts:47,74-94,264`, `metrics-api-client.ts:425,562-565`, `metrics-sync-processor.ts:123,269`, `metrics-post-processor.ts:125`, `desktop-session.ts`, `DesktopSessionMetrics.ts`, `DesktopSessionDelivery.ts:87`.
- Export side: `aggregator.ts:80,92`, `data-loader.ts:359-361`, `native-loader.ts:473,714`, `otel-loader.ts:422-536`.

### Architecture and Layers Affected

Agent core (`src/agents/core/BaseAgentAdapter.ts`, `session/ensure-session.ts`), CLI hook command (`src/cli/commands/hook.ts`), shared utils (`src/utils/processes.ts`, `paths.ts`, `project-root.ts`), analytics CLI loaders/aggregator (`src/cli/commands/analytics/`), OTLP event-fields (`agents/core/event-fields/repo-fields.ts`).

### Integration Points

Env hand-off wrapper -> spawned agent -> `ensureSessionFile`; hook payload `cwd` -> `hook.ts` / `resolveRepoFields`; session store `~/.codemie/sessions` -> `data-loader.ts`; agent native transcripts -> `native-loader.ts` / `otel-loader.ts`; proxy headers read `CODEMIE_REPOSITORY`.

### Patterns and Conventions

Git calls go through `execAsync` helpers in `processes.ts` with 5s timeout, fail soft to undefined. ES modules with `.js` imports, `@/` alias.

---

## 3. Documentation Findings

### Guides and Architecture Docs
`.ai-run/guides/` not read; AGENTS.md routes `session|metrics|analytics` to the architecture guide (P0). `docs/ARCHITECTURE-OTLP-PLUGIN.md` and `docs/ARCHITECTURE-PROXY.md` exist for hook/proxy paths. Not opened in this survey.

### Architectural Decisions
Only the inline `ensure-session.ts:33-35` comment (env value keeps session and usage metrics in one repository bucket).

### Derived Conventions
Per-session cwd from the event/transcript is the convention in Desktop/Cowork/hook paths; launch `process.cwd()` is used only in the Base adapter wrapper and ensure-session.

---

## 4. Testing Landscape

### Existing Coverage
`src/utils/__tests__/processes-git-branch.test.ts` (real git, unborn and detached HEAD), `processes-git.test.ts`, `processes.test.ts`; `src/cli/commands/analytics/__tests__/` (aggregator, data-loader, native-loader, otel-loader, native-loader-pi); Cowork/Desktop tests under `src/telemetry/runtime/**/__tests__`; `src/cli/commands/hook/__tests__`.

### Testing Framework and Patterns
Vitest; dynamic-import mocking; real-git temp repos in processes-git-branch tests.

### Coverage Gaps
No test found for a non-git parent folder containing inner clones (grep of git tests for nested/inner returned nothing). No test found that feeds a literal "HEAD" `gitBranch` through the native or OTEL loaders. Not exhaustively verified for BaseAgentAdapter env resolution.

---

## 5. Configuration and Environment

### Environment Variables
`CODEMIE_REPOSITORY`, `CODEMIE_GIT_BRANCH`, `CODEMIE_SESSION_ID`, `CODEMIE_PROJECT`, `CODEMIE_AGENT` (set in `BaseAgentAdapter.ts:730-739`).

### Configuration Files
None specific to git detection found.

### Feature Flags and Deployment Concerns
None found.

---

## 6. Risk Indicators

- Launch-dir anchoring remains on main: `BaseAgentAdapter.ts:717-739` and `ensure-session.ts:31,36-38` (`workingDirectory`, branch, repository from `process.cwd()`/env).
- Keeps an existing mechanism in place: env-captured `CODEMIE_REPOSITORY`/`CODEMIE_GIT_BRANCH` is preferred by design for bucket consistency (see Decisions); consumers listed under Consumers of Changed Contracts.
- Export reads transcript `cwd`/`gitBranch` verbatim (`native-loader.ts:713-714`, `otel-loader.ts:422`); a "HEAD" value there reaches the export unchanged; `detectGitBranch` already refuses "HEAD".
- `resolveProjectRoot` exists but is unused by session/analytics code; two notions of "project root" would coexist.
- #933 not in local history: cannot be confirmed or excluded from this checkout (possibly unmerged or a different repo state).
- Speculative: ticket was Closed (Cannot Reproduce); reproduction may depend on which agent (managed launch vs. hook/OTLP vs. native transcript) produced the session.
- Speculative: changes to the env hand-off risk repository bucket mismatches between session and usage metrics.
- Guides in `.ai-run/guides/` were not read.

---

## 7. Summary for Complexity Assessment

Current main contains no fix for the reported scenario, and no #933 commit is in the local history. The launch-dir anchoring is still present in `BaseAgentAdapter.ts:715-739` and `ensure-session.ts:30-38`: project (workingDirectory), repository and branch are taken from `process.cwd()` at launch and frozen into env. Hook-based paths (`hook.ts`, OTLP `resolveRepoFields`, Desktop/Cowork) already detect from the session's own cwd, and `detectGitBranch`/`detectGitRemoteRepo` rely on git's own walk-up, so they are correct when given an inner-repo cwd. The literal "HEAD" cannot come from `detectGitBranch` (detached HEAD gives undefined); it can only enter via transcript or hook-supplied `gitBranch` that the export loaders (`native-loader.ts`, `otel-loader.ts`) copy unfiltered.

What remains unfixed: (1) launch-time project/branch/repository in the Base adapter and ensure-session for sessions started from a non-git parent; (2) no handling or normalisation of a literal "HEAD" branch from transcripts in the analytics loaders; (3) the export shows a stored `workingDirectory` with no re-resolution to the nearest repo. Surface: roughly 3-6 source files across agent core, hook and analytics loaders, plus shared utils.

Test posture: good coverage of git primitives with real git and of analytics loaders, but no multi-repo-parent or "HEAD" literal cases found. Moderate risk from the proxy repository-bucket consistency decision.

---

## 8. External References

None named by the task (it names only the local requirements file, read above; "PR #933" and "GitHub issue #648" are mentioned but not resolvable offline, and neither appears in local git history).
