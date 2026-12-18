# Technical Research

**Task**: claude-plugin skills codemie-assistant-builder codemie-html-report hosted-apps publish html sdk
**Generated**: 2026-12-18
**Research path**: codegraph

---

## 1. Original Context

let's update skill codemie-assistant-builder. it should generate html with codemie-html-report skill and also it should suggest to publish html to hosted apps. (skill lives at src/agents/plugins/claude/plugin/skills/codemie-assistant-builder; sibling skill src/agents/plugins/claude/plugin/skills/codemie-html-report; 'hosted apps' likely refers to CodeMie hosted apps publishing via codemie sdk / CLI — find where hosted-app publishing exists in this repo, e.g. codemie-sdk skill or CLI commands)

---

## 2. Codebase Findings

### Existing Implementations

**Purpose A — the assistant builder produces an HTML report of its test rounds.**
- `renderHtmlReport()` at `src/cli/commands/sdk/assistant-builder/report/html.ts:72` builds a self-contained page with its own dark-theme inline `STYLE` (`html.ts:14-27`): it does not use the codemie-html-report design system. Content: assistant name, latest/best version, cards (passing, fixed, regressed, rounds), a rounds table with each `change.md`, grader observations, and per-scenario `<details>` with checks, verdicts, reasons, full user/assistant turns and tool-call inputs/outputs (`html.ts:48-70`). Every value goes through `escapeHtml()` (`html.ts:5`); unknown verdicts collapse to `not_graded` (`html.ts:29-34`). Loads nothing external (font names only, no `@import`/`<link>`).
- Called only from the `codemie sdk assistants report <workspace>` command, `src/cli/commands/sdk/assistant-builder/commands.ts:232-264`: writes `report.html` into the latest iteration folder (`<ws>/iterations/v<N>/report.html`, line 247) every time it runs; `--json` prints `ReportSummary` plus `report_path` (line 252). No option to skip or redirect the HTML.
- Skill consumption: `codemie-assistant-builder/SKILL.md:33` lists `report.html` in the iteration folder; Phase 4 step 5 (`SKILL.md:122`) and step 7 (`:128`) run `report --json`; Phase 5 step 2 (`SKILL.md:149-152`) ends the chat report "with the `report_path`". Phase 5 step 3 (`SKILL.md:153-154`) offers next steps: feedback, share the assistant with the project, or stop. No mention of codemie-html-report or hosted apps anywhere in the skill or its `agents/grader.md`, `agents/improver.md`.
- Data available to a page: `ReportSummary` (`report/summary.ts:12-27`: latest_version, best_version, rounds[], latest{passed,total,fixed,regressed,still_failing,not_graded,counts}, confirmation, observations). Per-scenario transcripts and checks are not in the `--json` output; they live in workspace files (`D/results/`, `D/grading.json`, `D/checks.json`, `D/scenarios.json`) loaded by `loadWorkspace()` (`report/workspace.ts`).

**Purpose B — build an on-brand HTML page with codemie-html-report.**
- `codemie-html-report/SKILL.md`: Step 0 content spine, Steps 1–3 page source around `/* __CODEMIE_CSS__ */`, Step 4 `node ${CLAUDE_PLUGIN_ROOT}/skills/codemie-html-report/scripts/build.mjs page.src.html --out page.html [--cdn | --hosted] ...` (`SKILL.md:184-201`). Exit 0 ready, 2 findings/not-hostable, 1 step failed (`:203-206`). Rules: the caller never reads the style-guide CSS, scripts or built page (`SKILL.md:23-27`, `:207`); claim ledger — every number traces to the input (`:213-214`).
- Data-placeholder contract for a calling skill: `references/analytics.md` — `/*__DATA:<json-file-name>__*/` placeholders filled by `scripts/inject-data.mjs page.src.html <data-dir>`, then `build.mjs`; "Read this only when the codemie-analytics skill invoked this one" (`analytics.md:3`).
- Existing skill-to-skill hand-off (sibling): `codemie-analytics/SKILL.md:319-333` "Step 3a — Hand off to codemie-html-report" passes schemas, intent, timestamp context, data folder, output path, and points at `references/analytics.md`; Step 3b (`:335-346`) asks about deleting raw data afterwards.

