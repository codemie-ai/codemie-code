# Assistant builder: on-brand final report and hosted-app publishing — Spec

**Story**: `story.md` (approved) · **Size**: M (15/36)

## Intent

When a `codemie-assistant-builder` run finishes, the author gets one results-only page in the CodeMie design system. They can publish it as a hosted app and get a stable link per workspace. Untrusted test content stays off that page. Today the run ends with the CLI's off-brand `report.html` (`src/cli/commands/sdk/assistant-builder/report/html.ts:72`, written each round by `commands.ts:247-249`), which holds full transcripts.

## Approaches

- **A, chosen: the CLI extracts the allowed fields.** `codemie sdk assistants report` gets a new option that writes a results-only data file. html-report fills the page from that file by data-placeholder injection (`scripts/inject-data.mjs`), as codemie-analytics does. The allowlist lives in code and has a unit test. Neither the agent nor the page sees transcripts or grading reasons.
- B, rejected: skill text tells the agent to copy only the allowed fields. Nothing enforces it, and the agent would have to read `grading.json` reasons, which breaks builder `SKILL.md:121`.
- C, rejected: a script in the skill folder. It would be a second parser of the workspace format next to `loadWorkspace()` (`report/workspace.ts`).

## Design

1. **CLI.** `codemie sdk assistants report <ws> --name <n> --page-data <dir>` writes `<dir>/builder-results.json` and changes nothing else, so `report.html` and `--json` behave as today. The data comes from the current run. Scenario checks come from the iteration whose version equals `best_version` (the version Phase 5 rolls back to, builder `SKILL.md:147-148`), or from the latest graded iteration when `best_version` is null. This is keyed on `best_version`, not on the version in effect, because a rollback can create a version with no folder; `scenarios_version` names the version the checks belong to. With no graded iteration (a `test_failed` first round), every check reads `not_graded`. Verdicts are the same ones the summary counts (`summary.ts:44`, confirmation rule included). Unknown verdicts become `not_graded` (`html.ts:29-34`). `changes` holds the bullet lines under `## Changes` in each `iterations/v<N>/change.md` with N ≤ `scenarios_version`, up to the next `##` heading; a note in `v<N>` describes the edit that produced N (`SKILL.md:141`), so edits that were rolled back are left out. The file carries no other field. The allowlist is per field: it fixes which fields exist, not what `title`, check `text` and `changes` say; their content is governed by the authoring rules in item 5. New shape:

```ts
interface BuilderResultsPage {
  assistant_name: string;
  latest_version: number;
  best_version: number | null;
  scenarios_version: number;
  rounds: { version: number; passed: number; total: number; graded: boolean }[];
  scenarios: { id: string; title: string;
    checks: { id: string; text: string; verdict: "pass" | "fail" | "error" | "blocked" | "not_graded" }[] }[];
  changes: { version: number; lines: string[] }[];
}
```

2. **html-report.**
   - A new `references/assistant-builder.md` holds only the builder's specifics: its placeholder (`/*__DATA:builder-results__*/`), its data folder, that the builder owns publishing, and one rendering rule. The rule: every string from `builder-results.json` is written with `textContent` or created text nodes, never with `innerHTML`, `insertAdjacentHTML` or markup built from strings; only numbers and the five verdict values may select classes. For the generic placeholder rules and script order it points to `analytics.md`.
   - `analytics.md:3` becomes "Read this when a calling skill's reference sends you here, or when codemie-analytics invoked this one". The rest of that file stays as is.
   - The reference table in `SKILL.md` gets a row for it.
   - Step 5 (`SKILL.md:224-234`) gets one sentence: skip the publish question when the calling skill says it owns publishing.
3. **Builder finish phase** (`SKILL.md:143-154`):
   - After the rollback and the final `report --json`, run `report --page-data <ws>/final-report/data`.
   - Hand off to codemie-html-report, in the style of `codemie-analytics/SKILL.md:319-333`. The page source goes to `<ws>/final-report/assistant-report.src.html`. It is built once with `--hosted` into `assistant-report.html`, and the hand-off says the builder owns publishing.
   - The chat report names both pages. `report.html` is labelled as the local diagnostic page with full transcripts, not for sharing.
   - Next-step questions come first. "Give feedback" moves the publish offer to the end of the next run. Otherwise the builder asks one publish question. It says the page shows scenario titles, check text and change lines, and gives the local page's path so the author can look before answering:
     - With no stored app: "publish as a CodeMie hosted app?"
     - With a stored app: "Update the published report at <link>?"
   - On yes it follows codemie-sdk `examples/hosted-apps.md` from its step 3, or with `--app <stored id>` from step 4. That flow's own confirmations (a new app's details, deploy after the dry run, activation) follow the publish question.
