# Verification scenarios — assistant-chat-long-message

15 scenarios

| ID | Title | Priority | Layer | Covers |
|---|---|---|---|---|
| assistant-chat-long-message_TC_001 | A message over 960 characters from --message-file reaches the assistant intact | P1 | e2e_cli | AC1 |
| assistant-chat-long-message_TC_002 | A message piped to `assistants chat <id> -` reaches the assistant | P1 | e2e_cli | AC2 |
| assistant-chat-long-message_TC_003 | The existing `<id> "<message>"` usage still sends the literal message and prints one reply | P1 | e2e_cli | AC5 |
| assistant-chat-long-message_TC_004 | `-f` still uploads an attachment alongside the message argument | P2 | e2e_cli | AC5 |
| assistant-chat-long-message_TC_005 | `-` with a terminal on stdin fails at once with a hint and sends nothing | P2 | e2e_cli | AC3 |
| assistant-chat-long-message_TC_006 | An open stdin pipe with no data ends after the 30-second idle timeout with a --message-file hint | P2 | e2e_cli | AC3 |
| assistant-chat-long-message_TC_007 | A missing --message-file path fails before any request | P2 | e2e_cli | AC4 |
| assistant-chat-long-message_TC_008 | A directory given to --message-file fails before any request | P2 | e2e_cli | AC4 |
| assistant-chat-long-message_TC_009 | An empty --message-file fails before any request | P2 | e2e_cli | AC4 |
| assistant-chat-long-message_TC_010 | A whitespace-only --message-file fails before any request | P2 | e2e_cli | AC4 |
| assistant-chat-long-message_TC_011 | A --message-file one byte over 1 MiB fails before any request and names the limit | P2 | e2e_cli | AC4 |
| assistant-chat-long-message_TC_012 | Stdin over 1 MiB fails before any request and names the limit | P2 | e2e_cli | AC4 |
| assistant-chat-long-message_TC_013 | --message-file combined with a literal message or `-` fails before any request | P2 | e2e_cli | AC4 |
| assistant-chat-long-message_TC_014 | --message-file without an assistant id fails with the full-form hint and does not open the picker | P2 | e2e_cli | AC4 |
| assistant-chat-long-message_TC_015 | `assistants chat -` without an assistant id fails with a hint and sends nothing | P3 | e2e_cli | AC4 |

### assistant-chat-long-message_TC_001 — A message over 960 characters from --message-file reaches the assistant intact

**Preconditions**

- one assistant registered in an isolated project config
- backend replaced by a local stub that records requests

1. write a 2000-character multi-line message to a file and run `assistants chat <id> --message-file <file>` → exit 0, the stub receives the chat request with text equal to the file content
2. check the reply is printed → stdout contains the stub reply

- Verification: exit code, recorded request body text equals file content, no argv message
- Disposition: automate — reported symptom: long message must reach the request without the command line

### assistant-chat-long-message_TC_002 — A message piped to `assistants chat <id> -` reaches the assistant

**Preconditions**

- one assistant registered in an isolated project config
- stub backend

1. pipe a multi-line message into `assistants chat <id> -` → exit 0, the stub receives text equal to the piped input

- Verification: exit code and recorded request text equal to stdin bytes
- Disposition: automate — stdin channel is a documented success path

### assistant-chat-long-message_TC_003 — The existing `<id> "<message>"` usage still sends the literal message and prints one reply

**Preconditions**

- one assistant registered
- stub backend

1. run `assistants chat <id> "hello literal"` → exit 0, the stub receives text "hello literal", stdout has the reply once

- Verification: exit code, request text, reply count in stdout
- Disposition: automate — AC5 regression guard for existing usage

### assistant-chat-long-message_TC_004 — `-f` still uploads an attachment alongside the message argument

**Preconditions**

- one assistant registered
- a small attachment file in the temp project
- stub backend that accepts uploads

1. run `assistants chat <id> "see attached" -f <file>` → the stub receives an upload request, and the chat request carries text "see attached" with one file name

- Verification: recorded upload and chat requests
- Disposition: automate — -f semantics must not change

