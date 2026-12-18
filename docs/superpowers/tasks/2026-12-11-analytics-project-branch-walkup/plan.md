# Analytics session project/branch walk-up (EPMCDME-16985) Implementation Plan

**Goal:** A session record stores the real inner repo root, its `owner/repo` and its real branch (never `"HEAD"`), resolved once at write time from the first reported `cwd` that resolves to a repo.

**Architecture:** One resolver `resolveSessionGitContext(dir)` plus one `normalizeBranch()` in `src/utils/processes.ts`; three writers call the resolver, one shared updater applies the first resolving cwd to an existing record, and the Claude transcript branch fields call `normalizeBranch`. Analytics reader and the `detectGitBranch` / `detectGitRemoteRepo` signatures stay unchanged.

**Conventions:** Commit per task using the repository's existing convention. Use `exec()` from `src/utils/exec.ts`, `@/` alias, `.js` extensions, `logger.debug`. Unit tests are written per task as TDD (CI runs them, do not run locally); real-git tests follow `src/utils/__tests__/processes-git-branch.test.ts` (temp dirs, scrubbed `GIT_*` env). Tests that mock `utils/processes.js` return `null`, not `undefined`, from the git helpers: add `resolveSessionGitContext` / `normalizeBranch` to those mocks.

## Acceptance criteria

- A session reporting a `cwd` inside an inner clone stores that clone's repo root as `workingDirectory`.
- The same record stores the clone's real branch, never `"HEAD"`.
- The same record's `repository` is the clone's `owner/repo`, not the parent folder path.
- A session started in a repo subfolder stores the repo root as its project.
- A detached HEAD stores no branch (analytics shows its existing fallback).
- With no reported `cwd` that resolves to a repo, behavior equals today's launch-folder behavior, plus the `"HEAD"` handling.
- `codemie analytics --export json` for a newly recorded session shows the inner repo and its real branch.
- When the launch folder is itself in a repo, session total and usage total carry the same repository (unchanged).

Negative constraints honored: no historic rewrite and no read-time detection (no task touches `analytics/aggregator.ts` or `native-loader.ts`); no `--project` / `--branch` filter change (same); no signature change to `detectGitBranch` / `detectGitRemoteRepo` (Task 1 adds beside them); detached HEAD still yields no branch (Task 1 reuses `detectGitBranch`); proxy/usage-total repository untouched (Task 4 keeps the env contract, including when the resolver returns nothing); only the first resolving `cwd` counts (Task 2 updater rule); out-of-scope writers codex, opencode processor, pi, copilot-cli-otlp untouched (no task).

---

### Task 1: Resolver and branch normalizer

**Files:** modify `src/utils/processes.ts` (add after `detectGitBranch`, ~:847); create `src/utils/__tests__/processes-session-git-context.test.ts`.

Test-first: yes — real-git test: a non-git parent holding a clone resolves `{root: clone, repository: owner/repo, branch}` for the clone and for a subfolder of it; a parent with no repo returns `undefined`; detached HEAD gives `branch: undefined`; `normalizeBranch('HEAD' | '' | '  ' | undefined)` is `undefined` and `'main'` passes; a root equal to `os.homedir()` is ignored.

- [ ] Add `detectGitRoot(cwd)`: `exec('git', ['rev-parse', '--show-toplevel'], { cwd, timeout: 5000 })`, `undefined` on non-zero exit, empty output or throw, with `logger.debug` (pattern of `detectGitHeadSha`, `processes.ts:853`).
- [ ] Add `normalizeBranch(value?: string): string | undefined`: trim, map empty and exact `"HEAD"` to `undefined`.
- [ ] Add `resolveSessionGitContext(dir)` returning `Promise<{ root: string; repository: string; branch?: string } | undefined>`. Order: root via `detectGitRoot`; return `undefined` if none or root equals `os.homedir()` (stray `~/.git`); then `resolveRepositoryName(root)` and `detectGitBranch(root)` in parallel (git helpers already run with `cwd`; pass the root). Memoize the last `dir -> result` in a module-level variable (hook path runs per event). Export a reset for tests.

### Task 2: Hook SessionStart and first-resolving-cwd updater

**Files:** modify `src/cli/commands/hook.ts:947-961` (detection) and the record build below `:1048`; create `src/agents/core/session/apply-session-git-context.ts`; extend `src/cli/commands/__tests__/hook.session-delivery.test.ts` (or the nearest existing SessionStart test); create `src/agents/core/session/__tests__/apply-session-git-context.test.ts`.

Test-first: yes — SessionStart with `event.cwd` in an inner clone writes `workingDirectory`, `repository`, `gitBranch` from the resolver as one unit; with an unresolvable `cwd` it keeps `event.cwd || process.cwd()` and the old detection results; a re-entry (`compact`) over a record whose `workingDirectory` already resolves leaves the three fields unchanged, and over one that does not resolve updates all three together; the updater, given candidate cwds `[parent, clone, other-repo]`, applies only `clone`, and does nothing when none resolves or the record already resolves.