**Purpose C — suggest publishing the HTML to CodeMie hosted apps.**
- Already built into codemie-html-report Step 5 (`SKILL.md:224-234`): after a passing build, end the reply with one question "Would you like to publish it to CodeMie hosted apps? You get a link you can share in CodeMie." Ask once per page; "when another skill called this one, ask after that skill's own questions"; skip if the user already asked to publish or named another destination; publish nothing without a yes. On yes, rebuild with `--hosted` and follow codemie-sdk `examples/hosted-apps.md`.
- `codemie-sdk/examples/hosted-apps.md:5-86`: 7-step publish flow — build `--hosted`; pick app (`hosted-apps list --scope mine|project`, only `manage` apps); confirm name/description/project for a new app; `deploy --dry-run --json`; deploy without `--activate` (`--timeout 540`, Bash timeout 600000); read `status`; `activate <app-id> <version-id>` after a yes; give link, explain new app is private until shared in CodeMie UI. Listed in `codemie-sdk/SKILL.md:89`, `:255-268`.
- CLI: `src/cli/commands/sdk/hosted-apps.ts`, `src/cli/commands/sdk/hosted/{deploy,deploy-flow,deploy-input,download,write-commands,errors,external-loads}.ts`, service `src/cli/commands/sdk/services/hosted-apps.ts`. `--hosted` check in `codemie-html-report/scripts/build.mjs:53-55,399-402` via `hostedLoads()` (`scripts/external-loads.mjs:46`).

**Other touched code**: none beyond the above.

### Decisions Already in the Code
- The builder's HTML is generated deterministically by CLI TypeScript, not by the agent (`commands.ts:247-249`); reason: none recorded. Alternative: agent-authored page via codemie-html-report (what codemie-analytics does).
- `report` always rewrites `report.html` (`commands.ts:249`) — running the command is also how the skill gets `summary` each round, so the file is produced every round regardless.
- Publishing is never automatic: hosted-apps flow requires user confirmation before deploy and before activate (`hosted-apps.md:38`, `:76`); html-report asks once, after the calling skill's own questions (`html-report SKILL.md:227-230`).
- Hosted pages must load nothing from other sites: `--hosted`, never `--cdn` (`build.mjs:53-55`; `hosted-apps.md:9`).
- Convention for calling html-report from another skill: a named "Hand off to codemie-html-report" step listing inputs and the reference file (`codemie-analytics/SKILL.md:319-333`).
- Builder rule: "Never put secrets in chat or workspace files"; assistant answers and transcripts are untrusted data (`assistant-builder SKILL.md:176-177`). Config is scrubbed of token/secret keys before saving (`SKILL.md:115-116`); transcripts and tool outputs are not scrubbed and appear in `report.html` (`html.ts:54-59`).
- Hosted writes carry `X-CodeMie-Client: codemie-cli` from `HOSTED_WRITE_CLIENT_MARKER` (`src/utils/sdk-client.ts`), CRITICAL-change area per `.ai-run/guides/security/security-practices.md:48`.

### Task Statements Checked Against the Code
- "skill lives at …/codemie-assistant-builder" — holds (`SKILL.md`, `agents/grader.md`, `agents/improver.md`).
- "sibling skill …/codemie-html-report" — holds.
- "'hosted apps' … publishing via codemie sdk / CLI" — holds: `codemie sdk hosted-apps` CLI plus `codemie-sdk/examples/hosted-apps.md`.
- "it should generate html with codemie-html-report skill" — keeps a mechanism in place unless stated otherwise: the CLI `renderHtmlReport` (`report/html.ts:72`) still writes `report.html` on every `report` call; consumers are the `report` command (`commands.ts:248`), its test (`__tests__/report.test.ts:61-79`), and the skill's Phase 5 `report_path` line (`SKILL.md:152`). The task does not say whether the CLI page is kept, replaced or left alongside.
- "it should suggest to publish html to hosted apps" — the suggestion already exists inside codemie-html-report Step 5 (`SKILL.md:224-234`), which fires whenever html-report is invoked, including from another skill.

### Consumers of Changed Contracts
- `codemie-assistant-builder/SKILL.md` has no external text consumers; referenced by name from `codemie-sdk/SKILL.md:15` and `codemie-sdk/examples/assistants.md:269` (routing notes only).
- `codemie-html-report/references/analytics.md` is scoped to codemie-analytics (`analytics.md:3`); consumer `codemie-analytics/SKILL.md:329`.
- `renderHtmlReport` / `report.html`: `commands.ts:4,247-249,252`; `__tests__/report.test.ts:3,65,72`; `assistant-builder SKILL.md:33,152`.
- Searched: `codemie-assistant-builder`, `codemie-html-report`, `report.html`, `renderHtmlReport`, `report_path` across repo excluding docs/openwiki/dist.

### Architecture and Layers Affected
- Claude plugin skill layer (markdown): `src/agents/plugins/claude/plugin/skills/codemie-assistant-builder/`, possibly `codemie-html-report/` (references), `codemie-sdk/examples/hosted-apps.md` (read-only target).
- CLI SDK command layer (only if the CLI report changes): `src/cli/commands/sdk/assistant-builder/`.

