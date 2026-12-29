# Configuration

## Setup Wizard (Recommended)

Run the interactive setup wizard:

```bash
codemie setup
```

The wizard will:
- Guide you through provider selection
- Test your credentials via health endpoints
- Fetch available models in real-time
- Save configuration to `~/.codemie/codemie-cli.config.json`

**Multi-Provider Support**: If you already have profiles configured, the wizard will offer to:
- Add a new profile (prompts for unique name)
- Update an existing profile (select from list)
- Cancel without changes

This ensures you can configure multiple providers (work, personal, enterprise SSO) without losing existing configurations.

## Multi-Provider Profiles

CodeMie CLI supports multiple provider profiles, allowing you to:
- Configure different providers for different contexts (work, personal, etc.)
- Switch between profiles with a single command
- Keep all configurations without overwriting

### Creating Multiple Profiles

```bash
# First profile - work account with LiteLLM
codemie setup
# → Choose: Add a new profile
# → Name: "work-litellm"
# → Provider: LiteLLM
# → Configure credentials...

# Second profile - personal OpenAI account
codemie setup
# → Choose: Add a new profile
# → Name: "personal-openai"
# → Provider: OpenAI
# → Configure credentials...

# Third profile - enterprise SSO
codemie setup
# → Choose: Add a new profile
# → Name: "enterprise-sso"
# → Provider: CodeMie SSO
# → Authenticate via SSO...
```

### Using Profiles

```bash
# List all profiles (shows active profile with ●)
codemie profile
# Output:
# ● work-litellm (litellm) - claude-sonnet-4-6
# ○ personal-openai (openai) - gpt-4.1
# ○ enterprise-sso (ai-run-sso) - claude-sonnet-4-6

# Switch active profile
codemie profile switch personal-openai

# Use active profile (default behavior)
codemie-code "analyze this code"

# Override with specific profile for one command
codemie-claude --profile work-litellm "review PR"
codemie-agy --profile work-litellm --task "generate tests"

# Show profile details
codemie profile show work-litellm
```

### Profile Configuration File

Profiles are stored in `~/.codemie/codemie-cli.config.json`:

```json
{
  "version": 2,
  "activeProfile": "work-litellm",
  "profiles": {
    "work-litellm": {
      "name": "work-litellm",
      "provider": "litellm",
      "baseUrl": "https://litellm.company.com",
      "apiKey": "sk-***",
      "model": "claude-sonnet-4-6",
      "timeout": 300
    },
    "personal-openai": {
      "name": "personal-openai",
      "provider": "openai",
      "baseUrl": "https://api.openai.com/v1",
      "apiKey": "sk-***",
      "model": "gpt-4.1",
      "timeout": 300
    },
    "azure-openai": {
      "name": "azure-openai",
      "provider": "azure-openai",
      "baseUrl": "https://resource.openai.azure.com",
      "apiKey": "azure-key-***",
      "model": "gpt-5.6-luna-2026-07-09",
      "azureApiVersion": "2025-04-01-preview",
      "timeout": 300
    }
  }
}
```

**Legacy Configuration**: If you have an existing single-provider config, it will automatically migrate to a profile named "default" on first use.

## Supported Providers

- **ai-run-sso** - AI/Run CodeMie SSO (unified enterprise gateway)
- **openai** - OpenAI API
- **azure-openai** - Azure OpenAI for OpenAI-compatible clients
- **bedrock** - AWS Bedrock
- **litellm** - LiteLLM Proxy (universal gateway to 100+ providers)
- **ollama** - Ollama (local models)

### Azure and Protocol-Specific Agents

`azure-openai` supports Claude Code/ACP through the gateway's native Anthropic Messages route
(`<endpoint>/anthropic/v1/messages`) and only for `claude-*` / `anthropic.*` deployments. A
deployment that does not accept Anthropic Messages fails fast with a readable 400 (the gateway's
503 is converted); there is no fallback conversion. CodeMie does not infer native protocol support
from a deployment name before sending the request.
Gemini remains excluded from direct `azure-openai` metadata: the native Google route probe reached
the gateway host with the corrected `api-key` header but returned `404 Route is not found` for Gemini
and Anthropic deployment IDs. `codemie-codex` is supported directly through automatic
Chat/Responses negotiation: native same-wire routes are preferred, with a protocol bridge
available when the selected Azure route is absent.

Use an externally managed LiteLLM gateway when these agents need Azure-backed models. The
LiteLLM profile should expose the client-facing protocol and route to the Azure deployment.
CodeMie does not install or manage the LiteLLM process.

## Manual Configuration

