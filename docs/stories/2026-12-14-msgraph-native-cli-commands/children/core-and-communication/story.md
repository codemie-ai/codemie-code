# `codemie msgraph` foundation and communication commands — Story

**Date**: 2026-12-14
**Status**: Approved
**Ticket**: [EPMCDME-19073](https://jiraeu.epam.com/browse/EPMCDME-19073)
**Parent**: ../../story.md

---

## Context

- The parent story replaces the `msgraph.js` skill script with a native `codemie msgraph` command family. This subtask delivers the shared foundation and the communication groups. The sibling subtask `files-tasks-and-skill` builds on it.
- Sign-in is already browser PKCE with CodeMie's public client and the shared `~/.ms_graph_token_cache.json` (mode 0600, no `client_id` today). No Microsoft Graph code exists in TypeScript yet.
- `codemie sdk …` is the model for a native command family (subcommands per area, `--json`, one error document on stdout).
- The CodeMie launcher already knows when a run can't ask anyone (`--task`, `--silent`, `CODEMIE_NO_PROMPTS=1`), but it passes only `CODEMIE_AGENT` to agents, and interactive sessions set that too.
- `msgraph.js` stays in place and the skill keeps using it until the sibling subtask ships. This subtask adds commands; it removes nothing.

---

## Complexity

**Size**: L (25/36) · **Recommended flow**: sdlc-standard

New TypeScript Graph foundation (auth with a shared token file, transport, output contract, write safety, launcher headless) plus nine command groups; it touches authentication and has no existing TS template.

---

## Story

**As a** CodeMie user who works with Microsoft 365 through an AI agent, **I want** `codemie msgraph` to sign me in and to read and send mail, calendar, Teams and meeting content with compact output and approval-gated writes **so that** the agent spends far fewer tokens and never sends anything I haven't approved.

---

## Background

This is the first of two subtasks of the parent story. It lays down everything the whole command family shares: sign-in and token compatibility, request handling (retries, paging), the output contract (compact text, stable `--json` shapes, `--fields`, `--limit`/`--page`), write safety (dry run, `--yes`, headless refusal set by the launcher, AI disclosure) and a fake-Graph switch for tests. It also ships the communication groups agents use most.

---

## Scope (from the parent's Command Contract)

- Global behaviour, write safety, default and maximum counts, and the stable shapes for mail, event, chat, chat message, channel post, person, search result and dry run: as in the parent's Command Contract.
- Groups: `auth`, `me`, `search`, `mail`, `calendar`, `teams`, `meetings`, `people`, `graph`.
- Launcher: set `CODEMIE_MSGRAPH_HEADLESS=1` for `--task`, `--silent` and `CODEMIE_NO_PROMPTS=1` runs.

---

## Acceptance Criteria

**Command family**

- [ ] AC1: Given CodeMie is installed, when the user runs `codemie msgraph --help` or `codemie msgraph <group> --help`, then the groups `auth, me, search, mail, calendar, teams, meetings, people, graph` and their commands are listed with their flags, and shell completion offers them.
- [ ] AC2: Given each of the `msgraph.js` commands `login, logout, status, claims, me, emails, calendar, teams, channels, transcripts, people, org`, when its capability is invoked through the mapped `codemie msgraph` command, then it returns the same information (parity), covering mail conversation ordering, channel replies, the teams-list fallback and calendar time-zone labels.

**Sign-in and token**

- [ ] AC3: Given a user already signed in through `msgraph.js` (a cache without `client_id`) and the default client configured, when they run any `codemie msgraph` read, then it succeeds without a new sign-in.
- [ ] AC4: Given no token, when the user runs `codemie msgraph auth login`, then the system browser opens the Microsoft sign-in, the cache is written atomically with mode 0600 from creation, including `client_id`, and `auth status` shows the account, client id, tenant and expiry.
- [ ] AC5 (negative): Given a cached token whose `client_id` differs from the configured one, or that has no `client_id` while a non-default client is configured, or a cache file that is unreadable or partly written, when any command runs, then it is treated as signed out (`not_signed_in`) and does not crash.
- [ ] AC6 (negative): Given no valid token in a non-interactive run (an agent, or no TTY), when a data command runs, then no browser opens, and it exits `2` with `not_signed_in` and the hint `codemie msgraph auth login`.
- [ ] AC7 (negative): Given a token that lacks a scope a command needs, when the command runs, then it exits `2` with `scope_not_granted`, names the scope, and says a tenant admin must consent.

**Token-efficient output**

- [ ] AC8: Given any list command in scope, when it runs without `--json`, then it prints one compact line per item, no more than the command's default limit, and a footer when results were cut.
- [ ] AC9: Given any command in scope with `--json`, when it runs, then the output matches its stable shape with no raw Graph fields, except `graph get`, which prints Graph's JSON as returned.
- [ ] AC10: Given `--json --fields id,subject,from`, when `mail list` runs, then each item has only those fields. Given an unknown field, the command exits `1` and lists the valid fields.
- [ ] AC11: Given `mail read <id> --thread`, when the thread has quoted history, then each message's `text` holds only its new part, the messages come oldest first, each message carries its sender-authentication verdict, and `--full` returns the whole body.

**New capabilities**

- [ ] AC12: Given `search "<q>" --in mail,chats,files --days 7`, when one entity type fails, then the other types' hits are returned and the failure is listed in `errors`, with exit `0`.
- [ ] AC13 (negative): Given `graph get` with a path that does not start with `/`, contains `..`, or targets another host, when it runs, then it is refused with exit `1` and nothing is requested.
- [ ] AC14: Given an invite, when the user runs `calendar respond <id> accept --yes`, then it is answered. Without `--yes`, only the dry run is printed.
- [ ] AC15: Given a Teams meeting the user attended, when they run `meetings transcript <join-url>`, then the transcript is printed as text (`--vtt` gives VTT, `--out` saves a file). An external organiser or a missing scope is named in the error.

**Write safety**

- [ ] AC16: Given any write in scope (mail send/reply, Teams send/post, calendar create/respond), when it runs without `--yes`, then it prints `sent:false`, `would` and `next`, exits `0`, and changes nothing.
- [ ] AC17 (negative): Given an agent started with `codemie claude --task "…"` (or `--silent`, or `CODEMIE_NO_PROMPTS=1`), when it runs `codemie msgraph mail send … --yes`, then nothing is sent and it exits `3`, while `mail draft` succeeds. In an interactive or ACP IDE session the same send goes out.
- [ ] AC18 (negative): Given an empty `--file`, an invalid recipient, or both `--file` and `--text`, when a write runs, then it exits `1` before any request.
- [ ] AC19: Given `--ai "<model>"`, when a message is sent, then it ends with an italic AI-disclosure line, and the dry run shows the same line.

**Reliability and testability**

- [ ] AC20: Given a 429 (any command) or a 503 (a read) with `Retry-After`, when a command runs, then it retries up to 3 times, waiting at most 60 s each time, and then fails clearly.
- [ ] AC21 (negative): Given a write answered with 503, when it runs with `--yes`, then it is not sent again, and the error says the outcome is unknown and where to check.
- [ ] AC22: Given `CODEMIE_MSGRAPH_TEST_GRAPH` set to a loopback fake Graph, when commands run, then every request goes there. A non-loopback value, a real sign-in or a non-Graph host is refused.
- [ ] AC23 (negative): Given any command at any log level, when it runs, then no token or authorization code appears in logs, process arguments or error output.

---

## Out of Scope

- NG1: The `drive`, `sharepoint`, `onenote`, `planner` and `todo` groups, upload sessions, the SKILL.md/README rewrite and removing `msgraph.js`. These are in the sibling subtask `files-tasks-and-skill`.
- NG2–NG6: As in the parent story (public-skills copy, old flag aliases, `$batch`/photos/org domains, profile-level client override, token encryption, notes-to-self).

---

## Decisions

- D1–D16: Inherited from the parent story (`../../story.md`), including D2/D15 (write safety and launcher headless), D5/D10 (token file), D9/D11 (exit and error codes), D12 (limits), D13 (no 503 retry on writes), D14 (test switch).
- D17: Where does the shared foundation live? → In this subtask, so the sibling only adds command groups on top of it — user (split choice)

---

## Open Questions

- None