### assistant-chat-long-message_TC_005 — `-` with a terminal on stdin fails at once with a hint and sends nothing

**Preconditions**

- stdin attached to a pseudo-terminal

1. run `assistants chat <id> -` under a pseudo-terminal → exit 1 within seconds, stderr names the terminal and --message-file, no request

- Verification: exit code, elapsed time, stderr text, request count 0
- Disposition: automate — AC3 TTY rule

### assistant-chat-long-message_TC_006 — An open stdin pipe with no data ends after the 30-second idle timeout with a --message-file hint

**Preconditions**

- stdin is an open pipe that never writes or closes

1. run `assistants chat <id> -` with an idle pipe → exit 1 after about 30 seconds, stderr names --message-file, no request

- Verification: exit code, elapsed time between 28 and 40 seconds, stderr, request count 0
- Disposition: automate — AC3 idle timeout

### assistant-chat-long-message_TC_007 — A missing --message-file path fails before any request

**Preconditions**

- the path does not exist

1. run `assistants chat <id> --message-file <missing>` → exit 1, stderr says the message file was not found, no request

- Verification: exit code, stderr, request count 0
- Disposition: automate — AC4 error before network

### assistant-chat-long-message_TC_008 — A directory given to --message-file fails before any request

**Preconditions**

- the path is a directory

1. run `assistants chat <id> --message-file <dir>` → exit 1, stderr says it is not a regular file, no request

- Verification: exit code, stderr, request count 0
- Disposition: automate — AC4 error before network

### assistant-chat-long-message_TC_009 — An empty --message-file fails before any request

**Preconditions**

- a zero-byte file

1. run `assistants chat <id> --message-file <empty>` → exit 1, stderr says the message is empty, no request

- Verification: exit code, stderr, request count 0
- Disposition: automate — AC4 empty source

### assistant-chat-long-message_TC_010 — A whitespace-only --message-file fails before any request

**Preconditions**

- a file holding only spaces, tabs and newlines

1. run `assistants chat <id> --message-file <blank>` → exit 1, stderr says the message is empty, no request

- Verification: exit code, stderr, request count 0
- Disposition: automate — AC4 whitespace-only source

### assistant-chat-long-message_TC_011 — A --message-file one byte over 1 MiB fails before any request and names the limit

**Preconditions**

- a file of 1048577 bytes

1. run `assistants chat <id> --message-file <big>` → exit 1, stderr names the 1048576-byte limit, no request

- Verification: exit code, stderr contains 1048576, request count 0
- Disposition: automate — AC4 cap

### assistant-chat-long-message_TC_012 — Stdin over 1 MiB fails before any request and names the limit

**Preconditions**

- 1048577 bytes piped to stdin

1. pipe 1048577 bytes into `assistants chat <id> -` → exit 1, stderr names the 1048576-byte limit, no request

- Verification: exit code, stderr contains 1048576, request count 0
- Disposition: automate — AC4 cap on stdin

### assistant-chat-long-message_TC_013 — --message-file combined with a literal message or `-` fails before any request

**Preconditions**

- a valid message file

1. run `assistants chat <id> "literal" --message-file <file>` → exit 1, stderr says --message-file sets the message, no request
2. run `assistants chat <id> - --message-file <file>` with piped stdin → exit 1, same error, no request

- Verification: two invocations: exit codes, stderr, request count 0
- Disposition: automate — AC4 conflicting sources

### assistant-chat-long-message_TC_014 — --message-file without an assistant id fails with the full-form hint and does not open the picker

**Preconditions**

- a valid message file
- no terminal on stdin

1. run `assistants chat --message-file <file>` → exit 1, stderr shows `codemie assistants chat <assistant-id> --message-file <path>`, no request, no prompt

- Verification: exit code, stderr, request count 0
- Disposition: automate — AC4 source without id

### assistant-chat-long-message_TC_015 — `assistants chat -` without an assistant id fails with a hint and sends nothing

**Preconditions**

- piped stdin with text

1. pipe text into `assistants chat -` → exit 1, stderr asks for an assistant id, no request

- Verification: exit code, stderr, request count 0
- Disposition: automate — AC4 stdin marker bound to the id slot

