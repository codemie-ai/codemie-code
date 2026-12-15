# Microsoft Graph Skill for Claude Code

Work with your Microsoft 365 account from Claude Code: mail, calendar, Teams, meetings, OneDrive, SharePoint, OneNote, Planner, Microsoft To Do, contacts and the org chart. The skill runs the `codemie msgraph` command group of the CodeMie CLI.

---

## Quick Start

### 1. Install the CodeMie CLI

```bash
npm install -g @codemieai/code
```

### 2. Sign in (first time only)

```bash
codemie msgraph auth login
```

Your browser opens on the Microsoft sign-in page. The sign-in uses the authorization-code flow with PKCE and a loopback redirect on your own machine; nothing has to be typed anywhere else. The token is saved in a cache that other tools of yours can share, and it is renewed silently, so you sign in again only when it expires or you ask for it.

```bash
codemie msgraph auth status       # who is signed in
codemie msgraph auth login --force  # sign in again from scratch
codemie msgraph auth logout       # remove the cached token
codemie msgraph auth claims       # what the saved token may do
```

### 3. Ask Claude

- *"Show me my unread emails"*
- *"What meetings do I have this week?"*
- *"Find the Q4 report in SharePoint"*
- *"What did Alice send me in Teams?"*
- *"What is on my Planner list?"*

Claude uses this skill automatically.

---

## Commands

Every group has `--help`; every list command takes `--json`, `--fields`, `--limit`, `--all` and (except Planner lists) `--page`.

| Group | Commands |
|-------|----------|
| `auth` | `login`, `logout`, `status`, `claims` |
| `me` | your profile |
| `mail` | `list`, `read`, `send`, `reply`, `draft` |
| `calendar` | `events`, `event`, `availability`, `create`, `respond` |
| `meetings` | `list`, `transcript`, `insights` |
| `people` | `find`, `org` |
| `teams` | `chats`, `read`, `send`, `list`, `channel`, `replies`, `post`, `members`, `user` |
| `search` | mail, Teams chats and files in one query |
| `drive` | `list`, `info`, `download`, `upload` (OneDrive) |
| `sharepoint` | `sites`, `site`, `drives`, `list`, `download` (read and download only) |
| `onenote` | `notebooks`, `sections`, `pages`, `read`, `search`, `create` |
| `planner` | `plans`, `tasks`, `buckets`, `task`, `create`, `complete` |
| `todo` | `lists`, `tasks`, `create`, `complete` |
| `graph` | `get`: a raw read-only Graph request |

Commands that change something (send, post, create, respond, upload, complete) print a dry run
first and act only with `--yes`. `drive upload` and `planner complete` also take `--if-match`
with the value the dry run printed.

Exit codes: 0 success, 1 failure, 2 sign-in or permission needed, 3 a person is needed but the run is unattended.

---

## Examples

```bash
codemie msgraph mail list --unread --limit 20
codemie msgraph mail read MESSAGE_ID --thread
codemie msgraph mail draft --to colleague@company.com --subject "Monthly report" --file body.md --attach report.pdf
codemie msgraph calendar events --days 7
codemie msgraph calendar create --title "Design Review" --start 2026-03-20T14:00 --end 2026-03-20T15:00 --timezone Europe/Berlin
codemie msgraph meetings insights MEETING_ID
codemie msgraph drive list /Documents
codemie msgraph sharepoint sites --search "marketing"
codemie msgraph onenote notebooks
codemie msgraph planner tasks --mine
codemie msgraph todo lists
codemie msgraph search "budget" --in mail,files
```

---

## Token cache

The token cache is one file in your home directory, shared by every tool that signs in this way.
- Access tokens are renewed silently from the refresh token.
- `codemie msgraph auth logout` removes the cache.
- When the saved token lacks a permission a command needs, the command exits with code 2 and tells you to sign in again.

---

## Permissions

The sign-in asks for these Microsoft Graph delegated scopes. The set is fixed.

| Scope | Used for |
|-------|----------|
| `User.Read` | Profile, org chart |
| `Mail.Read` | Reading mail |
| `Mail.ReadWrite` | Drafts and attachments |
| `Mail.Send` | Sending mail |
| `Calendars.Read` | Reading events |
| `Calendars.ReadWrite` | Creating events, answering invites |
| `Files.Read` | OneDrive files |
| `Files.ReadWrite` | OneDrive uploads |
| `Sites.Read.All` | SharePoint sites and libraries |
| `Sites.ReadWrite.All` | Requested with the SharePoint scopes |
| `Chat.Read` | Teams chats |
| `Chat.ReadWrite` | Sending chat messages |
| `ChannelMessage.Read.All` | Channel posts (may need admin consent) |
| `ChannelMessage.Send` | Posting to channels |
| `OnlineMeetingTranscript.Read.All` | Meeting transcripts |
| `OnlineMeetings.Read` | Meeting list |
| `OnlineMeetingAiInsight.Read.All` | Copilot meeting insights (needs a Copilot license) |
| `People.Read` | People search |
| `Contacts.Read` | Outlook contacts |
| `offline_access` | Silent token renewal |
| `Notes.Read` | OneNote reading |
| `Notes.ReadWrite` | OneNote pages |
| `Tasks.ReadWrite` | Planner and Microsoft To Do |
| `Group.Read.All` | Planner plans live in groups |

If your organization restricts a scope, commands that need it fail with a permission message and exit code 2.

---

## Troubleshooting

**`command not found: codemie`**: install the CLI with `npm install -g @codemieai/code`.

**Not signed in, or the token expired**: run `codemie msgraph auth login`.

**A permission message**: your organization may restrict that Graph permission. Contact your IT admin.
