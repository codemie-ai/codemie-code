# EPMCDME-17807 — Claude Desktop: detect an existing gateway setup and let the user import it on connect

**Ticket**: EPMCDME-17807 (https://jiraeu.epam.com/browse/EPMCDME-17807)
**Status**: Ready for dev (Jira); labels Horizon1, codemie_core, sdlc-po-approved
**Source**: Jira description, copied verbatim in substance on 2026-11-26

## Context

- `codemie proxy connect --claude-desktop` writes CodeMie's gateway into whichever Claude Desktop gateway profile is currently applied, in place. A user's own gateway profile has its gateway address, key, models and allowed hosts replaced. Allowed hosts become "all hosts". The custom-gateway guard only protects the implicit `--claude-otlp` route, and that route skips such a Desktop instead of reusing its setup.
- Connect keeps only the user MCP servers whose names it recognises. In a live reproduction (2026-11-23, main), 3 of 4 user servers were dropped with no message. Claude Desktop itself accepts the dropped names: `Company Jira` (space) and `github.enterprise` (dot) loaded and tried to connect in gateway mode. A lowercase `notion` was also swapped for CodeMie's bundled `Notion`.
- Disconnect cannot restore the user's earlier setup. No backup is kept, and the profile is left with no gateway at all. Extra fields in Desktop's profile index are lost on connect. When no profile is applied, connect creates a second "CodeMie Proxy" profile next to an existing one. Users who connected with today's version already have CodeMie's gateway stored under their own profile name.
- Plugins in gateway mode: Desktop never loads claude.ai account plugins in gateway mode (observed live). The only plugin sources there are the gateway profile's own settings: plugin marketplaces (verified to install in gateway mode), the user-added marketplace switch and the user-added plugin switch. CodeMie writes none of these today, so a CodeMie profile has no plugins.
- What survives a profile switch in gateway mode (verified live, 2026-11-23, four switches between a user profile, a copy of it and a profile without marketplaces):
  - Installed plugins follow the applied profile's marketplace list. Switching to a profile that lists the same marketplace keeps them ("already current"). Switching to a profile without it makes Desktop delete the marketplace and its plugins from disk. Switching back reinstalls them from the source.
  - MCP sign-ins are stored per server name outside the profiles, so they survive the switch while the server keeps its name.
  - Gateway mode uses one local account for every gateway profile. Its sessions, projects, scheduled tasks and plugin installs stay in place across profile switches. The Claude login keeps its projects and sessions under a different account, so they never appear in gateway mode.
- Claude Desktop seals gateway API keys into the macOS Keychain on startup and rewrites the profile's key field. A key copied from another profile cannot be treated as a plain value.

## Story

**As a** Claude Desktop user who already set up a gateway with their own MCP servers, plugins and projects, **I want** `codemie proxy connect --claude-desktop` to show me what it found in my setup and let me choose what to import into the CodeMie gateway **so that** what I rely on keeps working, nothing changes without my say, and disconnect gives my setup back.

## Background

Teams that already run Claude Desktop in gateway mode, often with company MCP servers and plugin marketplaces, lose that setup when they connect CodeMie. Their profile is overwritten, some MCP servers disappear without a word, plugins vanish, and disconnect leaves Desktop broken. That pushes users to avoid connecting CodeMie, or to rebuild their setup by hand after every connect. A connect that detects what exists, asks before importing it and loses nothing is needed for Claude Desktop analytics and proxy rollout.

## Acceptance Criteria

**Detect and decide**

- AC1: Given a user-created gateway profile exists in Claude Desktop, applied or not, when the user runs `codemie proxy connect --claude-desktop`, then connect lists what it found by category, with counts and names: MCP servers, plugin marketplaces and plugin switches, other profile settings, and projects (information only, see AC13).
- AC2: Given connect listed what it found, when it runs in an interactive terminal, then it asks the user, one category at a time, whether to import that category into the CodeMie profile, and imports only the categories the user accepts.
- AC3: Given more than one user gateway profile exists and none is applied, when the user connects interactively, then connect asks which profile to import from; a `--from <profile>` option selects it without asking.
- AC4: Given connect runs with no interactive terminal, when no import option is passed, then it imports nothing from the user's setup and prints what was found and the option that imports it; an option selects categories, and a source when needed.

**Import without loss**

- AC5: Given the user accepted MCP servers, when connect finishes, then every user server is in the CodeMie profile with its name and settings unchanged, including names with spaces, dots or a different letter case. Servers that CodeMie itself manages are not treated as user servers.
- AC5a: Given a user MCP server has the same name as an organisation server published through CodeMie, apart from letter case or not, when the user connects, then the organisation's entry is kept, the user's entry is not added, and connect names the collision.
- AC6: Given the user accepted plugin marketplaces and switches, when the user connects and restarts Desktop, then the same marketplaces and switches are in the CodeMie profile, their installed plugins stay installed, and MCP sign-ins for carried-over servers still work without signing in again.
- AC7: Given the user accepted other profile settings, when connect finishes, then those settings are carried over unchanged, except the gateway connection settings that CodeMie owns.
- AC7a (negative): Given the user's profile limits which hosts Cowork may reach, when the user connects, then the CodeMie profile keeps that list, adds only the hosts the CodeMie gateway needs, names each added host, and never allows all hosts.
- AC8: Given a user gateway profile is applied, when the user connects, then that profile's file is left unchanged and the CodeMie profile becomes the applied one. Every other field of Desktop's profile index is unchanged.
- AC9: Given a "CodeMie Proxy" profile already exists, when the user connects again, then that profile is reused and updated, and no duplicate CodeMie profile is created.
- AC10: Given no user gateway profile exists, when the user connects, then the CodeMie profile turns on the user-added marketplace and plugin switches, and connect tells the user that claude.ai account plugins do not carry over into gateway mode and how to add them back.
- AC10a: Given Claude Desktop uses a user gateway profile, when the user runs `codemie proxy connect --claude-otlp`, then Desktop goes through the same detect-and-import flow as with `--claude-desktop` (AC1-AC10) instead of being skipped.

**Disconnect**

- AC11: Given connect switched the applied profile away from a user profile, when the user runs `codemie proxy disconnect --claude-desktop`, then the user's profile becomes the applied one again, unchanged, and their MCP servers and plugins work as before connect. Every other field of the profile index is unchanged.
- AC17: Given a user profile holds CodeMie's gateway but connect's record does not mark it as CodeMie's (left by an earlier connect version), when the user connects, then connect does not offer it as a source or restore target and tells the user to enter their earlier gateway values in Desktop again.
- AC18: Given the user applied a different profile in Desktop while connected, when the user disconnects, then disconnect leaves that profile applied and only removes what CodeMie wrote.

**Failure and reporting**

- AC12 (negative): Given a user profile or Desktop's profile index cannot be read or parsed, when the user connects, then connect changes nothing, applies no new profile, and reports which file it could not read.
- AC13: Given the user has projects and sessions, when the user connects, then connect tells the user that projects from an earlier gateway profile stay available, and that projects from the Claude login do not appear in gateway mode. Connect offers no project import.
- AC14 (negative): Given an item the user chose to import cannot be carried over, when connect finishes, then it names each skipped item and why; nothing is dropped silently.
- AC14a (negative): Given the source profile lists plugin marketplaces, when the user declines to import them, then before applying the CodeMie profile connect warns that Desktop will remove those marketplaces' installed plugins, and names them.
- AC15 (negative): Given the user declines every category, when connect finishes, then the CodeMie profile holds only CodeMie's settings and the user's profile is still left unchanged.
- AC16: Given connect or disconnect finishes, when the user reads its output, then it says which profile is applied, what was imported and from which profile, and that Desktop must be restarted.

## Out of Scope

- NG1: A CodeMie-provided plugin marketplace (CodeMie's own plugins in Desktop gateway mode) — a follow-up story once that marketplace exists.
- NG2: Bringing claude.ai account plugins into gateway mode. Claude Desktop does not load them there, and CodeMie cannot change that.
- NG3: Switching Claude Desktop between login and gateway modes. The user still chooses gateway mode in Desktop.
- NG4: Other clients (Codex Desktop, VS Code, Claude Code). Their connectors are unchanged.
- NG5: Removing orphaned sealed keys from the macOS Keychain.

## Decisions

- D1: Problem covers overwrite of a custom gateway profile, silent loss of user MCP servers, no restore on disconnect, and missing plugins in gateway mode, all reproduced live on 2026-11-23 — user.
- D2: Leave an existing user profile untouched. Build or reuse one "CodeMie Proxy" profile that holds what the user imports, make it the applied profile, and re-apply the user's profile on disconnect — user.
- D3: CodeMie's own plugins are not in this story; it carries over only the user's existing marketplaces and switches — user.
- D4: Detect any previously set-up gateway profile, applied or not — user.
- D5: With no earlier gateway profile, the CodeMie profile turns on both user-added switches and prints a note about account plugins — proposed by PO.
- D6: The user decides what is imported, per category (plugins, MCP servers, settings), after connect shows what it detected — user.
- D7: When several profiles exist and none is applied, ask the user or take `--from <profile>`; never pick silently by file date — proposed by PO (architecture review: Desktop's own rewrites move file dates).
- D8: No interactive terminal and no import option: import nothing and print what was found and how to import it — proposed by PO.
- D9: Other fields in Desktop's profile index stay unchanged on connect and disconnect (AC8, AC11) — proposed by PO (architecture review).
- D10: Connect keeps a record of the CodeMie profile, the import source and the profile applied before connect, in CodeMie's state next to the managed-MCP record. A profile holding CodeMie's gateway that is not CodeMie's by record is never a source or restore target. If the user switched away from the CodeMie profile, disconnect leaves that choice alone — user (architecture review recommendation).
- D11: A user MCP server with the same name as an organisation server: the organisation's entry wins, and connect names each collision — user.
- D12: When the user's profile limits Cowork hosts: keep the user's list, add only the hosts the CodeMie gateway needs, name each added host; never widen to all hosts — user.
- D13: Installed plugins and MCP sign-ins survive the switch when the CodeMie profile lists the same marketplaces and server names; a profile without a marketplace makes Desktop delete its plugins, so connect warns before that happens (AC14a) — live check 2026-11-23.
- D14: Projects cannot and need not be imported. Connect only informs (AC13) — live check 2026-11-23.
- D15: `--claude-otlp` also runs the same detect-and-import flow instead of skipping that Desktop — user.
- D16: The CodeMie-marketplace follow-up owner and recording of marketplaces CodeMie added are deferred to NG1 — user.

## Open Questions

- None
