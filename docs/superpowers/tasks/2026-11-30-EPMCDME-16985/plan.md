# EPMCDME-16985 Analytics project/branch from the session's real repo: Implementation Plan

> **For agentic workers:** use superpowers:subagent-driven-development or superpowers:executing-plans, task by task. Steps use checkbox syntax.

**Goal:** Analytics export reports the git repo root as `project` and a real branch (never "HEAD") for sessions that ran in a repo below a non-git launch folder.

**Architecture:** Read-side only. One resolver module in `src/utils` validates directories, finds a bounded repo root and looks up branches. An async pre-pass in each analytics source fills a cache; the synchronous session builders consume it. A write-side "HEAD" guard is added at the Claude pass-through points.

**Tech Stack:** TypeScript ES modules (`.js` import suffix, `@/` alias), Vitest, `detectGitBranch` (`src/utils/processes.ts:812`).

**Spec:** `/var/work/codemie-code/docs/superpowers/tasks/2026-11-30-EPMCDME-16985/spec.md`

Commit per task using the repository's existing convention. Quality gates: the calling flow runs them; in this sandbox only the unit project may be run.

## Acceptance criteria

- AC1: valid transcript cwd inside repo R, exported from a non-git parent: `project` = R's root.
- AC2: no agent cwd and recorded dir is a non-git parent under an ancestor repo: `project` stays the parent path.
- AC3: recorded branch "HEAD" exports as the effective directory's real branch, else empty; "HEAD" never appears in `branch`.
- AC4: subfolder, worktree or submodule (`.git` file) resolves to the repo root; a `.git` above the stop bound is ignored.
- AC5: export modifies no stored session file or transcript.
- AC6: relative, missing or non-directory agent cwd is skipped; next source or recorded values used; nothing thrown.
- AC7: project and branch filters match on resolved values.
- AC8: git failure or timeout falls back to recorded values; export completes; at most one lookup per distinct directory per run.
- AC9: newly stored Claude `gitBranch` is never "HEAD".

## Global Constraints

- Effective directory, first valid wins: agent-reported cwd, recorded `workingDirectory`, launch directory. Valid = absolute path to an existing directory; invalid is skipped without a walk.
- Walk only from an agent-reported directory. Bound = recorded `workingDirectory` when the effective directory is under it, else the home directory (a repo rooted at home is ignored). No `.git` within the bound: `project` = effective directory. Recorded and launch sources are used as recorded.
- "HEAD" (exact match) counts as no branch; a real recorded branch is kept; branch comes from the same record as its directory.
- Git failure or timeout never fails export. Do not touch `BaseAgentAdapter`, `ensure-session`, `CODEMIE_*` env, the proxy, hook/desktop/Cowork paths, or `detectGitBranch` semantics.

## Review Focus

- Non-git parent under a home-level or dotfiles repo: stays the parent (Task 1, 2).
- Transcript cwd deleted or relative: skipped, no throw (Task 2).
- Worktree `.git` file: resolves to its root (Task 1).
- Git timeout on a directory: recorded value kept, looked up once (Task 2).
- Recorded branch "HEAD" with no repo anywhere: exports empty (Task 2, 4).

## Task 1: Bounded repo-root lookup

**Files:** Modify `src/utils/project-root.ts:12-27`; Test `src/utils/__tests__/project-root.test.ts` (new).

**Interfaces:** Produces `resolveProjectRoot(startDir?: string, stopBound?: string): string` (existing behavior unchanged when `stopBound` is absent) and `findRepoRoot(startDir: string, stopBound: string): string | undefined`, which returns undefined when no `.git` exists at or below `stopBound` on the walk, never examining levels above it.

Test-first: yes: tmp-dir test where `<tmp>/.git` exists and `<tmp>/parent/clone/sub` is walked with bound `<tmp>/parent`; expect undefined. Same walk with a `.git` file in `clone` expects `clone`.

- [ ] Write the failing tests: no bound keeps old behavior; bound stops above-bound `.git`; `.git` file (worktree) found; start dir equal to bound is examined.
- [ ] Implement `findRepoRoot` as a walk that checks `startDir` up to and including `stopBound`; have `resolveProjectRoot` delegate when a bound is given. Run `npx vitest run --project unit src/utils/__tests__/project-root.test.ts`; expect PASS.

## Task 2: Shared session git resolver

**Files:** Create `src/utils/session-git-resolver.ts`; Test `src/utils/__tests__/session-git-resolver.test.ts` (new).

**Interfaces:** Consumes `findRepoRoot` (Task 1), `detectGitBranch`. Produces:

```ts
export function isHeadLiteral(branch: string | undefined): boolean;      // exact "HEAD"
export function sanitizeBranch(branch: string | undefined): string | undefined; // HEAD -> undefined
export function validDirectory(p: string | undefined): string | undefined;      // absolute + existing dir
export interface ResolvedDir { project: string; branch?: string }
export class SessionGitResolver {
  constructor(opts?: { concurrency?: number; home?: string });
  prepare(entries: { dir?: string; bound?: string }[]): Promise<void>;
  get(dir: string | undefined, bound?: string): ResolvedDir | undefined;
}
```

