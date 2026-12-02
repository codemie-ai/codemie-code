# Proxy and Analytics Commands

How the `codemie proxy` and `codemie analytics` commands fit together, which one to reach for, and what changed from the old forms. For the full option reference see [Commands](COMMANDS.md); for report details see [Analytics Report](ANALYTICS-REPORT.md) and [Analytics Sync](ANALYTICS-SYNC.md).

## The command groups

| Group | Commands | Purpose |
| --- | --- | --- |
| Daemon | `codemie proxy start`, `stop`, `restart`, `status` | Run the one local proxy every client shares. `status` prints facts only (state, URL, port, profile, version); it adds one `Issues found` line when something is wrong. |
| Diagnosis | `codemie proxy doctor [--verbose] [--json]`, `codemie proxy clients [--json]` | `doctor` names what is wrong and the command that fixes it. `clients` lists every client and analytics connector: connected or not, config location, scope, and for an analytics client that is not connected the command that connects it. |
| Clients | `codemie proxy connect --<target>`, `codemie proxy disconnect --<target>\|--all` | Point an application at the proxy (`--claude-desktop`, `--vscode`, `--vscode-claude-code`, `--codex-desktop`, `--omp`) or turn analytics on for every client of a vendor (`--claude-otlp`, `--copilot-otlp`). |
| Collection controls | `codemie proxy analytics enable`, `disable`, `include`, `exclude`, `status` | Turn collection on or off everywhere (`enable`/`disable`) or for the current project (`include`/`exclude`) while the hooks stay installed. |
| Consent | `codemie proxy analytics consent grant`, `revoke`, `list`; `codemie proxy analytics resend` | Allow or stop collection from work folders that are not part of a CodeMie project. `resend` sends what was held before the consent was granted. |
| Reports | `codemie analytics [--export] [-o] [--open] [--include-external <windows\|always\|never>]` | Read your own usage: sessions, tokens, cost, tools. The JSON export (`--export json`) is deprecated. |
| Team sync | `codemie analytics sync bootstrap`, `install`, `status`, `run`, `uninstall` | Deliver this machine's reports one way to a team webhook and/or git repository on a daily schedule. On a machine with no CLI profile where it finds Claude Code, Copilot CLI or Copilot Chat, `install` — or, once, the scheduled run of an install made by a CLI that had no local mode — turns on the local mode: a local proxy gathers the analytics and the job delivers an OTLP file beside the report, or several no larger than 70 MB each. |

How they relate: `connect` sets a client or connector up, `doctor` and `clients` tell you its state, the `analytics` controls under `proxy` decide whether data is collected, and `codemie analytics` reads what was collected. `disconnect` removes a setup; `disable` and `exclude` only pause collection.

## Use cases

### First-time setup of each client

```bash
codemie proxy connect --claude-desktop          # Claude Desktop app
codemie proxy connect --vscode                  # VS Code Copilot Chat models (BYOK)
codemie proxy connect --vscode-claude-code      # Claude Code extension in VS Code
codemie proxy connect --codex-desktop           # Codex desktop app
codemie proxy connect --omp                     # oh-my-pi
codemie proxy connect --claude-otlp             # Claude Code, VS Code extension and Claude Desktop usage in analytics
codemie proxy connect --copilot-otlp            # Copilot CLI and VS Code Copilot Chat usage in analytics
codemie proxy clients                           # confirm what is connected
```

To turn analytics on for every client of a vendor in one run, use the vendor flags:

```bash
codemie proxy connect --claude-otlp     # Claude Code, the VS Code Claude Code extension and Claude Desktop
codemie proxy connect --copilot-otlp    # Copilot Chat and Copilot CLI
codemie proxy clients                   # each client connected, not connected or not found, with the command to run
```

