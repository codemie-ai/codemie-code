# External Integrations

## Service Overview

| Service | Purpose | Auth Method | Config Key |
|---------|---------|-------------|------------|
| LangChain | LLM abstractions & tool calling | N/A | Framework |
| OpenAI | GPT models | API Key | `OPENAI_API_KEY` |
| Anthropic Claude | Claude models | API Key | `ANTHROPIC_API_KEY` |
| Google Gemini | Gemini models | API Key | `GOOGLE_AI_API_KEY` |
| AWS Bedrock | Claude via AWS | AWS credential chain | `AWS_REGION` + AWS auth |
| Azure OpenAI | GPT via Azure | API Key + Endpoint | `AZURE_OPENAI_*` |
| LiteLLM | 100+ provider proxy | Provider-specific | `LITELLM_BASE_URL` |
| OpenCode | Open-source AI assistant | SSO/API Key | Via CodeMie proxy |
| Antigravity CLI (`agy`) | Google's coding agent, successor to Gemini CLI | SSO/API Key | Via CodeMie proxy (`AGY_LLM_GATEWAY_*`) |
| MCP Servers | Remote MCP tool servers | OAuth 2.0 (auto) | `codemie-mcp-proxy` |
| Enterprise SSO | Corporate auth | SAML/OAuth | `SSO_BASE_URL` |
| OTLP hook ingestion | Coding tool's own native hook/telemetry events → analytics pipeline | Via CodeMie proxy daemon | `codemie hook --agent <adapter-name>` |

---

## LangChain Integration

Use LangChain's `BaseChatModel` abstractions rather than raw HTTP calls; they provide streaming, tool calling, and retries out of the box. In the current codebase, LangChain is used for LLM-facing integrations such as prompt-driven hooks, not for a LangGraph state-machine agent runtime.

| Do | Don't |
|----|-------|
| `new ChatOpenAI({ apiKey, model })` | Custom HTTP client per provider |
| Stream via `llm.stream(messages)` | Buffer entire response before yield |

`file:src/providers/plugins/openai/openai.provider.ts:30-50`
`file:src/hooks/prompt-executor.ts:1-80`

---

## Provider Plugin Contract

Every provider implements `LLMProvider` from `src/providers/core/types.ts`:

```typescript
export interface LLMProvider {
  name: string;
  createChatModel(config: ProviderConfig): BaseChatModel;
  validateConfig(config: ProviderConfig): Promise<void>;
  getDefaultModel(): string;
  getSupportedModels(): string[];
}
```

`file:src/providers/core/types.ts:10-30`

Registered providers: OpenAI, Anthropic, AWS Bedrock, Azure OpenAI, LiteLLM, Enterprise SSO.

---

## Profile-Based Provider Selection

Profiles select the active provider at runtime. Priority: CLI args > env vars > project config > global config > defaults.

| Profile | Provider type | Key config |
|---------|--------------|------------|
| `default` | `openai` | `OPENAI_API_KEY`, model `gpt-4` |
| `work` | `sso` | `SSO_BASE_URL`, `workspace` |
| `aws` | `bedrock` | `AWS_REGION`, Bedrock model ARN |

Switch with `codemie profile use <name>`. `file:src/env/config-loader.ts:100-130`

---

## Authentication Patterns

### API Key (OpenAI / Anthropic / Gemini / Azure)

Read from environment variable; never hardcode. `file:src/providers/plugins/openai/openai.provider.ts`

### AWS Bedrock

Uses the standard AWS credential chain (env → profile → instance role). No custom auth code needed.

### Enterprise SSO

Credentials stored in `CredentialStore` with auto-refresh. Project list merges `applications` + `applicationsAdmin` (deduplicated, sorted alphabetically; auto-selected when only one). `file:src/providers/plugins/sso/sso.setup-steps.ts:93-106`

| Auth Type | Retry on failure? | Error class |
|-----------|------------------|-------------|
| API Key | No — throw `ConfigurationError` | `ConfigurationError` |
| SSO token expired | No — re-run `codemie setup` | `ConfigurationError` |
| AWS credentials missing | No | `ConfigurationError` |

---

