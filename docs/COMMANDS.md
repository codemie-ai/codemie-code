# Commands

## Core Commands

```bash
codemie --help                   # Show all commands and options
codemie --version                # Show version information
codemie --task "task"            # Execute single task with built-in agent and exit

codemie setup                    # Interactive configuration wizard
codemie setup skills             # Manage CodeMie platform skills (register/unregister)
codemie setup assistants         # Manage CodeMie assistants as Claude subagents or skills
codemie profile <command>        # Manage provider profiles
codemie analytics [options]      # View usage analytics (add --export for an HTML/JSON report)
codemie log [options]            # View and manage debug logs and sessions
codemie workflow <command>       # Manage CI/CD workflows
codemie list [options]           # List all available agents
codemie install [agent]          # Install an agent
codemie uninstall [agent]        # Uninstall an agent
codemie update [agent]           # Update installed agents
codemie self-update              # Update CodeMie CLI itself
codemie doctor [options]         # Health check and diagnostics
codemie completion <shell>       # Print a bash, zsh or fish completion script (see SHELL-COMPLETIONS.md)
codemie plugin <command>         # Manage native plugins
codemie orca-plugin <command>    # Install and update the bundled Orca plugin
codemie mcp <command>            # Manage MCP servers registered with Claude Code
codemie mcp-proxy <url>          # Stdio-to-HTTP MCP proxy with OAuth support
codemie mcp-auth [callback-url]  # Finish an MCP login by pasting the browser's callback URL
codemie codebase <command>       # Manage Codebase Memory graph UI
codemie docs <command>           # Manage documentation & knowledge tools
codemie version                  # Show version information
```

