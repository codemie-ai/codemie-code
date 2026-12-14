# Agents

## CodeMie Native (Built-in)

Built-in CodeMie coding assistant with no installation required.

**Features:**
- Modern terminal UI with streaming responses
- File operations with intelligent filtering
- Command execution with progress tracking
- Planning and todo management tools
- Interactive conversations with context memory
- Task-focused execution mode
- Cross-platform support (Windows, Linux, macOS)

**Available Tools:**
- `read_file` - Read file contents with progress tracking for large files
- `write_file` - Write content to files with automatic directory creation
- `list_directory` - List files and directories with intelligent filtering (auto-filters node_modules, .git, build artifacts, etc.)
- `execute_command` - Execute shell commands with security checks and progress estimation
- `write_todos` - Create or update structured todo lists for planning
- `update_todo_status` - Update status of specific todos (pending, in_progress, completed)
- `append_todo` - Add new todo items to existing lists
- `clear_todos` - Clear all todos from the list
- `show_todos` - Display current todo list with progress information

**Security Features:**
- Path traversal prevention (restricted to working directory)
- Dangerous command blocking (rm -rf, sudo, etc.)
- Configurable directory and pattern filtering
- Secure file access controls

**Usage:**
```bash
codemie-code                    # Interactive mode
codemie-code "task"             # Start with message
codemie --task "task"           # Single task execution
codemie-code health             # Health check
```

## Claude Code

Anthropic's official CLI with advanced code understanding.

**Installation:** `codemie install claude`

**Features:**
- Advanced code understanding and generation
- Multi-file editing capabilities
- Project-aware context
- Interactive conversations
- Non-interactive mode with `-p` flag

**Usage:**
```bash
codemie-claude                   # Interactive mode
codemie-claude "message"         # Start with message
codemie-claude -p "message"      # Non-interactive/print mode
codemie-claude health            # Health check
```

### Remote Control and /mobile

**Support:** Remote Control (`--remote-control`, `/remote-control`, `/rc`) is a Claude Code feature, so it is available only in `codemie-claude`. It works only with the native Anthropic Subscription provider (`anthropic-subscription`, which uses your claude.ai subscription login such as Pro/Max). It is not supported in any other case.

**Why:** Remote Control requires a claude.ai login. Other profiles pass Claude Code a proxy token and a CodeMie proxy base URL instead, so Claude Code refuses with "You must be logged in to use Remote Control". The `anthropic-subscription` provider removes those variables, so the native login is used. See https://code.claude.com/docs/en/remote-control.

**Usage:**
```bash
claude auth login                                             # Log in with your claude.ai account
codemie setup                                                 # Choose Anthropic Subscription
codemie-claude --profile <name> --remote-control "session-name"  # Start a Remote Control session
```

You can also run `/remote-control` (or `/rc`) inside a running session. Then open the Code section of the Claude mobile or web app, signed in to the same account. A session started without a name appears after the first message.

**`/mobile`:** As observed in a single manual test (Claude Code 2.1.325, Android, Claude Pro), `/mobile` shows a QR code to install the app and a hint to run `/rc`. It does not pair a session by itself.

**Notes:**
- The UserPromptSubmit analytics hook still runs; its notices can also show on the phone.
- The rejection with other profiles was shown at Claude Code CLI level with the same environment variables, not in a full manual SSO session.
- If you need to pair a phone and your profile is not `anthropic-subscription`, use native `claude` outside CodeMie.

## Claude Code ACP

Claude Code adapter for IDE integration via ACP (Agent Communication Protocol).

**Installation:** `codemie install claude-acp`

**What is ACP?**
ACP (Agent Communication Protocol) is a stdio-based JSON-RPC protocol that enables AI agents to communicate with editors and IDEs. It provides a standardized way for editors like Zed, JetBrains, and Emacs to integrate with AI coding assistants.

