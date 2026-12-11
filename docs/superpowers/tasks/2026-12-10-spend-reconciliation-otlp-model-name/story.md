---
schema_version: 1
id: spend-reconciliation-classifier-usage
parent: ../../../../control-plane/docs/superpowers/tasks/2026-12-10-spend-reconciliation-attribution-fixes/story.md
repository: codemie-code
depends_on: []
---

# Record Auto-Mode Classifier Spend in AI Attribution — Story

**Date**: 2026-12-10
**Status**: Draft
**Ticket**: EPMCDME-18309
**Parent**: control-plane `docs/superpowers/tasks/2026-12-10-spend-reconciliation-attribution-fixes/story.md` (Cause B)
**Feature**: spend-reconciliation

---

## Context

EPMCDME-18309 reports three different AI spend figures for project `epm-sdai-pr-arbe`, 1–3 Dec 2026:

| Person | CodeMie Insights | AI Attribution | Control Plane |
|---|---|---|---|
| Anton Atrashkou | $16.65 | $13.03 | $11.84 |
| Artur Belski (one session `ad6fe8b5-03bf-4257-bdb4-ee74d4320a2c`) | $9.47 | $6.92 | $6.29 |

The investigation found two separate causes:

- **Cause A, AI Attribution → Control Plane (about 10%):** Control Plane prices the plain model name at standard rates, while AI Attribution prices the Bedrock EU route. This is fixed in control-plane by the parent story; it is out of scope here.
- **Cause B, Insights → AI Attribution (about $3.62 for Anton):** this story. CodeMie Insights is built from proxy billing (LiteLLM), so it counts every model call. AI Attribution is built from Claude Code's OTEL telemetry, which has no `api_request` event for the auto-mode classifier's calls (`claude-sonnet-5`). Those calls are billed but never reach AI Attribution or Control Plane.

Why the classifier calls are billed on this provider:

- `src/agents/plugins/claude/claude.plugin.ts:87`: `AUTO_MODE_SERVER_UNSUPPORTED_PROVIDERS = new Set(['ai-run-sso'])`, because the CodeMie gateway cannot carry server-side classifier review.
- `claude.plugin.ts:292–299`: for those providers codemie-code sets `CLAUDE_CODE_AUTO_MODE_SERVER=0`. The classifier then runs on the client and each verdict is a separate model call through the CodeMie proxy, billed like any other call.

Evidence so far:

- Parent story: 149 `claude-sonnet-5` classifier calls appear in CodeMie Insights for the reported period with no matching `api_request` event.
- Local spool on a developer machine (`~/.codemie/proxy/otlp-spool`; not the reporters' data): 2162 `api_request` events (sonnet-5-5: 2124, haiku-5-5: 38), about 1177 classifier verdicts, 0 `api_request` events for classifier calls.
- The about $3.62 is a remainder (Insights − AI Attribution), not a measured classifier cost. Part of it may come from bucketing differences between Insights (request time) and AI Attribution (session).

---

## Complexity

**Size**: M · **Recommended flow**: sdlc-standard

The first step is an investigation whose outcome decides where the fix goes (codemie-code proxy, CodeMie backend, or documentation only), so the spec gate is needed.

---

## Story

**As a** delivery manager reading AI spend in AI Attribution and Control Plane, **I want** the auto-mode classifier calls that CodeMie bills to be counted against the session and user that made them, **so that** AI Attribution and Control Plane match CodeMie Insights, or the remaining difference is named and explained.

---

## Acceptance Criteria

- [ ] AC1 (investigation): The spec states, with evidence from code and a captured session:
  - whether the codemie-code SSO proxy sees the classifier requests, and how they can be told apart from normal requests (path, headers, system prompt, model, query source);
  - whether the proxy can read the classifier response's usage (input, output, cache tokens and model);
  - whether server-side classifier review can be enabled for `ai-run-sso`, and what the gateway would need for it;
  - the measured classifier cost for session `ad6fe8b5-03bf-4257-bdb4-ee74d4320a2c`, compared with the $2.55 gap (Insights $9.47 − AI Attribution $6.92).
- [ ] AC2 (decision): The spec picks one option and records why:
  - **Record in codemie-code:** the proxy emits a usage record for each classifier call into the same analytics pipeline as `api_request` events, tagged as classifier traffic;
  - **Attribute in the CodeMie backend:** a backend ticket adds the gap from LiteLLM billing; this story then only documents the hand-off;
  - **Document:** the gap is accepted, and the reconciliation docs and ticket name it as classifier spend.
- [ ] AC3 (if "Record in codemie-code"): Given an `ai-run-sso` session in auto mode, when a classifier call goes through the proxy, then exactly one usage record is emitted carrying the session id, user, model, all token counts and a classifier marker. No record is emitted twice for a call that already has an `api_request` event.
- [ ] AC4 (if "Record in codemie-code"): Given the same session's records, when they are summed, then the classifier calls' cost, recomputed from their tokens, is within 5% of the classifier spend LiteLLM billed for that session.
- [ ] AC5 (non-regression): Sessions with auto mode off, and providers outside `AUTO_MODE_SERVER_UNSUPPORTED_PROVIDERS`, produce the same telemetry as before. Automated tests cover the classifier case and both non-regression cases.
- [ ] AC6: EPMCDME-18309 gets a comment giving the outcome for Cause B and the expected remaining difference between Insights and AI Attribution.

---

## Out of Scope

- NG1: Control Plane pricing, routes and price catalog (parent story, Cause A).
- NG2: Backfilling classifier spend for sessions before the fix ships.
- NG3: Changing auto-mode behaviour or the `CLAUDE_CODE_AUTO_MODE_SERVER` default, unless AC1 shows the gateway supports server review.
- NG4: Normalising date-tagged model names (`claude-sonnet-5-20261022`) in the OTLP fallback (`usage-request.ts:105`). The reported sessions go through the proxy with `x-litellm-model-name` set and carry plain names, so this is not a cause of EPMCDME-18309. Raise a separate ticket if dated names are found in real data.
- NG5: UI changes.

---

## Decisions

- D1: The story targets Cause B (classifier calls missing from AI Attribution), not model-name normalisation. The investigation found no date-tagged names in the reported sessions — 2026-12-10.
- D2: Investigate before choosing where to fix. Recording in codemie-code is preferred if the proxy can reliably identify classifier calls and read their usage, because it keeps a single telemetry path — 2026-12-10.

---

## Open Questions

- Q1: Does the CodeMie backend have a supported event type for non-`api_request` model usage, or does AC3 need a backend schema change too?
- Q2: Who owns the decision in AC2 if the answer is "Attribute in the CodeMie backend"?
