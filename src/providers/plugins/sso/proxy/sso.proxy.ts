/**
 * CodeMie Proxy Server - Plugin-Based Architecture
 *
 * KISS: Does ONE thing - forwards HTTP requests with streaming
 * SOLID: Single responsibility, plugins injected via registry
 * NO analytics-specific logic in core!
 *
 * Architecture:
 * - ProxyHTTPClient: Handles HTTP forwarding with streaming
 * - PluginRegistry: Manages plugin lifecycle and ordering
 * - ProxyInterceptors: Plugin-based hooks for extensibility
 * - Main Proxy: Orchestrates the flow with zero buffering
 *
 * Flow:
 * 1. Build context
 * 2. Run onRequest hooks
 * 3. Forward to upstream (get response headers)
 * 4. Run onResponseHeaders hooks
 * 5. Stream response body (with optional chunk hooks)
 * 6. Run onResponseComplete hooks
 *
 * NO BUFFERING by default!
 */

import { createServer, Server, IncomingMessage, ServerResponse } from 'http';
import { randomUUID } from 'crypto';
import { URL } from 'url';
import { Readable } from 'stream';
import { ProviderRegistry } from '../../../core/registry.js';
import { AuthMethod } from '../../../core/types.js';
import { logger } from '../../../../utils/logger.js';
import { isTlsVerificationEnabled } from '../../../../utils/system-proxy.js';
import { resolveLoginUrl } from '../../../core/login-url.js';
import { pickAzureDiagnostics } from '@/providers/plugins/azure-openai/azure-diagnostics.js';
import { loadStoredJwtToken } from '../../jwt/jwt.utils.js';
import { explicitJwtAuth, resolveSSOAuth, resolveSSOAuthForUrl, type SSOAuth } from '../auth/index.js';
import { ProxyHTTPClient } from './proxy-http-client.js';
import { ProxyConfig, ProxyContext } from './proxy-types.js';
import { AuthenticationError, NetworkError, ProxyError, TimeoutError, normalizeError } from './proxy-errors.js';
import { getPluginRegistry } from './plugins/registry.js';
import { PluginContext, ProxyInterceptor, ResponseMetadata, UpstreamResponseTools } from './plugins/types.js';
import { CredentialRefresher } from './plugins/credential-refresh.js';
import './plugins/index.js'; // Auto-register core plugins

export function buildForwardingLogMetadata(context: ProxyContext): Record<string, unknown> {
  const metadata: Record<string, unknown> = {
    requestId: context.requestId,
    url: context.url,
    targetUrl: context.targetUrl,
    hasAuthorizationHeader: Boolean(
      context.headers['authorization'] ?? context.headers['Authorization']
    ),
    hasCookieHeader: Boolean(context.headers['cookie'] ?? context.headers['Cookie']),
    headerKeys: Object.keys(context.headers),
    gatewayKeyValidated: Boolean(context.metadata.gatewayKeyValidated),
  };
  const azureDiagnostics = pickAzureDiagnostics(context.metadata);
  if (azureDiagnostics) metadata.azureDiagnostics = azureDiagnostics;
  return metadata;
}

/**
 * CodeMie Proxy - Plugin-based HTTP proxy with streaming
 * KISS: Core responsibility = forward requests + run plugin hooks
 */
export class CodeMieProxy {
  private server: Server | null = null;
  private httpClient: ProxyHTTPClient;
  private interceptors: ProxyInterceptor[] = [];
  private actualPort: number = 0;
  private startedAt: string = '';

  constructor(private config: ProxyConfig) {
    // Initialize HTTP client with streaming support
    this.httpClient = new ProxyHTTPClient({
      timeout: config.timeout || 300000,
      rejectUnauthorized: isTlsVerificationEnabled()
    });
  }

