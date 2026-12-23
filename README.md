# AI/Run CodeMie CLI

[![npm version](https://img.shields.io/npm/v/@codemieai/code.svg)](https://www.npmjs.com/package/@codemieai/code)
[![Release](https://img.shields.io/github/v/release/codemie-ai/codemie-code)](https://github.com/codemie-ai/codemie-code/releases)
[![npm downloads](https://img.shields.io/npm/dm/@codemieai/code.svg)](https://www.npmjs.com/package/@codemieai/code)
[![Build Status](https://img.shields.io/github/actions/workflow/status/codemie-ai/codemie-code/ci.yml?branch=main)](https://github.com/codemie-ai/codemie-code/actions/workflows/ci.yml)
[![GitHub Stars](https://img.shields.io/github/stars/codemie-ai/codemie-code?style=social)](https://github.com/codemie-ai/codemie-code/stargazers)
[![Last Commit](https://img.shields.io/github/last-commit/codemie-ai/codemie-code)](https://github.com/codemie-ai/codemie-code/commits/main)
[![Node.js Version](https://img.shields.io/badge/node-%3E%3D20.0.0-brightgreen.svg)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.3%2B-blue.svg)](https://www.typescriptlang.org/)
[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](https://opensource.org/licenses/Apache-2.0)

> **Unified AI Coding Assistant CLI** - Manage Claude Code, OpenAI Codex, GitHub Copilot CLI, Google Antigravity CLI, Google Gemini, OpenCode, Pi, Kimi Code, and custom AI agents from one powerful command-line interface. Multi-provider support (CodeMie SSO, Bearer Auth, LiteLLM, Azure OpenAI, AWS Bedrock, Ollama, Anthropic Subscription, Moonshot Subscription). Built-in native agent with file operations, command execution, planning mode, and plugins. Cross-platform support for Windows, Linux, and macOS.

---

![CodeMie CLI Demo](./assets/demo.gif)

---

## Why CodeMie CLI?

CodeMie CLI is the all-in-one AI coding assistant for developers.

- ✨ **One CLI, Multiple AI Agents** - Switch between Claude Code, OpenAI Codex, GitHub Copilot CLI, Antigravity CLI, Gemini, OpenCode, Pi, Kimi Code, and built-in agent.
- 🔄 **Multi-Provider Support** - CodeMie SSO, Bearer Authorization, LiteLLM, Azure OpenAI, AWS Bedrock, Ollama, Anthropic Subscription, and Moonshot Subscription.
- 🚀 **Built-in Agent** - `codemie-code` ships with the CLI: file operations, command execution, planning mode, and native plugins.
- 🖥️ **Cross-Platform** - Full support for Windows, Linux, and macOS with platform-specific optimizations.
- 🔗 **MCP Proxy** - Connect to remote MCP servers with automatic OAuth authorization.
- 🔐 **Enterprise Ready** - SSO and JWT authentication, audit logging, and role-based access.
- ⚡ **Productivity Boost** - Code review, refactoring, test generation, and bug fixing.
- 🎯 **Profile Management** - Manage work, personal, and team configurations separately.
- 🧩 **CodeMie Assistants in Claude** - Connect your available CodeMie assistants as Claude subagents or skills.
- 🛠️ **CodeMie Platform Skills** - Install CodeMie platform skills directly as Claude Code slash commands with auto-sync.
- 📊 **Usage Analytics** - Track and analyze AI usage across all agents with detailed insights.
- 🔒 **Analytics Privacy** - Opt in (`codemie setup`) to send commands and ticket numbers instead of prompt text, file paths and branch names. See [Proxy and analytics](docs/PROXY-AND-ANALYTICS.md#hide-prompts-in-analytics-prompt-reduction).
- 🔧 **CI/CD Workflows** - Automated code review, fixes, and feature implementation.

Perfect for developers seeking a powerful alternative to GitHub Copilot or Cursor.

## Quick Start

Install CodeMie using the instructions for your shell, then run:

```bash
codemie setup
codemie doctor
codemie install claude --supported
codemie install codex --supported
codemie install copilot
codemie-claude "Review my API code"
codemie-codex "Refactor this service"
codemie-copilot --task "Summarize this module"
codemie --task "Generate unit tests"
codemie skills find pdf                    # discover agent skills (EPAM internal + skills.sh)
claude mcp add my-server -- codemie-mcp-proxy "https://mcp-server.example.com/sse"
```

**Prefer not to install globally?** Use npx with the full package name:

```bash
npx @codemieai/code setup
npx @codemieai/code doctor
npx @codemieai/code install claude --supported
# Note: Agent shortcuts require global installation
```

## Installation

### System Requirements

Before installing, verify the following:

| Requirement | Details |
|---|---|
| Node.js | `>=20.0.0` |
| npm | Required for the npm fallback and local/project installation methods; ships with Node.js |
| Operating System | Windows, macOS, Linux, or WSL |
| Network access | Access to `registry.npmjs.org` (or an enterprise npm mirror that exposes the `@codemieai` scope) **and** to GitHub Releases (`github.com`, `objects.githubusercontent.com`) — some native dependencies (e.g. `keytar`) fetch prebuilt binaries from there via `prebuild-install` |
| npm permissions | A user-writable global npm prefix is recommended for `npm install -g`; when global npm is not writable, the bootstrap installers configure a user-local prefix automatically |

Confirm the installed Node.js version with `node --version` before proceeding. Agent shortcuts (`codemie-claude`, `codemie-codex`, `codemie-opencode`, `codemie-pi`, `codemie-kimi`, etc.) additionally require a **global** installation — see [Local/Project npm Installation](#localproject-npm-installation).

### Native Bootstrap Installers

For Windows and macOS, CodeMie ships two installer options:

- **CodeMie Connect** — a signed desktop app for macOS (Apple Silicon) and Windows (x64) that sets up Node.js and the CodeMie CLI on first launch, so there is nothing to install first. It runs a guided setup (sign in, pick a model, install a tool) and then opens to a Home screen, a Tools screen for installing or removing coding tools, and a Health screen that runs `codemie doctor`.

  [![Download for macOS](install/assets/download-macos.svg)](https://github.com/codemie-ai/codemie-connect/releases/latest) [![Download for Windows](install/assets/download-windows.svg)](https://github.com/codemie-ai/codemie-connect/releases/latest)
- **Script installers** — plain shell/PowerShell scripts stored in this repo that install via npm. Prefer these for CI, headless machines, or when CodeMie Connect is unavailable.

The script installers are plain scripts stored in this public GitHub repo, so they do not require a Windows-built `.exe` or a private Artifactory mirror.

The bootstrap path is recommended for non-technical users and managed enterprise machines because it:

- avoids PowerShell `npm.ps1` execution-policy failures on Windows,
- avoids global npm permission errors such as macOS `EACCES`,
- installs into a user-writable location where possible,
- checks Node.js, npm, registry access, and CodeMie package visibility before installing,
- prints actionable remediation when the enterprise npm registry is not configured correctly.

The examples below use GitHub raw URLs from the `main` branch. For reproducible installs, replace `main` with a release tag such as `v0.0.57`. Enterprise teams can mirror the same scripts to Artifactory later by setting `CODEMIE_INSTALL_URL` to the mirrored script directory.

Channel selection is not implemented in the bootstrap scripts yet. To pin a version on Windows PowerShell, pass `-Version 0.0.57`. To pin a version on macOS, Linux, or WSL, set `CODEMIE_PACKAGE_VERSION=0.0.57` before running the install command.

### Windows PowerShell

The Windows bootstrapper installs CodeMie in user-local portable mode by default and calls `npm.cmd` directly, so it does not permanently change PowerShell execution policy.

```powershell
irm https://raw.githubusercontent.com/codemie-ai/codemie-code/main/install/windows/install.ps1 | iex
```

To pass explicit options:

```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/codemie-ai/codemie-code/main/install/windows/install.ps1))) -RegistryUrl https://registry.npmjs.org/
```

### Windows CMD

Use this fallback when PowerShell copy-paste guidance is not practical:

```cmd
curl -fsSL https://raw.githubusercontent.com/codemie-ai/codemie-code/main/install/windows/install.cmd -o install.cmd && install.cmd && del install.cmd
```

### macOS

The macOS bootstrapper uses npm global installation only when it is user-writable. If global npm is not writable, it configures a user-local npm prefix instead.

```bash
curl -fsSL https://raw.githubusercontent.com/codemie-ai/codemie-code/main/install/macos/install.sh | bash
```

To install a specific package version:

```bash
curl -fsSL https://raw.githubusercontent.com/codemie-ai/codemie-code/main/install/macos/install.sh | env CODEMIE_PACKAGE_VERSION=0.0.57 bash
```

### Linux and WSL

Use the same shell bootstrapper for Linux and WSL:

```bash
curl -fsSL https://raw.githubusercontent.com/codemie-ai/codemie-code/main/install/macos/install.sh | bash
```

### npm Fallback

Use npm fallback only when Node.js 20+ and npm global installs are already configured correctly:

```bash
npm install -g @codemieai/code
codemie --help
```

### Local/Project npm Installation

For project-specific usage:

```bash
npm install @codemieai/code

# Use with npx
npx @codemieai/code --help
```

**Note:** Agent shortcuts (`codemie-claude`, `codemie-codex`, `codemie-code`, `codemie-opencode`, `codemie-pi`, `codemie-kimi`, etc.) require global installation.

### Installation Troubleshooting

If PowerShell reports that `npm.ps1` cannot be loaded, use the CodeMie bootstrap installer. It calls `npm.cmd` directly and does not permanently change your execution policy.

If npm reports `EACCES` on macOS, use the bootstrap installer or configure npm to use a user-local prefix.

If npm reports `404 Not Found`, verify that you are installing `@codemieai/code`, not `codemie`, and that your enterprise npm virtual registry exposes the `@codemieai` scope.

If the installer says `@codemieai/code` is not visible in the registry, ask IT to expose the package through the approved virtual npm repository.

On Windows, run the read-only diagnostic script to collect system requirements, user rights, PATH and installation state, and network reachability in one report:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\install\windows\clidiag.ps1
```

Group Policy PATH checks are skipped by default; add `-RunGpoCheck` to include them. See [install/README.md](install/README.md#windows-diagnostics-installwindowsclidiagps1) for all parameters.

### From Source

```bash
git clone https://github.com/codemie-ai/codemie-code.git
cd codemie-code
npm install
npm run build && npm link
```

### Verify Installation

```bash
codemie --help
codemie doctor
```

Tab completion for bash, zsh and fish: `codemie completion <bash|zsh|fish>`. See [Shell Completions](docs/SHELL-COMPLETIONS.md).

## Usage

The CodeMie CLI provides two ways to interact with AI agents:

### Built-in Agent (CodeMie Native)

`codemie-code` ships with the CLI — no separate install. It is a native CodeMie binary (`@codemieai/codemie-opencode`, platform-specific), pre-wired to the CodeMie proxy, with file/shell tools, planning mode, and native plugin support.

```bash
codemie-code                                  # interactive session
codemie-code "Help me refactor this component"
codemie-code --task "Generate unit tests"     # run once and exit
codemie-code --plan                           # planning mode
codemie-code --plan-only                      # plan without executing
codemie-code --plugin-dir ./my-plugins        # load native plugins
codemie-code --debug                          # debug logging
```

Providers: CodeMie SSO, Bearer Auth, LiteLLM, Azure OpenAI, AWS Bedrock, Ollama.

### External Agents

CodeMie installs external agents, routes them through the CodeMie proxy, and tracks their sessions.

| Agent | Install | Shortcut | Upstream package |
|---|---|---|---|
| Claude Code | `codemie install claude --supported` | `codemie-claude` | `@anthropic-ai/claude-code` |
| Claude Code ACP | `codemie install claude-acp` | `codemie-claude-acp` | `@agentclientprotocol/claude-agent-acp` |
| OpenAI Codex | `codemie install codex --supported` | `codemie-codex` | `@openai/codex` |
| Codex ACP | `codemie install codex-acp` | `codemie-codex-acp` | `@agentclientprotocol/codex-acp` |
| Antigravity CLI | `codemie install agy` | `codemie-agy` | `agy` native binary (Google installer) |
| Antigravity CLI ACP | `codemie install agy-acp` | `codemie-agy-acp` | `agy` (`acp` mode) |
| Gemini CLI (deprecated, runs Antigravity CLI) | `codemie install gemini` | `codemie-gemini` | `agy` native binary |
| Gemini CLI ACP (deprecated, runs Antigravity CLI ACP) | `codemie install gemini-acp` | `codemie-gemini-acp` | `agy` (`acp` mode) |
| OpenCode | `codemie install opencode` | `codemie-opencode` | `@opencode/cli` |
| OpenCode ACP | `codemie install opencode-acp` | `codemie-opencode-acp` | `@opencode/cli` (`acp` mode) |
| Pi | `codemie install pi` | `codemie-pi` | `@earendil-works/pi-coding-agent` |
| Kimi Code | `codemie install kimi` | `codemie-kimi` | `@moonshot-ai/kimi-code` |
| Kimi Code ACP | `codemie install kimi-acp` | `codemie-kimi-acp` | `@moonshot-ai/kimi-code` (`acp` mode) |
| OpenWiki | `codemie install openwiki` | `codemie-openwiki` | `openwiki` |
| GitHub Copilot CLI | `codemie install copilot` | `codemie-copilot` | `@github/copilot` |

ACP agents are launched by your IDE, not directly — see [ACP Agent usage](#acp-agent-usage-in-ides-and-editors) below.

`codemie-gemini` and `codemie-gemini-acp` are deprecated: they now run `codemie-agy` and `codemie-agy-acp` in their place, with the same arguments, `codemie install gemini` / `gemini-acp` install Antigravity CLI, `codemie update gemini` names `agy update`, and each prints a one-line notice (the launchers are removed on 2027-06-30). `codemie uninstall gemini` still removes Gemini CLI and leaves agy installed, and `codemie doctor` shows an installed Gemini CLI as retired. Gemini's `-s` (sandbox) reaches agy unchanged, and agy refuses it: use `--sandbox`. Skills, assistants and conversations of Gemini CLI are not carried over: set skills and assistants up again with `--agent agy`, and continue an old conversation with `gemini --resume <id>`. Google moved Gemini CLI individual and AI Pro users to Antigravity CLI (announced 2026-05-19); Gemini CLI remains for enterprise Code Assist. See [Antigravity CLI](#antigravity-cli-codemie-agy).

### Documentation & Knowledge Tools

CodeMie also manages documentation tooling for your agents — install globally and initialize per project with `codemie docs`. These fall into two capability groups:

- **Authored documentation** — prose a human or agent reads. *OpenWiki* generates a linked Markdown wiki (`openwiki/`) with validated Mermaid diagrams and grounded, source-cited claims; it maintains the wiki on every change (`--update`), can refresh it from a scheduled GitHub Action, and points your coding agents at it via a managed block in `AGENTS.md`/`CLAUDE.md`. It runs on your CodeMie profile (SSO/LiteLLM/Ollama), so no separate API keys.
- **Queryable knowledge graphs** — indexes an agent queries at runtime instead of re-reading files. *Codebase Memory MCP* (persistent code intelligence graph, auto-indexing, 3D graph UI via `codemie codebase ui`), *CodeGraph* (local-first symbol index: `query`, `callers`/`callees`, `impact`, MCP server for Claude/Codex/OpenCode via `codegraph install`), and *Graphify* (multimodal knowledge graph over code + docs + PDFs + images, with an interactive `graph.html`, agent-crawlable wiki output, and a `/graphify` skill for Claude Code).

| Tool | Install | Init in project | What it does |
|---|---|---|---|
| Codebase Memory MCP | `codemie docs install codebase-memory` | `codemie docs init codebase-memory` | Persistent code intelligence graph + 3D UI |
| CodeGraph | `codemie docs install codegraph` | `codemie docs init codegraph` | Local-first code intelligence graph + MCP server |
| Graphify | `codemie docs install graphify` | `codemie docs init graphify` | Queryable knowledge graph (Claude Code skill) |
| OpenWiki | `codemie install openwiki` | `codemie-openwiki --init` | Agent-written, self-updating repo wiki (uses your CodeMie profile) |

```bash
codemie docs list                            # status of all docs tools
codemie docs install codegraph               # install a tool globally
codemie docs init codegraph                  # initialize it in the current project
```

The tools complement each other: OpenWiki keeps human/agent-readable docs current, while the graph tools give agents fast structural lookups at runtime. See [docs/COMMANDS.md](docs/COMMANDS.md#documentation--knowledge-tools) for the full command reference.

```bash
codemie install claude --supported             # install
codemie install copilot                        # install GitHub Copilot CLI
codemie-claude "Review my API code"            # one-shot task
codemie-claude                                 # interactive session
codemie-copilot --task "Refactor this auth flow"
codemie uninstall copilot                      # uninstall GitHub Copilot CLI
codemie-codex --task "Refactor this auth flow" # same shape for every agent
```

#### GitHub Copilot CLI via CodeMie

CodeMie can install and launch GitHub Copilot CLI as a managed agent while keeping the internal registry identity `copilot-cli`.

Supported managed path for this release:

- **Install:** `codemie install copilot`
- **Uninstall:** `codemie uninstall copilot`
- **Launch:** `codemie-copilot`
- **One-shot task:** `codemie-copilot --task "Explain this service"`
- **Supported providers:** CodeMie SSO, LiteLLM, and Azure OpenAI (automatic Chat/Responses routing)

Requirements and behavior:

- Use an authenticated CodeMie profile (`codemie setup`).
- Managed Copilot runs are routed through CodeMie's provider/proxy path.
- The supported managed path does **not** require GitHub login, a GitHub Copilot subscription, or a GitHub personal access token.
- CodeMie blocks fallback to ambient GitHub credentials for this managed mode.
- Copilot conversation sync is attributed under `copilot-cli` in CodeMie.

#### ACP Agent usage in IDEs and Editors

Six agents ship an ACP (Agent Client Protocol) variant: `claude-acp`, `codex-acp`, `agy-acp`, `gemini-acp` (deprecated), `opencode-acp`, `kimi-acp`. Each is launched by the IDE via its own `codemie-<agent>-acp` shortcut — install with `codemie install <agent>-acp`, then point your editor at the matching command below.

**Zed** (`~/.config/zed/settings.json`):
```json
{
  "agent_servers": {
    "claude": {
      "command": "codemie-claude-acp",
      "args": ["--profile", "work"]
    },
    "codex": {
      "command": "codemie-codex-acp",
      "args": ["--profile", "work"]
    },
    "agy": {
      "command": "codemie-agy-acp",
      "args": ["--profile", "work"]
    },
    "gemini": {
      "command": "codemie-gemini-acp",
      "args": ["--profile", "work"]
    },
    "opencode": {
      "command": "codemie-opencode-acp",
      "args": ["--profile", "work"]
    }
  }
}
```

**IntelliJ IDEA** (`~/.jetbrains/acp.json`):
```json
{
  "default_mcp_settings": {},
  "agent_servers": {
    "Claude Code via CodeMie": {
      "command": "codemie-claude-acp"
    },
    "Codex via CodeMie": {
      "command": "codemie-codex-acp"
    },
    "Antigravity CLI via CodeMie": {
      "command": "codemie-agy-acp"
    },
    "Gemini CLI via CodeMie": {
      "command": "codemie-gemini-acp"
    },
    "OpenCode via CodeMie": {
      "command": "codemie-opencode-acp"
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
    },
    "Codex via CodeMie": {
      "command": "codemie-codex-acp"
    },
    "Antigravity CLI via CodeMie": {
      "command": "codemie-agy-acp"
    },
    "Gemini CLI via CodeMie": {
      "command": "codemie-gemini-acp"
    },
    "OpenCode via CodeMie": {
      "command": "codemie-opencode-acp"
    }
  }
}
```

**Emacs** (with acp.el):
```elisp
(setq acp-claude-command "codemie-claude-acp")
(setq acp-claude-args '("--profile" "work"))
```
Other agents follow the same pattern — swap in `acp-codex-command`, `acp-gemini-command`, or `acp-opencode-command` with the matching `codemie-<agent>-acp` command, per your acp.el agent configuration.


**Version Management:**

CodeMie manages agent versions to ensure compatibility:

```bash
codemie install claude --supported   # latest supported version (recommended)
codemie install claude 2.1.22        # pin a specific version
codemie install claude               # latest available version
```

Auto-updates are automatically disabled to maintain version control. CodeMie notifies you when running a different version than supported.

For more detailed information on the available agents, see the [Agents Documentation](docs/AGENTS.md).

### Providers

A profile binds an agent to a provider. Run `codemie setup` to create one, or `codemie profile` to manage several (work, personal, team).

| Provider | Auth | Use case |
|---|---|---|
| CodeMie SSO | enterprise SSO | Enterprise default — centralized model management, proxy routing, analytics |
| Bearer Authorization | JWT via CLI or env var | CI, service accounts, self-hosted gateways |
| LiteLLM | API key | Universal gateway to 100+ LLM providers (OpenAI, Azure, Vertex, …) |
| Azure OpenAI | API key + endpoint | OpenAI-compatible clients with automatic Chat/Responses routing |
| AWS Bedrock | AWS access key + secret | Claude, Llama, Mistral & more via Amazon Bedrock |
| Ollama | none | Local open-source models, offline work |
| Anthropic Subscription | native Claude Code login | Bring your own Claude subscription |
| Moonshot Subscription | native Kimi Code login | Bring your own Moonshot subscription (Kimi Code) |

See [Authentication](docs/AUTHENTICATION.md) and [Configuration](docs/CONFIGURATION.md) for setup details.

Claude Code Remote Control works only with the Anthropic Subscription provider, see [Remote Control and /mobile](docs/AGENTS.md#remote-control-and-mobile).

### Azure OpenAI for Protocol-Specific Agents

The `azure-openai` provider is supported directly by `codemie-codex` through the Azure
Responses/Chat bridge. Native Azure v1 Responses is preferred; classic Azure Chat is used
automatically when the Responses route is unavailable.

`codemie-claude` and `codemie-claude-acp` use the gateway's native Anthropic Messages route
(`<endpoint>/anthropic/v1/messages`) and work only with `claude-*` / `anthropic.*` deployments; other
deployments fail fast with a readable 400. `codemie-gemini` is excluded from direct Azure metadata
(its native protocol is Gemini's own API); use `codemie-agy` or an externally managed LiteLLM gateway.

### CodeMie Assistants as Claude Skills or Subagents

CodeMie can connect assistants available in your CodeMie account directly into Claude Code. Register them as Claude subagents and call them with `@slug`, or register them as Claude skills and invoke them with `/slug`.

```bash
# Pick assistants from your CodeMie account and choose how to register them
codemie setup assistants
```

During setup, choose:
- **Claude Subagents** - register selected assistants as `@slug`
- **Claude Skills** - register selected assistants as `/slug`
- **Manual Configuration** - choose skill or subagent per assistant

After registration, use them from Claude Code:

```text
@api-reviewer Review this authentication flow
/release-checklist prepare a release checklist for this branch
```

You can also message a registered assistant directly through CodeMie:

```bash
codemie assistants chat "assistant-id" "Review this API design"
```

### CodeMie Platform Skills in Claude

In addition to assistants, CodeMie platform skills can be installed directly as Claude Code slash commands.

```bash
# Browse and register CodeMie platform skills
codemie setup skills
```

During setup:
1. A disclaimer is shown — skills are installed **without tools or MCP servers**. If you need tools, create an assistant with the skill attached and use `codemie setup assistants` instead.
2. Choose storage scope: **Global** (available in all projects) or **Local** (project-scoped, overrides global).
3. Select which skills to register or unregister from your CodeMie account.

After registration, use them directly in Claude Code:

```text
/skill-name run the skill
```

Skills are automatically synced on every Claude agent startup, so the local SKILL.md files stay up to date with the latest content from the CodeMie platform.

> **Tip:** For skills that require MCP servers or tools, use `codemie setup assistants` instead.

### Manage skills.sh and EPAM Skills (`codemie skills`)

`codemie skills` is a SSO-gated wrapper around the upstream [skills.sh](https://skills.sh) CLI. It lets you discover, install, update, and remove agent skills from any compatible catalog while keeping CodeMie's authentication, telemetry, and EPAM-internal catalog support in one place.

```bash
# Discover skills (two-section results: EPAM Internal first, public skills.sh second)
codemie skills find pdf
codemie skills find pdf --json
codemie skills find pdf --limit 25

# Install / update / remove skills via the upstream skills CLI
codemie skills add anthropics/skills --skill pdf --agent claude-code -y
codemie skills update                      # update everything in the current scope
codemie skills remove pdf -y               # remove a specific skill

# List installed skills (use --global for user-scope)
codemie skills list
codemie skills list --global --json
```

Notes:

- **EPAM Internal catalog is opt-in.** Until your team configures the internal endpoint, `codemie skills find` shows the friendly placeholder for the internal section and returns public results from skills.sh. Enable the internal catalog by exporting `CODEMIE_SKILLS_SEARCH_URL` or by adding `skillsSearchUrl` to your CodeMie profile (`~/.codemie/codemie-cli.config.json`).
- **Authentication.** Every `codemie skills *` subcommand requires an active CodeMie SSO session. Run `codemie setup` or `codemie profile login` first.
- **Telemetry.** A single lifecycle event is recorded per invocation (`completed` or `failed`). The raw query string is never sent.
- **Pass-through.** `codemie skills find` (no query) hands off to the upstream `skills find` interactive prompt, so the existing UX still works while the two-section view becomes the default for direct queries.

### Claude Code Built-in Commands

When using Claude Code (`codemie-claude`), you get access to powerful built-in commands for project documentation:

**Project Documentation:**
```bash
# Generate AI-optimized docs (CLAUDE.md + guides). Can be added optional details after command as well
/codemie:codemie-init

# Generate project-specific subagents. Can be added optional details after command as well
/codemie:codemie-subagents
```

**Memory Management:**
```bash
# Capture important learnings
/memory-add

# Audit and update documentation
/memory-refresh
```

These commands analyze your actual codebase to create tailored documentation and specialized agents. See [Claude Plugin Documentation](src/agents/plugins/claude/plugin/README.md) for details.

### OpenCode Session Metrics

When using OpenCode, CodeMie automatically extracts and tracks session metrics:

**Manual Metrics Processing:**
```bash
# Process a specific OpenCode session
codemie opencode-metrics --session <session-id>

# Discover and process all recent sessions
codemie opencode-metrics --discover

# Verbose output with details
codemie opencode-metrics --discover --verbose
```

Metrics are automatically extracted at session end and synced to the analytics system. Use `codemie analytics` to view comprehensive usage statistics across all agents.

### Pi (`codemie-pi`)

Pi is an open-source coding agent harness ([`@earendil-works/pi-coding-agent`](https://www.npmjs.com/package/@earendil-works/pi-coding-agent)).

```bash
codemie install pi                            # also installs the required Pi packages
codemie-pi "Add retry logic to the HTTP client"
codemie-pi                                    # interactive session
codemie-pi --continue                         # continue the latest session
codemie-pi --resume <session-id>              # open a specific session
```

**What CodeMie configures for you:**

| What | How |
|---|---|
| **Managed agent dir** | `~/.pi/agent` is copied once to `<project>/.pi/codemie/agent`; Pi runs against the copy via `PI_CODING_AGENT_DIR`. Your skills, prompts, and extensions carry over — your Pi home is never modified. |
| **Live model catalogue** | `models.json` is regenerated each run with providers `codemie-proxy` (OpenAI-compatible) and `codemie-anthropic` (Claude). Model/provider come from your active profile. |
| **Required packages** | `pi-subagents`, `superpowers` — installed at setup. MCP uses Pi's built-in support (`mcp.json`, `/mcp`). Installs that still have the legacy `pi-mcp-adapter` keep built-in MCP disabled; remove it with `pi remove npm:pi-mcp-adapter` (and, for a project copy, `PI_CODING_AGENT_DIR=<project>/.pi/codemie/agent pi remove npm:pi-mcp-adapter`). |
| **Session analytics** | An injected extension records tokens, tools, and models per session and syncs at session end; visible in `codemie analytics`. |
| **Native sessions** | Bare `pi` runs (`~/.pi/agent/sessions`) are discovered by `codemie analytics --include-external always`. Oh-my-pi `omp` runs (`~/.omp/agent/sessions`) are discovered the same way but reported as a separate **Oh My Pi** agent (`--agent omp`). |

Providers: CodeMie SSO, Bearer Auth, LiteLLM.

### Antigravity CLI (`codemie-agy`)

Antigravity CLI (`agy`) is Google's terminal coding agent and the successor of Gemini CLI. It is a native binary, not an npm package.

```bash
codemie install agy                           # runs Google's native installer
codemie-agy                                   # interactive session
codemie-agy --task "Explain the auth flow"    # headless, maps to agy -p
codemie-agy -m claude-sonnet-4-6              # pick a model from the CodeMie catalog
```

agy's own flags (`--continue`, `--mode`, `--output-format`, …) pass through unchanged.

**What CodeMie configures for you:**

| What | How |
|---|---|
| **Install and updates** | `codemie install agy` runs Google's installer (`install.sh` on Linux/macOS → `~/.local/bin/agy`, `install.ps1` on Windows → `%LOCALAPPDATA%\agy\bin`) and always installs the latest version. agy updates itself (`agy update`), so `codemie update agy` names that command instead of updating it (as `~/.local/bin/agy update` when agy is not on PATH), and `codemie update` for all agents skips Gemini CLI. Any agy 1.x from 1.5.24 on is accepted; an older one does not start, and the message names `agy update`. |
| **Model routing** | CodeMie runs agy in its enterprise model gateway mode (OpenAI-compatible) through the CodeMie proxy, so any model in the CodeMie catalog works (Gemini, Claude, GPT). No Google sign-in is needed. The profile model is the default; the other catalog models are listed in `/model`. |
| **Session analytics** | A small agy plugin in `~/.gemini/config/plugins/codemie` calls `codemie hook` on SessionStart and Stop. CodeMie reads agy transcripts (`~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript_full.jsonl`) for metrics, conversation sync and `codemie analytics` cost. |
| **Skills and assistants** | `codemie setup skills --agent agy` and `codemie setup assistants --agent agy` write to `.agents/skills` (local) or `~/.agents/skills` (global). |
| **MCP** | agy reads `~/.gemini/config/mcp_config.json` and `<workspace>/.agents/mcp_config.json`. |

An organisation's MDM-managed agy admin settings override the environment variables CodeMie sets. For IDEs, use `codemie-agy-acp` — see [ACP Agent usage](#acp-agent-usage-in-ides-and-editors).

Providers: CodeMie SSO, Bearer Auth, LiteLLM, Azure OpenAI (automatic Chat/Responses routing).

## Claude Code Statusline

The CodeMie Statusline displays a `[⏺ CodeMie]` indicator, live budget usage, project name, git branch, model, context window percentage, and token counts at the bottom of every Claude Code session.

```bash
# Install (or update) the statusline
codemie install statusline

# Remove it
codemie uninstall statusline
```

Once installed, the statusline appears automatically in every claude session:

```
[⏺ CodeMie] | [my-project] $4.21/$50 (8%) | (main) | [claude-sonnet-4-5] | ctx:12% in:45.2k out:3.1k
```

The `[⏺ CodeMie]` segment appears only in sessions launched through CodeMie.

The script is deployed to `~/.claude/codemie-budget-status.js` and registered as a `statusLine` command in `~/.claude/settings.json`. Budget values are cached for 60 seconds to avoid redundant API calls.

**Updating an installed statusline.** The deployed script is a copy, so it does not change by itself when the CLI is upgraded. Every time you launch Claude Code through CodeMie (for example `codemie-claude`), the CLI compares `~/.claude/codemie-budget-status.js` with the bundle shipped in the installed CLI version and rewrites it when they differ, so the next managed launch after an upgrade picks up the new segment automatically. This refresh only rewrites the script: it never installs a statusline that is not there and never edits `~/.claude/settings.json`. A plain `claude` launch does not trigger it, and you can force an update at any time with `codemie install statusline`.

## Orca Plugin

The npm package bundles an [Orca](https://github.com/stablyai/orca) plugin, `codemie`, that shows CodeMie sessions, budgets, analytics and profiles inside Orca. Install it from the CLI:

```bash
codemie orca-plugin install   # install the bundled plugin into Orca
codemie orca-plugin update    # move an installed plugin to the bundled version
codemie orca-plugin status    # read-only: installed, up to date or not
```

A global CLI install or upgrade, including `codemie self-update`, automatically updates the bundled plugin in Orca. If Orca requires new permissions, the current plugin stays in place. Run `codemie orca-plugin update` to review those permissions. For a plugin installed from a separate checkout, use `codemie orca-plugin install` once to switch to the bundled source.

If the plugin is missing, CodeMie asks once whether to install it and grant the access listed by Orca. When npm has no terminal, the question waits for the next interactive `codemie` launch. A refusal applies across versions. You can still install manually. Set `CODEMIE_ORCA_PLUGIN_OFFER=0` or `CODEMIE_NO_PROMPTS=1` to suppress the question.

## Commands

The CodeMie CLI has a rich set of commands for managing agents, configuration, and more.

```bash
codemie setup            # Interactive configuration wizard
codemie list             # List all available agents
codemie install <name>   # Install an agent or add-on (e.g. statusline)
codemie uninstall <name> # Remove an agent or add-on
codemie update <agent>   # Update installed agents
codemie self-update      # Update CodeMie CLI itself
codemie profile          # Manage provider profiles
codemie models list      # List models available for the current provider
codemie analytics        # View usage analytics (sessions, tokens, costs, tools)
codemie analytics --open   # Self-contained HTML dashboard (7 views, cost, date range, light/dark, no server)
codemie analytics --export json  # Same priced report data as JSON (--export html | json | both)
codemie analytics view --input report.json  # Summary JSON, a session trace or HTML from an export
codemie workflow <cmd>   # Manage CI/CD workflows
codemie sdk <resource>   # Manage CodeMie platform assets (assistants, workflows, datasources, integrations, skills, users, hosted apps)
codemie skill <cmd>      # Manage skills for CodeMie agents (list, validate, reload)
codemie skills <cmd>     # Discover/install agent skills via skills.sh + EPAM catalog
codemie plugin <cmd>     # Manage native plugins (Anthropic format)
codemie orca-plugin <cmd> # Install and update the bundled Orca plugin (install, update, status)
codemie mcp add          # Add an MCP server to an agent config
codemie mcp-proxy <url>  # Stdio-to-HTTP MCP proxy with OAuth
codemie proxy <cmd>      # Manage the local CodeMie proxy and its integrations
codemie codebase ui      # Start and open Codebase Memory graph UI
codemie doctor           # Health check and diagnostics
```

### Analytics from an export file

`codemie analytics view` reads a file written by `codemie analytics --export json` and never opens an agent log, so it answers at once for any range the file covers. By default it prints a JSON summary (`codemie.analytics.summary/1`) with the report's totals, a day or week series, tools, models, projects, efficiency figures and the session list. `--session <id>` prints one session with its step trace instead, and `--export html -o <file>` writes the usual HTML report for the matching sessions. Filters are `--from`/`--to` (a UTC day or an ISO timestamp), `--last`, `--agent`, `--project` (the exact project path or its folder name, `/` and `\` alike) and `--branch` (the session's main branch); `--compare` adds the previous range of the same length, and `--redact` leaves out prompt text and absolute paths as in `codemie analytics --redact`. The series buckets are local calendar days (weeks beyond 35 days); the first and last bucket are cut to the range. Flags, errors and every field of both schemas: [View subcommand](docs/ANALYTICS-REPORT.md#view-subcommand).

```bash
codemie analytics view --input report.json --last 30d --compare
```

### Analytics for a separate Claude Code profile

If a command such as `claude-work` stores sessions in a separate config directory,
pass that same directory to analytics:

```bash
CLAUDE_CONFIG_DIR="$HOME/.claude-work" codemie analytics --include-external always --last 7d
```

Claude session discovery reads `<CLAUDE_CONFIG_DIR>/projects`. When the variable is unset
or empty, it uses `~/.claude/projects`. The selected directory replaces the default for
native Claude discovery; other Claude profile directories are not scanned automatically.
Existing CodeMie-tracked sessions and other agents are still included as usual.
Use an absolute path for scheduled jobs and set the variable in the job's environment;
an alias or function in your interactive shell does not configure the scheduler.

### Claude Code OTLP analytics

To turn analytics on for every Claude client — Claude Code, the VS Code Claude Code extension and Claude Desktop — run `codemie proxy connect --claude-otlp` (for Copilot Chat and Copilot CLI, `codemie proxy connect --copilot-otlp`); see [Analytics for every client of a vendor](docs/COMMANDS.md#analytics-for-every-client-of-a-vendor). The earlier per-client analytics flags are deprecated for these two (removal on 2026-12-31; see the deprecation table in [docs/PROXY-AND-ANALYTICS.md](docs/PROXY-AND-ANALYTICS.md#deprecated-and-removed-forms)); they keep working until then and print a notice.

Connect Claude Code's native hooks and OpenTelemetry output to CodeMie's analytics:

```bash
# Every Claude client (Claude Code, the VS Code extension, Claude Desktop), installed or not. Asks for confirmation first.
codemie proxy connect --claude-otlp

# Track every project (resets any project list)
codemie proxy connect --claude-otlp --scope user

# Track only the current project; run from its root (explicit opt-in)
codemie proxy connect --claude-otlp --scope project

# Unattended or CI run: skip the confirmation prompt
codemie proxy connect --claude-otlp --yes

# Optional: use the preview profile for this command only
codemie proxy connect --claude-otlp --scope project --profile preview
```

| Option | Description |
|---|---|
| `--scope user` | Track every project by clearing the project allowlist (default, also when `--scope` is omitted). |
| `--scope project` | Explicit opt-in: add the current project root to the allowlist and keep the other entries. Run once from each project to track. |
| `--yes` | Skip the confirmation prompt. Required when no interactive terminal is available; otherwise the command exits with an error before anything starts or is written. |
| `--include-personal-subscriptions` | Also send analytics from personal Claude subscriptions: for this repository (`--scope project`) or any repository (`--scope user`). Without it, `connect` asks. |
| `--profile <name>` | Use that CodeMie profile for this command without changing the active profile. |
| `--overwrite` | Discard an invalid project allowlist so setup can continue, and replace conflicting Claude Code settings; valid allowlists are not changed. |
| `--verbose` | Show detailed command output. |

Before the proxy starts or `~/.claude/settings.json` is written, `connect` asks once to enable analytics. Declining or cancelling (Ctrl+C) leaves the proxy and your existing allowlist untouched. Without `--scope`, a first connect tracks every project and an existing project list is kept; `--scope user` resets the list, and `--scope project --yes` adds the current project and keeps the other entries.

The authorization for personal Claude subscriptions can also be managed on its own; details in [Proxy and Analytics Commands](docs/PROXY-AND-ANALYTICS.md):

```bash
codemie proxy analytics consent grant [--all]   # authorize this repository, or any repository with --all
codemie proxy analytics consent revoke [--all]  # withdraw it
codemie proxy analytics consent list            # show what is authorized
codemie proxy analytics resend                  # send what was held before the consent was granted
```

Disconnect a project or remove the integration entirely:

```bash
# Stop tracking the current project
codemie proxy disconnect --claude-otlp --scope project

# Remove the Claude Code hooks, OTel environment variables and project allowlist,
# and the proxy route of Claude Desktop and the VS Code Claude Code extension
codemie proxy disconnect --claude-otlp
```

Turn collection off without uninstalling the hooks, or exclude one project (including under Global scope):

```bash
# Stop all analytics collection for every connected connector; hooks stay installed
codemie proxy analytics disable

# Exclude the current project for every connected connector, even when Global scope is enabled
codemie proxy analytics exclude

# Show the effective scope, the tracked/excluded projects and the consented folders
codemie proxy analytics status

# Show delivery health: unsent data, the next retry and the last dropped reason
codemie proxy doctor
```

`codemie proxy analytics status` and `codemie proxy doctor` list each queued session with its project, environment, last delivery and state ([docs/COMMANDS.md](docs/COMMANDS.md#per-session-lines)), and background sessions are reported to the destination `proxy connect` saves ([docs/PROXY-AND-ANALYTICS.md](docs/PROXY-AND-ANALYTICS.md#the-background-destination)). A team with no CodeMie backend gathers the same sessions with no login into a local folder and has the daily `codemie analytics sync` job deliver them as OTLP files ([docs/ANALYTICS-SYNC.md](docs/ANALYTICS-SYNC.md#the-local-folder)).

`disconnect` uninstalls the hooks and allowlist entirely; `analytics disable`/`exclude` turn collection off while keeping the hooks installed, so `analytics enable`/`include` turns it back on instantly.

`include`/`enable` undo `exclude`/`disable`; in Project scope `include` also adds the project to each connector's own tracked list. After they run, the command says whether the project is collected right now and, if not, which command to run (for example `connect --claude-otlp --scope project`). These controls cover the hook pipeline: the daily analytics collector and the session sync that `codemie-claude` runs through its own plugin hooks are separate and not affected. A "which command do I use?" table is in the Commands Documentation below.

For details, see [Commands Documentation](docs/COMMANDS.md#claude-code-otlp-analytics).

Without a connector filter these controls act on every connected connector (Claude Code, Copilot CLI, Copilot Chat); `--claude-otlp` limits them to Claude Code and `--copilot-otlp` to the two Copilot connectors (both may be given):

```bash
# Copilot CLI and VS Code Copilot Chat
codemie proxy analytics disable --copilot-otlp
codemie proxy analytics exclude --copilot-otlp
codemie proxy analytics status --copilot-otlp
```

Copilot preferences are stored separately (`~/.codemie/copilot-analytics.json`), so `connect`/`disconnect` never reset them. See [Commands Documentation](docs/COMMANDS.md#copilot-cli-and-copilot-chat-analytics--disable).

## Codebase Memory MCP

CodeMie can install and orchestrate `codebase-memory-mcp` with its graph visualization UI:

```bash
codemie install codebase-memory
codemie-code init codebase-memory
codemie codebase ui
```

Use `codemie codebase start|stop|status` to manage the UI process, or `codemie codebase open` to open the URL only.

## Connect clients via CodeMie Proxy

`codemie proxy connect` configures one or more clients to use the local CodeMie proxy over a single daemon. Pass one or more **target flags**:

```bash
codemie proxy connect --claude-desktop                       # Claude Desktop app (MCP servers)
codemie proxy connect --codex-desktop                        # Codex desktop app (~/.codex/config.toml)
codemie proxy connect --omp                                  # oh-my-pi: live CodeMie model catalog
codemie proxy connect --vscode                               # VS Code Copilot Chat models (BYOK)
codemie proxy connect --vscode-claude-code                   # VS Code Claude Code extension
codemie proxy connect --claude-desktop --vscode --insiders   # combine targets in one run
codemie proxy connect --claude-otlp                          # analytics for every Claude client
codemie proxy connect --copilot-otlp                         # analytics for every Copilot client
```

Flags are composable: a single run configures every target you pass, prints a per-target summary, and exits non-zero if any target fails. Run `codemie proxy connect` with no flags to list the available targets (it exits non-zero). Shared options: `--profile <name>`, `--overwrite` (replace client config CodeMie did not write), `--yes` (skip confirmation prompts), `--verbose`, and `--insiders` (VS Code targets only). A flag passed without a target it applies to prints a note that it has no effect. To replace a running proxy, use `codemie proxy restart` (`--profile <name>` for another profile).

`--claude-otlp` and `--copilot-otlp` turn CodeMie analytics on for every client of a vendor. `--claude-otlp` covers Claude Code, the VS Code Claude Code extension and Claude Desktop: it installs the Claude Code analytics for every Claude client in one connect. Claude Desktop and the VS Code Claude Code extension are routed through the proxy only when they are not configured yet (the extension when `claude auth status` reports no login and its VS Code settings hold no other route or key, Claude Desktop when it has no applied Claude-3p config and no first-party data directory); a client already configured is left as it is and a line says so (for Claude Desktop the line warns that its sessions are not in CodeMie analytics and names `codemie proxy connect --claude-desktop`). `--claude-desktop` and `--vscode-claude-code` always route their client and print that its model requests now go through the gateway, not the Claude login. `codemie proxy disconnect --claude-otlp` removes a route together with the analytics, and the client uses its Claude login again. `--copilot-otlp` covers Copilot Chat and Copilot CLI. A client whose application is not found is configured all the same and reads `<client>: configured (not installed yet — takes effect once installed)`, which does not fail the command; when VS Code is not installed, its Claude Code extension is skipped with a warning that its sessions aren't included in CodeMie analytics and instructions to install VS Code and run `codemie proxy connect --claude-otlp` to use the CodeMie proxy. With `--insiders`, install VS Code Insiders and keep `--insiders` in the command. This skipped target does not fail the command. Without `--scope`, a client already limited to named projects keeps its project list. Details: [docs/COMMANDS.md](docs/COMMANDS.md#analytics-for-every-client-of-a-vendor).

One daemon serves every connected client at the same time. `proxy connect` gives each client a key of its own — `codemie-proxy.<client>`, for example `codemie-proxy.claude-desktop` — and a request is labelled and handled as the client its key names. A client set up by an older CLI holds the shared key `codemie-proxy` and keeps working; `codemie proxy connect`, `codemie proxy start` and `codemie proxy restart` move such clients to their own keys and print which application to restart. After a reboot, start the daemon with `codemie proxy start`. After a downgrade to an older CLI — or while an older install stands beside this one and its hooks start its own daemon — a client that holds its own key gets an authentication error (`Invalid API key`), because an older daemon accepts the shared key only: run `codemie proxy connect` again with the CLI whose daemon runs.

Remove a target's configuration with `codemie proxy disconnect`:

```bash
codemie proxy disconnect --claude-desktop --vscode-claude-code
codemie proxy disconnect --codex-desktop
codemie proxy disconnect --omp
codemie proxy disconnect --vscode          # VS Code BYOK: removes the CodeMie provider, keeps your own models
codemie proxy disconnect --all             # everything `codemie proxy clients` shows as connected
codemie proxy disconnect --claude-otlp
codemie proxy disconnect --copilot-otlp
```

`--claude-desktop` removes the gateway settings and managed MCP servers from Claude Desktop's applied config (MCP servers you added yourself are kept). `--vscode-claude-code` removes the `ANTHROPIC_BASE_URL`/`ANTHROPIC_AUTH_TOKEN` entries and `claudeCode.disableLoginPrompt` from VS Code's `settings.json` (add `--insiders` for VS Code Insiders). Both leave a gateway or base URL that does not point at the local proxy untouched, and neither stops the proxy daemon — use `codemie proxy stop` for that. `--all` disconnects every connected target, continues past a failing one, reports each and exits non-zero if any failed; the daemon keeps running, and while it does the command names `codemie proxy stop`. Quit and reopen the app afterwards.

`--claude-otlp` and `--copilot-otlp` disconnect every client of the vendor, as the clients' own flags do together: `--claude-otlp` removes the Claude Code analytics and the CodeMie proxy route of Claude Desktop and the extension. A client with nothing to remove prints `<client>: nothing to disconnect.` and does not fail the command; the extension's route is removed from both VS Code and VS Code Insiders. With `--scope project` only the current project leaves the analytics project list — Claude Desktop and the extension stay connected.

If Claude Desktop cannot refresh an MCP sign-in, `codemie proxy reset-mcp-auth --claude-desktop` removes the saved MCP sign-ins (the `custom3pMcpOAuth` entry) from `config.json` in Claude Desktop's `Claude-3p` directory and leaves every other setting, the gateway config and the proxy daemon alone. It prints the names of the servers it cleared. After it runs:

> Fully quit Claude Desktop, start it again, then press Reconnect on each MCP server under Customize → Connectors.
> If the sign-ins come back, quit Claude Desktop, run this command again, then start Claude Desktop.

> **Removed:** the old subcommand aliases for Claude Desktop and VS Code now fail; use `codemie proxy connect --claude-desktop` and `codemie proxy connect --vscode`.

## Connect the Codex desktop app via CodeMie Proxy

Point the Codex desktop app — Codex as it ships inside the ChatGPT desktop app — at your CodeMie models:

```bash
codemie proxy connect --codex-desktop
```

Then **quit and reopen the app**; it reads its configuration at startup. macOS and Windows are supported.

The connector writes your user-level `~/.codex/config.toml`, preserving everything it does not own, and never touches `~/.codex/auth.json`. Switching models in the app's picker works — the proxy maps the app's model names onto CodeMie deployments. Undo it with `codemie proxy disconnect --codex-desktop`.

See [docs/COMMANDS.md](docs/COMMANDS.md) for the managed-block format, `--model`, `--overwrite`, and the backup and restore behaviour.

> The Codex desktop app and the `codemie-codex` CLI use different Codex homes by design, so settings and history differ between the two surfaces.

## Connect VS Code BYOK via CodeMie Proxy

Configure VS Code's chat language model provider from the active SSO-backed CodeMie profile:

```bash
codemie proxy connect --vscode
```

Use `--profile <name>` for a one-run profile override or `--insiders` for VS Code Insiders. The command writes that profile's model ID into `chatLanguageModels.json` and starts or reuses a transparent CodeMie proxy. The profile's project context is passed separately as `X-CodeMie-Project`.

No plaintext key or generated placeholder is written to that file. On first setup, press ⇧⌘P on macOS or Ctrl+Shift+P on Windows/Linux, run `Chat: Manage Language Models`, right-click **CodeMie Profile Model**, choose **Update API Key**, and enter the local key `codemie-proxy.vscode-byok`. VS Code keeps it in secret storage. Reload VS Code after configuration.

## Connect Claude Desktop via CodeMie Proxy

Use Claude Desktop 3P through CodeMie proxy routing to capture `claude-desktop` metrics and synced conversations. Cowork sessions also appear on the CLI Analytics tab — turns, tools, subagents, tokens and cost — under your user and the profile's CodeMie project.

### Prerequisites

- `codemie` installed
- a valid CodeMie SSO profile
- Claude Desktop 3P installed — macOS, Windows, or Linux (Linux requires Claude Desktop's Ubuntu/Debian beta)

### 1. Connect Claude Desktop

```bash
codemie proxy connect --claude-desktop
```

### 2. Restart Claude Desktop

Quit and reopen Claude Desktop after the proxy configuration is written.

### 3. Inspect and troubleshoot

```bash
codemie proxy status
codemie proxy doctor --verbose
codemie proxy restart [--profile <name>]   # restart, keeping port and key
codemie proxy stop
```

`codemie proxy status` prints facts only: state, URL, port, profile, project, the CLI version the daemon was started by and uptime, with the gateway key masked (`--show-key` shows it). When anything is wrong it adds one line, `Issues found — run: codemie proxy doctor`. `codemie proxy clients` lists every client and analytics connector; Claude Code, the VS Code Claude Code extension, Claude Desktop, Copilot Chat and Copilot CLI read `connected`, `not connected` with the command that connects them (`--claude-otlp` / `--copilot-otlp`), or `not found`. `codemie proxy doctor` names what is wrong — a client that points at another port or still holds the shared key, Claude Desktop not collecting, analytics data that was not stored — with the command that fixes it; `--verbose` adds Claude Desktop's directories and recent sessions. Cowork sessions need a CodeMie project for their folder (`no_project` otherwise) and follow `codemie proxy analytics disable` and `codemie proxy analytics exclude`; a session that ran while the proxy was stopped is sent once it runs again, up to 7 days back. Details: [docs/COMMANDS.md](docs/COMMANDS.md#claude-desktop-3p).

### Linux

Claude Desktop's Linux app is in beta: Ubuntu 22.04+ or Debian 12+, on x86_64 or arm64. Install it from Anthropic's apt repository first — that means registering their signing key and repo, not just `apt install`, so follow [Anthropic's Linux install guide](https://code.claude.com/docs/en/desktop-linux). Then connect exactly as on macOS and Windows:

```bash
codemie proxy connect --claude-desktop --verbose
```

`--verbose` prints the config path that was written, which is the fastest way to confirm where it landed.

**Where the config goes.** Claude Desktop is an Electron app, so its config root follows the XDG convention:

| Condition | Config library |
|---|---|
| `XDG_CONFIG_HOME` set to an absolute path | `$XDG_CONFIG_HOME/Claude-3p/configLibrary/` |
| otherwise (the common case) | `~/.config/Claude-3p/configLibrary/` |

An empty or relative `XDG_CONFIG_HOME` is ignored, per the XDG spec.

**Verify the write:**

```bash
echo "${XDG_CONFIG_HOME:-(unset)}"
ls -la ~/.config/Claude-3p/configLibrary/
cat ~/.config/Claude-3p/configLibrary/_meta.json   # appliedId names the active config
codemie proxy doctor --verbose
```

Claude Desktop reads its configuration **once at launch**, so fully quit and reopen the app — not just close the window.

**If the app is launched from a desktop launcher**, it may not inherit the `XDG_CONFIG_HOME` you have exported in your shell. When that happens the CLI writes to one path and the app reads another, and the connect silently appears to do nothing. Compare the path from `--verbose` against `~/.config/Claude-3p/`.

**Managed (MDM) settings.** If `/etc/claude-desktop/managed-settings.json` exists, `codemie proxy connect --claude-desktop` warns you: Claude Desktop applies a managed source in preference to local configuration. This is not automatically fatal — a policy that sets only `disableAutoUpdates` and `autoUpdaterEnforcementHours` leaves everything else local, so the write still applies. If routing really is ignored, ask your administrator to carry the gateway settings in the managed source rather than deleting the file, which is root-owned and typically redeployed by MDM.

**WSL is not supported.** WSL reports its platform as Linux, so the config is written on the WSL side where a Windows Claude Desktop will not look for it. Run `codemie proxy connect --claude-desktop` from Windows instead.

### If Claude Desktop was already using Anthropic subscription or another Gateway

1. Quit Claude Desktop.
2. Sign out or disconnect the previous Anthropic or Gateway provider setup in Claude Desktop.
3. Run `codemie proxy connect --claude-desktop`.
4. Reopen Claude Desktop.

CodeMie cannot safely log you out from Claude Desktop automatically. If the old provider still appears active, clear it in Claude Desktop first and then reconnect through CodeMie.



## Documentation

Comprehensive guides are available in the `docs/` directory:

- **[Configuration](docs/CONFIGURATION.md)** - Setup wizard, environment variables, multi-provider profiles, manual configuration
  - `CODEMIE_INSECURE=1` — disable SSL verification for self-signed certs or local dev environments (SSL is on by default)
- **[Commands](docs/COMMANDS.md)** - Complete command reference including analytics and workflow commands
- **[Shell Completions](docs/SHELL-COMPLETIONS.md)** - Tab completion for bash, zsh and fish
- **[Proxy and Analytics Commands](docs/PROXY-AND-ANALYTICS.md)** - Command groups, worked use cases (setup, diagnosis, scopes, consent, disconnect, team sync) and the deprecation table
- **[Analytics Report](docs/ANALYTICS-REPORT.md)** - HTML dashboard: all 8 views, filters, session drill-down, cost and efficiency metrics
- **[Agents](docs/AGENTS.md)** - Per-agent detail (built-in, Claude Code, Claude Code ACP, Antigravity CLI, Gemini, OpenCode; Pi and Kimi are documented in this README)
- **[Authentication](docs/AUTHENTICATION.md)** - SSO setup, token management, enterprise authentication
- **[Plugins](docs/PLUGINS.md)** - Reusable packages of skills, commands, agents, hooks, and MCP servers (`.claude-plugin/plugin.json` format)
- **[Skills](docs/SKILLS.md)** - Injecting custom knowledge into agents via markdown + YAML frontmatter
- **[Hooks](docs/HOOKS.md)** - Shell and LLM-based hooks at agent lifecycle points
- **[Examples](docs/EXAMPLES.md)** - Common workflows, multi-provider examples, CI/CD integration
- **[Configuration Architecture](docs/ARCHITECTURE-CONFIGURATION.md)** - How configuration flows through the system from CLI to proxy plugins
- **[Proxy Architecture](docs/ARCHITECTURE-PROXY.md)** - Proxy plugin system, MCP authorization flow
- **[Azure OpenAI Architecture](docs/ARCHITECTURE-AZURE-OPENAI.md)** - Wire and route selection, request field policy, deployment catalog, supported clients
- **[Claude Code Plugin](src/agents/plugins/claude/plugin/README.md)** - Built-in commands, hooks system, and plugin architecture

## Contributing

Contributions are welcome! Please read our [Contributing Guidelines](CONTRIBUTING.md) to get started.

## License

This project is licensed under the Apache-2.0 License.

## Links

- [GitHub Repository](https://github.com/codemie-ai/codemie-code)
- [Issue Tracker](https://github.com/codemie-ai/codemie-code/issues)
- [NPM Package](https://www.npmjs.com/package/@codemieai/code)