`codemie setup` ends with an **Analytics privacy** step: it shows what analytics sends and hides, the current setting for all projects and for this project, and asks "Hide prompts in analytics?" with the choices Off, On for all projects, and On for this project only. See [PROXY-AND-ANALYTICS.md](PROXY-AND-ANALYTICS.md#hide-prompts-in-analytics-prompt-reduction).

## Orca Plugin Commands

The package ships the `codemie` Orca plugin. These commands drive the `orca` CLI to install it; they are separate from `codemie plugin`, which manages native Anthropic-format plugins.

```bash
codemie orca-plugin install [--yes]   # Install the bundled plugin
codemie orca-plugin update [--yes]    # Update to the bundled version
codemie orca-plugin status            # Read-only: installed or not, up to date or not
node scripts/orca-plugin.mjs <install|update|status> [--yes]   # Same logic from a source checkout (needs a build)
```

- **Trust and approval.** Updates of the bundled plugin come from the npm package. Orca asks for approval when it needs one (exit code 3 with an `--approve` value); the CLI shows the message and reruns with that value only after you confirm in a terminal. Without a terminal, even with `--yes`, nothing is approved and the command exits 3.
- **Take-over.** A plugin registered from another source (for example `orca plugin install ./codemie`) is replaced by the bundled copy only after confirmation or `--yes`. Declining exits 0 on a terminal; without a terminal and without `--yes` it exits 1.
- **Exit codes.** 0 on success, up to date or a declined prompt; 1 when Orca is missing, fails or times out; Orca's own code otherwise (3 for a pending approval). `status` never changes anything.
- **Package marker.** A successful install or update writes `~/.codemie/orca-plugin.json` (`$CODEMIE_HOME` is respected) with the package root, which the plugin reads to run this CLI version.
- **Orca lookup.** `ORCA_CLI_COMMAND` overrides the `orca` command found on `PATH`.

### Automatic updates and first installation

Global npm installs and upgrades run an Orca check in `postinstall`. This includes `codemie self-update` and CLI auto-updates. Local dependency installs, CI and npm installs with `--ignore-scripts` (or `ignore-scripts=true` in the npm config, which updates honour too) skip this step.

- If the bundled plugin is registered and its content changed, CodeMie updates it without a prompt. Orca retains existing approvals. If an update requires new permissions, use `codemie orca-plugin update` in a terminal to review them.
- If the plugin is missing, one question covers installation and the worker access Orca lists. The CLI records the offer in `~/.codemie/orca-plugin-offered.json` and honors refusals from previous versions. Declining stops future offers across upgrades. Use `codemie orca-plugin install` to opt in later.
- If the registered source is another folder, automatic updates leave it alone. Run `codemie orca-plugin install` to switch to the bundled source.

When npm has no terminal or Orca is unavailable, the next interactive launch of the same CLI can finish pending work. The initial Orca check has a two-second timeout. Set `CODEMIE_ORCA_PLUGIN_OFFER=0` or `CODEMIE_NO_PROMPTS=1` to suppress the first-install question. Hooks, scheduled runs, machine-readable output, help, task mode, completion and explicit `orca-plugin` commands skip the prompt.

Shell completion lists `orca-plugin` and its actions automatically: it is generated from the command tree.

## Codebase Memory Commands

```bash
codemie install codebase-memory          # Install codebase-memory-mcp with graph UI
codemie-<agent> init codebase-memory     # Configure agents, auto-index, and index this repo

codemie codebase start                   # Start the graph UI in the background
codemie codebase stop                    # Stop the graph UI
codemie codebase status                  # Show graph UI status
codemie codebase ui                      # Start if needed and open the graph UI
codemie codebase open                    # Open the graph UI URL only
```

`codemie-<agent> init codebase-memory` runs the upstream MCP installer configuration, enables automatic indexing, and indexes the current repository. The graph UI defaults to `http://localhost:9749`.

## Documentation & Knowledge Tools

```bash
codemie docs                             # List documentation tools and their status
codemie docs list                        # Same as above
codemie docs install <name>              # Install a tool globally (codebase-memory, codegraph, graphify)
codemie docs uninstall <name>            # Uninstall a tool
codemie docs init <name>                 # Initialize a tool in the current project
codemie docs init <name> --cwd <path>    # Initialize in a specific directory
```

Available tools:

- **codebase-memory** — persistent code intelligence graph with MCP tools and a 3D graph UI (`codemie codebase ui`). `init` runs the upstream MCP installer, enables auto-indexing, and indexes the repo.
- **codegraph** — local-first code intelligence: builds `.codegraph/` (symbol index with `query`/`callers`/`callees`/`impact`). `init` builds the initial index; afterwards run `codegraph install` to wire its MCP server into Claude Code/Codex/OpenCode and `codegraph sync` to refresh.
- **graphify** — multimodal knowledge graph (code, docs, PDFs, images) as a Claude Code skill. `install` uses pipx/pip (Python 3.10+ required); `init` registers the `/graphify` skill, then run `/graphify .` inside Claude Code to build the graph.

OpenWiki is model-backed and managed as an agent instead of a docs tool: `codemie install openwiki`, then `codemie-openwiki --init` to generate the repo wiki and `codemie-openwiki --update` to refresh it. It uses the active CodeMie profile (SSO proxy, LiteLLM, or Ollama) — no separate API keys.

## Framework Init Commands

```bash
codemie-<agent> init --list              # List frameworks available for the agent
codemie-claude init bmad                 # Install BMAD with the SDLC preset (BMM + TEA)
codemie-claude init bmad --preset minimal # Install BMAD Method only (BMM)
codemie-claude init bmad --interactive   # Use the upstream BMAD interactive installer
codemie-claude init bmad --force         # Update an existing BMAD install
```

BMAD defaults to a non-interactive SDLC install using `_bmad-output` for artifacts. Advanced BMAD options are available when needed:

```bash
codemie-claude init bmad --bmad-channel next
codemie-claude init bmad --bmad-modules bmm,tea --bmad-tools claude-code
codemie-claude init bmad --bmad-set bmm.user_skill_level=expert bmm.project_knowledge=research
```

## Proxy Commands

For the command groups, worked use cases and the table of deprecated forms, see [Proxy and Analytics Commands](PROXY-AND-ANALYTICS.md).

```bash
codemie proxy start              # Start the local proxy daemon
codemie proxy stop               # Stop the local proxy daemon
codemie proxy restart [--profile <name>]  # Restart the daemon, keeping its port and key
codemie proxy status             # Show daemon status
codemie proxy connect --vscode   # Configure VS Code BYOK to use the local proxy
codemie proxy connect --claude-desktop    # Configure Claude Desktop (3P) to use the local proxy; offers to import your own gateway profile
codemie proxy connect --claude-desktop --from "Work gateway" --import mcp,settings   # Choose the profile and categories without asking
codemie proxy connect --codex-desktop     # Configure the Codex desktop app to use the local proxy
codemie proxy disconnect --claude-desktop       # Re-apply your Claude Desktop profile and leave the CodeMie profile dormant; without an import record, remove the CodeMie gateway config from the "CodeMie Proxy" configuration only, whichever one is active
codemie proxy disconnect --vscode          # Remove the CodeMie provider from VS Code BYOK (your own models stay)
codemie proxy disconnect --vscode-claude-code   # Remove the CodeMie env vars from the VS Code Claude Code extension
codemie proxy disconnect --all             # Disconnect everything `proxy clients` shows as connected (then `codemie proxy stop` stops the daemon)
codemie proxy disconnect --codex-desktop  # Remove the CodeMie block from ~/.codex/config.toml
codemie proxy connect --omp              # Give oh-my-pi the live CodeMie model catalog
codemie proxy disconnect --omp           # Remove the CodeMie oh-my-pi extension
codemie proxy doctor --verbose   # Diagnose the proxy, with Desktop sessions and sync state
codemie proxy clients --json     # List every client and analytics connector: connected or not, config location, scope
codemie proxy connect --claude-otlp      # Analytics for every Claude client, installed or not; routes Claude Desktop and the extension through the proxy only when not configured yet
codemie proxy connect --copilot-otlp     # Analytics for every Copilot client, installed or not (Copilot Chat, Copilot CLI)
codemie proxy disconnect --claude-otlp   # Turn analytics off for every Claude client and remove that route
codemie proxy disconnect --copilot-otlp  # Turn analytics off for Copilot Chat and Copilot CLI
codemie proxy reset-mcp-auth --claude-desktop   # Clear Claude Desktop's saved MCP sign-ins so they can be redone
```

`codemie proxy connect --claude-desktop` does more than write the gateway config. While Claude Desktop's applied config points at the running daemon — whichever command started it — the daemon discovers Claude Desktop 3P local session transcripts from the `Claude-3p` storage directory and syncs metrics plus conversations to CodeMie under the client label `claude-desktop`.

**Importing your Claude Desktop gateway profile.** When Claude Desktop already has a gateway profile of your own, `codemie proxy connect --claude-desktop` does not write into it. It reads the profile, asks what to bring over, builds one reused profile named "CodeMie Proxy", applies that profile and records how to undo it. Your own profile stays exactly as it was. The same flow runs when `--claude-otlp` routes Claude Desktop through the proxy, including when the applied profile is your own gateway.

The import has three categories:

| Category | What it carries |
|---|---|
| `mcp` | The MCP servers of the source profile. A server whose name matches an organisation or bundled CodeMie server (compared without regard to case) is not copied; the report names it. |
| `plugins` | Your plugins: the plugin sources you have added and your plugin settings, copied as they are. |
| `settings` | Every other setting of the source profile that is not part of the gateway connection. Values Desktop sealed for the source profile cannot be copied and are listed as skipped. |

The gateway URL, key, provider and sign-in settings are always CodeMie's and are never taken from the source. Before asking, connect lists what the source holds by category, with counts and names, and says that projects from an earlier gateway profile stay available in gateway mode while projects from your Claude login do not appear there. Projects are not counted and not imported. Everything chosen but not carried over is listed with the reason. If you import none of the categories, the CodeMie profile holds only CodeMie's settings and your profile is untouched. When the source limits the allowed hosts, your list is kept and the host the gateway needs is added and named in the output.

Whenever your plugins will not be in the CodeMie profile (you did not import them, or connect could not copy them), connect warns before it writes anything. The same warning appears when no source is picked and the profile Desktop has applied is not CodeMie's. Claude Desktop uninstalls plugins whose source the applied profile does not list, when it next syncs. Disconnect brings your plugin sources back, but plugins that were already uninstalled are not reinstalled automatically.

Options of `proxy connect`:

- `--from <profile>`: the gateway profile to import from, by name or id. It is needed only when several gateway profiles exist and none is applied; the applied profile, or the only one, is used otherwise. Naming a profile that holds CodeMie's gateway, or one that is not a gateway profile, is an error and nothing is written.
- `--import <mcp,plugins,settings|all|none>`: the categories to import without asking, with or without a terminal. A value outside that list is rejected with the valid values. `--yes` does not imply an import.

Non-interactive behaviour: with a terminal, connect asks one question per category (and which profile, when it must choose: when several gateway profiles of yours exist and none of your own profiles is applied, the list ends with "Import nothing", the same as `--import none`), and Ctrl+C stops with nothing changed. With no terminal and no `--import`, nothing is imported: connect prints what it found and the exact `--import` option to use, prints the plugin warning above when it applies, and applies the CodeMie profile. With several gateway profiles of yours, none of them applied, no terminal and no `--from`, connect lists the names, names `--from` and `--import none` as the ways forward, and writes nothing.

When Claude Desktop has no gateway profile of yours, plugin adding is left on and connect notes that claude.ai account plugins do not carry over into gateway mode and how to add plugins back.

Restart Claude Desktop after connect and after disconnect.

`codemie proxy disconnect --claude-desktop` re-applies your own profile, unchanged, when the CodeMie profile is the applied one, and reports which profile is now applied and what CodeMie had imported from which profile. It does not delete the CodeMie profile: the "CodeMie Proxy" entry stays in Desktop's profile list, dormant, and the next connect reuses it (delete it in Desktop if you do not want it). If you switched to a different profile in Desktop since connecting, disconnect leaves Desktop as it is. If there is no profile of yours to go back to, it clears the applied profile and says so.

Legacy profiles: an earlier version of connect wrote CodeMie's gateway straight into a profile. A profile that holds CodeMie's local gateway without a connect record is treated as legacy, whatever its name. It is never offered as an import source and never restored; connect leaves it unchanged and tells you to re-enter your earlier gateway values in Claude Desktop. With only legacy profiles, connect takes the no-profile path above, and disconnect removes CodeMie's settings from the applied profile in place, as before.

`codemie proxy reset-mcp-auth --claude-desktop` removes the `custom3pMcpOAuth` entry, the saved MCP sign-ins of every server, from `config.json` in Claude Desktop's `Claude-3p` directory (`~/.config/Claude-3p/` on Linux, honouring `XDG_CONFIG_HOME`; `~/Library/Application Support/Claude-3p/` on macOS; `%LOCALAPPDATA%\Claude-3p\` on Windows) and leaves every other setting as it was. It prints the names of the servers it cleared, does not stop the proxy daemon or touch the gateway config, and is not part of `disconnect`. Without a client flag it lists the clients it can reset. A missing, unreadable or invalid `config.json` is reported with its path and left unchanged, and the command exits non-zero. After it runs:

> Fully quit Claude Desktop, start it again, then press Reconnect on each MCP server under Customize → Connectors.
> If the sign-ins come back, quit Claude Desktop, run this command again, then start Claude Desktop.

**One daemon for every client.** The daemon has no client identity of its own. `proxy connect` writes each client a key of its own — the gateway key with the client's name appended: `codemie-proxy.claude-desktop`, `codemie-proxy.vscode-claude-code`, `codemie-proxy.codex-desktop`, `codemie-proxy.vscode-byok`, and `codemie-proxy.codemie-daemon` for oh-my-pi — and a request is labelled and handled as the client its key names. A key that names no known client is refused like a wrong key. A request with the bare gateway key is served as the client an older CLI recorded for the daemon, else as `codemie-daemon`, so a client set up by an older CLI keeps working.

**After an update.** A daemon started by an older CLI is replaced on its own port by `proxy connect`, `proxy start`, `proxy restart` and a hook's cold start: a hook and `proxy start` start the new daemon from the old one's own state, `proxy restart` keeps its port and key, and `proxy connect` starts it from the profile it connects with, as a connect always does. Claude Code's `UserPromptSubmit` and `PostCompact` hooks keep a live older daemon for that prompt. `proxy connect`, `proxy start` and `proxy restart` then move every client that still holds the bare gateway key to its own key and print one line per client with the application to restart; a config that cannot be written gives one warning line and does not fail the command. After a reboot nothing starts the daemon but a hook or a typed command: run `codemie proxy start`. After a downgrade to an older CLI run `codemie proxy connect` again with that CLI: its daemon accepts the bare gateway key only.

**Stopping the daemon on Windows.** Windows can give a dead daemon's process id to another program, so on Windows `proxy stop`, `proxy restart`, `proxy connect`, `analytics sync install` / `uninstall` and a hook that replaces an older daemon signal the daemon only when its `/health` answer proves it is that daemon. A state left by a daemon that is gone is cleared without a signal (`proxy stop` still prints `✓ Proxy stopped`). A process that cannot be proven — it does not answer within 5 s, the request fails (the message names how), its port refuses connections while its state records a restart (in progress, failed, or given up), or, after the stop's `SIGTERM`, it refuses connections, does not answer or the request fails while its process is still alive — is not stopped: the command fails with its process id and the cause. A process gone by then ends the stop. If Task Manager shows that process as `node.exe` running CodeMie, end it, else restart Windows; then run the command again.

**Model list.** The connector writes no model list into the Desktop config. Desktop asks the daemon's `GET /v1/models` on every start, and the daemon answers from the CodeMie catalog of the profile's project: every Claude model the project allows plus every router that routes only to Claude models, each under its CodeMie name. The newest preferred Opus, Sonnet and Haiku come first (the first is Desktop's default), then the routers, then the rest in catalog order. Non-Claude models the profile opted into with `codemie-claude models select` come last. After the project's Models tab changes, quit and reopen Claude Desktop; `connect` does not need to run again. The daemon must be running when Desktop starts, otherwise the picker stays empty until Desktop retries.

### VS Code BYOK custom endpoint

Configure VS Code Stable with the currently selected SSO-backed CodeMie profile:

```bash
codemie proxy connect --vscode
codemie proxy connect --vscode --profile work
codemie proxy connect --vscode --insiders
```

The connector resolves the selected profile once, synchronizes skills, and writes every enabled tenant model from the live catalog into VS Code's `User/chatLanguageModels.json`, in catalog order. Known families are enriched from the capability table; unknown models get conservative defaults rather than being dropped. The output limit (`maxOutputTokens`) resolves in the order tenant catalog, built-in capability table, default (8192). The input limit (`maxInputTokens`) is the catalog `max_input_tokens` minus the resolved output limit, so input plus output fits the context window; when the catalog has no usable input value, or the subtraction is not positive, it is the table value or 128000. The profile's default model does not affect which models are written. VS Code sends the configured model ID directly; the proxy authenticates the request, adds CodeMie context headers, and applies only the documented compatibility normalization before forwarding.

`--profile <name>` is a one-command override and does not change the active CodeMie profile. Model and project remain independent: the model is written into VS Code configuration, while `codeMieProject` is passed to the daemon and emitted as `X-CodeMie-Project`. When a selected profile has no project of its own, compatible repository-local project context continues to apply through the standard profile merge rules.

The SSO credentials remain in CodeMie and are never added to VS Code. The connector preserves an existing `${input:chat.lm.secret.*}` reference, but does not write a plaintext key or generate a placeholder when no valid reference exists.

For a new provider or an invalid existing key, the command prints this required one-time action:

```text
One-time VS Code secret setup required:
1. Open VS Code and Press ⇧⌘P (macOS) or Ctrl+Shift+P (Windows/Linux).
2. Find Chat: Manage Language Models
3. In opened dialog Right-click any CodeMie model → Update API Key
4. Enter API key: codemie-proxy.vscode-byok
Reload VS Code, then select a CodeMie model from the model picker
```

VS Code stores that local key in its secret storage and adds the reference to the configuration. The CLI cannot inspect whether an existing secret reference still resolves; if VS Code reports a missing or invalid key, use **Update API Key** again.

The managed provider has this effective structure for a GPT-5.6 Responses entry. The port is taken from the running daemon, including a fallback port; other catalog entries retain their model-specific API type and capabilities:

```json
[
  {
    "name": "CodeMie",
    "vendor": "customendpoint",
    "apiType": "chat-completions",
    "models": [
      {
        "id": "gpt-5.6-sol-2026-07-09",
        "name": "gpt-5.6-sol-2026-07-09",
        "url": "http://127.0.0.1:4001/v1/responses",
        "apiType": "responses",
        "toolCalling": true,
        "vision": true,
        "streaming": true,
        "thinking": true,
        "zeroDataRetentionEnabled": true,
        "supportsReasoningEffort": [
          "none",
          "low",
          "medium",
          "high",
          "xhigh",
          "max"
        ],
        "reasoningEffortFormat": "responses",
        "maxInputTokens": 922000,
        "maxOutputTokens": 128000
      }
    ]
  }
]
```

VS Code derives `medium` as the default reasoning effort from the managed model's supported
effort levels and owns the selected model settings. The connector removes stale CodeMie model
settings on each run to avoid racing with VS Code's configuration editor, while preserving
unrelated providers, models, settings, and unknown provider properties. It rejects malformed JSON
or a non-array root without overwriting the file. Re-running the command with another profile
replaces the previous CodeMie-managed model without changing unrelated entries.

GPT-5.5 and all three GPT-5.6 entries use the Responses API with
`zeroDataRetentionEnabled: true` and Responses-format reasoning. Current VS Code builds use this
flag to construct each request from the complete conversation held locally, send `store: false`,
omit `previous_response_id`, and replay assistant, function-call, and function-call-output items.
Use `medium` as the initial baseline; `none`, lower efforts, and `xhigh`/`max` remain selectable
according to each model's advertised capability list.

The proxy does not cache conversation state or rewrite response streams. Its bounded compatibility
layer adds a safe `user` value when needed and limits long identifiers to 32 characters.

Encrypted reasoning content is forwarded unchanged: the gateway runs LiteLLM
`encrypted_content_affinity`, so a follow-up carrying encrypted state is routed back to the
deployment that produced it and cross-turn reasoning continuity is preserved. If an affinity pin
expires and upstream rejects the replayed state, the proxy strips reasoning state for the
remainder of that proxy's lifetime — that turn reports an error, then the session self-heals with
reduced hidden-reasoning continuity. Prefer a current VS Code release (1.122 or newer) so the
stateless flag and marker suppression are honored.

Check the daemon context with `codemie proxy status`. Automated VS Code BYOK configuration
and routing coverage runs as part of `npm test`.

#### Troubleshooting VS Code BYOK

| Symptom | Likely cause | Action |
|---|---|---|
| Model does not appear | VS Code has not reloaded the configuration | Reload VS Code and open Chat: Manage Language Models |
| Missing or invalid API key | The secret reference does not resolve | Right-click CodeMie Profile Model → Update API Key and enter `codemie-proxy.vscode-byok` again |
| HTTP 401 from localhost | The stored local key is missing or stale | Right-click CodeMie Profile Model → Update API Key and enter `codemie-proxy.vscode-byok` |
| HTTP 401/403 from upstream | Expired SSO session | Run `codemie profile login`. When the login is gone the proxy keeps its port, answers 401 ("CodeMie SSO session expired") and opens a browser sign-in for a request that carries the local key; it resumes by itself after a successful login |
| Model-not-found error | VS Code still has an old profile model ID | Re-run `codemie proxy connect --vscode` |
| Configuration is rejected | `chatLanguageModels.json` is malformed or not an array | Repair the file; the connector leaves invalid content unchanged |
| VS Code still uses old settings | Model configuration was not reloaded | Reload VS Code |
| New tenant models missing | VS Code configuration was written before the tenant catalog grew | Re-run `codemie proxy connect --vscode` |
| `previous_response_id` appears in a VS Code request | VS Code is older than the stateless Responses implementation or has stale model metadata | Upgrade to a current VS Code release, re-run the connector, reload VS Code, and verify `store: false` plus no `previous_response_id` in Chat Debug logs |
| `previous_response_not_found` occurs on a follow-up | The client is still using stateful Responses replay | Complete the compatibility check above; do not add proxy-side response caching or deployment affinity |
| `invalid_encrypted_content` occurs on a follow-up | The affinity pin expired, or `encrypted_content_affinity` is not configured on the gateway | Retry the turn — the proxy strips reasoning state after the first rejection and the session continues. If it recurs on every session, verify the gateway's `optional_pre_call_checks` and `deployment_affinity_ttl_seconds`. Never share encrypted reasoning content in logs |
| An effort value is rejected | The selected effort is not supported by that model/deployment | Choose an advertised effort (`none`, `low`, `medium`, `high`, `xhigh`, or `max` as listed for the model) and certify the deployment before broad rollout |
| Inline suggestions still use Copilot | Expected limitation | BYOK covers chat/agent workflows, not inline completion |

### Claude Desktop 3P

#### `codemie proxy connect --claude-desktop`

Connect Claude Desktop 3P to the local CodeMie proxy.

```bash
codemie proxy connect --claude-desktop
codemie proxy connect --claude-desktop --profile codemie-new
```

Behavior:
- uses the effective active CodeMie profile by default (including a local selection that references a global profile)
- `--profile` overrides for the current run only
- fails if the resolved profile is not a CodeMie SSO profile
- writes to Claude Desktop's config library, resolved per platform:

| Platform | Config library |
|---|---|
| macOS | `~/Library/Application Support/Claude-3p/configLibrary/` |
| Windows | `%LOCALAPPDATA%\Claude-3p\configLibrary\` |
| Linux | `$XDG_CONFIG_HOME/Claude-3p/configLibrary/`, else `~/.config/Claude-3p/configLibrary/` |

The command updates the `CodeMie Proxy` configuration and makes it the active one, even when you had switched Claude Desktop to another configuration; that configuration is left untouched, and the command prints `Switched Claude Desktop's active configuration from "<name>" to "CodeMie Proxy".` when it changed which one is active.

MCP servers you added to the `CodeMie Proxy` configuration, and managed MCP servers you edited there since the last connect, are kept on reconnect and on `disconnect`; only unedited managed entries are updated or removed. An edit stays yours through `disconnect` and a later connect, and after the catalog drops a server and adds it back. On the first reconnect after upgrading the CLI, managed servers are refreshed once, because no earlier edit was recorded; edits made after that are kept.

On Linux this requires Claude Desktop's Ubuntu/Debian beta. If `/etc/claude-desktop/managed-settings.json` is present, the command warns that the write **may** have no effect: Claude Desktop applies a managed (MDM) source in preference to local configuration. The check is presence-only — the file is never read.

The warning is not a verdict. A managed source that sets only `disableAutoUpdates` and `autoUpdaterEnforcementHours` leaves every other setting local, so the write still applies. If routing really is being ignored, ask your administrator to carry the gateway settings in the managed source — do not delete the file, which is root-owned and typically redeployed by MDM.

Recommended setup:

```bash
codemie proxy connect --claude-desktop
```

After the config is written, quit and reopen Claude Desktop.

**Cowork sessions in CLI Analytics.** While Claude Desktop is connected, the daemon also sends the Cowork sessions it served to CLI Analytics: its turns, tool calls, subagents, tokens and cost appear on the CLI Analytics tab under the signed-in user and the profile's CodeMie project. A session that ran while the daemon was stopped is sent once the daemon runs again, up to 7 days back. Nothing has to be switched on. Sessions of the Code tab are not sent this way; they are covered by the Claude Code hooks. These stop a Cowork session from being sent:

- `codemie proxy analytics disable`, or the session's folder under `codemie proxy analytics exclude` — the same switches as for Claude Code; the folder allowlist of `connect --claude-otlp` does not apply to Cowork;
- no CodeMie project for the session's folder — `codemie proxy doctor` then shows `Last dropped: no_project` in its analytics delivery section;
- Claude Desktop's config not pointing at the running daemon — no new session is taken (see the Claude Desktop collection section of `codemie proxy doctor` below); a session already being collected is still read to its end and gets its end and final summary;
- none of the session's requests having gone through this daemon.

**Collection follows Claude Desktop's config, not the way the daemon was started.** Every daemon collects Desktop sessions while Claude Desktop's applied config points at it — its port, with the gateway key or Desktop's own key — whichever of `proxy connect`, `proxy start`, `proxy restart` or a hook's cold start started it. A session active after Desktop was connected is collected, and one that began earlier is sent from that moment on. With Desktop disconnected or pointed at another port nothing new is discovered, and a session already being collected is still finalised: a Cowork session is read to its end, its end and final summary are sent, and what is written to it afterwards waits for the next connection. A regular session the daemon was collecting is followed until it is quiet while Desktop has no gateway at all (after `codemie proxy disconnect --claude-desktop`) and is closed at its real last activity; with Desktop pointed at another gateway it is closed after the inactivity timeout, since that gateway serves it from then on. A session's end that this daemon could not send is retried every 10 minutes, whether Desktop is connected or not (while it is not connected, a send that failed when nothing else was waiting to be re-sent is first retried no sooner than 10 minutes later); what an earlier daemon process left waits for the next connected poll. A daemon started anew asks for the port the clients were connected with; `proxy restart` of a running daemon keeps the port it holds. `proxy start` beside a running daemon of another profile or port stops with `A proxy is already running with different settings` and the command that stops it.

**`codemie proxy doctor`** prints one heading per section, in this order: `Daemon`, `Authentication and upstream`, `Clients`, `Analytics connectors`, `Analytics delivery`, `Claude Desktop collection`, `Environment` (an older CodeMie CLI first on `PATH`). Every section shows at least one line; when there is nothing to report it is an `ok` or `info` line, e.g. `None connected` with `no analytics collected — run: codemie proxy connect --claude-otlp (or --copilot-otlp)` under `Analytics connectors`. With nothing connected and the daemon stopped, only the `Daemon` line names `codemie proxy connect` and nothing is an error. A repair command for an analytics connector names `--scope user` for a connector in user scope and no `--scope` for one in project scope, so its project list is kept (`--scope project` would add the current directory). The report ends with one count line, e.g. `2 warnings, 0 errors`; the exit code is 1 only when a section is an error. `--json` carries every section with its `id`. On a local-folder machine whose last start of the local proxy did not come up, the `Daemon` line is the error `Proxy failed to start at <time>: <reason>. Log: <path>; set up to use it: <clients>` (the reason the proxy's last `[proxy-daemon]` line, else its first `…Error` line, else the start's own error; the log `~/.codemie/logs/proxy-daemon-start.log`, left out when that start could not open it; `<clients>` the connected clients that need a running proxy, that part left out when there are none) with `codemie proxy start` and `codemie analytics sync uninstall` as the ways out, and the exit code is 1.

**`codemie proxy doctor` with Claude Desktop connected** reports Claude Desktop collection:

| Finding | Meaning |
|---|---|
| `Claude Desktop: collecting` | Claude Desktop's applied config points at this daemon. |
| `Claude Desktop: not collecting — Claude Desktop points at port <a>, the proxy listens on <b>` | The port Claude Desktop points at was taken; the hint's command (`codemie proxy connect --claude-desktop`) re-writes Claude Desktop's config, then restart Claude Desktop. |

`codemie proxy doctor` shows, in its analytics delivery section, a `Last dropped: <reason> (<stream>, <time>)` line (the time in the local time zone, `YYYY-MM-DD HH:mm:ss +HH:MM`) naming the latest analytics data that was not stored: a backend refusal (`cli_analytics_disabled`, `project_context_required`, `project_context_conflict`) or a local one (`no_project`, with a hint to set a project, or `project_conflict_discard`, when a session's folders belong to different CodeMie projects).

#### `codemie proxy status`

Prints facts only: `Status` (`running, healthy`, `running but UNHEALTHY` or `stopped`), `URL`, `Port`, `API Key`, `Client keys`, `Profile`, `Project` (when set), `Version` (the CLI version the daemon was started by, `older CLI` for a daemon of an older CLI) and `Uptime`. The gateway key is masked as `****` on the `API Key` and `Client keys` lines and in `--json`; `--show-key` shows it in full. When `codemie proxy doctor` would report a warning or an error, one more line follows: `Issues found — run: codemie proxy doctor`. Client port and key mismatches, Claude Desktop collection, analytics delivery, the Claude Code OTLP endpoint and an older CLI on PATH are reported by `codemie proxy doctor`, not here.

After `Project` (the daemon's own project, which labels model requests and is unchanged), the text output reports the **background destination** saved by `proxy connect`: its project and environment, whether its sessions are held, and the consent answer; the lines are listed in [PROXY-AND-ANALYTICS.md](PROXY-AND-ANALYTICS.md#the-background-destination).

On a machine whose background destination is the local folder (`codemie analytics sync install`, [ANALYTICS-SYNC.md](ANALYTICS-SYNC.md#the-local-folder)) the text output prints the local side in place of `Profile` and `Project`: the stored sessions, the scheduled job, a hook or a job whose recorded Node or script is gone, the last delivery per target and one row that counts the sessions of the lookback by state (`Sessions of the last 7 days: 3 not moved yet, 1 move not finished, 12 moved — 10 delivered, 2 not delivered yet`, the states with sessions only; `… could not be counted` when a part cannot be read); `codemie proxy doctor` prints the same row (in `--json` too) and, with `--verbose`, one line per session, and `codemie proxy analytics status` lists the sessions; the keys of `--json` stay. There `codemie proxy start` and `codemie proxy restart` start and restart the local proxy; with `--profile`, and for every `codemie proxy connect`, the command shows that the project replaces the local folder and asks first (`--yes` answers yes; without a terminal and without `--yes` nothing changes and the command exits 1).

`--json` prints `status` (`healthy` or `unhealthy`), `apiKey` (masked unless `--show-key`), `url`, `port`, `profile`, `project` (when set), `version` (`null` for a daemon of an older CLI) and `uptimeSec`; a stopped daemon prints `{"status":"stopped"}`. It never prints the `Issues found` line.

The earlier deep-check option of `proxy status` is deprecated (removal on 2026-12-31): it still runs the authenticated upstream check and prints a notice to stderr; use `codemie proxy doctor`. The `inspect desktop` subcommand is deprecated the same way; use `codemie proxy doctor --verbose`, which shows Claude Desktop's storage directories, its recent sessions and whether each was ingested. See the Deprecated section of the CHANGELOG.

#### Per-session lines

`codemie proxy analytics status` and `codemie proxy doctor` list every analytics session the proxy's queue still holds, one line each: the spool root, every destination segment of the spool and the queue of batches held for a login, a session found in more than one of them shown once. Waiting sessions come first, then the rest, by session id. Text output prints at most 50 lines, then `… and <n> more`. A line reads `<session id> · <project> · <environment> · <last delivery> · <state>`:

- **project** — the session's recorded destination, else its own recorded project, else `unknown`;
- **environment** — the recorded destination's, else the background destination's for a session held for a login or in its segment; a session at the spool root shows the background destination's environment marked `(current destination)`; else `unknown`;
- **last delivery** — `last delivery <ISO time>`, the last time CodeMie accepted a batch of the session (hooks-only or partly accepted batches count, a discard does not), or `no delivery recorded` (a session recorded before this version included); while the running proxy was started by an older CLI every line reads `last delivery unknown (codemie proxy restart)`;
- **state** — at most one, with the command that resolves it:

| State | When | Command |
| --- | --- | --- |
| `Waiting for login` | a batch held for a login: of the background destination | `codemie profile login --url <its login address>` |
| `Waiting for login` | a batch held with no background destination saved, or for a login whose owner is not resolved yet | `codemie proxy connect` |
| `Not sent yet` | a batch held for another destination that the session's destination record names (a `codemie-<agent>` launch's session proxy, or an earlier background destination) | `codemie profile login --url <that environment's login address>`, with when it works: a running CodeMie launch of that destination sends it once signed in as its owner; the current background destination cannot, unless that destination is restored; deleted after `OTLP_HELD_RETENTION_MINUTES` (default 24h, as the running daemon reports it) otherwise |
| `Not sent yet` | a batch held for an earlier account or destination that no record names | — cannot be sent from the current destination; deleted after `OTLP_HELD_RETENTION_MINUTES` (default 24h, as the running daemon reports it) unless that destination is restored |
| `Waiting for consent` | held for lack of consent for a personal subscription | `codemie proxy analytics consent grant, then codemie proxy analytics resend once a yes stands` |
| `Rejected by backend` | CodeMie refused the session: its stop code (`contract_unsupported`, `consent_invalid`, `requires_session`, `response_unverified`), its reason text, or the HTTP code of a rejected delivery | — |
| `Not sent yet` | held for any other reason, a delivery failure that is retried, or unsent data | — |
| `no state` | nothing unsent | — |

`proxy doctor` adds the technical reason of a `Not sent yet` line (the hold reason, the stop code, `codemie proxy restart` for an analytics endpoint mismatch, or the delivery failure with its next retry); `proxy analytics status` does not. The held counts in the background destination lines and the doctor's `On hold` rows are counts of these lines by state; `proxy status` and `proxy start|restart|connect` print those counts and no session lines. `On Windows a login address that cmd.exe or PowerShell would change inside double quotes (a `"`, `$`, backtick, `!` or a `%` that is not a `%XX` escape) is named in prose instead of a command. A session held under several bindings shows the one the user can release first: the background destination's, then no destination, a login, another destination, an earlier one. `proxy analytics status --json` carries every line in a `sessions` array, present also with the proxy stopped or nothing connected (`[]` when the queue is empty), each with `id`, `mode`, `project`, `environment`, `lastDeliveryAt`, `state` (`waiting_login`, `waiting_consent`, `rejected`, `not_sent` or `null`) and, when set, `environmentIsCurrent`, `reason`, `command` and `action` (the prose remedy of a line no single command fixes, such as a batch held for an earlier account or destination).

#### `codemie proxy clients`

Lists every client and analytics connector `codemie proxy connect` can set up — Claude Desktop, the VS Code Claude Code extension (stable and Insiders), Codex desktop, VS Code BYOK (stable and Insiders), oh-my-pi, and the Claude Code, Copilot CLI and Copilot Chat analytics connectors — one row each: connected or not, its config location and, for a connected analytics connector, its scope (`user` or `project`; the project list stays in `codemie proxy analytics status`).

A config location that cannot be shown reads `not installed` when the application is not on this machine (for example VS Code Insiders) and `unavailable on this platform` only when the client cannot run on this operating system.

A row of one of the five analytics clients (Claude Code, the VS Code Claude Code extension, Claude Desktop, Copilot Chat, Copilot CLI) that is not connected names the command that connects it:

```
Clients:
  Claude Desktop                          connected
  VS Code Claude Code extension           not connected — run: codemie proxy connect --claude-otlp
  ...
Analytics connectors:
  Claude Code                             connected, scope user (all projects)
  Copilot CLI                             connected, scope project
  Copilot Chat                            not connected — run: codemie proxy connect --copilot-otlp
```

| Client | Found when |
|---|---|
| Claude Code | the `claude` binary is on `PATH`, or `~/.local/bin/claude` exists (not on Windows) |
| VS Code Claude Code extension | the VS Code user-data directory exists, stable or Insiders |
| Claude Desktop | the application is in `/Applications` or `~/Applications` (macOS); on Windows and Linux it always counts as found |
| Copilot Chat | the stable VS Code user-data directory exists |
| Copilot CLI | the `copilot` binary (or the command `CODEMIE_COPILOT_BIN` names) is on `PATH`; a `CODEMIE_COPILOT_BIN` that is a path (absolute, or relative to the current directory) is found when that file exists |

A found client reads `not connected — run: codemie proxy connect <the flag of its vendor>` (`--claude-otlp` or `--copilot-otlp`); one that is not found reads `not found — run: codemie proxy connect <the flag of its vendor>`, which configures it so it works once installed. With VS Code Insiders alone the extension's hint names `codemie proxy connect --claude-otlp --insiders`. Under a daemon of an older CLI a found client reads `not connected` with no command: the restart `codemie proxy doctor` names comes first. A Claude Desktop whose config is a local gateway with a key this proxy does not accept reads `points at a local gateway with a key this proxy does not accept — if it should use CodeMie, run: codemie proxy connect --claude-otlp`. A binary is looked up with `which` / `where.exe` under a 3-second limit; a lookup that runs out, or whose `which` / `where.exe` fails to start, counts as found. Whether a row is connected comes from the same table `codemie proxy disconnect --all` and the doctor client section read.

`--json` prints `{"clients": [...]}`, one entry per row with `id`, `kind` (`client` or `analytics-connector`), `label`, `flag`, `connected`, `configLocation`, `analytics` and, when set, `scope` and `error`. The entry of an analytics client also carries `found` and, while it is not connected, `hint` (the text the row shows).

#### Troubleshooting Claude Desktop 3P

```bash
codemie profile status
codemie proxy connect --claude-desktop
codemie proxy status
codemie proxy doctor --verbose
codemie proxy stop
codemie proxy connect --claude-desktop
```

If Claude Desktop still appears connected to Anthropic subscription or another Gateway:
1. Quit Claude Desktop.
2. Sign out or clear the previous provider setup in Claude Desktop.
3. Reconnect with CodeMie.
4. Reopen Claude Desktop.

CodeMie cannot forcibly log you out from Claude Desktop. It can only write the CodeMie proxy configuration and help you inspect the current integration state.

### Codex Desktop

Point the Codex desktop app — Codex as it ships inside the ChatGPT desktop app — at CodeMie models through the local proxy:

```bash
codemie proxy connect --codex-desktop
codemie proxy connect --codex-desktop --profile work
codemie proxy connect --codex-desktop --model gpt-5-codex
```

The app embeds the same Codex core as the Codex CLI and reads the same user-level `~/.codex/config.toml`, so the connector configures it by writing that file. It splices in a CodeMie-managed block delimited by sentinel comments: a header region at the top of the file holding `model_provider` and `model`, and a `[model_providers.codemie]` table at the end holding the proxy `base_url`, `wire_api = "responses"`, and a static `Authorization` header carrying Codex desktop's own key (`codemie-proxy.codex-desktop`). Everything outside those two regions — including your comments, key order and formatting — is preserved byte for byte.

`~/.codex/auth.json` is never touched. Writing a provider key there would flip the app into API-key auth mode and disable features that depend on your ChatGPT account.

After connecting, **quit and reopen the ChatGPT desktop app**. Configuration is read at startup.

The connector pins a model — the newest GPT/Codex deployment the proxy exposes — and prints which one it chose. `--model <slug>` overrides that choice and is validated against the models the proxy actually exposes.

The proxy also repairs requests the upstream gateway would reject but that direct OpenAI accepts — currently, tool definitions carrying an empty `description`, which the app's Work mode and some MCP servers emit. The empty description is replaced with the tool's own name; JSON-schema property descriptions are left alone.

**Switching models in the app's picker works.** The app owns the `model` key and writes its picker selection back into `~/.codex/config.toml`, overwriting the pinned value, and the names it writes are undated (`gpt-5.6-luna`) while CodeMie deployments are dated (`gpt-5.6-luna-2026-07-09`). The proxy resolves the difference: it matches the requested name to a deployment CodeMie actually has, and when nothing matches it falls back to the newest available deployment and records the substitution in the proxy log. The picker itself still displays `Custom` rather than the CodeMie model name, which is an upstream limitation — the desktop renderer filters locally configured models out of the list.

`--overwrite` has two effects for this target. It bypasses both the app-not-found check — useful when the app is installed somewhere the connector does not look — and the refusal to replace an existing non-CodeMie `model_provider`.

The connector refuses to write, and changes nothing, when the app cannot be found, when `~/.codex/config.toml` is not valid TOML, when the config already selects a different custom provider, or when the proxy exposes no GPT/Codex-compatible model.

#### Disconnecting

```bash
codemie proxy disconnect --codex-desktop
```

Disconnect removes the managed regions and restores any top-level keys the connector commented out, so a plain Codex run behaves exactly as it did before the first connect. Edits you made to the rest of the file while connected are kept. A pre-connect snapshot remains at `~/.codex/config.toml.codemie-backup` and is restored automatically only if surgical removal cannot produce a parseable file.

The daemon keeps running — it may still be serving other connected targets. Stop it with `codemie proxy stop`.

#### Codex home: app versus CLI

The `codemie-codex` CLI agent isolates its own state under `~/.codex/codemie/home`, while the desktop app uses the default `~/.codex`. That is deliberate, so running the CLI never disturbs the app. The consequence is that the two surfaces have separate sessions, history and settings; the same conversation will not appear in both. If you set `CODEX_HOME` yourself, the connector honours it and prints the config path it resolved.

### oh-my-pi (omp)

Give [oh-my-pi](https://github.com/can1357/oh-my-pi) the models of the active CodeMie profile — the same list `codemie models list` prints — with their cost, context window, output cap, and image input:

```bash
codemie proxy connect --omp
codemie proxy connect --omp --profile work
```

The connector installs a CodeMie-managed extension at `~/.omp/agent/extensions/codemie-models.js` (`PI_CODING_AGENT_DIR` and `PI_CONFIG_DIR` are honoured the way omp honours them). omp loads it on startup, and it registers two providers whose model lists are fetched live from the proxy daemon's `/v1/llm_models?include_all=true`:

| omp provider | Wire | Models |
|---|---|---|
| `codemie` | OpenAI — Chat Completions, or Responses for the GPT deployments that require it | everything else |
| `codemie-claude` | Anthropic Messages | Claude deployments (id contains `claude` or `anthropic`) and routers whose tiers are all Claude |

An omp provider binds one base URL, API and auth mode, so the OpenAI wire uses `<daemon>/v1` with a Bearer key while the Anthropic Messages wire uses the `<daemon>` root with `authHeader`. Per-model API overrides within one provider are unverified against omp v18.12.3.

Costs are converted from the catalog's USD per token to omp's USD per million tokens. Image-generation and embedding deployments are left out of the chat rosters. omp caches the roster for 24 hours; run `omp models refresh` after the profile's models change. A router's `maxTokens` is the lowest `max_output_tokens` among its tier targets (128,000 on the current catalog). This value comes from metadata, and a `max_tokens: 128001` request was accepted, so it is not a proven hard limit. When no tier cap is known, 32,000 is used. The extension reads the daemon URL and gateway key from `~/.codemie/proxy-daemon.json` (`$CODEMIE_HOME/proxy-daemon.json` when `CODEMIE_HOME` is set) once when omp loads the extension, sends the key with its client name appended (`codemie-proxy.codemie-daemon`), and uses it for both model discovery and inference, so restart omp after the daemon's port or key changes; when that file is missing or unreadable it falls back to `http://127.0.0.1:4001` and the `codemie-proxy.codemie-daemon` key. If the daemon is down, omp keeps its last cached roster.

To send inference through another local hop that forwards to the daemon (for example a caching proxy), set `CODEMIE_OMP_BASE_URL` in omp's environment; the catalog is still read from the daemon itself.

omp's requests carry its own key, so they are labelled and handled as `codemie-daemon` whichever other clients the daemon serves; `--omp` can be combined with any other target, `--vscode` included. If the Claude Code analytics confirmation is declined in `connect --omp --claude-otlp`, that target is dropped and omp is still installed. Without an interactive terminal that combination needs `--yes`, otherwise the whole run fails before omp is configured.

`--overwrite` replaces a file at the extension path that CodeMie did not install; without it the connector refuses. Re-running the connector after a CLI upgrade refreshes the installed copy.

```bash
codemie proxy disconnect --omp
```

Disconnect deletes the extension only if CodeMie installed it. Restart omp to drop the two providers.

### Global Options

```bash
--task <task>            # Execute a single task using the built-in agent and exit
-s, --silent             # Enable silent mode
--help                   # Display help for command
--version                # Output the version number
```

## Agent Shortcuts

Direct access to agents with automatic configuration.

### Common Options (All Agents)

All agent shortcuts support these options:

```bash
--help                   # Display help for agent
--version                # Show agent version
--profile <name>         # Use specific provider profile
--provider <provider>    # Override provider (ai-run-sso, litellm, ollama)
-m, --model <model>      # Override model
--api-key <key>          # Override API key
--base-url <url>         # Override base URL
--timeout <seconds>      # Override timeout (in seconds)
-s, --silent             # Enable silent mode (long form only for codex, gemini and opencode, which use -s natively; opencode: `codemie-opencode -s <session-id>` resumes an OpenCode session, use `--silent` for silent mode; `codemie-code` behaviour is tracked in a separate ticket)
--task <prompt>          # Run a single task in headless (non-interactive) mode and exit
--reasoning-effort <level> # Reasoning/thinking effort: minimal|low|medium|high|xhigh|max (see below)
--resume <session-id>    # Resume a previous agent session by id (see below)
--jwt-token <token>      # JWT token for authentication (overrides config and CODEMIE_JWT_TOKEN)
```

### Built-in Agent (codemie-code)

```bash
codemie-code                     # Interactive mode
codemie-code "message"           # Start with initial message
codemie-code health              # Health check
codemie-code --help              # Show help with all options

# With configuration overrides
codemie-code --profile work-litellm "analyze codebase"
codemie-code --model claude-sonnet-4-6 "review code"
codemie-code --provider ollama --model codellama "generate tests"
```

### External Agents

All external agents share the same command pattern:

```bash
# Basic usage
codemie-claude "message"         # Claude Code agent
codemie-claude-acp               # Claude Code ACP (invoked by IDEs)
codemie-codex-acp                # Codex ACP (invoked by IDEs)
codemie-agy --task "message"     # Antigravity CLI agent
codemie-agy-acp                  # Antigravity CLI ACP (invoked by IDEs)
codemie-gemini "message"         # Deprecated: runs codemie-agy
codemie-gemini-acp               # Deprecated: runs codemie-agy-acp
codemie-opencode-acp             # OpenCode ACP (invoked by IDEs)

# Health checks
codemie-claude health
codemie-agy health
codemie-gemini health

# Note: codemie-claude-acp, codemie-codex-acp, codemie-agy-acp, codemie-gemini-acp,
# and codemie-opencode-acp don't have interactive mode or health check — they're
# designed to be invoked by IDEs via ACP protocol

# With configuration overrides
codemie-claude --model claude-sonnet-4-6 --api-key sk-... "review code"
codemie-gemini -m gemini-2.5-flash --api-key key "optimize performance"
codemie-agy -m claude-sonnet-4-6 --task "optimize performance"   # any CodeMie catalog model
# With profile selection
codemie-claude --profile personal-openai "review PR"
codemie-gemini --profile google-direct "analyze code"

# Agent-specific options (pass-through to underlying CLI)
codemie-claude --context large -p "review code"      # -p = print mode (non-interactive)
codemie-gemini -p "your prompt"                      # -p for gemini's non-interactive mode
codemie-agy --output-format json -p "your prompt"    # agy flags pass through unchanged

# Implement planned task without asking any questions (silent mode)
codemie-claude --task "Implement task 1" --silent --dangerously-skip-permissions --output-format stream-json --verbose
```

**Note**: Configuration options (`--profile`, `--model`, etc.) are handled by CodeMie CLI wrapper. All other options are passed directly to the underlying agent binary.

### Non-Claude Models in Claude Code and Claude Desktop

The Claude Code `/model` picker and Claude Desktop's model list offer only Claude-family models by default. To offer other models from your project's catalog as well, pick them per profile:

```bash
codemie-claude models select [--profile <name>]   # checkbox list of the project's non-Claude models
codemie-claude models list   [--profile <name>]   # show what is selected
codemie-claude models add    <model...> [--profile <name>]   # add by catalog ID or name, e.g. gemini-3.1-pro
codemie-claude models remove <model...> [--profile <name>]   # remove by the ID shown in `models list`
```

`add` and `remove` are the scriptable counterparts of `select`: `add` accepts only non-Claude models the project catalog serves, and `remove` works from the profile alone, so it also clears a model the catalog no longer offers.

The choice is saved as `claudeExtraModels` in the profile, and the list offered is the profile's project catalog (its Models tab). Claude Code picks it up on its next start (a launch that leaves Claude Code's telemetry to [your own collector](PROXY-AND-ANALYTICS.md#your-own-opentelemetry-collector-for-claude-code) and is given your own `--settings` gets no CodeMie `/model` list); restart Claude Desktop to refresh its model list. Non-Claude models may not support every Claude-specific feature (thinking, prompt caching, some tools).

**Claude Code** lists an extra model under its real ID, marked *Not a Claude model* in `/model`. Anthropic does not support Claude Code with non-Claude models; CodeMie's proxy forwards the request to the model as-is.

**Claude Desktop** rejects any model whose ID does not read as Claude, in model discovery and in a fixed `inferenceModels` list alike. So the proxy's `GET /v1/models` lists an extra model under an opaque ID, `claude-x-<10 hex characters>` (a hash of the real ID), with its real name as the display name, and maps that ID back to the real model on every request. In practice:

- The picker shows the real name (for example *Grok 4.6*); transcripts and logs record the `claude-x-…` ID Desktop sent and the real model the response came from.
- Desktop and the Claude Code session it runs treat the model as an unknown Claude model: default context window, no model-specific Effort control. Claude Code logs `unrecognized_model` for it, which is harmless.
- The ID is stable for a given model, so a conversation keeps working across restarts. After `models remove` it is no longer listed, and a request that still names it is passed through unchanged and fails upstream with an unknown-model error.
- This works around a check in Claude Desktop rather than a documented integration, so a Desktop update may stop it. Claude models are not affected.

## Headless Mode (`--task`)

The `--task` flag runs a single prompt non-interactively: the agent executes the task, prints the result, and exits. No user interaction is required. This is the primary way to use CodeMie agents in CI/CD pipelines and automated scripts.

Two further options tune a headless run and work the same way across agents:

- `--reasoning-effort <level>` — how much the model "thinks" before answering (see **Reasoning Effort** below).
- `--resume <session-id>` — continue a previous session instead of starting fresh (see **Resuming a Session** below).

The full headless signature is:

```bash
codemie-<agent> --model <model> --reasoning-effort <effort> [--resume <session-id>] --task "task prompt here"
```

### How It Works

Each agent maps `--task` to its own non-interactive mechanism:

| Agent | Underlying flag/command | Behaviour |
|-------|------------------------|-----------|
| `codemie-claude` | `-p <prompt>` (print mode) | Runs prompt, prints output, exits |
| `codemie-codex` | `codex exec <prompt>` | Runs task via `exec` subcommand, exits |
| `codemie-agy` | `-p <prompt>` | Runs prompt, prints output, exits |
| `codemie-gemini` | `-p <prompt>` | Runs prompt, prints output, exits |
| `codemie-opencode` | `opencode run <prompt>` | Runs task via `run` subcommand, exits |

### Basic Usage

```bash
# Claude
codemie-claude --task "Summarize the recent changes in this repo"

# Antigravity CLI
codemie-agy --task "Explain the architecture of this project"

# Gemini
codemie-gemini --task "Explain the architecture of this project"

# OpenCode
codemie-opencode --task "Review the code in src/ for security issues"
```

### With Profile or Model Override

```bash
codemie-claude --profile work --task "Fix the failing tests"
codemie-gemini --model gemini-2.5-flash --task "Generate a changelog for this release"
codemie-agy --model claude-sonnet-4-6 --task "Generate a changelog for this release"
```

### Reasoning Effort (`--reasoning-effort`)

`--reasoning-effort <level>` controls how much reasoning/thinking budget the model spends on the task. CodeMie accepts one canonical vocabulary and translates it to each agent's native mechanism:

```text
minimal  <  low  <  medium  <  high  <  xhigh  <  max
```

A level outside an agent's supported range is **clamped to the nearest supported level** (and noted on stderr). Agents that have no reasoning control emit a warning on stderr and run the task without it.

| Agent | Native mechanism | Supported levels | Out-of-range handling |
|-------|------------------|------------------|-----------------------|
| `codemie-claude` | `--effort <level>` | low, medium, high, xhigh, max | `minimal` → `low` |
| `codemie-codex` | `--config model_reasoning_effort=<level>` | minimal, low, medium, high, xhigh | `max` → `xhigh` |
| `codemie-opencode` | model variant (`provider/model#<level>`) | Responses API models: minimal, low, medium, high, xhigh; other models: low, medium, high | clamped to the model's list (`max` → `xhigh` or `high`, `minimal` → `low`) |
| `codemie-agy` | — (not supported; pass agy's own `--effort <level>`) | — | flag ignored, warns on stderr |
| `codemie-gemini` | — (not supported) | — | flag ignored, warns on stderr |

```bash
# Low effort for a quick lookup
codemie-claude --reasoning-effort low --task "List the exported functions in src/index.ts"

# Highest effort for a hard problem (codex caps at xhigh → clamped, noted on stderr)
codemie-codex --reasoning-effort max --task "Diagnose the race condition in session sync"

# Combine with a model override
codemie-opencode --model claude-sonnet-4-6 --reasoning-effort high --task "Refactor the auth module"
```

If you pass an agent's native flag yourself (e.g. Claude's `--effort`), CodeMie leaves it untouched and does not inject `--reasoning-effort`.

### Switching Profiles in an Active Claude Session

On macOS and Linux, profile switching is enabled by default in interactive
terminal sessions. Start with your default profile or select one by name:

```bash
codemie-claude
codemie-claude --profile personal
```

The launcher does not pass the plugin to Claude. The installer copies the
`codemie` plugin into `~/.codemie/claude-plugin` (it ignores `CODEMIE_HOME`) on
first install or when the version changes, and Claude loads it from there; the
launcher does not rewrite it per launch. The plugin provides the `/codemie:switch-profile` slash command and carries
the `UserPromptSubmit` hook that performs the switch. Without a launcher socket the
hook does nothing, so the plugin stays harmless in a plain `claude` session. The
control socket stays in a per-launch private directory that is removed on exit.
Plain `claude` sessions and one-shot tasks stay unchanged.

Switching is available only for profiles whose provider is SSO, JWT or Anthropic
subscription. For other providers the launcher opens no socket and shows no hint,
and a switch to such a profile is refused.

The first launch after upgrading CodeMie may not have the plugin installed yet, so
switching appears from the next launch.

Verified with Claude Code 2.1.351.

After a completed reply, enter the following in the session:

```text
/codemie:switch-profile codemie
```

The launcher validates the profile and restarts Claude in the same terminal
with `--resume --fork-session`. Every switch creates a new Claude session UUID that carries the
conversation, and the original session stays untouched with its previous
profile. CodeMie analytics count only what happens after the switch, not the
inherited history. The next switch forks from the current copy, including
messages sent since the last switch. If you exit instead, you can resume the
original with its previous profile and UUID.

The launcher forwards SIGTERM to a running Claude but not SIGINT, because the terminal's foreground process group already receives Ctrl+C. A SIGINT sent only to the launcher process (for example `kill -INT <pid>`) is ignored while Claude runs; use SIGTERM or the terminal's Ctrl+C.

A switch removes the launch's `--profile`, `--provider`, `--base-url`,
`--api-key`, `--jwt-token` and `--model` (`-m`) options from the restarted
session, so the new profile supplies them. A stream-JSON switch also removes the
launch's `--fallback-model`, and filters its `--settings` (inline JSON or file)
as described under Stream-JSON sessions. A settings file is left untouched; the
restarted Claude gets a private filtered copy. A switch is refused when a
`--settings` value cannot be read as JSON.

**Privacy:** The selected provider receives earlier conversation context,
which can include file contents. Switching does not change the default
CodeMie profile or other active sessions.

A chat that CodeMie has no record of cannot be switched; the session keeps
running with its current profile. CodeMie records a chat through session hooks,
so this covers chats on providers without them (LiteLLM, Bedrock, Ollama and
Moonshot subscription) and external resumes you confirmed. A switch into one of
those providers therefore cannot be switched back.

#### Stream-JSON sessions

`/codemie:switch-profile <profile>` works in stream-JSON sessions too. The
launcher itself handles the message (no plugin is involved) before Claude sees it.
It works for initialized sessions with stream-JSON input and output and an
explicit UUID (`--session-id` or `--resume`). With `--disable-slash-commands` the launcher neither lists nor handles the command, and the message goes to Claude as plain text; use `codemie-claude switch-profile` below instead. The stream keeps reporting the original UUID after a switch, so
the client needs no change. Flag settings the client applied during the session
are replayed to the restarted Claude, except what binds a model, endpoint or
credential to the previous profile: the settings `model`, `fallbackModel`,
`modelOverrides`, `availableModels`, `apiKeyHelper`, `awsAuthRefresh` and
`awsCredentialExport`, and the matching `env` keys (`ANTHROPIC_*`, provider
selection, and Bedrock, AWS and Google credentials). `AWS_REGION` is kept.

To switch one of these sessions from another terminal, run:

```bash
codemie-claude switch-profile <claude-session-uuid> <profile>
```

The UUID-based command applies only to stream-JSON sessions.

#### Reopening a switched stream-JSON session

After a switch, restarting the launcher with the original UUID always resumes
the saved fork. What the new launch names decides the profile:

| New launch has | Launch options | Saved profile |
|----------------|----------------|---------------|
| `--profile` | passed as given | ignored |
| `--provider`, `--base-url`, `--api-key` or `--jwt-token`, no `--profile` | passed as given | not prepended |
| model override only (`--model`, `-m`) | passed as given | prepended; the model applies on top |
| none of these | passed as given | prepended |

An explicit choice lasts for that launch only, because only a switch writes the
saved selection. A later plain reopen therefore sends the turns made under an
explicit profile to the last switched one. A client that passes a key or token
on every launch must pass `--profile` with it.

The fork counts as a CodeMie session once CodeMie has recorded its session
start. If there is no such record (for example, the CodeMie hooks did not run),
reopening is treated like resuming an external session. A stream-JSON launch is
non-interactive, so it exits with code 1 and reports
`Session <fork-uuid> was not created through CodeMie` and
`Non-interactive mode: resume blocked`. To continue the conversation, run
`codemie-claude --profile <profile> --resume <fork-uuid>` in a terminal and
answer `y`, or use `claude --resume <fork-uuid>` without CodeMie. A session
confirmed this way is not tracked by CodeMie, and non-interactive reopens of it
stay blocked.

#### Rolling back to a version without profile switching

A version without switching does not know about the fork, so reopening the
original UUID continues the original session. Before rolling back:

1. Read `$CODEMIE_HOME/claude-profile-switch/<original-uuid>.profile`
   (`CODEMIE_HOME` defaults to `~/.codemie`) and note `profile` and `sessionId`.
2. After rolling back, run `codemie-claude --profile <profile> --resume <sessionId>`
   with the usual stream options.

The file survives a rollback and is the only pointer to the fork. Deleting it,
for example to clear an `Invalid saved profile selection` error, loses the fork
id.

### Resuming a Session (`--resume`)

`--resume <session-id>` continues a previous agent session instead of starting a new one, preserving the earlier conversation context. Combine it with `--task` to send the next instruction headlessly:

```bash
codemie-<agent> --resume <session-id> --task "Now add tests for the change you just made"
```

Each agent maps `--resume` to its native resume mechanism (headless forms shown):

| Agent | `--resume <id> --task <prompt>` runs |
|-------|--------------------------------------|
| `codemie-claude` | `claude -r <id> -p <prompt>` |
| `codemie-codex` | `codex exec resume <id> <prompt>` |
| `codemie-opencode` | `opencode run <prompt> -s <id>` |
| `codemie-agy` | `agy --conversation <id> -p <prompt>` |

Omit `--task` to resume in interactive mode instead.

**Finding a session id:**

For `codemie-claude` you can pass either the CodeMie session id (the one `codemie analytics`, `codemie log list-sessions` and `codemie log session <id>` print) or Claude's own session id. CodeMie looks up a CodeMie id in its local session records and resumes the matching Claude session, tracked under CodeMie as usual.

| Agent | Where to find it |
|-------|------------------|
| `codemie-claude` | the CodeMie id from `codemie log list-sessions`, or Claude's session filename in `~/.claude/projects/<project>/<id>.jsonl` |
| `codemie-codex` | the `<id>` in the rollout filename under `~/.codex/codemie/home/sessions/YYYY/MM/DD/rollout-*-<id>.jsonl` |
| `codemie-opencode` | the `id` field from `opencode session list --format json` (e.g. `ses_…`) |
| `codemie-agy` | the conversation id: the folder name in `~/.gemini/antigravity-cli/brain/<id>/` |

An unknown or expired session id is passed straight through to the underlying CLI, which reports the error and exits with a non-zero status.

### Printing the Generated Config (`--print-config`, OpenCode only)

`--print-config` prints the opencode config CodeMie generated (profile/provider/model resolution, `beforeRun` hook) as JSON on stdout, then exits without starting opencode. Secrets are redacted: any key matching `apiKey`, `token`, `secret`, `password`, `privateKey`, `credentials`, or `authorization` (case-insensitive, any depth) is replaced with `***REDACTED***`. No proxy is left running and `--task` is not required.

```bash
codemie-opencode --print-config
codemie-opencode --print-config --profile work --model claude-sonnet-4-6
```

Other agents (`codemie-claude`, `codemie-codex`, `codemie-gemini`) reject `--print-config` and exit with an error — only opencode generates its config this way.

### Capturing Output

```bash
# Redirect stdout to a file
codemie-claude --task "Review this PR" > review.txt

# Capture both stdout and stderr
codemie-claude --task "Analyze codebase" > output.txt 2>&1
```

### Non-Interactive Flags (Claude-specific)

When running headless Claude tasks, combine `--task` with these pass-through flags for full automation:

```bash
codemie-claude \
  --task "Implement the changes described in SPEC.md" \
  --silent \
  --dangerously-skip-permissions \
  --output-format stream-json \
  --verbose
```

### Headless Mode with JWT Authentication

For CI/CD environments where SSO login is not possible, combine `--task` with `--jwt-token`:

```bash
# Single command — no prior setup required
codemie-claude \
  --jwt-token "$CI_JWT_TOKEN" \
  --task "Review the changes in this commit and list any issues"

# With base URL for environments not yet configured
codemie-claude \
  --jwt-token "$CI_JWT_TOKEN" \
  --base-url "https://codemie.lab.epam.com" \
  --task "Run a security review of the staged files"
```

See [JWT Bearer Authorization](./AUTHENTICATION.md#jwt-bearer-authorization) for full token setup options.

### CI/CD Examples

**GitHub Actions:**
```yaml
- name: AI Code Review
  run: |
    codemie-claude \
      --jwt-token "${{ secrets.CODEMIE_JWT_TOKEN }}" \
      --task "Review the changes in this PR and report any issues" \
      --silent
```

**GitLab CI:**
```yaml
ai-review:
  script:
    - codemie-claude
        --jwt-token "$CODEMIE_JWT_TOKEN"
        --task "Review changes in this commit"
        --silent
```

**Shell script:**
```bash
#!/bin/bash
RESULT=$(codemie-claude --jwt-token "$TOKEN" --task "Analyze src/ for bugs" 2>&1)
echo "$RESULT" > /tmp/ai-review.txt
```

## Profile Management Commands

Manage multiple provider configurations (work, personal, team, etc.) with separate profiles.

```bash
codemie profile                      # List all profiles with detailed information (default action)
codemie profile status               # Show active profile and authentication status
codemie profile switch <name>        # Switch to a different profile
codemie profile delete <name>        # Delete a profile
codemie profile rename <old> <new>   # Rename a profile
codemie profile login [--url <url>]  # Authenticate with AI/Run CodeMie SSO
codemie profile logout               # Clear SSO credentials
codemie profile refresh              # Refresh SSO credentials
```

**Note:** To create or update profiles, use `codemie setup` which provides an interactive wizard.

**Profile List Details:**
The `codemie profile` command displays comprehensive information for each profile:
- Profile name and active status
- Provider (ai-run-sso, openai, azure, bedrock, litellm, gemini)
- Base URL
- Model
- Timeout settings
- Debug mode status
- Masked API keys (for security)
- Additional provider-specific settings

**SSO Authentication:**
For profiles using AI/Run CodeMie SSO provider:
- `login` - Opens browser for SSO authentication, stores credentials securely
- `logout` - Clears stored SSO credentials
- `status` - Shows active profile with auth status, prompts for re-auth if invalid
- `refresh` - Re-authenticates with existing SSO configuration

## Analytics Commands

Track and analyze your AI agent usage across all agents.

```bash
# View analytics summary
codemie analytics                # Show all analytics with aggregated metrics

# Filter by criteria
codemie analytics --project codemie-code        # Filter by project
codemie analytics --project /a --project /b     # Sessions from any of several projects
codemie analytics --agent claude                # Filter by agent
codemie analytics --branch main                 # Filter by branch
codemie analytics --from 2025-12-01             # Date range filter
codemie analytics --last 7d                     # Last 7 days

# Output options
codemie analytics --verbose                     # Detailed session breakdown
codemie analytics --export json                 # Write the costed report as JSON
codemie analytics --include-external always     # Also count agents run directly (plain claude, codex, …)
codemie analytics --unreduced                   # Full local data even when prompt reduction is on (sync stays reduced)

# HTML dashboard (self-contained, no server)
codemie analytics --export                      # Write codemie-analytics-YYYY-MM-DD.html
codemie analytics --open                        # Write and open in the default browser
codemie analytics --last 30d --export -o ./team.html   # Custom path
codemie analytics --export both                 # Write both .html and .report.json (shared stem)

# View specific session
codemie analytics --session abc-123-def         # Single session details (a UUID also selects its /clear generations <uuid>-<gen>)
```

### HTML Dashboard (`--export`)

`--export` (bare, or `--export html`) generates a single self-contained HTML file styled
with the CodeMie design system — open it anywhere, **fully offline** (the design-system
CSS, the client app, and the Chart.js library are all inlined; no server and no CDN
required). It composes with every filter (`--project`, `--agent`, `--last`, etc.).

**Structured export (`--export [format]`).** The report can be written as `html`
(default when the flag is bare), `json`, or `both`. `--export json` writes the exact
costed `ReportPayload` the dashboard renders — flat per-session records plus the meta
totals, per-agent coverage, per-model cost, `unpricedModels`, and `estimatedModels` — as
a `.report.json` file you can pipe into other tools. This is the **only** JSON schema
`codemie analytics` writes; there is no separate cost-less export. With `both` and an
`-o foo.html`, the JSON is written alongside as `foo.report.json` (a shared stem is
derived, so `-o foo`, `foo.html`, or `foo.json` all yield `foo.html` + `foo.report.json`).
The default filename ends in `.report.json` rather than `.json` so a directory holding
both formats never has one file overwrite the other. Any unsupported `--export` value
is rejected with an invalid-format error — `html`, `json`, and `both` are the only
accepted formats.

The dashboard has seven client-side views with instant in-browser filtering:
**Overview, Agents · Compare, Projects, Tools & Models, Activity** (weekday × hour
heatmap), **Cost,** and **Sessions**. Filters: a range segment (**Today / 7d / 30d /
90d / All**), a **custom from–to date range** (applies on change and overrides the
preset), per-agent toggles, and a project selector. A **light/dark theme switch** sits
in the bottom-left and persists your choice (defaults to dark).

**Cost estimation** is computed at report time: for each session the native agent log
(Claude, Claude Desktop, Gemini, Antigravity CLI, …) is re-parsed for token usage and priced against
the LiteLLM price file bundled with the package (`src/utils/litellm/model_prices.json`). Claude Desktop (the native Anthropic
subscription app, local-agent mode) is included — its `audit.jsonl` carries an
authoritative per-model usage rollup that is matched against the pricing table. The
Cost view shows a **Coverage by agent** table (sessions priced / native-log found per
tool), so unpriced tools are explicit. Sessions whose native log is absent, or whose
agent has no usage reader yet (codex/opencode degrade gracefully), are shown as
"priced N of M" and never silently counted as `$0`. Both counts, like the terminal's
`Priced sessions`, are over the sessions the report keeps: a session with no recorded
activity and no token usage is dropped and counted in neither.

**Native session discovery (always on).** `codemie analytics` (terminal and `--export`)
scans native agent logs (Claude Code, Codex, Gemini, Antigravity CLI, GitHub Copilot CLI, Pi and oh-my-pi — see
[`docs/ANALYTICS-REPORT.md#session-provenance`](ANALYTICS-REPORT.md#session-provenance)) and deduplicates them by path against
tracked sessions. By default only sessions CodeMie launched are counted; pass
`--include-external` to also count sessions from agents run directly — e.g. the plain
`claude` command on your Anthropic subscription, or a bare `pi`/`omp` run.

**De-duplicated cost.** Claude Code replays prior turns into resumed/forked/compacted session
files, so the same API response appears in multiple logs. Cost de-duplicates by
`(message.id, requestId)` across all sessions (the earliest session owns a shared response),
counting each response once — without this the figure inflates ~2–3×. GitHub Copilot CLI keeps
one native session for every run that resumed it: each run is priced from the usage records of its
own run window (its start up to the next run's start), or, for a resumed run on a build that writes none, from the
growth of the session's cumulative per-model counters over that run's shutdown; never added to the session it resumed. On a subscription you
don't pay per token, so the figure is labeled **"Est. cost (API-equivalent)"** — the metered
API value of your usage, not dollars billed.

> **Refreshing prices:** `src/utils/litellm/model_prices.json` is a trimmed copy of
> LiteLLM's `model_prices_and_context_window.json` (USD per token), dated in
> `model_prices.source.json`. The CLI never downloads prices at run time: `npm run
> prices:update` refreshes the file when a release is prepared (`scripts/release.sh` runs
> it; it refuses when more than 5 models' input rate moved by more than ×10 unless
> `--accept-jumps`), `npm run prices:check` runs in `npm run ci`, and publishing fails when
> the prices are older than 14 days. Unpriced models are surfaced in the Cost view's banner
> and the terminal's `Unpriced models:` line. A model resolves only through its raw id
> (regional Bedrock/Vertex rows), an exact match, an exact match after stripping one trailing snapshot suffix
> (`-YYYYMMDD`/`-YYYY-MM-DD`/`-latest`/`-preview`), or — for a version-first Claude id —
> the same two steps tried again after reordering it to the table's family-first form
> (e.g. `claude-4-5-sonnet` → `claude-sonnet-4-5`) — there is no other family/tier
> fallback, so an unlisted model always shows as unpriced rather than being guessed from
> a nearby one. Rows flagged estimated (a hand-kept fallback row, not a confirmed
> published price) and rows priced with a fallback rate (e.g. cache reads at the input
> rate) are priced but also listed separately under `Estimated models:` /
> `meta.estimatedModels`. See
> [ANALYTICS-REPORT.md](ANALYTICS-REPORT.md#model-pricing-resolution) for the full
> canonicalization and lookup order.

**Analytics Features:**
- Hierarchical aggregation: Root → Projects → Branches → Sessions
- Session metrics: Duration, turns, tokens, costs (cost is always computed, with or without `--export`)
- Model distribution across all sessions
- Tool usage breakdown with success/failure rates
- Language/format statistics (lines added, files created/modified)
- Cache hit rates and token efficiency metrics
- Export to a costed JSON `ReportPayload` for external analysis
- Privacy-first (local storage at `~/.codemie/metrics/`)

**Example Workflows:**

```bash
# Weekly summary
codemie analytics --last 7d

# Project-specific with details
codemie analytics --project my-project --verbose

# Cost tracking
codemie analytics --from 2025-12-01 --to 2025-12-07 --export json -o weekly-costs.report.json

# Agent comparison
codemie analytics --agent claude
codemie analytics --agent gemini
```

### Team lead setup (`analytics sync bootstrap`)

Step-by-step guide for team leads and developers, troubleshooting and known gaps:
[ANALYTICS-SYNC.md](ANALYTICS-SYNC.md).

```bash
# Lead: guided wizard — choose delivery target(s), set them up, print the install command
codemie analytics sync bootstrap

# Non-interactive mode (no TTY needed; test-send / test-push before printing install command)
codemie analytics sync bootstrap --webhook https://prod-00.westeurope.logic.azure.com/...?...&sig=<signature>
codemie analytics sync bootstrap --webhook <url> --lookback-days 14 --include-external always

# Same, with the trigger URL base64url-encoded (Windows: see below)
codemie analytics sync bootstrap --webhook-b64 <value>

# Git target only, or both targets at once
codemie analytics sync bootstrap --git-repo git@github.com:acme/analytics.git --git-branch main --git-path reports
codemie analytics sync bootstrap --webhook-b64 <value> --git-repo git@github.com:acme/analytics.git
```

`bootstrap` sets up where developer machines deliver their reports: a Power Automate webhook
(Teams channel and SharePoint folder), a git repository, or both. It then prints the
`codemie analytics sync install` command for developers. Installs nothing on the lead's machine.

**Guided mode** (TTY, no target flag): step 1 is the delivery target — webhook, git, or both.
The remaining steps are filtered to that choice and numbered "Step N of M" for it. Webhook
targets: Teams channel, SharePoint folder, time zone, import flow, trigger URL. Git target: git
repository. Always: external sessions policy, lookback, print command. Answers save after each
step, so interrupts resume with saved defaults.

The **Git repository** step asks for the repository URL (SSH or HTTPS), then an optional branch
and an optional path; leave either blank for `install`'s own defaults (the repository's default
branch, the repository root). A URL with embedded credentials (`user:token@…`) is rejected and
asked again; it is never stored or printed. The step then test-pushes a placeholder file to the
repository using a temporary working copy, so it touches neither the lead's own sync working
copy nor their sync settings. If no report email is configured (neither CodeMie CLI config nor
`git config --global user.email`), the step prompts for one for the test; it is not saved. On
failure it prints the likely cause and offers: try again, enter different repository details, or
skip the test.

**Saved setup:** a re-run shows masked settings and offers **Reuse** (re-checks every chosen
target live, then prints the command), **Change targets** (add or turn off a target; saved data
of a target turned off is kept for later, but is left out of the printed command and of reuse
checks) or **Start over** (asks for the delivery targets again, offering the saved choice,
then walks the steps with the saved answers as defaults). State files from earlier CLI versions read as webhook-only.

**Non-interactive mode** (`--webhook`, `--webhook-b64` and/or `--git-repo`): no prompts, no
TTY; validates options, checks every given target, prints command on success; fails with reason
on any validation or network error. `--git-repo` alone prints a git-only command. With both
targets, the webhook test send and the git test push run concurrently, each with its own
timeout. A `--git-repo` with embedded credentials fails before any network call. A missing
report email (see above) also fails without prompting. With no TTY and no target flag,
bootstrap exits with a message naming `--webhook`/`--webhook-b64` and `--git-repo`.

**Lead-to-developer workflow:** (1) Lead runs `bootstrap`. (2) Lead gets a printed install
command containing the trigger signature. (3) Lead shares **only that command with developers
— do not post to shared logs or tickets**; signature is a secret. (4) Each developer runs the
command to register their daily job.

**Options:** `--webhook <url>` / `--webhook-b64 <value>` (webhook target, non-interactive),
`--git-repo <url>` (git target, non-interactive), `--git-branch <name>` (default: the
repository's default branch), `--git-path <dir>` (default: the repository root; both apply
to `--git-repo`), `--lookback-days <1–30>` (default: follows CLI), `--include-external
<windows|always|never>` (default: never).

**Windows and `--webhook`:** when `codemie` resolves to a `.cmd` shim, PowerShell cuts a raw
trigger URL at `&` and cmd.exe expands its `%…%` runs, so `--webhook "<url>"` arrives broken.
Use the guided mode (the URL is pasted into a prompt, not the command line), or pass
`--webhook-b64` with the URL encoded as base64url — it behaves exactly like `--webhook`, and
giving both is an error. In PowerShell:

```powershell
$url = '<trigger URL>'
$b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($url)).TrimEnd('=').Replace('+','-').Replace('/','_')
codemie analytics sync bootstrap --webhook-b64 $b64
```

**Output:** Install command to stdout; everything else to stderr. The printed command carries
`--git-repo` (plus `--git-branch`/`--git-path` when set) and/or `--webhook-b64`, followed by a
note that push access comes from each developer's own SSH key or credential helper, verified by
`install`. The webhook is printed as
`--webhook-b64 <value>` — the trigger URL encoded as base64url (`A-Z a-z 0-9 - _` only), so the
command runs unchanged in bash/zsh, PowerShell (including through a `codemie.cmd` shim, which
would otherwise split a raw URL at `&`) and cmd.exe (which would otherwise expand `%…%` runs in
it). The value is not encryption: it still carries the trigger signature — **treat the whole
line as secret**.

**Minimum CLI version:** after the command, bootstrap prints the lead's own CLI version as the minimum developers need ("Developers need CodeMie CLI <version> or newer…"). Anyone on an older version, or who sees "unknown command", runs `codemie self-update`.

**State:** Lead's answers saved in `~/.codemie/analytics-sync-bootstrap.json` (mode 600) for
resuming; includes the chosen targets, the trigger signature and, for a git target, the
repository URL, branch and path (never a credential). Non-interactive mode reads/writes nothing.

### Scheduled delivery (`analytics sync`)

```bash
# Developer: register the daily delivery job on this machine — paste the command your team
# lead's `sync bootstrap` printed (the webhook base64url-encoded, safe in every shell)
codemie analytics sync install --webhook-b64 <value> --include-external "never"
codemie analytics sync install --webhook-b64 <value> --at 02:30 --lookback-days 14 --include-external always

# Or with the raw URL (bash/zsh; on Windows a .cmd shim breaks it at & and %...% — use --webhook-b64)
codemie analytics sync install --webhook "https://prod-00.westeurope.logic.azure.com/...?...&sig=<signature>"

# Developer: show whether the job is installed and its last outcome
codemie analytics sync status

# Send the pending analytics report to the webhook now (also what the scheduled job runs)
codemie analytics sync run

# Developer: remove the delivery job and its settings from this machine
codemie analytics sync uninstall
```

`sync` is a one-way daily job: it sends this machine's analytics reports to the team's
webhook on a schedule, nothing comes back. `install` registers a per-user OS job (launchd
on macOS, a systemd user timer on Linux, Task Scheduler on Windows) that runs
`analytics sync run --scheduled` once a day at `--at` (default `03:00` local) and catches
up a run missed while the machine was asleep or off — on Linux it also runs while the user
is logged out, via `loginctl enable-linger`.

**`install` options:** `--webhook <url>` (required, https; or `--webhook-b64 <value>`, the
same URL base64url-encoded as printed by `bootstrap` — pass one, not both), `--at <HH:MM>` (default
`03:00`), `--lookback-days <1-30>` (default `7`, follows CLI updates when omitted),
`--include-external <windows|always|never>` (default `never`), `--task-name <name>` (full scheduler task name, used as-is), `--force` (overwrite an existing task with that name that this tool did not create). Install prints the run
time, lookback, policy, the webhook host (signature masked), the email the reports will
carry, and a hint to verify with `sync run`/`sync status`. Running `install` again
replaces the existing job and settings rather than duplicating them, and keeps the
last-sent marker.

**The local folder.** When `install` can set up at least one of Claude Code, Copilot CLI and
Copilot Chat, it also makes the local folder the destination of the machine's background
proxy: it starts a local proxy with no login, writes CodeMie's hooks and telemetry address
into each client's settings, and prints `Mode: local — …` with the clients it set up, skipped
and did not find. From then on `run` delivers the stored sessions as OTLP files
(`codemie-analytics-<email slug>-<8 hex>-<UTC date>.otlp.jsonl.gz`, in parts of at most 50 MB)
beside the JSON report, whose delivered name carries the same machine hash. On a machine
whose background proxy already sends to a CodeMie project, `install` asks in a terminal
before it replaces the project (default No) and, without a terminal, leaves the project and
registers the job for the JSON report alone. `status` prints the mode and the sync email;
`uninstall` also stops the local proxy, removes the local-folder record and CodeMie's entries
from the clients' settings, and keeps the stored sessions. No flag is added for any of this:
the lead's line is the same. Details and limitations:
[ANALYTICS-SYNC.md](ANALYTICS-SYNC.md#the-local-folder).

**Job name.** `--task-name <name>` sets the full name of the scheduler task and is used
as-is on every platform (launchd label and plist file name, systemd unit base name, Windows
`schtasks /TN`); the defaults are `com.epam.codemie.analytics-sync`, `codemie-analytics-sync`
and `CodeMie Analytics Sync`. Names may hold spaces and other printable characters, but not
control characters, `/`, `\`, `..`, a leading `-` or `.`, or more than 100 characters; systemd
and Task Scheduler add limits of their own, reported before anything is changed. In a
terminal without the flag, install prompts `Scheduler task name (Enter for default "<default>"):`;
without a terminal it uses the default. The name is saved as `taskName` in
`analytics-sync.json` only when it differs from the default. If a task with that name already
exists and is neither the previously installed job nor the platform default, install warns
that it will be deleted and overwritten: it asks `y/N` (default No) when you typed the name
at the prompt, and otherwise refuses unless `--force` is given. An install over a job the last
uninstall could not remove stops, names it with the OS's message, keeps its name and asks to
run the uninstall again. `status` prints the resolved
name as `OS job name`; `uninstall` and `status` resolve it from saved settings (an unreadable
file is reported, not guessed; a file holding only the job names, left by a refused uninstall,
reads as not installed). `bootstrap` asks for an optional name and prints `--task-name`
in the install command. Manual `launchctl`/`systemctl`/`schtasks` commands must use the
resolved name.

**Taking over the standalone collector.** If the standalone collector's daily job is
already registered, `install` removes it before registering the CLI's job and keeps the
collector's last-sent marker, so the next run neither re-sends nor leaves a gap. The
output says the collector's clone folder, `~/.codemie/codemie-onboarding`, can be deleted.

**State** (under `~/.codemie`, via `getCodemiePath()`): settings at `analytics-sync.json`
(mode `600`; after a refused uninstall it holds only the names of the jobs left or not checked), the last-sent marker at `analytics-last-sent`, and the run log at
`logs/analytics-sync.log`.

**`status`** reports enabled/disabled (whether the OS job is actually registered), the run
time, lookback, policy, the webhook host, the last run's time and outcome (parsed from the
log), and the last successful send (the marker) — or "not installed"/"never" where nothing
has run yet. **`uninstall`** removes the OS job and the settings file; when the OS refuses to
stop the job, it names it with the OS's message and exits 1, and the job still runs until it is
removed; a job whose presence could not be checked is named as possibly still registered, with
its reason, and alone leaves exit 0. The settings file keeps only the names of both kinds of job
for a retry; when the names cannot be written, the settings are removed as before and the summary says the names
could not be kept, exit 1 (when they cannot be removed either, they stay and the summary says so, exit 1). The
last-sent marker and the run log are kept.

See [ANALYTICS-REPORT.md](ANALYTICS-REPORT.md#scheduled-delivery-analytics-sync) for the
full per-platform scheduler detail, the run log line format, and the delivery contract.

## Log Management Commands

View, filter, and manage debug logs and agent sessions.

```bash
# View recent logs
codemie log                             # Show last 50 lines
codemie log -n 100                      # Show last 100 lines
codemie log -v                          # Verbose mode with session IDs

# Filter logs
codemie log --session abc-123           # Filter by session ID
codemie log --agent claude              # Filter by agent
codemie log --level error               # Show only errors
codemie log --profile work              # Filter by profile

# Date filtering
codemie log --from 2026-02-01           # From specific date (UTC, inclusive)
codemie log --to 2026-02-04             # Until specific date (UTC, includes the whole day)
codemie log --last 7d                   # Last 7 days
codemie log --last 24h                  # Last 24 hours
codemie log --last 30m                  # Last 30 minutes

# Pattern search
codemie log --grep "error"              # Search for pattern
codemie log --grep "sync" --last 1d     # Search in recent logs

# Session management
codemie log session <id>                # View specific session details
codemie log session <id> -v             # Include conversation history
codemie log list-sessions               # List all sessions
codemie log list-sessions --agent claude --last 7d

# Real-time monitoring
codemie log follow                      # Follow logs in real-time (tail -f)
codemie log follow --level error        # Follow only errors
codemie log follow --agent claude       # Follow specific agent

# Cleanup
codemie log clean --dry-run             # Preview cleanup
codemie log clean --days 10             # Keep last 10 days
codemie log clean --days 30 --sessions  # Also clean sessions
codemie log clean --yes                 # Skip confirmation

# Export logs
codemie log --format json -o logs.json          # Export to JSON
codemie log --format jsonl -o logs.jsonl        # Export to JSONL
codemie log --last 7d --format json -o week.json
```

**Log Features:**
- Real-time log viewing with colorized output
- Multiple filtering options (session, agent, level, date, pattern)
- Session inspection with conversation history
- Live log following (tail -f style)
- Cleanup old logs and sessions
- Export to JSON/JSONL for analysis
- Graceful handling of missing/corrupted files
- Local storage at `~/.codemie/logs/` and `~/.codemie/sessions/`

**Log Levels:**
- `debug` - Detailed debugging information
- `info` - General informational messages
- `warn` - Warning messages
- `error` - Error messages

**Example Workflows:**

```bash
# Troubleshoot recent errors
codemie log --level error --last 1h

# Investigate specific session
codemie log --session abc-123-def -v

# Monitor agent activity
codemie log follow --agent claude --level info

# Weekly log analysis
codemie log --last 7d --format json -o weekly-logs.json

# Clean old logs (keep last 10 days)
codemie log clean --days 10 --dry-run
codemie log clean --days 10 --yes

# Search for specific issues
codemie log --grep "timeout" --last 24h
```

## OpenCode Metrics Commands

Process OpenCode session data to extract metrics and sync to analytics system.

```bash
# Process specific session
codemie opencode-metrics --session <session-id>

# Discover and process all recent sessions
codemie opencode-metrics --discover

# Verbose output with detailed processing info
codemie opencode-metrics --discover --verbose
```

**Options:**
- `-s, --session <id>` - Process specific OpenCode session by ID
- `-d, --discover` - Discover and process all unprocessed sessions (last 30 days)
- `-v, --verbose` - Show detailed processing output

**Features:**
- Automatic session discovery from OpenCode storage
- Token usage extraction (input, output, total)
- Cost calculation based on model pricing
- Session duration tracking
- Conversation extraction
- JSONL delta generation for sync
- Deduplication (skips recently processed sessions)

**Session Storage Locations:**
- Linux: `~/.local/share/opencode/storage/`
- macOS: `~/Library/Application Support/opencode/storage/`
- Windows: `%LOCALAPPDATA%\opencode\storage\`

**Example Workflows:**

```bash
# Process all recent OpenCode sessions
codemie opencode-metrics --discover --verbose

# Check specific session metrics
codemie opencode-metrics --session ses_abc123def456

# View results in analytics
codemie analytics --agent opencode
```

**Note:** Metrics are automatically extracted when OpenCode sessions end (via `onSessionEnd` lifecycle hook). Manual processing is useful for:
- Retroactive processing of old sessions
- Troubleshooting sync issues
- Verifying metrics extraction

## Workflow Commands

Install CI/CD workflows for automated code review and generation.

```bash
# List available workflows
codemie workflow list                    # All workflows
codemie workflow list --installed        # Only installed

# Install workflows
codemie workflow install pr-review       # PR review workflow
codemie workflow install inline-fix      # Quick fixes from comments
codemie workflow install code-ci         # Full feature implementation
codemie workflow install --interactive   # Interactive installation

# Uninstall workflows
codemie workflow uninstall pr-review     # Remove workflow
```

**Available Workflows:**
- **pr-review** - Automated code review on pull requests
- **inline-fix** - Quick code fixes from PR comments
- **code-ci** - Full feature implementation from issues

**Supported Platforms:**
- GitHub Actions (auto-detected from `.git/config`)
- GitLab CI (auto-detected from `.git/config`)

## Plugin Commands

Manage native plugins (Anthropic format) for extending CodeMie Code with reusable packages of skills, commands, agents, hooks, and MCP servers.

```bash
# List all discovered plugins
codemie plugin list [--cwd <path>]

# Install a plugin from a local path
codemie plugin install <path>

# Remove a plugin from the cache
codemie plugin uninstall <name>

# Enable a disabled plugin
codemie plugin enable <name>

# Disable a plugin without removing it
codemie plugin disable <name>
```

**Plugin Sources (priority order):**
- CLI flag `--plugin-dir` (highest)
- Project `.codemie/plugins/`
- User cache `~/.codemie/plugins/cache/`
- Config `plugins.dirs` (lowest)

For full documentation, see [Plugin System](./PLUGINS.md).

## MCP Command

Manage MCP servers registered with Claude Code. Both subcommands are thin wrappers around `claude mcp add`/`claude mcp remove`.

```bash
codemie mcp add <name> <url> [--scope <scope>]     # Register an MCP server via codemie-mcp-proxy
codemie mcp remove <name> [--scope <scope>]        # Remove a registered MCP server
codemie mcp list                                   # List registered MCP servers
```

**`codemie mcp add`**
- `<name>` — Name for the MCP server
- `<url>` — MCP server URL (must be a valid HTTP/HTTPS URL)
- `--scope <scope>` — Scope for the MCP server (e.g. `project`, `user`)

Registers the server by running `claude mcp add <name> -- codemie-mcp-proxy <url>`, so the server is launched through the [MCP proxy](#mcp-proxy-command) for OAuth support.

**`codemie mcp remove`**
- `<name>` — Name of the MCP server to remove
- `--scope <scope>` — Scope for the MCP server (e.g. `project`, `user`)

Removes the server by running `claude mcp remove <name>`.

**`codemie mcp list`**

Lists registered servers by running `claude mcp list`.

## MCP Proxy Command

Run a stdio-to-HTTP bridge that connects MCP clients (like Claude Code) to remote MCP servers, handling OAuth 2.0 authorization automatically.

```bash
codemie mcp-proxy <url>
```

**Arguments:**
- `<url>` — Remote MCP server URL (must be a valid HTTP/HTTPS URL)

**Features:**
- Stdio-to-HTTP bridge (JSON-RPC over stdio ↔ streamable HTTP transport)
- Automatic OAuth 2.0 with Dynamic Client Registration
- Per-origin cookie jar for session persistence
- Browser-based authorization with ephemeral localhost callback server
- Graceful shutdown on SIGINT/SIGTERM

### Registering with Claude Code

Use `claude mcp add` to register the proxy as an MCP server:

```bash
# Using the global binary (requires global install)
claude mcp add my-server -- codemie-mcp-proxy "https://mcp-server.example.com/sse"

# Using node directly (works without global install)
claude mcp add my-server -- node /path/to/bin/codemie-mcp-proxy.js "https://mcp-server.example.com/sse"
```

Or configure `.mcp.json` directly:

```json
{
  "mcpServers": {
    "my-server": {
      "type": "stdio",
      "command": "codemie-mcp-proxy",
      "args": ["https://mcp-server.example.com/sse"],
      "env": {
        "MCP_CLIENT_NAME": "Claude Code (my-server)"
      }
    }
  }
}
```

### Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `MCP_CLIENT_NAME` | `CodeMie CLI` | Client name used in OAuth Dynamic Client Registration |
| `MCP_PROXY_DEBUG` | (unset) | Set to `true` to enable verbose proxy logging |
| `CODEMIE_DEBUG` | (unset) | Set to `true` to enable general debug logging |

### OAuth Flow

When the remote MCP server returns `401 Unauthorized`:

1. Discover resource metadata and authorization server metadata
2. Register a client dynamically (`client_name` from `MCP_CLIENT_NAME`)
3. Open the user's browser for authorization
4. Receive the authorization code via ephemeral localhost callback server
5. Exchange the code for tokens
6. Retry the original request with the Bearer token

All state is in-memory only — re-authorization is required each session.

### Logs

Proxy logs are written to `~/.codemie/logs/mcp-proxy.log`. Enable verbose logging with `MCP_PROXY_DEBUG=true`.

### Troubleshooting

| Issue | Cause | Solution |
|-------|-------|----------|
| `Invalid MCP server URL` | URL argument is malformed | Verify the URL is a valid HTTP/HTTPS URL |
| Browser doesn't open | System `open`/`xdg-open` not available | Open the URL printed in logs manually |
| Browser shows a connection error after sign-in | The CLI runs over SSH or in a container | Run `codemie mcp-auth` and paste the URL; see [Authorizing over SSH or from a Container](./AUTHENTICATION.md#authorizing-over-ssh-or-from-a-container) |
| OAuth timeout | User didn't complete browser auth in 2 minutes | Re-run the command and complete auth faster |
| `ECONNREFUSED` | Remote MCP server is unreachable | Check the URL and network connectivity |
| No tools appearing | OAuth flow not completed | Check `~/.codemie/logs/mcp-proxy.log` for errors |

### Architecture

For implementation details including the SSO proxy plugin, URL rewriting, and SSRF protection, see [Proxy Architecture](./ARCHITECTURE-PROXY.md#65-mcp-auth-plugin).

## Detailed Command Reference

### `codemie setup`

Interactive configuration wizard for setting up AI providers.

**Usage:**
```bash
codemie setup [options]
```

**Features:**
- Multi-provider support (AI-Run SSO, OpenAI, Azure, Bedrock, LiteLLM, Ollama)
- Real-time model fetching and validation
- Health endpoint testing during setup
- Profile management (add new or update existing)
- Credential validation before saving

#### `codemie setup skills`

Manage CodeMie platform skills — browse, register, or unregister skills from your CodeMie account as Claude Code slash commands.

**Usage:**
```bash
codemie setup skills [options]
```

**Options:**
- `--profile <name>` - Profile to use (defaults to active profile)
- `--agent <agents>` - Target agent(s), comma-separated: claude, codex, gemini, agy (`agy` writes to `.agents/skills` locally or `~/.agents/skills` globally)
- `-v, --verbose` - Enable verbose debug output

**Workflow:**
1. Shows a disclaimer: skills are installed **without tools or MCP servers**. If you need tools or MCP servers with a skill, attach it to an assistant and use `codemie setup assistants` instead.
2. Prompts for storage scope: **Global** (saved to `~/.codemie/codemie-cli.config.json`, available in all projects) or **Local** (saved to `.codemie/codemie-cli.config.json`, overrides global for the current repository).
3. Opens an interactive selection UI — check/uncheck skills to register or unregister.

**Features:**
- Browse all skills available in your CodeMie account
- Register selected skills as Claude Code `/skill-name` slash commands
- Unregister skills you no longer need
- Per agent: the list checks the skills that the agents being set up (`--agent`) have. Checking or unchecking a skill changes it for those agents only; a skill another agent has stays registered for that agent.
- Global vs. local scope (local config overrides global per-repository)
- Auto-sync on agent startup — SKILL.md files are refreshed with the latest content from the platform each time Claude starts

**After registration**, invoke skills directly in Claude Code:
```text
/skill-name run the skill
```

#### `codemie setup assistants`

Manage CodeMie assistants — browse, register, or unregister assistants from your CodeMie account as Claude Code subagents or slash commands.

**Usage:**
```bash
codemie setup assistants [options]
```

**Options:**
- `--profile <name>` - Profile to use (defaults to active profile)
- `--agent <agents>` - Target agent(s), comma-separated: claude, codex, gemini, agy (`agy` writes to `.agents/skills` locally or `~/.agents/skills` globally)
- `--project <project>` - Filter assistants by project name
- `--all-projects` - Show assistants from all projects
- `-v, --verbose` - Enable verbose debug output

**Workflow:**
1. Prompts for storage scope: **Global** (saved to `~/.codemie/codemie-cli.config.json`) or **Local** (saved to `.codemie/codemie-cli.config.json`, overrides global for the current repository).
2. Opens an interactive selection UI — check/uncheck assistants to register or unregister.
3. Prompts for registration mode:
   - **Claude Subagents** — registers all selected assistants as `@slug` subagents
   - **Claude Skills** — registers all selected assistants as `/slug` slash commands
   - **Manual Configuration** — choose subagent or skill per individual assistant

**Features:**
- Assistants are registered **with their tools and MCP servers** (unlike platform skills)
- Per agent: the list checks the assistants that the agents being set up (`--agent`) have. Checking or unchecking an assistant changes it for those agents only; an assistant another agent has stays registered for that agent.
- Global vs. local scope (local config overrides global per-repository)
- Re-registration on each run keeps assistant definitions up to date

**After registration**, use assistants from Claude Code:
```text
@assistant-slug Review this authentication flow
/assistant-slug prepare a release checklist
```

> **Tip:** For lightweight skills without tools, use `codemie setup skills` instead.

### `codemie list`

List all available AI coding agents.

**Usage:**
```bash
codemie list [options]
```

**Options:**
- `-i, --installed` - Show only installed agents

**Output:**
- Agent name and display name
- Installation status
- Version (if installed)
- Description

### `codemie install [agent]`

Install an external AI coding agent.

**Usage:**
```bash
codemie install <agent>
```

**Supported Agents:**
- `claude` - Claude Code (npm-based)
- `claude-acp` - Claude Code ACP adapter for IDE integration (npm-based)
- `codex-acp` - Codex ACP adapter for IDE integration (npm-based)
- `agy` - Antigravity CLI (native binary; runs Google's `install.sh` / `install.ps1`, always the latest version)
- `agy-acp` - Antigravity CLI ACP mode for IDE integration (same `agy` install)
- `gemini` - deprecated: installs and runs `agy` in place of Gemini CLI
- `gemini-acp` - deprecated: installs and runs `agy-acp` in place of Gemini CLI ACP
- `opencode` - OpenCode AI assistant (npm-based)
- `opencode-acp` - OpenCode ACP mode for IDE integration (same `opencode` install)

### `codemie uninstall [agent]`

Uninstall an external AI coding agent.

**Usage:**
```bash
codemie uninstall <agent>
```

### `codemie update [agent]`

Update installed AI coding agents to their latest versions.

**Usage:**
```bash
# Update specific agent
codemie update <agent>

# Check for updates without installing
codemie update <agent> --check

# Interactive update (checks all agents)
codemie update

# Check all agents for updates
codemie update --check
```

**Options:**
- `-c, --check` - Check for updates without installing

**Features:**
- Checks npm registry for latest versions
- Supports interactive multi-agent selection
- Shows current vs. latest version comparison
- Special handling for Claude Code (uses verified versions)
- Uses `--force` flag to handle directory conflicts during updates

**Examples:**
```bash
# Update Claude Code to latest verified version
codemie update claude

# Check if Codex has updates
codemie update codex --check

# Interactive: select which agents to update
codemie update
```

**Note:** This command updates external agents (Claude Code, Codex, etc.). To update the CodeMie CLI itself, use `codemie self-update`. Antigravity CLI is not npm-based and updates itself: `codemie update agy` names `agy update` (with the binary's path when agy is not on PATH), and so does `codemie update gemini` (`codemie-gemini` runs Antigravity CLI). `codemie update` for all agents skips Gemini CLI for the same reason, and names `agy update` when agy is installed.

### `codemie self-update`

Update CodeMie CLI to the latest version from npm.

**Usage:**
```bash
# Update CodeMie CLI
codemie self-update

# Check for updates without installing
codemie self-update --check
```

**Options:**
- `-c, --check` - Check for updates without installing

**Features:**
- Fast version check with 5-second timeout
- Automatic update on startup (configurable via `CODEMIE_AUTO_UPDATE`)
- Installs the new version next to the running one and switches to it once it is complete and starts, so `codemie` and agent hooks keep working during the update; a failed or interrupted install leaves the installed version in place
- If the installed files are in use and cannot be replaced (possible on Windows), the installed version stays: close agent sessions, run `codemie proxy stop`, then `codemie self-update`
- Shows current vs. latest version comparison

**Auto-Update Behavior:**

By default, CodeMie CLI automatically checks for updates on startup with smart rate limiting:

```bash
# Default: Silent auto-update (no user interaction)
codemie --version
# First run: Checks for updates (5s max)
# Subsequent runs within 24h: Instant (skips check)

# Prompt before updating
export CODEMIE_AUTO_UPDATE=false
codemie --version

# Explicit silent auto-update
export CODEMIE_AUTO_UPDATE=true
codemie --version
```

A process an agent runs as a hook (`codemie hook`, `codemie sound`) never checks for updates: it runs pending migrations silently (file log only), shows no what's-new notice, and writes its debug and status output to the log file only, so its stdout carries only its answer to the agent and its stderr only its own message on a blocking exit. The next interactive `codemie` run checks and updates.

A command run with `--json` (for example `codemie proxy analytics status --json`) also runs pending migrations silently (file log only) and skips the update check and the what's-new notice, so on every run, including the first one in an empty `CODEMIE_HOME`, its stdout carries only the JSON.

**Performance & Rate Limiting:**
- Update checks are rate-limited to once per 24 hours by default
- First invocation may take up to 5 seconds (network check)
- Subsequent invocations within the interval are instant (no network call)
- Prevents blocking on every CLI startup
- Cache stored in `~/.codemie/.last-update-check`

**Environment Variables:**
- `CODEMIE_AUTO_UPDATE=true` (default) - Silently auto-update in background
- `CODEMIE_AUTO_UPDATE=false` - Show update prompt and ask for confirmation
- `CODEMIE_UPDATE_CHECK_INTERVAL` - Time between checks in ms (default: 86400000 = 24h)

**Examples:**
```bash
# Check for CLI updates
codemie self-update --check

# Update CLI immediately
codemie self-update

# Disable auto-update (add to ~/.bashrc or ~/.zshrc)
export CODEMIE_AUTO_UPDATE=false
```

**Note:** Auto-update checks are non-blocking and won't prevent CLI from starting if they fail. The update takes effect once the `codemie` first on your PATH is the updated install; `codemie self-update` warns when an older install shadows it.

### `codemie doctor`

Check system health and configuration.

**Usage:**
```bash
codemie doctor [options]
```

**Options:**
- `-v, --verbose` - Enable verbose debug output with detailed API logs

**Checks:**
- Node.js version (requires >=20.0.0)
- Python version (if using Python-based agents)
- Git installation and configuration
- AWS CLI (if using Bedrock)
- Installed agents and their versions
- Provider connectivity and health endpoints
- Configuration file validity

### `codemie profile`

Manage multiple provider configurations and SSO authentication.

**Usage:**
```bash
codemie profile                         # List all profiles with details (default action)
codemie profile status                  # Show active profile and authentication status
codemie profile switch [profile]        # Switch active profile
codemie profile delete [profile]        # Delete a profile
codemie profile rename <old> <new>      # Rename a profile
codemie profile login [--url <url>]     # Authenticate with AI/Run CodeMie SSO
codemie profile logout                  # Clear SSO credentials and logout
codemie profile refresh                 # Refresh SSO credentials
```

**Profile Management:**
- Active profile indicator (●)
- Profile name
- Provider type
- Model configuration
- Base URL
- Masked API key (for security)
- Timeout and other settings

**SSO Authentication:**
- `login` - Opens browser for SSO authentication, stores credentials securely
- `logout` - Clears stored SSO credentials
- `status` - Shows active profile with auth status, prompts for re-auth if invalid
- `refresh` - Re-authenticates with existing SSO configuration

### `codemie workflow`

Manage CI/CD workflow templates for GitHub Actions and GitLab CI.

**Subcommands:**
```bash
codemie workflow list [options]                     # List available workflow templates
codemie workflow install [options] <workflow-id>    # Install a workflow template
codemie workflow uninstall [options] <workflow-id>  # Uninstall a workflow
```

**List Options:**
- `--installed` - Show only installed workflows

**Install Options:**
- `-i, --interactive` - Interactive mode with helpful prompts
- `--timeout <minutes>` - Workflow timeout (default: 15)
- `--max-turns <number>` - Maximum AI conversation turns (default: 50)
- `--environment <env>` - GitHub environment for protection rules

**Available Workflows:**
- `pr-review` - Automated code review on pull requests
- `inline-fix` - Quick fixes from PR comments mentioning @codemie
- `code-ci` - Full feature implementation from issues

### `codemie analytics`

Display aggregated metrics and analytics from agent usage sessions.

**Usage:**
```bash
codemie analytics [options]
```

**Filter Options:**
- `--session <id>` - Filter by session ID (a full UUID also matches its `/clear` generations `<uuid>-<gen>`)
- `--project <pattern>` - Filter by project path (basename, partial, or full path; `/` and `\` are treated alike). Repeatable: `--project /a --project /b` selects sessions matching any pattern. `meta.projectFilter` in the report is the `", "`-joined list. `analytics view --project` takes a single value
- `--agent <name>` - Filter by agent name (claude, gemini, etc.)
- `--branch <name>` - Filter by git branch
- `--from <date>` - Start date, inclusive (YYYY-MM-DD)
- `--to <date>` - End date, inclusive: includes the entire day (YYYY-MM-DD)
- `--last <duration>` - Filter sessions from last duration (e.g., 7d, 24h)

Dates are UTC calendar days and must be real calendar dates (`2026-02-30` is rejected). Sessions are matched on their start time. For a date-only `--to`, the report's `periodEnd` is `23:59:59.999Z` of that day.

**Output Options:**
- `-v, --verbose` - Show detailed session-level breakdown
- `--export [format]` - Write a report: `html` (default when bare), `json`, or `both`; any other value is an invalid-format error
- `-o, --output <path>` - Output file or directory (default: `./codemie-analytics-YYYY-MM-DD.{ext}`; the files `analytics sync run` delivers are named differently, with the email slug and a machine hash); a directory target writes each requested format under its default name inside it; given alone (no `--export`/`--open`) it also implies an export, with the format inferred from the path (`.json` → `json`, otherwise → `html`)
- `--open` - Open the generated HTML report in the default browser (implies `--export html` when `--export` is not given)

**Metrics Displayed:**
- Session count and duration
- Token usage (input/output/total)
- Cost estimates — always computed, whether or not `--export` is used; the terminal summary also lists any unpriced or estimated models
- Model distribution
- Tool usage statistics
- Cache hit rates
- Language/format statistics

For detailed usage examples and filtering options, see the [Analytics Commands](#analytics-commands) section above.

### `codemie analytics health`

Print the health of this session's analytics collection as one versioned, secret-free JSON result: the OTEL proxy and its delivery, or the local sync per target. Read-only.

**Usage:**
```bash
codemie analytics health --json
```

**Options:**
- `--json` - Print the result as JSON (the only output format)

Exits 0 whenever a result prints, `warn` and `error` included. The whole run is bound to 7 s. The fields, levels, reasons and fixes are the output contract in [Analytics Health](ANALYTICS-HEALTH.md).

### `codemie log`

View, filter, and manage debug logs and agent sessions.

**Usage:**
```bash
codemie log [options]              # View recent debug logs
codemie log <subcommand> [options] # Execute subcommand
```

**Main Command Options:**
- `--session <id>` - Filter by session ID
- `--agent <name>` - Filter by agent (claude, gemini, etc.)
- `--profile <name>` - Filter by profile name
- `--level <level>` - Filter by log level (debug, info, warn, error)
- `--from <date>` - Filter from date (YYYY-MM-DD or YYYY-MM-DDTHH:MM timestamp)
- `--to <date>` - Filter to date (YYYY-MM-DD or YYYY-MM-DDTHH:MM timestamp)
- `--last <duration>` - Filter last duration (e.g., 7d, 24h, 30m). An invalid or impossible `--from`, `--to` or `--last` value (`2026-02-30`, `3x`) is an error (exit 1)
- `--grep <pattern>` - Search pattern (supports regex)
- `-n, --lines <number>` - Number of lines to show (default: 50)
- `-v, --verbose` - Show full details including session IDs and profiles
- `--format <format>` - Output format (text, json, jsonl)
- `--no-color` - Disable color output
- `-o, --output <path>` - Write to file instead of stdout

**Subcommands:**

**1. `codemie log debug [options]`**

View debug logs (alias for default behavior).

```bash
codemie log debug                  # Same as 'codemie log'
codemie log debug --level error    # Show only errors
codemie log debug --agent claude   # Claude logs only
```

**2. `codemie log session <id> [options]`**

View specific session details.

```bash
codemie log session abc-123-def-456        # Basic session info
codemie log session abc-123-def-456 -v     # Include conversation
codemie log session abc-123 --format json  # JSON output
```

Options:
- `-v, --verbose` - Show conversation details
- `--format <format>` - Output format (text, json)
- `--no-color` - Disable color output

**3. `codemie log list-sessions [options]`**

List all sessions with filtering and sorting.

```bash
codemie log list-sessions                  # All sessions
codemie log list-sessions --agent claude   # Claude sessions only
codemie log list-sessions --last 7d        # Last week
codemie log list-sessions --sort duration  # Sort by duration
```

Options:
- `--agent <name>` - Filter by agent
- `--from <date>` - Filter from date
- `--to <date>` - Filter to date
- `--last <duration>` - Filter last duration. An invalid or impossible `--from`, `--to` or `--last` value (`2026-02-30`, `3x`) is an error (exit 1)
- `--sort <field>` - Sort by field (time, duration, agent)
- `--reverse` - Reverse sort order
- `--format <format>` - Output format (text, json)
- `--no-color` - Disable color output

**4. `codemie log follow [options]`**

Follow logs in real-time (tail -f style).

```bash
codemie log follow                    # Follow all logs
codemie log follow --level error      # Follow errors only
codemie log follow --agent claude     # Follow Claude agent
codemie log follow --grep "timeout"   # Follow matching pattern
```

Options:
- `--agent <name>` - Filter by agent
- `--level <level>` - Filter by log level
- `--grep <pattern>` - Search pattern
- `-v, --verbose` - Show full details
- `--no-color` - Disable color output

Press Ctrl+C to stop following.

**5. `codemie log clean [options]`**

Clean up old logs and sessions.

```bash
codemie log clean --dry-run              # Preview what would be deleted
codemie log clean --days 10              # Keep last 10 days
codemie log clean --days 30 --sessions   # Also delete sessions
codemie log clean --yes                  # Skip confirmation
```

Options:
- `--days <number>` - Retention period in days (default: 5)
- `--sessions` - Also delete old sessions (not just debug logs). A live `<id>.json` older than N days may be an undelivered record (completed, waiting for delivery) — its pending data is lost with it; completed sessions (`completed_*`) are never deleted
- `--dry-run` - Preview without deleting
- `--yes` - Skip confirmation prompt

**Log Storage:**
- Debug logs: `~/.codemie/logs/debug-YYYY-MM-DD.log`
- Session data: `~/.codemie/sessions/`
- Automatic daily rotation
- Default retention: 5 days for logs, unlimited for sessions

**Log Format:**

Each log entry contains:
- Timestamp (ISO 8601)
- Level (DEBUG, INFO, WARN, ERROR)
- Agent name
- Session ID
- Profile (optional)
- Message

Example:
```
[2026-02-04T10:30:45.123Z] [INFO] [claude] [abc-123] [work] Session started
```

**Examples:**

```bash
# Quick troubleshooting
codemie log --level error --last 1h

# Detailed session investigation
codemie log session abc-123-def-456 -v

# Monitor specific agent
codemie log follow --agent claude --level info

# Export recent logs for analysis
codemie log --last 7d --format json -o weekly.json

# Clean old data (preview first)
codemie log clean --days 10 --dry-run
codemie log clean --days 10 --yes

# Search for specific issues
codemie log --grep "connection refused" --last 24h

# Verbose output with all context
codemie log -v -n 100 --last 1d

# List recent sessions sorted by duration
codemie log list-sessions --last 7d --sort duration --reverse
```

**Tips:**
- Use `--dry-run` before cleaning to preview deletions
- Combine filters for precise searches (`--agent --level --last`)
- Export to JSON for programmatic analysis or bug reports
- Use `follow` mode for real-time monitoring during development
- Session data is never auto-deleted (only via explicit `clean --sessions`)

### `codemie version`

Show version information for CodeMie CLI.

**Usage:**
```bash
codemie version
```

**Output:**
- CLI version
- Node.js version
- Package name and description

### Analytics for every client of a vendor

`codemie proxy connect --claude-otlp` turns CodeMie analytics on for every Claude client, whether or not its application is found: it connects Claude Code analytics, Claude Desktop and the VS Code Claude Code extension in one connect, through one daemon. Claude Desktop and the VS Code Claude Code extension are routed through the proxy only when they are not configured yet (the extension when `claude auth status` reports no login and its VS Code settings hold no other route or key, Claude Desktop when it has no applied Claude-3p config and no first-party data directory); a client already configured is left as it is and a line says so (for Claude Desktop the line warns that its sessions are not in CodeMie analytics). `--claude-desktop` and `--vscode-claude-code` always route their client and print that its model requests now go through the gateway, not the Claude login. Routing an app by `--claude-otlp` is deprecated: a run in which it routes or refreshes Claude Desktop or the extension prints the deprecation notice on stderr naming `--claude-desktop` / `--vscode-claude-code`, and that routing is removed on 2026-12-31 ([deprecation table](PROXY-AND-ANALYTICS.md#deprecated)). `codemie proxy disconnect --claude-otlp` removes a route together with the Claude Code hooks, and the client uses its Claude login again. Before it changes anything it lists the apps whose CodeMie proxy route it removes (an app whose check failed reads `(could not be checked)` and is removed too) and asks `Remove the CodeMie proxy route from these apps?`; Decline prints `Nothing changed.` and changes nothing, `--yes` asks nothing, a run with no such app asks nothing, and an unattended run without `--yes` still removes them and prints a deprecation notice. The background destination and the consent answer stay. The skip lines name the way to switch a client (`codemie proxy connect --claude-desktop` / `--vscode-claude-code`), and a refreshed route names the way back (`codemie proxy disconnect --vscode-claude-code` / `--claude-desktop`); `codemie proxy clients` shows the extension as `configured (uses your Claude login; model routing unchanged)` (`analytics on (VS Code not installed yet)` with no VS Code), or, when routed, `routed through the proxy` with the disconnect command. `codemie proxy connect --copilot-otlp` connects Copilot Chat and Copilot CLI.

| Flag | Clients | Same as |
|---|---|---|
| `--claude-otlp` | Claude Code, VS Code Claude Code extension, Claude Desktop | Claude Code analytics, plus `--claude-desktop` and `--vscode-claude-code` for a client that is not configured yet |
| `--copilot-otlp` | Copilot Chat, Copilot CLI | Copilot Chat analytics and Copilot CLI analytics |

- Every client of the vendor is configured, whether or not its application is found. A connect looks for the application alone — the `claude` or `copilot` binary, the VS Code user-data directory, the Claude Desktop application — and a client configured without it prints `<client>: configured (not installed yet — takes effect once installed)` after its writer succeeds; that is not a failure. A client whose host application is not installed at all, so its writer cannot run — the VS Code Claude Code extension with no VS Code (or, with `--insiders`, VS Code Insiders) user-data directory — is skipped with a warning that its Claude Code extension sessions aren't included in CodeMie analytics, then instructions to install VS Code and run `codemie proxy connect --claude-otlp` to use the CodeMie proxy. With `--insiders`, the warning names VS Code Insiders and keeps `--insiders` in the command. The skipped target does not fail the command. Real write errors (permissions, a corrupt file, a conflict that needs `--overwrite`) still print a failure line and set exit code 1. Under `--vscode-claude-code` itself a missing VS Code is still an error.
- The Claude Code settings, which Claude Code and the extension share, are always written. The extension is written to stable VS Code, or to Insiders with `--insiders`.
- A client that is found and fails for another reason prints its failure line and sets exit code 1; the clients that succeeded stay configured. A profile with no CodeMie URL fails Claude Desktop this way (`✗ Claude Desktop — Selected profile is missing CodeMie URL. Set it up again — run: codemie setup or codemie profile login`) and the other clients are configured; under `--claude-desktop` alone it stops the command, as before. An invalid stored project list fails Claude Code's analytics the same way (`✗ Claude Code Analytics — Claude Code settings contain an invalid CODEMIE_ANALYTICS_PROJECT_FILTER value. Fix it manually or re-run with --overwrite to discard it.`) and Claude Desktop and the extension are configured.
- `--scope`, `--yes`, `--overwrite`, `--insiders` and `--profile` reach each client as under its own flag, and a flag given together with one of its clients' own flags behaves as the flag alone. Without a terminal, `--claude-otlp` needs `--yes`, since it always writes the Claude Code settings.
- Without `--scope`, a client already limited to named projects keeps its project list; `--scope user` resets it and `--scope project` adds the current project, as under the client's own flag. A client with no configuration is connected for all projects.
- Installing a client later needs no new connect: its config is already in place.
- `codemie proxy disconnect --claude-otlp` and `--copilot-otlp` do what the clients' own disconnect flags do together. CodeMie config is removed wherever it exists; a client with nothing to remove (neither found nor connected to this proxy) prints `<client>: nothing to disconnect.` and does not fail the command. `--claude-otlp` checks the VS Code Claude Code extension in both editions, stable and Insiders, and removes the CodeMie route from each that has one, each edition on its own line (`--insiders` limits it to Insiders); an edition that is neither installed nor routed prints nothing. `--vscode-claude-code` covers one edition, as before. A local gateway whose key is not CodeMie's (another tool on `localhost`) counts as another gateway: connect skips it and disconnect leaves it in place. With `--scope project` only the clients that have a project scope are changed: Claude Desktop and the extension stay connected.
- `codemie proxy analytics` takes the same vendor flags as connector filters: `--claude-otlp` for Claude Code, `--copilot-otlp` for both Copilot connectors, both together, or none to act on every connected connector.
- The earlier per-client analytics flags of `connect`, `disconnect` and `proxy analytics` are deprecated for the vendor flags (removal on 2026-12-31; see [docs/PROXY-AND-ANALYTICS.md](PROXY-AND-ANALYTICS.md#deprecated-and-removed-forms)). They keep working exactly as before until then, are hidden from `--help`, and print one stderr notice naming the vendor flag; the replacement is not one-to-one: `--claude-otlp` also connects Claude Desktop and the VS Code Claude Code extension, and `--copilot-otlp` covers both Copilot connectors. Every fix hint the CLI prints names the vendor flag.

### Claude Code OTLP analytics

For every Claude client at once, use `codemie proxy connect --claude-otlp` ([above](#analytics-for-every-client-of-a-vendor)); it runs the Claude Code setup below together with Claude Desktop's and the VS Code extension's, with the same options. This section describes the Claude Code part.

`codemie proxy connect --claude-otlp` writes the Claude Code hooks and OTel environment variables into the user-level `~/.claude/settings.json`, plus `CODEMIE_ANALYTICS_PROJECT_FILTER`: a JSON array (stored as a string) of absolute project paths that are tracked.

The confirmation shows the selected profile and its CodeMie URL. After a successful setup, the command prints `✓ Claude Code Analytics configured successfully`. Supplying `--profile <name>` selects that profile for this command without changing the globally active profile. The workspace `codeMieUrl` is shared across profiles, so the confirmation only uses it when its origin matches the selected profile's `baseUrl`; otherwise it shows that profile's `baseUrl` origin.

For example, a global multi-provider configuration can have a preview profile while retaining the live environment's shared workspace URL:

```json
{
  "version": 2,
  "activeProfile": "preview",
  "workspace": {
    "codeMieUrl": "https://codemie.lab.epam.com"
  },
  "profiles": {
    "preview": {
      "provider": "ai-run-sso",
      "baseUrl": "https://codemie-preview.lab.epam.com/code-assistant-api"
    }
  }
}
```

With that configuration, the selected profile's URL is shown:

```text
✓ Proxy started
✓ Claude Code Analytics configured successfully
```

The connect output does not list tracked projects, hook wiring details or a per-target summary; a target that fails is listed with `✗` and the exit code is 1.

When SSO credentials are missing, the CLI checks the selected profile's API URL and the workspace CodeMie URL, and suggests an explicit login URL for the selected profile. If the workspace URL belongs to another environment or is absent, the profile API URL's origin is used:

```bash
codemie profile login --url https://codemie-preview.lab.epam.com
```

When the `preview` profile has `baseUrl: "https://codemie-preview.lab.epam.com/code-assistant-api"` and the shared workspace has `codeMieUrl: "https://codemie.lab.epam.com"`, the preview profile's URL is used for the confirmation and login command. When the origins match, the configured workspace CodeMie URL is retained. If no workspace CodeMie URL is configured, the confirmation omits that line; a missing-credentials hint still uses the profile API URL's origin.

| Command                                               | Allowlist result                                                                         |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `connect --claude-otlp` (no `--scope`)                | keeps an existing list of projects; `[]` when there is none                              |
| `connect --claude-otlp --scope user`                  | `[]` - every project is tracked (resets any existing list)                               |
| `connect --claude-otlp --scope project`               | explicit opt-in: adds the current project root (deduplicated), preserving any other listed projects; run it in each project to track |
| `disconnect --claude-otlp --scope project`            | removes the current project root; when the list becomes empty everything is disconnected |
| `disconnect --claude-otlp`                            | removes hooks, OTel variables and the allowlist, and the proxy route of Claude Desktop and the extension |

`--scope user` selects Global: the allowlist becomes `[]` and every project is tracked; if the existing allowlist lists projects, Global replaces it and expands tracking to all projects. `--scope project` is an explicit opt-in: it adds the current project and keeps the other entries. If the existing allowlist is `[]` (Global), it becomes the current project only. An omitted `--scope` keeps an existing list of projects, and the Copilot connectors under `--copilot-otlp` keep a project scope the same way. (The deprecated per-client flag treats an omitted `--scope` as `--scope user` until its removal.)

The allowlist in `~/.claude/settings.json` is the only source of truth. An empty allowlist means Global, a non-empty one means Project, and a missing key means Claude Code analytics has never been configured. Nothing is stored in CodeMie profiles, project config, or setup state, and the scope is not remembered between commands.

#### Personal subscriptions

Sessions billed to a personal Claude subscription are sent only with consent: one answer, yes or no, per project of the background destination, valid in every folder. A new session gets its consent from that answer or an earlier all-repositories agreement, never from a folder agreement; a session already open keeps a folder agreement that is still stored. `connect --claude-otlp` asks `Include analytics from personal Claude subscriptions for this project, in every folder?` once, only when no answer is stored; `--include-personal-subscriptions` (needs `--claude-otlp`) records a yes after the setup succeeds unless a "no" is stored. How the answer is asked, stored, granted, revoked and listed, and how `resend` shows and releases held sessions, is in [PROXY-AND-ANALYTICS.md](PROXY-AND-ANALYTICS.md#consent-per-project).

`codemie proxy doctor` adds an `On hold:` / `Fix:` pair under `Unsent data` for sessions held back for lack of consent, with the number of such sessions; the fix is `codemie proxy analytics consent grant, then codemie proxy analytics resend once a yes stands`.

**Confirmation.** Before the proxy starts or `~/.claude/settings.json` is changed, `connect --claude-otlp` asks once for the Claude Code settings. The prompt shows the profile and the CodeMie URL when configured and, for `--scope project`, a `Repository:` line with the current repository's analytics name (`owner/repo` from the git remote, or `parent/folder` without the drive letter), and then offers **Confirm** or **Decline** in the same list style as `codemie setup`. **Decline** or Ctrl+C stop the command: the proxy is not started, `settings.json` is not written, and the existing allowlist is left untouched (a cancelled prompt is never treated as Global). An already running proxy keeps running. Under `--claude-otlp` the clients the prompt says will be routed are not routed either; a client named by its own flag (`--claude-desktop`, `--vscode-claude-code`) or another target in the same run is still connected.

**`--yes` and non-interactive use.** `--yes` (a flag of `proxy connect` that applies to `--claude-otlp` and `--copilot-otlp`; on a machine with the local folder it also answers, for every target, the question of replacing the local folder with the project) skips the prompt and prints its `CodeMie URL:` line and, for project scope, its `Repository:` line right after `Using profile:`. Without `--scope` it keeps existing project entries (Global when there are none); `--scope project --yes` adds the current project and keeps the existing entries. When no interactive terminal is available (for example CI or piped input), `connect --claude-otlp` without `--yes` fails with an error before the proxy starts, SSO is checked, or `settings.json` is touched; add `--yes` for unattended runs. An invalid allowlist still stops `connect` unless `--overwrite` is passed, with or without `--yes`.

A `cwd` inside any listed path is tracked (nested directories included). An invalid value stops `connect` before anything is written; fix it manually or rerun with `--overwrite` to discard it. `--overwrite` never edits a valid list.

**How the filter works.** The hook process reads the project allowlist. For an untracked project, a hook exits before starting the proxy or checking SSO, so that hook event is not forwarded. This allowlist does not filter OTel records: the OTel environment is global, and records are exported to the local daemon independently. Before forwarding, the daemon applies its project gate to bind each session to a project and discard unbound or conflicting sessions; its completeness gate (`otlp-spool/completeness-gate.ts`) also never forwards OTel-only sessions. Both gates must allow a session before its records are sent. The allowlist decision is per hook event, so a session may have hooks from its tracked stretches and OTel records from both tracked and untracked stretches.

**Privacy note.** Every Claude Code session, including sessions in untracked projects, exports OTel telemetry (including tool details) to the local daemon. OTel-only sessions from untracked projects are not sent to the backend; after the send wait limit (`OTLP_SEND_MAX_ATTEMPTS` ticks), their data is skipped and later deleted by the sweeper after the abandoned grace period (`OTLP_ABANDONED_SESSION_GRACE_MINUTES`). OTel records from an untracked stretch may be sent if they belong to a session that also has eligible hook data and passes the daemon's project and completeness gates.

Allowlist changes apply immediately; the first-time setup needs a Claude Code restart.

**Backup lifecycle.** `connect` snapshots `~/.claude/settings.json` to `settings.json.codemie-backup` before writing its own hooks/env, and refreshes that backup on every subsequent `connect` that still finds the file already under CodeMie's management (not just the first time) — so it always reflects the state right before the most recent `connect`, not whichever one ran first. Only values that are genuinely foreign (or that an `--overwrite` connect displaced and the live file still carries CodeMie's own replacement for) are ever kept in it; a value you change after `connect` is never recorded as "pre-connect" and is never resurrected by a later `disconnect`. `disconnect` deletes the backup once it finishes: a value you changed or removed since `connect` is left exactly as you set it, never restored from the backup; a value an `--overwrite` connect displaced is put back, but only if nothing has touched it since. If nothing is left in the file after removal, the file itself is deleted. No "restored from backup" message is printed — the backup is bookkeeping, not something you interact with directly.

### Claude Code OTLP analytics — disable

`codemie proxy analytics` controls analytics collection — enable/disable, include/exclude projects, work-folder consent, and status — without touching the hooks, OTel environment, or allowlist that `connect`/`disconnect` manage. It stores its own state in a CodeMie-owned file (`~/.codemie/claude-analytics.json`), so it survives `connect`, `disconnect`, and scope switches: `disconnect` uninstalls the wiring, while `analytics disable`/`exclude` turn collection off and keep the hooks installed (re-enabling is instant, no reinstall).

| Command | Effect |
|---|---|
| `codemie proxy analytics disable` | Stop all hook-based analytics collection (without a connector flag: every connected connector, plus any whose settings cannot be read, which the command names; the preference is written even then, so a later repair does not resume collection). While it is off, no hook event is forwarded, nothing is written to the daemon spool, and the hooks trigger no SSO check or daemon start, even though they stay installed. See "What is and is not covered" below. |
| `codemie proxy analytics enable` | Resume collection (same connectors as `disable`). |
| `codemie proxy analytics exclude [path]` | Exclude one project from collection (default: the current project root; without a connector flag, for every connected connector). Takes effect even under Global scope (`[]` allowlist), where no entry can otherwise be removed. Other projects keep working. |
| `codemie proxy analytics include [path]` | Track a project again (default: the current project root; without a connector flag, for every connected connector). In Project scope it first adds the project to the connector's own tracked list (the `settings.json` allowlist for Claude Code, `~/.codemie/copilot-connectors.json` for Copilot), then removes its exclusion, and confirms it is tracked only after both succeed; if the second step fails it names the step still owed, and a re-run is safe. A project excluded through a parent folder stays excluded: the command says so and names the `include` for the parent. `exclude` and `include` are exact inverses. |
| `codemie proxy analytics consent grant [path] [--all] [--project <name>] [--yes]` | Record a yes for analytics from personal Claude subscriptions for the project of the background destination, in every folder. `--project` must name that project (another records nothing); the path and `--all` are kept for compatibility and print a note that the answer covers the whole project. Claude Code only. See [Consent per project](PROXY-AND-ANALYTICS.md#consent-per-project). |
| `codemie proxy analytics consent revoke [path] [--all]` | Store a "no" for the project of the background destination; also remove the old folder agreement of the path (default: the current project root), or with `--all` the old all-repositories agreement. With no destination saved it removes the old agreement alone and says no "no" was stored. Before it returns, the command stops the sessions the proxy already holds for consent and deletes their held data; a session begun since the proxy's last pass is not stopped by it. A session whose held data could not be deleted (the proxy is busy with it, or a file could not be removed) is stopped all the same and nothing of it is sent; the command names it, and a second run deletes what is left. A session that could not be stopped, or whose record could not be read, makes the command exit non-zero and ask for a second run before any grant. |
| `codemie proxy analytics consent list` | List the consent answers, and the older folder agreements, of the signed-in account. |
| `codemie proxy analytics resend [--yes]` | Show the background destination and the sessions held for lack of consent that a yes now covers, ask `Release <n> held sessions?`, and release only the sessions shown; `--yes` asks nothing, and an unattended run without `--yes` still releases with a deprecation notice. |
| `codemie proxy analytics status [--json]` | Shows the effective configuration, not delivery health. One `Claude`, `Copilot CLI` or `Copilot Chat` section per connected tool, or only the tool a connector flag selects (`Claude` when no tool is connected), separated by empty lines. Each shows hooks installed or connected, the effective scope (`all projects (user scope)`, `selected projects (project scope)`, `not set up`, or `unreadable (...)` when its settings cannot be read; `--json` keeps the raw values `user`, `project`, `not-configured`, `not-connected`, `invalid`, `corrupt`), the tracked projects (one per line), whether collection is enabled and the excluded projects (one per line), each shown as its analytics project name (`owner/repo` from the git remote, otherwise `parent/folder`); an empty list reads `none`. Then the background destination lines of `codemie proxy status` (see [above](#codemie-proxy-status)), the [per-session lines](#per-session-lines), a `Consented folders` row that lists the older folder agreements of the signed-in account (`none` when there are none or nobody is signed in, `unknown` when the consent store cannot be read) and the line `CodeMie-inference agent sessions are always reported to the project that pays; this setting applies to other sessions.`, followed by `Delivery health — run: codemie proxy doctor`: delivery (its verdict, `Unsent data`, `Next retry` with the error of a failing send, and `Last dropped`) is reported by `codemie proxy doctor`. With `--json` the output is a `delivery` key (the analytics delivery health, including `pendingBytes`, `heldBytes` when some is on hold and `sendFailure` with `nextAt` and `detail` when sending fails; `null` when the daemon is stopped or no connector is connected), a `connectors` array with one object per shown tool (each with its `connector` id and the status fields above) `consentedFolders` (the signed-in account's folders with their projects; `null` when the consent store cannot be read) and `sessions` (the [per-session lines](#per-session-lines), always present). |

Claude Desktop Cowork sessions follow `disable` / `enable` and `exclude` / `include` too (the session's folder is what is excluded), although no hook runs for them; the folder allowlist of `connect --claude-otlp` does not apply to them.

A corrupt `claude-analytics.json` fails closed on the hook path (collection stops) and `status` reports it; a `disable`/`enable`/`exclude`/`include` write refuses to touch a corrupt file and exits with an error instead of overwriting it.

**What is and is not covered.** These commands control the **hook pipeline**: the hooks that `connect --claude-otlp` installs in `~/.claude/settings.json`. `codemie-claude` sessions load the same global hooks, so they are covered too. They do **not** control:

- the daily analytics collector, a separate scheduled job (outside this repository) that exports local session data;
- the session sync that `codemie-claude` runs through its own plugin hooks (`codemie hook` without `--agent`).

`disable` and `exclude` repeat this boundary in their output, and `status` repeats it as a closing sentence.

**What happens when collection resumes.** Nothing is sent while collection is off, but usage is read from the session transcript, which keeps growing. After `enable` or `include`, the next collected hook event reports usage that was written to the transcript during the off period. `enable` and `include` print a note when this applies. The same holds for the existing Project-scope allowlist. Copilot CLI behaves similarly: a session that was running while collection was off reports its whole-session usage when it ends. Copilot Chat forwards per-event data only and has no such catch-up.

`status` shows `Hooks: not installed` with a `Not connected — run: codemie proxy connect --claude-otlp` hint when no CodeMie hooks are installed; a Copilot section that is not connected names `codemie proxy connect --copilot-otlp`.

Example for Claude Code in project scope:

```text
Claude:
  Hooks: installed
  Scope: selected projects (project scope)
  Tracked:
    codemie-ai/codemie-code
    Repositories/codemie
  Collection: enabled
  Excluded:
    codemie-ai/api-gateway
    work/legacy-app

  These settings do not affect the daily analytics collector and the session sync that `codemie-claude` runs itself.

Consented folders: none
Delivery health — run: codemie proxy doctor
```

**Which command do I use?**

| I want to... | Use |
|---|---|
| Pause analytics but keep the integration installed | `analytics disable`, later `analytics enable` |
| Stop one project, even under Global scope | `analytics exclude [path]`, later `analytics include [path]` |
| Track only chosen projects (an opt-in list) | `connect --claude-otlp --scope project` in each project; `disconnect --claude-otlp --scope project` removes one |
| Remove the integration entirely | `disconnect --claude-otlp` |
| See what is collected and why | `analytics status` |

`include` and `enable` only edit the opt-out layer, which is separate from the Project-scope allowlist that `connect` manages. So after `include` or `enable` the command prints whether the project is collected right now and, if it is not, the exact command that changes that (for example `connect --claude-otlp --scope project` when the project is not in the allowlist). This is advice only: it never changes the result of the command.

### Copilot CLI and Copilot Chat analytics — disable

The same `codemie proxy analytics` commands control the two Copilot analytics connectors (Copilot CLI and VS Code Copilot Chat, connected with `codemie proxy connect --copilot-otlp`). The connector filters are the vendor flags:

| Filter | Connectors |
|---|---|
| `--claude-otlp` | Claude Code |
| `--copilot-otlp` | Copilot CLI and Copilot Chat |

Without a filter, `disable`/`enable`/`exclude`/`include` act on every connected connector, report each one, continue past a connector that fails and exit 1 if any failed; with none connected they exit 1 and name `codemie proxy connect` with the vendor flags (`--claude-otlp | --copilot-otlp`). The two filters may be given together; with more than one connector selected each gets its own heading. `consent grant` and `consent revoke` are Claude Code only: `--copilot-otlp` there exits with an error and writes nothing.

```bash
# Stop analytics collection for Copilot; hooks stay installed
codemie proxy analytics disable --copilot-otlp

# Exclude the current project from Copilot analytics
codemie proxy analytics exclude --copilot-otlp

# Remove an exclusion / resume collection
codemie proxy analytics include /path/to/project --copilot-otlp
codemie proxy analytics enable --copilot-otlp

# Effective state of the Copilot connectors (add --json for machine-readable output)
codemie proxy analytics status --copilot-otlp
```

**Where state lives.** `~/.codemie/copilot-analytics.json` holds one `{ "enabled": ..., "excludedProjects": [...] }` record per connector. It is deliberately separate from `copilot-connectors.json` (the connector scope written by `connect`/`disconnect`), so reconnecting, switching `--scope`, or disconnecting never resets your exclusions. A connector with no record is fully enabled with nothing excluded.

**What these settings can and cannot do.** They only narrow collection. A connector that was never connected, or was disconnected, collects nothing whatever these settings say, and `enable`/`include` do not connect it; use `codemie proxy connect` for that. `connect --scope project` does not clear an earlier exclusion; `status` shows both the connector scope and the exclusions. Managed `codemie copilot-cli` launches are not collected by the native Copilot CLI hook (an existing guard), so these settings do not apply to them, and the daily collector is not controlled by them either. After `include` or `enable` the command reports whether the project is collected now and what to run if it is not, exactly as described for Claude Code above.

**Failure behavior.**
- A corrupt `copilot-analytics.json` fails closed on the hook path (nothing is collected) and `status` reports `preferencesCorrupt`. `disable`/`enable`/`exclude`/`include` refuse to touch a corrupt file and exit with an error, leaving its bytes unchanged. The reader and the writer apply the same validity rules.
- A hook event with no working directory counts as excluded whenever at least one project is excluded (fail closed). With nothing excluded, behavior is unchanged.
- Copilot Chat never blocks you because you opted out. With analytics disabled, the project excluded, or the preferences file unreadable, Chat sessions, prompts and tool calls proceed untouched and nothing is collected. The existing safety blocks (corrupt connector scope, missing session identity) still apply while analytics is on.

**When changes take effect (all connectors, including Claude Code).** The decision is made on every hook event; it is not pinned when a session starts. `disable`, `exclude`, `include` and `enable` therefore apply immediately, including to sessions that are already running: events sent before the change stay sent, events after it follow the new setting.
