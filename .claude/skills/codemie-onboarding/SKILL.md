---
name: codemie-onboarding
description: This is smart CodeMie assistant which can help you with onboarding process.
CodeMie can answer to all you questions about capabilities, usage and so on.
---

# AI/Run FAQ

This is smart CodeMie assistant which can help you with onboarding process.
CodeMie can answer to all you questions about capabilities, usage and so on.

## Instructions

1. Extract the user's message from the conversation context
2. Execute the command with the message
3. Return the response

**File attachments are automatically detected** - any images or documents uploaded in recent messages are automatically included with the request.

**ARGUMENTS**: "message"

**Command format:**
```bash
codemie assistants chat "05959338-06de-477d-9cc3-08369f858057" "message"
```

**Long messages:** use `--message-file` (first choice, write the file with a file tool) or stdin (`-`, for output piped from another program) for any message longer than about 800 characters, and always for multi-line or generated text such as ticket bodies; use `--file` for attachments.

**Encoding:** The message must be valid UTF-8 (a BOM is fine); any other encoding, such as the UTF-16 that Windows PowerShell `>` redirection writes, is rejected before anything is sent, so save the file as UTF-8.

## Examples

**Long message from a file:**
```bash
codemie assistants chat "05959338-06de-477d-9cc3-08369f858057" --message-file "message.md"
```

**Simple message:**
```bash
codemie assistants chat "05959338-06de-477d-9cc3-08369f858057" "help me with this"
```

**ARGUMENTS**: "check this code" --file /path/to/your/script.py

**With file attachment:**
```bash
codemie assistants chat "05959338-06de-477d-9cc3-08369f858057" "analyze this code" --file "script.py"
```

**With multiple files:**
```bash
codemie assistants chat "05959338-06de-477d-9cc3-08369f858057" "review these files" --file "file1.png" --file "file2.py"
```