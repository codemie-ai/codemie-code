# Spec: Analytics project/branch from the session's real working directory

Ticket: EPMCDME-16985 (GitHub #648). Size: M.

## Problem

When `codemie` is launched from a non-git parent folder holding several clones, the session record stores the launch folder as the project and the transcript's literal `"HEAD"` as the branch. `codemie analytics --export json` then shows both. Cause (`technical-analysis.md` section 2):

- `BaseAgentAdapter.ts:716-739` resolves repository and branch once from `process.cwd()` and passes them as `CODEMIE_REPOSITORY` / `CODEMIE_GIT_BRANCH`.
- `ensure-session.ts:31-44` prefers those env values and stores `workingDirectory: process.cwd()`.
- Claude transcript `gitBranch` is copied unvalidated (`claude.metrics-processor.ts:352`, `run-prompts.ts:110`).

The hook SessionStart path (`hook.ts:945-958`) already resolves branch and remote from `event.cwd`. The writers that stay wrong are `ensure-session` and the transcript branch fields.

## Behavior

1. **One resolver.** `src/utils/processes.ts` gets `resolveSessionGitContext(dir)` returning `{root, repository, branch}`. It is built from a new repo-root helper, `resolveRepositoryName` (`processes.ts:787-795`) and `detectGitBranch`. It also gets one `normalizeBranch()` that maps `"HEAD"` and empty values to `undefined`. A detached HEAD still yields no branch (EPMCDME-16530). Every writer below uses these two functions instead of its own rule.
2. **Rule.** The session's directory is the first reported `cwd` (hook event `cwd`, else transcript `cwd`) that resolves to a repo. Project (`root`), repository and branch all come from that one directory and are written as one unit at SessionStart. With no reported `cwd` that resolves to a repo, the launch folder is used, as today. Only the first such `cwd` counts.
3. **Project = repo root.** `workingDirectory` is the root of the nearest enclosing repo. Sessions started in subfolders of one repo group under the repo root. Outside any repo the directory itself is stored.
4. **Repository** stays the canonical `owner/repo` from `resolveRepositoryName`, taken from the repo root.
5. **Write time only.** Resolution happens when the session record is written. The analytics reader (`aggregator.ts:80-95`, `native-loader.ts`) is unchanged, per `native-loader.ts:601`.
6. **Writers.**
   - In scope, call the resolver: hook SessionStart (`hook.ts:945-958`, replaces its inline detection), `ensure-session.ts` (used by the `codemie-code` and `opencode` plugins), and `BaseAgentAdapter.ts:716-739` (launch defaults, now through the resolver on `process.cwd()`).
   - In scope, `normalizeBranch` only: the Claude transcript branch fields (`claude.metrics-processor.ts:352`, `run-prompts.ts:110`, `claude-code-otlp/transcript/orchestrator.ts:501,667`, `usage-request.ts:146,259`). When the transcript value normalizes to nothing, the session record's resolved branch is used. This is the only place `"HEAD"` is seen in the evidence.
   - Out of scope, no change: codex, opencode metrics processor, pi and copilot-cli-otlp. They take branch from their own metadata or detection (`meta.projectPath`, `meta.branch`, `detectGitBranch`), and no evidence shows them emitting `"HEAD"`. Revisit if a recorded sample shows otherwise.

## Interface

- New repo-root helper in `src/utils/processes.ts`, using `exec()` from `src/utils/exec.ts` and `git rev-parse --show-toplevel`. This uses the same git engine as branch and remote, so worktrees, `.git` files and submodules agree. It returns `undefined` outside a repo or on failure, with `logger.debug`.
- No signature change to `detectGitBranch` / `detectGitRemoteRepo`, which about 10 test files mock.
- Plan notes: memoize per cwd on the hook path; run branch and remote with `git -C <root>` after the root call; compare stored path forms (realpath, casing) so same-repo sessions group; consider ignoring a root equal to the home directory.

## Acceptance criteria

- AC1: A session reporting a `cwd` inside an inner clone stores that clone's repo root as `workingDirectory`.
- AC2: The same record stores the clone's real branch, never `"HEAD"`.
- AC3: The same record's `repository` is the clone's `owner/repo`, not the parent folder path.
- AC4: A session started in a repo subfolder stores the repo root as its project.
- AC5: A detached HEAD stores no branch, and the export shows its existing fallback.
- AC6: With no reported `cwd` that resolves to a repo, behavior equals today's launch-folder behavior, plus the `"HEAD"` handling.
- AC7: `codemie analytics --export json` for a newly recorded session shows the inner repo and its real branch.
- AC8: When the launch folder is itself in a repo, the session total and usage total carry the same repository (unchanged from today). The non-git-parent case is excluded, see Known limitation.

## Non-goals

- No rewriting of historic stored sessions. Old records keep the parent path and `"HEAD"`.
- No re-detection from the filesystem at analytics read time.
- No change to `--project` / `--branch` filter semantics, and no prefix matching on `--project`.
- No change to detached-HEAD behavior.
- No change to the `detectGitBranch` / `detectGitRemoteRepo` signatures.
- Scope is the session record only. The proxy and usage-total repository are not changed.
- A later `cd` to another repo during the session is not followed. Only the first resolving `cwd` counts.
- No tests unless requested separately (AGENTS.md).

## Known limitation

For a launch from a non-git parent, `CODEMIE_REPOSITORY` is fixed at launch (`BaseAgentAdapter.ts:1264-1265`). The usage total can therefore still land under the parent path while the session record shows the clone's `owner/repo`, which splits the two ES repository buckets that `ensure-session.ts:34` wants together. This is accepted and out of scope here.

## Decisions

- Real working directory comes from the agent-reported `cwd` with the launch folder as fallback, over the launch folder only — user
- Literal `"HEAD"` is treated as no branch and re-looked-up from the working directory, over showing Unknown or leaving it — user
- Project is the repo root, over the exact working folder — user
- Repository field stays `owner/repo` via `resolveRepositoryName`, over a path-based value — user
- Resolution at session-record write time, over analytics read time — user
- Historic records are left untouched, over a backfill — user
- One resolver `resolveSessionGitContext` plus `normalizeBranch` called from the writers, over per-writer rules
- Project, repository and branch come from the first resolving `cwd` and are written as one unit, over fields taken from different messages
- Session record only: proxy and usage-total repository left unchanged, over a per-session proxy lookup — user
- The old/new project split (subfolder or parent path before, repo root after) is accepted, with no prefix matching and no follow-up owner — user, answers AR-2
- Repo root found by `git rev-parse --show-toplevel`, over a directory walk

## Assumptions and risks

- Assumption: Claude transcript `cwd` is present on messages (`native-loader.ts:~712` already reads it). Not checked against a live transcript.
- Risk: the origin of `"HEAD"` is unverified. Writers marked out of scope may still emit it.
- Risk: the SessionStart record may be written before any `cwd` is reported. The plan must define the update point.
- Risk: a stray `.git` above the real `cwd` (for example `~/.git`) becomes the project, unless the home directory root is ignored.
- Consequence: existing users see one repo under two project values after upgrade, because the `--project` filter matches exact values.
