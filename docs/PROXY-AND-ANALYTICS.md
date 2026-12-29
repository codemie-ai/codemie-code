# Proxy and Analytics Commands

How the `codemie proxy` and `codemie analytics` commands fit together, which one to reach for, and what changed from the old forms. For the full option reference see [Commands](COMMANDS.md); for report details see [Analytics Report](ANALYTICS-REPORT.md) and [Analytics Sync](ANALYTICS-SYNC.md). For scripts, `codemie analytics health --json` prints one versioned result: [Analytics Health](ANALYTICS-HEALTH.md).

## The command groups

| Group | Commands | Purpose |
| --- | --- | --- |
| Daemon | `codemie proxy start`, `stop`, `restart`, `status` | Run the one local proxy every client shares. `status` prints facts only (state, URL, port, profile, version); it adds one `Issues found` line when something is wrong. |
| Diagnosis | `codemie proxy doctor [--verbose] [--json]`, `codemie proxy clients [--json]` | `doctor` names what is wrong and the command that fixes it. `clients` lists every client and analytics connector: connected or not, config location, scope, and for an analytics client that is not connected the command that connects it. |
| Clients | `codemie proxy connect --<target>`, `codemie proxy disconnect --<target>\|--all` | Point an application at the proxy (`--claude-desktop`, `--vscode`, `--vscode-claude-code`, `--codex-desktop`, `--omp`) or turn analytics on for every client of a vendor (`--claude-otlp`, `--copilot-otlp`). |
| Collection controls | `codemie proxy analytics enable`, `disable`, `include`, `exclude`, `status` | Turn collection on or off everywhere (`enable`/`disable`) or for the current project (`include`/`exclude`) while the hooks stay installed. |
| Consent | `codemie proxy analytics consent grant`, `revoke`, `list`; `codemie proxy analytics resend` | Answer, once per project, whether analytics from personal Claude subscriptions are sent ([Consent per project](#consent-per-project)). `resend` shows and releases what was held before a yes. |
| Reports | `codemie analytics [--export] [-o] [--open] [--include-external <windows\|always\|never>]` | Read your own usage: sessions, tokens, cost, tools. |
| Team sync | `codemie analytics sync bootstrap`, `install`, `status`, `run`, `uninstall` | Deliver this machine's reports one way to a team webhook and/or git repository on a daily schedule. |

How they relate: `connect` sets a client or connector up and saves where background sessions are reported ([The background destination](#the-background-destination)), `doctor` and `clients` tell you its state, the `analytics` controls under `proxy` decide whether data is collected, and `codemie analytics` reads what was collected. `disconnect` removes a setup; `disable` and `exclude` only pause collection.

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

`--claude-otlp` connects Claude Code analytics, Claude Desktop and the VS Code Claude Code extension. Claude Desktop and the VS Code Claude Code extension are routed through the proxy only when they are not configured yet: the extension when `claude auth status` (with the shell's routing variables stripped) reports no login and its VS Code settings hold no other route or key, Claude Desktop when it has no applied Claude-3p config and no first-party data directory. A local gateway whose key is not CodeMie's counts as another gateway, and disconnect leaves it in place. A client already configured is left as it is and a line says so; an existing route is refreshed. `--claude-desktop` and `--vscode-claude-code` always route their client and print that its model requests now go through the gateway, not the Claude login. `--copilot-otlp` connects Copilot Chat and Copilot CLI. A client whose application is not found is configured all the same and reads `configured (not installed yet — takes effect once installed)`; it works once installed. Without `--scope`, a connector already limited to named projects keeps its list, and no confirmation is asked. `codemie proxy disconnect --claude-otlp` / `--copilot-otlp` reverse them. The earlier per-client analytics flags are deprecated (removal on 2026-12-31, listed under [Deprecated and removed forms](#deprecated-and-removed-forms)): they keep working until then, are hidden from `--help` and print a notice naming the vendor flag. Routing Claude Desktop and the extension by `--claude-otlp` is deprecated as well: a run that routes or refreshes either app prints a notice naming `--claude-desktop` / `--vscode-claude-code`, and `disconnect --claude-otlp` lists the routed apps and asks before it removes their route ([Commands](COMMANDS.md#analytics-for-every-client-of-a-vendor)).

Targets combine in one run (`codemie proxy connect --claude-desktop --vscode`). Run `codemie proxy connect` with no target to list them. Restart the application the command names afterwards.

### Analytics are not arriving

```bash
codemie proxy doctor
codemie proxy doctor --verbose
```

`doctor` prints one heading per section — Daemon, Authentication and upstream, Clients, Analytics connectors, Analytics delivery, Claude Desktop collection, Environment — each with at least one line (`ok` or `info` when there is nothing to report), the command that fixes each finding, and a closing count such as `2 warnings, 0 errors`. It exits 1 only on an error. `--json` carries every section for scripts. `doctor` and `codemie proxy analytics status` also list every session the queue still holds, with its project, environment, last delivery and state (`Waiting for login`, `Waiting for consent`, `Rejected by backend`, `Not sent yet`) and the command that resolves it: see [per-session lines](COMMANDS.md#per-session-lines).

### Exclude and re-include a project

```bash
codemie proxy analytics exclude      # stop collecting for the current project
codemie proxy analytics include      # collect it again
codemie proxy analytics status       # what is collected right now, and why
```

To pause everything, use `codemie proxy analytics disable`; `enable` resumes it.

### Project scope versus user scope

```bash
codemie proxy connect --claude-otlp --scope user       # user scope: every project
codemie proxy connect --claude-otlp --scope project    # only the current project
codemie proxy disconnect --claude-otlp --scope project
```

Both scopes write the same file, your user-level `~/.claude/settings.json`; no repository settings file is written. User scope tracks every project. Project scope adds only the current project to the tracked-project list in that file (run it again in another repository to add that one too), and `disconnect --scope project` removes only the current project from the list. `codemie proxy clients` shows which scope each connector holds, and `codemie proxy analytics status` lists the tracked projects.

### The background destination

```bash
codemie proxy connect --claude-otlp --profile <name>   # save where background sessions are reported
codemie proxy status                                   # Analytics project: <project> (environment <URL>)
```

Background sessions are the ones the proxy daemon collects: native Claude Code, the VS Code Claude Code extension, Claude Desktop, Copilot CLI and Copilot Chat. They are reported to one **background destination** — a project, an environment and the owner of a login on it — that `proxy connect` saves by value in `~/.codemie/background-destination.json` when it connects one of them (`--claude-otlp`, `--copilot-otlp`, `--claude-desktop`, `--vscode-claude-code`). From then on these sessions are reported there whatever the profile, the folder or `proxy start|restart --profile` say later; the project sent on proxied model requests stays the profile's own. A connect with `--vscode`, `--codex-desktop` or `--omp` alone runs on its profile as before and saves no destination, and `proxy disconnect` keeps the saved destination and the consent answer. A launch on CodeMie inference (`codemie-claude`, `codemie-copilot` on an SSO profile, or with `--jwt-token` / `CODEMIE_JWT_TOKEN` whose token names an `email` or `preferred_username` claim) does not use it: it reports through its own session proxy to its launch profile's project, a JWT launch as the token's email (its username when it has none) ([session proxy](ARCHITECTURE-PROXY.md#615-session-proxy-analytics)), except Claude Code's own telemetry when you send it to [your own collector](#your-own-opentelemetry-collector-for-claude-code).

**The local folder.** The background proxy has one destination: a CodeMie project, or the local folder — never both. `codemie analytics sync install` makes the local folder the destination ([Analytics Sync](ANALYTICS-SYNC.md#the-local-folder)): the same file then holds a local-folder record, a local proxy with no login and no upstream gathers Claude Code, Copilot CLI and Copilot Chat into `~/.codemie/analytics/sessions/`, and nothing is sent to a backend. On such a machine every `proxy connect`, and `proxy start` or `restart` with `--profile`, builds the project's value and checks its access first, then prints ``Project `<project>` (`<environment URL>`) replaces the local folder. Sessions already stored are still delivered by the daily job; what the local proxy has not stored yet is dropped.`` and asks `Replace the local folder with this project?` (default No). `--yes` answers yes; without a terminal and without `--yes` nothing changes and the command exits 1. On yes the local proxy is replaced by the profile's and the project is saved. `proxy start` and `restart` without `--profile` start and restart the local proxy. The other way — a project replaced by the local folder — is asked by `sync install`, in a terminal only.

**Choosing the profile.** With nothing saved, connect takes `--profile`, else the profile an earlier connect recorded (`~/.codemie/proxy-connection.json`), else the only SSO-backed profile, else asks `Which profile should background sessions be reported with?` (without a terminal it stops and names the profiles; closing the list ends with `No profile was chosen. Nothing was changed.`). With no SSO-backed profile on the machine at all, connect in a terminal asks `No CodeMie SSO profile was found. Create one now?` and runs the SSO profile set-up of `codemie setup`, then goes on with the new profile; with `--yes` or without a terminal it stops and names `codemie setup`. `connect --yes` without `--profile`, with nothing saved and no recorded profile, still takes the active profile in place of the last two steps and prints a deprecation notice. The destination is that profile's CodeMie project from the global config and the environment and verified owner of its login. A profile with no project there — one that lives in a repository's config — takes the project the working folder resolves for it; it is saved by value, so every folder reports there afterwards. A profile with no project anywhere, or a login with no verified owner, stops connect with how to fix it and saves nothing.

**A recorded profile that is not the active one.** When the recorded profile differs from an active profile that is SSO-backed, connect without `--profile` does not take the recorded one silently. With a destination saved, and in the `codemie setup` reconnect, the recorded profile is kept even when a proxy runs on the active profile. Otherwise a proxy already running on the active profile is kept, with no question, `--yes` and no terminal included. Otherwise, in a terminal, with nothing saved and no `--yes`, it asks `Which profile should connect use?` with the active profile preselected; each choice names its role (`active profile`, `last connect`, or `running proxy` when a proxy runs on a third profile) and the project it reports to. Picking the recorded profile goes on as before and prints `codemie profile switch <recorded>` as the way to stop the question; closing the list ends with `No profile was chosen. Nothing was changed.` With `--yes`, without a terminal, or with a destination saved, connect keeps the recorded profile, asks nothing, and adds to the `Using profile` line, without `--verbose`, that the profile comes from the existing proxy connection, which profile is active and `codemie proxy connect --profile <active>`; with a destination saved it also says background analytics still go there. An active profile that is not SSO-backed, cannot be resolved or is the recorded one changes nothing. The `codemie setup` reconnect after a prompt-reduction change never asks and never changes the profile.

**Keeping or replacing it.** With a destination saved, connect without `--profile` keeps it and asks nothing — also from a folder where the recorded profile is not found: it goes on with the saved destination as it is and makes no request. A `--profile` that names another project, environment or login shows both (`Saved:` / `New:`) and asks `Replace the background destination?`; Decline prints `The background destination was not changed.` and changes nothing. When the environment or the login changes it adds `Open sessions' queued data is held up to 24 hours, then dropped.` `--yes` replaces it and says so in one line; without a terminal and without `--yes` connect stops. A saved file that cannot be read, or that holds an empty project, environment, owner or login address, stops connect: `The background destination record is unreadable: <path>. Nothing was changed.` — fix or delete it, then connect again.

**Access check.** Before it saves a new destination, connect asks CodeMie for the projects of the signed-in account (5 seconds, no retry); keeping the saved destination checks nothing. A project the account does not hold stops connect, `--yes` included: `The account <owner> signed in at <URL> does not hold project <project>, so background sessions cannot be reported there. Nothing was saved.`, with `codemie setup` to choose another project. A refused login (401, 403 or a redirect to the sign-in page) stops it too: `The login <owner> at <URL> was refused, so access to project <project> cannot be checked. Nothing was saved.`, with `codemie profile login --url <URL>`. A check that could not be made — the network, a timeout, an answer that is no user record — stops it as well: `Project access could not be checked: the projects of <owner> could not be fetched. Nothing was saved.` An answer that holds no project lists (a backend that sends none) lets connect go on with one line on stderr: `Project access was not checked: the projects of <owner> could not be fetched; project <project> is used as configured.` `proxy start` and `restart` with `--profile` over the local folder run the same check.

**Before and after.** A home upgraded from an earlier version, with a connection record and nothing saved, reports background sessions to the recorded profile's project until the next connect saves a destination; `proxy status` says `Background destination not saved yet`. With neither, background batches are held, and once connect saves a destination they are sent there within the 24 hours they are kept, subject to that project's consent answer. A session open when the destination moves to another environment or login takes the new destination's project for the rest of the session; across a project change on the same environment and login it keeps the project it started with.

**A stopped proxy.** With a destination saved, the next hook of a client starts a stopped proxy again whatever became of the profile the last connect recorded. A profile that lives in a repository's config is found from every folder: connect records the folder it was read from (`profileDir` in `~/.codemie/proxy-connection.json`), and a hook, a `proxy connect` with no `--profile`, or a `proxy restart` run elsewhere loads the profile from that folder — its own config, the project included. When the profile is gone — found neither from the working folder nor in the recorded one — the proxy is started from the saved destination — its environment and its login — and `proxy status` shows it running; a login that cannot be used shows as waiting for login, with its command. A proxy started this way has no project of its own, so the model requests it forwards carry no `X-CodeMie-Project`.

**What the commands print.** `proxy status` reports the destination after its `Project` line (the daemon's own project, which labels model requests). With one saved it prints `Analytics project: <project> (environment <environment URL>)`, whatever the daemon's profile; when no login of that environment is signed in as the destination's owner, `Background sessions are held (<n> session(s) held): no login for environment <URL> is signed in as <owner>, the destination's owner, so they wait for <owner>'s sign-in and are dropped <retention> after they were held — run: codemie profile login --url <the destination's login address>` (`<n>` counts the waiting sessions whose line names that owner: held for the destination or held with no destination; `<retention>` is the window the running daemon reports, else `OTLP_HELD_RETENTION_MINUTES`, default 24h; a saved destination with no owner keeps the earlier text, `no login for environment <URL> is signed in as the destination's owner`, counting every session waiting for a login), and when other waiting sessions record no account, `<n> other background session(s) wait for a login whose account is not recorded — run: codemie proxy analytics status`; sessions held under the owner's own login that started them are not counted there, since a new sign-in does not send them: `<n> background session(s) were held under <owner>'s login that started them, which is no longer signed in: a new sign-in does not send them, and they are dropped <retention> after they were held — run: codemie proxy analytics status`; then the consent answer for the project (`Consent for project <P>: yes`, `Consent for project <P>: no — its governed sessions are not sent`, the earlier "all folders" agreement, or `not answered`) and `<n> governed session(s) waiting for consent` with the command that releases them. A saved destination that cannot be read prints `Background destination cannot be read (<path>); background sessions are held until it is saved again — run: codemie proxy connect`. A home with a connection record and nothing saved yet (upgraded from an earlier version) prints `Analytics project: <name> (profile <p>)` for the recorded profile and `Background destination not saved yet — run codemie proxy connect to save it`; a home with neither prints `No background destination — run codemie proxy connect to choose one; background sessions are held until then`. While the running daemon was started by an older CLI it adds that the daemon does not know a stored consent "no", with `codemie proxy restart`. Nothing is printed when no analytics connector is connected. `proxy start`, `proxy connect`, `proxy restart` and `codemie proxy doctor` (under `Analytics connectors`) print the same report.

On a machine whose destination is the local folder, `proxy status` prints the local side in place of `Profile:` and `Project:` — the stored sessions, the scheduled job, a hook or a job whose recorded Node or script is gone or belongs to another CLI, a client found and not set up, the last run and the last delivery per target, and one row that counts the sessions of the lookback by state (`Sessions of the last 7 days: 3 not moved yet, 1 move not finished, 12 moved — 10 delivered, 2 not delivered yet`, the states with sessions only, or `… could not be counted`); `codemie proxy doctor --verbose` and `codemie proxy analytics status` print one line per session (when a part of them cannot be read — the sync settings, a target's last-sent marker, the local spool or the move markers — `codemie proxy analytics status` fails with that error and exits 1, and `--json` prints no document) (`<id> · local folder · moved <time> | not moved yet | move not finished · last delivery <target>: <time> | not delivered yet`); `move not finished` means the session's move into the folder is not finished: while its move marker is there the daily run leaves the session out and the line reads `not delivered yet`, and a marker that stays is cleared by `codemie analytics sync uninstall`. `codemie proxy doctor` shows the same rows under `Local analytics` in place of the sign-in and delivery sections, `codemie proxy analytics status` after its connector sections, and every hint names the `codemie analytics sync install` line the team lead shared.

### Your own OpenTelemetry collector for Claude Code

```bash
export CLAUDE_CODE_ENABLE_TELEMETRY=1
export OTEL_LOGS_EXPORTER=otlp OTEL_METRICS_EXPORTER=otlp OTEL_TRACES_EXPORTER=otlp
export CLAUDE_CODE_ENHANCED_TELEMETRY_BETA=1           # Claude Code sends traces only with this set
export OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
export OTEL_EXPORTER_OTLP_ENDPOINT=https://collector.example.com
codemie-claude                                         # Claude Code exports to your collector
```

When you send Claude Code's telemetry to a collector of your own, `codemie-claude` leaves it alone: the launch writes no OpenTelemetry settings, and Claude Code exports its logs, metrics and traces as you set them, with your `OTEL_SERVICE_NAME` and `OTEL_RESOURCE_ATTRIBUTES` unchanged. There is nothing to turn on in CodeMie. Claude Code sends traces only when `CLAUDE_CODE_ENHANCED_TELEMETRY_BETA` is on (`1`, `true`, `yes` or `on`): CodeMie's own settings turn it on, and with a collector of your own you set it yourself. Logs and metrics do not need it.

**What counts as your collector.** Three things together: the switch `CLAUDE_CODE_ENABLE_TELEMETRY` is on (`1`, `true`, `yes` or `on`); at least one of `OTEL_LOGS_EXPORTER`, `OTEL_METRICS_EXPORTER`, `OTEL_TRACES_EXPORTER` names `otlp`; and there is an address, or a protocol for the default local one — `OTEL_EXPORTER_OTLP_ENDPOINT` or a per-signal endpoint, or, with no endpoint at all, a protocol (`http/protobuf`, `http/json` or `grpc`) for every signal exported as `otlp`, from that signal's own `OTEL_EXPORTER_OTLP_<SIGNAL>_PROTOCOL` or from `OTEL_EXPORTER_OTLP_PROTOCOL`. They are read from the environment the launch starts in, from the `env` of your Claude Code user settings (`~/.claude/settings.json`, or the folder `CLAUDE_CONFIG_DIR` names) and from the managed settings — the `managed-settings.json` file, the `managed-settings.d` drop-in files beside it and, on macOS, the managed preferences (`com.anthropic.claudecode`). Several managed sources combine as in Claude Code: of the macOS managed preferences one profile counts, the per-user one before the device-level one; a variable set there wins over the files; and the `OTEL_EXPORTER_OTLP_*` variables and `OTEL_LOGS_EXPORTER` are taken from one of the two, the managed preferences when they set any of them. A repository's `.claude/settings.json` and `.claude/settings.local.json` are not read: Claude Code ignores the exporter variables there. A file you pass with `--settings` is not read either: a collector named only there is overridden by the launch's own settings, as before. The user settings are read whatever `--setting-sources` the launch is given: with `--setting-sources` leaving `user` out, Claude Code skips that file, while a collector kept only there still counts for the launch — it writes no settings and Claude Code exports nothing; keep the collector in the environment for such a launch. Server-managed settings and the Windows registry policy are not read either: with a collector set only there, the launch writes its own settings as before.

**What CodeMie still gets.** The session's metrics, its conversation and, on an SSO profile, its hook events go to the launch profile's project as before. Claude Code's own telemetry does not, so CLI Analytics has no active time, API timings, service-request tokens and cost, or skill names for such a session. To send the telemetry to CodeMie, unset the switch or the `otlp` exporters; removing the endpoint alone is not enough while a protocol is set.

**A connected machine.** After `codemie proxy connect --claude-otlp` or `codemie analytics sync install` set Claude Code up, your user settings hold CodeMie's own endpoint, and they win over the environment: the launch reports to CodeMie as before and your collector gets nothing. `codemie proxy disconnect --claude-otlp` or `codemie analytics sync uninstall` undoes it.

### Consent per project

```bash
codemie proxy analytics consent grant          # yes for the project of the background destination
codemie proxy analytics consent list           # the answers, and the older folder agreements
codemie proxy analytics consent revoke         # store a "no" for it
codemie proxy analytics resend                 # release sessions held before the yes
```

Claude Code sessions billed to a personal Claude subscription are sent only with consent. The consent is one answer, yes or no, per project, environment and login owner of the background destination, valid in every folder, stored in `~/.codemie/project-consent.json`. `codemie proxy connect --claude-otlp` asks it once, `Include analytics from personal Claude subscriptions for this project, in every folder?`, only when no answer is stored for the destination. Decline stores a "no": it is never asked again, the hooks are still written, and connect says these sessions are not reported, with `codemie proxy analytics consent grant`. A stored "no" stands against `--yes` and `--include-personal-subscriptions`, which then print a notice; `--yes` alone records no answer. An earlier all-repositories agreement becomes a yes for the chosen project at the next connect without a question; a folder-only agreement gives a new session no consent. A session already open under a folder agreement keeps it while the agreement is stored. Once the project has a yes, or while an all-repositories agreement stored for the same environment and login owner gives a new session of the project its consent, it keeps sending in any folder, whatever project the folder agreement names. With neither, under an agreement for its own project it keeps sending inside that folder, and under an agreement for another project it sends nothing until the project is answered. A "no", or the removal of the agreement, stops it. A consent that cannot be read stops nothing and sends nothing until it can be read.

`consent grant` (with a path, `--all`, or `--project` naming the destination's project) records a yes for the whole project, and a `--project` naming another project records nothing. `consent revoke` (with a path or `--all`) stores a "no" and also removes the old agreement it names; with no destination saved it removes the old agreement alone and says that no "no" was stored. The path and `--all` forms print a note that the answer covers the whole project. A revoke takes effect before the command returns: it stops the sessions the proxy already holds for consent and deletes their held data, so a later yes and `resend` release none of them. A session begun since the proxy's last pass is not stopped by it. A session whose held data could not be deleted (the proxy is busy with it, or a file could not be removed) is stopped all the same and nothing of it is sent; the command names it, and a second `consent revoke` deletes what is left, as does the next pass of a running proxy of this CLI version while the "no" stands. A session that could not be stopped, or whose record could not be read, makes the command exit non-zero and ask to run `codemie proxy analytics consent revoke` again before any grant; the "no" stays stored. A decline at the connect question does the same; a session that could not be stopped fails that step, which then does not print the line that names the grant command. `consent list` shows the answers and the old agreements. `proxy status` and `proxy doctor` show the answer for the destination's project and how many governed sessions wait for it.

A yes applies to the sessions that start after it, and to a session already open under a folder agreement that is still stored; a session stopped earlier stays stopped. `codemie proxy analytics resend` shows the background destination's environment and owner and each held session it would release, with its project and folder, and asks `Release <n> held sessions?`; Confirm releases only the sessions shown, and the proxy sends their queued data on its next pass. `--yes` asks nothing; an unattended run without `--yes` still releases and prints a deprecation notice (removal on 2026-12-31). Held data is kept for 24 hours (`OTLP_HELD_RETENTION_MINUTES`); after that it is dropped and cannot be resent.

### Disconnect everything

```bash
codemie proxy disconnect --all             # everything `proxy clients` shows as connected
codemie proxy stop                         # and stop the daemon
```

`--all` continues past a failing target, reports each, and exits non-zero if any failed.

### Set up team report sync

```bash
codemie analytics sync bootstrap           # asks where reports are delivered and shows the steps
codemie analytics sync status              # check the schedule and last delivery
codemie analytics sync run                 # send now
```

See [Analytics Sync](ANALYTICS-SYNC.md) for the team-lead and developer steps, and
[the local folder](ANALYTICS-SYNC.md#the-local-folder) for a team with no CodeMie backend.

### Hide prompts in analytics (prompt reduction)

By default analytics carries the text of your prompts, tool input and output, file paths and branch names. Prompt reduction (EPMCDME-17748) is an opt-in setting that sends only a fixed list of safe fields instead.

**What is sent:** event, tool, command, skill and agent type names (including MCP tool names); model names and usage figures; token counts and other numbers; session and project identifiers; ticket and merge or pull request numbers; the repository name and git remote.

**What is hidden** (replaced by `REDACTED:<FIELD>`, for example `REDACTED:TOOL-INPUT`): prompt text, tool input and responses, file paths and transcript paths, session titles, error messages and descriptions, and any field added later. Object keys follow the same rule as values: a key that is not a single identifier-like token becomes the key `REDACTED:<FIELD>` (the parent field, never the key's text; `REDACTED:KEY` at the top level of a record) with its count kept. Entries that land on one key are merged: numbers are summed, objects merged, arrays concatenated, a number replaces a string, otherwise the first value stays. A name containing a space is treated as free text and replaced too, in these keys and in `skill_name`, `subagent_type`, `agent_type` and `scope_name`, unless the tool (Claude Code or Copilot) has shown it is real: a skill or agent whose call succeeded keeps its name (`my skill`). The start of a tool call is sent before that is known, so there such a name is still replaced; the end event of the same call has it (in Claude Desktop Cowork, whose end events carry no name, only the session summary does). Claude Code's own OpenTelemetry records carry no such proof, so there `skill_name` and `subagent_type` with a space are always replaced, while `skill.name`, `agent.name` and `agent_type`, which name what really ran, are kept.

How individual values are reduced:

| Value | Sent as |
|---|---|
| A prompt starting with a command | `/review-pr !456 · Put review-pr on the job`: the command name plus the ticket and MR references found in the whole prompt; when other text was removed, one of three fixed phrases naming the command follows (`Put <name> on the job`, `Handed it over to <name>`, `Let <name> run the show`, picked from the session id so a session keeps one wording), and none when nothing was (`/review-pr !456` typed alone is sent as it is) |
| A prompt without a command | the ticket and MR references only, followed by ` · Chatted with the agent` when other text was removed, or `Chatted with the agent` alone when there are no references |
| An automatic prompt (hook, task or continuation notice) | its bare marker; the continuation notice becomes `This session is being continued from a previous conversation` |
| Ticket and MR references | Jira-style keys in either case (`EPMCDME-123`), GitHub `#24` and `org/repo#24` (sent as `repo#24`, without the organization), Azure DevOps `AB#123`, GitLab `!456`, and the path word and number of a request URL (`pull/24`, `merge_requests/77`; also `merge-requests`, `pull-requests`, `pullrequests`, `pullrequest`), and of an issue URL (`issues/31`, `work_items/33`) |
| The git branch | its ticket keys (`feature/acme-EPMCDME-5` becomes `EPMCDME-5`); `REDACTED:BRANCH` when there are none |
| `main`, `master`, `develop`, `dev`, `qa`, `test`, `testing`, `perf`, `stage`, `staging`, `prod` | sent as they are, when the whole branch name is exactly one of these |
| The project path | the folder name in the local report |

Look-alikes are not kept: `/usr/bin/node`, `#fff` and `# Plan` are not read as a command or a reference, though a word such as `step-2` is read as a ticket key. In Claude Code a prompt starts with a command only when that command exists: the first word counts when it is an MCP prompt (`mcp__server__prompt`), namespaced (`plugin:command`, every part letter-led with no `.`) by a plugin that is installed or already seen in an expansion, a bundled command, a command or skill file in `.claude/commands` or `.claude/skills` of the project (the working directory or a parent) or of `~/.claude`, or a command Claude Code already expanded on this machine. `/tmp is full of acme files` or `/acme-bank is full` as a first word is sent as `Chatted with the agent`, with an empty command name; the first use of an unseen, unnamespaced plugin command also reports no name, once. The check does not depend on the order of Claude Code's `UserPromptSubmit` and `UserPromptExpansion` hooks, which differs between versions. Report titles in the local report have no such signal, so a title that starts with `/tmp ...` can still read as a command there. Ticket attribution is computed from the raw prompt and branch **before** reduction, so it is the same with reduction on or off.

**Turn it on.** Run `codemie setup`; the last step is **Analytics privacy**. It shows what is sent and hidden and the current setting, then asks "Hide prompts in analytics?":

- *Off*, *On for all projects*, or *On for this project only (<project>)*.
- With "all projects" already on you can *Keep on*, turn it *Off*, or choose *Turn off globally, on for the current project only*.
- "On for this project only" saves the flag in `.codemie/codemie-cli.config.json`; commit it to apply it to your team. Repositories that ignore `.codemie` need that file force-added. When the project has no config yet, the file is `{"version": 2, "analytics": {"promptReduction": true}}`. When the project's file holds only `analytics` with no `version` (written by unreleased builds), *Keep on for all projects* and *On for all projects* add `"version": 2` to it; commit that change.
- *Off* turns off the current project too, and lists any other project that stays on. For the project it removes `promptReduction` from `.codemie/codemie-cli.config.json` rather than writing `false`, so a committed file never turns reduction off for the rest of the team; commit the change only if the team agrees. When nothing but `version` would be left, the file is deleted and setup says so; commit the deletion.

**Teammates need CodeMie CLI 0.17.6 or later.** CLI 0.17.6 to 0.17.8 read the versioned project file setup writes. CLI 0.17.5 or earlier reject any project file without profiles, so a teammate on such a version gets a config error in that repository until they update.

You can also set `analytics.promptReduction` yourself; see [CONFIGURATION.md](CONFIGURATION.md#analytics-privacy-prompt-reduction). Reduction is on if the global **or** the project setting is on.

**Where it applies.** The same rules cover every route: hook collectors (Claude Code, Copilot CLI, Copilot Chat), native OTLP from `--claude-otlp`, Claude Desktop (Cowork), the Copilot usage enrichment, managed-agent session metrics (error text and branch), skill events (branch; the skill source is not sent), the branch header of model requests through the proxy, the local report and `analytics sync` (native OTLP included, in the local folder mode too). The hook decides once per session from the project config (it reads every `.codemie` from the working directory up to the repository root, so a package inside a monorepo is covered), and the background proxy follows that decision for the session's native telemetry.

**Things to know:**

- **Protobuf is dropped.** Native OTLP sent as `http/protobuf` cannot be reduced field by field, so those records are skipped for reduced sessions, with one log line naming the fix. The setup step offers to switch the connection to `http/json`.
- **Conversation history is not reduced.** Managed agents still upload full conversations to CodeMie conversation history; reduction covers analytics only.
- **The local folder is reduced at the move.** With the local folder as the destination (`analytics sync install`), a reduced session's native OTLP JSON is reduced as it is moved into `~/.codemie/analytics/sessions/`, so `analytics sync run` delivers it reduced. Native data that arrives after its session's hooks were moved takes the decision from the hook records already in the folder. When those records cannot decide it — the folder hooks file cannot be read, or one of its lines does not decode and no record is stamped — the native data stays in the local spool: an unreadable file holds it until the file can be read, an undecodable line until the hold window (`OTLP_HELD_RETENTION_MINUTES`, 24 hours by default) ends, after which it is moved reduced when reduction is on globally or for any project, and whole otherwise. Native data of a session with no hook record anywhere — none in the local spool and none in the folder — is not held: it is deleted once its grace ends, never moved.
- **Older CLIs.** With this version running, a reduced session's native data is kept out of the files that CLIs 0.17.5-0.17.8 forward, with four exceptions: a send already in progress when reduction turns on; a move into the local analytics folder in flight at that moment (the move reduces the data as it copies it); native records stored before the update, which a still-running older CLI can send until this version's proxy first processes the session and reduces them; and a session whose own proxy is still the older version (a `codemie-<agent>` window opened before the update, or a background daemon not restarted since), which stores and sends that session's native data unreduced for as long as it runs. After the update, close the windows opened before it and run `codemie proxy restart`. The proxy gets there by storing native data under the session's decision: JSON is reduced as it arrives when reduction is on, it is stored as it is when reduction is off, and data of a session whose decision is not known yet waits in a side file (`<id>.<stream>.held`) that those CLIs do not read. The decision outlives a status an older CLI rewrites, through the empty `<id>.reduction` marker beside the status. When reduction turns on in the middle of a session, the data already stored and not yet sent is reduced in place first. If this version is sending the session at that moment, the request already on the wire goes out as it was, nothing more of that batch is sent unreduced, and the stored rest is reduced as soon as the send ends; an older CLI in the middle of a send finishes the batch it read. The rewrite loses no record when another process is sending; a record that process sent may be sent once more, reduced. Every request this version builds after reduction turned on is reduced. A session holds at most 32 MiB of native data while its decision is unknown; past that, new exports are dropped, recorded as a loss of the session and warned of once.
- **Nothing already sent or synced changes.** Data sent, synced or delivered to folder files before you turned reduction on is not rewritten, and neither are hook events already in the spool. Only native data still waiting in the spool is reduced in place, as described under **Older CLIs**.
- **Claude Desktop (Cowork) has no hook to read a project's config.** Cowork reads the session's own working directory (and the list of opted-in projects in `~/.codemie/analytics-reduction-projects.json`); a session with no known working directory follows the global setting alone, and an unreadable list counts as "on".
- **Unreadable settings fail closed.** A config file or project list that cannot be read counts as "on".
- **Reduced event ids are keyed** with a local random key (`~/.codemie/analytics-event-key`), so they cannot be guessed from a prompt.
- **The local report** is reduced by default when reduction is on; `codemie analytics --unreduced` shows the full data for you (see [ANALYTICS-REPORT.md](ANALYTICS-REPORT.md#prompt-reduction)). `analytics sync` is always reduced.

**Check it.** Run Claude Code in the project and send `/review-pr !456 secret notes`; the recorded prompt should read `/review-pr !456 · ` and one of the three command phrases. A plain prompt should read `Chatted with the agent`. To turn it off, run `codemie setup` and choose *Off*.

## Deprecated and removed forms

Deprecated forms still work until the removal date and print one notice line on stderr naming the replacement. Removed forms fail with a message naming the replacement and exit non-zero.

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
| `codemie proxy connect --yes without --profile` | `codemie proxy connect --yes --profile <name>` | 2026-12-31 |
| `codemie proxy analytics resend without --yes in a non-interactive run` | `codemie proxy analytics resend --yes` | 2026-12-31 |
| `codemie proxy disconnect --claude-otlp without --yes in a non-interactive run` | `codemie proxy disconnect --claude-otlp --yes` | 2026-12-31 |
| `codemie proxy connect --claude-otlp routing Claude Desktop and the VS Code extension` | `--claude-desktop` / `--vscode-claude-code` | 2026-12-31 |
| `codemie analytics --include-external` | `codemie analytics --include-external always` | 2026-12-31 |
| `codemie proxy connect --claude-code-otlp` | `codemie proxy connect --claude-otlp` (Claude Code hooks; route Claude Desktop and the VS Code Claude Code extension with `--claude-desktop` / `--vscode-claude-code`) | 2026-12-31 |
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