  /**
   * Start the proxy server
   */
  async start(): Promise<{ port: number; url: string }> {
    // 1. Detect auth method from config
    const authMethod = this.config.authMethod || AuthMethod.SSO;  // Default: SSO for backward compat
    const isAzureOpenAI = this.config.provider === 'azure-openai';

    // 2. Load credentials based on auth method (skipped for azure-openai: its proxy plugin
    //    injects Azure auth directly and never syncs sessions/analytics to CodeMie).
    let credentials: SSOAuth | null = null;

    if (!isAzureOpenAI && authMethod === AuthMethod.JWT) {
      // JWT path: token from CLI arg, env var, or the bearer-auth profile's stored token. All of
      // them are explicit (`source: 'explicit'`): read once here and never re-read from the store.
      const explicitToken = this.config.jwtToken || process.env.CODEMIE_JWT_TOKEN;
      // An unreadable store counts as no stored token
      const token = explicitToken || await loadStoredJwtToken(this.config.targetApiUrl).catch(() => null);

      if (!token) {
        throw new AuthenticationError(
          'JWT token not found. Provide via --jwt-token, CODEMIE_JWT_TOKEN env var, or run: codemie setup'
        );
      }

      credentials = explicitJwtAuth(token, this.config.targetApiUrl);
    } else if (!isAzureOpenAI) {
      // SSO path: the resolver picks the stored login (usable cookies or an SSO-issued JWT)
      const provider = ProviderRegistry.getProvider(this.config.provider || '');
      const isSSOProvider = provider?.authType === 'sso';

      if (isSSOProvider) {
        credentials = await resolveSSOAuth({
          provider: this.config.provider,
          baseUrl: this.config.targetApiUrl,
          codeMieUrl: this.config.syncCodeMieUrl,
        });

        if (!credentials) {
          throw new AuthenticationError(
            `SSO credentials not found for ${this.config.targetApiUrl}. ` +
            `Please run: codemie profile login --url ${resolveLoginUrl(this.config.targetApiUrl, this.config.syncCodeMieUrl)}`
          );
        }
      }
    }

    const syncCredentials: SSOAuth | null = !isAzureOpenAI && this.config.syncCodeMieUrl
      ? await resolveSSOAuthForUrl(this.config.syncCodeMieUrl)
      : null;
    if (this.config.syncCodeMieUrl && !syncCredentials) {
      logger.debug(
        `[CodeMieProxy] Analytics sync is configured for ${this.config.syncCodeMieUrl}, but no stored credentials were found. Re-authenticate with: codemie profile login --url ${this.config.syncCodeMieUrl}`
      );
    }

    const refresherParams = {
      provider: this.config.provider,
      baseUrl: this.config.targetApiUrl,
      codeMieUrl: this.config.syncCodeMieUrl,
    };
    // One refresher per credential SOURCE, not one total, so a consumer never gets another
    // source's identity (PR #661 review): `credentialRefresher` wraps the main auth method's
    // own credential (an explicit JWT is never re-read) for auth injection and the
    // model-catalogue fetch; `syncCredentialRefresher` wraps `syncCredentials`, falling back to
    // `credentials`, for session sync. Either refresher adopts whatever credential type the
    // store holds on a re-read.
    const credentialRefresher = credentials
      ? new CredentialRefresher(credentials, refresherParams)
      : undefined;
    const syncSource: SSOAuth | null = syncCredentials ?? credentials ?? null;
    // A distinct sync source has its own host (syncCodeMieUrl), not the main profile's
    // (targetApiUrl). `refresherParams` above resolves candidates with baseUrl (targetApiUrl)
    // first, so re-using it here would re-read and overwrite the sync cookies with the main
    // profile's on the very next refresh tick (PR #661 review). No `provider`/`baseUrl` makes
    // `getPlatformUrlCandidates` resolve `codeMieUrl` alone as the only candidate, unfiltered by
    // profile origin — the same direct, unfiltered lookup the startup snapshot above used.
    const syncOnlyRefresherParams = {
      baseUrl: this.config.syncCodeMieUrl as string, // inert: no `provider` means only `codeMieUrl` is tried
      codeMieUrl: this.config.syncCodeMieUrl,
    };
    // When sync has no credentials of its own, it falls back to the same snapshot as
    // `credentials` — reuse that SAME refresher instance in that case (rather than a second one
    // over an identical snapshot) so the cache/throttle clock stays singular for one SSO
    // identity, same as before this split.
    const syncCredentialRefresher: CredentialRefresher | undefined = !syncSource
      ? undefined
      : syncSource === credentials && credentialRefresher
        ? credentialRefresher
        : new CredentialRefresher(syncSource, syncOnlyRefresherParams);

    // 3. Build plugin context (includes profile config read once at CLI level)
    const pluginContext: PluginContext = {
      config: this.config,
      logger,
      credentials: credentials || undefined,
      syncCredentials: syncCredentials || undefined,
      credentialRefresher,
      syncCredentialRefresher,
      profileConfig: this.config.profileConfig
    };

    // 4. Initialize plugins from registry
    const registry = getPluginRegistry();
    this.interceptors = await registry.initialize(pluginContext);
    logger.info('[proxy] Initialized proxy interceptors', {
      interceptors: this.interceptors.map((interceptor) => interceptor.name),
      interceptorCount: this.interceptors.length,
    });

    // 5. Find available port
    this.actualPort = this.config.port || await this.findAvailablePort();

    const bindHost = this.config.host || 'localhost';

    return new Promise((resolve, reject) => {
      this.server = createServer((req, res) => {
        this.handleRequest(req, res).catch(error => {
          // Top-level error handler
          if (!res.headersSent) {
            this.sendErrorResponse(res, error);
          }
        });
      });

      let eaddrinuseRetries = 0;
      const maxEaddrinuseRetries = 5;
      this.server.on('error', (error: any) => {
        if (error.code === 'EADDRINUSE') {
          if (this.config.pinnedPort) {
            // Recovery path: the daemon must reclaim the SAME port so Claude
            // Desktop's fixed gateway URL keeps working. Retry with backoff
            // instead of silently moving to a random port.
            if (eaddrinuseRetries >= maxEaddrinuseRetries) {
              this.server?.close();
              reject(new NetworkError(
                `Port ${this.actualPort} still in use after ${maxEaddrinuseRetries} retries`
              ));
              return;
            }
            eaddrinuseRetries++;
            setTimeout(() => this.server?.listen(this.actualPort, bindHost), 200);
          } else {
            // Initial-bind path: a random fallback port is acceptable.
            this.actualPort = 0; // Let system assign
            this.server?.listen(this.actualPort, bindHost);
          }
        } else {
          reject(error);
        }
      });

      this.server.listen(this.actualPort, bindHost, () => {
        const address = this.server?.address();
        if (typeof address === 'object' && address) {
          this.actualPort = address.port;
        }

        // Propagate actual port to config so plugins (e.g., MCP auth) get the real port
        this.config.port = this.actualPort;
        this.startedAt = new Date().toISOString();

        const gatewayUrl = `http://${bindHost}:${this.actualPort}`;
        logger.debug(`Proxy started: ${gatewayUrl}`);

        // Start plugin lifecycles only after the final bound port is known.
        // Session-sync uses this port so analytics follow the same proxy path
        // as session lifecycle hooks.
        this.runHook('onProxyStart', interceptor =>
          interceptor.onProxyStart?.()
        )
          .then(() => resolve({ port: this.actualPort, url: gatewayUrl }))
          .catch(reject);
      });
    });
  }