## Error Handling & Retries

Classify errors before deciding to retry. `file:src/providers/core/retry-handler.ts:20-40`

| Error | HTTP Status | Action |
|-------|-------------|--------|
| Rate limit | 429 | Exponential backoff, retry |
| Auth error | 401 / 403 | No retry — throw `ConfigurationError` |
| Server error | 500–599 | Retry with backoff |
| Client error | 400–499 (not 429) | No retry |
| Timeout | — | Retry with longer timeout |

---

## LiteLLM Proxy

LiteLLM exposes an OpenAI-compatible API; use `ChatOpenAI` pointed at `baseURL`. `file:src/providers/plugins/litellm/litellm.provider.ts:20-40`

```typescript
const llm = new ChatOpenAI({
  apiKey: config.apiKey,
  model: config.model,
  configuration: { baseURL: config.baseUrl || 'http://localhost:4000' }
});
```

Supported via proxy: OpenAI, Anthropic, Gemini, Cohere, Azure, AWS, GCP, Ollama, custom OpenAI-compatible endpoints.

---

## OpenCode Integration

### Two Deployment Modes

| Mode | Package | Install | Use case |
|------|---------|---------|----------|
| Built-in (`codemie-code`) | `@codemieai/codemie-opencode` binary | Bundled — no install | Default experience |
| Standalone (`opencode`) | `@opencode/cli` npm (global) | `codemie install opencode` | Users who prefer standalone |

Both share: SSO/proxy routing, session analytics, model config injection.

### Config Injection

CodeMie injects model config via env vars before spawning OpenCode. One owner module,
`applyOpenCodeSessionConfig` in `src/agents/core/opencode-session-config.ts`, is called by both
`opencode.plugin.ts` (also `opencode-acp`) and `codemie-code.plugin.ts`, before their no-base-URL early returns:
- `OPENCODE_CONFIG_CONTENT` (primary) — inline JSON, always carrying `experimental.subagent_depth >= 2`
  (missing, invalid or < 2 becomes 2; a valid higher user value is kept). The user's inline config is the merge base.
- `OPENCODE_CONFIG` (fallback) — temp file (mode 0600) holding only the generated keys when the merged config
  exceeds `MAX_ENV_SIZE`; user inline keys and `experimental` stay inline.

The user's effective `experimental` is resolved read-only from their config layers
(`opencode-user-config.ts`). Layer order and replace/merge semantics live in one constants file,
`opencode-layering.ts`; the values were verified against a real OpenCode 2.2.5 build (`opencode debug config`
and a scripted nested-subagent run), see
`docs/superpowers/tasks/2026-12-02-epmcdme-16949-opencode-subagent-depth/gate0-findings.md`.
The depth key is `experimental.subagent_depth` on 2.x. A top-level `subagent_depth` is ignored by 2.x; on 1.18.2 it is
honored and the CLI-sent `experimental.subagent_depth` is tolerated and dropped, so it never overrides the user's value.
The guarantee covers user-config layers only: system-dir and macOS managed config outrank inline config.
Problems (malformed or oversized config, a raised depth) are reported as stderr notices (`opencode-notices.ts`),
never stdout. `print-config.ts` reads the combined view via `readEffectiveOpenCodeConfig`.

Follow-up: `buildOpenCodeConfig` (codemie-code) and the inline builder in `opencode.plugin.ts` are still two
builders; unify them under the owner module.

### Session Analytics Flow

1. OpenCode exits → grace period for file writes
2. `onSessionEnd` hook: selects the run's own sessions — the session id the launch named (`--session <ses_>`), plus every session created inside the run window `[startTime, nextRecordStart)` in the record's working directory (by realpath), a subagent's child sessions included (with no conversation and no user prompt of their own); a run launched as a continuation (`--continue` / `-c`) adds, of the older sessions (not a subagent's child) updated inside the window, the newest with a message inside it, else the newest updated; a record with no directory selects only the session it named. A fresh run with no session of its own selects nothing: nothing is flushed, the record still finalizes. There is no "newest anywhere" fallback. Each selected session is processed in turn — its deltas go to the record's JSONL, its turns to its own conversation
3. `SessionSyncer` reads JSONL → POSTs to `v1/metrics` API