### Environment Variables (Highest Priority)

Environment variables override config file values and are useful for CI/CD, Docker containers, and temporary overrides.

#### Core Configuration

| Variable | Description | Default | Example |
|----------|-------------|---------|---------|
| `CODEMIE_PROVIDER` | AI provider (ai-run-sso, litellm, openai, azure-openai, bedrock) | - | `litellm` |
| `CODEMIE_BASE_URL` | Base URL for API endpoint | - | `https://api.openai.com/v1` |
| `CODEMIE_API_KEY` | API key for authentication | - | `sk-...` |
| `CODEMIE_MODEL` | Model to use | - | `claude-sonnet-4-5-20250929` |
| `CODEMIE_TIMEOUT` | Request timeout in milliseconds | `300000` | `600000` |
| `CODEMIE_DEBUG` | Enable debug logging | `false` | `true` |
| `CODEMIE_INSECURE` | Disable TLS certificate verification for local/on-prem development only | `false` | `1` |
| `CODEMIE_NO_SYSTEM_PROXY` | Disable Windows system proxy/PAC discovery (explicit proxy variables still apply) | `false` | `1` |
| `HTTP_PROXY` / `HTTPS_PROXY` | Explicit outbound proxy; lowercase spellings are also supported | - | `http://proxy.example:8080` |
| `NO_PROXY` | Comma-separated proxy bypass list; lowercase `no_proxy` is merged | loopback | `.internal.example,10.0.0.0/8` |

#### Windows system proxy and PAC

On Windows, CodeMie uses Internet Settings for Node HTTP clients, global
`fetch()`, the local SSO proxy, SDK clients, and spawned agent tools. Routing is
resolved per request in this order:

1. Implicit loopback bypasses, `NO_PROXY`/`no_proxy`, and npm `noproxy`.
2. Explicit user `HTTP_PROXY`/`HTTPS_PROXY` values (uppercase or lowercase).
3. Windows `ProxyOverride` entries.
4. The configured PAC (`AutoConfigURL`), including ordered proxy failover and
   `DIRECT` fallback.
5. The static Windows `ProxyServer`, only when PAC retrieval or evaluation is
   unavailable.

The CLI reads per-user settings from HKCU by default. If the machine policy
`ProxySettingsPerUser=0` is set, it reads the corresponding HKLM Internet
Settings instead. Trailing IPv4 wildcards such as `10.*` and `192.168.*`,
`<local>`, domains, CIDR ranges, and loopback are supported. WPAD auto-detection
and binary per-connection settings are not currently supported.

In-process traffic evaluates PAC and bypass rules for every target. Tools and
SDKs that only understand proxy environment variables receive a best-effort
export: HTTP and HTTPS are resolved independently for their target, both case
variants are populated only when missing, and representable Windows bypasses
are merged into `NO_PROXY`/`no_proxy`. A single exported value cannot represent
host-dependent PAC decisions, so this export is target-specific.

TLS certificates are verified by default on direct and proxied connections.
Node.js uses its bundled CA list rather than the Windows certificate store, so
for enterprise TLS inspection point `NODE_EXTRA_CA_CERTS` at the corporate root
certificate (PEM). `CODEMIE_INSECURE=1` (or Node's own
`NODE_TLS_REJECT_UNAUTHORIZED=0`) disables verification; it is an explicit
escape hatch for controlled self-signed development environments and should not
be used as the permanent corporate configuration.

#### AI/Run SSO Configuration

| Variable | Description | Example |
|----------|-------------|---------|
| `CODEMIE_URL` | AI/Run platform URL | `https://ai.run` |
| `CODEMIE_AUTH_METHOD` | Authentication method (manual, sso) | `sso` |
| `CODEMIE_INTEGRATION_ID` | Integration ID for API access | `int_...` |
| `CODEMIE_INTEGRATION_ALIAS` | Integration alias | `my-integration` |

#### AWS Bedrock Configuration

| Variable | Description | Example |
|----------|-------------|---------|
| `AWS_REGION` | AWS region for Bedrock | `us-east-1` |
| `AWS_ACCESS_KEY_ID` | AWS access key | `AKIA...` |
| `AWS_SECRET_ACCESS_KEY` | AWS secret key | `...` |
| `AWS_PROFILE` | AWS profile name | `default` |
| `CLAUDE_CODE_USE_BEDROCK` | Enable Bedrock for Claude Code | `1` |

#### Azure OpenAI Configuration