**Requirements:**
- Node.js 20.0.0 or higher
- Supported providers: LiteLLM, AI/Run SSO, or direct Anthropic API access
- IDE with ACP support (Zed, JetBrains, Emacs, etc.)

**Features:**
- Stdio-based JSON-RPC communication
- Silent mode (no console output interfering with protocol)
- Full CodeMie proxy integration for enterprise SSO
- Profile-based configuration support
- All Claude Code capabilities via ACP protocol
- Uses `@agentclientprotocol/claude-agent-acp` — the official ACP adapter for the Claude Agent SDK (the previous `@zed-industries/claude-code-acp` package is deprecated and no longer updated)

**IDE Configuration:**

After installation, configure your IDE to use `codemie-claude-acp`:

**Zed** (`~/.config/zed/settings.json`):
```json
{
  "agent_servers": {
    "claude": {
      "command": "codemie-claude-acp",
      "args": ["--profile", "work"]
    }
  }
}
```

**JetBrains** (`~/.jetbrains/acp.json`):
```json
{
  "agent_servers": {
    "Claude Code via CodeMie": {
      "command": "codemie-claude-acp",
      "args": ["--profile", "work"]
    }
  }
}
```

**JetBrains AIR** (`~/Library/Application Support/JetBrains/Air/acp.json` on macOS):
```json
{
  "agent_servers": {
    "Claude Code via CodeMie": {
      "command": "codemie-claude-acp"
    }
  }
}
```

**Emacs** (with acp.el):
```elisp
(setq acp-claude-command "codemie-claude-acp")
(setq acp-claude-args '("--profile" "work"))
```

**Usage:**
```bash
# Install the ACP adapter
codemie install claude-acp

# The command is typically invoked by your IDE, not directly
# But you can test it manually:
codemie-claude-acp --profile work
```

**Note:** Unlike `codemie-claude`, the ACP adapter is designed to be invoked by editors, not used interactively in a terminal. All output goes through the JSON-RPC protocol.

## Codex ACP

OpenAI Codex adapter for IDE integration via ACP (Agent Communication Protocol).

**Installation:** `codemie install codex-acp`

**What is ACP?**
Same stdio-based JSON-RPC protocol as Claude Code ACP above — this is the Codex equivalent, for editors that want to drive OpenAI Codex directly instead of through the CLI.

**Requirements:**
- Node.js 20.0.0 or higher
- Supported providers: LiteLLM, AI/Run SSO, Ollama, or Bearer Auth
- IDE with ACP support (Zed, JetBrains, Emacs, etc.)

**Features:**
- Stdio-based JSON-RPC communication
- Silent mode (no console output interfering with protocol)
- Full CodeMie proxy integration for enterprise SSO, routed via a `codemie` custom model provider over the Responses API
- Uses `@agentclientprotocol/codex-acp` — the official ACP adapter, which bundles `@openai/codex`. Unlike plain `codemie-codex`, configuration is passed entirely through an injected `CODEX_CONFIG` environment variable rather than `--config` flags, since the adapter ignores stray CLI arguments
- Reasoning-effort tuning (`--reasoning-effort`) is **not** supported in ACP mode

**IDE Configuration:**

After installation, configure your IDE to use `codemie-codex-acp`:

**Zed** (`~/.config/zed/settings.json`):
```json
{
  "agent_servers": {
    "codex": {
      "command": "codemie-codex-acp",
      "args": ["--profile", "work"]
    }
  }
}
```

**JetBrains** (`~/.jetbrains/acp.json`):
```json
{
  "agent_servers": {
    "Codex via CodeMie": {
      "command": "codemie-codex-acp",
      "args": ["--profile", "work"]
    }
  }
}
```

**JetBrains AIR** (`~/Library/Application Support/JetBrains/Air/acp.json` on macOS):
```json
{
  "agent_servers": {
    "Codex via CodeMie": {
      "command": "codemie-codex-acp"
    }
  }
}
```

