# Technical Research

**Task**: setup analytics prompt-reduction privacy
**Generated**: 2026-12-15T13:51:09Z
**Research path**: filesystem

---

## 1. Original Context

[CLI Analytics][setup] With prompt reduction on for all projects, the "Analytics privacy" step shows the current project as "off" and does not say the global setting applies.

Precondition: codemie-code main cabe67b2 (0.17.8, includes PR #898). Prompt reduction is on for all projects; the current project has no analytics.promptReduction of its own. Found while testing EPMCDME-17748 (case S-06, AC2).
Description: Reduction is on for a project if it is on globally or in the project itself. The "Analytics privacy" step of `codemie setup` shows the two settings side by side and does not explain how they combine, so a project covered by the global setting is shown as "off".
Steps: 1. Run `codemie setup`, choose "On for all projects" in the "Analytics privacy" step. 2. In a project with no reduction setting of its own (p1), run `codemie setup` again and go to the same step. 3. Read the "Current" line and the choices.
Actual:
  Current: on for all projects · this project (p1) off
  ? Hide prompts in analytics?
  ❯ Keep on for all projects / Off / On for this project only (p1)
Nothing on the screen says the global setting applies to this project.
Expected (AC2 of EPMCDME-17748): "Setup does not offer a project-level off while reduction is on globally. It says that the global setting applies." The first part works (no project-level off is offered). The second is missing. For example:
  Current: on for all projects, including this one (p1)
Cause: printCurrentReduction (src/cli/commands/setup.ts:543) prints the project's own flag next to the global state when reduction is on globally.
Impact: Wording only; the project's analytics are still reduced. A developer on a restricted project may read the line as 'this project is not protected' and pick 'On for this project only', which turns reduction off for every other project without a setting.

(Orchestrator-verified: readReductionFlag, src/utils/analytics-reduction-setting.ts:44-56, returns 'off' for a missing project config or missing key; printCurrentReduction then prints "this project (p1) off". Focus: every place that prints/documents the "Current:" line, semantics of a project flag 'on' kept after a later global switch-off (comment at setup.ts:545), the projectIsGlobal case, existing tests for runAnalyticsReductionStep.)

---

## 2. Codebase Findings

### Existing Implementations

Purpose A: the developer sees, in `codemie setup`, how reduction applies to this project.
- `src/cli/commands/setup.ts:543-556` `printCurrentReduction(ctx)` — the only code that prints a `Current:` line. Four outputs:
  - globalOn, not projectIsGlobal: `Current: on for all projects · this project (<name>) on|off` (:546-547). The `on|off` is `projectState === 'off' ? 'off' : 'on'`, so `on` and `unreadable` both print `on`. This is the bug line.
  - globalOn, projectIsGlobal: `Current: on for all projects` (no project part).
  - globalOff, projectIsGlobal: `Current: global off`.
  - globalOff, not projectIsGlobal: `Current: global off · this project (<name>) on|off` (:551).
  - Extra dim line when projectIsGlobal (:553-555): "This directory has no project setting of its own (its config is the global one)."
- `src/cli/commands/setup.ts:529-541` `readReductionContext()` builds `ReductionContext` (:493-501): `globalOn = readReductionFlag(globalConfig) !== 'off'` (so an `unreadable` global counts as on), `projectState = readReductionFlag(projectConfig)` (`on|off|unreadable`; a missing file and a missing key are both `off`, `analytics-reduction-setting.ts:46,53`), `projectIsGlobal = resolvePath(projectConfig) === resolvePath(globalConfig)`.
- `src/cli/commands/setup.ts:558-578` `reductionChoices(ctx)` — with globalOn: `Keep on for all projects`, `Off`, and `On for this project only (<name>)` (omitted when projectIsGlobal); default `keep`. With global off: `Off`, `On for all projects`, `On for this project only (<name>)` (omitted when projectIsGlobal); default `off` when `projectState === 'off'` or projectIsGlobal, otherwise `project`.
- `src/cli/commands/setup.ts:625-648` `turnOffReduction` — Off with globalOn writes global `false`; then, if `projectState === 'on'` and not projectIsGlobal, removes the project flag and the opted-in list entry; `unreadable` project warns and keeps it; prints `Still on for: ...` via `printProjectsStillOn` (:433-448).
- `src/cli/commands/setup.ts:593-623` `applyReductionChoice` — `projectOnly`: writes project flag + opted-in entry, then global `false`. `keep`: no write.
- `src/cli/commands/setup.ts:409-410` single call site of `runAnalyticsReductionStep` (exported, :463), after profile save, for all providers.
- Rule that decides "reduction applies to this project": `src/utils/analytics-reduction-setting.ts:69-90` `isReductionOn` — on if global OR any given project dir is on; unreadable counts as on. Documented at `docs/CONFIGURATION.md:326`: "a project cannot switch it off while the global setting is on".

Purpose B: other places that show reduction state (checked for shared wording).
- `src/cli/commands/analytics/sync/reduction-status.ts:17-33` `reductionStatusText()` — text after `Prompt reduction:` in `analytics sync install` (`install-summary.ts:40`) and `sync status` (`status.ts:258`): `on globally (every session is reduced)` / `off globally; on for N projects on this machine` / `off globally` / unreadable variants. Different wording and different code path; does not print "Current:", does not read the project flag. Its text already says every session is reduced when global is on.
- No other `Current: ...` reduction line exists. Repo-wide `Current:` hits are version lines (`utils/cli-updater.ts:254`, `commands/update.ts:212`).

Other touched code: none beyond the above. The README (`README.md:36`) mentions the feature without the Current line.

### Decisions Already in the Code

- Project flag is never written `false`; Off removes the key (`analytics-reduction-setting.ts:116-136`, doc comment: project config is often committed for the whole team). So "off" for a project means "no key", i.e. "no own setting", not an explicit off. The `off` label in the Current line therefore means "no setting of its own".
- Project flag `on` kept after a later global switch-off — comment at `setup.ts:545`: "The project's own flag outlives a later global switch-off, so it is shown here too." Concretely: `Keep` leaves it; `Off` with globalOn removes it (`setup.ts:630-637`) and `projectOnly` writes it and turns global off. Reason for printing it with global on: recorded only in that comment; no ADR.
- With global on the "project-level off" is not offered (`reductionChoices` :560-568); `Off` is global-wide. Recorded as AC2 (story.md:44, spec.md:49).
- `readReductionFlag` collapses missing file / missing key / explicit `false` into `off` (`analytics-reduction-setting.ts:46,49,53,55`); the context has no way to tell "no own setting" from "explicit false" (a hand-edited `false` is possible; the setup never writes it).
- `projectIsGlobal` (run from home or a dir whose config path equals the global one): project part and project-only choice are suppressed, a dim note is printed (:553-555).
- Convention: setup output uses `console.log(chalk.white|dim|green|yellow(...))` with plain text; tests capture `console.log`.

### Task Statements Checked Against the Code

- "Current: on for all projects · this project (p1) off" printed when global on and project has no own setting: holds (`setup.ts:546-547`, `analytics-reduction-setting.ts:46,53`).
- "the first part works (no project-level off is offered)": holds (`setup.ts:560-568`; test `setup-reduction.test.ts:56-64`).
- "The second (says global applies) is missing": holds — no string in `setup.ts` or docs says it; the only mention is the test title at `setup-reduction.test.ts:56` ("says the global setting applies"), whose assertions (:61-62) only check the choices and the prefix `Current: on for all projects`, which the buggy output also satisfies.
- "Cause: printCurrentReduction (setup.ts:543) prints the project's own flag next to the global state": holds.
- "the project's analytics are still reduced" (wording only): holds — `isReductionOn` ORs global and project (`analytics-reduction-setting.ts:69-90`). Choosing `projectOnly` writes the project flag, then global `false` (`setup.ts:608-616`), so other projects without a setting stop being reduced; as the ticket states.
- "Reduction is on for a project if it is on globally or in the project itself": holds (`isReductionOn`; `docs/CONFIGURATION.md:326`).
- Expected example `Current: on for all projects, including this one (p1)`: an example only; no existing text matches it (grep for `including this one`: none).

### Consumers of Changed Contracts

The changed output is the stdout text of `printCurrentReduction`; no exported function signature or file format is involved. Consumers of that text:
- `src/cli/commands/__tests__/setup-reduction.test.ts:62` asserts `toContain('Current: on for all projects')` (substring; still satisfied by any wording that keeps that prefix). In the file, `readReductionFlag` is mocked to return one value for every path (`mockResolvedValue('on')`, :57,67,74,145,157), so global and project are both `on` in every global-on test; no test exercises global on with project `off` (the bug case), nor global on with project `on`, nor `unreadable`.
- Same file :136 asserts `no project setting of its own` (projectIsGlobal note); :100-101 uses `mockResolvedValueOnce` ordering (global read first, project second) — the read order in `readReductionContext` matters to that test.
- `docs/COMMANDS.md:32` says setup "shows ... the current setting for all projects and for this project"; `docs/PROXY-AND-ANALYTICS.md:157-161` describes the step and the choices but not the Current line. Neither quotes it; `docs/PROXY-AND-ANALYTICS.md:160` calls the global-on third choice "Turn off globally, on for the current project only", which differs from the actual label `On for this project only (<project>)` (`setup.ts:559`).
- Historic task docs (`docs/superpowers/tasks/2026-11-24-epmcdme-17748-prompt-reduction/{story,spec,plan}.md`) state `Current: ...` for global and this project (spec AC1/AC2; plan.md:134); not shipped docs.
- `CHANGELOG.md`: no entry for the setup step (grep for prompt reduction/privacy: none). No `openwiki/` or `.ai-run/` mention of prompt reduction.
- Searched: `src tests docs README.md .ai-run openwiki CHANGELOG.md` for `printCurrentReduction|runAnalyticsReductionStep|Current:|on for all projects|On for this project only|Hide prompts in analytics|Analytics privacy|including this one`. Other test touching reduction + setup: `src/cli/commands/__tests__/setup-update-location.test.ts` (project-config write location only; not the Current line).

### Architecture and Layers Affected

- CLI command layer only: `src/cli/commands/setup.ts` (presentation function plus its context type). Settings layer `src/utils/analytics-reduction-setting.ts` is read-only here.

### Integration Points

- `setup.ts` imports `readReductionFlag`, `readOptedInProjects`, write/remove helpers from `@/utils/analytics-reduction-setting.js` (`setup.ts:27`), `resolveProjectRoot`, `getCodemiePath`. No external service involved. The same flag files are read by hooks, proxy, Cowork and `analytics` report (list at `src/agents/core/reduction-decision.ts`, `report/redact.ts`, `cowork-events.ts`); none read the `Current:` text.

### Patterns and Conventions

- `readReductionContext` → pure-ish print function → choices function; `ReductionContext` carries `globalOn`, `projectState`, `projectIsGlobal` (`setup.ts:493-501`).
- Tests: Vitest with `vi.mock` of `analytics-reduction-setting.js` and `inquirer`, capture of `console.log` into `out`.

---

## 3. Documentation Findings

### Guides and Architecture Docs
- `.ai-run/guides/` exists (testing, development, standards); none covers prompt reduction (no hit for `reduction`). User-facing docs: `docs/CONFIGURATION.md:311-333`, `docs/PROXY-AND-ANALYTICS.md:135-175`, `docs/COMMANDS.md:32`, `README.md:36`.

### Architectural Decisions
- EPMCDME-17748 story/spec/plan under `docs/superpowers/tasks/2026-11-24-epmcdme-17748-prompt-reduction/` (AC1, AC2). No ADR on the project-flag-while-global-on display.
- Decision log `docs/superpowers/tasks/2026-10-26-epmcdme-16394/decisions.jsonl:14` (earlier feature) asked the prompt to say what is on globally when switching to project scope; the same idea (state the scope in the text).

### Derived Conventions
- Setup lines are short plain statements; scope names used on screen: "all projects", "this project (<name>)".

---

## 4. Testing Landscape

### Existing Coverage
- `src/cli/commands/__tests__/setup-reduction.test.ts` — 14 tests of `runAnalyticsReductionStep` (choices per state, writes, ordering, still-on list, home/global project, write failure, protobuf reconnect).
- `src/utils/__tests__/analytics-reduction-setting.test.ts` — readReductionFlag, remove/write flag, opted-in list.

### Testing Framework and Patterns
- Vitest (`npm run test:*` projects `unit`, `cli`, `agent`); module mocks of the settings file; `console.log` spy capturing to a string; tmp-dir plus `CODEMIE_HOME` for the home case (:123-142). Per repo policy tests are written/run only when the user asks.

### Coverage Gaps
- No test for global on + project `off` / `on` / `unreadable` Current line; no test for global off Current lines at all; the title at :56 claims "says the global setting applies" without asserting such text.

---

## 5. Configuration and Environment

### Environment Variables
- `CODEMIE_HOME` (via `getCodemiePath`) relocates the global config; used in the home-dir test.

### Configuration Files
- `~/.codemie/codemie-cli.config.json` (global), `<project>/.codemie/codemie-cli.config.json` (project) — key `analytics.promptReduction`; `~/.codemie/analytics-reduction-projects.json` (opted-in list).

### Feature Flags and Deployment Concerns
- None beyond the setting itself.

---

## 6. Risk Indicators

- The `Current:` text is built from `projectState`, which cannot distinguish "no own setting" from an explicit `false` (`analytics-reduction-setting.ts:46,49,53,55`); the setup never writes `false`, a hand-edited file can.
- A project flag `on` with global on prints `on` and an `unreadable` project config also prints `on` (`setup.ts:546`); wording for these cases is not covered by tests.
- The comment at `setup.ts:545` records an intent (show the project's own flag because it outlives a global switch-off) that the ticket's fix touches; the `Keep`/`Off`/`projectOnly` behaviours depend on `projectState` (`setup.ts:576,630,638`), not on the printed text.
- The existing test at `setup-reduction.test.ts:56` already carries the AC2 claim in its title but does not assert it; its mock returns one value for global and project, so it cannot represent the bug case.
- `docs/PROXY-AND-ANALYTICS.md:160` names the global-on choice differently from the code (`Turn off globally, on for the current project only` vs `On for this project only (<project>)`), adjacent to any doc edit.
- Speculative: the fix is a text change in one function; the `projectIsGlobal` branch and the global-off branch print different wording and may need to stay consistent with whatever new global-on wording is chosen.

---

## 7. Summary for Complexity Assessment

The only code that prints the `Current:` line is `printCurrentReduction` in `src/cli/commands/setup.ts:543-556`, in the CLI command layer. It reads a context built in `readReductionContext`, where a missing project config or key is reported as `off` by `readReductionFlag`. No other command shares the wording: `analytics sync install/status` print a separate `Prompt reduction:` text from `reduction-status.ts` that already says global-on reduces every session. The project-level `on` flag and the `projectIsGlobal` case each have their own output branch; choice logic depends on `projectState`, not on the printed text.

Test posture: `setup-reduction.test.ts` covers `runAnalyticsReductionStep` thoroughly for writes and choices, but its mock returns a single flag value for both global and project, and the one assertion on the `Current:` line is a prefix substring that the current buggy output also satisfies. There is no coverage for global on with a project that is off, on or unreadable, or for the global-off lines. Docs (`CONFIGURATION.md`, `PROXY-AND-ANALYTICS.md`, `COMMANDS.md`) describe the step without quoting the line; one doc phrase (`PROXY-AND-ANALYTICS.md:160`) differs from the real choice label.

Overall the change surface found is one source function, one test file, and optionally three doc passages; there is no schema, config-file or cross-module contract involved, and no external references.

---

## 8. External References

None named by the task. (Ticket cites EPMCDME-17748 AC2; read from the repo copy at `docs/superpowers/tasks/2026-11-24-epmcdme-17748-prompt-reduction/story.md:44` and `spec.md:49`: "Setup does not offer a project-level off while reduction is on globally. It says that the global setting applies.")
