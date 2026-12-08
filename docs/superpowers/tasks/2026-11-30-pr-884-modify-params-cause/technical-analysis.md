# Technical Research

**Task**: proxy tools-guard modify_params docs
**Generated**: 2026-11-30
**Research path**: filesystem

---

## 1. Original Context

PR https://github.com/codemie-ai/codemie-code/pull/884 (EPMCDME-16965, branch EPMCDME-16965_bedrock-compact-tools3) has a CHANGES_REQUESTED review from Bondimm on src/providers/plugins/sso/proxy/plugins/tools-guard.plugin.ts:16. Requested fix (docs/comment only): AC4 asks to record the rejecting layer, the reason modify_params did not prevent the rejection, and the owning repo. Header of tools-guard.plugin.ts and docs/ARCHITECTURE-PROXY.md §6.6 currently list three candidate causes and end with a placeholder 'follow-up ticket linked here'. Reviewer's narrowed cause: in LiteLLM 1.99.2 the text "Bedrock doesn't support tool calling without `tools=` param specified" is raised only in litellm/llms/bedrock/chat/converse_transformation.py _transform_request_helper, and only when litellm.modify_params is false (when true the same branch adds a dummy tool). The codemie repo's litellm_config.yaml sets modify_params: true under litellm_settings, so the failing request was served by a LiteLLM process where the flag was off at runtime -> deployed LiteLLM config/version, not Claude aliases or check order. Recommendation: record the narrowed cause in the header and §6.6; state which deployment (config/version) was checked or still has to be checked; drop the 'follow-up ticket linked here' placeholder; (if unconfirmable, ask PO in the PR whether AC4 may close with narrowed cause). Research: find all places in the repo (plugin header, docs/ARCHITECTURE-PROXY.md §6.6, claude-tools-guard.ts header, SDLC artifacts under docs/superpowers/tasks/ for EPMCDME-16965, tests/comments) that mention modify_params / follow-up ticket placeholder, so all are updated consistently.

---

## 2. Codebase Findings

### Existing Implementations

Purpose: record why `modify_params` did not prevent the Bedrock rejection (AC4).

- `src/providers/plugins/sso/proxy/plugins/tools-guard.plugin.ts:5-23` header. Line 5-8 names the rejecting layer (LiteLLM Bedrock Converse transformation). Lines 14-18 hold the stale text: EPMCDME-13136 added the flag, EPMCDME-13808 reported the symptom again, "cause is NOT yet confirmed (flag not applied to the Claude aliases, Converse check running before it, or a LiteLLM version issue); it must be diagnosed in the `codemie` repo and a follow-up ticket linked here". Line 20 (Owner / remove once flag verified effective for the Claude aliases) and lines 21-22 repeat the removal condition (duplicate sentence).
- `docs/ARCHITECTURE-PROXY.md` §6.6, the "Tools Guard" bullet, line ~603 (a single very long line). Same wording as the header: three candidates, "a follow-up ticket there linked here", and removal condition "remove it once `modify_params` is verified effective for the Claude aliases".
- `src/providers/plugins/sso/proxy/plugins/claude-tools-guard.ts:1-9` header. Describes the rejection ("Bedrock (via LiteLLM's Converse transformation) rejects..."). It has no `modify_params` and no follow-up placeholder, so it needs no wording change for this fix. At most it could point to the plugin header.
- `src/providers/plugins/sso/proxy/sso.proxy.ts:400, :783, :795` `logBedrockUpstreamError` comments and message. They say "ensure litellm_settings.modify_params: true". Not stale. They are a diagnostic hint, not a cause claim. The model filter misses `claude-sonnet-4-6` (see the 2026-11-24 analysis).
- Tests: `__tests__/tools-guard.plugin.test.ts` and `__tests__/claude-tools-guard.test.ts` contain no `modify_params` or placeholder text (grep: no matches). No test change is needed.
- SDLC artifacts for EPMCDME-16965 (three dirs, `2026-11-23-epmcdme-16965-bedrock-compact-tools`, `2026-11-23-EPMCDME-16965-bedrock-compact-tools2`, `2026-11-24-EPMCDME-16965-bedrock-compact-tools`). Under the 2026-11-24 dir, `spec.md:28` (AC5/AC6 record, "flagged for the `codemie` repo (ticket AC4)") and `:55`, `technical-analysis.md:27,55,105,119`, `plan.md:45`, and the arch-review `*.local.md/json` files all say the cause is unverifiable here. These are historical point-in-time artifacts. Grep found no "follow-up ticket" placeholder text in them. Only the `2026-11-23-epmcdme-16965-bedrock-compact-tools/arch-review/arch-lens-design.local.md` file matched my broader "follow-up/not yet confirmed" search. Treat all of them as history. Updating `spec.md:28` is optional.
- Older EPMCDME-13136 docs (`docs/superpowers/specs|plans/2026-06-24-epmcdme-13136-*`, `tasks/2026-06-24-epmcdme-13136-*`) describe the flag addition. They are history, with no placeholder.
- Grep of `src` for "follow-up ticket" returns only `tools-guard.plugin.ts:18`. Other "follow-up" hits are unrelated.