`file:src/agents/plugins/opencode/opencode.plugin.ts:145-326`

### XDG Storage Paths

| Platform | Path |
|----------|------|
| Linux | `~/.local/share/opencode/storage/` |
| macOS | `~/Library/Application Support/opencode/storage/` |
| Windows | `%LOCALAPPDATA%\opencode\storage\` |

`file:src/agents/plugins/opencode/opencode.paths.ts`

### Key Session Types

`file:src/agents/plugins/opencode/opencode-message-types.ts` — defines `OpenCodeSession`, `OpenCodeMessage`, `OpenCodeTokens`.

### Session Adapter

`file:src/agents/plugins/opencode/opencode.session.ts:72-100` — `OpenCodeSessionAdapter` implements `discoverSessions`, `parseSessionFile`, `processSession` with retry logic for concurrent writes.

### Metrics Processor

`file:src/agents/plugins/opencode/session/processors/opencode.metrics-processor.ts` — priority 1; extracts tokens, duration, cost; hands its deltas to the shared `MetricsWriter`, which dedupes them by `recordId`, applies the run window and appends them to the JSONL.

---

## Antigravity CLI (`agy`) Integration

`codemie-agy` / `codemie-agy-acp` replace the deprecated `codemie-gemini` / `codemie-gemini-acp`, which run and install them in their place (`AgentMetadata.deprecation.replacedBy`, resolved by `resolveAgentReplacement` in `src/cli/commands/shared/` for `AgentCLI`, `codemie install` and `codemie update`; `codemie uninstall gemini` still removes Gemini CLI and only notes that agy stays; `codemie doctor` reports a retired agent as `info` without a version check; the launcher run, not the agent it runs, decides whether `-s` is CodeMie's silent flag, so Gemini's `-s` reaches agy, which refuses it; removal 2027-06-30). agy is a native binary: `npmPackage: null`, installed by Google's `install.sh` / `install.ps1` (no version pin; agy updates itself, so `codemie install agy <version>` is refused). For the same reason it sets `acceptsSupportedMajor` and `upgradeCommand: 'agy update'`, which the version notices, `codemie doctor` and `codemie update agy` name instead of `codemie install <agent> --supported` or an npm update. They read it through `resolveAgentUpgradeCommand(agent)`: `AgyPlugin.getUpgradeCommand()` names the installer's binary (`~/.local/bin/agy update`) when agy is not on PATH, because the launch falls back to that binary too. `codemie update` for all agents skips retired agents.

### Gateway Routing

agy runs in its enterprise model gateway mode, environment only (no Google sign-in): `AGY_LLM_GATEWAY_URL` (trailing `/v1` stripped; agy appends it), `AGY_LLM_GATEWAY_API_KEY` (Bearer), `AGY_LLM_GATEWAY_WIRE_PROTOCOL=openai` → `GET /v1/models`, `POST /v1/chat/completions` on the CodeMie proxy. Plain `http://` is accepted only for localhost. MDM-managed agy admin settings override these variables.

`file:src/agents/plugins/agy/agy.plugin.ts:85` (`configureAgyGateway`)

### Model List and Effort

