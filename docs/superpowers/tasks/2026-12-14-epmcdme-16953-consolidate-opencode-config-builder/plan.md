# EPMCDME-16953 Shared OpenCode config builder - Implementation Plan

**Goal:** One shared builder in `src/agents/core/` used by opencode, opencode-acp and codemie-code, with each agent's output byte-identical to the post-16949 baseline.

**Conventions:** Commit per task using the repository's existing convention. `@/` alias, `.js` extensions, logger not console. The story explicitly requests tests, which overrides the "tests only on request" rule. Spec: `spec.md`. Research: `technical-analysis.md`.

**Gating note:** The AC6 override finding (user top-level `subagent_depth` overridden by CLI-sent `experimental.subagent_depth`, see `ac6-requester-comment.md`) awaits the requester. It gates plan approval, not the refactor. Options 2 and 3 change output and belong to a separate ticket. Snapshots stay frozen to the post-16949 baseline until then. The follow-up ticket for unexplained divergences should be filed before approval (arch review AR-1); its id replaces "TBD" in T4-T6.

## Coverage

| AC | Task |
|---|---|
| AC1 one builder + depth helper | T4, T5 |
| AC2 divergences as options, documented | T4, T5, T6 |
| AC3 pinned baseline (base URL, hooks, inline/file) | T1, T2, T3 |
| AC4 existing tests pass | T4, T5 |
| AC5 depth investigation | T9 |
| AC6 no 1.x depth setting, requester gate | T9 (records), header note |
| AC7 docs 1.2.10 | T6 |
| AC8 comment at pin | T7 |
| AC9 positive discovery test | T8 |

Negative constraints honored: no output change (T1-T3 frozen, T4/T5 must not edit snapshots); no 1.x-specific CLI depth (no task adds one; T9 is documentation only); no `"//"` key in package.json (T7 uses the constant); no tripwire (T7); no SDLC Factory or user-config edits (none); core builder imports nothing from `plugins/` (T4).

## Tasks

### T1 - Characterization: shared skeleton (both agents)
Files: create `src/agents/core/__tests__/opencode-config-baseline.shared.test.ts`.
Run unmodified `beforeRun` of opencode, ACP and codemie-code (mock `fetchDynamicModelConfigs`, binary and plugin resolution, tmp HOME, dynamic imports after setup per testing-patterns) and snapshot the shared parts: `experimental` block, `OPENCODE_DISABLE_SHARE`, no-base-URL inline-only output, inline vs over-32 KiB file channel (`OPENCODE_CONFIG` temp file plus inline remainder). Failure messages name the follow-up ticket.
Test-first: no — characterization of unmodified code; must pass on first run and is committed before any refactor.

### T2 - Characterization: opencode and ACP specifics
Files: create `src/agents/plugins/opencode/__tests__/opencode-config-baseline.test.ts` (describe.each opencode, acp).
Full-output snapshots of generated config and env (`OPENCODE_HOOKS`, `CODEMIE_OPENCODE_TRANSCRIPT`, `small_model`, `#variant`, plugins, no XDG redirect) across base URL on/off x user hooks on/off x inline/file. Agent-specific cells live only in this file.
Test-first: no — characterization of unmodified code; passes on first run.

### T3 - Characterization: codemie-code specifics
Files: create `src/agents/plugins/__tests__/codemie-code-config-baseline.test.ts`.
Same matrix for `codemie-code.plugin.ts:252-382`: litellm block, `OPENAI_API_KEY`, XDG_DATA_HOME/XDG_CONFIG_HOME ordering on early returns, hooks replace-per-event, plugin-system hook merge, sanitizer plugin.
Test-first: no — characterization of unmodified code; passes on first run.

### T4 - Shared builder, migrate opencode/ACP
Files: create `src/agents/core/opencode-config-builder.ts` plus `__tests__/opencode-config-builder.test.ts`; modify `opencode.plugin.ts:326-482`.
Builder takes a per-agent profile object (data: provider set and ids, plugin URLs, hook map and merge function, ordered env phases before/after the base-URL check, each divergence tagged `intentional` or `unexplained` with the follow-up id), builds the generated config and calls `applyOpenCodeSessionConfig`; it holds no depth logic and imports nothing from `plugins/`. Captured XDG state (`capturedUserXdgConfigHome`, `USER_XDG_DATA_HOME`) stays where it is. Replace the inline literal with a profile plus builder call. T1/T2 snapshots must not change.
Test-first: yes — builder unit test fails first (module missing): given a minimal profile it returns the expected config and calls `applyOpenCodeSessionConfig` once.

### T5 - Migrate codemie-code
Files: modify `codemie-code.plugin.ts:95-178,252-382`; delete `buildOpenCodeConfig`.
Supply a codemie-code profile (resolved-binary hook command, replace merge, litellm, XDG phases keeping config-before / data-after early-return order). T1/T3 snapshots and existing `codemie-code*.test.ts`, `codemie-code-session-depth.test.ts` stay green unchanged.
Test-first: yes — extend the builder test with a codemie-code profile case asserting phase order (XDG_CONFIG_HOME set before the no-base-URL return, XDG_DATA_HOME not set); fails until the phase support is wired.

### T6 - Docs and AC7
Files: `docs/AGENTS.md` (OpenCode section ~496-615).
Add the divergence table from the spec (intentional vs unexplained, follow-up id, append-vs-replace listed once), the retained no-base-URL behavior per agent, and the AC7 statement: the whitelabel build is reported as OpenCode 1.2.10 per the ticket (no in-repo source), has no depth key, is below the SDLC Factory plugin's supported version, and CLI config cannot give it a working depth.
Test-first: no — documentation.

### T7 - AC8 comment
Files: `codemie-code.plugin.ts:39`.
Short comment above `CODEMIE_CODE_SUPPORTED_VERSION`: a move to an OpenCode 2 base is the trigger to recheck the depth key, hooks-plugin API, reasoning sanitizer and storage paths; see EPMCDME-16953 and EPMCDME-15657.
Test-first: no — comment only.

### T8 - AC9 positive discovery test
Files: `src/agents/plugins/opencode/__tests__/opencode.locate-transcript.test.ts` near lines 74-100.
Confirm which case is the existing negative one, then add a positive codemie-code case (session under `<storageBase>/opencode/storage` is found) exercised with the shared builder's env in place.
Test-first: yes — new test asserts the codemie-code session is located using env produced by the shared builder; fails if the builder changed `XDG_DATA_HOME` handling.

### T9 - AC5 investigation (documentation)
Files: create `docs/superpowers/tasks/2026-12-14-epmcdme-16953-consolidate-opencode-config-builder/depth-investigation.md`; link from `docs/AGENTS.md`.
Against a real OpenCode >= 1.18.2 (install or source) record, each with version tag: runtime depth key; config precedence; behavior for values below 2; treatment of CLI-sent `experimental.subagent_depth`; whether the SDLC Factory plugin's raise is defeated or only the user's value overridden; the version of the assignee repro. Where no build is obtainable, record an explicit blocker; answers remain "unverified" until run. If 1.x rejects the key or it defeats the raise, report back to the requester (AC6); do not add a 1.x setting.
Test-first: no — investigation record.
