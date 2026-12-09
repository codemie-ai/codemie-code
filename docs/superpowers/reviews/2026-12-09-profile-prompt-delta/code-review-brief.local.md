# Code review — 2026-12-09-profile-prompt-delta (2026-12-09)

**approve** · confidence: low · 0 blocking · 2 advisory · 0 deferred · 5 filtered as noise
Coverage: blind — n/a (balanced profile) · edge-case ✓ · verification-gap — n/a (balanced profile) · acceptance — n/a (no spec)  (1/1 lenses ran)

Confidence is low because no spec or story was supplied, so the acceptance audit did not run.

## Look here first

No blocking findings — the diff speaks for itself.

## Advisory (does not block)

- `src/agents/core/global-profile-offer.ts:93` — [other] two global profiles with the same sanitized name: the first one launches — CR-001 · fix-later
- `src/cli/commands/profile/selection.ts:58` — [other] the wrapper keeps only the name, so a same-named local/global pick resolves to the first match — CR-002 · fix-later

## Checked and clean

commit-format ✓ · code-quality ✓ · security ✓ · 5 dismissed → code-review-dismissed.local.md
