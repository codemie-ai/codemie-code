# EPMCDME-16985: Analytics project/branch from the session's actual git repo

## Problem

`codemie analytics --export json` shows `project` = a non-git parent folder path and `branch` = "HEAD" for sessions that ran in an inner git clone. Per the technical analysis:

- The session record's `workingDirectory` (the analytics `project`) is the launch `process.cwd()` (`ensure-session.ts:31`). The analytics loaders take it, or the transcript cwd, as is (`otel-loader.ts:406-422,524,532-536`; `native-loader.ts:431,454,495-498`).
- The loaders and the Claude pass-through points copy `gitBranch` unvalidated (`otel-loader.ts:422,494`, `native-loader.ts:684`, `claude.metrics-processor.ts:352`, `claude-code-otlp/transcript/orchestrator.ts:500,666`, `usage-request.ts:146,259`). CodeMie's own `detectGitBranch` never returns "HEAD" (`processes.ts:804-829`). The origin of the literal is **unverified**; it is agent-supplied data and the spec does not attribute it to any agent.

## Scope

Read-side only, plus a write-side "HEAD" guard at the Claude pass-through points. The launch side (`BaseAgentAdapter.ts`, `ensure-session.ts`), the `CODEMIE_REPOSITORY` / `CODEMIE_GIT_BRANCH` contract and the proxy are not touched.

## Behavior

**Effective directory** of a session or delta, first valid source wins: (1) the agent-reported cwd (transcript `cwd`, OTel event `cwd`, native metadata or message cwd), (2) the session record's `workingDirectory`, (3) the launch directory. A source is valid only if it is an absolute path to an existing directory. An invalid source is skipped, with no walk. If none is valid, the recorded values are exported unchanged. Transcript and event files are the user's own local data, and their cwd is validated this way before it is used as a git working directory.

**Project:**
- Source (1): walk up from the effective directory to the nearest `.git` (file or directory), using `resolveProjectRoot` (`src/utils/project-root.ts:12`), extended with an optional stop bound. The walk never takes a `.git` above the bound. The bound is the recorded `workingDirectory` when the effective directory is under it, otherwise the user's home directory (a repo rooted at home is ignored). If no `.git` is found within the bound, `project` is the effective directory itself.
- Sources (2) and (3): used as recorded, with no walk. This keeps a non-git parent that sits under an unrelated ancestor repo from being grouped under that ancestor.

**Branch:** a recorded branch equal to "HEAD" (exact match) counts as no branch. Then, if the effective directory is inside a repo within the bound, the branch is `detectGitBranch(effective directory)` (`processes.ts:812`), else empty. A real recorded branch is kept. The branch comes from the same source record as the directory it is paired with. A branch without a cwd in its record uses the session's directory.

**Resolver contract:**
- One module in `src/utils` holds the validation, bounded root lookup, branch lookup and the "HEAD" predicate. The Claude processors under `agents/plugins` import it from there, since they cannot import from `cli/commands`.
- Both loaders build sessions synchronously, and `detectGitBranch` is async with a 5 s timeout. So an async pre-pass first collects the distinct effective directories, resolves root and branch for each with bounded concurrency and a cache that includes failures, and passes the resulting map to the existing synchronous builders. The builders' signatures stay synchronous.
- Granularity: `project` is resolved per session from the session's directory. `branch` is resolved per delta from that delta's directory when known (`data-loader.ts:375-421` filters per delta). Git failure or timeout falls back to the recorded value and never fails the export.

**Write-side guard:** the Claude pass-through points above store "HEAD" as empty, using the same predicate from the shared module.

## Acceptance criteria

- AC1: A session with a valid transcript cwd inside repo R, exported from a non-git parent folder, shows `project` = R's root.
- AC2: A session with no agent-reported cwd, whose recorded `workingDirectory` is a non-git parent folder under an ancestor repo, keeps the parent path as `project`.
- AC3: A recorded branch "HEAD" exports as the real branch of the effective directory's repo when one exists, else empty. "HEAD" never appears in `branch`.
- AC4: An agent-reported directory in a subfolder, worktree or submodule (`.git` as a file) of a repo resolves to the repo root. A `.git` above the stop bound is ignored.
- AC5: Export does not modify stored session files or transcripts.
- AC6: An agent-reported cwd that is relative, missing or not a directory is skipped, and the next source or the recorded values are used. Nothing is thrown.
- AC7: The project and branch filters match on the resolved values.
- AC8: A git failure or timeout during export falls back to recorded values and the export completes. Each distinct directory costs at most one lookup per run.
- AC9: Newly stored Claude `gitBranch` is never "HEAD".

## Non-goals

- Any change to the launch side (`BaseAgentAdapter`, `ensure-session`), the `CODEMIE_REPOSITORY` / `CODEMIE_GIT_BRANCH` contract, or the proxy.
- Rewriting or migrating stored sessions.
- Changing `detectGitBranch` / `detectGitRemoteRepo` semantics or the EPMCDME-16530 detached-HEAD rule.
- Tracking agent cwd changes beyond what the agent's own transcript or events report.
- Establishing which agent emits "HEAD".
- Changing the hook, desktop and Cowork paths.

## Decisions

- Agent-reported directory first, then recorded, then launch directory, over a launch-directory walk-up only — user
- Project is the repo root over the exact subfolder — user
- "HEAD" treated as no branch with a real-branch lookup, over leaving it out of scope — user
- Existing sessions re-resolved at export time over fixing only new sessions or migrating — user
- Read-side only, launch-side change dropped, over keeping a launch-side walk-up — user
- Walk only from an agent-reported directory, bounded by the recorded directory or home, over walking from every source: it stops an ancestor repo from swallowing a non-git parent
- Extend `resolveProjectRoot` with an optional stop bound over a new walk-up helper
- Skip invalid directories instead of walking from them, over trusting file-supplied paths
- Async pre-pass with a cache, and synchronous builders kept, over making the loaders async
- Project per session and branch per delta, over one resolution per session
- Resolver and "HEAD" predicate in `src/utils`, over copies per loader
- Sanitise "HEAD" at the Claude pass-through points as well as on the read side, over read side only. This is a cheap guard, not a claim about the literal's origin.

## Open risks

- The origin of "HEAD" is unconfirmed (no transcript sample). The write-side guard covers Claude points only; the read side covers every agent at export.
- The real-branch lookup returns the branch checked out now, which may differ from the branch of an old session.
- `native-loader.ts` and `data-loader.ts` shapes were not read in detail; the pre-pass must fit their entry points.
- `metrics-api-client.ts:556` (`session.gitBranch || detectGitBranch(...)`) may need the same predicate.
- Distinct directories per export on a large session store are unmeasured; the bounded concurrency and 5 s timeout cap the cost.
- `resolveProjectRoot` has no tests beside it.
