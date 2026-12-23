# Azure OpenAI Provider Architecture

**Scope**: the `azure-openai` provider and its shared modules (`src/providers/plugins/azure-openai/`), the proxy plugin that runs for it (`src/providers/plugins/sso/proxy/plugins/azure-openai.plugin.ts`) and the per-agent adjustments for Pi, OpenCode and agy.
**Status**: Living doc - update it when the routing, the field policy or the client matrix changes.

The provider lets an agent talk to an Azure-style OpenAI endpoint: Azure OpenAI, Foundry, or a gateway in front of them that publishes `/openai/deployments/<name>/...`, `/openai/v1/...` and, optionally, `/anthropic/v1/...`. The deployment name is the model.

For the proxy chain itself (priorities, interceptors, streaming) see [ARCHITECTURE-PROXY.md](ARCHITECTURE-PROXY.md#616-azure-openai-proxy-plugin). Configuration keys are in [CONFIGURATION.md](CONFIGURATION.md).

---

## 1. Why a proxy is involved

A client speaks one wire (Chat Completions, Responses or Anthropic Messages); an endpoint offers a deployment on some of them, under different URL shapes and with different field rules. The proxy resolves the difference per request so that no profile entry per deployment is needed. `BaseAgentAdapter.shouldUseProxy` starts the proxy for `azure-openai` like it does for SSO and JWT profiles. Child agents receive the standard `CODEMIE_API_KEY=proxy-handled` placeholder while the proxy builds the upstream authentication directly from the profile (`api-key` header, or `Authorization: Bearer` for JWT profiles; `x-api-key` on the Anthropic route). CodeMie attribution headers (`X-CodeMie-*`, `x-litellm-session-id`), cookies and CodeMie session sync are disabled for `azure-openai`.

```
agent --(Chat | Responses | Anthropic Messages)--> local proxy
        [18] azure-openai : wire + transport choice, bridge, field policy, upstream URL, auth, Anthropic route
                          --> endpoint
```

The plugin returns a no-op interceptor unless `config.provider === 'azure-openai'`.

## 2. Configuration

| Profile key | Environment variable | Meaning |
|---|---|---|
| `baseUrl` | `CODEMIE_AZURE_OPENAI_BASE_URL` (mirror of `baseUrl`; read only by deployment discovery) | Endpoint root; a path prefix is kept |
| `model` | `CODEMIE_MODEL` | Azure deployment name |
| `azureApiVersion` | `CODEMIE_AZURE_OPENAI_API_VERSION` | `api-version` of classic routes (`DEFAULT_AZURE_API_VERSION` in `azure-openai-routing.ts`) |
| `azureApiMode` | `CODEMIE_AZURE_OPENAI_API_MODE` | `auto` (default), `classic` or `v1` |

**Model resolution** (`ConfigLoader`, `src/utils/config.ts`) follows standard precedence: CLI `--model` > `CODEMIE_MODEL` > profile `model`. An explicit `--profile` protects `azureApiVersion` and `azureApiMode` from inherited environment variables.

## 3. Wire and route selection

The harness wire is read from the request path (`detectAzureHarnessWire`): `chat/completions` -> Chat, `responses` -> Responses. Anthropic Messages is recognised by `isAzureAnthropicRequest`: `/v1/messages` and `/v1/messages/count_tokens` always, `/v1/models` only when the client sent `anthropic-version`.

**OpenAI wires.** Route candidates are tried in this order (`getAzureRouteCandidates`; `azureApiMode` filters by transport):

| Harness wire | 1 | 2 | 3 |
|---|---|---|---|
| Chat | Chat, classic | Chat, v1 | Responses, v1 (bridged) |
| Responses | Responses, v1 | Chat, v1 (bridged) | Chat, classic (bridged) |

The next candidate is used only when the response identifies an unavailable operation or route (status 400/404/405/422/501/503 together with a matching body). A missing deployment or model is not such an error and is returned as is. When the wire differs from the harness wire, the protocol plugin converts the request, the response and the SSE stream; a field that cannot be represented gives a structured `400` with code `AZURE_PROTOCOL_BRIDGE_UNSUPPORTED` instead of being dropped silently.

**Anthropic wire.** The routing plugin sends the request to `<endpoint root>/anthropic/v1/...` with `x-api-key` (or Bearer). The wire is decided by the path, not by a client list, so any client that speaks Anthropic Messages is handled the same way. When the deployment is not an Anthropic one, the gateway answers `503 Anthropic messages not supported`; the plugin turns it into a final `400` in Anthropic error format that names the deployment and says that a `claude-*` deployment or another client is needed. A translating gateway such as LiteLLM is not supported. Without this, Claude Code reports a misleading "issue with the selected model".

## 4. Field policy

`applyAzureOpenAIWirePolicy` (`azure-openai-sanitizer.ts`) runs in the Azure proxy plugin after the final route is known and again after every route or token retry.

- **Classic Chat** sends an allowlist only (`CLASSIC_CHAT_FIELDS`). Fields such as `store`, `prompt_cache_key`, `thinking`, `cache_control`, `reasoningSummary` and `verbosity` are removed. `v1` Chat and `v1` Responses have their own broader allowlists.
- Every removal is logged as a WARN with the deployment name; allowlisted scalar values are shown (for example `reasoning_effort=high`), others as `<string>`, `<object>`, `<array:N>`, and the scalar members of a dropped `thinking`, `thinking_config`, `reasoning` or `output_config` are previewed.
- `reasoning_effort` is kept. If the upstream rejects exactly that parameter with a 400, the request is retried once without it, with a visible log entry.
- A `tool_choice` string other than `none`, `auto`, `required` becomes `auto` (Copilot CLI sends `validated`, which gateways reject).
- Because `AzureOpenAIProxyPlugin` runs at priority 18 (after per-agent normalizers at 14 and `RequestSanitizerPlugin` at 15), it owns the final wire shape and upstream auth without Azure-specific branches in shared proxy plugins.

Diagnostics set on the request context are listed in `azure-diagnostics.ts` (`AZURE_DIAGNOSTIC_KEYS`) and shown by the proxy log.

## 5. Deployment catalog and descriptor

`fetchAzureDeploymentModels` (`azure-deployment-catalog.ts`) lists deployments through the provider's model proxy (`AzureOpenAIModelProxy.fetchDeploymentInfos()` cascades `/openai/deployments` -> `/openai/v1/models` -> `/openai/models`, returning `[]` on 404/405/501 so manual entry works while surfacing auth/network errors); the selected deployment is always present in the list, and a failed listing falls back to it with a debug log.

`extractAzureDeploymentDescriptor` reads optional metadata that a gateway may publish in the listing: protocol flags (`responses_api` and similar), `limits` (`context_window`, `max_completion_tokens`), pricing, capability flags and `input_attachment_types`. Missing fields stay unknown; they are never turned into "unsupported" or into a synthetic limit. A plain Azure data-plane listing carries only capability flags, so on it the descriptor is mostly empty.

Two consumers use the descriptor for Pi and OpenCode (azure branches only, the other providers are unchanged):

- **Output limit** (`azure-output-limits.ts`). The clients' own heuristics match ids case-sensitively and answer 4096 for unknown models, which is below what a reasoning model spends on thinking, so answers were cut. The limit is now: a known client value (raised to the published `max_completion_tokens` if that is larger); otherwise the published value; otherwise a case-insensitive family guess (DeepSeek 65536, GLM 131072, Qwen/Kimi/Moonshot/MiniMax 65536, Nemotron 32768, Llama/Mistral 8192); otherwise 32768.
- **Input modalities.** `input_attachment_types` containing `image/*` (or any type) gives `text` + `image`; an empty list gives `text`; no field leaves it unknown. Pi (`input`) and OpenCode (`attachment`, `modalities.input`) read it.

agy gets `azure-openai` in `supportedProviders`; its model list comes from the same catalog.

## 6. Client support

Verified live against one gateway (about 100 cells; "reply received" plus, for the later matrix, a check of the captured gateway traffic). `S1` text, `S3` tool use, `S4` streaming, `S5` reasoning, `S6` image, `S7` unknown deployment.

| Client | Wire | Notes and limits |
|---|---|---|
| `codemie-code` | Chat | S1-S7 pass on GPT deployments (S6 on Gemini: see section 7). Always sends `reasoning_effort: medium`; `--reasoning-effort` is ignored by the client |
| `codemie-opencode` (+ACP) | Chat | Needs a current `opencode` build; honours `--reasoning-effort` |
| `codemie-pi` | Chat | Always sends `medium` |
| `codemie-codex` (+ACP) | Responses | Works for OpenAI deployments only: the launcher replaces any other deployment with the first compatible one and prints that to stderr; a matrix run counts the substitution as a failure. The Responses -> Chat bridge for non-OpenAI models is covered by unit tests only |
| `codemie-claude` (+ACP) | Anthropic Messages | `claude-*` / `anthropic.*` deployments only; others get the fast `400` of section 3 |
| `codemie-copilot` | Chat | Effort only through the native `--effort`; an image only through `--attachment` (the `view` tool does not send it); `reasoning` on Responses was tried and gave no gain |
| `codemie-kimi` (+ACP) | Chat | `thinking` and `prompt_cache_key` are removed by the classic Chat policy |
| `codemie-agy` (+ACP) | Chat | `--effort` is rejected for GPT deployments by the client |
| `codemie-openwiki` | Chat | Transport verified; the printed answer is not reliable for assertions |
| `codemie-gemini` | - | In the current version it starts agy (deprecated alias); there is no native Gemini route |

## 7. Known limits

- **Gemini and images after a tool call.** A user message with an image that follows a tool result gets a `400` ("Requests ending with a model turn are not supported") from the model backend. An image without a preceding tool call works. The proxy does not rewrite message history.
- **Responses and `input_image` on GPT Luna deployments** returned `500` on the tested gateway, also without any agent in between; Chat Completions with the same image works. Codex image tasks are therefore not usable there.
- **Output-limit families** are a heuristic. A gateway that publishes `max_completion_tokens` is always preferred.
- Opus deployments and very long contexts were not exercised.

## 8. Tests

Unit tests live beside the code: `src/providers/plugins/azure-openai/__tests__/`, `src/providers/plugins/sso/proxy/plugins/__tests__/azure-openai-{protocol,routing}.plugin.test.ts`, `src/providers/plugins/sso/proxy/plugins/__tests__/azure-openai-proxy-isolation.test.ts`, `src/utils/__tests__/config-azure.test.ts`, plus the Pi, OpenCode and agy model tests. They cover the candidate order and fallback rule, the bridge, the field policy and its logging, the Anthropic route and the fast `400`, proxy isolation (no CodeMie headers/cookies/sync), setup/discovery cascade, model precedence, output limits and modalities.