**Usage:**
```bash
# Install the ACP adapter
codemie install codex-acp

# The command is typically invoked by your IDE, not directly
# But you can test it manually:
codemie-codex-acp --profile work
```

**Note:** Like `codemie-claude-acp`, the ACP adapter is designed to be invoked by editors, not used interactively in a terminal.

## Antigravity CLI

Google's Antigravity CLI (`agy`), the successor of Gemini CLI.

**Installation:** `codemie install agy`

`agy` is a native binary, not an npm package. `codemie install agy` runs Google's installer — `curl -fsSL https://antigravity.google/cli/install.sh | bash` on Linux/macOS (installs `~/.local/bin/agy`), `install.ps1` on Windows (installs `%LOCALAPPDATA%\agy\bin\agy.exe`) — and always installs the latest version. agy updates itself (`agy update`), so `codemie update agy` names that command instead of updating it (as `~/.local/bin/agy update` when agy is not on PATH, which is also where `codemie-agy` then finds agy), and `codemie update` for all agents skips Gemini CLI. CodeMie accepts any agy 1.x from 1.5.24 on; an older agy does not start, and the message names `agy update`.

**Requirements:**
- Supported providers: AI/Run SSO, LiteLLM, or Bearer Auth
- No Google sign-in is needed for CodeMie runs

**How CodeMie connects agy:**
CodeMie starts agy in its enterprise model gateway mode with the OpenAI-compatible wire protocol and points it at the CodeMie proxy, so any model in the CodeMie catalog works (Gemini, Claude, GPT), not only Gemini. The profile model is the default; the other catalog models are listed in `/model`. agy changes thinking effort only between model variants, so CodeMie lists each Gemini 4 model three times (`gemini-4-carbon-low`, `-medium`, `-high`) and `/effort` works for them; agy sends the backend the catalog id with that effort. For other models `/effort` reports that effort isn't adjustable: set it at launch instead, with `--reasoning-effort` (CodeMie passes it to agy as `--effort`) or with agy's own `--effort`, which wins when both are given. An organisation's MDM-managed agy admin settings override these environment variables.

**Session Analytics:**
CodeMie installs a small agy plugin in `~/.gemini/config/plugins/codemie`. Its SessionStart and Stop hooks call `codemie hook`. CodeMie reads agy transcripts from `~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript_full.jsonl` for session metrics, conversation sync and `codemie analytics` cost.

**Customization locations:**
- Skills: `.agents/skills/` (project), `~/.agents/skills/` (user) — `codemie setup skills --agent agy` and `codemie setup assistants --agent agy` write here
- MCP config: `<workspace>/.agents/mcp_config.json` (project), `~/.gemini/config/mcp_config.json` (user), key `mcpServers`

**Usage:**
```bash
codemie-agy                                      # Interactive mode
codemie-agy --task "your prompt"                 # Non-interactive mode (maps to agy -p)
codemie-agy -m gemini-3-pro                      # Specify model
codemie-agy --model claude-sonnet-4-6 --task "analyze code"
codemie-agy --output-format json --task "list the TODOs"   # agy's own flags pass through
codemie-agy --profile work --mode plan --add-dir ../shared --dangerously-skip-permissions
codemie-agy --reasoning-effort high --task "review the diff"  # becomes agy --effort high
```

CodeMie reads its own options (`--profile`, `--model`, `--task`, `--reasoning-effort`, `--resume`, …); every other flag and argument goes to agy unchanged and in the same order, wherever it is on the command line. `codemie-agy --help` lists the CodeMie options; `agy --help` lists agy's.

`--resume <id>` continues a conversation. The id can be the agy conversation id or the CodeMie session id of an earlier launch. agy's own `--conversation <id>` / `-r <id>` also continue one, and go through the same ownership check, but they take only the agy conversation id: CodeMie rewrites the id of `--resume` alone. CodeMie asks before it resumes a conversation it did not start (and refuses without a terminal). CodeMie never uploads the turns of a resumed or continued (`--continue` / `-c`) conversation that are older than the current launch.