  /** Stop the proxy; the plugins' final work (e.g. the session sync) stops at `bounds.deadlineMs` when given. */
  async stop(bounds?: { deadlineMs?: number }): Promise<void> {
    // 1. Call onProxyStop lifecycle hooks (before stopping server)
    await this.runHook('onProxyStop', interceptor =>
      interceptor.onProxyStop?.(bounds)
    );

    // 2. Stop server
    if (this.server) {
      await new Promise<void>((resolve) => {
        // Force-drain keep-alive sockets (e.g. Claude Desktop's persistent
        // connection) first; otherwise server.close() does not invoke its
        // callback until those connections idle out, which would hang the
        // daemon's in-process restart indefinitely.
        this.server!.closeAllConnections?.();
        this.server!.close(() => {
          logger.debug('[CodeMieProxy] Stopped');
          resolve();
        });
      });
    }

    // 3. Cleanup HTTP client
    this.httpClient.close();
  }

  /**
   * Handle incoming request - STREAMING ONLY
   *
   * Flow:
   * 1. Build context
   * 2. Run onRequest hooks
   * 3. Forward to upstream (get response headers)
   * 4. Run onResponseHeaders hooks
   * 5. Stream response body (with optional chunk hooks)
   * 6. Run onResponseComplete hooks
   *
   * NO BUFFERING!
   */
  private async handleRequest(
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> {
    const startTime = Date.now();

    // Liveness probe — answered before auth and before any plugin hook.
    // No upstream call, no token required. Used by `proxy status`, `connect`,
    // and the in-daemon ProxyWatcher to detect a dead socket.
    if (req.method === 'GET' && (req.url === '/health' || req.url === '/healthz')) {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      const analytics = this.interceptors.find((i) => i.healthStatus)?.healthStatus?.();
      res.end(JSON.stringify({
        status: 'ok',
        port: this.actualPort,
        startedAt: this.startedAt,
        pid: process.pid,
        ...(analytics ? { analytics } : {}),
      }));
      return;
    }

    let builtContext: ProxyContext | undefined;
    try {
      // 1. Build context
      const context = await this.buildContext(req);
      builtContext = context;

      // 1.5. Try handleRequest hooks (full custom handling, in priority order).
      // When a plugin handles the request (returns true), the standard pipeline
      // (onRequest → forward → onResponseHeaders → stream → onResponseComplete)
      // is ENTIRELY skipped. This is by design for traffic that targets different
      // upstream hosts (e.g., MCP auth servers vs LLM APIs). The handling plugin
      // owns all security guarantees for its traffic. See ProxyInterceptor.handleRequest
      // in types.ts for the full contract.
      for (const interceptor of this.interceptors) {
        if (interceptor.handleRequest && this.serves(interceptor, context)) {
          try {
            const handled = await interceptor.handleRequest(context, req, res, this.httpClient);
            if (handled) {
              logger.debug(`[proxy] Request fully handled by ${interceptor.name}`);
              return;
            }
          } catch (error) {
            // Route through the normal error pipeline so onError interceptors run
            await this.handleError(error, req, res, context);
            return;
          }
        }
      }

      // 2. Run onRequest interceptors (with early termination if blocked)
      await this.runHook('onRequest', interceptor =>
        interceptor.onRequest?.(context)
      , context);

      // 2.5. Check if request was blocked by any interceptor
      if (context.metadata.blocked) {
        const body = typeof context.metadata.blockedResponseBody === 'string'
          ? context.metadata.blockedResponseBody
          : JSON.stringify({ success: true });
        res.statusCode = typeof context.metadata.blockedStatusCode === 'number'
          ? context.metadata.blockedStatusCode
          : 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(body);
        logger.debug(`[proxy] Request blocked: ${context.url}`);
        return;
      }

      // 3. Forward request to upstream
      const targetUrl = context.targetUrl
        ? new URL(context.targetUrl)
        : this.buildTargetUrl(req.url!);
      context.targetUrl = targetUrl.toString();

      logger.info(
        '[proxy] Forwarding request to upstream',
        buildForwardingLogMetadata(context),
      );

      logger.debug(`[proxy] Forwarding request to upstream for ${context.requestId}`);
      let upstreamResponse = await this.httpClient.forward(targetUrl, {
        method: req.method!,
        headers: context.headers,
        body: context.requestBody || undefined
      });
      logger.debug(`[proxy] Received upstream response object for ${context.requestId}`);

      upstreamResponse = await this.runUpstreamResponseHooks(context, upstreamResponse, targetUrl, req.method!);

      // 4. Run onResponseHeaders hooks (BEFORE streaming)
      await this.runHook('onResponseHeaders', interceptor =>
        interceptor.onResponseHeaders?.(context, upstreamResponse.headers)
      , context);

      // 5. Stream response to client
      logger.debug(`[proxy] Starting response streaming for ${context.requestId}`);
      const metadata = await this.streamResponse(
        context,
        upstreamResponse,
        res,
        startTime
      );
      logger.debug(`[proxy] Response streaming completed for ${context.requestId}`, {
        statusCode: metadata.statusCode,
        bytesSent: metadata.bytesSent
      });

      // Diagnostic: warn on Bedrock 4xx to surface modify_params misconfiguration
      if (metadata.statusCode >= 400) {
        this.logBedrockUpstreamError(context, metadata.statusCode);
      }

      // 6. Run onResponseComplete hooks (AFTER streaming)
      logger.debug(`[proxy] Running onResponseComplete hooks for ${context.requestId}`);
      await this.runHook('onResponseComplete', interceptor =>
        interceptor.onResponseComplete?.(context, metadata)
      , context);
      logger.debug(`[proxy] All hooks completed for ${context.requestId}`);

      // 7. Final completion marker
      logger.debug(`[proxy] Request handling finished for ${context.requestId}`, {
        url: context.url,
        durationMs: Date.now() - context.requestStartTime
      });

    } catch (error) {
      logger.debug(`[proxy] Error during request handling:`, error);
      await this.handleError(error, req, res, builtContext);
    }
  }

  /**
   * Build proxy context from incoming request
   */
  private async buildContext(req: IncomingMessage): Promise<ProxyContext> {
    const requestBody = await this.readBody(req);

    // Prepare headers for forwarding
    const forwardHeaders: Record<string, string> = {};
    if (req.headers) {
      Object.entries(req.headers).forEach(([key, value]) => {
        if (key.toLowerCase() !== 'host' && key.toLowerCase() !== 'connection') {
          forwardHeaders[key] = Array.isArray(value) ? value[0] : value || '';
        }
      });
    }

    return {
      requestId: randomUUID(),
      sessionId: this.config.sessionId || 'unknown',
      agentName: this.config.clientType || 'unknown',
      method: req.method || 'GET',
      url: req.url || '/',
      headers: forwardHeaders,
      requestBody,
      requestStartTime: Date.now(),
      remotePort: req.socket?.remotePort,
      metadata: {}
    };
  }

  /**
   * Build target URL from request path
   */
  private buildTargetUrl(requestPath: string): URL {
    // Construct target URL by properly joining base URL with request path
    let targetUrlString: string;

    if (this.config.targetApiUrl.endsWith('/')) {
      targetUrlString = `${this.config.targetApiUrl}${requestPath.startsWith('/') ? requestPath.slice(1) : requestPath}`;
    } else {
      targetUrlString = `${this.config.targetApiUrl}${requestPath.startsWith('/') ? requestPath : '/' + requestPath}`;
    }

    return new URL(targetUrlString);
  }

  /**
   * Read request body as Buffer to preserve byte integrity
   * CRITICAL: Must use Buffer to avoid corrupting multi-byte UTF-8 characters
   */
  private async readBody(req: IncomingMessage): Promise<Buffer | null> {
    if (req.method !== 'POST' && req.method !== 'PUT' && req.method !== 'PATCH') {
      return null;
    }

    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
      });
      req.on('end', () => {
        resolve(chunks.length > 0 ? Buffer.concat(chunks) : null);
      });
      req.on('error', reject);
    });
  }

  /**
   * Stream response with optional chunk transformation; once the upstream ends or fails, the bytes
   * interceptors still hold are written before the downstream ends or the error propagates.
   */
  private async streamResponse(
    context: ProxyContext,
    upstream: IncomingMessage,
    downstream: ServerResponse,
    startTime: number
  ): Promise<ResponseMetadata> {
    // Set status and headers
    downstream.statusCode = upstream.statusCode || 200;
    logger.debug(`[proxy-stream] Set response status: ${upstream.statusCode} for ${context.requestId}`);

    for (const [key, value] of Object.entries(upstream.headers)) {
      if (!['transfer-encoding', 'connection'].includes(key.toLowerCase()) && value !== undefined) {
        downstream.setHeader(key, value);
      }
    }
    logger.debug(`[proxy-stream] Headers set for ${context.requestId}`);

    // Stream with optional chunk hooks
    let bytesSent = 0;
    let chunkCount = 0;

    logger.debug(`[proxy-stream] Starting chunk iteration for ${context.requestId}`);

    // Track upstream stream lifecycle
    upstream.on('end', () => {
      logger.debug(`[proxy-stream] Upstream 'end' event fired for ${context.requestId}`);
    });

    upstream.on('close', () => {
      logger.debug(`[proxy-stream] Upstream 'close' event fired for ${context.requestId}`);
    });

    // Track downstream connection state
    let downstreamClosed = false;
    downstream.on('close', () => {
      logger.debug(`[proxy-stream] Downstream connection closed during streaming for ${context.requestId}`);
      downstreamClosed = true;
    });

    downstream.on('finish', () => {
      logger.debug(`[proxy-stream] Downstream finished event for ${context.requestId}`);
    });

    downstream.on('error', (error) => {
      logger.debug(`[proxy-stream] Downstream error for ${context.requestId}:`, error);
    });

    try {
      for await (const chunk of upstream) {
        chunkCount++;
        let processedChunk: Buffer | null = Buffer.from(chunk);

        // Run onResponseChunk hooks (optional transform)
        for (const interceptor of this.interceptors) {
          if (interceptor.onResponseChunk && processedChunk && this.serves(interceptor, context)) {
            try {
              processedChunk = await interceptor.onResponseChunk(context, processedChunk);
            } catch (error) {
              logger.error(`[CodeMieProxy] Chunk hook error:`, error);
              // Continue streaming even if hook fails
            }
          }
        }

        // Write to client (if not filtered out)
        if (processedChunk) {
          downstream.write(processedChunk);
          bytesSent += processedChunk.length;
        }

        // Check if downstream disconnected
        if (downstreamClosed) {
          logger.debug(`[proxy-stream] Downstream closed, stopping chunk iteration for ${context.requestId}`);
          break;
        }
      }
      logger.debug(`[proxy-stream] Finished chunk iteration for ${context.requestId}. Total chunks: ${chunkCount}, bytes: ${bytesSent}`);
    } finally {
      // Runs on an upstream failure too, so the bytes interceptors hold reach the client before the error propagates.
      if (!downstreamClosed) {
        for (const interceptor of this.interceptors) {
          if (!interceptor.onResponseStreamEnd || !this.serves(interceptor, context)) continue;
          try {
            const held = await interceptor.onResponseStreamEnd(context);
            if (held && held.length > 0) {
              downstream.write(held);
              bytesSent += held.length;
            }
          } catch (error) {
            logger.error(`[CodeMieProxy] Stream end hook error:`, error);
          }
        }
      }
    }

    // Explicitly destroy upstream to ensure connection closes
    if (!upstream.destroyed) {
      logger.debug(`[proxy-stream] Destroying upstream stream for ${context.requestId}`);
      upstream.destroy();
    }

    logger.debug(`[proxy-stream] Calling downstream.end() for ${context.requestId}`);
    downstream.end();
    logger.debug(`[proxy-stream] downstream.end() completed for ${context.requestId}`);

    const durationMs = Date.now() - startTime;

    return {
      statusCode: upstream.statusCode || 200,
      statusMessage: upstream.statusMessage || 'OK',
      headers: upstream.headers,
      bytesSent,
      durationMs
    };
  }

  /** Whether an interceptor's request hooks run for this request: it lists no clients, or the request's client. */
  private serves(interceptor: ProxyInterceptor, context: ProxyContext): boolean {
    return !interceptor.clients || interceptor.clients.includes(context.agentName);
  }

  /**
   * Run interceptor hook safely (errors don't break flow)
   * With a request's context: only the interceptors that serve its client, checked at each one's turn
   * For onRequest hooks: stop execution if any plugin blocks the request
   */
  private async runHook(
    hookName: string,
    fn: (interceptor: ProxyInterceptor) => Promise<void> | void | undefined,
    context?: ProxyContext
  ): Promise<void> {
    for (const interceptor of this.interceptors) {
      if (context && !this.serves(interceptor, context)) continue;
      try {
        await fn(interceptor);

        // For onRequest hooks: check if request was blocked and stop early
        if (hookName === 'onRequest' && context?.metadata.blocked) {
          logger.debug(`[proxy] Request blocked by ${interceptor.name}, skipping remaining onRequest hooks`);
          break;
        }
      } catch (error) {
        // A ProxyError (e.g. AuthenticationError from the auth interceptors) is a deliberate,
        // typed failure that must abort the request — swallowing it here would forward the
        // request upstream with no auth header at all instead of failing closed. Plain Errors
        // are left alone: several request-normalizer plugins throw a bare Error as a
        // self-skip-this-plugin guard (e.g. "Plugin disabled for agent: ...") and rely on this
        // catch to continue with the remaining interceptors.
        if (hookName === 'onRequest' && error instanceof ProxyError) {
          throw error;
        }
        logger.error(`[CodeMieProxy] Hook ${hookName} error in ${interceptor.name}:`, error);
        // Continue with other interceptors
      }
    }
  }

  private async runUpstreamResponseHooks(
    context: ProxyContext,
    upstreamResponse: IncomingMessage,
    targetUrl: URL,
    method: string
  ): Promise<IncomingMessage> {
    let response = upstreamResponse;

    const tools: UpstreamResponseTools = {
      readBody: (incoming) => this.httpClient.readResponseBody(incoming),
      retry: (requestBody, retryTargetUrl) => this.httpClient.forward(
        retryTargetUrl ? new URL(retryTargetUrl) : targetUrl,
        {
          method,
          headers: context.headers,
          body: requestBody || undefined,
        }
      ),
      fromBuffer: (incoming, body) => this.createBufferedResponse(incoming, body),
    };

    for (const interceptor of this.interceptors) {
      if (!interceptor.onUpstreamResponse || !this.serves(interceptor, context)) {
        continue;
      }

      try {
        response = await interceptor.onUpstreamResponse(context, response, tools);
      } catch (error) {
        logger.error(`[CodeMieProxy] Upstream response hook error in ${interceptor.name}:`, error);
      }
    }

    return response;
  }

  private createBufferedResponse(source: IncomingMessage, body: Buffer): IncomingMessage {
    const readable = Readable.from(body) as IncomingMessage;

    readable.statusCode = source.statusCode;
    readable.statusMessage = source.statusMessage;
    readable.headers = {
      ...source.headers,
      'content-length': String(body.length),
    };

    return readable;
  }

  /**
   * Handle errors with proper status codes and structure; reported under the client of the request's context,
   * else (no context could be built) the proxy's own client type
   */
  private async handleError(
    error: unknown,
    req: IncomingMessage,
    res: ServerResponse,
    requestContext?: ProxyContext
  ): Promise<void> {
    // Check if this is a normal client disconnect (abort)
    const isAbortError = error && typeof error === 'object' &&
      ((error as any).isAborted ||
       (error as Error).message === 'aborted' ||
       (error as any).code === 'ECONNABORTED' ||
       (error as any).code === 'ERR_STREAM_PREMATURE_CLOSE');

    if (isAbortError) {
      // Client disconnected normally (user closed agent) - don't log or respond
      logger.debug('[proxy] Client disconnected');
      if (!res.headersSent) {
        res.end();
      }
      return;
    }

    // Build minimal context for error tracking
    const context: ProxyContext = {
      requestId: randomUUID(),
      sessionId: this.config.sessionId || 'unknown',
      agentName: requestContext?.agentName ?? (this.config.clientType || 'unknown'),
      method: req.method || 'GET',
      url: req.url || '/',
      headers: {},
      requestBody: null,
      requestStartTime: Date.now(),
      metadata: {}
    };

    // Run onError interceptors
    const errorObj = error instanceof Error ? error : new Error(String(error));
    for (const interceptor of this.interceptors) {
      if (interceptor.onError && this.serves(interceptor, context)) {
        try {
          await interceptor.onError(context, errorObj);
        } catch (interceptorError) {
          logger.error('Interceptor error:', interceptorError);
        }
      }
    }

    // Send structured error response (or destroy if headers already sent)
    if (!res.headersSent) {
      this.sendErrorResponse(res, error, context);
    } else {
      res.destroy();
    }
  }

  /**
   * Send error response to client
   */
  private sendErrorResponse(
    res: ServerResponse,
    error: unknown,
    context?: ProxyContext
  ): void {
    const proxyError = normalizeError(error, context ? {
      requestId: context.requestId,
      url: context.url
    } : undefined);

    res.statusCode = proxyError.statusCode;
    res.setHeader('Content-Type', 'application/json');

    res.end(JSON.stringify({
      error: proxyError.toJSON(),
      requestId: context?.requestId,
      timestamp: new Date().toISOString()
    }, null, 2));

    // Log error at appropriate level
    // NetworkError and TimeoutError are operational errors (not programming errors)
    // Log them at debug level to avoid noise in production logs
    if (proxyError instanceof NetworkError || proxyError instanceof TimeoutError) {
      logger.debug(`[proxy] Operational error: ${proxyError.message}`);
    } else {
      logger.error('[proxy] Error:', proxyError);
    }
  }

  /**
   * Emit a structured warn when a Bedrock request returns 4xx.
   * Helps admins diagnose UnsupportedParamsError caused by missing
   * litellm_settings.modify_params: true in the LiteLLM proxy config.
   */
  private logBedrockUpstreamError(context: ProxyContext, statusCode: number): void {
    try {
      const body = JSON.parse(context.requestBody?.toString() ?? '{}');
      const model = typeof body.model === 'string' ? body.model : undefined;
      if (
        model &&
        (model.startsWith('bedrock/') || model.includes('amazon') || model.includes('qwen'))
      ) {
        logger.warn(
          `[proxy] Upstream returned ${statusCode} for Bedrock model "${model}". ` +
          `If cause is UnsupportedParamsError, ensure litellm_settings.modify_params: true ` +
          `is configured and the LiteLLM proxy has been restarted.`,
          { requestId: context.requestId, model, statusCode }
        );
      }
    } catch {
      // diagnostic only — never throws
    }
  }

  /**
   * Find an available port for the proxy server
   */
  private async findAvailablePort(startPort: number = 3001): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = createServer();

      server.listen(0, 'localhost', () => {
        const address = server.address();
        const port = typeof address === 'object' && address ? address.port : startPort;

        server.close(() => {
          resolve(port);
        });
      });

      server.on('error', (error: any) => {
        if (error.code === 'EADDRINUSE') {
          resolve(this.findAvailablePort(startPort + 1));
        } else {
          reject(error);
        }
      });
    });
  }
}