External (outside the repo, sibling checkout, read-only): `C:/Dev/codemie-dev/codemie/litellm_config.yaml:602` has `modify_params: true` under `litellm_settings` (next to `drop_params: true`). `C:/Dev/codemie-dev/codemie/docker-compose.yml:178` pins `ghcr.io/berriai/litellm:1.99.4`. The reviewer cites 1.99.2, so the checked-in image tag and the version the reviewer inspected differ.

### Decisions Already in the Code
- The guard triggers on body shape only (header lines 10-12). Retained.
- Removal condition and owner are already recorded (proxy plugin owner; remove once the server flag is confirmed effective).

### Task Statements Checked Against the Code
- "codemie repo's litellm_config.yaml sets modify_params: true under litellm_settings": holds (sibling checkout, line 602).
- "LiteLLM 1.99.2 raises the text only in converse_transformation.py when modify_params is false": unverified here. The LiteLLM source is not in this repo. To confirm it, read the installed LiteLLM package or the `ghcr.io/berriai/litellm` image. The repo's older docs cite `converse_transformation.py:1457` (`docs/superpowers/plans/2026-06-24-epmcdme-13136-bedrock-qwen3-compaction.md:20`), which is consistent.
- "the failing deployment ran with the flag off": unverified. Nothing in reach shows which deployment served the failing request.
- Header and §6.6 candidates "flag not applied to Claude aliases / check order": contradicted by the reviewer's narrowing (the flag is a global `litellm` attribute, so it is not per alias). Based on the plan doc at line 20, the flag is applied by `setattr(litellm, key, value)` for every `litellm_settings` key.

### Consumers of Changed Contracts
Comment/doc only. No code contract changes. Nothing imports header text. Searched `src`, `tests`, `docs` for `modify_params` and "follow-up ticket".

### Architecture and Layers Affected
Proxy plugin layer (comment only) and documentation.

### Integration Points
None changed. The owning repo is the `codemie` repo, which holds `litellm_config.yaml` and the LiteLLM image pin.

### Patterns and Conventions
Header block comments in `.plugin.ts` files. `docs/ARCHITECTURE-PROXY.md` keeps each plugin as one dense bullet.

---

## 3. Documentation Findings

### Guides and Architecture Docs
`.ai-run/guides/` was not read for this docs-only task. `docs/ARCHITECTURE-PROXY.md` §6.6 is the only architecture doc that covers the plugin.

### Architectural Decisions
EPMCDME-13136 design doc chose the server-side flag with no request mutation. EPMCDME-16965 added the shim.

### Derived Conventions
Source wins on facts. Artifact dirs under `docs/superpowers/tasks/` are not edited after the fact.

---

## 4. Testing Landscape

### Existing Coverage
The two test files named above cover the guard behavior. They do not reference the comments.

### Testing Framework and Patterns
Vitest. Per AGENTS.md, tests only on explicit request.

### Coverage Gaps
Not applicable (comment-only change).

---

## 5. Configuration and Environment

### Environment Variables
None.

### Configuration Files
External: `codemie/litellm_config.yaml:602` and `codemie/docker-compose.yml:178` (image `1.99.4`).

### Feature Flags and Deployment Concerns
`litellm_settings.modify_params` is the only relevant flag. It is set in the repo config. Whether the deployed process has it on is unknown.

---

## 6. Risk Indicators

- The narrowed cause (deployed LiteLLM runtime config/version differs from the checked-in config) is the reviewer's claim and is unconfirmed here. The comment should phrase it as the narrowed cause with the deployment still to check. It should not assert it as confirmed.
- Version mismatch to state accurately: the reviewer cites 1.99.2 and the checked-in compose pins 1.99.4. The doc should name what was actually checked (checked-in config line 602 and image 1.99.4) and what is still to be checked (the live deployment's effective flag and image tag).
- Both the header and §6.6 carry the placeholder and the same candidate list. Updating only one leaves them inconsistent. The duplicate removal sentence at header lines 20-22 should be merged.
- Speculative: if the PO cannot confirm, AC4 closure is a PR-comment action and not a repo change.
- Historical artifacts under `docs/superpowers/tasks/*16965*` keep the old "unverifiable here" wording. This is consistent with the new text and does not need to change.

---

## 7. Summary for Complexity Assessment

The change is comment and docs only, in two places: the header of `tools-guard.plugin.ts` (lines 14-22) and the Tools Guard bullet in `docs/ARCHITECTURE-PROXY.md` §6.6 (line ~603). `claude-tools-guard.ts`, `sso.proxy.ts`, the tests and the SDLC artifacts need no edit. No code, test or config change is involved.

Technical novelty is nil. The only judgment is wording: record the narrowed cause, state what was checked (the sibling `codemie` checkout sets `modify_params: true` at `litellm_config.yaml:602`; its compose pins LiteLLM 1.99.4, versus the reviewer's 1.99.2) and what remains to check (the live deployment's effective config and image tag), name the owning repo (`codemie`), and drop the "follow-up ticket linked here" placeholder. Test posture is unaffected.

---

## 8. External References

None named by the task as a path. The sibling `codemie` checkout was inspected as the named owning repo: `C:/Dev/codemie-dev/codemie/litellm_config.yaml:602` (`modify_params: true` under `litellm_settings`) and `C:/Dev/codemie-dev/codemie/docker-compose.yml:178` (`ghcr.io/berriai/litellm:1.99.4`). The LiteLLM 1.99.2 source (`converse_transformation.py`) was not available, so the reviewer's claim about it is unverified here.