| Variable | Description | Default | Example |
|----------|-------------|---------|---------|
| `CODEMIE_AZURE_OPENAI_BASE_URL` | Azure endpoint used for deployment discovery only; exported from the profile `baseUrl` and takes precedence over it there when set. Request routing always uses the profile `baseUrl` | profile `baseUrl` | `https://resource.openai.azure.com` |
| `CODEMIE_AZURE_OPENAI_API_VERSION` | Azure API version for deployment discovery and requests | `2025-04-01-preview` | `2025-04-01-preview` |
| `AZURE_OPENAI_API_VERSION` | Fallback for deployment discovery when `CODEMIE_AZURE_OPENAI_API_VERSION` and the profile `azureApiVersion` are unset | `2025-04-01-preview` | `2025-04-01-preview` |
| `CODEMIE_AZURE_OPENAI_API_MODE` | Azure transport selection (`auto`, `classic`, or `v1`) | `auto` | `auto` |

The deployment ID is stored in `model` / `CODEMIE_MODEL` using standard precedence: CLI `--model` > `CODEMIE_MODEL` > profile `model`.
The profile key `azureApiMode` (`auto`, `classic`, `v1`; default `auto`) maps to `CODEMIE_AZURE_OPENAI_API_MODE`; an invalid env value is ignored.
An explicit `--profile` protects `azureApiVersion` and `azureApiMode` from inherited environment variables.
`OPENAI_ORG_ID` is not supported for Azure OpenAI.

#### Analytics Configuration

| Variable | Description | Default | Example |
|----------|-------------|---------|---------|
| `CODEMIE_ANALYTICS_ENABLED` | Enable analytics collection | `false` | `true` or `1` |
| `CODEMIE_ANALYTICS_TARGET` | Storage target (local, remote, both) | `local` | `local` |
| `CODEMIE_ANALYTICS_PATH` | Custom local storage path | `~/.codemie/analytics` | `/custom/path` |
| `CODEMIE_ANALYTICS_ENDPOINT` | Remote analytics endpoint URL | - | `https://analytics.example.com` |

#### CLI Behavior

| Variable | Description | Default | Example |
|----------|-------------|---------|---------|
| `CODEMIE_AUTO_UPDATE` | Automatic CLI self-update behavior | `true` | `false` to prompt before updating |
| `CODEMIE_UPDATE_CHECK_INTERVAL` | Time between update checks (milliseconds) | `86400000` (24h) | `3600000` for 1 hour |

**Auto-Update Behavior:**
- `true` (default) - Silently auto-update CLI in background on startup
- `false` - Show update notification and prompt for confirmation

With either value, a hook process (`codemie hook`, `codemie sound`) performs no update check, runs pending migrations silently and shows no what's-new notice; the next interactive `codemie` run checks and updates.

After a silent auto-update installs, the command you ran restarts once on the updated install and then runs as usual. The restart is automatic: stdin, stdout and exit codes pass through, and the update check is not repeated in the restarted process.

- **Rate Limited**: Only checks once per interval (default: 24 hours)
  - First invocation: Checks npm registry (5s max timeout)
  - Subsequent invocations within interval: Instant (no network call)
- **Concurrent Safe**: File-based locking prevents multiple simultaneous updates
- Non-blocking: Update check failures won't prevent CLI from starting
- Cache location: `~/.codemie/.last-update-check`
- See `codemie self-update --help` for manual update options

#### Security & File Access

| Variable | Description | Example |
|----------|-------------|---------|
| `CODEMIE_ALLOWED_DIRS` | Comma-separated list of allowed directories | `/home/user/projects,/workspace` |
| `CODEMIE_IGNORE_PATTERNS` | Comma-separated patterns to ignore | `*.log,node_modules/**` |

#### Usage Examples

**Quick OpenAI setup:**
```bash
export CODEMIE_PROVIDER=openai
export CODEMIE_BASE_URL=https://api.openai.com/v1
export CODEMIE_API_KEY=sk-...
export CODEMIE_MODEL=gpt-4

codemie-code "Review my code"
```

**Using LiteLLM with custom endpoint:**
```bash
export CODEMIE_PROVIDER=litellm
export CODEMIE_BASE_URL=http://localhost:4000
export CODEMIE_MODEL=claude-sonnet-4-5-20250929

codemie-claude "Refactor this function"
```

**Enable analytics:**
```bash
export CODEMIE_ANALYTICS_ENABLED=true
export CODEMIE_ANALYTICS_TARGET=local

codemie analytics status
```

**AWS Bedrock configuration:**
```bash
export CODEMIE_PROVIDER=bedrock
export AWS_REGION=us-east-1
export AWS_PROFILE=default
export CLAUDE_CODE_USE_BEDROCK=1

codemie-claude "Generate tests"
```