- `AGY_LLM_GATEWAY_MODELS` replaces discovery; its first entry is the default in CLI and ACP (`agy acp` has no `--model`). Value: profile model, then the enabled catalog ids. `file:src/agents/plugins/agy/agy.models.ts:52`
- CLI mode also passes `--model <profile model>` unless argv starts with an agy subcommand. `file:src/agents/plugins/agy/agy.plugin.ts:108`
- agy changes effort only between ids that differ by a level suffix, so `/effort` is "not adjustable" for plain catalog ids. Each Gemini 4 id is listed as `-medium`, `-low`, `-high`; agy sends the base id with `reasoning_effort`. Other ids reach the gateway unchanged, so they get no variants (use `--effort` at launch). Transcripts name the variant; the reader maps it back to the catalog id. `file:src/agents/plugins/agy/agy.model-variants.ts`
- `--reasoning-effort` is a `cli-flag` mapping to agy's `--effort`, prepended because agy stops reading flags at the first prompt argument; a native `--effort` wins. `agy acp` has no `--effort`, so `agy-acp` declares no mapping. Every flag CodeMie does not define passes through to agy unchanged.
- Resume: `--resume`/`--conversation`/`-r` go through the ownership gate (`resolveResumeOwnership` → `resolveResumeSession` over agy records), and only `--resume` has a CodeMie session id rewritten to the conversation id (`AgentCLI`); `--continue`/`-c` names no conversation, so the conversations processor queues only turns whose prompt is in the record's run window (`agy-run-window.ts`), for every resume form including ACP `session/load`. agy 1.5.24 fires no SessionStart on a `--conversation` resume (seen in print mode), so such a launch gets no record and its Stop is deferred.
- Backend LiteLLM below v1.104.0 turns `reasoning_effort` for gemini-4 into a thinking budget → HTTP 400 "Thinking budget is not supported". agy always sends an effort for Gemini 4, so those models fail on such a backend.

### Hooks

A plugin in `~/.gemini/config/plugins/codemie` (loaded at startup, no `agy plugin install`): `plugin.json` and a **root-level** `hooks.json` (`hooks/hooks.json` is not read). Non-tool events are flat entries (`{"type":"command","command":"codemie hook","timeout":60}`, seconds); only tool events nest `matcher`/`hooks`. Events used: SessionStart, Stop. UserPromptSubmit does not fire and there is no SessionEnd. Payloads are camelCase (`conversationId`, `rootConversationId`, `transcriptPath`, `hookEventName`), so `codemie hook` runs the transformer before it checks the required fields; an event of a subagent (`rootConversationId` ≠ `conversationId`) becomes an unsupported event and is ignored.

`file:src/agents/plugins/agy/agy.hook-transformer.ts:48`, `file:src/agents/plugins/agy/agy.extension-installer.ts:16`

### Session Analytics

Transcript: `~/.gemini/antigravity-cli/brain/<conversationId>/.system_generated/logs/transcript_full.jsonl`, one step per line (`step_index`, `type` USER_INPUT / PLANNER_RESPONSE / GENERIC / …, `status`, `created_at` with second precision, `model`, token counts, `tool_calls`). Tool results are the GENERIC steps after a call, in call order (no call id). Undocumented format: parsed defensively. `file:src/agents/plugins/agy/session/agy-transcript.ts:139`

- Metrics: one delta per PLANNER_RESPONSE; run-window bounds floored to whole seconds. `file:src/agents/plugins/agy/session/processors/agy.metrics-processor.ts:32`
- Conversations: checkpoint `<conversationId>@<step_index>`; a trailing RUNNING model reply waits for the next pass. `file:src/agents/plugins/agy/session/processors/agy.conversations-processor.ts:63`
- Native analytics and cost: `agy` is in `NATIVE_AGENTS` (`native-loader.ts`); `readAgy` in `cost/usage-readers.ts`.

---

## MCP Server Integration

The MCP proxy bridges stdio JSON-RPC to streamable HTTP with automatic OAuth 2.0.

| Component | File | Purpose |
|-----------|------|---------|
| Stdio-HTTP Bridge | `src/mcp/stdio-http-bridge.ts` | JSON-RPC stdin ↔ HTTP |
| OAuth Provider | `src/mcp/auth/mcp-oauth-provider.ts` | Browser-based auth code flow |
| Callback Server | `src/mcp/auth/callback-server.ts` | Ephemeral localhost OAuth callback |
| MCP Auth Plugin | `src/providers/plugins/sso/proxy/plugins/mcp-auth.plugin.ts` | URL rewriting + SSRF protection |

**OAuth flow**: `401 → metadata → dynamic registration → browser auth → callback → token`

**SSO Proxy Plugin (priority 3) adds:**
- URL rewriting: `/mcp_auth?original=<url>` for initial connections; `/mcp_relay/<root_b64>/<relay_b64>/<path>` for relayed requests
- Replaces `client_name` in Dynamic Client Registration with `MCP_CLIENT_NAME`
- Rejects private/loopback origins (hostname + DNS) — SSRF protection
- Per-flow origin scoping to prevent cross-flow confusion