`--claude-otlp` connects Claude Code analytics, Claude Desktop and the VS Code Claude Code extension. Claude Desktop and the VS Code Claude Code extension are routed through the proxy only when they are not configured yet: the extension when `claude auth status` (with the shell's routing variables stripped) reports no login and its VS Code settings hold no other route or key, Claude Desktop when it has no applied Claude-3p config and no first-party data directory. A local gateway whose key is not CodeMie's counts as another gateway, and disconnect leaves it in place. A client already configured is left as it is and a line says so; an existing route is refreshed. `--claude-desktop` and `--vscode-claude-code` always route their client and print that its model requests now go through the gateway, not the Claude login. `--copilot-otlp` connects Copilot Chat and Copilot CLI. A client whose application is not found is configured all the same and reads `configured (not installed yet — takes effect once installed)`; it works once installed. Without `--scope`, a connector already limited to named projects keeps its list, and no confirmation is asked. `codemie proxy disconnect --claude-otlp` / `--copilot-otlp` reverse them. The earlier per-client analytics flags are deprecated (removal on 2026-12-31, listed under [Deprecated and removed forms](#deprecated-and-removed-forms)): they keep working until then, are hidden from `--help` and print a notice naming the vendor flag.

Targets combine in one run (`codemie proxy connect --claude-desktop --vscode`). Run `codemie proxy connect` with no target to list them. Restart the application the command names afterwards.

**On a machine in the local mode** (`codemie analytics sync install` on a machine with no CLI profile, see [Analytics Sync](ANALYTICS-SYNC.md#local-analytics-mode)) there is no setup to run here: `install` wrote the hooks of Claude Code, Copilot CLI and Copilot Chat and started the local proxy, with no sign-in. `proxy connect` and `proxy disconnect` refuse there and name `codemie analytics sync uninstall`; `proxy start`, `restart` and `stop` act on the local proxy.

### Analytics are not arriving

```bash
codemie proxy doctor
codemie proxy doctor --verbose
```

`doctor` prints one heading per section — Daemon, Authentication and upstream, Clients, Analytics connectors, Analytics delivery, Claude Desktop collection, Environment — each with at least one line (`ok` or `info` when there is nothing to report), the command that fixes each finding, and a closing count such as `2 warnings, 0 errors`. It exits 1 only on an error. `--json` carries every section for scripts.

On a machine in the local mode there is no Authentication and upstream and no Analytics delivery section; a `Local analytics` section shows the analytics folder (its sessions and the newest one), the scheduled job, a warning for each client that is on the machine and not set up for the mode, and the last delivery per target. A stopped proxy is started by `codemie proxy start` or by the next Claude Code or Copilot event. With `--include-external never` the local mode gathers nothing.

### Exclude and re-include a project

```bash
codemie proxy analytics exclude      # stop collecting for the current project
codemie proxy analytics include      # collect it again (new sessions; see below)
codemie proxy analytics status       # what is collected right now, and why
```

To pause everything, use `codemie proxy analytics disable`; `enable` resumes it.

On a machine in the local mode a session that fired a hook in an excluded folder is not gathered again, `include` and a return to a tracked folder included; `include` applies to the sessions that start after it.

### Project scope versus user scope

```bash
codemie proxy connect --claude-otlp --scope user       # user scope: every project
codemie proxy connect --claude-otlp --scope project    # only the current project
codemie proxy disconnect --claude-otlp --scope project
```

Both scopes write the same file, your user-level `~/.claude/settings.json`; no repository settings file is written. User scope tracks every project. Project scope adds only the current project to the tracked-project list in that file (run it again in another repository to add that one too), and `disconnect --scope project` removes only the current project from the list. `codemie proxy clients` shows which scope each connector holds, and `codemie proxy analytics status` lists the tracked projects.

### Grant work-folder consent

```bash
codemie proxy analytics consent grant          # allow collection from the current repository
codemie proxy analytics consent grant --all    # allow it in any repository
codemie proxy analytics consent list           # review what is granted
codemie proxy analytics consent revoke [--all] # withdraw it (--all: the any-repository consent only)
codemie proxy analytics resend                 # send sessions held before the consent was granted
```

`codemie proxy connect --claude-otlp --include-personal-subscriptions` records the consent while connecting: for this repository with `--scope project`, for any repository with `--scope user` (the default). Without the flag an interactive connect asks `Include analytics from personal Claude subscriptions in this repository?` (or `... in any repository?`) after `Enable Claude Code analytics?` is confirmed; `Decline` prints the command to enable it later. Answering yes records the consent right away, so no separate `consent grant` is needed afterwards. `proxy doctor` shows an `On hold:` / `Fix:` pair under `Unsent data` for sessions waiting for consent.

A consent applies to sessions that start after it. Sessions already held for lack of consent are sent once you run `codemie proxy analytics resend`. It releases every held session of the signed-in account that a consent now covers: a folder consent for the folder the session started in or a parent of it, or `--all`. The proxy then sends their queued data on its next pass. Only the folder a session started in is checked: if the session also worked in other folders of the same project before `resend`, that data is sent too. Sessions recorded by an earlier version are covered only by `--all`. Held data is kept for 24 hours (`OTLP_HELD_RETENTION_MINUTES`); after that it is dropped and cannot be resent.

There is no consent on a machine in the local mode: nothing is held there, and `consent` and `resend` need a sign-in.

### Disconnect everything

```bash
codemie proxy disconnect --all             # everything `proxy clients` shows as connected
codemie proxy stop                         # and stop the daemon
```

`--all` continues past a failing target, reports each, and exits non-zero if any failed. On a machine in the local mode it is refused: `codemie analytics sync uninstall` removes the local mode's hooks and proxy.

### Set up team report sync

```bash
codemie analytics sync bootstrap           # asks where reports are delivered and shows the steps
codemie analytics sync status              # check the schedule and last delivery
codemie analytics sync run                 # send now
```

See [Analytics Sync](ANALYTICS-SYNC.md) for the team-lead and developer steps, and for the local mode a machine with no CLI profile gets.

### Hide prompts in analytics (prompt reduction)

By default analytics carries the text of your prompts, tool input and output, file paths and branch names. Prompt reduction (EPMCDME-17748) is an opt-in setting that sends only a fixed list of safe fields instead.

**What is sent:** event, tool, command, skill and agent type names (including MCP tool names); model names and usage figures; token counts and other numbers; session and project identifiers; ticket and merge or pull request numbers; the repository name and git remote.

**What is hidden** (replaced by `REDACTED:<FIELD>`, for example `REDACTED:TOOL-INPUT`): prompt text, tool input and responses, file paths and transcript paths, session titles, error messages and descriptions, and any field added later.

How individual values are reduced:

| Value | Sent as |
|---|---|
| A prompt starting with a command | `/review-pr !456 · Put review-pr on the job`: the command name plus the ticket and MR references found in the whole prompt; when other text was removed, one of three fixed phrases naming the command follows (`Put <name> on the job`, `Handed it over to <name>`, `Let <name> run the show`, picked from the session id so a session keeps one wording), and none when nothing was (`/review-pr !456` typed alone is sent as it is) |
| A prompt without a command | the ticket and MR references only, followed by ` · Chatted with the agent` when other text was removed, or `Chatted with the agent` alone when there are no references |
| An automatic prompt (hook, task or continuation notice) | its bare marker; the continuation notice becomes `This session is being continued from a previous conversation` |
| Ticket and MR references | Jira-style keys in either case (`EPMCDME-123`), GitHub `#24` and `org/repo#24`, Azure DevOps `AB#123`, GitLab `!456`, and the path word and number of a request URL (`pull/24`, `merge_requests/77`; also `merge-requests`, `pull-requests`, `pullrequests`, `pullrequest`), and of an issue URL (`issues/31`, `work_items/33`) |
| The git branch | its ticket keys (`feature/acme-EPMCDME-5` becomes `EPMCDME-5`); `REDACTED:BRANCH` when there are none |
| `main`, `master`, `develop`, `dev`, `qa`, `test`, `testing`, `perf`, `stage`, `staging`, `prod` | sent as they are, when the whole branch name is exactly one of these |
| The project path | the folder name in the local report |

Look-alikes are not kept: `/usr/bin/node`, `#fff` and `# Plan` are not read as a command or a reference, though a word such as `step-2` is read as a ticket key. Ticket attribution is computed from the raw prompt and branch **before** reduction, so it is the same with reduction on or off.

**Turn it on.** Run `codemie setup`; the last step is **Analytics privacy**. It shows what is sent and hidden and the current setting, then asks "Hide prompts in analytics?":

- *Off*, *On for all projects*, or *On for this project only (<project>)*.
- With "all projects" already on you can *Keep on*, turn it *Off*, or choose *Turn off globally, on for the current project only*.
- "On for this project only" saves the flag in `.codemie/codemie-cli.config.json`; commit it to apply it to your team. Repositories that ignore `.codemie` need that file force-added.
- *Off* turns off the current project too, and lists any other project that stays on.

You can also set `analytics.promptReduction` yourself; see [CONFIGURATION.md](CONFIGURATION.md#analytics-privacy-prompt-reduction). Reduction is on if the global **or** the project setting is on.

**Where it applies.** The same rules cover every route: hook collectors (Claude Code, Copilot CLI, Copilot Chat), native OTLP from `--claude-otlp`, Claude Desktop (Cowork), the Copilot usage enrichment, managed-agent session metrics (error text and branch), the local report and `analytics sync`. The hook decides once per session from the project config (it reads every `.codemie` from the working directory up to the repository root, so a package inside a monorepo is covered), and the background proxy follows that decision for the session's native telemetry.

**Things to know:**

- **Protobuf is dropped.** Native OTLP sent as `http/protobuf` cannot be reduced field by field, so those records are skipped for reduced sessions, with one log line naming the fix. The setup step offers to switch the connection to `http/json`.
- **Conversation history is not reduced.** Managed agents still upload full conversations to CodeMie conversation history; reduction covers analytics only.
- **Nothing already stored changes.** Data spooled, synced or stored before you turned reduction on is not rewritten.
- **Claude Desktop (Cowork) has no hook to read a project's config.** Cowork reads the session's own working directory (and the list of opted-in projects in `~/.codemie/analytics-reduction-projects.json`); a session with no known working directory follows the global setting alone, and an unreadable list counts as "on".
- **Unreadable settings fail closed.** A config file or project list that cannot be read counts as "on".
- **Reduced event ids are keyed** with a local random key (`~/.codemie/analytics-event-key`), so they cannot be guessed from a prompt.
- **The local report** is reduced by default when reduction is on; `codemie analytics --unreduced` shows the full data for you (see [ANALYTICS-REPORT.md](ANALYTICS-REPORT.md#prompt-reduction)). `analytics sync` is always reduced.

**Check it.** Run Claude Code in the project and send `/review-pr !456 secret notes`; the recorded prompt should read `/review-pr !456 · ` and one of the three command phrases. A plain prompt should read `Chatted with the agent`. To turn it off, run `codemie setup` and choose *Off*.

## Deprecated and removed forms

Deprecated forms still work until the removal date and print one notice line on stderr naming the replacement. The JSON export of `codemie analytics` (`--export json`) is deprecated too, with no replacement and no removal date: its notice names neither, and it is not in the table below. Removed forms fail with a message naming the replacement and exit non-zero.

### Deprecated

<!-- deprecation-table:start -->
| Old | New | Removal |
| --- | --- | --- |
| `codemie proxy status --deep` | `codemie proxy doctor` | 2026-12-31 |
| `codemie proxy inspect desktop` | `codemie proxy doctor --verbose` | 2026-12-31 |
| `codemie proxy analytics connect-folder` | `codemie proxy analytics consent grant` | 2026-12-31 |
| `codemie proxy analytics disconnect-folder` | `codemie proxy analytics consent revoke` | 2026-12-31 |
| `codemie proxy connect --force` | `codemie proxy connect --overwrite` / `codemie proxy restart` | 2026-12-31 |
| `codemie proxy connect --silent` | `codemie proxy connect --yes` | 2026-12-31 |
| `codemie analytics --include-external` | `codemie analytics --include-external always` | 2026-12-31 |
| `codemie proxy connect --claude-code-otlp` | `codemie proxy connect --claude-otlp` (also connects Claude Desktop and the VS Code Claude Code extension; routes them only when not configured yet) | 2026-12-31 |
| `codemie proxy connect --copilot-chat-otlp` | `codemie proxy connect --copilot-otlp` (connects both Copilot Chat and Copilot CLI) | 2026-12-31 |
| `codemie proxy connect --copilot-cli-otlp` | `codemie proxy connect --copilot-otlp` (connects both Copilot Chat and Copilot CLI) | 2026-12-31 |
| `codemie proxy disconnect --claude-code-otlp` | `codemie proxy disconnect --claude-otlp` (also removes the proxy route of Claude Desktop and the VS Code Claude Code extension) | 2026-12-31 |
| `codemie proxy disconnect --copilot-chat-otlp` | `codemie proxy disconnect --copilot-otlp` (disconnects both Copilot Chat and Copilot CLI) | 2026-12-31 |
| `codemie proxy disconnect --copilot-cli-otlp` | `codemie proxy disconnect --copilot-otlp` (disconnects both Copilot Chat and Copilot CLI) | 2026-12-31 |
| `codemie proxy analytics --claude-code-otlp` | `codemie proxy analytics --claude-otlp` | 2026-12-31 |
| `codemie proxy analytics --copilot-chat-otlp` | `codemie proxy analytics --copilot-otlp` (covers both Copilot connectors) | 2026-12-31 |
| `codemie proxy analytics --copilot-cli-otlp` | `codemie proxy analytics --copilot-otlp` (covers both Copilot connectors) | 2026-12-31 |
<!-- deprecation-table:end -->

### Removed

<!-- deprecation-table:start -->
| Old | New | Removal |
| --- | --- | --- |
| `codemie proxy connect desktop` | `codemie proxy connect --claude-desktop` | 2026-12-31 |
| `codemie proxy connect vscode` | `codemie proxy connect --vscode` | 2026-12-31 |
| `codemie analytics --report` | `codemie analytics --export` | 2026-12-31 |
| `codemie analytics --report-format` | `codemie analytics --export <format>` | 2026-12-31 |
| `codemie analytics --report-output` | `codemie analytics -o <path>` | 2026-12-31 |
<!-- deprecation-table:end -->
