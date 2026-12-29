# Native `codemie msgraph` CLI Commands — Story

**Date**: 2026-12-14
**Status**: Approved
**Architecture review**: intent, 2026-12-14, 9ca9ed8552cd
**Ticket**: [EPMCDME-19071](https://jiraeu.epam.com/browse/EPMCDME-19071)

---

## Context

- The Microsoft 365 skill (`msgraph`) runs a standalone 2,128-line script (`msgraph.js`) with 17 commands and about 80 flags. It covers mail, calendar, SharePoint, Teams chats and channels, OneDrive, OneNote, Planner, To Do, meeting transcripts and AI insights, people, org chart and token claims. Every SKILL.md example calls `node …/msgraph.js`.
- Sign-in is already OAuth authorization code + PKCE in the system browser. It uses CodeMie's public client (`3d7688c6-…e922`), tenant `common`, and a loopback redirect `http://localhost:<port>` with no path. The token is cached in `~/.ms_graph_token_cache.json` (mode 0600), and other skills read that file too. The README still describes device-code login, which is stale.
- Today `--json` returns raw Graph objects, which cost a lot of tokens. Only `me` has a trimmed shape. There is no field selection, unified search, read-only escape hatch, 503 retry, or fake-Graph switch for tests. Every write except a mail draft runs right away, including when an agent runs it unattended.
- `codemie sdk …` is the existing model for a native command family: subcommands per area, a human-readable default with `--json`, and one error document on stdout when `--json` is used. `program.ts` registers top-level commands, and help and shell completion pick up new ones automatically.
- Echo's `echoctl` (external reference, `msgraph-cli-reference.md`) proves the target design: small stable output shapes, dry-run-by-default writes, headless refusal, AI disclosure, message bodies from a file, per-entity search, and a loopback fake Graph for tests.

---

## Complexity

**Size**: XL (27/36) · **Recommended flow**: split into children (see children/)

It replaces a 2,128-line, 17-command script with new TypeScript Graph auth, transport, output and safety layers plus 14 command groups (25+ new files). It touches authentication and a shared token file, and spans CLI, service, persistence, external and plugin-content layers. Split into 2 subtasks (user: at most two):

| # | Subtask | Scope | Depends on | Recommended flow |
|---|---|---|---|---|
| 1 | Foundation and communication commands (EPMCDME-19073, implemented in PR #1018) | auth, request handling, output contract, write safety and launcher headless, fake-Graph switch; `auth`, `me`, `search`, `mail`, `calendar`, `teams`, `meetings`, `people`, `graph` | — | L (25/36) · sdlc-standard |
| 2 | [Files and tasks commands, and skill migration](children/files-tasks-and-skill/story.md) | `drive` (with upload sessions), `sharepoint`, `onenote`, `planner`, `todo`; SKILL.md/README rewrite; remove `msgraph.js` and replace its tests | 1 | L (22/36) · sdlc-standard |

---

## Story

**As a** CodeMie user who works with Microsoft 365 through an AI agent (or directly in the terminal), **I want** a native `codemie msgraph …` command family with compact output and safe writes **so that** the agent reads my mail, calendar, Teams, files and tasks with far fewer tokens and never sends anything on my behalf without my explicit approval.

---

## Background

Today the agent drives Microsoft 365 through a large standalone script whose JSON output is raw Graph payloads. A single mail list can cost thousands of tokens, and nothing in the output says what matters. Writes (mail, Teams posts, calendar invites, uploads, task changes) run immediately, so an agent can send a message the user never saw. The script also sits outside the CodeMie CLI: it has no shared conventions, no proper tests of sign-in or retries, and its README is stale. Making it a native, typed command family gives one maintained implementation, a stable contract the skill can rely on, and a safety model that fits agent use.

---

## Command Contract

Product-level contract the implementation and the skill must agree on. The command and flag names are part of the contract. How they are implemented is not.

### Global behaviour (every command)

| Flag / rule | Behaviour |
|---|---|
| default output | Compact text, one line per item: the most useful fields plus a short id. A footer reads `(<shown> of <total|more> — use --limit / --page)` when results are cut |
| `--json` | Prints the stable shape for the command (shapes below), never raw Graph |
| `--fields a,b,c` | With `--json`, keeps only the listed top-level fields. An unknown field is an error that lists the valid ones |
| `--limit N` | Caps the number of items (each command has its own default and hard maximum); `--all` follows paging up to the command's hard cap |
| `--page <token>` | Continues from the `next` token a cut-off result printed |
| times | `--json`: ISO-8601 UTC (`…Z`). Text: the local time with a zone label, as today |
| errors | Text: one line on stderr. `--json`: `{"status":"error","error":{"code","message","hint"}}` on stdout. Named codes include `not_signed_in` (hint: `codemie msgraph auth login`), `scope_not_granted` (hint: a tenant admin must consent; signing in again does not help), `write_refused`, `invalid_input`, `graph_error` |
| exit codes | `0` ok (including a dry run) · `1` Graph or input error · `2` not signed in, or the tenant has not granted a scope · `3` write refused (headless) |
| retries | 429 is retried on every command. 503 is retried only on reads. Up to 3 times, honouring `Retry-After` (at most 60 s). A write that gets 503 is reported, not sent again, with a hint to check Sent Items or the chat |

### Write safety (every command that changes data)

| Rule | Behaviour |
|---|---|
| dry run | Without `--yes`, prints `{sent:false, would:{…recipients/target, subject, text…}, next:"Nothing was sent. Show the user exactly this; run the same command with --yes only after they agree."}` and changes nothing |
| headless | With `CODEMIE_MSGRAPH_HEADLESS=1`, `--yes` is refused (exit 3) with a hint to use a draft. Drafts are always allowed. The CodeMie launcher sets it automatically for runs nobody can answer (`--task`, `--silent`, `CODEMIE_NO_PROMPTS=1`); users may also set it by hand |
| body | Message text comes from `--file <markdown>` (converted to HTML) or `--text "<short>"`. An empty body is refused. The dry run shows the same text that would be sent |
| AI disclosure | `--ai <model>` appends an italic line saying the message was written or edited by that model |
| recipients | Every address is validated. Comma-separated lists are split |
| clean failure | When sending a draft fails, the draft is deleted so retries don't pile up |

### Command surface

| Group | Commands (key flags) | Replaces in `msgraph.js` |
|---|---|---|
| `auth` | `login [--force]`, `logout`, `status`, `claims` (upn, tenant, granted scopes) | `login`, `logout`, `status`, `claims` |
| `me` | `me` | `me` |
| `search` | `search <q> [--in mail,chats,files] [--from who] [--days N] [--limit 10]` | — (new) |
| `mail` | `list [--folder] [--unread] [--search q] [--from] [--days N]` · `read <id> [--thread] [--full]` · `send --to --cc --bcc --subject (--file\|--text) [--attach] [--ai] [--yes]` · `reply <id> [--all] (--file\|--text) [--ai] [--yes]` · `draft --to … [--attach] [--html]` | `emails` (all modes) |
| `calendar` | `events [--from --to \| --days N]` · `event <id>` · `create --title --start --end [--attendees --location --timezone] [--yes]` · `availability [--start --end]` · `respond <id> accept\|tentative\|decline [--comment] [--yes]` | `calendar` |
| `teams` | `chats [--with text]` · `read <chat> [--days N]` · `send (--chat id \| --to email \| --self) (--file\|--text) [--ai] [--yes]` · `list [team]` · `channel <team> <channel> [--days N] [--replies]` · `replies <team> <channel> <msg>` · `post <team> <channel> [--subject] [--mention email,…] [--yes]` · `members <team>` · `user <email>` | `teams`, `channels` |
| `meetings` | `list [--from --to --subject]` · `transcript <join-url\|event-id\|meeting-id> [--vtt] [--out]` · `insights <meeting>` | `transcripts` |
| `drive` | `list [path]` · `info <ref>` · `download <ref> [--out]` · `upload <file> <dest-path> [--yes]` (files over 4 MB go through an upload session) | `onedrive` |
| `sharepoint` | `sites [--search q]` · `site <id\|host:/path>` · `drives <site>` · `list <drive> [--path] [--recursive --max N]` · `download <ref> [--out]` | `sharepoint` |
| `onenote` | `notebooks` · `sections <nb>` · `pages <section>` · `read <page>` · `search <q>` · `create --section --title (--file\|--text) [--yes]` | `onenote` |
| `planner` | `plans` · `tasks (--mine \| --plan id)` · `buckets <plan>` · `task <id>` · `create --plan --title [--bucket --due --assign] [--yes]` · `complete <id> [--yes]` | `planner` |
| `todo` | `lists` · `tasks <list>` · `create --list --title [--due] [--yes]` · `complete <list> <task> [--yes]` | `todo` |
| `people` | `find <q> [--contacts] [--limit 8]` · `org [--manager] [--reports]` | `people`, `org` |
| `graph` | `get <path> [--select a,b] [--top N]` (read-only, GET only) | — (new) |

### Default and maximum item counts

| Command | Default `--limit` | Hard cap (`--all`) |
|---|---|---|
| `mail list`, `teams chats`, `planner tasks`, `todo tasks`, `onenote pages`, `meetings list` | 10 | 200 |
| `calendar events` | 20 (default window: next 7 days) | 500 |
| `teams read`, `teams channel` | 30 | 400 |
| `drive list`, `sharepoint list` | 50 | 200 per folder; `--recursive --max` 1000 |
| `search` | 10 per kind | 50 per kind |
| `people find` | 8 | 25 |
| other lists | 20 | 200 |

`<ref>` for files accepts three forms: a search/list `ref` (`drives/<d>/items/<i>`), a OneDrive path, or an item id.

### Stable JSON shapes (`--json`)

| Shape | Fields |
|---|---|
| mail | `id, conversation, subject, from{name,email}, to[{name,email}], at, preview, text` (new part of the body only, unless `--full`), `files[]`, `invite, auth` (`pass\|fail\|none`: the receiving server's own verdict, DMARC first; `none` when it gave none, as for internal mail)`, url` |
| event | `id, subject, start, end, allDay, organizer{name,email}, attendees[{name,email,response}], location, online{joinUrl}, response, cancelled, url` |
| chat | `id, kind` (`oneOnOne\|group\|meeting`)`, topic, members[{name,email}], last{at,from,text≤200}, url` |
| chat message | `id, at, from, text, files[]` |
| channel post | `id, at, from, subject, text, replies[{at,from,text}]` |
| person | `name, emails[], title, department, company, office` |
| drive item | `id, name, folder, size, at, by, url, ref` |
| task (planner/todo) | `id, title, status, due, assignees[], bucket, list, url` |
| search result | `{query, results:[{kind, id, summary, …kind fields}], errors:[{kind, message}]}` |
| dry run | `{sent:false, would, next}`; after `--yes`: `{sent:true, id, url, …}` |

---

## Acceptance Criteria

**Command family and skill**

- [ ] AC1: Given CodeMie is installed, when the user runs `codemie msgraph --help` or `codemie msgraph <group> --help`, then every group and command in the Command Contract is listed with its flags, and shell completion offers them.
- [ ] AC2: Given the bundled msgraph skill, when an agent loads SKILL.md, then every example uses `codemie msgraph …`, the skill explains `--json`/`--fields`/`--limit` and the dry-run → confirm → `--yes` routine, and no example references `msgraph.js`.
- [ ] AC3: Given the codemie-code repository after this change, when it is searched, then `msgraph.js` and its script-based tests are gone, and the README describes browser sign-in (not device code) and the scopes actually requested.
- [ ] AC4: Given each of the 17 `msgraph.js` commands, when its capability is invoked through the mapped `codemie msgraph` command, then it returns the same information (parity), covering mail conversation ordering, recursive drive listing, channel replies, the teams-list fallback and calendar time-zone labels.

**Sign-in and token**

- [ ] AC5: Given a user already signed in through `msgraph.js` (an existing `~/.ms_graph_token_cache.json` without `client_id`) and the default client configured, when they run any `codemie msgraph` read, then it succeeds without a new sign-in.
- [ ] AC6: Given no token, when the user runs `codemie msgraph auth login`, then the system browser opens the Microsoft sign-in, and on success the cache is written atomically with mode 0600 from creation, including `client_id`, and `auth status` shows the account, client id, tenant and expiry.
- [ ] AC7 (negative): Given a cached token whose `client_id` differs from the configured one, or has no `client_id` while a non-default client is configured, or a cache file that is unreadable or partly written, when any command runs, then it is treated as signed out (`not_signed_in`), never as a crash.
- [ ] AC8 (negative): Given no valid token and a non-interactive run (an agent, or no TTY), when a data command runs, then no browser opens, and it exits `2` with `not signed in — run: codemie msgraph auth login`.
- [ ] AC9 (negative): Given a token whose granted scopes lack the one a command needs, when that command runs, then it exits `2` with `scope_not_granted`, names the missing scope, and says a tenant admin must consent (signing in again does not help), instead of printing a raw 403.

**Token-efficient output**

- [ ] AC10: Given any list command, when it runs without `--json`, then it prints one compact line per item, no more items than the command's default limit, and, if results were cut, a footer with the shown count and how to get more.
- [ ] AC11: Given any command with `--json`, when it runs, then the output matches that command's stable shape, and no raw Graph field (`@odata.*`, `body.content` HTML, etc.) appears (except `graph get`, which prints Graph's JSON as returned, `@odata.nextLink` included).
- [ ] AC12: Given `--json --fields id,subject,from`, when a mail list runs, then each item contains only those fields. Given an unknown field, the command fails with exit `1` and lists the valid fields.
- [ ] AC13: Given `mail read <id> --thread`, when the thread has quoted history, then each message's `text` holds only its new part, the messages come oldest first, and `--full` returns the whole body.

**New capabilities**

- [ ] AC14: Given `search "<q>" --in mail,chats,files --days 7`, when one entity type fails (for example, files not permitted), then the hits from the other types are returned and the failure is listed in `errors`, with exit `0`.
- [ ] AC15: Given `graph get /me/mailFolders --select id,displayName`, when it runs, then Graph's JSON for that path is printed. Given a path that does not start with `/`, contains `..`, or targets another host, it is refused with exit `1` and nothing is requested.
- [ ] AC16: Given an invite in the calendar, when the user runs `calendar respond <id> accept --yes`, then the invite is answered, and without `--yes` only the dry run is printed.
- [ ] AC17: Given a Teams meeting the user attended, when they run `meetings transcript <join-url>`, then the transcript is printed as plain text (`--vtt` gives VTT, `--out` saves a file). When the organiser is external or the scope is missing, the error says which.
- [ ] AC18: Given a file larger than 4 MB, when the user runs `drive upload <file> <path> --yes`, then it is uploaded through an upload session and the drive item is returned.

**Write safety**

- [ ] AC19: Given any write command (mail send/reply, Teams send/post, calendar create/respond, drive upload, OneNote create, Planner/To Do create/complete), when it runs without `--yes`, then it prints the dry run (`sent:false`, `would`, `next`), exits `0`, and makes no change in Microsoft 365.
- [ ] AC20 (negative): Given `CODEMIE_MSGRAPH_HEADLESS=1`, when a write runs with `--yes`, then it is refused with exit `3` and a hint to use a draft, while `mail draft` still succeeds.
- [ ] AC20b (negative): Given an agent started with `codemie claude --task "…"` (or `--silent`, or `CODEMIE_NO_PROMPTS=1`), when it runs `codemie msgraph mail send … --yes`, then nothing is sent and it exits `3`, while `codemie msgraph mail draft …` succeeds. In an interactive or ACP IDE session the same `--yes` send goes out.
- [ ] AC21 (negative): Given an empty `--file`, an invalid recipient address, or `--file` and `--text` together, when a write runs, then it fails with exit `1` before any request is made.
- [ ] AC22: Given `--ai "<model>"` on a write, when it is sent, then the message ends with an italic AI-disclosure line, and the dry run shows the same line.

**Reliability and testability**

- [ ] AC23: Given Graph answers 429 (any command) or 503 (a read) with `Retry-After`, when the command runs, then it retries up to 3 times, waiting as told (at most 60 s), and fails with a clear message after that.
- [ ] AC23b (negative): Given a write that Graph answers with 503, when it runs with `--yes`, then it is not sent again, and the error says the outcome is unknown and where to check (Sent Items, the chat, the channel).
- [ ] AC24: Given `CODEMIE_MSGRAPH_TEST_GRAPH=http://127.0.0.1:<port>` pointing at a loopback fake Graph, when commands run, then every request goes to it, and a non-loopback value, a real sign-in, or a non-Graph host is refused.
- [ ] AC25 (negative): Given any command at any log level, when it runs, then no access token, refresh token or authorization code appears in logs, process arguments or error output.

---

## Out of Scope

- NG1: Changing the codemie-public-skills copy of the msgraph skill. A follow-up story switches its SKILL.md to `codemie msgraph` and removes its `msgraph.js`; until then it keeps working as today.
- NG2: Old `msgraph.js` flag forms (`emails --unread`, `teams --chats`, …) are not kept as aliases.
- NG3: `$batch` multi-request reads, colleague photos (`User.ReadBasic.All`), and org-domain detection.
- NG4: Per-tenant client id or tenant override in the CodeMie profile (an environment override is enough).
- NG5: Encrypting the token cache at rest; it stays a 0600 plain file shared with other skills.
- NG6: Echo's notes-to-self (`48:notes`) and mail-to-self shortcuts beyond `teams send --self`.

---

## Decisions

- D1: What happens to `msgraph.js` once `codemie msgraph` exists? → CLI only: the bundled skill calls only `codemie msgraph …` and `msgraph.js` is removed from this repo; the public-skills mirror is retired separately — user
- D2: Which write-safety model? → Dry run unless `--yes` for every write; refused under `CODEMIE_MSGRAPH_HEADLESS` (drafts allowed); bodies from `--file`/`--text`; `--ai` disclosure — user
- D3: Which new capabilities are in scope? → Unified search, `graph get` escape hatch, invite answers and meeting transcripts, mail threads (new part only, sender auth) and large uploads via upload session — user
- D4: Default output? → Compact text, one line per item; `--json` gives stable shapes, `--fields` selects fields, `--limit`/`--page` cap and page — user
- D5: Where is the token kept? → The same `~/.ms_graph_token_cache.json`, with an added `client_id`, written atomically with mode 0600; a `client_id` mismatch counts as signed out — user
- D6: Do data commands open the browser on their own when signed out? → Only in an interactive terminal. In an agent or non-TTY run they exit `2` and point to `auth login`, which always opens the browser on the user's machine — proposed by PO: `canPromptUser()` is false for every launched agent (technical-analysis §2, Purpose C), and a browser popping up mid-command surprises the user
- D7: Which scopes are requested at sign-in? → The same delegated scope set as today, so existing consents keep working; commands check the token's granted scopes and name a missing one (AC9) — proposed by PO: avoids forcing tenant re-consent (technical-analysis §2, Purpose B)
- D8: How are the client id and tenant overridden? → `CODEMIE_MSGRAPH_CLIENT_ID` / `CODEMIE_MSGRAPH_TENANT` environment variables; defaults unchanged — proposed by PO: Echo exposes both overrides (reference §2.2); NG4 keeps profile settings out. With an override the token file is still shared, so tools on the default client (the public-skills script) will need their own sign-in
- D9: Exit codes? → `0` ok/dry run, `1` error, `2` auth or scope, `3` headless refusal — proposed by PO: `claims` already exits `2` when signed out (technical-analysis §2); distinct codes let the agent branch without parsing text

- D10: Which cached tokens count as valid? → A token without `client_id` is accepted only when the default client is configured; an unreadable or partly written file counts as signed out — proposed by PO: architecture review (AR-2)
- D11: How does the agent tell "sign in again" from "ask an admin"? → Named error codes `not_signed_in` and `scope_not_granted` under exit `2`, each with its own hint — proposed by PO: architecture review (AR-4)
- D12: How much does a command return by default? → Each list command has a stated default and hard cap (table above) — proposed by PO: architecture review (AR-5), caps from the Echo reference §3.4
- D13: Are writes retried on 503? → No: 503 is retried only on reads; a write reports an unknown outcome so a message is never sent twice — proposed by PO: architecture review (AR-6)
- D15: Should the launcher switch the headless refusal on by itself? → Yes: it sets `CODEMIE_MSGRAPH_HEADLESS=1` for `--task`, `--silent` and `CODEMIE_NO_PROMPTS=1` runs; interactive and ACP IDE sessions are unaffected; the variable stays a manual override (AR-1) — user
- D16: What happens to the public-skills sync? → The bundled skill in codemie-code becomes the source and is no longer synced from codemie-public-skills; a follow-up story migrates the public copy (AR-3) — user
- D14: What is the fake-Graph switch called? → `CODEMIE_MSGRAPH_TEST_GRAPH`, loopback only — proposed by PO: architecture review

---

## Open Questions

- None

---

## Sources

- `msgraph-cli-reference.md` — Echo `echoctl` Microsoft Graph reference (`/Users/Vadym_Vlasenko/AI/projects/other/echo/docs/proposals/msgraph-cli-reference.md`)
- `technical-analysis.md` — codebase research for this story