| Env Var | Default | Purpose |
|---------|---------|---------|
| `MCP_CLIENT_NAME` | `CodeMie CLI` | OAuth registration name |
| `MCP_PROXY_DEBUG` | unset | Verbose proxy logging |
| `CODEMIE_PROXY_PORT` | auto | Fixed proxy port |

---

## Codex Cost & Metrics

Codex uses two pipelines (same model as Claude). Cost computed server-side; CLI never sends `money_spent`.

**Pipeline A — CLI tool/lifecycle → `POST /v1/metrics`**
- Tool deltas: `file:src/agents/plugins/codex/session/processors/codex.metrics-processor.ts` (keyed by `call_id`): a call gives its delta once its output appears, as success, at its own line's time; a call without output is not counted
- Lifecycle: `file:src/agents/plugins/codex/codex.plugin.ts` (`onSessionStart`/`onSessionEnd`) → `processEvent` in `file:src/cli/commands/hook.ts:170-228`
- `status` hardcoded `'completed'`; end signal travels in `reason` field. Stranded sessions (a dead owner) → `reason: 'interrupted'`, sent with the native `session_id`.

**Pipeline B — LLM proxy traffic → `codemie_litellm_proxy_usage`**
- Traffic routed through `CODEMIE_BASE_URL` via `model_providers.codemie` block: `file:src/agents/plugins/codex/codex.plugin.ts:222-281`
- Headers injected per request: `file:src/providers/plugins/sso/proxy/plugins/header-injection.plugin.ts:30-83`
- Backend computes cost from `cost_config`; analytics joins pipelines by `session_id`.

**Session reconciliation** (every agent, every wrapper start): `reconcileOtherSessions` scans `~/.codemie/sessions/<uuid>.json` — a `stranded` record (`status: "active"` whose owner process `ownerPid` + `ownerStartedAt` is gone; no inactivity threshold) gets a synthetic `SessionEnd` (`reason: 'interrupted'`, `endTimeFromActivity`, the native `session_id`) with the final flush of its transcript, ending at its last recorded activity; an `undelivered` record (`completed` but still `{id}.json`) is delivered through the launch's own send path, same CodeMie host only; a `legacy` record (no `ownerPid`) idle > 72 h is finalized locally, nothing sent. A record is renamed `completed_*` only once delivered — the file name is the queue. ≤ 5 records per start, each attempt stopped 10 s after it starts and run under `{id}.reconcile.lock`; a record is dropped (marked `droppedAt` + `droppedReason`: `rejected by the server` for a JSON 400/409/422, `retry budget exhausted`, `retention expired`, or `local errors` for a finalize that failed locally five times) only after a counted failure once it has been failing for the retry window (24 h, `CODEMIE_DELIVERY_RETRY_WINDOW_MS`) with ≥ 3 real attempts — an outage never drops it earlier (`delivery-budget.ts`); the exit notice (`exit-notice.ts`) reports own pending data (not dropped before a date), earlier queued sessions (count + earliest date) and drops (agent, 8-char id, start, reason; ≤ 3 named; points to `codemie doctor`), and prints nothing when all data was delivered. The wrapper awaits the pass and finalizes its own record at exit within a 10 s budget; on a normal exit (`prompt_input_exit` / `logout`) of an agent whose `SessionEnd` runs as a `codemie hook` process, the hook only finalizes locally and this exit step sends the end metric, syncs and renames. `file:src/agents/core/session/stale-session-reconciliation.ts`

---

## Codex Model Resolution

Codex-desktop picks its model by a fixed precedence: **explicit `--model` flag > active profile `config.model` > recency-ranked default deployment**. The profile/undated picker name (e.g. `gpt-5.6-luna`) is resolved to its dated deployment via `resolveCodexDeployment`, never matched literally.