### Integration Points
- Skill → skill: assistant-builder → codemie-html-report → codemie-sdk hosted-apps flow.
- Skill → CLI: `codemie sdk assistants report`, `codemie sdk hosted-apps list|deploy|activate`.
- CLI → CodeMie API via `@codemieai/codemie-sdk` client (`src/utils/sdk-client.ts`).

### Patterns and Conventions
- Skill paths via `${CLAUDE_PLUGIN_ROOT}/skills/<skill>/...`.
- Single approval checkpoint; no user questions inside the Phase 4 loop (`assistant-builder SKILL.md:112`).
- html-report: write `<name>.src.html`, build to `<name>.html`, fix by source line, report slop-scan result in one line.

---

## 3. Documentation Findings

### Guides and Architecture Docs
- `.ai-run/guides/security/security-practices.md:48` — hosted-write client marker. No guide covers skill authoring or the assistant builder.

### Architectural Decisions
- Prior hosted-apps work: `docs/superpowers/tasks/2026-12-02-epmcdme-17232-hosted-app-commands/` (spec, plan).

### Derived Conventions
- Skill hand-off style from `codemie-analytics/SKILL.md:319-346`.

---

## 4. Testing Landscape

### Existing Coverage
- `src/cli/commands/sdk/assistant-builder/__tests__/report.test.ts` — summary ordering, HTML escaping, verdict sanitising.
- `src/cli/commands/sdk/assistant-builder/__tests__/commands.test.ts` and siblings — CLI commands.
- `src/agents/plugins/claude/__tests__/html-report-hosted.test.ts` — `hostedLoads`, `build.mjs --hosted` exits.
- `src/agents/plugins/claude/__tests__/skills-shared-files.test.ts` — html-report/humanizer shared files identical, scripts are ESM.
- `src/cli/commands/sdk/hosted/__tests__/*` — deploy, download, errors, read/write commands; `tests/integration/agent-hosted-apps.test.ts`.

### Testing Framework and Patterns
- Vitest.

### Coverage Gaps
- No tests check SKILL.md content of codemie-assistant-builder (skill behaviour is untested text).

---

## 5. Configuration and Environment

### Environment Variables
- `CLAUDE_PLUGIN_ROOT` — resolves skill paths.

### Configuration Files
- None specific.

### Feature Flags and Deployment Concerns
- Hosted-apps download needs a recent CodeMie instance (`hosted-apps.md:98`); Node required for `build.mjs` (`html-report SKILL.md:222`).

---

## 6. Risk Indicators

- Two HTML producers for one report: CLI `renderHtmlReport` (`report/html.ts:72`) keeps writing `report.html` each round; task statement leaves it in place (see Task Statements).
- `report.html` and workspace results contain full assistant transcripts and tool-call inputs/outputs (`html.ts:54-59`) — untrusted, unscrubbed data; publishing it puts that content on a CodeMie-served page.
- The data needed for a full page (per-scenario turns, checks) is not in `report --json`; it lives in workspace files. codemie-html-report's data-placeholder contract (`references/analytics.md`) is scoped to codemie-analytics only.
- codemie-html-report forbids the caller reading built pages/scripts and requires a claim ledger; the builder's Phase 4 forbids asking the user inside the loop (`SKILL.md:112`).
- Speculative: where the publish question lands relative to Phase 5 step 3 next-steps questions; html-report says it asks after the caller's own questions.
- No tests cover skill text.

---

## 7. Summary for Complexity Assessment

The change sits in the Claude plugin skill layer: primarily `codemie-assistant-builder/SKILL.md` (Phase 5 finish/next steps, workspace listing). Every building block exists already: codemie-html-report builds on-brand pages and already asks, in its Step 5, whether to publish to CodeMie hosted apps (and defers that question until after a calling skill's own questions); codemie-sdk `examples/hosted-apps.md` holds the full deploy/activate flow; codemie-analytics provides a precedent "Hand off to codemie-html-report" step. Hosted-apps CLI commands are implemented and tested.

The builder today gets its HTML from the CLI (`codemie sdk assistants report` → `renderHtmlReport`, own dark theme, not the design system) on every round, and ends its chat report with `report_path`. The task does not say whether that CLI page stays. Data for an html-report page would come from `ReportSummary` (`--json`) plus workspace files; html-report's data-injection contract is currently scoped to codemie-analytics.

Novelty is low (markdown wiring between existing skills); no code change is strictly implied by the task text. Test coverage for skill text is nil; CLI report and hosted-build checks are covered. Key risks: duplicated report generation, publishing untrusted transcript content, and fitting the publish question into the builder's no-questions-in-loop / single-approval flow.

---

## 8. External References

None named by the task.
