/**
 * Plugin types for CodeMie Proxy
 *
 * SOLID: Interface Segregation - plugins only implement what they need
 * KISS: Simple, clear interfaces
 */

import { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'http';
import { ProxyConfig, ProxyContext } from '../proxy-types.js';
import { logger } from '../../../../../utils/logger.js';
import type { SSOAuth } from '../../auth/index.js';
import type { CodeMieConfigOptions } from '../../../../../env/types.js';
import type { ProxyHTTPClient } from '../proxy-http-client.js';
import type { CredentialRefresher } from './credential-refresh.js';

/**
 * Plugin metadata and lifecycle
 */
export interface ProxyPlugin {
  /** Unique plugin identifier (e.g., '@codemie/proxy-analytics') */
  id: string;

  /** Display name */
  name: string;

  /** Plugin version */
  version: string;

  /** Execution priority (lower = earlier, 0-1000) */
  priority: number;

  /** Plugin dependencies (other plugin IDs) */
  dependencies?: string[];

  /** The clients whose requests the plugin acts on (`ProxyContext.agentName`); absent = every client */
  clients?: readonly string[];

  /** Create interceptor instance */
  createInterceptor(context: PluginContext): ProxyInterceptor | Promise<ProxyInterceptor>;

  /** Lifecycle hooks */
  onInstall?(): Promise<void>;
  onUninstall?(): Promise<void>;
  onEnable?(): Promise<void>;
  onDisable?(): Promise<void>;
}

/**
 * Context passed to plugins at creation
 */
export interface PluginContext {
  config: ProxyConfig;
  logger: typeof logger;
  credentials?: SSOAuth;
  syncCredentials?: SSOAuth;
  /**
   * Shared throttled re-reader for `credentials` (the main auth method's credential, cookie or
   * JWT; an explicit token is never re-read), built once in `sso.proxy.ts`. Used by the
   * auth-injection interceptor and the Claude/Codex model-catalogue fetch. A re-read adopts
   * whatever credential type the store now holds. Undefined when there are no credentials at all.
   */
  credentialRefresher?: CredentialRefresher;
  /**
   * Shared throttled re-reader for `syncCredentials`, falling back to `credentials`, built once
   * in `sso.proxy.ts` and used by session sync. Kept separate from `credentialRefresher` because
   * the two can wrap different identities (e.g. an independently-authenticated sync endpoint) —
   * see `credential-refresh.ts`. Undefined when neither source has any credentials at all.
   */
  syncCredentialRefresher?: CredentialRefresher;
  profileConfig?: CodeMieConfigOptions; // Full profile config (read once at CLI level)
  [key: string]: unknown; // Extensible
}

/**
 * Plugin configuration
 */
export interface PluginConfig {
  id: string;
  enabled: boolean;
  priority?: number; // Override default
  options?: Record<string, unknown>;
}

/**
 * Analytics delivery health reported in the daemon `/health` reply.
 * `stale` means the analytics credentials were rejected and telemetry is spooled to disk.
 */
export interface AnalyticsHealthReply {
  credentials: 'ok' | 'stale';
}

/**
 * Enhanced interceptor with streaming support
 */
export interface ProxyInterceptor {
  name: string;

  /**
   * The clients whose requests this interceptor's request hooks run for, put here by the registry from its plugin;
   * absent = every client. The proxy lifecycle hooks and `healthStatus` run whatever it holds.
   */
  clients?: readonly string[];

  /** Report analytics delivery health for the `/health` reply (first interceptor to answer wins) */
  healthStatus?(): AnalyticsHealthReply;

  /** Called when proxy starts (for initialization) */
  onProxyStart?(): Promise<void>;

  /** Called when proxy stops (for cleanup); network work stops at `bounds.deadlineMs` when given */
  onProxyStop?(bounds?: { deadlineMs?: number }): Promise<void>;

  /** Called before forwarding request */
  onRequest?(context: ProxyContext): Promise<void>;

  /** Called after response headers received (BEFORE body streaming) */
  onResponseHeaders?(context: ProxyContext, headers: IncomingHttpHeaders): Promise<void>;

  /**
   * Called after the upstream response is received but before headers/body are
   * streamed downstream. Interceptors may return the original response or a
   * replacement response (for example, after a sanitized one-shot retry).
   */
  onUpstreamResponse?(
    context: ProxyContext,
    response: IncomingMessage,
    tools: UpstreamResponseTools
  ): Promise<IncomingMessage>;

  /**
   * Called during streaming (optional, for transform/inspection). Returning `null` holds the chunk: no later
   * interceptor's `onResponseChunk` sees it, so an interceptor that holds bytes must be the last one with a chunk hook.
   */
  onResponseChunk?(context: ProxyContext, chunk: Buffer): Promise<Buffer | null>;

  /**
   * Bytes this interceptor still holds for the client when the upstream stream has ended. They are written straight to
   * the client, past every other interceptor's `onResponseChunk`: correct only while the interceptor that holds bytes
   * is the last one with a chunk hook.
   */
  onResponseStreamEnd?(context: ProxyContext): Promise<Buffer | null>;

  /** Called after response fully streamed */
  onResponseComplete?(context: ProxyContext, metadata: ResponseMetadata): Promise<void>;

  /** Called on any error */
  onError?(context: ProxyContext, error: Error): Promise<void>;

  /**
   * Fully handle a request, bypassing normal proxy forwarding.
   * Called BEFORE onRequest hooks. If returns true, ALL normal flow is skipped:
   * onRequest, onResponseHeaders, onResponseChunk, onResponseComplete hooks from
   * other plugins will NOT run for this request.
   *
   * This is intentional for traffic that routes to fundamentally different targets
   * (e.g., MCP auth servers vs LLM APIs). The handling plugin is responsible for
   * its own security guarantees (SSRF protection, logging, auth) since the standard
   * pipeline plugins (endpoint blocker, auth injection, request sanitizer) are
   * designed for LLM API traffic and do not apply to custom-routed requests.
   *
   * Use for custom routing (e.g., MCP auth relay to different target URLs).
   * Errors thrown here are routed through the normal onError pipeline.
   */
  handleRequest?(
    context: ProxyContext,
    req: IncomingMessage,
    res: ServerResponse,
    httpClient: ProxyHTTPClient
  ): Promise<boolean>;
}

export interface UpstreamResponseTools {
  readBody(response: IncomingMessage): Promise<Buffer>;
  /**
   * `null`/`undefined` replays a request that was sent without a body (GET, HEAD, DELETE).
   * `targetUrl` retargets the replay (used when a plugin switches the upstream route).
   */
  retry(requestBody: Buffer | null | undefined, targetUrl?: string): Promise<IncomingMessage>;
  fromBuffer(response: IncomingMessage, body: Buffer): IncomingMessage;
}

/**
 * Response metadata (after streaming)
 */
export interface ResponseMetadata {
  statusCode: number;
  statusMessage: string;
  headers: IncomingHttpHeaders;
  bytesSent: number;
  durationMs: number;
}
