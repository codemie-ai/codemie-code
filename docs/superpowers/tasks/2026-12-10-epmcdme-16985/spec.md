# EPMCDME-16985 - Analytics export: session project/branch from the session's own repo

## Problem

`codemie analytics --last <window> --export json` over sessions that worked inside a git clone nested in a non-git parent folder can report `project` = the parent path and `branch` = the literal "HEAD". The export readers copy transcript `cwd` and `gitBranch` verbatim: `native-loader.ts:713-714`, `otel-loader.ts:406-425` (`lookupTranscriptCwd`), `otel-loader.ts:494`, `otel-loader.ts:524-536`. Nothing in `src/cli/commands/analytics` filters "HEAD" or consults git. `detectGitBranch` (`src/utils/processes.ts:812-846`) never returns "HEAD", so the literal enters only through transcript or hook data (producer unverified, see Assumptions).

## Approach

Reader-side only, in the native and OTEL analytics loaders.

1. **cwd rule.** Resolve the session cwd first. The loaders currently take the first transcript cwd (`native-loader.ts:713`; OTEL first line with a cwd or branch, `otel-loader.ts:422`, then the plugin map from `claude.session.start`). New rule: among the cwds the session carries (transcript messages, then plugin map), use the latest one that lies inside a git repo (git discovers the repo by walking up); if none does, keep today's first cwd. That cwd is the `project`.
2. **Branch rule.** Collect recorded branches, dropping empty and literal "HEAD" values before any modal or merge step, so real names are never discarded. If a usable recorded branch remains, use it unchanged and run no git probe. Otherwise derive the branch with `detectGitBranch` from the same cwd chosen in step 1 (never from a different source's cwd); if that yields nothing the branch is "Unknown".
3. **Placement.** Apply the rules once per session at two points: in `buildNativeRawSession` (`native-loader.ts:420`, the single consumer of the native modal; its codex, pi and agy callers at ~499, 648, 675 inherit it) and where `cwdLookup` and `pluginCwdMap` are merged in the OTEL loader (~`otel-loader.ts:604`), not at each read site.
4. **Async probe.** `detectGitBranch` is async while the builders are sync. Resolution is therefore one async step per session in each loader's async entry (`loadOtelSessions`, the native load loop); the resolved cwd and branch are passed into the sync builders, whose signatures stay otherwise unchanged. Probes are memoised per cwd for one export run (including an undefined result) and run with a concurrency cap of 4-8.
5. **Home of the rule.** A helper next to `detectGitBranch` in `src/utils` (for example `normalizeBranch(recorded, cwd)`), used by both loaders. The "Unknown" literal is exported from the aggregator (`aggregator.ts:92`) and reused, not duplicated.

Git calls fail soft (5 s timeout, undefined) per `processes.ts` convention.

## Acceptance criteria

- AC1: A native or OTEL session whose chosen cwd is an inner git repo under a non-git parent exports `project` = the inner repo path and `branch` = that repo's branch, not the parent path.
- AC2: A session whose recorded branch is only the literal "HEAD" (or empty) never exports "HEAD". It exports the branch detected from the session cwd, or "Unknown" if none can be detected (detached HEAD, non-repo, missing path). The detected branch is the repo's branch at export time, not necessarily the one the session ran on (accepted staleness, see Non-goals).
- AC3: A real recorded branch is exported unchanged and triggers no git probe, including when "HEAD" is the most frequent recorded value and a real name also appears.
- AC4: The same behaviour holds in `native-loader.ts` (including codex, pi and agy callers via `buildNativeRawSession`) and in both OTEL branch sources (transcript lookup and `claude.session.start`), with project and branch always derived from the same cwd.
- AC5: Git errors or a non-existent cwd do not fail the export; the branch becomes "Unknown".
- AC6: When the first recorded cwd is the non-git parent and a later cwd is the inner repo, `project` is the inner repo and the branch comes from it.
- AC7: Each distinct cwd is probed at most once per export run, and concurrent probes never exceed the cap.
- AC8: Managed-session export (`data-loader.ts`, aggregator) behaviour is unchanged.

## Non-goals

- No change to `BaseAgentAdapter.ts` launch-time capture, `CODEMIE_REPOSITORY` / `CODEMIE_GIT_BRANCH`, or `ensure-session.ts` (the env-wins rule stays).
- No change to `hook.ts`, OTLP `resolveRepoFields`, or Desktop and Cowork paths. The OTLP override path (`OtlpAgentAdapter.ts:636-660`) is deliberately left unchanged, so "HEAD" can still be stored upstream; only the local export normalises it.
- No change to `detectGitBranch` / `detectGitRemoteRepo` semantics; no use of `resolveProjectRoot`.
- No rewrite of already-stored session files.
- No verification of PR #933 or GitHub issue #648.
- Known limitation: managed sessions launched via `BaseAgentAdapter` from a non-git parent keep the parent path in the stored `workingDirectory` when no transcript exists. This is the ticket's reported root cause on the launch path; it is a separate follow-up ticket (launch-time capture in `BaseAgentAdapter` and `ensure-session`), and this ticket may proceed with it open.
- Known limitation: branch staleness is accepted. A session recorded as "HEAD" gets the repo's current branch at export time, so branch-filtered exports of old sessions can attribute them to a since-switched branch and a later run can differ.

## Decisions

- Reader-side fix in the analytics loaders over a writer-side fix at launch or session creation — user, answers Q1
- Keep the env-wins rule in `ensure-session.ts` over re-detecting per session cwd — user, answers Q2
- Literal "HEAD" treated as unknown, then detect from the session cwd, else "Unknown", over showing it or dropping the session — user, answers Q3
- Apply the normalisation in both `native-loader.ts` and `otel-loader.ts`, covering all branch sources — user
- Accept export-time branch staleness over probing only recent sessions — user, answers AR-4
- Reader-side scope confirmed, managed-session launch path left to a separate follow-up ticket over fixing it here — user, answers AR-6
- Apply the rule once per session at `buildNativeRawSession` and the OTEL merge point over per-read-site normalisation
- Latest cwd inside a git repo, else first cwd, over the first cwd only
- One async resolution step per session with per-cwd memoisation and a concurrency cap over per-delta probes
- Helper in `src/utils` beside `detectGitBranch` over a helper inside `analytics/`
- Reuse `detectGitBranch` on the session cwd over a new `.git` walk-up helper

## Assumptions

- Which cwd a real Claude Code transcript carries when the agent is launched in a non-git parent and then works in an inner clone is not verified (no recorded transcript in reach). The cwd rule and AC6 are written to hold whether the first or a later cwd is the inner repo; if every recorded cwd is the parent, the export still shows the parent (same limitation family as the managed case).
- The producer of "HEAD" (transcript or hook payload) is unconfirmed; the fix is source-agnostic.
- Whether codex, pi and agy readers can carry "HEAD" is unverified; they are covered because they share `buildNativeRawSession`.
- PR #933 is not in local history; main contains no fix for this scenario (technical analysis section 2).
- No existing tests cover nested clones or a literal "HEAD" in the loaders (analysis section 4).
