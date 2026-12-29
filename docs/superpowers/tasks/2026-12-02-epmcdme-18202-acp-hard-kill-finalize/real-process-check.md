# Step 0 real-process check on cc83bd45 (raw excerpts)

Stranded record before: ~/.codemie/sessions/b11cdf47-a62b-4230-ab49-65bd07f779ed.json
  "status": "active", ownerPid 38382 (SIGKILLed), "agentSessionFile": "", no endTime

Next start: node client.mjs (END_MODE=stdin) -> bin/codemie-claude-acp.js, PATH incl. claude-agent-acp 0.113.0,
CODEMIE_SESSION_DRY_RUN=1 CODEMIE_CONV_SYNC_DISABLED=1 CODEMIE_DEBUG=true, profile codemie-sso-1.
  step0.out: initialized ... / sessionId 102ca024-... / stopReason end_turn / WRAPPER_EXIT code 0
(First attempt without claude-agent-acp on PATH printed "Claude Code ACP is not installed"; rerun with PATH fixed.)

After:
  b11cdf47-....json is gone; completed_b11cdf47-....json and completed_b11cdf47-..._metrics.jsonl exist
  "status": "completed", "endTime": 1796196150757
  metrics deltas: Write notes.txt linesAdded 5; Edit x2 linesAdded 1 / linesRemoved 1 each => 7 added / 2 removed
Debug log (/tmp/claude-501/acp18202/step0.err), synthetic SessionEnd for b11cdf47:
  [hook:SessionEnd] Using transcript(s): ~/.claude/projects/-private-tmp-claude-501-acp18202-work-sigkill/adb4fd94-....jsonl
  [claude-adapter] Parsed session ...: 48 main messages
  [MetricsWriter] in=3 dup=0 written=3 ; Processor metrics succeeded: Wrote 3 of 3 deltas
(The literal "[reconcile]" prefix lines were not emitted at debug level; the finalize is visible via the hook:SessionEnd lines above.)
