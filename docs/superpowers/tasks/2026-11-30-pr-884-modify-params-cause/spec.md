# Spec: record the narrowed modify_params cause (PR 884, EPMCDME-16965, AC4)

## Intent
Reviewer Bondimm requested that AC4 be closed with the rejecting layer, why `modify_params` did not prevent the rejection, and the owning repo. The header of `src/providers/plugins/sso/proxy/plugins/tools-guard.plugin.ts` (lines ~14-22) and the Tools Guard bullet in `docs/ARCHITECTURE-PROXY.md` §6.6 (~line 603) still list three candidate causes and end with the placeholder "follow-up ticket linked here". Replace that text. Comments and docs only; no behavior change.

## Content to record (identical in both places)
- Rejecting layer: LiteLLM Bedrock Converse transformation (already named; keep).
- Narrowed cause, worded as the reviewer's claim, not confirmed locally: in LiteLLM 1.99.2 the text "Bedrock doesn't support tool calling without `tools=` param specified" is raised only in `litellm/llms/bedrock/chat/converse_transformation.py` `_transform_request_helper`, and only when `litellm.modify_params` is false (when true that branch adds a dummy tool). So the failing request was served by a LiteLLM process whose flag was off at runtime: a deployed LiteLLM config or version issue. It is not a Claude-alias or check-order issue.
- Owning repo: `codemie` (holds `litellm_config.yaml` and the LiteLLM image pin).
- Checked: the checked-in `codemie` `litellm_config.yaml:602` sets `modify_params: true` under `litellm_settings`; `docker-compose.yml:178` pins `ghcr.io/berriai/litellm:1.99.4` (the reviewer cites 1.99.2).
- Still to check: the live deployment's effective `modify_params` value and image tag; the LiteLLM source claim itself.
- Remove the "follow-up ticket linked here" placeholder. Keep the owner and removal condition once, merging the duplicate sentence in the header (lines ~20-22).

## Acceptance criteria
1. The `tools-guard.plugin.ts` header states the narrowed cause as the reviewer's unconfirmed claim and drops the three-candidate list.
2. The header and §6.6 both state what was checked and what is still to check, and name `codemie` as the owner.
3. The text "follow-up ticket linked here" (and its §6.6 variant) appears nowhere in `src` or `docs/ARCHITECTURE-PROXY.md`.
4. The header's removal condition appears once and matches §6.6.
5. The header and §6.6 agree in facts (versions, line refs, checked vs. to-check). §6.6 stays one dense bullet.
6. No code, test or config diff; `npm run lint` and typecheck are unaffected.

## Non-goals
- No behavior change to the guard, and no change to the body-shape trigger.
- No edits to `claude-tools-guard.ts`, `sso.proxy.ts` or any test.
- No edits to historical SDLC artifacts under `docs/superpowers/tasks/` or older specs and plans.
- No changes in the `codemie` repo, and no claim that the cause is confirmed.
- No new follow-up ticket reference.

## Approaches
Update both header and §6.6 with the same text (chosen), versus header only (leaves the docs inconsistent). Only one sensible way.

## Decisions
- Phrase the narrowed cause as the reviewer's unconfirmed claim over asserting it as fact: the LiteLLM source is not available locally.
- State both the checked-in 1.99.4 pin and the reviewer's 1.99.2 over silently picking one: they differ and the live tag is unknown.
- Leave historical SDLC artifacts untouched over syncing them: they are point-in-time records.
- Merge the duplicate removal sentence in the header over keeping both: it is a duplicate.
