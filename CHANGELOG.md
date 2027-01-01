# Changelog

All notable changes to this project are documented in this file, following [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- A JWT launch (`--jwt-token`, `CODEMIE_JWT_TOKEN`, or a bearer-auth profile whose token is in its environment variable or profile file) whose token names an owner reports its analytics through its own session proxy, as the token's `email` claim (its `preferred_username` when it has no email) and to the launch's project, so service accounts in CI appear in AI Attribution; its proxy and hooks send with the launch token, and the session counts as routed through CodeMie (`api_based`) even when the profile file names no auth method; a token that names neither, or a bearer-auth token kept only in the credential store, still prints that its analytics are not reported, and session sync is unchanged in every case

### Fixed

- The automatic per-session report written when an agent session exits is now reduced when prompt reduction is on, globally or for the session's project; it has no unreduced opt-in. Exit files written before this fix are not rewritten and may hold the raw prompt, project path and branch. Delete them. To get a reduced copy afterwards, you can optionally re-export with `codemie analytics --session <id> --export json` while prompt reduction is still on and the session's records still exist; if the project directory no longer exists, turn reduction on globally first.
- `codemie analytics` no longer overstates or misprices Claude Desktop Cowork sessions: the tokens of earlier turns are counted once instead of again with every turn, 1-hour cache writes are charged at their own price, and a session served by a regional Bedrock model is charged the regional price.
- `codemie assistants chat` and other CodeMie SDK commands reach an HTTPS CodeMie through an HTTP proxy with a CONNECT tunnel; they used to send a plain forwarded request, which some corporate proxies answer with a redirect until the command fails with `Maximum number of redirects exceeded`

## [0.17.10] - 2026-12-22

### Added

- `codemie-claude` switches the CodeMie profile of an active Claude conversation on macOS and Linux: after a completed reply, enter `/codemie:switch-profile <profile>`; Claude restarts in the same terminal and resumes the conversation as a fork under the new profile, while the original session keeps its profile and other sessions and the default profile are unchanged; switching is offered for SSO, JWT and Anthropic subscription profiles and refused with a reason for others; a stream-JSON session takes `/codemie-switch-profile <profile>`, or `codemie-claude switch-profile <claude-session-uuid> <profile>` from another terminal. The Claude plugin is 1.0.37 and carries the command; it appears from the launch after the plugin is installed
- SSO and MCP server logins can be finished by pasting the URL the browser was redirected to, so they work over SSH and inside containers without forwarding a port: the SSO login reads the pasted callback URL while it waits for the browser, and the new `codemie mcp-auth [callback-url]` prints the authorization URL of each pending MCP login and sends the pasted URL to the MCP proxy waiting on this machine ([docs/AUTHENTICATION.md](docs/AUTHENTICATION.md))
- `codemie sdk projects`: `list`, `get`, `exists`, `members`, `create`, `update`, `delete`, `transfer-ownership`, `assign`, `update-member`, `remove-member`, `bulk-assign`, `bulk-remove`, `csv-validate` and `csv-import`, with `--json`; `exists`, `get` and `members` exit 2 for a project that is not found or not accessible; the `codemie-sdk` skill checks that a named project exists before it creates or changes assets in it
- `codemie analytics health --json`: one machine-readable verdict on whether this session's analytics are delivered (through OpenTelemetry or the local collector), held, failing or not collected ([docs/ANALYTICS-HEALTH.md](docs/ANALYTICS-HEALTH.md))
- `codemie orca-plugin install | update | status`: installs and updates the `codemie` Orca plugin that ships inside the npm package, so a plugin update comes with a CLI update (`status` is read-only; `--yes` confirms source replacement only). Orca asks for approval when it needs one; the CLI never approves for you: worker approval requires a terminal, and a plugin that is installed from another folder is replaced only after you confirm. The plugin finds the CLI package through `~/.codemie/orca-plugin.json`
- Global CLI installs and upgrades automatically update the bundled Orca plugin with its existing permissions. CodeMie asks once before first installation and remembers a refusal across versions.

### Changed

- `codemie proxy connect` with a background connector (such as `--claude-otlp`) and no `--profile` asks in a terminal which profile to use when the recorded one is not the active SSO profile, with the active profile preselected; without a terminal it keeps the recorded profile and prints where it came from and how to switch
- The held-sessions finding of `codemie proxy status`, `start`, `restart`, `connect`, `analytics status` and `doctor` gives one fix everywhere, `codemie profile login --url <login URL>` (sign in as the destination's owner); a session held for an earlier account or destination says that the current destination cannot send it and when it is deleted, in place of a `codemie proxy connect` that cannot send it

### Fixed

- Real Claude Code commands keep their `command_name` whatever the order of Claude Code's `UserPromptSubmit` and `UserPromptExpansion` hooks: a first word counts as a command when it is an MCP prompt, namespaced by an installed or already seen plugin (a host or address such as `/acme-bank.internal:8443` or `/10.0.0.1:8080` is not a command), bundled, found in `.claude/commands` or `.claude/skills` (project or `~/.claude`), or already seen expanding on this machine (the first use of an unseen, unnamespaced plugin command reports no name once); this restores the command name that 0.17.9 dropped for every real command on Claude Code 2.1.337 and later
- A startup auto-update now restarts the command once on the updated install, so `--version`, `--help`, `doctor`, `list` and `analytics` no longer crash with "does not provide an export named ...". This protects updates from this version on: if you are on an earlier version and see that crash once, run `npm i -g @codemieai/code@latest` once
- `codemie uninstall <agent>` no longer reports success while the agent's command is still installed: when an npm package in the CodeMie npm prefix still provides it, the command exits 1 and names the leftover path and the manual fix
- `codemie analytics --include-external` reads native Gemini CLI chats in their own format, so they show their real turns, models and title instead of 1 turn, no models and no title
- `codemie-claude --model <id>` is honoured on an Anthropic subscription profile; the session used to run on the profile's default model
- When the CodeMie gateway rejects a CodeMie Connect-managed CLI as too old (HTTP 426), the error keeps the gateway's text and adds how to update that runtime from the CodeMie Connect app, since the `npm install -g` it suggests does not change it; `codemie self-update` on such an install says the same, and the required version is kept for `codemie doctor`
- An expired SSO session no longer opens a browser sign-in tab every few minutes while you are away: the local proxy's health check never opens one, other background requests wait 15 minutes after an unanswered sign-in, then 30, then 60, and open no more tabs after 5 unanswered ones; a prompt, a model request or `codemie profile login` still starts a sign-in at once and resets the count; run `codemie proxy restart` after upgrading, since a proxy started by an earlier version keeps the old behaviour ([docs/AUTHENTICATION.md](docs/AUTHENTICATION.md#browser-sign-in-after-an-expired-session))
- `codemie-claude` no longer overrides a Claude Code OpenTelemetry collector of your own: with `CLAUDE_CODE_ENABLE_TELEMETRY` on, an `otlp` exporter and an OTLP address (or a protocol for the default local one) set in the environment, in `~/.claude/settings.json` or in the managed settings (the file, its drop-in files or the macOS managed preferences), the launch writes no OpenTelemetry settings and Claude Code exports its logs, metrics and traces there with your resource attributes, as with CLI 0.17.5; CodeMie still gets the session's metrics, conversation and hook events, and no Claude Code telemetry for such a session; a machine set up by `codemie proxy connect --claude-otlp` or `codemie analytics sync install` reports to CodeMie as before ([docs/PROXY-AND-ANALYTICS.md](docs/PROXY-AND-ANALYTICS.md#your-own-opentelemetry-collector-for-claude-code))
- A `codemie-claude` launch on an SSO profile keeps sending Claude Code's telemetry to CodeMie when the environment sets a per-signal protocol such as `OTEL_EXPORTER_OTLP_LOGS_PROTOCOL=grpc`: the launch names the protocol for each signal itself
- `codemie analytics` and its sync report list every model of a native Codex session that switched models, in first-use order, so the report's model of such a session is now the first one it used, each model an equal share
- `codemie analytics --project` and `codemie analytics view --project` match Windows working directories written with `\` when the pattern uses `/`, and the other way round
- `codemie log list-sessions`, `debug`, `session` and `follow` apply the options typed after them (`--from`, `--to`, `--last`, `--format`, `--level`, `--agent` and the rest) instead of the parent command taking them, and an option a subcommand does not have (such as `codemie log follow --from …`) now stops with an unknown-option error instead of being ignored; `codemie log` (and `list-sessions`, `debug`) stops with an error and exit 1 for an invalid or impossible `--from`, `--to` or `--last` instead of ignoring the filter, and `codemie log` and `codemie analytics view` reject a timestamp on an impossible day such as `2026-02-30T10:00`
- The automatic update, `codemie self-update` and `codemie update` install the new CLI version next to the running one and switch to it only after it is complete and starts, so `codemie` and the hooks of open agent sessions keep working during an update, and a failed or interrupted install leaves the installed version in place; the install also gets 3 minutes instead of 1

## [0.17.9] - 2026-12-16

### Added

- An opt-in analytics privacy setting, `analytics.promptReduction`: with it on, every analytics route sends a fixed list of safe fields (command, skill and agent names, ticket and merge request numbers, model names, metrics) in place of prompt text, tool input and output, file paths, error text and branch names; it is off by default and is turned on globally or for one project from `codemie setup`
- `codemie msgraph`: native Microsoft 365 commands — `auth`, `me`, `mail`, `calendar`, `people`, `meetings`, `teams`, `search` and a read-only `graph get`; they share the token cache of the `msgraph` skill script, so a signed-in user stays signed in

### Changed

- On a machine with the local folder, `codemie proxy doctor`, `codemie doctor` and `codemie proxy status` count the sessions of the lookback in one row (`Sessions of the last 7 days: 3 not moved yet, 1 move not finished, 12 moved — 10 delivered, 2 not delivered yet`) in place of one row per session, in `proxy doctor --json` too; `proxy doctor --verbose` adds the rows per session and `codemie proxy analytics status` keeps its list; when a part of the local sessions cannot be read (the sync settings, a target's last-sent marker, the local spool or the move markers), `codemie proxy analytics status` fails with that error and exits 1, and `--json` prints no document (until now an unreadable settings file, marker or spool listing read as empty)
- When the sync email changes, `codemie analytics sync run` logs `warn sync email changed from <old> to <new>: …` and `codemie analytics sync status` prints the same sentence until a run delivers under the new email; the sessions of the lookback go out under the new email
- `codemie install codex` installs Codex CLI 0.175.0, and `codemie-codex` requires at least 0.154.0
- The Claude plugin is 1.0.35 and its `msgraph` skill is the one of `codemie-public-skills` 0.2.0: `channels --send` takes `--subject` and `--mentions-json`, times outside the calendar print as UTC with a `(UTC)` label, a throttled request (HTTP 429) is retried for writes and uploads too, and a request that goes idle times out

### Fixed

- Claude Code prompts that start with a one-part path such as `/tmp` or `/acme-bank` are no longer sent with the folder name as `command_name` or in the reduced prompt; they are sent as "Chatted with the agent", and a command counts only when Claude Code expanded it; a profile connected before the `UserPromptExpansion` hook was subscribed (before 2026-10-23) never reports a command, so run `codemie proxy connect` again on such a machine
- On a machine with the local folder, a repeated or late Copilot CLI session end is no longer stored a second time and adds no summary, and the usage rows and summary rebuilt from the folder carry the session id and the developer's identity
- On a machine with the local folder, Copilot CLI and Copilot Chat no longer block a prompt or a tool call when the local proxy does not take the event: the event is dropped with one line in the CodeMie log; the block texts of an internal error name the log file and `codemie proxy doctor`, and `codemie proxy doctor` reports a local proxy that failed to start, with its reason and log, while hooks wait 30 s before starting it again
- `codemie analytics` and `codemie analytics sync run` no longer read a `~/.codemie/sessions` that cannot be listed as empty: `codemie analytics` fails with the error, and the run's line is `fail export JSON report not built …` with the marker kept and exit 1
- On Windows, stopping the proxy daemon (`codemie proxy stop` / `restart` / `connect`, `codemie analytics sync install` / `uninstall`, a hook replacing an older daemon) no longer signals a process whose id Windows gave to another program: the daemon's `/health` must prove it first; a stale state is cleared without a signal, and a process that cannot be proven is left running with an error naming it and the cause
- `codemie proxy clients` shows the stable and the Insiders VS Code Claude Code extensions on separate rows, each with its own state and disconnect command; an Insiders-only route no longer marks the stable row as routed
- Sessions of agents that send hook events and no OpenTelemetry (Copilot CLI, Copilot Chat, Claude Desktop Cowork) are forwarded to CodeMie on the first send cycle; they used to wait three cycles, about 6 minutes
- The `codemie-analytics` skill script reads the credentials of a JWT login as well as those of an SSO login, so a user logged in with a JWT is no longer left without credentials

## [0.17.8] - 2026-12-11

### Added

- A team with no CodeMie backend can gather the proxy's analytics with no login: `codemie analytics sync install` makes the local folder the destination of the machine's background proxy when it sets up at least one of Claude Code, Copilot CLI and Copilot Chat, a local proxy stores finished sessions under `~/.codemie/analytics/sessions/` as OTLP JSON lines, and the daily job delivers them as `codemie-analytics-<email slug>-<8 hex>-<UTC date>.otlp.jsonl.gz` — in parts of at most 50 MB — beside the JSON report. A CodeMie profile on the machine is no obstacle, and a launcher on a CodeMie profile goes on sending to its project ([docs/ANALYTICS-SYNC.md](docs/ANALYTICS-SYNC.md#the-local-folder))
- `codemie analytics sync install` asks in a terminal before the local folder replaces a CodeMie project the background proxy already sends to; `codemie proxy connect`, and `codemie proxy start | restart --profile`, ask before a project replaces the local folder (`--yes` answers yes)
- `codemie proxy status`, `codemie proxy doctor` and `codemie proxy analytics status` show the local folder: the stored sessions, the scheduled job, the last delivery per target, one line per session, and a hook or a job whose recorded Node or script is gone; `codemie analytics sync status` prints the mode and the sync email, and `codemie doctor` says when a machine with no CLI profile sends to the local folder
- `codemie proxy connect` offers to create an SSO profile when the machine has none, and takes the project of a profile that lives in a repository's config
- On a machine with the local folder the scheduled job and the Copilot hooks record the `node` that `PATH` names when it is the Node the CLI runs on and its folder is not a link — a Homebrew upgrade of Node does not stop them — else the binary the CLI runs on

### Changed

- The JSON report `codemie analytics sync run` delivers is named `codemie-analytics-<email slug>-<8 hex>-<UTC date>.report.json`: the eight hex digits tell a developer's machines apart, so two machines of one developer, or two emails that give one slug, no longer write one report over the other. A reader that matches the earlier name must accept the new one
- `codemie proxy connect` stops and saves nothing when the request that checks project access fails; an answer with no project lists still goes on with a notice
- The CLI no longer downloads LiteLLM prices at run time, neither in the proxy daemon nor in `codemie analytics`: the prices bundled with the package are the only source, and a new price list arrives with a new release. The statusline prices every model, not only Claude, from the same bundled list

### Fixed

- One broken session record no longer stops `codemie analytics --export json` and the daily delivery: it is left out, the other sessions are delivered, and the run's log line names the file
- An installation id file that cannot be read is no longer replaced by a new id, and a run whose id is empty or unreadable fails with the file's path instead of delivering under a name built without it
- With a background destination saved, a stopped proxy is started again by the next hook after the profile the last connect recorded was deleted
- `codemie proxy doctor` and `codemie proxy analytics status` name a Claude Code hook whose recorded command is gone, with the command to run
- `codemie analytics sync uninstall` finds the scheduled job by its command when the sync settings are lost, whatever the job's name, and its summary names what it removed: each job, the settings, or that no job was found
- `codemie analytics sync uninstall` no longer reports a scheduled job as removed when the OS refused to stop it: the summary names the job as not removed with the OS's message and the command exits 1; only the names of the jobs left or not checked stay in the sync settings file, so running the uninstall again finds them, and `codemie analytics sync install` over such a job stops and asks to run the uninstall again
- `codemie-codex` requests through the CodeMie gateway no longer fail with HTTP 400 `The 'search_content_types' field is not supported for web search tools`: the model catalog CodeMie writes for Codex declares text-only web search
- `npm install -g @codemieai/code` no longer prints `ERESOLVE overriding peer dependency` warnings for `quickjs-wasi`, and the PAC (system proxy auto-config) evaluation runs on the `quickjs-wasi` version `pac-resolver` asks for
- `codemie-codex` and `codemie-codex-acp` start on Codex CLI 0.175 instead of exiting with ``unknown configuration field `stream_max_retries` ``: the retry limits are set on the CodeMie model provider, where Codex reads them, and the `max_output_tokens` setting, which Codex does not have, is no longer passed

## [0.17.7] - 2026-12-09

### Fixed

- A request that carries tool history (Anthropic `tool_use`/`tool_result` blocks, OpenAI Chat tool messages or OpenAI Responses function calls) but no `tools` no longer fails on providers that reject it, such as Bedrock Converse: the proxy adds one inert placeholder tool and drops any `tool_choice` that would force a tool call. It applies to `codemie-code`, `codemie-claude`, `codemie-opencode`, `codemie-copilot`, Claude Desktop and the VS Code Claude Code extension; requests that already define `tools` are unchanged
- `codemie assistants update` no longer sends a `null` `headroom_config` read back from an assistant that has none, which newer SDK releases reject
- `codemie proxy analytics status` and `codemie proxy connect --claude-otlp` tell a VS Code Claude Code extension that is connected from one that is not installed yet, and `connect` leaves VS Code routing alone when VS Code is not installed

## [0.17.6] - 2026-12-07

### Added

- `codemie-agy` and `codemie-agy-acp` (for Zed and JetBrains) run the Google Antigravity CLI (`agy`) in its enterprise model gateway mode through the CodeMie proxy, with no Google sign-in: any CodeMie catalog model works and the profile model is the default; Gemini 4 models are listed with `-low`/`-medium`/`-high` variants so `/effort` works
- `codemie sdk hosted-apps` publishes an HTML page, a ZIP or a built folder as a CodeMie hosted app, publishes a new version of an existing app, and finds, downloads and manages apps; the codemie-claude plugin ships a hosted publishing skill on top of it. Hosted-application writes carry `X-CodeMie-Client: codemie-cli`
- `codemie proxy doctor`, `codemie analytics sync status` and `codemie proxy analytics status` show one line per analytics session; `codemie proxy analytics status --json` carries them as `sessions`
- Before it saves a new background destination, `codemie proxy connect` checks that the signed-in account holds the project: a project it does not hold, or a refused login, stops connect with nothing saved (`--yes` included); a failed check lets connect go on with a notice on stderr
- `codemie proxy analytics resend` lists the held sessions it would release and asks `Release <n> held sessions?`; `--yes` asks nothing. A session held in both the spool root and the signed-in segment counts once
- `codemie proxy disconnect --claude-otlp` lists the routed Claude Desktop and VS Code extension routes and asks before it removes them (`--yes` asks nothing)
- `codemie proxy connect --claude-otlp` prints a notice, when it routes or refreshes Claude Desktop or the VS Code extension, naming `--claude-desktop` and `--vscode-claude-code`
- `codemie-claude` and `codemie-copilot` launches on CodeMie inference (SSO) report their analytics through their own session proxy to the launch profile's project, with no `codemie proxy connect` needed. The Copilot launcher writes `hooks/codemie-copilot-launcher-hooks.json` into `$COPILOT_HOME`
- `codemie hook --source <name>` tells a hook which entry invoked it, so an event reaches the analytics once when both a launch's entry and a connector's entry fire

### Changed

- CodeMie-inference agent sessions are always reported to the project that pays, so `codemie proxy analytics disable`, `codemie proxy analytics exclude` and `codemie proxy connect --scope project` no longer apply to them. The commands work as before, print a note saying so, and `codemie proxy analytics status` shows the same line; other sessions follow the settings as before
- A JWT launch prints a one-line notice that its analytics are not reported, and its hooks stop
- `codemie proxy connect` saves the background destination (project, environment and login owner) and background sessions (native Claude Code, Copilot and Claude Desktop collected by the proxy) are reported there whatever the profile, the folder or `proxy start|restart --profile` say later. With none saved it takes `--profile`, else the profile the proxy connection was recorded with, else the only SSO-backed profile, else asks which one. With one saved, connect without `--profile` keeps it; `--profile` naming another project, environment or login shows both and asks to confirm (`--yes` replaces it and says so in one line). `connect --yes` without `--profile` and nothing saved still uses the active profile and prints a deprecation notice
- `codemie proxy connect` stops with how to set one when the chosen profile has no CodeMie project, and saves nothing
- **CRITICAL (attribution, for the security reviewer; no security-review sign-off is recorded for it):** the source of the analytics project and of the login that stamps and forwards background sessions changed to the saved background destination (`background-destination.json`), where it was the proxy profile before. This is an analytics-only change: the project sent on proxied model requests (`X-CodeMie-Project`) is not derived from the saved destination and stays the profile's own for `proxy start|restart|connect` and the daemon state's for a hook cold start, as in v0.17.5
- A session that is open when the background destination moves to another environment or login takes the new destination's project for the rest of the session; across a project change on the same environment and login it keeps the project it started with
- Background batches held while no destination was saved are sent to the destination `proxy connect` saves, within the 24 hours they are kept, subject to that project's consent answer
- Consent for analytics from personal Claude subscriptions is one answer, yes or no, per project, environment and login owner, valid in every folder. `codemie proxy connect --claude-otlp` asks it once, only when no answer is stored for the background destination; Decline stores a "no", which is never asked again and still wires the hooks (connect says these sessions are not reported, with `codemie proxy analytics consent grant`). A stored "no" stands against `--yes` and `--include-personal-subscriptions`, which then print a notice; `--yes` alone records no answer. An existing all-repositories agreement becomes a yes for the chosen project at the next connect without a question, and sessions already running under the old agreement keep publishing; repeating a yes changes nothing for the sessions under it; a folder-only agreement gives a new session of it no consent, while a session already open under one keeps sending as long as the agreement is stored (inside its folder for its own project; in any folder, whatever project the agreement names, once the project has a yes or while an all-repositories agreement of the same environment and login owner covers the project; a "no" or the removal of the agreement stops it), and a consent that cannot be told stops nothing and sends nothing. `consent grant [path]`, `grant --all` and `grant --project <the chosen project>` record a yes for the whole project, `grant --project <another>` records nothing; `consent revoke [path]` and `revoke --all` store a "no" and still remove the old agreements they removed before (with no background destination saved they remove the old agreement and say that no "no" was stored); the path, `--all` and `connect --scope project` forms print a note saying so. `consent list` shows the answers and the old agreements. `work-consent.json` is left as it is (older CLIs still read it); answers live in `project-consent.json`
- `codemie proxy disconnect` keeps the saved background destination and the consent answer: the next connect without `--profile` asks for neither
- A `proxy connect` without a background connector (`--vscode`, `--codex-desktop`, `--omp` alone) runs on its profile as before and saves no background destination
- `codemie-gemini` and `codemie-gemini-acp` keep working and print a deprecation notice naming `codemie-agy` / `codemie-agy-acp` (removal on 2027-06-30)
- `codemie install opencode` installs OpenCode v2 from `@opencode/cli`, pinned to 2.4.4 (`opencode-ai` on npm is frozen at 1.19.6, which rejects the flags `codemie-opencode` passes)
- SSO cookie and JWT logins are resolved in one place for the proxy, hooks, analytics, session sync and SDK commands, so a JWT login now works on paths that accepted only a browser (cookie) login

### Fixed

- `codemie proxy analytics consent grant|revoke|list` and `analytics resend` find the signed-in account after `codemie proxy stop` on homes upgraded from before the background destination was saved; they printed "Sign in to CodeMie first"
- `codemie proxy analytics consent revoke` and a "no" at the consent question of `proxy connect` stop and delete the project's held personal-subscription sessions before the command returns, so a `consent grant` right after can no longer erase the refusal and release them
- After an in-place upgrade, `proxy start`, `proxy connect` and a hook's cold start replace a background daemon of the same version built before the consent changes, so a consent "no" is enforced instead of being handed to a daemon that ignores it
- A proxy daemon that starts with undelivered data of several sessions no longer holds them as `publication_contract_unavailable` and shows the false notice "the analytics backend is not ready for this client"
- Session summaries and subagent usage events keep the `{calls, errors}` counters of a tool whose name looks like a secret (`mcp__vault__request_secret`); they were replaced with `[REDACTED]`
- `codemie workflow install <template> -i` no longer crashes with `replaceAll called with a non-global RegExp` on templates with configuration warnings
- A local `.codemie/codemie-cli.config.json` with `"version": 2` but no `profiles` or `activeProfile` (a workspace-only team file) loads instead of failing every command with `Unrecognized config format`
- Hook events of a background session held while the login was unusable (expired SSO, another account signed in) are sent once the destination's owner signs in again; they stayed held as `analytics_endpoint_mismatch` and were dropped after 24 hours. Sessions already stuck that way are released by the next tick
- `codemie proxy analytics consent revoke` and a consent "no" no longer stop or delete API-key sessions of the project (`codemie-claude`, `claude` with a work key): they are sent as sessions with no consent, and only one classified Personal is held
- Claude Desktop session metrics are reported to the saved background destination's project, as its Cowork events are; they went to the project of the daemon's profile or of the folder
- An SSO launch with a session proxy started from a JWT launch's shell reports its analytics to its own session proxy; it was silently not reported before
- A session's destination record is written atomically, so an interrupted write no longer leaves a partial record that holds the session for good
- Undelivered sessions in other destination segments keep their evidence records against eviction, and a running background daemon follows a re-login as another user to that user's segment
- Closing the profile list at `codemie proxy connect` ends with "No profile was chosen. Nothing was changed."; a chosen profile with no address hints `codemie setup`; a `background-destination.json` with a blank project, environment, owner or login is treated as unreadable

### Deprecated

Each form below still works until its removal date and prints a one-line notice to stderr naming its replacement.

<!-- deprecation-table:start -->
| Old | New | Removal |
| --- | --- | --- |
| `codemie proxy connect --yes without --profile` | `codemie proxy connect --yes --profile <name>` | 2026-12-31 |
| `codemie proxy analytics resend without --yes in a non-interactive run` | `codemie proxy analytics resend --yes` | 2026-12-31 |
| `codemie proxy disconnect --claude-otlp without --yes in a non-interactive run` | `codemie proxy disconnect --claude-otlp --yes` | 2026-12-31 |
| `codemie proxy connect --claude-otlp routing Claude Desktop and the VS Code extension` | `--claude-desktop` / `--vscode-claude-code` | 2026-12-31 |
<!-- deprecation-table:end -->

### Removed

- The local analytics mode added in 0.17.4 (`codemie analytics sync install` with no CodeMie profile, the local proxy and the OTLP session files under `~/.codemie/analytics/sessions/`) is taken out: with it on, a machine could no longer use Claude Desktop or VS Code through the gateway and plain `codemie-<agent>` runs were refused. `analytics sync` delivers the JSON report as before 0.17.4

## [0.17.5] - 2026-12-01

### Added

- `codemie analytics view --input <export.json>` computes the report's numbers from a file written by `codemie analytics --export json`, without reading agent logs: a JSON summary (`codemie.analytics.summary/1`: totals, a day or week series, tools, skills, subagents, commands, models, projects, efficiency and the session list), one session with its step trace (`--session <id>`, `codemie.analytics.session/1`), or the HTML report of the matching sessions (`--export html -o <file>`). It takes `--from`/`--to` (a UTC day or an ISO timestamp), `--last`, `--agent`, `--project` (exact project path or folder name), `--branch` (the session's main branch), `--compare` and `--redact`; a bad file, date, range or session id prints one `✗` line and exits 1

### Changed

- Claude Code, Copilot CLI and Copilot Chat analytics sessions are attributed to the CodeMie project of the profile the proxy runs on (`codemie proxy connect --profile <name>`, from that profile's record in the global config) instead of the project of the repository's committed `.codemie` profile. A profile defined only in a repository, or a proxy profile without a project, keeps the previous behaviour, and `proxy status` warns about it. CLI Insights of managed launches keep the launch profile's project, which shows the real budget use, so one session can appear under different projects in AI Attribution and CLI Insights. Only `codemie-claude` launches on a personal Anthropic subscription, which spend no CodeMie budget, send their CLI Insights to the proxy profile's project as well. `proxy status`, `start`, `connect`, `restart` and `doctor` print the analytics project. When the global config cannot be read or parsed at a Claude Code session start, the session is not stopped: its start is held and sent with the first hook after the config is readable again, and `proxy status` / `doctor` warn that the analytics project is unknown
- Work consents for personal Claude subscriptions keep working after the upgrade: a folder consent granted for the folder's own project also covers sessions attributed to the proxy profile's project, so nothing has to be granted again. `proxy status` and `proxy doctor` list each folder whose consent now covers the analytics project. To stop that, revoke the folder's consent with `codemie proxy analytics consent revoke <folder>`

### Fixed

- `codemie analytics` without `--include-external` no longer parses the Claude Code, Copilot CLI and Gemini logs of sessions CodeMie did not start before leaving them out (Codex and Pi logs are still parsed: they link sub-agents and forks), so it takes much less time and memory (`--last 7d` could run out of memory). The output is unchanged; runs with `--include-external` are unaffected
- `codemie analytics --from/--to` drops sessions outside the range as it reads them, so windows far in the past no longer run out of memory

## [0.17.4] - 2026-11-30

### Added

- `codemie completion <bash|zsh|fish>` prints a shell completion script generated from the live command tree, so Tab offers the real commands, subcommands and options in each shell, with no Node start per keypress
- Local analytics mode for a machine with no CodeMie profile: `codemie analytics sync install` starts a local proxy that gathers analytics from Claude Code, Copilot CLI and Copilot Chat with no login and sends nothing to a backend. Finished sessions are stored as OTLP files under `~/.codemie/analytics/sessions/`, and `sync run` delivers them to the same targets as the JSON report. `proxy doctor` shows a `Local analytics` section on such a machine, `proxy connect` / `disconnect` refuse and point to `sync uninstall`, and `codemie analytics --export json` prints a deprecation notice. A machine where `sync install` ran before keeps delivering the JSON report alone until `sync install` runs again
- The Claude Code statusline starts with a `[⏺ CodeMie]` segment in CodeMie-managed sessions, so a session that runs through CodeMie is recognizable at a glance and in screenshots
- New Copilot CLI sessions that CodeMie launched and can prove were routed through CodeMie are published as `api_based` funding with their project, so `/overview` counts them as API cost. The session pin and the launch endpoint now reach the Copilot hook env, which Copilot 1.0.114 and later need for that proof

### Changed

- `codemie-code` runs, `--task` and interactive, now use a CodeMie-owned OpenCode config location under the CodeMie home, so the user's global OpenCode config (`~/.config/opencode`: settings, agents, commands, tools, MCP) no longer applies; a broken global tool file no longer crashes runs; project-level `.opencode` is still loaded. Known gaps: a `~/.opencode` directory is still loaded, and tools that read their config from the XDG config home (for example `gh`) no longer see the user's settings when run from inside a `codemie-code` session

### Fixed

- In a CodeMie Connect install, `codemie update` no longer offers the built-in CodeMie Code agent, so it can no longer install a second, unmanaged CLI into the user's npm folder
- Stale OTLP hook paths in `~/.claude/settings.json` are healed on every Claude launch, so removing the CLI (for example when moving to CodeMie Connect) no longer causes a SessionStart hook error
- The macOS installer reuses a `codemie` prefix that already exists instead of creating `~/.codemie/npm-prefix` next to it and leaving two copies on `PATH`
- A fresh Claude Code session start no longer loses the session's analytics when the proxy daemon takes more than 5 seconds to become ready: the start batch is held and delivered once the daemon runs
- `codemie list` and `codemie update` no longer hang when an agent's `--version` blocks (for example the old VS Code `copilot` shim that prompts on stdin); version probes time out after 5 seconds and the version shows as unknown
- Codex session metrics include `apply_patch` file operations (add, update, delete, move) and an active duration, which were missing or 0 before
- MCP OAuth login in `codemie-mcp-proxy` can be completed, so the stored login is reused at the next start instead of asking for authorization every time
- `codemie sdk assistants list` and other SDK commands report the network error code (for example `ERR_FR_TOO_MANY_REDIRECTS`) instead of a misleading `HTTP 500` when the request got no HTTP response
- On Windows, `codemie install pi` no longer fails with `spawn pi ENOENT`, and it no longer reinstalls the Pi package when Pi is already installed
- `codemie-opencode -s <session-id>` forwards the session id to OpenCode as its native session flag instead of treating it as `--silent`
- `codemie proxy connect --claude-desktop` updates and activates the CodeMie Proxy configuration in Claude Desktop even when another inference configuration is active
- Copilot sessions whose `sessionEnd` hook was aborted (for example on an interactive `/exit`) are ended from Copilot's own shutdown record, with their final summary delivered
- Session analytics reports are written under the CodeMie home instead of `docs/codemie/analytics` in the user's repository
- Claude Code prompts are blocked with the sign-in response after logout, instead of reaching the model
- `codemie install` and `codemie list` warn when an agent is shadowed by another copy earlier on `PATH` or is missing from `PATH`
- `codemie install <agent> --sounds` finds an installed audio player on Linux and WSL instead of reporting "No audio player found"
- On Windows, Gemini hooks written with the extensionless `codemie` shim are healed, so they stop opening a visible console window on every hook event
- The msgraph skill shows calendar and meeting times in local time with a UTC offset label instead of at the wrong time on non-UTC machines
- `codemie profile status` and the launch banner show the model a launch actually uses and mark when `CODEMIE_MODEL` replaced the profile model

## [0.17.3] - 2026-11-25

### Added

- `codemie proxy analytics resend` sends sessions held for lack of consent once a consent covers them (a folder consent for the session's folder, or `--all`); `consent grant`, `proxy connect` and `proxy doctor` point to it
- `codemie analytics sync install --task-name <name>` chooses the name of the daily scheduler job (launchd label, systemd unit, Windows task). On a TTY, install and `sync bootstrap` prompt for it, and Enter keeps the default. Installing over a task this tool does not own asks before deleting and overwriting it, and non-interactive installs refuse without `--force`
- Copilot sub-agent usage requests carry the sub-agent's id as `agent_id` in analytics, and Copilot 1.0.115 usage records are read with their per-request ids

### Fixed

- `codemie analytics sync install --include-external always` (and `sync bootstrap`) stores the policy you pass instead of silently falling back to `never`. A stray argument on an `analytics sync` subcommand is now an error. If you installed with `--include-external always|windows` on an earlier version, re-run `codemie analytics sync install ...` and check `codemie analytics sync status`
- Stop and SubagentStop hooks skip the metrics sync when the session has no record yet, instead of logging `Session metadata not found` errors
- Re-authentication hints point to `codemie profile login`, and `codemie proxy connect --claude-desktop` says there is no active CodeMie session for the profile when it has expired
- On Windows, `codemie-opencode` no longer flashes a console window when tool hooks run
- On Windows, `install.ps1` no longer aborts when npm prints a warning on stderr (for example an unrecognized key in `.npmrc`)

## [0.17.2] - 2026-11-24

### Added

- `codemie proxy connect --claude-otlp --include-personal-subscriptions` sends analytics from personal Claude subscriptions: for this repository with `--scope project`, for any repository with `--scope user`. Without the flag, an interactive connect asks; `--yes` records consent only with the flag
- `codemie proxy analytics consent grant --all` and `revoke --all` manage a consent that covers any repository (`any repository` in `consent list` and `status`)
- `codemie proxy doctor` shows an `On hold:` / `Fix:` pair under `Unsent data` for sessions held back for lack of consent

### Fixed

- The statusline refreshes every 60 seconds again instead of polling budget usage every 3 seconds
- Copilot sessions without session state no longer end with a spurious session-end event in analytics
- The CodeMie Claude extension stays enabled when `--plugin-dir` is passed to Claude

## [0.17.1] - 2026-11-23

### Fixed

- Analytics prices GPT-6.2 Sol and Gemini 4 Carbon sessions instead of leaving their cost empty
- A Claude Code `Agent` or `Task` call that was denied or failed (by a hook, a permission prompt or an error) is no longer counted as an agent in the session's agent count in CLI Analytics; calls that ran are counted as before, and a call whose result has not arrived yet is counted only once that result succeeds. In the per-record agent metrics of a live session, a call whose turn is still held back at the end of the session (for example, a sibling tool call that never got a result) and that is followed by a later turn can be missed; the session summary count is not affected. Skill counts are unchanged
- `codemie-claude` detects Claude settings that route requests through Amazon Bedrock instead of the CodeMie gateway and stops with guidance (and offers to switch) instead of silently bypassing CodeMie
- Claude Desktop collection stops while analytics are disabled, and `proxy analytics disable` / `exclude` name the channels they do not cover
- The Cowork session's project is pinned and its CodeMie funding is declared in CLI Analytics
- Copilot turns count only user prompts, `total_user_prompts` counts all of them, trailing Copilot desktop blocks are stripped from the session prompt, and tools that run no hooks are backfilled
- IDE context is stripped from Claude OTLP prompts and task notifications are flagged
- Hook commands no longer relaunch agent wrappers

## [0.17.0] - 2026-11-19

### Added

- `codemie proxy reset-mcp-auth --claude-desktop` clears Claude Desktop's saved MCP sign-ins so each server can be signed in again
- One proxy daemon serves Claude Desktop, the VS Code Claude Code extension, Codex desktop, VS Code BYOK and oh-my-pi at the same time: each client has its own key (`codemie-proxy.<client>`) and its requests are labelled and handled as its own
- `codemie proxy status` shows the CLI version of the daemon and names a client that points at another port or still holds the shared key, with the command that fixes it
- `codemie proxy connect --claude-otlp` turns analytics on for every Claude client (Claude Code, the VS Code Claude Code extension, Claude Desktop) and routes Claude Desktop and the extension through the CodeMie proxy when they are not configured yet; `--copilot-otlp` does the same for Copilot Chat and Copilot CLI; `codemie proxy disconnect` takes both flags, and `--claude-otlp` removes that route. Both take `--scope`, `--yes`, `--overwrite`, `--insiders` and `--profile` as the per-client flags do; without `--scope`, a connector limited to named projects keeps its list. The per-client flags keep working
- `codemie proxy clients` shows, for each of the five analytics clients (Claude Code, the VS Code Claude Code extension, Claude Desktop, Copilot Chat, Copilot CLI) that is not connected, `not connected` or `not found`, each with the command that connects it (`--claude-otlp` / `--copilot-otlp`); `--json` carries `found` and `hint` on those entries

### Changed

- `codemie proxy connect --claude-otlp` no longer switches Claude clients that are already configured to the gateway. It installs analytics for every Claude client but routes the VS Code Claude Code extension and Claude Desktop through the proxy only when they are not configured yet; a configured client is left as it is, with a line that names `codemie proxy connect --claude-desktop` / `--vscode-claude-code` to switch it. Typing `--vscode-claude-code` or `--claude-desktop` still routes the client and now says its model requests go through the gateway, not the Claude login. A route counts as CodeMie's only when its loopback gateway holds the daemon's key, so connect and disconnect leave another local gateway alone. The extension also counts as configured with a key or provider of its own in its VS Code settings (`ANTHROPIC_API_KEY`, `CLAUDE_CODE_USE_BEDROCK`, …) or an `ANTHROPIC_API_KEY` in the shell. Claude Desktop with no applied gateway config and a first-party data directory counts as signed in to its own account, whatever `deploymentMode` an earlier gateway run left in `Claude-3p`. An applied Desktop entry that names no inference provider (what disconnect leaves when the user's own MCP servers remain) no longer counts as another gateway, so connect after disconnect routes Desktop again. Declining the analytics confirmation under `--claude-otlp` no longer routes the clients it named. This reverses part of #833, where `--claude-otlp` always routed both clients; a route that connect wrote then is kept and refreshed. `codemie proxy clients` shows the extension as connected by its hooks, with a note and the disconnect command when it is routed
- `codemie proxy connect --claude-otlp` and `--copilot-otlp` no longer skip clients whose application is not found: every client of the vendor is configured as under its own flag, and one that is not installed reads `<client>: configured (not installed yet — takes effect once installed)` without failing the command. The `Nothing was connected` line is gone. A client whose host application is not installed at all, so its writer cannot run (the VS Code Claude Code extension with no VS Code user-data directory), is skipped with `<client>: skipped — VS Code not installed; re-run \`codemie proxy connect --claude-otlp\` after installing` and does not fail the run; real write errors still exit 1, and `--vscode-claude-code` alone still fails without VS Code. `codemie proxy disconnect` with a vendor flag removes CodeMie config wherever it exists and prints `<client>: nothing to disconnect.` for a client with nothing to remove; `--claude-otlp` covers the VS Code Claude Code extension in both editions, stable and Insiders (`--insiders` for Insiders alone)
- Clients set up by an older CLI move to their own keys at `codemie proxy start` (also `codemie proxy connect` and `codemie proxy restart`); restart the applications the command names afterwards
- A proxy started by an older CLI is replaced on its port by `codemie proxy connect`, `codemie proxy start`, `codemie proxy restart` and a Claude Code hook
- The key to enter for VS Code BYOK is `codemie-proxy.vscode-byok`; `codemie proxy connect --omp` can be combined with `--vscode`
- `codemie proxy status --json` no longer carries `clientType`; after a downgrade to an older CLI run `codemie proxy connect` again
- `codemie proxy connect` and `codemie proxy disconnect` with no target print the target list and exit non-zero; `--scope`, `--yes`, `--insiders` or `--model` passed without a target they apply to print a note that the flag has no effect
- `codemie proxy status` prints facts only — state, URL, port, profile, project, CLI version and uptime — and, when anything is wrong, one `Issues found — run: codemie proxy doctor` line; client, Claude Desktop, analytics delivery, Claude Code OTLP and PATH findings moved to `codemie proxy doctor`. The gateway key is masked (`****`) in the text, including the `Client keys` line, and in `--json` unless `--show-key` is given. `--json` now carries only `status`, `apiKey`, `url`, `port`, `profile`, `project`, `version` and `uptimeSec`
- `codemie analytics --include-external [policy]` takes `windows`, `always` or `never` (the same values as `analytics sync install`); the bare flag still means `always` and prints a deprecation notice. A subcommand name (`otel`, `sync`) or any other value is an error
- `codemie analytics` with an invalid `--from`, `--to` or `--last` now fails with exit code 1 and the accepted format instead of warning and ignoring the filter; a failed run sets the exit code instead of calling `process.exit`

### Deprecated

Each form below still works until its removal date and prints a one-line notice to stderr naming its replacement.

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
| `codemie proxy connect --claude-code-otlp` | `codemie proxy connect --claude-otlp` (also connects Claude Desktop and the VS Code Claude Code extension) | 2026-12-31 |
| `codemie proxy connect --copilot-chat-otlp` | `codemie proxy connect --copilot-otlp` (connects both Copilot Chat and Copilot CLI) | 2026-12-31 |
| `codemie proxy connect --copilot-cli-otlp` | `codemie proxy connect --copilot-otlp` (connects both Copilot Chat and Copilot CLI) | 2026-12-31 |
| `codemie proxy disconnect --claude-code-otlp` | `codemie proxy disconnect --claude-otlp` (also removes the proxy route of Claude Desktop and the VS Code Claude Code extension) | 2026-12-31 |
| `codemie proxy disconnect --copilot-chat-otlp` | `codemie proxy disconnect --copilot-otlp` (disconnects both Copilot Chat and Copilot CLI) | 2026-12-31 |
| `codemie proxy disconnect --copilot-cli-otlp` | `codemie proxy disconnect --copilot-otlp` (disconnects both Copilot Chat and Copilot CLI) | 2026-12-31 |
| `codemie proxy analytics --claude-code-otlp` | `codemie proxy analytics --claude-otlp` | 2026-12-31 |
| `codemie proxy analytics --copilot-chat-otlp` | `codemie proxy analytics --copilot-otlp` (covers both Copilot connectors) | 2026-12-31 |
| `codemie proxy analytics --copilot-cli-otlp` | `codemie proxy analytics --copilot-otlp` (covers both Copilot connectors) | 2026-12-31 |
<!-- deprecation-table:end -->

The per-client analytics flags of `codemie proxy connect` and `codemie proxy disconnect` are replaced by the vendor flags, which are not one-to-one: `--claude-otlp` also connects (or disconnects) Claude Desktop and the VS Code Claude Code extension, and `--copilot-otlp` covers both Copilot clients. Every fix hint the CLI prints now names the vendor flag. `codemie proxy analytics` takes the vendor flags as connector filters too: `--claude-otlp` for Claude Code, `--copilot-otlp` for both Copilot connectors (together, or neither for every connected connector); its single-connector filters are deprecated the same way.

`--force` keeps both meanings until its removal: it replaces a running proxy and overwrites client config CodeMie did not write. To replace the proxy use `codemie proxy restart` (`--profile <name>` for another profile); `--overwrite` only replaces foreign config (another Codex provider, a foreign oh-my-pi extension, conflicting Claude Code settings, an invalid project list).

### Removed

Each form below fails with a message naming its replacement and exits non-zero.

<!-- deprecation-table:start -->
| Old | New | Removal |
| --- | --- | --- |
| `codemie proxy connect desktop` | `codemie proxy connect --claude-desktop` | 2026-12-31 |
| `codemie proxy connect vscode` | `codemie proxy connect --vscode` | 2026-12-31 |
| `codemie analytics --report` | `codemie analytics --export` | 2026-12-31 |
| `codemie analytics --report-format` | `codemie analytics --export <format>` | 2026-12-31 |
| `codemie analytics --report-output` | `codemie analytics -o <path>` | 2026-12-31 |
<!-- deprecation-table:end -->

The removal of the deprecated forms and the dropping of the removed-form stubs on 2026-12-31 is tracked in the pull request removal checklist, which lists each form and the date; the release owner tracks it from there.

The same tables, with worked use cases, are in [docs/PROXY-AND-ANALYTICS.md](docs/PROXY-AND-ANALYTICS.md).

### Fixed

- Claude Code OTLP settings written for an earlier daemon port are pointed at the current one
- A Claude Desktop or Cowork session that was being collected is finished when Claude Desktop is disconnected, instead of being left open
- A session discarded because its folders belong to different CodeMie projects is shown as the latest drop
- `codemie proxy connect` reuses a daemon that is already running and writes linked client configs through the link
- Local-only commands are no longer counted as session turns
- Claude Desktop's automatic title is no longer sent as the session title

## [0.16.10] - 2026-11-17

### Added

- `codemie analytics sync bootstrap` asks first where developer machines deliver their reports (Teams webhook, a git repository, or both) and shows only the steps that target needs

### Fixed

- `codemie proxy analytics status` and `codemie proxy status` no longer report delivery as unhealthy, with a retry time that has already passed, because of a session that is held and not retried; the held data still counts as unsent and `Unsent data` names the part on hold (`heldBytes` in `--json`). `Next retry` reads `due now` once its time has come, and it and `Last dropped` show times in your local time zone (`2026-11-16 01:24:22 +03:00`); `--json` keeps epoch milliseconds
- `codemie install codemie-code --supported` installs the pinned supported version
- `codemie hook` exits 0 silently when it runs outside a CodeMie session
- Kimi native install works on Windows
- The MS Graph skill's `emails --read` prints the full email body

## [0.16.9] - 2026-11-16

### Added

- `codemie-claude models select|list|add|remove` offers non-Claude models from the profile's project catalog in Claude Code's `/model` picker and in Claude Desktop's model list
- Copilot CLI analytics cover managed and native sessions: tool and usage metrics, per-request usage and session summaries, counted once per Copilot session

### Changed

- `codemie proxy connect --claude-code-otlp` prints a shorter confirmation: the repository name instead of the path, no configuration tables and no restart hint
- `codemie proxy analytics status` uses sections, adds unsent data and retry details, and drops the current project; `--json` returns `delivery` and a `connectors` array
- Claude Desktop is offered every Claude model the profile's project allows

### Fixed

- Analytics prices Claude Fable 5.2 and Gemini 4 Hydrogen sessions instead of leaving their cost empty
- Repository names no longer include the drive letter (`C:\Repositories` is `Repositories`)
- Claude Desktop Cowork sessions show the branch of the selected folder on the CLI Analytics tab, or no branch for a folder outside Git or on a detached HEAD, instead of `HEAD`
- `codemie-claude --resume` accepts the CodeMie session id as well as Claude's own session id
- When the SSO login expires, the proxy keeps its port, answers 401 and opens a browser sign-in instead of stopping
- Claude Desktop no longer gets stuck on a 401 from gateway SSO discovery
- Analytics delivery health reports classification stalls (unreachable or unsupported) as unhealthy
- Unconsented Personal Claude sessions are held locally instead of being sent
- Session analytics have a retry budget, and the wrapper prints on exit which sessions are still queued or were dropped
- Copilot desktop wrapper blocks are stripped from session prompts

## [0.16.8] - 2026-11-12

### Added

- `codemie analytics sync` delivers each developer's priced analytics report once a day to a Power Automate webhook, a git repository, or both; a team lead connects the team with `codemie analytics sync bootstrap` and each developer registers the daily job with the command it prints
- Claude Desktop Cowork sessions now appear on the CLI Analytics tab (turns, tools, subagents, tokens, cost) once Claude Desktop is connected with `codemie proxy connect --claude-desktop`; sessions that ran while the proxy was stopped are sent when it runs again, up to 7 days back. `codemie proxy analytics disable` and `exclude` apply to them
- `codemie proxy status` shows whether Claude Desktop sessions are being collected (`Desktop: collecting` / `NOT collecting` with the command that fixes it) and the latest analytics data that was not stored (`Last dropped: <reason>`); `codemie proxy analytics status` shows the latter too

### Changed

- `codemie-opencode` and `codemie-opencode-acp` now target OpenCode v2; OpenCode v1 is no longer supported (the built-in `codemie-code` agent is unaffected)
- OpenCode lists Responses API models under the provider `codemie-openai` instead of `openai`. Anything that names `openai/<model>` — a resumed session, a script, an agent config, a favourite or a saved variant — must be pointed at `codemie-openai/<exact deployment id>` (for example `codemie-openai/gpt-6.1-terra-2026-10-26`). A resumed session reports the old model as unavailable until you pick the model again; its conversation is kept
- `codemie-opencode --reasoning-effort` selects an OpenCode model variant and is clamped to the levels the model offers: `minimal`–`xhigh` for Responses API models, `low`–`high` for the others
- `codemie-pi` uses Pi's built-in MCP support and no longer installs `pi-mcp-adapter`. Installs that still have the adapter keep built-in MCP disabled until it is removed (`pi remove npm:pi-mcp-adapter`)
- `codemie-pi` takes a model's context window from the CodeMie model catalog when the catalog gives one
- HTML pages from the Claude plugin's `codemie-html-report` skill (0.4.0) look like the CodeMie app in light and dark: Geist Mono for the interface and Geist for text, the app's cards, stat tiles and tables, and its violet corner light behind the page. Decks are unchanged

### Fixed

- Cookie-only SSO credentials are no longer expired locally
- `codemie self-update` warns when the shell still resolves an older `codemie` install
- Any Pi 1.x release is accepted, and `codemie install pi` installs the latest Pi release
- Managed and native sessions select the CodeMie project the same way
- The claude-code-otlp endpoint is refreshed before Claude Code starts
- Agent tool results in Claude Code sessions carry the forked agent's id in analytics
- With Claude Desktop connected, connecting another client, `codemie proxy start`, `codemie proxy restart` or a Claude Code hook no longer restarts the proxy outside Desktop mode, which silently stopped the collection of Claude Desktop sessions
- The route of a model request (`x-litellm-model-name`) is no longer lost from a streamed answer whose first event is split across network chunks, or from a compressed non-streaming answer, so the cost of such a request is priced by its route
- An analytics session discarded for having no CodeMie project is now logged and shown by `codemie proxy status`
- The turn count in a Claude Code session summary no longer includes the lines Claude Code writes itself (an interrupted request, the output of a local or `!` command, the `!` command itself) or automatic prompts (a finished background task, an agent's message), so `Turns` on the CLI Analytics tab is no longer raised by them. Sessions already sent are not recounted
- An undelivered session no longer loses its end metric to an outage that answers with errors: a delivery attempt answered 5xx, 429 or a gateway's error page is given back, so Claude Desktop and CLI sessions are delivered once the server recovers
- OpenCode v2: choosing a model from the "CodeMie SSO (Responses API)" list no longer fails with `Invalid model name`; the list now holds only the models CodeMie serves, and `--model` starts on the requested model
- OpenCode v2: sessions sync their metrics and conversations again, hooks (prompt, tool, stop) run, `--reasoning-effort` no longer aborts `--task` runs, and each `codemie-opencode` session runs its own OpenCode server instead of attaching to a background service that held another session's settings
- OpenCode v2: session titles are generated with the profile's haiku-tier model when it is in the catalog

## [0.16.7] - 2026-11-10

### Added

- `codemie analytics` now includes oh-my-pi sub-agent spend and auxiliary model usage in omp token and cost totals, reports omp file changes, net lines and languages, shows omp skill/agent dispatches on the Timeline with per-agent cost and a root/unlinked allocation, recognizes more framework bundles (SecOps, Matt Pocock Skills, Caveman, Ponytail, CodeMie Skills, Herdr and the full CodeMie AI Factory set), and shows omp Commands as "not recorded"
- `codemie proxy connect --omp` gives oh-my-pi the active profile's live model catalog (cost, context window, output cap, image input) via an auto-loaded extension; `codemie proxy disconnect --omp` removes it; it cannot be combined with `--vscode`
- `codemie proxy disconnect` now also works for `--claude-desktop` and `--vscode-claude-code`
- Explicit work consent for subscription sessions: sessions without consent stay out of legacy metrics
- The MS Graph skill can create email drafts with attachments and browse and download from any SharePoint document library
- `codemie` ships a Windows diagnostics script for installation issues

### Fixed

- `codemie analytics --include-external` now finds oh-my-pi sessions in `~/.omp/agent/sessions`, including transcripts that begin with oh-my-pi's title record, and reports them as their own `omp` agent ("Oh My Pi") instead of folding them into Pi; filter with `--agent omp`. Plugin skills are named after their plugin (`sdlc-factory/mr-creator`), so the Frameworks view attributes those sessions to CodeMie AI Factory or Superpowers instead of "Pure chat"
- The analytics report and terminal output label every agent by its product name (Claude Code, CodeMie Code, CodeMie Codex, …) instead of mixing raw keys such as `claude` with names such as "GitHub Copilot CLI"; chart legends use the same labels
- Native (untracked) Pi and oh-my-pi sessions now report tool calls, skills and sub-agents; oh-my-pi `/skill:` prompts, `skill://` loads and `task` dispatches are recognized, and `sdlc-factory/…`, `sdlc-standard`, `sdlc-doctor` and `sdlc-status` mark a session as CodeMie AI Factory
- Encrypted reasoning-content recovery now also covers `codemie proxy start` and `codemie proxy connect --omp` daemons
- Legacy metrics are published only after the backend accepts the destination, and subscription sessions without consent are kept out of them
- Local-proxy Claude sessions are classified as CodeMie-routed
- Windows transcript paths are matched case-insensitively in analytics
- A delivered session keeps its attribution on metrics
- `codemie proxy status` reports analytics delivery health
- Claude Desktop offers router models, and an invalid MCP source key is dropped
- MCP OAuth login runs in a reliable sequence, with optional login persistence
- Provider-prefixed models resolve in Codex Desktop
- Pi works with the SSO provider and installs the supported version
- Plain-string Gemini conversation messages are synced and empty user turns are skipped
- `claude-code-otlp` hooks are written with an absolute `codemie` path
- The MS Graph Teams `--teams-list` fallback follows `nextLink` pages

## [0.16.6] - 2026-11-05

### Added

- The Claude plugin ships codemie-html-report 0.3 and codemie-humanizer 2.0

### Fixed

- Date-only `--from` / `--to` analytics filters use UTC day bounds
- `--json` invocations keep start-up output off stdout
- A run's analytics metrics and conversation are scoped to its own sessions and run window
- Hooks restart the proxy daemon on the recorded profile
- SSO re-authentication no longer opens the browser twice
- The OTLP endpoint stays valid across proxy daemon respawns, and the pinned port is held while SSO credentials are missing

## [0.16.5] - 2026-11-04

### Added

- Claude subscription type is classified, and CLI analytics are routed by evidence

### Fixed

- Each global profile now keeps its own CodeMie project, URL and integration
- Managed and native sessions select the same CodeMie project
- Claude analytics work again for oauth2-proxy SSO logins
- Claude Desktop sessions survive proxy daemon restarts and failed deliveries
- Metric deltas are deduplicated within a shared run window, and the sync rewrite is merged instead of overwritten
- Hook SSO auth checks use the session's profile
- Forked skills and slash commands are recognised in analytics
- Stranded sessions are finalized and undelivered ones are delivered

## [0.16.4] - 2026-11-02

### Added

- Claude Code analytics can be disabled globally or per project

### Fixed

- Git branch is now detected in repositories that have no commits yet
- UUID fragments and model tokens are no longer mistaken for story mentions in analytics
- Claude runs are baselined per record, and Codex calls are counted once their output appears
- Native `-s` flags are preserved for Codex and Gemini
- On shutdown only the agent is signalled, so its SessionEnd hook is no longer killed

## [0.16.3] - 2026-10-30

### Added

- `codemie proxy restart` command, and update notes that match the installed version
- Prompts are resumed automatically after SSO re-authentication

### Fixed

- Codemie hooks run under PowerShell on Windows, and stale hook paths are healed automatically
- Secrets are masked in forwarded OTLP hook events
- Secrets are masked in forwarded native Claude Code telemetry (logs, metrics, traces), including secret-named attributes and JSON-encoded tool parameters
- Hook output is no longer swallowed, so the agent receives the answer from `codemie hook`
- Signals sent to the wrapper are forwarded to the agent before the proxy is stopped
- `pasted_content` tags are stripped from Claude hook prompts in analytics

### Changed

- Claude Code analytics now sends native telemetry as OTLP/JSON so it can be masked. Existing users: run `codemie proxy connect --claude-code-otlp` and restart Claude Code; until then telemetry still goes out as unmasked protobuf

## [0.16.2] - 2026-10-28

### Added

- Claude 5.5 models in the Claude Desktop and VS Code proxy connectors
- `codemie proxy connect` confirms Claude Code analytics before connecting
- Copilot Chat and native Copilot CLI analytics via OTLP hook ingestion

## [0.16.1] - 2026-10-27

### Added

- GitHub Copilot CLI local session analytics
- `--redact` analytics export option that omits prompts and absolute paths
- Richer hook events and new synthetic analytics events

### Fixed

- claude-haiku-5-5 and gemini-4-argon are priced from the gateway catalog
- X-CodeMie attribution headers are percent-encoded for non-Latin paths
- API-error placeholders are excluded from usage analytics
- Session reports no longer run out of memory during native session discovery
- Proxy cold start is skipped silently when no base URL is configured
- Write line counts are no longer inflated by a trailing newline, and new-file writes are counted
- OTLP hook path tolerates proxy start failures
- Forked skills keep their name on SubagentStart/SubagentStop events
- Partial output token counts are flagged in analytics

### Changed

- Removed unused dependencies (@langchain/langgraph, express, cors, minimatch, @clack)

## [0.16.0] - 2026-10-22

### Added

- Feature tips: short "did you know" hints shown at session start and end, with no-repeat rotation and a `CODEMIE_TIPS` off switch
- Tips also surface after `codemie doctor` and on the first-run, quick-start, and post-setup screens
- `codemie tips` command to browse the full tip catalog, grouped by category
- `codemie whatsnew` command showing release notes from this changelog
- Once-per-upgrade "What's new" notice on CLI start after an update
- Claude Code OTLP analytics integration, with a per-project allowlist
- codex-acp, gemini-acp and opencode-acp ACP adapters
- GPT-6 family model support
- Session project is sent as X-CodeMie-Project on analytics requests
- VS Code models use tenant catalog token limits
- Headless registration for assistants and skills
- `codemie mcp remove` and `codemie mcp list` subcommands
- Live Ollama model search with recommendations

### Fixed

- CLI no longer crashes with EPIPE when its output pipe closes early (e.g. `codemie | head -1`)
- SSO session expiry handling and zero-cost analytics misattribution
- Analytics delivery resumes after SSO re-authentication, and prompts are blocked immediately when the SSO session is invalid
- Windows system proxy and PAC settings are honored
- Windows Codex desktop MSIX installations are detected
- Multi-segment and dotted git remote repository names resolve correctly
- Conversation sync no longer re-sends in a loop

### Changed

- Analytics export is always costed and uses strict model pricing
- Server-side auto mode review is disabled for the ai-run-sso provider

## [0.15.1] - 2026-09-08

### Fixed

- Windows hook paths now use forward slashes so hooks resolve correctly
- Claude plugin auto-updates keep working with the pinned binary
- Gemini agent analytics tracking now records sessions correctly
- Credential storage keys are normalized to protocol+host, avoiding duplicate prompts

### Changed

- Setup no longer enforces a mandatory LiteLLM/SSO provider gate

## [0.15.0] - 2026-09-01

### Added

- New `codemie docs` surface for docs and knowledge tools, plus the OpenWiki agent
- Ollama cloud support across setup and agents
- Analytics report gained a Frameworks compare view
- `codemie proxy status` now supports API key input and `--json` output
- Proxy handling improved with noProxy rules and fallback mechanisms
- Codex assistants detect file attachments based on rollout availability
- Provider configuration is decoupled from workspace configuration
- Sessions modal in the analytics report offers session-ID and file-location copy buttons
- OpenWiki runs honor `CODEMIE_DEBUG` and stream idle timeout settings

### Fixed

- Claude now honors the profile model instead of overriding it
- Per-subagent model overrides are honored on multi-tier Claude tenants
- `codemie-claude` hooks no longer fail with command-not-found or reject the effort parameter
- Codex Desktop proxying now honors the active profile model
- Hook failures are surfaced clearly instead of failing silently
- LiteLLM setup no longer crashes on validation and no longer shows confusing SSO prompts

## [0.14.1] - 2026-08-21

### Fixed

- Claude Desktop OAuth now works even when the backend omits the issuer, by falling back to a default

## [0.14.0] - 2026-08-19

### Added

- `codemie proxy connect` unifies desktop integrations behind target flags (`--claude-desktop`, `--vscode`)
- Codex Desktop app can connect to CodeMie models through the proxy
- Claude model recommendations auto-update from the live model catalog
- Gemini CLI sessions are discovered and included in the analytics report
- Metrics sync is gated on authentication status
- Pi model list shows per-model cost rates

### Fixed

- Root base URLs are normalized to the code-assistant-api path
- Externally resumed sessions no longer pollute analytics reports
