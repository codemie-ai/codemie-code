# EPMCDME-16985 Analytics session project/branch Implementation Plan

**Goal:** Native and OTEL analytics loaders export each session's project and branch from the session's own git repo, and never export the literal "HEAD".

**Architecture:** One async per-session resolver in `src/utils` (cwd rule, then branch rule, memoised and concurrency-capped) is called from each loader's async entry. The resolved cwd and branch are passed into the existing sync builders. Spec: `spec.md` (Approach 1-5, AC1-AC8).

**Conventions:** ES modules, `.js` import suffixes, `@/` alias, `logger.debug` not console. Vitest, real-git temp repos as in `src/utils/__tests__/processes-git-branch.test.ts`. Commit per task using the repository's existing convention. Tests are written test-first but not run locally: CI runs them.

**Not in scope (spec Non-goals):** `BaseAgentAdapter.ts`, `ensure-session.ts`, `hook.ts`, OTLP override, `detectGitBranch` semantics, `resolveProjectRoot`, `data-loader.ts` behaviour (AC8).

---

### Task 1: Session location resolver

**Files:** create `src/utils/session-location.ts`; modify `src/cli/commands/analytics/aggregator.ts:80-92,217-220` (export the `'Unknown'` literal as a constant and reuse it); test `src/utils/__tests__/session-location.test.ts`.

Test-first: yes — a temp non-git parent containing a git clone on branch `feat/x` resolves `{cwd: <clone>, branch: 'feat/x'}` when cwds are `[parent, clone]` and the recorded branches are `['HEAD']`.

- [ ] New symbol, signature:

```ts
export interface ResolvedLocation { cwd: string | undefined; branch: string }
export interface SessionLocationResolver {
  resolve(cwds: string[], recordedBranches: string[]): Promise<ResolvedLocation>;
}
export function createSessionLocationResolver(opts?: { concurrency?: number }): SessionLocationResolver;
```

- [ ] cwd rule: among `cwds` (given in precedence order), pick the latest one inside a git work tree (probe with `git rev-parse --is-inside-work-tree` through the `execAsync` pattern at `src/utils/processes.ts:812-846`, 5 s timeout, fail soft to false); if none, the first cwd.
- [ ] Branch rule: drop empty and `'HEAD'` from `recordedBranches` before any modal step; if any remain, return the most frequent (ties first seen) and run no probe. Else `detectGitBranch(chosenCwd)` from the same cwd; if undefined or no cwd, return the Unknown constant.
- [ ] Memoise both probes per cwd for the resolver's lifetime, caching undefined/false results and in-flight promises. Cap concurrent probes at `opts.concurrency ?? 6` with a small semaphore.
- [ ] Additional cases in the test file: real branch kept with no probe even when `HEAD` is the most frequent value (AC3); detached HEAD, non-repo and missing path give `'Unknown'` without throwing (AC5); each distinct cwd probed once, in-flight never above the cap (AC7, spy on `detectGitBranch`).

### Task 2: Native loader

**Files:** modify `src/cli/commands/analytics/native-loader.ts` (`NativeSessionFacts` 383-391, `buildNativeRawSession` 420, callers 499, 648, 675, 712, `loadNativeSessions` loop 899-947); test `src/cli/commands/analytics/__tests__/native-loader.test.ts`.

Test-first: yes — `loadNativeSessions` over a fake Claude transcript whose first cwd is the non-git parent, a later cwd the inner clone, and `gitBranch` only `HEAD`, exports `workingDirectory` = clone and delta `gitBranch` = the clone's branch.

- [ ] Each `synthesize*RawSession` stays sync and gains an optional trailing `location?: ResolvedLocation` that overrides `facts.cwd` and `facts.branch` inside `buildNativeRawSession` (the single placement point). Without it behaviour is unchanged, so existing sync tests keep passing.
- [ ] Add an exported helper beside `synthesizeRawSession` (694) returning the candidate `{cwds, branches}` for any agent family (claude messages at 713-714, codex `meta.projectPath`/`meta.branch` at 497-501, pi, agy), so the cwd and branch candidates come from one reading of the transcript.
- [ ] In `loadNativeSessions` create one resolver per call, resolve per session just before `synthesizeRawSession` (line 934), and pass the result in. Do not add per-delta probes.
- [ ] Cover codex, pi and agy dispatch with at least one case each (AC4), plus the all-cwds-are-the-parent case that still exports the parent.

### Task 3: OTEL loader

**Files:** modify `src/cli/commands/analytics/otel-loader.ts` (`lookupTranscriptCwd` 410-428, `buildCwdMap` 518-529, `loadOtelSessions` 559-607), `src/cli/commands/analytics/sources/otel-source.ts:18-19`; tests `__tests__/otel-loader.test.ts:279-282`, `__tests__/otel-report.integration.test.ts:19`.

Test-first: yes — with `cwdLookup` returning `{cwd: parent, branch: 'HEAD'}` and the plugin map (`claude.session.start`) carrying `cwd: clone`, the session exports project = clone and branch = clone's branch; with `git_branch` = `HEAD` in both sources it never exports `HEAD`.

- [ ] Make `loadOtelSessions` async. The transcript lookup must expose every cwd and branch it sees in the head (not only the first line at 422), so the cwd rule can pick the latest in-repo one; keep `lookupTranscriptCwd`'s existing return shape for current callers and add a sibling that returns the lists.
- [ ] At the merge point (603-604) gather cwds in order (transcript list, then plugin map) and branches from both sources, resolve once per session through one resolver, and pass `{cwd, branch}` into `buildRawSession`/`buildDeltas` (485, 536). Project and branch always come from the same chosen cwd (AC4).
- [ ] Update `otel-source.ts` to `await` the call and the two existing test call sites to `await`.

### Task 4: Regression pass on unchanged paths

**Files:** test only, `src/cli/commands/analytics/__tests__/data-loader.test.ts` (existing file).

Test-first: no — confirm by one added case that a managed session with `workingDirectory` = non-git parent and delta branch `HEAD` still exports unchanged (AC8, documented known limitation); no source change.

---

## Self-review

- Coverage: AC1/AC6 tasks 1-3; AC2/AC5 task 1; AC3 task 1; AC4 tasks 2-3; AC7 task 1; AC8 task 4.
- negative-constraints: honored. No task edits `BaseAgentAdapter.ts`, `ensure-session.ts`, `hook.ts`, OTLP override, `detectGitBranch`/`detectGitRemoteRepo` or `resolveProjectRoot` (Task 1 adds a new probe module instead of using `resolveProjectRoot`). No rewrite of stored sessions. No PR #933 verification. Task 4 checks managed export is unchanged.
- arch-review `plan_notes`: empty.
