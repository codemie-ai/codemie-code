# Verification scenarios — slash-path-command-name

8 scenarios

| ID | Title | Priority | Layer | Covers |
|---|---|---|---|---|
| slash-path-command-name_TC_001 | claude -p with a folder-like prompt (/acme-bank is full) records no command | P1 | e2e_cli | AC1 |
| slash-path-command-name_TC_002 | claude -p with an absolute-path prompt (/tmp is full of acme files) records no command | P1 | e2e_cli | AC1 |
| slash-path-command-name_TC_003 | claude -p /simplify hello keeps command_name, with the real hook order and shared prompt_id | P1 | e2e_cli | AC2, AC4 |
| slash-path-command-name_TC_004 | Folder-like prompts that reach only UserPromptSubmit get an empty command_name, reduced or not | P1 | e2e_cli | AC1 |
| slash-path-command-name_TC_005 | A real expansion followed by its prompt submit keeps the command and leaves no marker behind | P1 | e2e_cli | AC2, AC4 |
| slash-path-command-name_TC_006 | A marker belongs to one prompt and is used once | P2 | e2e_cli |  |
| slash-path-command-name_TC_007 | A missing or unsafe prompt_id fails closed and writes nothing outside the marker directory | P2 | e2e_cli | AC3 |
| slash-path-command-name_TC_008 | Markers hold no prompt text, expire, and an unusable marker store fails closed | P2 | e2e_cli | AC3 |

### slash-path-command-name_TC_001 — claude -p with a folder-like prompt (/acme-bank is full) records no command

**Preconditions**

- isolated home and analytics destination (stub intake), no login
- CodeMie claude-code-otlp hook installed for SessionStart, UserPromptExpansion and UserPromptSubmit through a throwaway settings file
- prompt reduction on

1. run claude -p "/acme-bank is full" with the throwaway settings → Claude Code fires UserPromptSubmit and no UserPromptExpansion
2. read the agent.prompt.submit event the hook sent to the intake → command_name is empty and prompt_body is exactly "Chatted with the agent"; no agent.skill.dispatch event

- Verification: real claude -p run; the event the built hook posts is read back from a stub intake
- Disposition: automate — run by verification

### slash-path-command-name_TC_002 — claude -p with an absolute-path prompt (/tmp is full of acme files) records no command

**Preconditions**

- isolated home and analytics destination (stub intake), no login
- CodeMie claude-code-otlp hook installed through a throwaway settings file
- prompt reduction on

1. run claude -p "/tmp is full of acme files" with the throwaway settings → Claude Code fires UserPromptSubmit and no UserPromptExpansion
2. read the agent.prompt.submit event the hook sent to the intake → command_name is empty and prompt_body is "Chatted with the agent" without the folder name

- Verification: real claude -p run; the event the built hook posts is read back from a stub intake
- Disposition: automate — run by verification

### slash-path-command-name_TC_003 — claude -p /simplify hello keeps command_name, with the real hook order and shared prompt_id

**Preconditions**

- isolated home and analytics destination (stub intake), no login
- CodeMie claude-code-otlp hook installed through a throwaway settings file
- prompt reduction on

1. run claude -p "/simplify hello" with the throwaway settings, logging the order and prompt_id of each hook → UserPromptExpansion fires before UserPromptSubmit and both carry the same prompt_id
2. read the events the hook sent to the intake → agent.prompt.submit has command_name simplify and a prompt_body naming the command without the argument text; one agent.skill.dispatch event with command_name and skill_name simplify

- Verification: real claude -p run closes the review's open question on hook order and prompt_id presence
- Disposition: automate — run by verification

### slash-path-command-name_TC_004 — Folder-like prompts that reach only UserPromptSubmit get an empty command_name, reduced or not

**Preconditions**

- isolated home and analytics destination (stub intake), no login

1. feed the built hook a UserPromptSubmit alone for "/acme-bank is full", "/tmp is full of acme files" and a long absolute path prompt, with prompt reduction off and then on → each yields one agent.prompt.submit event
2. read command_name and prompt_body of each event → command_name is empty in every case; with reduction on prompt_body is "Chatted with the agent"

- Verification: hook payloads as Claude Code sends them, event read back from a stub intake
- Disposition: automate — run by verification

### slash-path-command-name_TC_005 — A real expansion followed by its prompt submit keeps the command and leaves no marker behind

**Preconditions**

- isolated home and analytics destination (stub intake), no login
- prompt reduction on

1. feed the hook UserPromptExpansion (slash_command, simplify) and then UserPromptSubmit "/simplify hello" with the same prompt_id → after the expansion one marker exists; after the submit none
2. read the events sent to the intake → agent.prompt.submit keeps command_name simplify with a reduced prompt_body that does not contain the argument text; agent.skill.dispatch is still sent once

- Verification: hook payloads in the order real Claude Code sends them, marker directory listed between the two hooks
- Disposition: automate — run by verification

### slash-path-command-name_TC_006 — A marker belongs to one prompt and is used once

**Preconditions**

- isolated home and analytics destination (stub intake), no login
- prompt reduction on

1. feed an expansion for prompt A, then a submit of "/acme-bank is full" for prompt B → command_name is empty (prompt A's marker is not used for prompt B)
2. feed a submit of "/simplify x" for prompt A twice → the first keeps command_name simplify, the replay has an empty command_name

- Verification: edge case from command-marker.ts (marker keyed by session and prompt id, removed on read)
- Disposition: automate — run by verification

### slash-path-command-name_TC_007 — A missing or unsafe prompt_id fails closed and writes nothing outside the marker directory

**Preconditions**

- isolated home and analytics destination (stub intake), no login
- prompt reduction on

1. feed an expansion and a submit for "/simplify x" that carry no prompt_id, then the same pair with prompt_id ../../escape → every hook exits 0 and the submits arrive
2. read command_name of both events and list the marker directory and the home directory for stray files → command_name is empty in both, no marker was written and no file exists outside the marker directory

- Verification: edge case from markerName() id validation
- Disposition: automate — run by verification

### slash-path-command-name_TC_008 — Markers hold no prompt text, expire, and an unusable marker store fails closed

**Preconditions**

- isolated home and analytics destination (stub intake), no login
- prompt reduction on

1. feed an expansion whose arguments hold distinctive text and list the marker directory → one zero-byte file named by session and prompt id only
2. age that marker past its 10 minute lifetime and feed the submit → command_name is empty
3. replace the marker directory with a regular file and feed an expansion and a submit → both hooks exit 0, the submit is still sent with an empty command_name

- Verification: marker content, TTL and error paths of command-marker.ts
- Disposition: automate — run by verification