4. **App identity.** `<ws>/hosted-app.json` `{ app_id, link, name, project }` is written as soon as deploy prints the app id. `link` is filled once it is known. A stored app that `hosted-apps get` cannot find, or that the user cannot `manage`, is reported to the user, and a new app is offered. The file is replaced only once the new app exists.
5. **Authoring rules** (text that reaches the page):
   - `agents/improver.md` (output block, `:33-40`): a `## Changes` line describes the prompt edit in the improver's own words and names check ids. It never quotes assistant answers, tool input or output, past-chat text or fixture values.
   - Builder Phase 1 step 6 (`SKILL.md:73-86`): scenario titles and check text describe behaviour. Fixture values and replayed messages live only in `turns`.

## Acceptance criteria

- AC1: After the loop ends, the finish phase builds one page with codemie-html-report and saves it in the workspace. The chat report names it next to `report.html`, which is labelled as the local diagnostic page with full transcripts, not for sharing (story AC1).
- AC2: The page shows only scenario titles, check text and verdicts, scores, and change-note "Changes" lines. It never shows scenario turns, fixture values, grading reasons, observations, or text quoted from an assistant answer, a tool call or a past chat (story AC2).
- AC2a: improver.md tells the improver to write `## Changes` lines in its own words, naming check ids, and never to quote assistant answers, tool input or output, past-chat text or fixture values.
- AC2b: Builder Phase 1 tells the agent that scenario titles and check text describe behaviour, and that fixture values and replayed messages go only in `turns`.
- AC2c: The publish question says the page shows scenario titles, check text and change lines, and gives the local page's path.
- AC3: `--page-data` writes only the fields of `BuilderResultsPage`. A unit test proves that turns, reasons, observations, tool I/O and `## Recommendations` lines are absent.
- AC4: `report` without `--page-data` writes the same `report.html` and `--json` output as today.
- AC5: During the loop the CLI still writes `report.html` every round, no design-system page is built, and the user is asked nothing (story AC3).
- AC6: After the builder's own finish questions, the builder asks one publish question (the hosted-app flow's own confirmations follow it), html-report asks none, and nothing is published without a yes (story AC4).
- AC7: The first publish stores the app identity as soon as deploy creates the app, even if a later step fails or is declined. The skill then reports the link and says a new app stays private until it is shared in CodeMie (story AC5).
- AC8: With a stored app, the skill asks whether to update the report at that link. On yes it deploys a new version to the same app and, after the activation yes, makes it live at the same link (story AC6).
- AC9: A stored app that is gone or cannot be managed is reported. A new app is offered, and the stored identity is replaced once the new app exists (story AC7).
- AC10: If the page cannot be built, the report says so, keeps `report.html`, and makes no publish offer (story AC8).
- AC11: If the user declines, nothing is published, the page stays, and the report says it was not published (story AC9).
- AC11a: If the user declines a later confirmation of the hosted-app flow, including activation, the report says the new results are not live and names any app or version that was created.
- AC12: If publishing fails, the skill states the failure and its reason, keeps the page, and claims no link (story AC10).
- AC13: After a rollback, the page shows the checks of the version that is live and names that version (`scenarios_version`); change notes for later, rolled-back versions are absent. A unit test covers it.
- AC14: The page renders every string from `builder-results.json` as text.

## Non-goals

- Changing or removing the CLI's per-round `report.html` or its theme (story NG1).
- Publishing transcripts or tool payloads in any form (story NG2).
- Building design-system pages after each loop round (story NG3).
- Sharing, access control or deletion of hosted apps beyond what hosted-app publishing already does (story NG4).
- Changes to codemie-html-report beyond what the hand-off needs (story NG5).
- Changes to `analytics.md` beyond its scoping line (line 3), or to the codemie-analytics hand-off.

## Decisions

- D1: The per-round `report.html` stays unchanged, and only the final page is offered for publishing.
- D2: A published page shows results only.
- D3: A later publish updates the same app, through the identity stored in the workspace.
- D4: The publish question is asked once, after the builder's own finish questions.
- D6: The builder owns the publish question, and html-report skips its own.
- D7: The app identity is saved as soon as deploy creates the app, and a missing app leads to an offer of a new one.
- D8: There is one stable link per workspace folder, and "give feedback" moves the offer to the next run.
- D9: The page's text is limited to titles, check text, verdicts, scores and "Changes" lines.
- D5: Publishing always needs an explicit yes.
- The CLI extracts the allowed fields over skill-text copying or a skill-folder script — user
- The page is built once with `--hosted` over a local build followed by a `--hosted` rebuild on yes.
- The page lives in `<ws>/final-report/` over the latest iteration folder, which Phase 6 archives.
- The identity is stored in its own `<ws>/hosted-app.json` over a new field in `assistant.json`.
- A new html-report reference holds only the builder's specifics over copying the generic placeholder rules into it.
- `analytics.md:3` is widened to callers a reference sends there over keeping it codemie-analytics-only.
- The rendering rule lives in `assistant-builder.md` over `analytics.md`, whose own analytics template writes rows with `innerHTML`.
- The page covers the current run only over all archived runs.
- The page's checks come from the `best_version` iteration over the latest iteration.
- Change notes after `scenarios_version` are left out over shown marked as rolled back.
- Free-text page fields are governed by authoring rules in improver.md and Phase 1 over a content filter in the CLI.