## Antigravity CLI ACP

Antigravity CLI adapter for IDE integration via ACP (Agent Communication Protocol).

**Installation:** `codemie install agy-acp`

**What is ACP?**
Same stdio-based JSON-RPC protocol as Claude Code ACP above. agy has **native** ACP support in the same binary — the `agy acp` subcommand — so `agy-acp` reuses the `agy` install of the regular agent.

**Requirements:**
- Supported providers: AI/Run SSO, LiteLLM, or Bearer Auth (same as `agy`)
- IDE with ACP support (Zed, JetBrains, Emacs, etc.)

**Features:**
- Stdio-based JSON-RPC communication
- Silent mode (no console output interfering with protocol)
- Same gateway routing as the regular agent; the profile model is the default model of the ACP session (`agy acp` has no `--model` flag)

**IDE Configuration:**

After installation, configure your IDE to use `codemie-agy-acp`:

**Zed** (`~/.config/zed/settings.json`):
```json
{
  "agent_servers": {
    "agy": {
      "command": "codemie-agy-acp",
      "args": ["--profile", "work"]
    }
  }
}
```

**JetBrains** (`~/.jetbrains/acp.json`):
```json
{
  "agent_servers": {
    "Antigravity CLI via CodeMie": {
      "command": "codemie-agy-acp",
      "args": ["--profile", "work"]
    }
  }
}
```

**JetBrains AIR** (`~/Library/Application Support/JetBrains/Air/acp.json` on macOS):
```json
{
  "agent_servers": {
    "Antigravity CLI via CodeMie": {
      "command": "codemie-agy-acp"
    }
  }
}
```

**Usage:**
```bash
# Install the ACP adapter (shares the agy install)
codemie install agy-acp

# The command is typically invoked by your IDE, not directly
# But you can test it manually:
codemie-agy-acp --profile work
```

**Note:** Like `codemie-claude-acp`, the ACP adapter is designed to be invoked by editors, not used interactively in a terminal.

## Gemini CLI

