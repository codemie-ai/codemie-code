# Examples

## Common Workflows

```bash
# Code review workflow
codemie-code "Review this PR for security issues and performance"

# Bug fixing
codemie-claude "Fix the authentication bug in src/auth.ts"

# Test generation
codemie-gemini "Generate comprehensive tests for the API endpoints"

# Documentation
codemie-code "Document the functions in utils/helpers.js"

# Refactoring
codemie-claude "Refactor this component to use React hooks"
```

## Configuration Examples

```bash
# View current configuration with sources
codemie config show

# Test connection
codemie config test

# Initialize project-specific overrides
codemie config init

# Temporary model override
codemie-claude --model claude-sonnet-4-6 "Explain this algorithm"
```

## Multi-Provider Workflow Examples

```bash
# Scenario: Developer with work and personal accounts

# Setup work profile with enterprise LiteLLM
codemie setup
# → Name: "work"
# → Provider: LiteLLM
# → URL: https://litellm.company.com
# → Model: claude-sonnet-4-6

# Setup personal profile with OpenAI
codemie setup
# → Name: "personal"
# → Provider: OpenAI
# → Model: gpt-4.1

# List profiles to verify
codemie profile
# ● work (litellm) - claude-sonnet-4-6
# ○ personal (openai) - gpt-4.1

# Use work profile during work hours
codemie-code "review company codebase"

# Switch to personal for side projects
codemie profile switch personal
codemie-code "help with my open source project"

# Or use specific profile without switching
codemie-claude --profile work "analyze security"
codemie-gemini --profile personal "generate tests"

# Update work profile when credentials rotate
codemie setup
# → Choose: Update existing profile
# → Select: work
# → Update credentials...
```

## Advanced Usage

```bash
# Pass custom arguments to agents (unknown options pass through)
codemie-gemini --temperature 0.1 --max-tokens 2000 "Generate clean code"
codemie-claude --context large "Review this code"

# Non-interactive mode with -p (useful for CI/CD)
codemie-claude -p "$(cat prompt.txt)" --max-turns 50
codemie-gemini -p "Generate tests for src/utils" --output json

# Health checks
codemie doctor                   # Full system check
codemie-code health             # Built-in agent check
codemie-claude health           # Claude agent check
codemie-agy health              # Antigravity CLI agent check
codemie-gemini health           # Gemini agent check (deprecated)
```

## Analytics Usage Examples

```bash
# Enable analytics and view status
codemie analytics enable
codemie analytics status

# View comprehensive statistics
codemie analytics show

# Filter by date range
codemie analytics show --from 2025-11-01 --to 2025-11-30

# Filter by specific agent
codemie analytics show --agent claude
codemie analytics show --agent gemini

# Filter by project
codemie analytics show --project /path/to/my-project

# Export to JSON for analysis
codemie analytics show --format json --output analytics-report.json

# View specific project with date range
codemie analytics show \
  --project /workspace/my-app \
  --from 2025-11-01 \
  --to 2025-11-30 \
  --agent claude
```

## CI/CD Integration Example

```bash
# GitHub Actions / GitLab CI workflow example
codemie-claude \
  --base-url "${CODEMIE_BASE_URL}" \
  --api-key "${CODEMIE_API_KEY}" \
  --model "${CODEMIE_MODEL:-claude-sonnet-4-6}" \
  --provider "litellm" \
  -p "$(cat /tmp/review-prompt.txt)" \
  --max-turns "${CODEMIE_MAX_TURNS:-50}" \
  --dangerously-skip-permissions \
  --allowedTools "Bash(*),Read(*),Curl(*)"

# Using profile for CI/CD
codemie-claude \
  --profile ci-litellm \
  -p "Review this PR for security issues" \
  --max-turns 30
```

## MCP Proxy Examples

```bash
# Register an OAuth-protected MCP server with Claude Code
claude mcp add my-server -- codemie-mcp-proxy "https://mcp-server.example.com/sse"

# With a custom OAuth client name
MCP_CLIENT_NAME="My Team Agent" claude mcp add team-tools -- codemie-mcp-proxy "https://tools.example.com/mcp"

# Enable debug logging for troubleshooting
# In .mcp.json:
# {
#   "mcpServers": {
#     "my-server": {
#       "type": "stdio",
#       "command": "codemie-mcp-proxy",
#       "args": ["https://mcp-server.example.com/sse"],
#       "env": {
#         "MCP_PROXY_DEBUG": "true",
#         "MCP_CLIENT_NAME": "Claude Code (my-server)"
#       }
#     }
#   }
# }

# View proxy logs
tail -f ~/.codemie/logs/mcp-proxy.log
```

## Workflow Installation Examples

```bash
# Install PR review workflow
codemie workflow install pr-review

# Interactive installation with customization
codemie workflow install --interactive

# List installed workflows
codemie workflow list --installed

# Uninstall a workflow
codemie workflow uninstall pr-review
```