- **Connect-time** — `selectCodexModel(discovered, requested?, profileModel?)` writes the pinned model into `~/.codex/config.toml`. An explicit `--model` resolves-or-throws; otherwise the profile model is resolved and used, dropping to `discovered[0]` when it has no Codex equivalent. `file:src/cli/commands/proxy/connectors/codex-desktop.ts:182`
- **Request-time fallback** — the proxy normalizer's `resolveFallbackModel` substitutes the resolved profile model for an unmatched in-flight request, else the recency default. `file:src/providers/plugins/sso/proxy/plugins/codex-request-normalizer.plugin.ts:217`
- **Non-Codex profile models are ignored, never pinned.** An Anthropic/Sonnet profile model (e.g. `claude-sonnet-5`) is filtered by `isCodexServableDeployment` and resolves to `unresolved`, so it falls back to a Codex deployment rather than being written into a Codex request — and connect-time does **not** throw for it (only an explicit `--model` throws). `file:src/providers/plugins/sso/proxy/plugins/codex-model-resolver.ts:89`, `file:src/providers/plugins/sso/proxy/plugins/codex-model-resolver.ts:134`
- **Daemon lifecycle keys on the model.** `normalizeDaemonModel` feeds `daemonMatchesRequest`, so a changed profile model against an otherwise-matching live daemon **forces a restart** rather than reusing the stale one. `file:src/cli/commands/proxy/connect-orchestrator.ts:126`, `file:src/cli/commands/proxy/connect-orchestrator.ts:144`

The pure resolver in `codex-model-resolver.ts` is intentionally self-contained: the proxy must not depend on the Codex agent plugin.

---

## Claude Session Processing

`ConversationsProcessor` transforms raw JSONL transcript messages from a Claude Code session into conversation-log turns and syncs them to a per-session JSONL file. The processor is invoked on every `Stop` and `SessionEnd` hook event.

### Drain Loop

Claude Code's `Stop` hook fires only when the assistant responds. A burst of `!bash` commands with no assistant reply produces zero `Stop` events; without a drain loop those turns are lost before `SessionEnd` finalises the transcript. `processMessages` therefore iterates `transformMessages` in a bounded loop rather than calling it once per hook event.

| Invariant | Rule |
|---|---|
| Hard iteration cap | `Math.max(1, n + 1)`, `n` — the length of the conversation view (`conversationMessages`, else `messages`) — prevents unbounded loops if `transformMessages` regresses |
| Empty-history exit | Loop breaks immediately when `transformMessages` returns `history: []` |
| Advance guard | Loop breaks if `lastProcessedMessageUuid` and `currentHistoryIndex` are both unchanged from the previous iteration |

The main-transcript sync reads the conversation view `conversationMessages`: a line re-written with the same `uuid` after a compaction (`compact_boundary` between the copies) keeps its first copy, so it is not turned into a history entry again after the sync pointer; other duplicates keep their last copy, as in `messages`. `computeBaselinePointer` reads the same view. A CLI `claude` / `claude-acp` record takes the same start-time baseline as Desktop, judged by each line's timestamp rather than its position in the file, so a resumed or continued transcript sends only what follows the record's start, and a run takes no prompt or invocation from a line stamped before it; invocation counts are per run. The `SessionEnd` pass also counts the prompts typed after the last answered turn, as one prompts-only delta when no turn emits.

`file:src/agents/plugins/claude/session/processors/claude.conversations-processor.ts:119-177`

### Per-Iteration Sync Checkpoint

After each successful JSONL append, `SessionStore.saveSession()` persists the updated sync pointer to session metadata. A crash mid-drain cannot cause the next invocation to re-append already-written turns; the final `applyProcessingSyncUpdates` pass is idempotent for the same fields.

`file:src/agents/plugins/claude/session/processors/claude.conversations-processor.ts:217-239`

### Bash Passthrough Contract

Claude Code injects `!bash` commands as synthetic `type:'user'` messages. The processor must unwrap the command and filter all terminal-output messages so they do not consume turn slots.

| Raw transcript form | Handling |
|---|---|
| `<bash-input>cmd</bash-input>` | Unwrapped to `!cmd` by `extractCommand`; emits a `User` entry |
| `<bash-stdout>…` / `<bash-stderr>…` | Filtered by `isSystemMessage`; never consumes a turn slot |
| `<bash-input></bash-input>` (empty or whitespace) | Filtered; no bare `!` entry emitted |

