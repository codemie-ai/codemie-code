# modify_params cause record Implementation Plan

**Goal:** Record the narrowed `modify_params` cause (PR 884, AC4) in the tools-guard header and ARCHITECTURE-PROXY.md §6.6.
**Spec:** docs/superpowers/tasks/2026-11-30-pr-884-modify-params-cause/spec.md
Commit per task using the repository's existing convention. Comment/docs only.

**Wording rules (both tasks):**
- Rejecting layer: LiteLLM Bedrock Converse transformation (keep).
- Cause, as the reviewer's unconfirmed claim: in LiteLLM 1.99.2 the "Bedrock doesn't support tool calling without `tools=` param specified" text is raised only in `converse_transformation.py` `_transform_request_helper` when `litellm.modify_params` is false (when true it adds a dummy tool). So the failing request hit a LiteLLM process with the flag off: a deployed config or version issue, not Claude aliases or check order.
- Owning repo: `codemie`.
- Checked (2026-11-30, sibling checkout): `litellm_config.yaml` sets `litellm_settings.modify_params: true`; `docker-compose.yml` pins `ghcr.io/berriai/litellm:1.99.4` (reviewer cites 1.99.2). Cite keys and file names, not line numbers.
- Still to check: the live deployment's effective `modify_params` and image tag, and the LiteLLM source claim.
- Removal condition, stated once: remove this plugin and `claude-tools-guard.ts` once the live LiteLLM deployment is confirmed to run `modify_params` true.
- No "follow-up ticket" text and no ticket id.

### Task 1: Header of tools-guard.plugin.ts

**Files:** Modify `src/providers/plugins/sso/proxy/plugins/tools-guard.plugin.ts:14-22`

Test-first: no — comment-only change, no behavior to test.

- [ ] Replace the three-candidate paragraph, the placeholder and the duplicated owner/removal sentences with the full record per the wording rules. Keep the body-shape trigger lines 10-12 and the layer description at lines 5-8 unchanged.

### Task 2: ARCHITECTURE-PROXY.md §6.6

**Files:** Modify `docs/ARCHITECTURE-PROXY.md:~603` (Tools Guard bullet)

Test-first: no — documentation-only change.

- [ ] Rewrite the cause/removal text of the single Tools Guard bullet as a short summary of the Task 1 header (same facts, versions and removal condition), pointing to the plugin header for detail. Keep it one bullet and drop the "follow-up ticket there linked here" wording.
