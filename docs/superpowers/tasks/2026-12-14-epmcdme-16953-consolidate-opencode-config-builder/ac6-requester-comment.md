# EPMCDME-16953 — AC6 decision needed (draft comment for the requester)

**Finding.** With `OPENCODE_CONFIG=/tmp/repro/user.json` (`{"subagent_depth":5}`) and the CLI-sent `OPENCODE_CONFIG_CONTENT={"experimental":{"subagent_depth":2}}`, `opencode debug config` reports `subagent_depth: 2`. `applyOpenCodeSessionConfig` produces that content even though the user's file asks for 5. So the user's own top-level depth is ignored.

**Not yet established** (needed for AC5/AC6):
- the exact OpenCode version used for the repro (AC5 requires 1.18.2 or later);
- whether the SDLC Factory plugin's raise is also defeated, or only the user's own value is overridden — these are different problems;
- whether the minimum-depth helper from EPMCDME-16949 should have kept the user's higher value (5) instead of lowering it to 2. If so, that is a defect in 16949's helper, not a 16953 design question.

**Decision requested.** Which of these should hold?
1. Keep current behavior, document it as a known limitation.
2. The CLI does not send `experimental.subagent_depth` when the user already set a depth. This changes generated output and is out of scope for 16953, so it would be a separate story.
3. Fix the 16949 helper so it never lowers a user value, as a follow-up to 16949.

**Impact on 16953.** None on the refactor: it preserves each agent's output, so it proceeds either way. Only options 2 and 3 change output, and they belong in their own work. Please answer before the plan for 16953 is approved.