`file:src/agents/plugins/claude/session/processors/claude.conversations-processor.ts:667-688`, `856-871`

---

## OTLP Hook-Event Ingestion (`OtlpAgentAdapter`)

A separate, agent-agnostic integration from the above: each coding tool that exposes its own native hook/telemetry surface (Claude Code today; e.g. a future Cursor integration) gets one `OtlpAgentAdapter` plugin (`src/agents/plugins/<name>/`) that turns those events into CodeMie analytics via `codemie hook --agent <adapter-name>` → proxy daemon spool → analytics API. The dispatch contract, how to add a new native event to an adapter, and how to wire up a new tool are **not** duplicated here — see `docs/ARCHITECTURE-OTLP-PLUGIN.md`. `claude-code-otlp` (`src/agents/plugins/claude-code-otlp/`) is the current reference implementation.

---

## skills.sh Wrapper (`codemie skills`)

Catalog-agnostic thin wrapper around the upstream `skills` npm CLI. Discovery, ranking, and source classification are out of scope for this CLI.

**Wrapper owns:**
- SSO auth gate before any subcommand
- Egress suppression (injects `DO_NOT_TRACK=1`, `DISABLE_TELEMETRY=1`, `CI=1`, shim blocks `add-skill.vercel.sh`)
- Best-effort agent auto-detection (`--agent claude-code` if `.claude/` present; `--agent cursor` if `.cursor/` present)
- Lifecycle events POSTed to `<api-base>/v1/skills/events` (`started` / `completed` / `failed`); fan-out per skill when `--skill` lists multiple

**Wrapper does not own:** catalog browsing, source trust labels, alias resolution, parsing upstream output.

| File | Purpose |
|------|---------|
| `src/cli/commands/skills/index.ts` | Entry point |
| `assets/skills-sh-egress-guard.cjs` | Telemetry shim |
| `src/cli/commands/skills/lib/run-skills-cli.ts` | Spawn helper |
| `src/cli/commands/skills/lib/require-auth.ts` | Auth gate |
| `src/cli/commands/skills/lib/skills-metrics.ts` | Event emitter |
| `src/cli/commands/skills/lib/error-classify.ts` | Error classifier |

---

## Configuration Validation

Validate provider config at startup; warn (not throw) on connectivity failures. `file:src/env/config-loader.ts:150-170`

| Check | Behavior |
|-------|----------|
| Missing API key | Throw `ConfigurationError` with env var name |
| Connectivity test fail | `logger.warn` only — don't block startup |

---

## Troubleshooting

| Symptom | Cause | Fix |
|---------|-------|-----|
| "Invalid API key" | Wrong/missing key | Check env var, regenerate |
| Rate limit errors | Too many requests | Add backoff, upgrade plan |
| SSO auth fails | Expired token | `codemie setup` to refresh |
| AWS auth fails | Missing credentials | Configure AWS CLI or set env vars |
| LiteLLM connection error | Proxy not running | `litellm --port 4000` |
| OpenCode not found | Not installed | `codemie install opencode` |
| OpenCode sessions not syncing | Metrics processing failed | `codemie opencode-metrics --discover --verbose` |
| Sessions stuck `status: active` | Hard kill skipped `onSessionEnd` | Finalized by the next wrapper start of any agent once the owner process is gone (`stale-session-reconciliation.ts`); a legacy record without `ownerPid` after 72 h idle |
| Codex `money_spent` is 0 | Backend `cost_config` missing model entry | Add model pricing in backend `cost_config` |

---

## References

- Provider plugins: `src/providers/plugins/`
- Provider core types: `src/providers/core/types.ts`
- OTLP hook-event adapters: `docs/ARCHITECTURE-OTLP-PLUGIN.md`
- OpenCode plugin: `src/agents/plugins/opencode/`
- Codex plugin: `src/agents/plugins/codex/`
- Claude plugin: `src/agents/plugins/claude/`
- MCP proxy: `src/mcp/`
- Session adapters: `src/agents/core/session/`
- Config loader: `src/env/config-loader.ts`
- Related guide: `.ai-run/guides/architecture/architecture.md`