`prepare` resolves each distinct (dir, bound) once with bounded concurrency (default 4) and caches failures. `get` is synchronous and returns undefined for an invalid dir or an unprepared key. Bound defaults: the supplied recorded dir when `dir` is under it, else home. No repo in bound: `project` = dir, `branch` undefined.

Test-first: yes: failing tests for AC1, AC2 (resolver is not asked to walk for recorded sources: callers omit it), AC4, AC6, AC8 (mock `detectGitBranch` to reject and to count calls: one call per distinct dir, fallback undefined).

- [ ] Write tests with real tmp dirs and a mocked `detectGitBranch` (dynamic-import mocking per `.ai-run/guides/testing/testing-patterns.md`).
- [ ] Implement the module; use `logger.debug`, no throws. Run its test file; expect PASS.

## Task 3: Write-side HEAD guard (Claude)

**Files:** Modify `src/agents/plugins/claude/session/processors/claude.metrics-processor.ts:352`, `.../run-prompts.ts:110`, `src/agents/plugins/claude-code-otlp/transcript/orchestrator.ts:500,666`, `.../usage-request.ts:146,259`, `src/providers/plugins/sso/session/processors/metrics/metrics-api-client.ts:556`; Test beside `claude.metrics-processor` tests.

**Interfaces:** Consumes `sanitizeBranch` (Task 2), imported from `@/utils/session-git-resolver.js`.

Test-first: yes: processor test feeds a completed message with `gitBranch: 'HEAD'` and expects the delta's `gitBranch` to be empty/undefined (AC9); a real branch is preserved.

- [ ] Write the failing processor test; confirm FAIL.
- [ ] Wrap each pass-through with `sanitizeBranch` (keep each site's existing empty-value convention: `''` in the OTLP transcript files). At `metrics-api-client.ts:556` use `sanitizeBranch(session.gitBranch) || await detectGitBranch(...)`. Run the unit project for the touched tests; expect PASS.

## Task 4: OTel and tracked-session wiring

**Files:** Modify `src/cli/commands/analytics/otel-loader.ts:437,532,559-607`, `sources/otel-source.ts:19`, `sources/sessions-source.ts:11-27`; Test `src/cli/commands/analytics/__tests__/otel-loader.test.ts` and a sessions-source test.

**Interfaces:** Consumes `SessionGitResolver`. Produces `loadOtelSessions` returning a `Promise`; `buildRawSession(..., cwd, projectLabel, resolver?: SessionGitResolver)` and `buildDeltas(events, cwd, resolver?)` stay synchronous.

Test-first: yes: transcript cwd inside a tmp repo with recorded branch "HEAD" yields `workingDirectory` = repo root and `gitBranch` = the checked-out branch (AC1, AC3); a missing transcript cwd falls back to `projectLabel` untouched (AC6).

- [ ] Write failing tests, including a project/branch filter case through `OtelSource` (AC7).
- [ ] In `loadOtelSessions`: make it async, collect agent-reported cwds from `cwdLookup` and `pluginCwdMap`, call `resolver.prepare`, then pass the resolver to the builders; the branch pairs with the same record as the cwd, and a branch with no cwd uses the session's directory. Update `OtelSource` to `await`.
- [ ] In `SessionsSource`: load tracked sessions with the branch filter removed, replace "HEAD" delta branches via `prepare` on the recorded `workingDirectory` (no walk, project unchanged), then apply `loader.sessionMatchesFilter` with the original filter. Run the analytics unit tests; expect PASS.

## Task 5: Native-loader wiring

**Files:** Modify `src/cli/commands/analytics/native-loader.ts:418-485,667-691,862-901`; Test `src/cli/commands/analytics/__tests__/native-loader.test.ts`.

**Interfaces:** Consumes `SessionGitResolver`; `synthesizeRawSession`, `synthesizeCodexRawSession`, `synthesizePiRawSession` keep their sync signatures and gain an optional trailing `resolver?: SessionGitResolver`.

Test-first: yes: a Claude-family parsed session whose first message cwd is a subfolder of a tmp repo and whose `gitBranch` is "HEAD" yields project = repo root, branch = real branch; a nonexistent cwd keeps the recorded cwd.

- [ ] Write failing tests for both cases plus a Codex `projectPath` case.
- [ ] In `loadNativeSessions`: pre-pass over the parsed sessions to collect agent-reported cwds (message cwd, `projectPath`, metadata), `prepare` once, then call the synthesizers with the resolver. Descriptor `projectPath` fallbacks count as recorded values (no walk). Run the unit tests; expect PASS.

## Self-review notes

- Coverage: AC1-4, 6, 8 Task 2; AC3, 7 Tasks 4-5; AC5 holds because nothing writes; AC9 Task 3.
- negative-constraints: launch side, env contract, proxy and hook/desktop/Cowork paths untouched (no task edits them); no stored-session migration (no write in Tasks 4-5); no `detectGitBranch` change (Task 2 only calls it); ancestor-repo swallowing prevented by the bound and by not walking recorded sources (Tasks 1, 2).
- plan_notes: the HEAD guard uses one shared predicate and is Task 3, after the read side (Tasks 1, 2, 4, 5), with `metrics-api-client.ts:556` covered; resolver cases (ancestor repo, deleted dir, worktree, negative caching) are in Tasks 1-2. Tests for `ensure-session` and the adapter block are not planned, because those are out of scope.