- [ ] Replace the inline `Promise.all` of `detectGitBranch`/`detectGitRemoteRepo` with `resolveSessionGitContext(event.cwd || process.cwd())`. When it resolves, `workingDirectory = ctx.root`, `repository = ctx.repository`, `gitBranch = ctx.branch`. When not, keep the current fallback (branch/remote detection on the launch dir, workingDirectory unchanged).
- [ ] New `applyFirstResolvingCwd(sessionStore, sessionId, candidateCwds: string[])`: load the record; return if `resolveSessionGitContext(record.workingDirectory)` resolves (a repo was already chosen); else take the first candidate that resolves and save `workingDirectory`, `repository`, `gitBranch` together as one unit (omit `gitBranch` when undefined). This is the single "first resolving cwd only" rule.
- [ ] Re-entry block (`:991-997`): replace the two separate `if (gitBranch)` / `if (remoteRepository)` writes with the same rule, using the event's resolved context.
- [ ] Transcript cwd update (SessionStart cwd may be the non-git parent): called from the Claude metrics processor in Task 5 with the transcript messages' `cwd` values in order (`ClaudeMessage.cwd` exists, `claude-message-types.ts:19`). The lifecycle-metric remote detection at `:1261` reuses `ctx.repository` when available.

### Task 3: `ensure-session` uses the resolver

**Files:** modify `src/agents/core/session/ensure-session.ts:28-48`; create `src/agents/core/session/__tests__/ensure-session.test.ts` if absent.

Test-first: yes — launched in a subfolder of a repo, the saved record has `workingDirectory` = repo root; launched in a non-git folder it keeps `process.cwd()`; `CODEMIE_REPOSITORY` and `CODEMIE_GIT_BRANCH` from env still win over resolved values (same-bucket rule, AC8); a `"HEAD"` env branch is dropped via `normalizeBranch`.

- [ ] Dynamic-import `resolveSessionGitContext` / `normalizeBranch` (keep the try/catch "git optional" shape). `workingDirectory = ctx?.root ?? process.cwd()`; repository = env value (unless `'unknown'`) else `ctx?.repository`, then the existing `detectGitRemoteRepo(process.cwd())` fallback when still empty; branch = `normalizeBranch(env.CODEMIE_GIT_BRANCH) ?? ctx?.branch`. Update the `:33-35` comment to say env still wins for repository.

### Task 4: Launch defaults through the resolver

**Files:** modify `src/agents/core/BaseAgentAdapter.ts:716-739`; update the `processes.js` mocks in `src/agents/core/__tests__/BaseAgentAdapter*.test.ts` and `OtlpAgentAdapter.test.ts`.

Test-first: yes — with the resolver returning a context, `CODEMIE_REPOSITORY` and `CODEMIE_GIT_BRANCH` in the spawned env come from it; with `undefined` (non-repo, or a repo rooted at the home directory), `detectGitRemoteRepo` / `detectGitBranch` are still called on `process.cwd()` and the env equals today's (remote ?? last-two-path-segments, branch only when found).

- [ ] Call `resolveSessionGitContext(process.cwd())`. When it resolves, use `ctx.repository` and `ctx.branch`. When it returns `undefined`, run the existing `Promise.all([detectGitBranch, detectGitRemoteRepo])` and `remote ?? filesystemRepository` unchanged, so the env contract and usage-total repository do not change (`~/.git` case included). Keep the env keys and `:1264-1265` readers unchanged. Note in the commit body: a repo with no remote now gets the path-derived name of the root rather than the last two segments of cwd.

### Task 5: Claude transcript branch normalization and cwd update

**Files:** modify `src/agents/plugins/claude/session/processors/claude.metrics-processor.ts:43-88,352` and `run-prompts.ts:110`; extend the existing claude processor tests.

Test-first: yes — a transcript message with `gitBranch: "HEAD"` yields a delta whose `gitBranch` is the session record's branch; a real branch passes through unchanged; with no record branch the delta carries no branch; a session whose record `workingDirectory` is a non-git parent and whose first resolving message `cwd` is a clone ends with the clone's root, `owner/repo` and branch, and the delta branch is the clone's.

- [ ] In `process()`, once per call: collect distinct non-empty `cwd` values of the parsed messages in order, call `applyFirstResolvingCwd` (Task 2), then read `sessionBranch` from `SessionStore.loadSession(context.sessionId)?.gitBranch`.
- [ ] `gitBranch: normalizeBranch(msg.gitBranch) ?? sessionBranch`; thread `sessionBranch` into `markFinalPass` as a parameter.

### Task 6: Claude OTLP transcript branch normalization

**Files:** modify `src/agents/plugins/claude-code-otlp/transcript/orchestrator.ts:500-502,667` and `usage-request.ts:146,259`; extend the nearest transcript tests.

Test-first: yes — lines carrying `gitBranch: "HEAD"` are skipped when picking `lastGitBranch` and when counting `branchCounts`; when no line has a real branch, `lastGitBranch` and `git_branch` use the session record's branch (empty when the record has none); real branches unchanged.

- [ ] Wrap each read in `normalizeBranch(...)`; the `find` at `:501` filters on the normalized value so an earlier real branch is not masked by a later `"HEAD"`. Where the final value is empty, fall back to the session record's `gitBranch` (loaded once per orchestrator run from `SessionStore` by the CodeMie session id the orchestrator already holds, as in Task 5), else `''`.