**Temporary debug mode:**
```bash
CODEMIE_DEBUG=true codemie-code "Debug this issue"
```

#### Legacy Provider-Specific Variables

These are supported for backward compatibility:

```bash
# OpenAI-specific
export OPENAI_API_KEY="your-openai-key"
export OPENAI_BASE_URL="https://api.openai.com/v1"

# Gemini-specific
export GEMINI_API_KEY="your-gemini-key"
export GEMINI_MODEL="gemini-2.5-flash"
```

### Configuration File

Location: `~/.codemie/codemie-cli.config.json`

```json
{
  "provider": "litellm",
  "model": "claude-sonnet-4-6",
  "baseUrl": "https://litellm.codemie.example.com",
  "apiKey": "your-api-key",
  "timeout": 300
}
```

### Analytics privacy (prompt reduction)

One optional key controls whether analytics sends prompts and project details. It lives in the same file as your profiles, in two places:

| File | Scope |
|---|---|
| `~/.codemie/codemie-cli.config.json` | All projects |
| `<project>/.codemie/codemie-cli.config.json` | This project only (can be committed to share it with the team) |

```json
{
  "version": 2,
  "analytics": { "promptReduction": true }
}
```

- Reduction is on if **either** file has `true`; a project cannot switch it off while the global setting is on. `false`, a missing key or a missing file means off.
- A linked git worktree also follows its main checkout's project setting (on if either is on), whether the worktree is nested in the main checkout or beside it. The main checkout's file is read in place, so it does not need to be committed for worktrees to pick it up. A nested config follows too (`main/pkg/.codemie` applies in `worktree/pkg`), and a main-checkout config that cannot be read counts as on. `codemie setup` in a worktree shows the main checkout's state next to its own, as it applies to the folder setup runs in. The main checkout is found from the repository files, without running git, for ordinary repositories; submodule worktrees are resolved through the submodule's `core.worktree`. A submodule checked out inside a worktree (`wt/sub`) follows the same submodule in the main checkout (`main/sub`), but a further worktree made from `wt/sub` follows only `wt/sub`. A bare repository has no main checkout, so its worktrees follow the setting of the folder that holds it (`project/.codemie` for a bare clone in `project/.git`, or in `project/.bare` with a `project/.git` file pointing at it). The main checkout may also be impossible to find: a repository file cannot be read, git is missing or too slow for a submodule, a `--separate-git-dir` repository records no `core.worktree`, or no folder points at the bare repository. Then the worktree's prompts are hidden when any project on this machine was turned on with `codemie setup` (fail closed), and `codemie setup` in the worktree warns about it.
- A file that cannot be read counts as **on** (fail closed), with one warning in the log.
- A project file may hold only `version` and this key (no profiles). `codemie setup` writes `{"version": 2, "analytics": {...}}` when the project has no config yet, and deletes the file when turning the project off would leave nothing but `version`. An analytics-only file without `version` (written by unreleased builds) is still read, and re-running `codemie setup` with reduction left on adds `version: 2` to it. It does not change which profile is used.
- CLI 0.17.6 to 0.17.8 read the versioned project file; CLI 0.17.5 or earlier reject any project file without profiles. Teammates who share a committed file need 0.17.6 or later.
- `codemie setup` writes the key for you ("Analytics privacy" step). Any code that rewrites a project config must carry the `analytics` block over.

Two more files under `~/.codemie/` belong to this feature:

| File | Purpose |
|---|---|
| `analytics-reduction-projects.json` | Absolute paths of the projects that opted in. The background proxy and Claude Desktop (Cowork) use it, because they cannot see a project's config. |
| `analytics-event-key` | A random 32-byte key (mode 0600, created on first use) that keys the ids of reduced events, so they cannot be guessed from a prompt. Never logged or sent. |

See [PROXY-AND-ANALYTICS.md](PROXY-AND-ANALYTICS.md#hide-prompts-in-analytics-prompt-reduction) for what reduction sends and hides.

## Model Compatibility

AI/Run CodeMie CLI automatically validates model compatibility:

- **Claude**: Both Claude and GPT models
- **Antigravity CLI**: Any model in the CodeMie catalog (Gemini, Claude, GPT)
- **Gemini CLI** (deprecated, use Antigravity CLI): Gemini models only (gemini-2.5-flash, gemini-2.5-pro, gemini-1.5-pro, etc.)
- **CodeMie Native**: All supported models

When incompatible models are detected, AI/Run CodeMie CLI will:
1. Fetch available models from your provider's API
2. Filter to compatible models
3. Offer to switch automatically
