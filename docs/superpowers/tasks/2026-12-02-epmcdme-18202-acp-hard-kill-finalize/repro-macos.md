# EPMCDME-18202 macOS repro (commit cc83bd45, claude-agent-acp 0.113.0, profile codemie-sso-1)

Env: CODEMIE_SESSION_DRY_RUN=1 CODEMIE_CONV_SYNC_DISABLED=1 CODEMIE_DEBUG=true; client = copy of acp-repro/client.mjs with END_MODE (stdin|sigterm|sigkill) after stopReason end_turn.

## stdin
```
initialized {"name":"@agentclientprotocol/claude-agent-acp","title":"Claude Agent","version":"0.113.0"}
sessionId 9aa1873c-9bd7-4998-8d71-3e9e6fc82bd4
stopReason end_turn
WRAPPER_PID 35864 MODE stdin
WRAPPER_EXIT {"mode":"stdin","code":0,"sig":null,"wrapperPid":35864}
--- new session files:
~/.codemie/sessions/completed_48fb24bb-b574-4746-91a9-d778e855c549.json
~/.codemie/sessions/b11cdf47-a62b-4230-ab49-65bd07f779ed.json
~/.codemie/sessions/completed_48fb24bb-b574-4746-91a9-d778e855c549_metrics.jsonl
~/.codemie/sessions/completed_655db42c-c6b2-4657-820f-bdcbd2706d35.json
~/.codemie/sessions/completed_655db42c-c6b2-4657-820f-bdcbd2706d35_metrics.jsonl
```

## sigterm
```
initialized {"name":"@agentclientprotocol/claude-agent-acp","title":"Claude Agent","version":"0.113.0"}
sessionId 94e822c3-1e3d-4af3-bb07-7c3d326be17b
stopReason end_turn
WRAPPER_PID 37268 MODE sigterm
WRAPPER_EXIT {"mode":"sigterm","code":0,"sig":null,"wrapperPid":37268}
--- new session files:
~/.codemie/sessions/completed_48fb24bb-b574-4746-91a9-d778e855c549.json
~/.codemie/sessions/completed_48fb24bb-b574-4746-91a9-d778e855c549_metrics.jsonl
~/.codemie/sessions/b11cdf47-a62b-4230-ab49-65bd07f779ed.json
```

## sigkill
```
initialized {"name":"@agentclientprotocol/claude-agent-acp","title":"Claude Agent","version":"0.113.0"}
sessionId adb4fd94-16ff-47ff-bea0-b7069806663b
stopReason end_turn
WRAPPER_PID 38382 MODE sigkill
WRAPPER_EXIT {"mode":"sigkill","code":null,"sig":"SIGKILL","wrapperPid":38382}
--- new session files:
~/.codemie/sessions/b11cdf47-a62b-4230-ab49-65bd07f779ed.json
```

## sigkill record
```
{
 "sessionId": "b11cdf47-a62b-4230-ab49-65bd07f779ed",
 "agentName": "claude-acp",
 "status": "active",
 "ownerPid": 38382,
 "ownerStartedAt": 1796196136087,
 "startTime": 1796196137232,
 "endTime": null,
 "correlation": {
  "status": "matched",
  "agentSessionId": "b11cdf47-a62b-4230-ab49-65bd07f779ed",
  "agentSessionFile": "",
  "retryCount": 0
 }
}
```