> **Deprecated:** `codemie-gemini` now runs [Antigravity CLI](#antigravity-cli) (`codemie-agy`) in its place, with the same arguments, `codemie install gemini` installs Antigravity CLI, and `codemie update gemini` names `agy update`. Each prints a one-line notice on stderr. Gemini's `-s` (sandbox) reaches agy unchanged, and agy refuses it: use `--sandbox`. The launcher is removed on 2027-06-30. To run Gemini CLI itself, or to continue a conversation it started before (`gemini --resume <id>`), run `gemini`. `codemie uninstall gemini` still removes Gemini CLI, and notes that Antigravity CLI stays installed (`codemie uninstall agy` removes it). `codemie doctor` shows an installed Gemini CLI as retired and does not check its version. Skills and assistants set up for Gemini CLI are not carried over: set them up again with `--agent agy`. Google moved Gemini CLI individual and AI Pro users to Antigravity CLI (announced 2026-05-19); Gemini CLI remains for enterprise Code Assist.

Google's Gemini AI coding assistant with advanced code understanding.

**Installation:** `codemie install gemini` now installs Antigravity CLI (see above)

**Requirements:**
- **Requires a valid Google Gemini API key** from https://aistudio.google.com/apikey
- **Requires Gemini-compatible models only** (gemini-2.5-flash, gemini-2.5-pro, etc.)
- LiteLLM or AI-Run SSO API keys will **not** work with Gemini CLI

**Setup:**
```bash
# Configure Gemini with dedicated API key
codemie setup
# Select: "Google Gemini (Direct API Access)"
# Enter your Gemini API key from https://aistudio.google.com/apikey

# Or use environment variable
export GEMINI_API_KEY="your-gemini-api-key-here"
```

**Features:**
- Advanced code generation and analysis
- Multi-model support (Gemini 2.5 Flash, Pro, etc.)
- Project-aware context with directory inclusion
- JSON and streaming JSON output formats

**Usage:**
```bash
codemie-gemini                          # Interactive mode
codemie-gemini "your prompt"            # With initial message
codemie-gemini -p "your prompt"         # Non-interactive mode (Gemini-specific)
codemie-gemini -m gemini-2.5-flash      # Specify model (Gemini-specific)
codemie-gemini --model gemini-2.5-flash "analyze code"  # With config override
```

**Note:** Installed via Python (pip/uv), not npm. Requires Python 3.9+ and Anthropic or OpenAI API key.

## Gemini CLI ACP

> **Deprecated:** `codemie-gemini-acp` now runs [Antigravity CLI ACP](#antigravity-cli-acp) (`codemie-agy-acp`) in its place, and `codemie install gemini-acp` installs Antigravity CLI ACP. Both print a one-line notice on stderr, so the ACP stream on stdout is unchanged. The launcher is removed on 2027-06-30.

Gemini CLI adapter for IDE integration via ACP (Agent Communication Protocol).

**Installation:** `codemie install gemini-acp` now installs Antigravity CLI ACP (see above)

**What is ACP?**
Same stdio-based JSON-RPC protocol as Claude Code ACP above. Unlike Claude and Codex, Gemini CLI has **native** ACP support built into the same binary — `gemini --acp` — so no separate npm package is installed; `gemini-acp` reuses the exact `@google/gemini-cli` install as the regular `gemini` agent.

**Requirements:**
- Node.js 20.0.0 or higher
- A valid Google Gemini API key (same requirement as `gemini`)
- IDE with ACP support (Zed, JetBrains, Emacs, etc.)

**Features:**
- Stdio-based JSON-RPC communication
- Silent mode (no console output interfering with protocol)
- Full CodeMie proxy integration
- Same model-injection logic (`-m <model>`) as the regular Gemini CLI agent

**IDE Configuration:**

After installation, configure your IDE to use `codemie-gemini-acp`:

**Zed** (`~/.config/zed/settings.json`):
```json
{
  "agent_servers": {
    "gemini": {
      "command": "codemie-gemini-acp",
      "args": ["--profile", "work"]
    }
  }
}
```

**JetBrains** (`~/.jetbrains/acp.json`):
```json
{
  "agent_servers": {
    "Gemini CLI via CodeMie": {
      "command": "codemie-gemini-acp",
      "args": ["--profile", "work"]
    }
  }
}
```

**JetBrains AIR** (`~/Library/Application Support/JetBrains/Air/acp.json` on macOS):
```json
{
  "agent_servers": {
    "Gemini CLI via CodeMie": {
      "command": "codemie-gemini-acp"
    }
  }
}
```

**Usage:**
```bash
# Install the ACP adapter (shares the gemini CLI install)
codemie install gemini-acp

# The command is typically invoked by your IDE, not directly
# But you can test it manually:
codemie-gemini-acp --profile work
```

**Note:** Like `codemie-claude-acp`, the ACP adapter is designed to be invoked by editors, not used interactively in a terminal.

## GitHub Copilot CLI

GitHub Copilot CLI managed by CodeMie for CodeMie-routed SSO and LiteLLM sessions.

**Installation:** `codemie install copilot`

**Requirements:**
- Node.js 20.0.0 or higher
- An authenticated CodeMie profile (`codemie setup`)
- Supported providers: **AI/Run SSO** or **LiteLLM**

**Managed-mode behavior:**
- Launch with `codemie-copilot`
- Uninstall with `codemie uninstall copilot`
- CodeMie routes the supported Copilot path through its own provider/proxy flow
- The supported managed path does **not** require GitHub login, a GitHub Copilot subscription, or a GitHub personal access token
- Ambient GitHub credentials are intentionally not used for managed Copilot runs

**Features:**
- Managed install/uninstall flow through CodeMie
- CodeMie profile/model routing for GPT-family and Claude-family compatible models
- Conversation sync and attribution under `copilot-cli`
- MCP, skills/custom agents, and hook discovery through Copilot-supported locations

**Usage:**
```bash
codemie install copilot
codemie-copilot                          # Interactive mode
codemie-copilot "explain this file"      # Start with message
codemie-copilot --task "review this diff"
codemie uninstall copilot
```

**Customization locations:**
- User-level Copilot home: `~/.copilot`
- User MCP config: `~/.copilot/mcp-config.json`
- User custom agents: `~/.copilot/agents/`
- User skills: `~/.copilot/skills/`
- Project MCP config: `.mcp.json` or `.github/mcp.json`
- Project agents/skills/hooks: `.github/agents/`, `.github/skills/`, `.github/hooks/`

## OpenCode

Open-source AI coding assistant with comprehensive session analytics.

**Installation:** `codemie install opencode`

**Requirements:**
- Node.js 20.0.0 or higher
- Supported providers: LiteLLM, AI/Run SSO, or direct API access
- OpenCode CLI installed globally (`@opencode/cli` npm package)

**Features:**
- Modern open-source AI assistant
- Multi-provider support via CodeMie proxy
- Automatic session metrics extraction
- Token usage and cost tracking
- Conversation history preservation
- SSO authentication support
- Cross-platform support (Windows, Linux, macOS)

**Session Analytics:**
OpenCode integrates with CodeMie's analytics system to automatically track:
- Token usage (input, output, total)
- Session duration and conversation turns
- Model usage and costs
- Session metadata and context

All metrics are automatically extracted at session end and viewable via:
```bash
codemie analytics --agent opencode
```

**Manual Metrics Processing:**
```bash
# Process specific session
codemie opencode-metrics --session <session-id>

# Discover and process all recent sessions
codemie opencode-metrics --discover

# Detailed processing output
codemie opencode-metrics --discover --verbose
```

**Session Storage:**
OpenCode sessions are stored following XDG Base Directory Specification:
- Linux: `~/.local/share/opencode/storage/`
- macOS: `~/Library/Application Support/opencode/storage/`
- Windows: `%LOCALAPPDATA%\opencode\storage\`

**Configuration:**
CodeMie automatically configures OpenCode to use the selected provider via:
- Environment variable injection (`OPENCODE_CONFIG_CONTENT`; always includes `experimental.subagent_depth >= 2`, see `src/agents/core/opencode-session-config.ts`)
- Dynamic model configuration in OpenCode's native format
- SSO proxy routing for enterprise authentication

**Example Workflow:**
```bash
# Install OpenCode
codemie install opencode

# Configure provider (if not already done)
codemie setup

# View metrics
codemie analytics --agent opencode
```

### Shared config builder (opencode, opencode-acp, codemie-code)

All three launch paths build their generated OpenCode config through one function, `runOpenCodeBeforeRun` in `src/agents/core/opencode-config-builder.ts`. Each agent passes a profile (`OPENCODE_CONFIG_PROFILE` in `opencode.plugin.ts`, `CODEMIE_CODE_CONFIG_PROFILE` in `codemie-code.plugin.ts`) and the builder ends in `applyOpenCodeSessionConfig`, which stays the only owner of `experimental.subagent_depth`. The builder holds no depth logic and imports nothing from `agents/plugins/`. Output is pinned by the baseline snapshots (`opencode-config-baseline*.test.ts`, `codemie-code-config-baseline.test.ts`); a refactor must not change them.

The agents still differ in the places below. Every difference is a profile option, and the `divergences` list in each profile names it. "Unexplained" means no code comment gives a reason; those are preserved as they were. No follow-up ticket is filed yet; when one is, set its key as `followUp` on each `unexplained` entry and name it here.

| Aspect | opencode / opencode-acp | codemie-code | Status |
|---|---|---|---|
| Hook registration vs the base-URL early return | registered before it | after it, on the base-URL path only | opencode intentional (telemetry turn boundaries); codemie-code unexplained |
| Profile hooks vs defaults | appended per event | replace per event (append-vs-replace, listed once) | opencode intentional (a replacing profile zeroes `active_duration_ms`); codemie-code unexplained |
| Plugin-system hook merge | none | merged under profile hooks | unexplained |
| Hook command, timeouts, events | literal `codemie hook`; UserPromptSubmit and Stop | resolved binary path; SessionStart and SessionEnd | unexplained |
| Providers | `codemie-proxy`, `codemie-openai` (`@ai-sdk/openai`), `ollama`, `amazon-bedrock`; litellm goes through the proxy | adds a `litellm` block; Responses group is built-in `openai` with a whitelist and no `npm`; `OPENAI_API_KEY=proxy-handled` | unexplained |
| Responses provider base URL | the proxy URL only (litellm goes through the proxy) | the proxy URL, or the profile base URL under litellm | unexplained |
| Active provider | starts on the Responses provider for a Responses model | always `codemie-proxy` (or ollama, amazon-bedrock, litellm) | unexplained |
| `small_model`, `#variant`, `CODEMIE_OPENCODE_RUN_MODEL` | yes | no | unexplained |
| Injected plugins | hooks plugin dir URL | hooks plugin file URL and reasoning sanitizer | unexplained |
| Directories | no XDG redirect; sets `CODEMIE_OPENCODE_TRANSCRIPT` | `XDG_CONFIG_HOME` before the early returns, `XDG_DATA_HOME` only on the base-URL path; the user's `XDG_CONFIG_HOME` is restored in `enrichArgs` | unexplained |

**Without a base URL** (or with a non-http one) both agents call `applyOpenCodeSessionConfig(env, undefined)`, so only the inline `experimental` block is emitted. opencode has by then set `OPENCODE_HOOKS` and the transcript env; codemie-code has set `XDG_CONFIG_HOME` and nothing else (no hooks, no `XDG_DATA_HOME`).

**Whitelabel build (OpenCode 1.2.10).** The `@codemieai/codemie-opencode` build is reported as OpenCode 1.2.10 in the ticket (no source for it in this repository). It has no `subagent_depth` key, it is below the version the SDLC Factory plugin supports, and no CLI-supplied config can give it a working depth: `experimental.subagent_depth` is written for an OpenCode that reads it, and a 1.x build either ignores it or does not honour it. This is documented, not worked around; the CLI adds no 1.x-specific depth setting. The version-by-version findings are in the [depth investigation record](superpowers/tasks/2026-12-14-epmcdme-16953-consolidate-opencode-config-builder/depth-investigation.md) (EPMCDME-16953): on OpenCode 1.19.6 a CLI-sent `experimental.subagent_depth` becomes top-level `subagent_depth` and outranks a lower layer's value; the whitelabel 0.0.47 rejects a top-level `subagent_depth` and ignores the `experimental` one.

## OpenCode ACP

OpenCode adapter for IDE integration via ACP (Agent Communication Protocol).

**Installation:** `codemie install opencode-acp`

**What is ACP?**
Same stdio-based JSON-RPC protocol as Claude Code ACP above. Unlike Claude and Codex, OpenCode has **native** ACP support built into the same binary — the `opencode acp` subcommand — so no separate npm package is installed; `opencode-acp` reuses the exact `@opencode/cli` install as the regular `opencode` agent.

**Requirements:**
- Node.js 20.0.0 or higher
- Supported providers: LiteLLM, AI/Run SSO, Ollama, Bedrock, or Bearer Auth (same as `opencode`)
- IDE with ACP support (Zed, JetBrains, Emacs, etc.)

**Features:**
- Stdio-based JSON-RPC communication
- Silent mode (no console output interfering with protocol)
- Same provider/model config injection (`OPENCODE_CONFIG_CONTENT`, via `applyOpenCodeSessionConfig`, with the same `subagent_depth >= 2` guarantee) as the regular OpenCode agent

**IDE Configuration:**

After installation, configure your IDE to use `codemie-opencode-acp`:

**Zed** (`~/.config/zed/settings.json`):
```json
{
  "agent_servers": {
    "opencode": {
      "command": "codemie-opencode-acp",
      "args": ["--profile", "work"]
    }
  }
}
```

**JetBrains** (`~/.jetbrains/acp.json`):
```json
{
  "agent_servers": {
    "OpenCode via CodeMie": {
      "command": "codemie-opencode-acp",
      "args": ["--profile", "work"]
    }
  }
}
```

**JetBrains AIR** (`~/Library/Application Support/JetBrains/Air/acp.json` on macOS):
```json
{
  "agent_servers": {
    "OpenCode via CodeMie": {
      "command": "codemie-opencode-acp"
    }
  }
}
```

**Usage:**
```bash
# Install the ACP adapter (shares the opencode CLI install)
codemie install opencode-acp

# The command is typically invoked by your IDE, not directly
# But you can test it manually:
codemie-opencode-acp --profile work
```

**Note:** Like `codemie-claude-acp`, the ACP adapter is designed to be invoked by editors, not used interactively in a terminal.

## OpenWiki

OpenWiki (https://github.com/langchain-ai/openwiki) — an agent that writes and maintains a linked Markdown wiki for the current repository, kept current as the code changes. CodeMie runs it through the active profile, so it works without separate API keys.

**Installation:** `codemie install openwiki`

**Requirements:**
- Node.js 22.0.0 or higher (OpenWiki upstream requirement)
- An authenticated CodeMie profile (`codemie setup`)
- Supported providers: **AI/Run SSO**, **Bearer Auth (JWT)**, **LiteLLM**, **Ollama**, **Moonshot subscription**

**How CodeMie runs it:**
OpenWiki reads its model access from `OPENWIKI_PROVIDER=openai-compatible` plus `OPENAI_COMPATIBLE_BASE_URL`/`OPENAI_COMPATIBLE_API_KEY`/`OPENWIKI_MODEL_ID`. The CodeMie adapter maps the active profile onto those variables: SSO/JWT profiles go through the local CodeMie proxy (authentication and `X-CodeMie-*` attribution headers are injected there), other providers forward their configured base URL and key. The profile model becomes `OPENWIKI_MODEL_ID`.

**Features:**
- Generates a repo wiki under `openwiki/` (architecture, concepts, integrations, operations) with validated Mermaid diagrams
- Grounded Claims: factual pages carry versioned source evidence; `--update` re-verifies them against code changes
- Updates `AGENTS.md`/`CLAUDE.md` with a managed `OPENWIKI:START/END` block pointing agents at the wiki
- Respects `openwiki/INSTRUCTIONS.md` (user-authored brief, preserved across runs) and `.openwikiignore` (read boundary)
- Interactive graph visualizer (`visualize`), including static export for GitHub Pages/MkDocs
- Self-updating via scheduled CI (GitHub Actions, GitLab CI, Bitbucket)

**Usage:**
```bash
codemie-openwiki --init                 # Generate the repo wiki (first run)
codemie-openwiki --update               # Refresh the wiki for changes since the last run
codemie-openwiki visualize              # Explore the wiki as an interactive graph
codemie-openwiki --task "Summarize the plugin system"   # One-shot question via the profile model
codemie-openwiki --profile work --update                # Profile override
```

**Notes:**
- `--task` maps to OpenWiki's one-shot print mode (`-p`).
- OpenWiki prints a heuristic warning when the profile model ID (e.g. `claude-sonnet-5`) is not one of its known OpenAI-compatible presets; the request still works through the CodeMie gateway.
- For scheduled refresh, see the `openwiki-update.yml` workflow template in the upstream repo (`examples/`).
