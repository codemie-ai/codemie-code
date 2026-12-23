# CodeMie Proxy Architecture

**Version**: 2.0
**Date**: 2026-09-10
**Status**: Production

Command usage, worked use cases and deprecated forms: [Proxy and Analytics Commands](PROXY-AND-ANALYTICS.md).

---

## Table of Contents

1. [Executive Summary](#1-executive-summary)
2. [Architecture Overview](#2-architecture-overview)
3. [Core Components](#3-core-components)
4. [Plugin System](#4-plugin-system)
5. [Data Flow](#5-data-flow)
6. [Plugin Implementations](#6-plugin-implementations)
7. [Quality Attributes](#7-quality-attributes)
8. [Design Patterns](#8-design-patterns)
9. [Deployment & Operations](#9-deployment--operations)
10. [Future Extensions](#10-future-extensions)

---

## 1. Executive Summary

### 1.1 Purpose

The CodeMie Proxy is a **plugin-based HTTP streaming proxy** that sits between AI coding agents and their target API endpoints. It enables:

- **SSO / JWT Authentication**: Automatic cookie or bearer-token injection for enterprise auth
- **Local Gateway Auth**: Static bearer key validation for daemon-mode clients (e.g. Claude Desktop, VS Code BYOK)
- **MCP Authorization**: OAuth proxy for remote MCP servers with SSRF protection
- **Request Normalization & Sanitization**: Per-agent body fixes (Claude thinking params, Kimi token caps, Codex model mapping, encrypted reasoning-state replay/retry, VS Code user-id constraints)
- **Header Management**: CodeMie-specific header injection for traceability
- **Observability**: Detailed logging and metrics collection
- **Session Sync**: Background sync of session metrics _and_ conversations to the CodeMie API
- **Desktop Telemetry**: Local Claude Desktop 3P transcript discovery and conversation sync when daemon mode is enabled
- **VS Code BYOK**: Profile-configured OpenAI-compatible custom endpoints with transparent forwarding
- **Self-Healing Daemon**: Background watcher that detects a dead/unhealthy proxy and restarts it in-process on the same pinned port
- **Extensibility**: Plugin architecture for future features

### 1.2 Key Design Principles

- ✅ **KISS (Keep It Simple)**: Core does ONE thing - forwards HTTP with streaming
- ✅ **SOLID**: Single Responsibility, Open/Closed via plugins, Dependency Injection
- ✅ **Zero Buffering**: True HTTP streaming with no body buffering (buffering is an opt-in exception for a few auth/reasoning-state hooks, see §6.1 and §6.8)
- ✅ **Plugin-Based**: Core is stable, features added via plugins
- ✅ **Fail-Safe**: Plugin failures don't break proxy flow

---

## 2. Architecture Overview

### 2.1 High-Level Architecture

```
┌─────────────────────────────────────────────────────────────────┐
│                         AI Coding Agent                         │
│           (claude, codex, agy, gemini, kimi, vscode-byok, ...)  │
└────────────────────────────┬────────────────────────────────────┘
                             │ HTTP Request
                             ▼
┌─────────────────────────────────────────────────────────────────┐
│                       CodeMie Proxy                             │
│                                                                 │
│  ┌────────────────────────────────────────────────────────────┐ │
│  │               Plugin System (Priority-Based)               │ │
│  │                                                            │ │
│  │  [3]   MCP Auth               → MCP OAuth proxy & URL rewrite│
│  │  [5]   Endpoint Blocker       → block unwanted endpoints early│
│  │  [7]   Gateway Key            → validate local daemon bearer key│
│  │  [10]  Auth Injection         → Inject cookies / bearer token│
│  │  [14]  Claude/Kimi/Codex Normalizers → per-agent body fixes │
│  │  [15]  Request Sanitizer      → strip unsupported reasoning params│
│  │  [16]  Codex/Copilot Encrypted-Content Sanitizers → reasoning replay retry│
│  │  [17]  VS Code Request Normalizer → constrain user identifiers│
│  │  [18]  Azure OpenAI Proxy     → wire/transport, bridge, URL + auth│
│  │  [20]  Header Injection       → Add X-CodeMie headers      │
│  │  [50]  Logging                → Log requests/responses     │
│  │  [100] SSO Session Sync       → Background metrics + conversation sync│
│  └────────────────────────────────────────────────────────────┘ │
│                                                                 │
│  ┌────────────────────────────────────────────────────────────┐ │
│  │                  HTTP Streaming Core                       │ │
│  │  • Build context                                           │ │
│  │  • /health, /healthz liveness probe (pre-auth, pre-hooks)  │ │
│  │  • Run handleRequest hooks (full-bypass, e.g. MCP relay)    │ │
│  │  • Run onRequest hooks                                     │ │
│  │  • Forward to upstream (no buffering)                      │ │
│  │  • Run onUpstreamResponse hooks (optional buffered retry)   │ │
│  │  • Run onResponseHeaders hooks                              │ │
│  │  • Stream response chunks (with optional transform)        │ │
│  │  • Run onResponseComplete hooks                            │ │
│  └────────────────────────────────────────────────────────────┘ │
└────────────────────────────┬────────────────────────────────────┘
                             │ HTTP Request (modified)
                             ▼
┌─────────────────────────────────────────────────────────────────┐
│                    Target API Endpoint                          │
│           (OpenAI, Anthropic, CodeMie SSO, LiteLLM, etc.)       │
└─────────────────────────────────────────────────────────────────┘
```

### 2.2 Layered Architecture

```
┌─────────────────────────────────────────────────────────────────┐
│  Layer 1: Entry Point (CodeMieProxy class)                      │
│  • HTTP server management                                       │
│  • Port binding and error handling                              │
│  • Top-level error handler                                      │
└─────────────────────────────────────────────────────────────────┘
                             ▼
┌─────────────────────────────────────────────────────────────────┐
│  Layer 2: Plugin Management (PluginRegistry)                    │
│  • Plugin registration and initialization                       │
│  • Priority-based sorting                                       │
│  • Lifecycle management (enable/disable)                        │
└─────────────────────────────────────────────────────────────────┘
                             ▼
┌─────────────────────────────────────────────────────────────────┐
│  Layer 3: Request Handling                                      │
│  • Context building                                             │
│  • Hook orchestration (onRequest, onResponseHeaders, etc.)      │
│  • Error handling with plugin hooks                             │
└─────────────────────────────────────────────────────────────────┘
                             ▼
┌─────────────────────────────────────────────────────────────────┐
│  Layer 4: HTTP Forwarding (ProxyHTTPClient)                     │
│  • Upstream connection management                               │
│  • True HTTP streaming (no buffering)                           │
│  • SSL/TLS handling                                              │
└─────────────────────────────────────────────────────────────────┘
```

---

## 3. Core Components

> All proxy source lives under `src/providers/plugins/sso/proxy/` (proxy core + plugins are shipped as part of the `sso` provider plugin, not a standalone top-level module).

### 3.1 CodeMieProxy

**Location**: `src/providers/plugins/sso/proxy/sso.proxy.ts`

**Responsibilities**:

- HTTP server lifecycle (start/stop)
- Request routing to plugins
- Error handling and recovery
- Port management (dynamic allocation, or pinned-port EADDRINUSE retry for daemon restarts)
- `/health` and `/healthz` liveness probe, answered before authentication and before any plugin hook

**Key Operations**:

- Initialize plugins and start server
- Graceful shutdown with plugin cleanup (force-drains keep-alive sockets before closing, so a persistent client like Claude Desktop can't hang an in-process restart)
- Main request handler (`handleRequest`)
- Streaming response handler (`streamResponse`)

**Configuration Parameters** (`ProxyConfig`, `src/providers/plugins/sso/proxy/proxy-types.ts`):

- Target API URL (upstream endpoint), host/port (0 = dynamic allocation), `pinnedPort` (retry same port on EADDRINUSE instead of falling back to random)
- Client type (agent identifier), timeout duration
- Profile name, provider, model, integration ID
- Session ID, CLI version
- `authMethod` (`'sso' | 'jwt'`), `jwtToken`
- `repository` / `branch` / `project` (header injection), `gatewayKey` (local daemon auth)
- `syncApiUrl` / `syncCodeMieUrl` (session sync target and credential lookup, independent of the main upstream)
- poll and inactivity timeouts of the Desktop telemetry runtime (10 s poll, 5 min idle), which every daemon starts (§6.12.3). The runtime owns its records (`ownerPid` / `ownerStartedAt` = the daemon process) and:
  - ends a session at its last activity (the later of the in-memory and the saved `lastSeenActivityAt`, else `lastDiscoveredAt`, else `startTime`), never at the moment it is finalized; reasons: `desktop-inactive-timeout` (5 min idle), `desktop-daemon-stop` (daemon stop), `desktop-daemon-restart` (the start-up scan);
  - at start, scans its client's `<id>.json` records without blocking the start: an `active` record whose owning daemon is gone is finalized `desktop-daemon-restart` and delivered; an ownerless (legacy) `active` record idle longer than 72 h is closed locally, nothing sent; an undelivered `completed` record with an owner (also one a CLI start closed locally as `desktop-daemon-gone`, flushed first) is delivered. A record of another CodeMie host (its `codemieUrl`) is never delivered by this daemon: an active one of a gone daemon is closed locally as `desktop-daemon-gone` and left for a daemon of that host, a completed one is left as it is;
  - delivers a finalized record (sync, then the end metric) and renames its set `completed_*` only once delivered; a failed delivery is logged and the record stays `<id>.json`; a counted failure (a JSON 4xx other than 401/403/400/409/422, or a JSON 401/403 whose message is the backend's "Access denied" (a permission denial, not an expiry: the backend answers an expired session with 401 "Authentication failed"). A plain 403 still counts as a rejection of the credentials, because no real gateway 403 was captured to tell it from an expiry; a permanent one then waits until the evidence retention ends, or a 2xx without success) spends a real attempt, and the record is renamed unsent and marked `droppedAt` with a `droppedReason` (`rejected by the server` for a JSON 400/409/422, `retry budget exhausted`, `retention expired`; `local errors` is the CLI's, for a finalize that failed locally five times) only once it has been failing for the retry window (24 h, `CODEMIE_DELIVERY_RETRY_WINDOW_MS`) with at least 3 real attempts; an attempt is made only with stored cookies and the analytics auth not marked invalid (otherwise nothing is sent and the record waits for a re-login); an attempt is given back when the server rejects the credentials (a 401 or an SSO login page; this also marks the auth invalid) or answers a permission denial (a 403: it marks nothing invalid and outranks every other failure the attempt met), when no server served it (no connection, a timeout or reset after the send, a 5xx, a 429, or a 4xx whose body is not JSON), when the exit deadline cuts it, or when it fails locally without a request; so an outage never drops a record unsent, hanging requests included, until the evidence retention (`CODEMIE_EVIDENCE_RECORD_IDLE_DAYS`, 90 days by default) ends; an answer of a failing server can follow a request the application already served — a gateway's 502 or 504 is the known case, and every other 5xx and a 429 are given back alike — so its re-send can repeat an end metric; ownerless records are never re-delivered;
  - reopens a `completed` record when its conversation gets new activity: under the record's reconcile lock (waited up to 30 s, else retried at the next poll) the `completed_*` set moves back to its live names (a `completed_*` metrics or conversation file left beside a live `<id>.json` is merged in front of the live lines), the end and delivery state is cleared (`droppedAt` included) and the resumed stretch gets its own end metric: its start is the activity seen when the record reopened (`stretchStartTime`) and its duration runs from there, so the earlier stretch and the idle gap are not reported again (when the earlier stretch's end metric never left, `stretchStartTime` is kept and the next end metric covers that stretch, the gap and the resumed one); the record keeps its `startTime`;
  - follows a folder switch: a changed transcript path or working directory replaces `correlation.agentSessionFile` / `workingDirectory`, with `gitBranch`, `repository` and `project` detected from the new folder (the start metric and earlier deltas keep the old folder's);
  - never stops on one session: a failed poll, session, start metric or finalization is logged and retried at the next poll; the start metric is not re-sent;
  - while Claude Desktop is not connected takes no new session, builds no session index and never lists the session store, and finishes what it was collecting: with no gateway in Desktop's config (after `proxy disconnect --claude-desktop`) it keeps following the sessions it tracks until they are quiet, so they end at their real last activity; with Desktop pointed at another gateway it does not follow them — that gateway serves the session, and another CodeMie proxy collects it under its own record; a record it finalized, or handled in a pass, whose delivery did not complete is re-delivered by id every 10 min, at most 5 a pass; whenever none was waiting, the first pass comes no sooner than 10 min after the first such record was left. A daemon that did not finish its stop leaves its records to the first connected poll.

### 3.2 PluginRegistry

**Location**: `src/providers/plugins/sso/proxy/plugins/registry.ts`

**Responsibilities**:

- Plugin registration and storage
- Dependency resolution
- Priority-based sorting (0-1000)
- Lifecycle hook invocation

**Key Operations**:

- Register plugins at startup
- Initialize plugins with context (`getPluginRegistry()` / `resetPluginRegistry()`)
- Enable/disable plugins at runtime
- Retrieve plugin configurations

**Plugin Priority Levels** (current, see §6 for the full plugin list):

- **0-3**: MCP protocol handling (MCP Auth: 3)
- **4-10**: Endpoint blocking, gateway/local auth, and upstream authentication (Endpoint Blocker: 5, Gateway Key: 7, Auth Injection: 10)
- **11-19**: Per-agent request normalization and sanitization (Claude/Kimi/Codex Normalizers: 14, Request Sanitizer: 15, Codex/Copilot Encrypted-Content Sanitizers: 16, VS Code Request Normalizer: 17) and Azure OpenAI wire negotiation, bridging, and routing (Azure OpenAI Proxy: 18; active only for the `azure-openai` provider)
- **20-50**: Header manipulation and observability (Header Injection: 20, Logging: 50)
- **100**: Session sync (SSO Session Sync: 100)

Note: priorities 14-17 do request-_body_ normalization/sanitization, not header work — despite falling inside what an older version of this doc called the "header manipulation" band. Priority bands are a loose grouping, not a hard contract; always check the actual `priority` field and registration comments in `plugins/index.ts` before assuming a band's purpose.

### 3.3 ProxyHTTPClient

**Location**: `src/providers/plugins/sso/proxy/proxy-http-client.ts`

**Responsibilities**:

- HTTP/HTTPS forwarding with streaming
- Connection pooling
- Timeout management
- SSL/TLS certificate handling

**Features**:

- Zero buffering (streams directly)
- Async iteration over response chunks
- Custom SSL/TLS options (self-signed certs; `rejectUnauthorized: false` by default)
- Configurable timeouts
- `readResponseBody()` helper used by plugins that need to buffer-and-retry (see `onUpstreamResponse` in §4.1)

### 3.4 ProxyContext

**Location**: `src/providers/plugins/sso/proxy/proxy-types.ts`

**Purpose**: Shared state across all plugin hooks for a single request

**Context Attributes**:

- **Identity**: Request ID, Session ID, Agent name (`agentName`)
- **Traceability**: Profile, Provider, Model
- **Request Details**: Method, URL, Headers, Body (`Buffer`, to preserve byte integrity for multi-byte UTF-8)
- **Timing**: Request start time
- **Upstream**: Target URL
- **Extensibility**: Metadata dictionary for plugin-specific data (also used for the `blocked` / `blockedResponseBody` short-circuit, and `gatewayKeyValidated` flag)

---

## 4. Plugin System

### 4.1 Plugin Architecture

**Design Pattern**: Chain of Responsibility + Observer

**Plugin Interface** (`ProxyPlugin`, `src/providers/plugins/sso/proxy/plugins/types.ts`):

- **Metadata**: ID, name, version, priority, dependencies
- **Factory Method**: `createInterceptor()` — creates interceptor instance with context
- **Lifecycle Hooks**: Install, uninstall, enable, disable

**Interceptor Interface** (`ProxyInterceptor`):

- **Proxy Lifecycle**: `onProxyStart`, `onProxyStop`
- **Full Request Bypass**: `handleRequest` — optional hook checked in priority order _before_ the standard pipeline; if a plugin returns `true`, it has fully handled the request (response written) and the entire onRequest → forward → onResponseHeaders → stream → onResponseComplete pipeline is skipped. Used for traffic that doesn't go to the configured `targetApiUrl` at all (e.g. MCP Auth's `/mcp_auth` and `/mcp_relay/...` routes to arbitrary MCP servers). The handling plugin owns all security guarantees (SSRF checks etc.) for its own traffic.
- **Request Lifecycle**: `onRequest`, `onUpstreamResponse`, `onResponseHeaders`, `onResponseChunk`, `onResponseStreamEnd`, `onResponseComplete`, `onError`

`onResponseChunk` may return `null` to hold a chunk back. `onResponseStreamEnd(context)` runs once the upstream stream has ended — also when it fails mid-stream — and before the downstream ends: an interceptor returns the bytes it still holds and the proxy writes them to the client, in priority order. It is skipped when the client has already disconnected. The routing header injector (`routing-header-injector.plugin.ts`) uses both: it holds the unfinished last line of a chunk until the first whole `data:` line of the stream, so a `message_start` event cut by a chunk boundary still gets the upstream's `x-litellm-*` / `x-codemie-routing-*` fields; a stream that carries a `content-encoding` is not held or rewritten. For a non-streaming JSON answer it decompresses a `br`, `gzip` or `deflate` body (up to 16 MiB), adds the fields and sends it on uncompressed; a body it cannot decode passes as received.

`onUpstreamResponse(context, upstreamResponse, tools)` runs immediately after the upstream call and before header/streaming hooks. `tools` gives a plugin `readBody()` (buffer the full response), `retry()` (re-issue the same request, e.g. after stripping now-rejected state), and `fromBuffer()` (turn a buffered `Buffer` back into a stream-shaped `IncomingMessage`). Only the Copilot encrypted-content sanitizer uses this hook (see §6.8) — the Codex one instead watches `onResponseChunk` and flips a permanent `onRequest`-time flag; see §6.8 for why these two plugins differ.

**`handleRequest` is not limited to non-upstream traffic.** In addition to MCP Auth's full off-upstream relay (§6.1) and the Endpoint Blocker's local answers (§6.2), the Gateway Key Plugin (§6.3) also implements `handleRequest` — it runs _before_ `onRequest`, validating the local daemon bearer key and returning `true` with a 401 body on failure, or `false` to let the same upstream-bound request continue into the normal `onRequest` pipeline. So `handleRequest` is used both for "this traffic never reaches `targetApiUrl`" (MCP Auth) and "reject this upstream-bound request early, before auth injection" (Gateway Key) — check each plugin's own hook rather than assuming from the hook name alone.

### 4.2 Plugin Lifecycle

```
┌──────────────────────────────────────────────────────────────┐
│  Application Startup                                         │
│  ├─ Import: src/providers/plugins/sso/proxy/plugins/index.ts │
│  ├─ Auto-register: registerCorePlugins()                     │
│  └─ Plugins registered in PluginRegistry                     │
└──────────────────────────────────────────────────────────────┘
                         │
                         ▼
┌──────────────────────────────────────────────────────────────┐
│  Proxy Start (per session)                                   │
│  ├─ CodeMieProxy.start() called                              │
│  ├─ Build PluginContext (config, credentials, profileConfig) │
│  ├─ PluginRegistry.initialize(context)                       │
│  │   ├─ Filter enabled plugins (createInterceptor may throw  │
│  │   │   ConfigurationError to opt itself out silently)      │
│  │   ├─ Sort by priority                                     │
│  │   ├─ Call createInterceptor() for each                    │
│  │   └─ Return sorted interceptor list                       │
│  ├─ Bind server (dynamic port, or pinned-port EADDRINUSE retry)│
│  └─ Call onProxyStart() on all interceptors, then resolve     │
│      (only once the final bound port is known)                │
└──────────────────────────────────────────────────────────────┘
                         │
                         ▼
┌──────────────────────────────────────────────────────────────┐
│  Request Handling (per request)                              │
│  ├─ /health, /healthz short-circuit (no context, no hooks)   │
│  ├─ Build ProxyContext                                       │
│  ├─ handleRequest() hooks (full bypass, priority order)      │
│  ├─ onRequest() hooks (all interceptors, early-exit if blocked)│
│  ├─ Forward to upstream                                      │
│  ├─ onUpstreamResponse() hooks (optional buffer/retry)        │
│  ├─ onResponseHeaders() hooks                                │
│  ├─ Stream response with onResponseChunk() hooks             │
│  ├─ onResponseStreamEnd() hooks (bytes still held)           │
│  └─ onResponseComplete() hooks                               │
└──────────────────────────────────────────────────────────────┘
                         │
                         ▼
┌──────────────────────────────────────────────────────────────┐
│  Proxy Stop (per session)                                    │
│  ├─ CodeMieProxy.stop() called                               │
│  ├─ Call onProxyStop() on all interceptors                   │
│  └─ Cleanup resources                                         │
└──────────────────────────────────────────────────────────────┘
```

### 4.3 Plugin Registration Pattern

**Auto-Registration**:

- Plugins register themselves on module import via `registerCorePlugins()`, called at the bottom of `plugins/index.ts`
- Any consumer that imports `plugins/index.ts` (the proxy core itself, or `bin/proxy-daemon.ts`) triggers registration as a side effect

**Opt-Out via createInterceptor()**:

- A plugin opts itself out for a given session by throwing `ConfigurationError` from `createInterceptor()` (e.g. SSO Session Sync throws if there's no session ID, credentials aren't SSO, or sync is disabled by config/env var) rather than through a separate enable/disable flag

### 4.4 Error Handling

**Fail-Safe Design**: Plugin errors don't break proxy flow

**Error Handling Strategy**:

- Try-catch wrapper around all plugin hooks (`runHook()` in `sso.proxy.ts`)
- Errors logged for debugging
- Execution continues with remaining interceptors
- Graceful degradation ensures proxy availability
- Exception: `handleRequest` hook errors are routed through the normal error pipeline (`onError` interceptors run) instead of being swallowed, since a full-bypass plugin failing usually means the request truly cannot be served

**Benefits**:

- One misbehaving plugin doesn't crash the proxy
- Full error context captured in logs
- System remains operational under failure conditions

---

## 5. Data Flow

### 5.1 Request Flow (Successful)

```
Client → Proxy → Upstream → Proxy → Client

Detailed Flow:
1. Agent sends HTTP request to localhost:PORT

2. Proxy receives request
   ├─ Short-circuit /health, /healthz (before context/auth/hooks)
   ├─ Build ProxyContext (requestId, sessionId, agentName, headers, body)
   ├─ Run handleRequest() hooks in priority order — a plugin here can either
   │   fully handle the request (MCPAuthPlugin relaying to an MCP server,
   │   short-circuiting the rest of this flow entirely), answer it locally
   │   (EndpointBlockerPlugin, before the gateway key check) or reject it early
   │   (GatewayKeyPlugin returning a 401 before auth injection runs); any
   │   plugin returning false here falls through to onRequest() below
   ├─ Run onRequest() hooks (priority order), e.g.:
   │   ├─ AuthInjectionPlugin: inject the resolved SSO credential (cookies / bearer token)
   │   ├─ Claude/Kimi/Codex request normalizers: fix up model-specific body fields
   │   ├─ RequestSanitizerPlugin: strip unsupported reasoning params
   │   ├─ Codex/Copilot encrypted-content sanitizers: forward reasoning state as-is
   │   ├─ VsCodeRequestNormalizerPlugin: constrain user identifiers
   │   ├─ HeaderInjectionPlugin: add X-CodeMie headers
   │   └─ LoggingPlugin: log request
   ├─ Check context.metadata.blocked — if set by any onRequest hook, respond
   │   immediately (200 + configured body) without contacting upstream
   ├─ Build target URL (targetApiUrl + request path)
   └─ Forward to upstream via ProxyHTTPClient

3. Upstream responds
   ├─ Run onUpstreamResponse() hooks — most plugins pass the stream through
   │   untouched; the encrypted-content sanitizers may buffer, detect a
   │   reasoning-replay rejection, strip the offending state, and retry here
   ├─ Receive response headers
   ├─ Run onResponseHeaders() hooks
   │   └─ LoggingPlugin: Log response headers
   └─ Start streaming response body

4. Stream response chunks
   ├─ For each chunk from upstream:
   │   ├─ Run onResponseChunk() hooks (optional transform; null holds the chunk back)
   │   └─ Write chunk to client immediately
   ├─ Run onResponseStreamEnd() hooks (write the bytes an interceptor still holds)
   └─ End stream

5. Response complete
   ├─ Run onResponseComplete() hooks
   │   ├─ LoggingPlugin: Log final stats
   │   └─ SSOSessionSyncPlugin: No-op (runs on timer)
   └─ Close connection
```

### 5.2 Error Flow

```
Client → Proxy → Error → Proxy → Client

Error Handling:
1. Error occurs (network, timeout, upstream error, or a handleRequest hook throwing)

2. Proxy catches error
   ├─ Check if client disconnected (abort error)
   │   └─ If yes: Log and exit silently
   ├─ Build minimal ProxyContext
   ├─ Run onError() hooks on all interceptors
   │   └─ LoggingPlugin: Log error details
   ├─ Normalize error (NetworkError, TimeoutError, etc.)
   └─ Send JSON error response to client

3. Client receives structured error with:
   - Error type and message
   - HTTP status code
   - Request ID
   - Timestamp
```

### 5.3 Streaming Flow (Zero Buffering)

```
Upstream Response → Proxy → Client (no intermediate buffering)

Streaming Strategy:
- Upstream is Node.js stream (IncomingMessage)
- Async iteration over chunks
- Optional transformation via plugin hooks
- Immediate write to client (no accumulation)
- Constant memory footprint
- Downstream disconnect is detected mid-stream and iteration stops early

Benefits:
- ~90% less memory usage (no buffering)
- Constant memory regardless of response size
- True streaming for SSE and long responses
- Real-time data delivery

Exceptions (deliberate, narrow buffering):
- MCP Auth buffers small JSON auth-metadata responses to rewrite embedded URLs (§6.1)
- Codex/Copilot encrypted-content sanitizers buffer a response only after detecting a
  reasoning-state replay rejection, to retry with state stripped (§6.8)
```

---

## 6. Plugin Implementations

All plugin files below live under `src/providers/plugins/sso/proxy/plugins/`. Registration order and priority comments are the source of truth in `plugins/index.ts`.

### 6.1 MCP Auth Plugin

**Priority**: 3 (runs before all other plugins)
**File**: `mcp-auth.plugin.ts`

**Purpose**: Proxy MCP OAuth authorization flows through the CodeMie proxy so that all auth traffic is routed centrally and `client_name` can be overridden via the `MCP_CLIENT_NAME` environment variable.

#### 6.1.1 URL Scheme

The plugin intercepts two URL patterns via its `handleRequest` hook (full bypass of the standard pipeline):

| Route       | Pattern                                    | Purpose                                     |
| ----------- | ------------------------------------------ | ------------------------------------------- |
| **Initial** | `/mcp_auth?original=<url>`                 | First MCP connection — starts an OAuth flow |
| **Relay**   | `/mcp_relay/<root_b64>/<relay_b64>/<path>` | Subsequent requests routed through proxy    |

- `root_b64`: Base64url-encoded root MCP server origin (for per-flow isolation)
- `relay_b64`: Base64url-encoded actual target origin (may differ when auth server is on a separate host)

#### 6.1.2 Request Handling

**`/mcp_auth` route:**

1. Extract `original` query parameter (the real MCP server URL)
2. Validate URL (SSRF check)
3. Forward request to the target MCP server
4. Buffer the JSON response and rewrite all discovered URLs to proxy relay URLs
5. Return the rewritten response to the MCP client

**`/mcp_relay` route:**

1. Decode `root_b64` and `relay_b64` to recover target origin
2. Validate root-relay association (per-flow origin scoping)
3. Reconstruct the full target URL from relay origin + path + query
4. Forward request to the real target
5. Buffer JSON auth metadata responses and rewrite URLs; stream all other responses

#### 6.1.3 Response URL Rewriting

The plugin buffers JSON responses (auth metadata, client registration, etc.) and rewrites all absolute HTTP(S) URLs found in JSON values to proxy relay URLs. This ensures the MCP client routes all subsequent requests through the proxy.

**Exceptions**: Token audience identifiers (e.g., `resource` field) are not rewritten — they are logical identifiers, not URLs to access.

**Browser endpoints** (e.g., `authorization_endpoint`) are left as-is so the user's browser navigates directly to the auth server.

#### 6.1.4 Security

**SSRF Protection:**

- Private/loopback IP addresses are rejected (both literal hostname check and DNS resolution)
- Only `http:` and `https:` schemes are allowed

**Per-Flow Origin Scoping:**

- Discovered origins (from auth metadata) are tagged with their root MCP server origin
- Relay requests validate that the relay origin is associated with the claimed root origin
- Prevents cross-flow origin confusion

**Buffering Policy:**

- Only auth metadata responses are buffered (for URL rewriting)
- Post-auth MCP traffic streams through without buffering

#### 6.1.5 Companion Components

The MCP Auth Plugin works in conjunction with the stdio-to-HTTP bridge:

| Component         | File                                 | Purpose                                                       |
| ----------------- | ------------------------------------ | ------------------------------------------------------------- |
| Stdio-HTTP Bridge | `src/mcp/stdio-http-bridge.ts`       | Bridges stdio JSON-RPC to streamable HTTP transport           |
| OAuth Provider    | `src/mcp/auth/mcp-oauth-provider.ts` | Implements `OAuthClientProvider` for browser-based OAuth flow |
| Callback Server   | `src/mcp/auth/callback-server.ts`    | Ephemeral localhost server for receiving OAuth callbacks      |
| Proxy Logger      | `src/mcp/proxy-logger.ts`            | File-based logger for proxy operations                        |
| Constants         | `src/mcp/constants.ts`               | `MCP_CLIENT_NAME` default and accessor                        |

#### 6.1.6 Configuration

**Environment Variables:**

- `MCP_CLIENT_NAME`: Client name for OAuth Dynamic Client Registration (default: `CodeMie CLI`)
- `MCP_PROXY_DEBUG`: Enable verbose proxy logging
- `CODEMIE_PROXY_PORT`: Fixed proxy port (for stable MCP auth URLs across restarts)

**Log Location**: `~/.codemie/logs/mcp-proxy.log`

### 6.2 Endpoint Blocker Plugin

**Priority**: 5
**File**: `endpoint-blocker.plugin.ts`

**Purpose**: Answers a fixed set of endpoints locally, never forwarding them upstream: telemetry batches (`200 {"success":true}`), the `managed-settings` endpoints Claude Desktop reads at start (`200 {}`), and OAuth / OIDC discovery on the gateway root, `/.well-known/*` outside `/mcp_relay/` (`404`, because the proxy is not an authorization server; a 401 there made Claude Desktop's "Sign in with your organization" fail with `gateway SSO discovery failed: 401`).

It implements `handleRequest`, not `onRequest`: clients send these requests without the gateway key, and every `handleRequest` hook — Gateway Key (7) included — runs before any `onRequest` hook, so an `onRequest` blocker would only ever see their 401. Running at priority 5 puts it ahead of Gateway Key.

### 6.3 Gateway Key Plugin

**Priority**: 7
**File**: `gateway-key.plugin.ts`

**Purpose**: Validates the local bearer key of daemon-mode clients (Claude Desktop, the VS Code Claude Code extension, Codex desktop, VS Code BYOK, oh-my-pi) so they authenticate to the local proxy without ever seeing real SSO/JWT credentials, and names the request's client. A client's key is `gatewayKey` of `ProxyConfig` with the client's name appended (`<gatewayKey>.<client>`, `proxy-clients.ts`); the bare `gatewayKey` is served as the daemon's default client, and a key that names an unknown client is refused like a wrong key. Strips the header before the request is forwarded upstream.

**Hook used**: `handleRequest`, not `onRequest` — this plugin runs in the earlier full-bypass phase (§4.1) so an invalid key is rejected (401) before any auth-injection or normalization plugin sees the request. On a valid key it returns `false` and the request falls through to the normal `onRequest` pipeline.

### 6.4 Auth Injection Plugin

**Priority**: 10 (must run early)
**File**: `auth-injection.plugin.ts` (id `@codemie/proxy-auth`)

**Purpose**: One interceptor for every upstream credential type. It replaces the former separate SSO-cookie and JWT-bearer plugins; the SSO auth module (`src/providers/plugins/sso/auth/`) is the only place that decides whether the credential is cookies or a JWT.

**Behavior**:

- Calls the shared `CredentialRefresher.refresh()` on every request, which returns the current `SSOAuth` (throttled re-read of the credential store, so a re-login that changed the credential type reaches live requests without a proxy restart)
- Applies `SSOAuth.headers` (a `cookie` header for cookies, an `authorization: Bearer ...` header for a JWT) to the request and records the credential on `context.sentAuth`, so later hooks can tell which credential a rejected request carried
- Rejects an expired credential locally only when `source: 'explicit'` (`--jwt-token`, `CODEMIE_JWT_TOKEN`, the bearer-auth profile's token; nothing can rotate those). A store-sourced login is sent upstream even when expired, so the server's rejection drives `SSOSessionExpiryPlugin`'s re-login
- Registers a no-op interceptor when no credential refresher exists (non-SSO providers)
- Executes in the `onRequest()` hook

**Architecture**:

- Single responsibility: header injection; no branching on credential type outside the SSO auth module's own output (`SSOAuth.headers`) apart from logging
- No per-request state beyond the refresher's cache

### 6.6 Per-Agent Request Normalizers

**Priority**: 14
**Files**: `claude-request-normalizer.plugin.ts`, `kimi-request-normalizer.plugin.ts`, `codex-request-normalizer.plugin.ts`, `tools-guard.plugin.ts` (helper: `claude-tools-guard.ts`)

**Purpose**: Fix up agent-specific request body quirks before the request reaches upstream. A normalizer runs for the requests of its own clients; in the daemon a request's client is the one its gateway key names (§6.3):

- **Claude**: normalizes `thinking` params for Claude models
- **Kimi**: caps Kimi output-token requests to stay within upstream limits
- **Codex**: maps the Codex app's undated model names onto dated CodeMie deployments
- **Tools Guard** (clients: `codemie-code`, `codemie-claude`, `codemie-claude-acp`, `codemie-opencode`, `codemie-opencode-acp`, `codemie-copilot`, Claude Desktop, VS Code Claude Code; generation endpoints only — `/messages`, `/chat/completions`, `/responses`, so `count_tokens` is untouched): when a body carries tool history (Anthropic `tool_use`/`tool_result` blocks, OpenAI Chat `role: "tool"`/`tool_calls`, or OpenAI Responses `function_call`/`function_call_output` input items) but `tools` is absent or empty, injects one inert placeholder tool in the matching wire shape and drops any `tool_choice` that would force a tool call. The trigger is body shape only (no model or Bedrock detection), deliberately: the proxy sees client-side model aliases and cannot reliably tell Bedrock from other upstreams, and a request with tool history but no `tools` is invalid on most providers anyway, so a placeholder tool is low-risk there. "Non-Bedrock requests stay unchanged" therefore holds for requests that already define `tools`; the shape-only behavior for a non-Bedrock model is pinned by a test. The rejecting layer is LiteLLM's Bedrock Converse transformation. `modify_params: true` was added to the `codemie` repo's `litellm_config.yaml` for this same error (EPMCDME-13136) and the symptom was reported again (EPMCDME-13808). The reviewer's unconfirmed claim is that in LiteLLM 1.99.2 this error is raised only in `converse_transformation.py` `_transform_request_helper` when `litellm.modify_params` is false, so the failing request hit a LiteLLM process with the flag off (a deployed config or version issue, not Claude aliases or check order). Checked 2026-11-30 in a sibling `codemie` checkout: `litellm_config.yaml` sets `litellm_settings.modify_params: true` and `docker-compose.yml` pins `ghcr.io/berriai/litellm:1.99.4`; still to check are the live deployment's effective `modify_params` and image tag. Owner: `codemie` repo (deployment config). Remove this plugin and `claude-tools-guard.ts` once the live LiteLLM deployment is confirmed to run `modify_params` true. Details: the header of `tools-guard.plugin.ts`.

### 6.7 Request Sanitizer Plugin

**Priority**: 15
**File**: `request-sanitizer.plugin.ts`

**Purpose**: Strips reasoning parameters the target upstream doesn't support, independent of any single agent's normalizer.

### 6.8 Codex / Copilot Encrypted-Content Sanitizer Plugins

**Priority**: 16
**Files**: `codex-encrypted-content-sanitizer.plugin.ts`, `copilot-encrypted-content-sanitizer.plugin.ts`

**Shared purpose**: Forward Responses-API encrypted reasoning state untouched by default (preserving cross-turn reasoning continuity), and self-heal once the upstream signals the state is no longer replayable. **The two plugins implement this with genuinely different mechanisms — do not assume one describes the other:**

- **Codex** (`codex-encrypted-content-sanitizer.plugin.ts`): watches for the rejection marker in **`onResponseChunk`** (streaming inspection of the SSE body), not `onUpstreamResponse`. On the first sighting it sets a permanent `reasoningStateUnusable` flag (comment: "never cleared for this proxy") that causes its `onRequest` hook to strip reasoning state from every _future_ request. It does **not** retry the failing turn — that turn's response streams through unchanged and its error surfaces to the client; only the _next_ request onward gets the stripped-state treatment.
- **Copilot** (`copilot-encrypted-content-sanitizer.plugin.ts`): uses **`onUpstreamResponse`** with `tools.readBody`/`tools.retry` and retries the _same_ failing request once, inline, after stripping the offending state (`return tools.retry(sanitizedRequest.body)`). It keeps **no persistent latch** — every subsequent request is re-checked independently rather than being pre-stripped based on prior failures.

In short: Codex = detect-in-stream, no retry, permanent latch for later requests. Copilot = detect-post-response, immediate retry of the same request, no latch. Both achieve "the session keeps working instead of repeatedly replaying unusable state," but via opposite trade-offs (Copilot fixes the current turn but re-pays the detection cost every time; Codex pays once and then avoids the cost, at the price of always failing the turn that first triggers it). See §6.13 for the VS Code BYOK context this was built for; the same class of self-healing applies uniformly to `codemie-codex`, `codemie-code`, `codemie-opencode`, `codemie-pi`, `vscode-byok`, `codex-desktop`, `codemie-codex-acp`, and `codemie-daemon` (`proxy start` and `--omp`).

### 6.9 VS Code Request Normalizer Plugin

**Priority**: 17
**File**: `vscode-request-normalizer.plugin.ts`

**Purpose**: Constrains the Responses `user` identifier for `vscode-byok` traffic (bounded compatibility normalization only — see §6.14).

### 6.10 Header Injection Plugin

**Priority**: 20
**File**: `header-injection.plugin.ts`

**Purpose**: Add CodeMie-specific headers for traceability

**Headers Injected**: only `X-CodeMie-Request-ID` and `X-CodeMie-CLI` are truly unconditional (`header-injection.plugin.ts:30-73`). Every other header — including `X-CodeMie-Session-ID` and `X-CodeMie-Client` — is conditional on the corresponding value being present.

**Always Injected:**

- `X-CodeMie-CLI`: CLI wrapper and version (e.g., `codemie-cli/0.0.16`)
- `X-CodeMie-Request-ID`: Request UUID for traceability

**Conditionally Injected:**

On `/v1/metrics` the proxy does not inject `X-CodeMie-Client`, `X-CodeMie-Repository`, `X-CodeMie-Branch` or `X-CodeMie-Project`, because a metric can belong to another session or agent than the running launch: `MetricsApiClient` sets them, the client from its sender's client type, the other three from the metric's attributes (the end metric detects the branch only when the record has none), and a request without one stays without it. The entries below for these four headers describe every other path; the remaining entries also apply to `/v1/metrics`.

- `X-CodeMie-Session-ID`: Session UUID for correlation, only `if (context.sessionId && context.sessionId !== 'unknown')`
- `X-CodeMie-Client`: Agent identifier (e.g., `codemie-claude`, `codemie-agy`, `codemie-code`), set when a client is known: in-process the launching agent's client type; in the daemon the client the request's gateway key names (the default client for the bare key)
- `X-CodeMie-Integration`: Integration ID (only when provider requires integration via `requiresIntegration` flag)
- `X-CodeMie-CLI-Model`: Model name from config (if configured) — this fires for `vscode-byok` too whenever the active profile has a `model` set, since the daemon receives `--model` for every target (see §6.13)
- `X-CodeMie-CLI-Timeout`: Timeout value from config (if configured)
- `X-CodeMie-Repository`: Repository name (parent/current format), from `ProxyConfig.repository`; percent-encoded when non-ASCII (see Encoding)
- `X-CodeMie-Branch`: Git branch at proxy startup, from `ProxyConfig.branch`; percent-encoded when non-ASCII (see Encoding)
- `X-CodeMie-Project`: CodeMie project name, from `ProxyConfig.project` (also used by VS Code BYOK, see §6.13); sent raw, omitted if not valid Latin-1 (see Encoding)
- Encoding: `X-CodeMie-Repository` and `X-CodeMie-Branch` values are percent-encoded per `/`-separated segment with `encodeURIComponent` (`encodeAttributionHeader` in `src/utils/header-value.ts`), but only for a segment containing a character outside printable ASCII (`0x20–0x7E`). Other segments are sent unchanged, so `org/repo`, `my repo` and `fix/100%` stay byte-identical, `/` stays readable, and non-Latin-1 characters cannot make Node reject the header. Lone surrogates become U+FFFD, and an already-encoded non-ASCII value is encoded again (not idempotent). `X-CodeMie-Project` is sent raw via `rawProjectHeader` and omitted if the value is not valid Latin-1 (`0x20–0x7E`, `0xA0–0xFF`), so the backend falls back to the user's default project. Consumers decode Repository and Branch only; Project is used as sent. Invalid-header errors naming an `X-CodeMie-*` header map to `INVALID_HEADER_VALUE` (500) rather than an authentication error.
- `x-litellm-session-id`: session ID, injected only for `codemie-codex`/`codemie-copilot` client types (`header-injection.plugin.ts:41-43`) — not a `X-CodeMie-*` header, easy to miss when scanning for the CodeMie prefix

**Architecture**:

- Reads values from PluginContext and ProxyContext
- Adds headers to outgoing request
- Executes in onRequest() hook
- Fails gracefully if values are missing (optional headers)

### 6.11 Logging Plugin

**Priority**: 50
**File**: `logging.plugin.ts`

**Purpose**: Log detailed proxy activity

**Log Destinations**: `~/.codemie/logs/debug-YYYY-MM-DD.log`

**Log Level**: DEBUG (file only, stderr when CODEMIE_DEBUG=1)

**Lifecycle Hooks**:

- **onRequest**: Log request details (method, URL, headers, body size)
- **onResponseHeaders**: Log response headers (content-type, encoding)
- **onResponseChunk**: Log streaming progress (1st chunk, then every 1000th chunk)
- **onResponseComplete**: Log final stats (status, duration, bytes sent)
- **onError**: Log error details (type, message, stack trace)

**Architecture**:

- Stateless within single request
- Maintains chunk counter for sampling
- No impact on proxy performance (async logging)

### 6.12 SSO Session Sync Plugin (Unified)

**Priority**: 100
**File**: `sso.session-sync.plugin.ts`

**Purpose**: Unified background orchestrator that syncs session data — both metrics _and_ conversations — to the CodeMie API. This plugin replaced an earlier, metrics-only "Metrics Sync Plugin"; if you find references to `metrics-sync.plugin.ts` or `CODEMIE_METRICS_SYNC_*` env vars elsewhere (old docs, old comments), they describe the previous design and no longer match the code.

#### 6.12.1 Overview

**Design Decisions**:

- ✅ **Unified Orchestration**: Sessions are discovered and read once, then handed to multiple pluggable processors (metrics, conversations) — zero duplicated I/O
- ✅ **Agent-Agnostic**: Adapters support Claude, Gemini, and others behind a common interface
- ✅ **Session-Level Sync**: Plugin is session-scoped (syncs only current session); other sessions' stranded / undelivered records are delivered by the wrapper's start pass through this launch's own send path, same CodeMie host only
- ✅ **Credential-Agnostic**: Runs for any resolved SSO credential (cookies or JWT); the refresher supplies whichever type the store holds now
- ✅ **Opt-Out via createInterceptor()**: Throws `ConfigurationError` (not a separate flag) when session ID, SSO credentials, client type, or sync-enabled config is missing — the plugin simply isn't registered for that session

#### 6.12.2 Architecture

**Lifecycle**:

```
Proxy Start
  └─ onProxyStart()
      ├─ Initialize SessionSyncer
      ├─ Start background timer (every 2 minutes by default — see §6.12.6)
      └─ Log: "Starting session sync"

Background Timer (every 2 minutes by default)
  └─ sync()
      ├─ Discover session files via adapter (once)
      ├─ Pass parsed sessions to all processors (metrics, conversations)
      ├─ Each processor aggregates/syncs its own concern
      └─ Log: "Synced N sessions"

Proxy Stop
  └─ onProxyStop()
      ├─ Stop background timer
      ├─ Final sync (ensures all pending data sent)
      └─ Log: "Final sync completed"
```

**Components**:

- `SSOSessionSyncPlugin` / `SSOSessionSyncInterceptor`: Plugin registration and timer/sync orchestration (`sso.session-sync.plugin.ts`)
- `SessionSyncer` (`src/providers/plugins/sso/session/SessionSyncer.ts`): Discovery + I/O shared across processors
- `BaseProcessor` (`src/providers/plugins/sso/session/BaseProcessor.ts`) and concrete processors under `src/providers/plugins/sso/session/processors/` (e.g. `processors/metrics/metrics-sync-processor.ts` for the metrics-aggregation logic previously described as the whole plugin)

#### 6.12.3 Claude Desktop 3P Telemetry Runtime

Every proxy daemon starts a local telemetry runtime for Claude Desktop 3P; it takes sessions while Claude Desktop's applied config points at this daemon (its port and a key the daemon accepts) and otherwise only finishes the sessions it is already collecting:

- Discovers session metadata under `<config root>/local-agent-mode-sessions/`, where the config root is `~/Library/Application Support/Claude-3p/` on macOS, `%LOCALAPPDATA%\Claude-3p\` on Windows, and `$XDG_CONFIG_HOME/Claude-3p/` (else `~/.config/Claude-3p/`) on Linux
- Reads sibling `audit.jsonl` transcripts for each detected `local_<session>` directory
- Correlates each local Desktop session to a CodeMie session stored in `~/.codemie/sessions/`
- Normalizes Desktop events into the existing Claude metrics/conversation processors
- Syncs pending JSONL metrics and conversations through `SessionSyncer`
- Sends session lifecycle metrics with client identity `claude-desktop`
- Sends every Cowork session to CLI Analytics as Claude Code plugin events (below)

**Cowork sessions in CLI Analytics.** A Cowork session keeps its Claude Code transcript beside `audit.jsonl`, in `<session dir>/.claude/projects/session/<cliSessionId>.jsonl`, with its subagent files under `<cliSessionId>/subagents/` — the inner transcript. `CoworkEventProducer` (`src/telemetry/runtime/cowork/`) is started by every poll of the runtime, never awaited and one run at a time, so it cannot delay the metrics sync or the daemon's stop. It reads the inner transcript of each Cowork session active in the last 7 days (`CODEMIE_DESKTOP_ANALYTICS_BACKFILL_DAYS`, at most 14) from its own cursor (`~/.codemie/analytics/state/<cliSessionId>.cowork.json`), whenever the daemon started: a session that ran while the daemon was down is read from its beginning. It takes a session only when this daemon served one of its requests or the session already has a cursor: at the first request of a session it serves, the proxy leaves a served mark beside the cursor (`~/.codemie/analytics/state/<cliSessionId>.cowork-served`), so a session whose requests went through another gateway is never sent. While Claude Desktop's applied config does not point at this daemon, a run takes only a session it is already collecting — one whose cursor holds no end for its last line — reads it to its end and sends its `agent.session.end` and final summary; a session whose end is already sent is not read until Desktop is connected again, because a later continuation may have gone through another gateway. At each refresh of its session list, which runs whether analytics is enabled or not, the producer deletes the mark of a session that is no longer in the window once the mark itself is older than the window; a later request of that session writes the mark again. It appends plugin events to the OTLP spool's `hooks` stream, from where the existing tick and forwarder send them in legacy mode with the session's project:

- `agent.usage.request`, `agent.subagent.usage` and `agent.session.summary` come from the Claude Code transcript orchestrator, called as the hook path calls it;
- `agent.session.start`, `agent.prompt.submit`, `agent.tool.start` / `agent.tool.end` / `agent.tool.error`, `agent.subagent.start` / `agent.subagent.stop` and `agent.session.end` are built from the transcript lines (`cowork-events.ts`), each with a deterministic `event_id` `<type>:<session_id>:<key>`, so a lost cursor re-sends the same ids and the backend drops them. A subagent is stopped at the time of its last line once the result of the call that started it was read; one launched in the background, whose call answers at once, is stopped when the session ends. A session is ended once its last line is older than the inactivity timeout and ended again if it goes on.

Every event carries `platform: claude-code`, the transcript's own `entrypoint` (`local-agent`) and version, the project the runtime resolves for the session, the repository (`Cowork` when the folder has none) and the branch Git reports for the session's folder on the host (empty when the folder is not a repository or its HEAD is detached; the transcript's `gitBranch`, `HEAD` inside Cowork's VM, is never used); none carries an email — the backend stamps the authenticated sender. Strings pass the hook path's secret masking and text limits. The producer honours `codemie proxy analytics disable` and the excluded folders, and ignores the folder allowlist `CODEMIE_ANALYTICS_PROJECT_FILTER` (a Cowork folder is not a tracked project folder). It skips a session of the Code tab (`claude-code-sessions`, which runs the user's own Claude Code hooks), a session without an inner transcript, and a session whose metadata carries `otelConfig` (Desktop exports its own OTel for it). A session with no project is discarded at the tick, as any legacy session is. A session whose project config cannot be loaded is not one with no project: its processing fails with a warning, nothing is appended, and the next run retries it.

This path is intentionally separate from the hook-based `codemie-claude` flow. Claude Desktop does not expose CodeMie-managed lifecycle hooks, so ingestion is file-discovery driven rather than event-callback driven. The shared runtime is generic; client-specific logic lives behind a Desktop adapter (`src/telemetry/clients/claude-desktop/ClaudeDesktopTelemetryAdapter.js`, wired into `src/telemetry/runtime/DesktopTelemetryRuntime.ts`) so future IDE or desktop clients can plug into the same sync pipeline. Started and stopped by `src/bin/proxy-daemon.ts` in every daemon.

#### 6.12.4 API Contract

**Endpoint**: `POST ${apiUrl}/metrics`
**Example**: `POST https://codemie.ai/metrics`
**Content-Type**: `application/json`
**Auth**: `Cookie: session={token}` (SSO cookies)

**Metric Structure**:

- **metric_name**: Always `codemie_coding_agent_usage`
- **attributes**: Session-aggregated metrics
- **time**: ISO timestamp

**Metric Attributes**:

- **Identity**: agent, agent_version, llm_model, project, session_id
- **Interaction**: total_user_prompts, total_ai_requests, total_ai_responses
- **Tokens**: total_input_tokens, total_output_tokens, total_cache_read_input_tokens
- **Tools**: total_tool_calls, successful_tool_calls, failed_tool_calls
- **Files**: files_created, files_modified, files_deleted, lines_added, lines_removed
- **Session**: session_duration_ms, exit_reason, had_errors, status, is_final, count

**Response Structure**:

- success: Boolean flag
- received: Number of metrics received
- processed: Number successfully processed
- failed: Number of failures
- timestamp: Server timestamp

#### 6.12.5 Data Flow

**Local Metrics Storage**: `~/.codemie/sessions/`

- `{sessionId}.json`: Session metadata
- `{sessionId}_metrics.jsonl`: Delta records (one per line)

**Delta Lifecycle**:

1. Metrics orchestrator writes delta with syncStatus='pending'
2. SSOSessionSyncPlugin's metrics processor reads all pending deltas periodically (every `CODEMIE_SESSION_SYNC_INTERVAL` ms, default 120000 = 2 minutes, see §6.12.6)
3. All pending deltas aggregated into single session metric
4. Single metric sent to API as JSON object
5. On success: All aggregated deltas marked with syncStatus='synced'

**Sync Algorithm**:

1. Read all deltas from JSONL file
2. Filter for syncStatus='pending' only
3. Load session metadata
4. Aggregate pending deltas into single session metric (sum tokens, count tools, calculate duration)
5. POST single metric to API with SSO cookies
6. On success: Mark all aggregated deltas as 'synced' with atomic JSONL rewrite
7. On failure: Retry with exponential backoff, keep deltas as 'pending'

#### 6.12.6 Configuration

**Priority**: Environment Variables > Profile Config > Default (true)

**Environment Variables**:

- `CODEMIE_SESSION_SYNC_ENABLED`: Enable/disable sync (default: true for SSO)
- `CODEMIE_SESSION_DRY_RUN`: Run sync logic without actually sending data (default: false)
- `CODEMIE_SESSION_SYNC_INTERVAL`: Background sync interval in milliseconds (default: `120000` = 2 minutes). Not gated by profile config — env var only.

**Profile Configuration**:

- Location: `~/.codemie/codemie-cli.config.json`
- Path: `profiles[name].session.sync` (properties: `enabled`, `dryRun`)

**Opt-Out Options**:

- Single session: Set env var to false
- Profile-wide: Disable in profile config

#### 6.12.7 Error Handling

**Retryable Errors** (exponential backoff: 1s → 2s → 5s):

- Network timeouts
- 5xx server errors
- 429 Rate limiting
- Connection refused

**Non-Retryable Errors** (fail immediately):

- 401 Unauthorized (SSO session expired)
- 403 Forbidden (insufficient permissions)
- 400 Bad Request (invalid payload)

**Failure Strategy**:

- On retry exhaustion: Keep deltas as 'pending'
- Next sync cycle retries automatically
- Errors logged at ERROR level
- Plugin failure doesn't break proxy

**Concurrency Protection**:

- isSyncing flag prevents concurrent syncs
- Timer skips if sync already in progress
- Serial processing guaranteed

#### 6.12.8 Performance

**Memory**: ~5MB for plugin (within proxy process)
**Disk I/O**: O(1) - single session file read/write
**Network**: ~1KB per sync (single aggregated metric)
**CPU**: Minimal (simple arithmetic aggregation)

**Scalability**:

- Session-scoped: the timer syncs only the current session
- Other sessions' stranded / undelivered records go through the same send path from the wrapper's start pass (≤ 5 per start, same host only), never through the timer
- Timer-based: Predictable resource usage

#### 6.12.9 Monitoring

**Log Location**: `~/.codemie/logs/debug-YYYY-MM-DD.log`

**Log Events**:

- Starting session sync (with interval)
- Syncing N pending deltas
- Successfully synced N deltas
- Stopping session sync
- Final sync completed
- Sync failures with error details

**Troubleshooting**:

- Check syncStatus in JSONL file (pending/synced)
- Verify SSO cookies valid
- Check network connectivity to API
- Enable debug logging

### 6.13 VS Code BYOK Profile Configuration

`codemie proxy connect --vscode` resolves one effective CodeMie profile before configuring the client. It does **not** write the profile's single `model` into VS Code's config as one entry — `writeVsCodeLanguageModelsConfig()` (`connectors/vscode.ts`, `vscode-models.ts`) writes the **entire fixed `VS_CODE_SUPPORTED_MODELS` catalog** (~20 entries, including the GPT-5.5/5.6 Responses-API entries described below) into a single managed provider in `chatLanguageModels.json`. The profile's `model` field is not read by this write path at all. The profile's `codeMieProject` is passed independently to the daemon for `X-CodeMie-Project` header injection.

The persistent daemon **does** receive a configured model: `spawnDaemon()` passes `--model <normalizedModel>` whenever the daemon's profile has a `model` set, at every daemon start — `proxy connect` (every target: `--vscode`, `--claude-desktop`, `--codex-desktop`, `--omp`), `proxy start`, `proxy restart` and a hook's cold start — not restricted to Codex. A daemon replaced from its own state keeps that state's model, else takes the model of the global profile of the state's name. When present, the daemon injects `X-CodeMie-CLI-Model` (§6.10) for `vscode-byok` traffic same as any other client. What the daemon does _not_ do for VS Code traffic is rewrite the **request body's** model field — the Codex request normalizer (§6.6), which does that kind of body rewrite, explicitly excludes `vscode-byok` from its allowed client list. It validates the local gateway key (via the Gateway Key Plugin, §6.3), injects SSO authentication and CodeMie context headers, then forwards request and response bodies through the existing streaming path byte-for-byte.

The command reuses a healthy daemon when its profile, project, provider, target URL **and configured model** all match (`daemonMatchesRequest()` in `connect-orchestrator.ts` also compares model when the request specifies one — a mismatch spawns a fresh daemon rather than silently reusing a stale one).

The connector writes the full tenant catalog into VS Code's `chatLanguageModels.json` and preserves unrelated models plus an existing `${input:chat.lm.secret.*}` reference as `apiKey`. If no valid reference exists, it omits `apiKey` rather than generating a placeholder and directs the user to open `Chat: Manage Language Models`, right-click **CodeMie Profile Model**, and choose **Update API Key**. VS Code then stores the local `codemie-proxy` key in secret storage; CodeMie SSO credentials never enter VS Code configuration.

GPT-5.5 and all three GPT-5.6 entries use `/v1/responses` with
`zeroDataRetentionEnabled: true`, `thinking: true`, and Responses-format reasoning efforts. VS
Code owns the complete conversation history for these entries and sends stateless requests with
`store: false`, no `previous_response_id`, and replayed assistant, function-call, and
function-call-output items. This keeps LiteLLM free to load-balance each request across Azure
deployments.

The proxy performs only bounded compatibility normalization for `vscode-byok` (§6.9): it constrains the
Responses `user` identifier and forwards reasoning state untouched. It preserves the selected
`reasoning.effort`, visible messages, assistant phases, tools, call IDs, and tool outputs. The
proxy does not persist conversation content, add session affinity, buffer Responses events, or
transform the SSE stream.

Deployment-bound reasoning state is now handled server-side: the gateway runs LiteLLM
`encrypted_content_affinity`, which routes a follow-up carrying encrypted content back to the
deployment that produced it. Follow-ups therefore keep full cross-turn reasoning continuity.

The proxy retains a self-healing fallback (§6.8) for the case where an affinity pin has expired
(`deployment_affinity_ttl_seconds`). It watches upstream responses for `invalid_encrypted_content`
and for bare-reasoning-id rejections; on the first sighting it strips reasoning state from every
later request for the life of that proxy. The failing turn surfaces its error, then the session
continues with degraded hidden-reasoning continuity rather than replaying unusable state forever.
This applies uniformly to `codemie-codex`, `codemie-code`, `codemie-opencode`, `codemie-pi`, and
`vscode-byok`.

```mermaid
sequenceDiagram
    participant VS as VS Code Agent
    participant PX as CodeMie Proxy
    participant GW as CodeMie Gateway
    participant LM as Profile Model

    VS->>PX: POST /v1/responses<br/>store=false<br/>input=full local history<br/>Bearer codemie-proxy.vscode-byok
    PX->>PX: Validate and strip local key
    PX->>PX: Inject CodeMie SSO cookies
    PX->>PX: Inject profile/project context headers
    PX->>PX: Normalize user; forward reasoning state as-is
    PX->>GW: Forward stateless request
    GW->>LM: Invoke configured model
    LM-->>GW: Streaming events / tool calls
    GW-->>PX: SSE stream
    PX-->>VS: Byte-preserved SSE stream
```

### 6.14 Claude Code OTLP Per-Project Allowlist

The OTLP plugin (`otlp.plugin.ts`) receives Claude Code OTel data and hook events into a disk spool (`otlp-spool/`). Which projects are tracked is decided by the allowlist `CODEMIE_ANALYTICS_PROJECT_FILTER` (JSON array of absolute paths, stored as a string in `env` of `~/.claude/settings.json`). An absent or empty list tracks every project; a `cwd` inside any entry (nested directories included) is tracked; an invalid value tracks nothing. `codemie proxy connect --claude-otlp` writes it (`--scope user` resets it to `[]`; `--scope project` adds the current project root; an omitted `--scope` keeps an existing list of projects). The deprecated per-client flag writes it as before (an omitted `--scope` means `user`) until its removal on 2026-12-31. See [COMMANDS.md](COMMANDS.md#claude-code-otlp-analytics).

**Filtering is hook-side only.** The daemon has no allowlist logic because OTLP carries no `cwd`. The Claude Code OTLP plugin (`src/agents/plugins/claude-code-otlp/claude-code-otlp.plugin.ts`) reads the allowlist on every hook event. For an untracked project it returns early: no daemon start (`ensureOtlpProxy` is not called), no SSO check, no forward to the spool. The one rule the daemon does apply itself is the team lead's `--include-external` of a local-folder machine (§6.15): the local daemon accepts a hooks batch and a telemetry export of a platform that value leaves out (it answers 200) and writes nothing of it, so the rule holds whichever CLI's hook sent the event.

**OTEL-only invariant.** The OTel environment is global, so untracked sessions still export OTEL data to the daemon, but they never receive hooks data. The completeness gate (`otlp-spool/completeness-gate.ts`) only sends sessions that have hooks data; an OTEL-only session gets `wait` and, once `waitTicks >= OTLP_SEND_MAX_ATTEMPTS` (limit resolved by `hooksOnlyWaitTicks()` in `otlp-spool/spool-config.ts`), `skip`. On `skip` the tick processor advances the OTEL cursors to EOF without sending. No code path may send OTEL-only data without first adding daemon-side project filtering. A Claude Desktop Cowork session is not such a session: the Desktop daemon writes its plugin events into the `hooks` stream itself (§6.12.3), gated by the analytics switch and the excluded folders instead of the hook-time allowlist.

**Hooks-only forwarding.** The gate takes an `otelExpected` input. It is false when every hook line names an `agentName` outside `OTEL_EXPECTING_AGENT_NAMES` (`src/agents/plugins/claude-code-otlp/claude-code-otlp.constants.ts`, currently `claude-code-otlp` only); the tick processor computes it with `sessionOtelExpected` (`otlp-spool/session-otel-expected.ts`), which reads the whole hooks file, complete lines only (an unterminated last line may be another process's append in flight, so it is ignored, and a file holding only such a line keeps the wait for that tick, uncached). A hook line with no readable `agentName` (bare or unparseable) counts as OTEL-expected, which keeps the wait (fail-safe, a deliberate spec amendment); a line marked `otel: false` (written by the Cowork producer, which has no OTEL stream) is not expected. A read error other than a missing file also keeps the wait and is never cached; a not-expected result is cached per hooks file size and mtime. A mixed session that first shows only non-OTEL lines is forwarded at once, and a later claude-code-otlp line makes the next batches wait on their own (accepted split). A hooks-only session with `otelExpected=false` is forwarded on the first tick (no `waitTicks`) when `OTLP_ALLOW_HOOKS_ONLY_FORWARD` is on; an OTEL-expecting one still waits `hooksOnlyWaitTicks()` ticks. The other no-wait route is the hooks prefix sealed while the session was bound. OTEL-only sessions are still never forwarded.

**Who stamps what.** The hook process (`OtlpAgentAdapter`) stamps every event field: type, truncation, common, agent and context fields (identity, project, CLI version), `schema_version`, `event_id`, `timestamp`. The daemon spool (`otlp.plugin.ts`) only stores the line. The forwarder (`otlp-spool/forwarder.ts`) only forwards it: it owns `baseUrl` and the credentials, and reads nothing from an event except `type` to detect a session end. See [ARCHITECTURE-OTLP-PLUGIN.md](ARCHITECTURE-OTLP-PLUGIN.md). Restart the daemon after upgrading.

**Deletion timeline for untracked data**

| Stage   | When                                                                                            | Result                                         |
| ------- | ----------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| Spooled | OTEL data arrives                                                                               | Held on disk, never sent                       |
| Skipped | After `OTLP_SEND_MAX_ATTEMPTS` ticks (`wait` counted per send tick)                             | Cursors advanced to EOF, session counts as drained |
| Swept   | Drained and idle longer than `OTLP_ABANDONED_SESSION_GRACE_MINUTES` (measured from last write)  | Spool deleted by the sweeper                   |

The decision is per hook event: a session that starts outside and later enters a tracked project becomes sendable from then on, but a tracked session whose first hook arrives after the wait limit loses the OTEL bytes received before that.


### 6.15 Session Proxy Analytics

Two kinds of proxy carry analytics, and each session is reported by exactly one of them.

**The session proxy (one per SSO or JWT launch).** A `codemie-<agent>` launch on CodeMie inference (an SSO profile, or a JWT whose token names an email or a username) starts its own `CodeMieProxy` inside the launching process (`BaseAgentAdapter.setupProxy`, §9.1 step 3a). Its config carries the launch's **analytics destination** — the launch profile's project, the environment address (the profile's sync API URL, else the login's API base) and the login owner, no credentials — and a random per-launch **analytics key** (`ProxyConfig.analyticsDestination`, `analyticsKey`). The launcher hands them to the agent and its hooks through the environment (`CODEMIE_SESSION_ANALYTICS_URL`, `_KEY`, `_OWNER`, `_ENV_URL`); `destinationFromEnv()` (`src/cli/commands/shared/analytics-collection/destination.ts`) turns them back into the destination, and `resolveCollection()` then answers it under `SessionProxyPolicy`, reading no daemon state. The key guards only the session proxy's `/v1/analytics/*` routes (model routes stay open); it is never part of the destination and never logged. Claude Code's OTel and hooks and Copilot CLI's hooks go to that proxy: Claude's OTel through the per-launch `--settings` file (never `~/.claude/settings.json`, whose `env` would win over the process environment), its hooks from the plugin the launcher ships, Copilot's from the hook file the launcher writes into its managed `$COPILOT_HOME`. A connector's hooks installed by `proxy connect` stand down in such a process (`codemie hook --source`), so each event is sent once. A launch of a user with their own collector — Claude Code telemetry on, an `otlp` exporter and an OTLP address in the launch environment, the user settings or the managed settings (file, drop-ins, macOS managed preferences) (`hasOwnCollector`, `src/agents/plugins/claude/own-collector.ts`), and user settings that do not hold CodeMie's own local-daemon endpoint and header — writes no OTel settings: Claude Code exports to that collector, and the hooks still go to the session proxy. The folder exclusions, `--scope project` and `proxy analytics disable` do not apply to these sessions. A launch whose login has no owner carries no destination and stays on the background path. A **JWT launch** (`--jwt-token`, `CODEMIE_JWT_TOKEN`, or a bearer-auth profile whose token is in its environment variable or profile file, both exported as `CODEMIE_JWT_TOKEN`) gets a session proxy destination too: its owner is the token's `email` claim (`preferred_username` when there is none), read locally and never probed against the backend, and its environment is the token's API base (the target API, never `CODEMIE_SYNC_API_URL`), so the forwarder's endpoint check matches the credential. Its proxy forwards analytics with that token, not with a stored sync login (`OtlpPlugin.createInterceptor`), and walks only its own destination segment, never the spool root, whose sessions the background sender delivers under their own login, and its hooks name the same token (`resolveHookCredentials` reads `CODEMIE_JWT_TOKEN` inside a JWT launch and takes it only when its claim is the destination's owner), so the stamp's fingerprint is the forwarder's. The Claude Code hook counts a managed launch whose exported `CODEMIE_AUTH_METHOD` is `jwt` as CodeMie-routed even when the profile file names no auth method (a CI runner's `bearer-auth` file), as `shouldUseProxy` does, so the managed routing proof can hold and the session is `api_based`, not Personal. A JWT launch whose token names neither an email nor a username, or whose bearer-auth token is kept only in the credential store (`buildProxyConfig` reads `CODEMIE_JWT_TOKEN` only, though the proxy itself loads the stored token), still sets `CODEMIE_SESSION_ANALYTICS_OFF=jwt`, prints one notice and reports no analytics (session sync is unchanged).

**The background proxy (the daemon).** Every other session — native Claude Code, the VS Code extension, Claude Desktop, Copilot CLI and Copilot Chat, and launches with no session proxy (LiteLLM, Bedrock, API key, a personal subscription) — is reported by the daemon to the **background destination**, which `proxy connect` saves by value in `~/.codemie/background-destination.json` (`stored-destination.ts`; the user-facing rules are in [PROXY-AND-ANALYTICS.md](PROXY-AND-ANALYTICS.md#the-background-destination)). That file is the analytics attribution source of background sessions: the hook's stamp and project (`backgroundDestination()`), the daemon's sync API URL and the login it forwards with (`daemonAnalyticsOf()`, `usableLoginFor`), the Cowork producer and the held-batch replay all read it. The daemon's own project, sent on proxied model requests by the header-injection plugin (§6.10), stays the profile's and never follows it. Only a home upgraded from an earlier version, with a connection record (`proxy-connection.json`) and no stored destination, still builds the background destination from the recorded profile (`coldStartTarget`); the hook's daemon cold start keeps reading that record for its start target either way. A recorded profile that lives in a repository's config is loaded from the folder the connection record keeps for it (`profileDir`, written by the command that read the profile from that folder), a destination stored or not. With a destination stored, a cold start does not depend on the recorded profile: when no restartable state is left and that profile is gone — found neither from the working folder nor in the recorded one — or has no `baseUrl`, the daemon is started from the stored destination — its environment as the target, the SSO provider, no request project.

**The local folder (the daemon in `--mode local`).** The stored record has a second kind, `{ version: 2, kind: 'local-folder', savedAt }`: the background proxy then has no project and no backend. `readStoredDestination` answers `none` for it, so every reader of a project destination sees a machine with none; one reader tells the kind (`readBackgroundChoice`), for the two resolvers of `src/cli/commands/shared/analytics-collection/resolve.ts`, for the commands that replace one kind by the other (`sync install`, `proxy connect`, `proxy start | restart --profile`), which ask it at the top of the function their action calls, and for the steps that hold the daemon lock, which read it again under the lock before they start, stop or replace a daemon. `backgroundCollection()` picks the local or the backend collection from the record alone and is what a command calls; `resolveCollection()` lays the launch's own destination over it for a hook and a launch.
The local daemon is the same entry (`src/bin/proxy-daemon.ts`) started with `--mode local --gateway-key … --state-file …`: a second path beside the backend lifecycle, chosen by the argument at the top. It enables three plugins — `GatewayKeyPlugin`, `LocalAnalyticsPlugin` and `NoUpstreamPlugin` — so it holds no provider, no credentials and no upstream: `POST /v1/analytics/hooks` and `/v1/analytics/otlp/v1/{logs,metrics,traces}` are taken, and every other route answers 404 `This proxy has no upstream`. Its state file carries `mode: 'local'` and no `targetUrl`; a process that meets another process's daemon reads that mode as it reads its version — a backend cold start never adopts a local daemon and replaces it when it has a target, and a local cold start (`ensureLocalOtlpProxy`) adopts a live local daemon of its own version or newer and replaces anything else. Every local start (`spawnLocalDaemon`) sends the child's stderr to `~/.codemie/logs/proxy-daemon-start.log` (mode 600, rewritten at each start); one that does not come up writes the failed-start record `proxy-daemon-start-failure.json` beside the state (the time, the reason — the log's last `[proxy-daemon]` line, else its first `…Error` line, else the start's own error — and the log's path when the start opened it; temp file and rename, mode 600, `daemon-process.ts`) and rethrows. While that record is younger than 30 s a hook's cold start starts nothing; `proxy start | restart` ignore it. A daemon found or started removes it, `sync uninstall` removes it and the log, and `proxy doctor` with no daemon state prints it as an error on a local-folder machine; the profile daemon's spawn keeps its stderr ignored and never writes the record.
The intake writes into the local spool (`~/.codemie/analytics/spool/`); a telemetry export is divided by the session each record names, so a session's file holds that session's records alone. The sweep — at the daemon's start and every `OTLP_SWEEP_INTERVAL_MINUTES` (15) — moves a session past its grace (`OTLP_ENDED_SESSION_GRACE_MINUTES`, 15, after an end; `OTLP_ABANDONED_SESSION_GRACE_MINUTES`, 60, with none) into the analytics folder (`~/.codemie/analytics/sessions/`, `otlp-spool/analytics-folder.ts`): JSON lines read in 1 MiB chunks, a hook event rewritten as one OTLP log record, every resource stamped with `codemie.line_id` = `<file name>:<32 hex of the line's SHA-256>`, a hook event whose `event_id` is already there dropped. A move writes `<session>.moving` first and is resumed from it after a kill; a session with that marker is not delivered. `analytics sync run` makes the same move itself only when no local daemon is alive, inside one hold of the daemon lock.
The daemon and the record change inside one hold of that lock (`proxy-daemon.lock`), the record last: the install's plan, both replacements and the uninstall's last stop. A failure before the record is written leaves the machine where it was.

**Reduction artifacts in the spool (EPMCDME-19136).** Two files beside a session's status carry the reduction decision across CLI versions, and both are named so that CLIs 0.17.5-0.17.8, which list only the known suffixes and read only the fields they know, ignore them. `<id>.reduction` is an empty marker created with the first status write that has `reduction: true`; `writeStatus` creates it before the status is written (and retries once after, a failure is a warning), `readStatus` and `readStatusState` set `reduction` from it when the status lacks it (a marker that cannot be checked for any reason but `ENOENT` counts as present), so a status rewritten by an older process (which drops `reduction` and `reductionScanned`) still yields the decision a hook stamped (`otlp-spool/reduction-marker.ts`). It is not a listed suffix, so an orphan marker is never a session: `deleteSession` removes it before the status, and the sweep removes one whose status and streams are gone (an older CLI's sweep leaves it) after the abandonment grace. Only the `on` decision has a marker: an `off` session whose status an older process rewrote is unbound again and its native data is held until a hook decides or the bounded hold passes (delayed, not leaked). `<id>.<stream-ext>.held` (for example `<id>.otel_logs.ndjson.held`) holds native telemetry that arrived before the session's decision was known; a stream file name is never used for it. The session lock holds inside one process, so an append to a held file and the settle that reads and removes it also share a cross-process lock, `<id>.status.held.lock` (`withHeldLock`). Native telemetry reaches the stream file an older CLI forwards only once the decision is known (`appendNativeTelemetry`, `settleHeldNativeLocked` in `otlp-spool/native-telemetry.ts`): reduced first when on (protobuf is dropped), as it is when off, held while unbound. A hook append, the forwarder tick and the local-folder move release held data; a held file that cannot be settled stays held, is logged and is retried, and never stops the hook append, the tick or the move (`settleHeldNativeSafelyLocked`); a session whose hook never comes is settled by the bounded hold (`heldRetentionMs()`, fail-closed). The first held write starts the hold clock (an older CLI's sweep may remove the status of a session that has only held files: the next tick or export recreates it, `recoverHeldStatusLocked`, with the decision of the reduction marker and the clock taken from the oldest held file), and a session holds at most `MAX_HELD_NATIVE_BYTES` (32 MiB): a later export is dropped (`appendNativeTelemetry` answers `over-cap`, which the intake does not report as a protobuf drop), the dropped bytes are summed into the status's `lastLoss` (`native_hold_cap`), and the warning is logged once per session per daemon run. A piece that arrives while a held file of its session could not be settled is held behind it (within the same cap), even with the decision bound, so the stream keeps its order. The local-folder move binds the decision first (`folderReductionLocked`, persisted as `reduction`, or as `reductionScanned` for `off`), then settles held data under it and moves it in the same pass; a session whose held data still cannot be settled is not moved (no marker) until it can. A held file that cannot be `stat`ed for any reason but `ENOENT` counts as held data written now, so the session is neither drained nor idle and the sweep keeps it. **Turning on mid-session.** One rule says a decision exists (`reductionDecided` in `reduction-scan.ts`: `reductionScanned` or `reductionSettled`), used by the native intake, the forwarder's snapshots and the move, so no session is undecided for one and decided for another. `projectScanned` alone is no decision: CLIs 0.17.5-0.17.8 set it on every hooks append and ignore the stamp, so such a session's hooks file is read for the stamp once (`nativeDecisionLocked`, `scanHookReduction`), and again after one of those CLIs rewrote the status, which drops `reductionScanned`. A hooks file that cannot be read leaves the session undecided, so its native data is held. A hold that settles to `on` without a hook runs the same rewrite (`holdOrSettleReductionLocked`), and a snapshot that settled it reads again, so its bytes and cursor match the rewritten file. While the session has a move marker (`<id>.moving` in the analytics folder, `moveMarkerExists`) the rewrite is skipped, because the marker's byte ranges point into these files: the move reduces as it copies, by the marker's decision or by `reduction` as it is when the copy runs (`copy` re-reads the status, reducing is idempotent), and what stays in the spool past the moved range is moved, reduced, by the next move; the move's `finish` and a resumed marker clamp their offsets and cursors to the files' current size, so a cursor never ends past EOF. The rewrite carries over bytes appended to the stream file while it ran, and its temporary copy `<id>.<stream-ext>.reducing` is not a listed suffix (never a session or a stream); `deleteSession` removes a leftover. A hooks append that turns an `off` session `on` (a stamped batch, or the one-time scan of a hooks file) first rewrites each native stream's unforwarded tail, the bytes past its cursor, before the status with `reduction` is written (`reduceUnforwardedNativeLocked`): JSON lines are reduced (a line that cannot be reduced is left out) through a temporary copy renamed over the stream file, protobuf is truncated to the cursor. The forwarded prefix is unchanged, and every line end inside the tail keeps its offset (`reduceTailInPlace`): a reduced line is padded with spaces to its old length, a line that grew (a placeholder can be longer than a short value) moves to the end, and the place of a moved or left-out line becomes leading spaces of the next one, because the forwarders do not count a blank line in their offsets. A process that read the tail before the rewrite therefore acknowledges offsets that are still line starts; a crash repeats the rewrite with the retried batch, and a tail that cannot be rewritten is discarded (cursor to EOF, `lastLoss` `native_unreduced_discard`), never left raw. CLIs 0.17.5-0.17.8 read stream files only inside a tick that holds the cross-process forward lock (`<id>.status.forward.lock`, `processSessionTick` in `tick-processor.ts`, taken in `try` mode), and the rewrite takes that lock when it is free, so no older tick starts reading mid-rewrite. While this process is itself in a tick of the session (`beginNativeForward` / `endNativeForward`), the rewrite is put off instead: `isSendAllowed` refuses the next record of a batch snapshotted with reduction off (only the request already on the wire goes out raw), and the end of the tick rewrites the tail once every sent offset is acknowledged. A finished rewrite is recorded as `nativeTailReduced`. The end of every tick rewrites the tail of a reduced session that lacks it: a rewrite put off or cut by a crash, records stored raw before this version, and a session whose reduction a scan turned on. Older CLIs drop the field when they write the status, so what they may have stored is checked again; a tail that is reduced already is not rewritten. Offsets the status keeps into the tail (`delivery[stream].end`, `endedSizes`) are fitted to the new end of the file. In the local spool the rewrite is skipped while the session has a `.moving` marker (one that cannot be checked counts as present), because the move holds offsets into the files and reduces as it copies; in the proxy's spool a marker is ignored. The exceptions, where raw data is still in a stream file or leaves from one, are therefore: a send already in progress, a move in flight, native records stored before this version until its first tick of the session, and a session whose own proxy is still an older version, which stores and forwards raw while it runs. When another process holds the lock the rewrite runs anyway, so what that process has not read yet leaves reduced. Its tick, already past its snapshot, may still send the raw records it read; the offsets it acknowledges stay valid, so no record is skipped, and a line that moved to the end may be sent once more. The held suffixes are listed, so the tick and the sweep see a session that has only held data, and `SpoolState.heldBytes` keeps it from counting as drained. Send-time reduction in the forwarder stays as the final safeguard (reducing an already reduced record gives it back unchanged). Native records stored unreduced before this version stay readable by a still-running older CLI until this version's first tick of the session.

**Spool segments.** A session with a destination is spooled in a segment of the spool root named by its environment and owner (`spoolSegment()`: `dest-<32 hex>` of a hash of the pair), and its destination record (`<sessionId>.destination.json` at the spool root) is written once, atomically, by the proxy from its own config, never from a request body. A proxy walks the spool root and its own segment only: a session proxy the segment of its destination, the background daemon the segment of its owner on its environment, recomputed when its login changes owner. A segment no proxy matches is kept until its evidence record's idle limit (90 days by default), and a proxy never applies that idle removal to its own segment. A session proxy sends an ended hooks-only session without the completeness wait on stop; whatever it leaves is sent by the next proxy of the same environment and owner, session or background. Records written before segments existed stay in the spool root and are sent as before. The per-session lines of `proxy analytics status` and `proxy doctor` read the root, every segment and the owner-pending queue ([COMMANDS.md](COMMANDS.md#per-session-lines)).

**Safety-check usage.** Claude Code's auto mode sends a second model call for each tool decision; it reaches no transcript and no hook, so the session proxy records it itself. Its OTLP interceptor recognises the call (a system block starting with the security-monitor sentence, no tools, a safe `x-claude-code-session-id` header), copies the response without changing a byte, and holds the usage in memory per session. Once the session's stamped hook line is spooled, the next tick appends one `agent.usage.request` row (`is_classifier_call: true`, `event_id` `agent.usage.request:<session>:classifier:<message>`) to the proxy's own segment, with the identity fields of that hook line and the model of the `x-litellm-model-name` response header. It is reduced when the setting is on for the launch folder or globally, or the session was reduced before. It is written only in the tick's visit of the own segment; a session swept after its hook lines were read is written from the copy kept in memory, with its destination record written again. Only a session proxy records; the background daemon never does. Rows are lost, with the reason logged (`hook_events_held`, `no_hook_events`, `session_destination_differs`, `stop_scan_timeout`, `write_failed`, `stop_cut_short`, `no_forwarding_login`, `arrived_after_stop`), when the proxy stops before they were written, and a failed, partial, oversized or id-less response is not recorded. Known limit: the session id is the client's `x-claude-code-session-id` header, so a local caller of the session proxy could send a safety-check-shaped request naming another session, and its (real) usage would be written under that session's identity fields.

### 6.16 Azure OpenAI Proxy Plugin

**Priority**: 18
**File**: `azure-openai.plugin.ts` (id `@codemie/proxy-azure-openai`); shared logic in `src/providers/plugins/azure-openai/azure-openai-{protocol,routing,sanitizer}.ts`.

Returns a no-op interceptor unless the profile's provider is `azure-openai`. Picks the wire and transport, bridges Chat <-> Responses, applies the field policy, builds the upstream URL and authentication, and routes Anthropic Messages requests. For `azure-openai`, CodeMie header injection (`HeaderInjectionPlugin`) and SSO/session sync are skipped so no `X-CodeMie-*` headers, cookies or sync requests leave for Azure endpoints. The full design, the client matrix and the known limits are in [ARCHITECTURE-AZURE-OPENAI.md](ARCHITECTURE-AZURE-OPENAI.md); client-specific request quirks stay in the per-agent normalizers (§6.6).

---

## 7. Quality Attributes

### 7.1 Performance

**Streaming**: Zero buffering, constant memory

- Before: ~100MB memory for 10MB response (buffered)
- After: ~10MB memory for 10MB response (streamed)

**Throughput**: No artificial limits

- Limited only by network and upstream API
- No CPU-intensive operations in hot path

**Latency**: Minimal overhead

- Plugin hooks: ~1-5ms per request
- Streaming: No added latency (pass-through)

**Concurrency**: Multi-request support

- Node.js event loop handles concurrent requests
- No blocking operations in request path

### 7.2 Reliability

**Fail-Safe**: Plugin failures don't break proxy

- Try-catch around all plugin hooks
- Log errors and continue

**Graceful Shutdown**: Clean resource cleanup

- Call onProxyStop() on all plugins
- Final sync operations complete
- Force-drain keep-alive sockets, then close the HTTP server

**Self-Healing (daemon mode)**: `ProxyWatcher` (`src/cli/commands/proxy/watcher.ts`) deep-checks the daemon every 30s via `/health`; on failure it restarts the proxy in-process on the same pinned port (up to 3 attempts) before giving up and recording `health: 'unhealthy'` in the daemon state file. The daemon also records `health: 'unhealthy'` with a `healthReason` while an in-process restart runs (`the in-process restart is in progress`) and when one ends with no listener (`the in-process restart failed: …`); a successful start clears it. See §9.1.

**Error Recovery**: Structured error responses

- Normalized error types
- Actionable error messages
- Full error context in logs

### 7.3 Maintainability

**SOLID Principles**:

- **Single Responsibility**: Core = forward HTTP, Plugins = features
- **Open/Closed**: Add features via plugins without modifying core
- **Liskov Substitution**: All plugins implement same interface
- **Interface Segregation**: Optional hooks (only implement what you need)
- **Dependency Inversion**: Core depends on plugin abstractions

**Code Organization**:

```
src/providers/plugins/sso/proxy/
├── proxy-errors.ts           # Error types
├── proxy-http-client.ts      # HTTP forwarding
├── proxy-types.ts            # Core types
├── sso.proxy.ts              # CodeMieProxy core
└── plugins/
    ├── index.ts                                     # Plugin registration
    ├── registry.ts                                   # Plugin management
    ├── types.ts                                       # Plugin interfaces
    ├── mcp-auth.plugin.ts                             # priority 3
    ├── endpoint-blocker.plugin.ts                     # priority 5
    ├── gateway-key.plugin.ts                          # priority 7
    ├── auth-injection.plugin.ts                       # priority 10
    ├── claude-request-normalizer.plugin.ts            # priority 14
    ├── kimi-request-normalizer.plugin.ts               # priority 14
    ├── codex-request-normalizer.plugin.ts              # priority 14
    ├── tools-guard.plugin.ts                           # priority 14
    ├── claude-tools-guard.ts                           # helper for tools-guard
    ├── request-sanitizer.plugin.ts                     # priority 15
    ├── codex-encrypted-content-sanitizer.plugin.ts      # priority 16
    ├── copilot-encrypted-content-sanitizer.plugin.ts    # priority 16
    ├── vscode-request-normalizer.plugin.ts              # priority 17
    ├── azure-openai.plugin.ts                          # priority 18 (azure-openai only)
    ├── header-injection.plugin.ts                       # priority 20
    ├── logging.plugin.ts                                # priority 50
    └── sso.session-sync.plugin.ts                       # priority 100

src/providers/plugins/sso/session/
├── SessionSyncer.ts           # discovery + I/O shared by processors
├── BaseProcessor.ts
└── processors/
    ├── metrics/metrics-sync-processor.ts
    └── ...                    # conversation and other processors
```

### 7.4 Security

**Authentication**: SSO cookie / JWT bearer / local gateway key handling

- Credentials never logged (sanitized)
- Secure credential storage (CredentialStore)
- Encrypted at rest

**TLS/SSL**: Support for self-signed certs

- `rejectUnauthorized` option configurable (defaults to `false`)
- Allows enterprise CA certificates

**Input Validation**: Header sanitization

- Remove Host and Connection headers
- Validate proxy configuration

**Audit Trail**: Full request logging

- Request ID for tracing
- Session ID for correlation
- Detailed logs for forensics

### 7.5 Extensibility

**Plugin System**: Add features without core changes

**Extension Points**:

- **onProxyStart**: Initialization tasks, background services
- **handleRequest**: Full request bypass for traffic that doesn't target the main upstream (rare — use only when the standard pipeline genuinely doesn't apply)
- **onRequest**: Request modification, authentication, validation
- **onUpstreamResponse**: Inspect/replace the raw upstream response before header/streaming hooks run (buffer-and-retry patterns)
- **onResponseHeaders**: Header inspection, caching decisions
- **onResponseChunk**: Streaming transformation, filtering
- **onResponseComplete**: Analytics, logging, cleanup
- **onError**: Error handling, alerting, recovery

**Future Plugin Examples**:

- Rate Limiting: Per-session request throttling
- Caching: LRU cache with TTL expiration
- Request Replay: Store/retry failed requests
- Content Transformation: Request/response body modification

---

## 8. Design Patterns

### 8.1 Chain of Responsibility

**Pattern**: Plugins form a chain of handlers
**Implementation**: PluginRegistry + ProxyInterceptor hooks
**Benefit**: Add/remove handlers without modifying core

### 8.2 Observer Pattern

**Pattern**: Plugins observe proxy events
**Implementation**: Lifecycle hooks (onRequest, onResponseHeaders, etc.)
**Benefit**: Decoupled event handling

### 8.3 Strategy Pattern

**Pattern**: Different plugin implementations for same interface
**Implementation**: All plugins implement ProxyPlugin
**Benefit**: Swap implementations at runtime

### 8.4 Factory Pattern

**Pattern**: createInterceptor() method
**Implementation**: Each plugin creates its interceptor
**Benefit**: Encapsulate interceptor creation logic

### 8.5 Singleton Pattern

**Pattern**: Single PluginRegistry instance
**Implementation**: getPluginRegistry() function
**Benefit**: Centralized plugin management

### 8.6 Template Method Pattern

**Pattern**: Core defines request handling flow, plugins fill in steps
**Implementation**: handleRequest() method with hook call-outs
**Benefit**: Consistent flow, customizable steps

---

## 9. Deployment & Operations

### 9.1 Startup Flow

```
1. Agent CLI starts, or `codemie proxy start` / `codemie proxy connect ...` / a hook's cold start spawns the daemon
   └─ e.g. codemie-claude "implement feature" --provider ai-run-sso

2. Agent/CLI detects SSO provider (or daemon mode is requested)
   └─ Checks if proxy is needed

3a. In-process usage: agent spawns proxy directly
   ├─ Create ProxyConfig (targetApiUrl, sessionId, etc.)
   ├─ new CodeMieProxy(config)
   └─ await proxy.start()
       ├─ Load SSO/JWT credentials
       ├─ Initialize plugins
       ├─ Call onProxyStart() hooks
       └─ Bind to dynamic port

3b. Daemon usage (src/bin/proxy-daemon.ts, detached process, e.g. for Claude
    Desktop or VS Code BYOK, spawned via src/cli/commands/proxy/daemon-manager.ts):
   ├─ Parse CLI args (--target-url, --state-file, --gateway-key, --port, ...);
   │  with --mode local: no target, the local analytics intake alone (§6.15)
   ├─ new CodeMieProxy(config) and await proxy.start()
   ├─ Persist state file atomically (pid, port, url, health, timestamps); the CLI
   │   reads the daemon alive when its pid runs and started within 60 s of the
   │   state's `startedAt` (Windows: the pid alone), or, failing that start check,
   │   when the shallow `/health` on the state's port answers with that port and
   │   the state's pid. On Windows a stop signals only a daemon its `/health`
   │   proves, asked before each signal (5 s deadline): a pid that is not the
   │   daemon is a stale state, cleared with no signal; one not proven (no
   │   answer within 5 s, a failed request named in the error, the port
   │   refusing while the state records a restart in progress or a failed
   │   restart, or, after the SIGTERM, refusing, no answer or a failed request
   │   while the pid is still alive) gets no signal, keeps its state and
   │   makes the stop fail with an error naming the pid and the cause; after
   │   two refusals the stop re-reads the state: a missing state is stale, a
   │   state it cannot read is not proven; a pid
   │   gone after the SIGTERM ends the stop; a hook repeats such a failure
   │   for 30 s from `proxy-daemon-unproven.json` instead of asking again
   ├─ Start DesktopTelemetryRuntime, which also runs the Cowork event producer
   │   (§6.12.3); it takes sessions while Claude Desktop's applied config points at
   │   this daemon and finishes the ones it is collecting either way. A daemon started anew asks for the port the clients were connected
   │   with; the restart of a running daemon keeps the port that daemon holds. A
   │   daemon of an older CLI is replaced on its port by connect, start, restart
   │   and a hook's cold start (on Windows only once its `/health` proves it; a
   │   daemon not proven is not replaced and the command fails). A daemon whose
   │   state lacks the consent protocol marker (`consentProtocol`), or has a
   │   lower one, counts as older even at the same version
   ├─ Start ProxyWatcher: deep-checks /health every 30s, restarts the proxy
   │   in-process on the SAME pinned port (up to 3 attempts) on failure,
   │   records health: 'unhealthy' in the state file if it gives up (the
   │   daemon also records it while a restart runs and when one leaves no
   │   listener)
   └─ Register SIGTERM/SIGINT handlers that stop the watcher, telemetry
       runtime, and proxy, then delete the state file; on Windows a SIGTERM
       from `process.kill` ends the process without running them (Node's
       `process` docs), so the stop clears the state itself

4. Proxy returns URL
   └─ http://localhost:PORT or http://127.0.0.1:PORT (daemon binds 127.0.0.1
      explicitly — Claude Desktop's gateway URL validator requires the literal
      loopback IP; 'localhost' can resolve to IPv6 ::1 only on macOS)

5. Agent uses proxy URL
   └─ Set environment variable: ANTHROPIC_BASE_URL=http://localhost:PORT

6. Agent runs normally
   └─ All API requests go through proxy
```

### 9.2 Shutdown Flow

```
1. User exits agent (Ctrl+C or normal exit), or sends SIGTERM/SIGINT to the daemon

   CLI wrapper (POSIX): SIGINT / SIGTERM / SIGHUP
   ├─ Forwarded to the agent process alone first (not its helpers: the agent's
   │  SessionEnd hook is one of them); the proxy keeps running. The agent's
   │  descendants are remembered; if the agent ends by the signal (a launcher such
   │  as copilot's npm loader), the tops of the subtrees still alive get the signal
   │  (not what runs under them), are waited for up to 10 s, then their trees are
   │  killed as they are then
   ├─ Agent exits (no exit within 10 s of the first SIGTERM / SIGHUP / SIGINT
   │  within 2 s of the previous one → the agent's process tree is killed and the
   │  exit path below finalizes, then the wrapper exits 128 + signal; any other
   │  SIGINT is forwarded and arms nothing, since the agent may only interrupt its
   │  turn)
   ├─ 2 s grace period for the agent's final API calls
   ├─ onSessionEnd
   └─ Cleanup below (proxy.stop())
   EIO / EPIPE on the wrapper's stdout / stderr (closed terminal or pipe) are
   ignored from run() until the wrapper process ends.
   Windows: SIGINT / SIGTERM / SIGHUP (console close) terminate the agent
   (any signal is TerminateProcess there; no proxy stop first); the exit path
   above then finalizes (grace period, onSessionEnd, proxy.stop()); the handlers
   are one-shot, a second signal takes Node's default action; after a console
   close Windows ends the wrapper a few seconds later, so that finalization is
   best-effort.

2. Cleanup
   ├─ Stop the ProxyWatcher (daemon mode only)
   ├─ Stop the Desktop telemetry runtime, if running (each tracked session finalized
   │  `desktop-daemon-stop` at its last activity and delivered; one failure never skips the rest)
   └─ await proxy.stop()
       ├─ Call onProxyStop() hooks
       │   └─ SSOSessionSyncPlugin: Final sync
       ├─ Force-drain keep-alive sockets, then close HTTP server
       └─ Cleanup HTTP client

3. Daemon mode also deletes the state file

4. Process exits
```

### 9.3 Configuration

**Programmatic Configuration**:

- Target API URL
- Port (0 = dynamic), pinned-port retry flag
- Client type
- Session ID
- Profile, provider, model
- Auth method (`sso` | `jwt`), gateway key
- Desktop telemetry intervals

**Environment Variables** (plugin-specific):

- `CODEMIE_SESSION_SYNC_ENABLED`
- `CODEMIE_SESSION_DRY_RUN`
- `CODEMIE_DEBUG`
- `MCP_PROXY_DEBUG`
- `MCP_CLIENT_NAME`
- `CODEMIE_PROXY_PORT`
- `CODEMIE_JWT_TOKEN`

**Profile Configuration** (plugin-specific):

- Location: ~/.codemie/codemie-cli.config.json
- Provider-specific settings
- Session sync configuration (`profiles[name].session.sync`)

**Priority**: Environment variables > Profile config > Defaults

### 9.4 Monitoring

**Log Files**: `~/.codemie/logs/debug-YYYY-MM-DD.log`, `~/.codemie/logs/mcp-proxy.log`

**Log Levels**:

- ERROR: Plugin failures, network errors
- WARN: Retry attempts, deprecated features
- INFO: Plugin initialization, sync operations
- DEBUG: All proxy activity (file only)

**Metrics** (via SSO Session Sync Plugin):

- Request count per session
- Token usage
- Tool calls
- File operations
- Session duration

**Health Indicators**:

- `/health` / `/healthz` responds (used by CLI commands and the in-daemon watcher)
- Daemon state file `health` field (`ok` / `unhealthy`)
- Plugins loaded successfully
- No critical errors in logs

### 9.5 Troubleshooting

**Problem**: Proxy not starting
**Diagnosis**: Check logs for port binding errors
**Solution**: Use dynamic port (port: 0), or check for a stale pinned-port daemon holding the port

**Problem**: SSO auth failing
**Diagnosis**: Check if credentials exist
**Solution**: Re-authenticate with auth command

**Problem**: Session sync not working
**Diagnosis**: Check plugin enabled in config/env; confirm an SSO login exists (cookies or JWT) for the session's CodeMie URL
**Solution**: Enable via `CODEMIE_SESSION_SYNC_ENABLED` or `profiles[name].session.sync.enabled`

**Problem**: Daemon restarts repeatedly / marked unhealthy
**Diagnosis**: Check `ProxyWatcher` log lines and the daemon state file's `healthReason`
**Solution**: After 3 failed restarts the watcher gives up rather than looping forever — investigate the underlying upstream/auth failure before forcing another daemon start. A `healthReason` of `the in-process restart failed: …` is written at the first restart that leaves no listener; on Windows such a daemon is not stopped by `proxy stop` / `restart` (its identity is not proven): end its `node.exe` in Task Manager or restart Windows, then run the command again

**Problem**: Plugin error breaking proxy
**Diagnosis**: Check logs for plugin name
**Solution**: Plugins are fail-safe - verify implementation

---

## 10. Future Extensions

### 10.1 Planned Features

> These were speculative when originally written. Priorities 15-17 are now occupied by shipped
> request-sanitization plugins (§6.7-6.9), so any new plugin in this range should pick an unused
> priority rather than reusing the numbers below verbatim.

**Request Caching**:

- LRU cache for identical requests
- TTL-based expiration
- Cache invalidation API

**Rate Limiting**:

- Per-session rate limits
- Token bucket algorithm
- Configurable limits per profile

**Request Replay**:

- Store failed requests
- Automatic retry on recovery
- Persistence across restarts

**Request/Response Transformation**:

- Modify request body (add system prompts)
- Filter response content (PII redaction)
- Format transformation (OpenAI → Anthropic)

### 10.2 Scalability Considerations

**Current Limitation**: Single process, single session (per daemon instance)

**Future Enhancement**: Multi-session support

- Session routing via header
- Per-session plugin context
- Shared cache across sessions

**Load Balancing**: Multiple upstream targets

- Round-robin routing
- Health checks
- Failover logic

**Distributed Tracing**: OpenTelemetry integration

- Trace ID propagation
- Span creation for plugin hooks
- Export to observability platforms

### 10.3 Plugin Marketplace

**Vision**: Community-contributed plugins

**Requirements**:

- Plugin validation (security, performance)
- Versioning and compatibility checks
- Documentation standards
- Distribution via npm

**Example Third-Party Plugins**:

- Advanced analytics with custom metrics
- Record/replay for debugging
- Security scanning for vulnerabilities
- Request/response transformation

---

**End of Document**
