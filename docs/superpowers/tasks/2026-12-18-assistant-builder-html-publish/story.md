# Assistant builder: on-brand final report and hosted-app publishing — Story

**Date**: 2026-12-18
**Status**: Approved
**Architecture review**: intent, 2026-12-18, 98eb9f00e0b4
**Ticket**: —

---

## Context

- The `codemie-assistant-builder` skill builds and tunes a CodeMie assistant in a test-and-improve loop. Every round, the CLI's assistant report command writes a `report.html` in its own dark theme, which is not the CodeMie design system. The skill's final chat report ends with the path to that file.
- The `codemie-html-report` skill already builds pages in the CodeMie design system. Its final step asks whether to publish the page as a CodeMie hosted app. When another skill calls it, it waits until that skill's own questions are done.
- `codemie-analytics` already hands its results to `codemie-html-report`, so a pattern for one skill calling another exists. The hosted-app deploy and activate flow is documented in the `codemie-sdk` skill, and the CLI commands it uses are implemented and tested.
- The builder's test results (the per-scenario conversations and the tool-call inputs and outputs) are untrusted content that nothing redacts. The CLI's report summary does not carry per-scenario detail; that detail lives in the workspace files.
- The builder's loop must not ask the user anything. All questions belong to its finish phase.

---

## Complexity

**Size**: M (15/36) · **Recommended flow**: sdlc-standard

Three skills are connected (assistant-builder, html-report, the sdk hosted-apps flow), and the change keeps untrusted test content off a published page. The change is mostly markdown, and nothing tests skill text.

---

## Story

**As an** assistant author using the `codemie-assistant-builder` skill, **I want** the finished run to produce an on-brand CodeMie report page that I can publish as a hosted app **so that** I can share a stable link to my assistant's test results with my team without hand-building a page or leaking conversation content.

---

## Background

Today a builder run ends with a local, off-brand `report.html` that only its author can open. Sharing the results means sending files or screenshots. The design-system report skill and hosted-app publishing already exist but are not connected to the builder, so the results never reach a shareable, on-brand page.

---

## Acceptance Criteria

- [ ] AC1: Given a builder run whose test-and-improve loop has finished, when the skill reaches its finish phase, then it builds one final report page using the `codemie-html-report` skill, saves it in the run's workspace, and names its path in the final chat report next to the existing `report.html`, which is labelled as the local diagnostic page with full transcripts, not for sharing.
- [ ] AC2: Given the final report page, when it is built, then it shows only scenario titles, each check's text and verdict, the scores, and the "Changes" lines of each change note, and it never contains scenario turns or fixture values, grading reasons or observations, or any text quoted from an assistant answer, a tool call or a past conversation.
- [ ] AC3: Given a builder run in progress, when each loop round finishes, then the CLI still writes its per-round `report.html` as today, no design-system page is built during the loop, and the user is asked no questions during the loop.
- [ ] AC4: Given the final report page is built and the builder's own finish-phase questions are answered, when the skill offers publishing, then the builder asks one question whether to publish the page as a CodeMie hosted app (the hosted-app flow's own confirmations follow it), `codemie-html-report` asks no publish question of its own, and nothing is published without a yes.
- [ ] AC5: Given the user agrees to publish and no hosted app has been published for this assistant before, when the deploy creates the app, then the app's identity is stored in the workspace right away (even if a later step times out, is rejected or is declined), and when publishing finishes the skill reports the link and notes that a new app stays private until it is shared in CodeMie.
- [ ] AC6: Given a hosted app was published earlier for the same assistant, when the skill offers publishing, then it asks whether to update the published report at that link, and on yes it updates that same app so the link stays the same.
- [ ] AC7 (negative): Given a stored hosted app that no longer exists or that the user cannot manage, when the skill offers publishing, then it says so, offers a new app instead, and on yes replaces the stored identity once the new app exists.
- [ ] AC8 (negative): Given the final page cannot be built, when the run ends, then the final chat report says so, keeps the local `report.html`, and makes no publish offer.
- [ ] AC9 (negative): Given the user declines to publish, when the run ends, then nothing is published, the local page stays in the workspace, and the final report says it was not published.
- [ ] AC10 (negative): Given publishing fails (for example, no access or the deploy is rejected), when the skill reports the result, then it states the failure and its reason, keeps the local page, and does not claim a link exists.

---

## Out of Scope

- NG1: Changing or removing the CLI's per-round `report.html` or its theme.
- NG2: Publishing full conversation transcripts or tool payloads in any form.
- NG3: Building design-system pages after each loop round.
- NG4: Sharing settings, access control or deletion of hosted apps beyond what hosted-app publishing already does.
- NG5: Changes to `codemie-html-report` beyond what the builder's hand-off needs.

---

## Decisions

- D1: What happens to the builder's own per-round `report.html`? → Keep it unchanged. One final design-system page is built in the finish phase, and only that page is offered for publishing. `report.html` is the local diagnostic page with full transcripts and is never shared — user
- D2: What may a published page show, given that the results contain raw conversations and tool payloads? → Results only (scenarios, pass/fail, checks, scores, assistant changes), with no conversations or tool payloads — user
- D3: Where does a publish go on a later run for the same assistant? → Update the same hosted app, so there is one stable link per assistant. The app's identity is remembered in the workspace, and the skill asks "Update the published report at <link>?" — user
- D4: When is the publish question asked? → Once, after the builder's own finish-phase questions, and never inside the loop — proposed by PO: the builder's no-questions-in-loop rule and `codemie-html-report`'s rule to ask after the calling skill (technical-analysis.md)
- D6: Who owns the publish question? → The builder. It tells `codemie-html-report` to skip its own publish step, asks its own question, and on yes runs the hosted-app flow with the stored app identity when there is one — proposed by PO: architecture review
- D7: When is the hosted app's identity saved, and what if it is gone? → As soon as deploy creates the app. A missing or unmanageable stored app leads to an offer of a new one that replaces it — proposed by PO: architecture review
- D8: What does "one stable link per assistant" cover? → One per builder workspace folder. A run of "give feedback" moves the publish offer to the end of the next run — proposed by PO: architecture review
- D9: Which text may the page carry, given that check reasons quote assistant answers, grader observations describe them, and past-chat scenarios replay real messages? → Only scenario titles, check text and verdicts, scores and change-note "Changes" lines. Never scenario turns, fixture values, grading reasons or observations, or quoted answer, tool or conversation text — user
- D5: Is publishing ever automatic? → No. It always needs an explicit yes in that run — proposed by PO: publishing makes content visible to others (hosted-apps flow in the codemie-sdk skill)

---

## Open Questions

- None
