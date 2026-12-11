/**
 * Detects Claude Code auto-mode classifier calls at the proxy layer and records them as
 * `agent.usage.request` events, since they never produce a transcript line and would
 * otherwise vanish from spend analytics (EPMCDME-18309).
 *
 * Wires together four already-committed building blocks (read-only imports — none of their
 * files are modified here):
 *   Task 1 (`claude-classifier-usage.detection.js`) — detects a classifier request body via
 *                                                      the system-prompt marker + no-tools shape.
 *   Task 2 (`claude-classifier-usage.cwd.js`)        — resolves session cwd/template fields
 *                                                      from the on-disk hooks spool.
 *   Task 3 (`claude-classifier-usage.record.js`)     — builds the usage event + idempotency check.
 *   Task 4 (`claude-classifier-usage.pending.js`)    — holds/re-resolves a record pending a cwd.
 *
 * Only enabled for providers whose gateway cannot carry auto-mode's server-side classifier
 * review (`AUTO_MODE_SERVER_UNSUPPORTED_PROVIDERS`), where Claude Code falls back to its own
 * billed, client-side classifier calls instead.
 *
 * Priority 56 (right after `RoutingHeaderInjectorPlugin` at 55): for a non-SSE response, 55
 * already buffers the body and merges `x-litellm-*`/`x-codemie-routing-*` headers into it, but
 * leaves the original response headers in place — so `response.headers['x-litellm-model-name']`
 * is still readable here regardless, and the body merge is used only as a fallback.
 *
 * This plugin never writes the on-disk spool file directly. Delivery to the daemon always goes
 * through `forwardOtlpEventsToSpool`, because this plugin runs inside Claude Code's own
 * per-launch proxy process — a different OS process from the daemon that owns the hooks spool
 * (see docs/superpowers/tasks/2026-12-10-spend-reconciliation-otlp-model-name/task0-findings.md,
 * "two processes").
 */

import { IncomingMessage } from 'http';
import { ProxyPlugin, PluginContext, ProxyInterceptor, UpstreamResponseTools, ResponseMetadata } from './types.js';
import { ProxyContext, ProxyConfig, SessionAnalyticsDestination } from '../proxy-types.js';
import { logger } from '../../../../../utils/logger.js';
import { isClassifierRequest } from './claude-classifier-usage.detection.js';
import { resolveSessionCwd, resolveSessionHookFields } from './claude-classifier-usage.cwd.js';
import { buildClassifierUsageEvent } from './claude-classifier-usage.record.js';
import { decodeBody } from './session-rejection.js';
import {
  holdPendingClassifierUsage,
  holdUndeliveredClassifierUsage,
  hasPendingClassifierUsage,
  resolvePendingClassifierUsageForSession,
} from './claude-classifier-usage.pending.js';
import { AUTO_MODE_SERVER_UNSUPPORTED_PROVIDERS } from '@/agents/plugins/claude/claude-auto-mode-providers.js';
import { evaluateClaudeAnalyticsGate } from '@/agents/plugins/claude-code-otlp/claude-code-otlp.gate.js';
import { SessionProxyPolicy } from '@/agents/core/collection-policy.js';
import { isSafeSessionId } from '@/agents/core/session-id.js';
import { resolveEmailFromCredentials } from '@/agents/core/identity-resolver.js';
import { forwardOtlpEventsToSpool } from '@/agents/plugins/utils.js';
import type { AnalyticsDestination, AnalyticsIntake } from '@/cli/commands/shared/analytics-collection/destination.js';
import { CLAUDE_CODE_OTLP_AGENT_NAME } from '@/agents/plugins/claude-code-otlp/claude-code-otlp.constants.js';

/**
 * This session's analytics destination and the session proxy's own intake (address + per-launch
 * key), present exactly when the launch is an SSO session proxy with analytics configured
 * (`ProxyConfig.analyticsDestination`/`analyticsKey`) — never for a JWT launch (neither field is
 * ever set for one, `BaseAgentAdapter.buildProxyConfig`). Undefined for a launch whose owner never
 * resolved (deleted from `config` before the proxy started): callers keep the pre-#956 root-spool,
 * cwd-gated behaviour for that case, same as a launch with no session proxy at all.
 */
interface ClassifierSessionProxy {
  destination: SessionAnalyticsDestination;
  intake: AnalyticsIntake;
}

/** This session proxy's own base URL — the same value `BaseAgentAdapter` hands the launch as `CODEMIE_SESSION_ANALYTICS_URL` (`sso.proxy.ts`'s `gatewayUrl`), since this plugin runs inside that same process. */
function ownIntakeUrl(config: Pick<ProxyConfig, 'host' | 'port'>): string {
  return `http://${config.host || 'localhost'}:${config.port}`;
}

function resolveSessionProxy(config: ProxyConfig): ClassifierSessionProxy | undefined {
  if (!config.analyticsDestination || !config.analyticsKey) {
    return undefined;
  }
  return {
    destination: config.analyticsDestination,
    intake: { url: ownIntakeUrl(config), key: config.analyticsKey },
  };
}

/** Accumulated usage, in this plugin's internal camelCase names. */
interface ClassifierUsageAccumulator {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreation5mTokens: number;
  cacheCreation1hTokens: number;
  /** The aggregate of both cache-write TTLs, for usage blocks without the per-TTL split. */
  cacheCreationTotalTokens: number;
}

/** Narrows an `IncomingHttpHeaders` value (`string | string[] | undefined`) to a single string. */
function headerToString(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/**
 * Maps Anthropic's wire-shaped `usage` object (`input_tokens`, `output_tokens`,
 * `cache_read_input_tokens`, `cache_creation.ephemeral_5m_input_tokens`,
 * `cache_creation.ephemeral_1h_input_tokens`) onto this plugin's internal camelCase field
 * names. Only fields the object actually carries are included — shared by the non-SSE
 * (one-shot, full extraction) and SSE (per-field merge) paths.
 */
function mapAnthropicUsageFields(usage: Record<string, unknown>): Partial<ClassifierUsageAccumulator> {
  const out: Partial<ClassifierUsageAccumulator> = {};
  if (typeof usage.input_tokens === 'number') {
    out.inputTokens = usage.input_tokens;
  }
  if (typeof usage.output_tokens === 'number') {
    out.outputTokens = usage.output_tokens;
  }
  if (typeof usage.cache_read_input_tokens === 'number') {
    out.cacheReadTokens = usage.cache_read_input_tokens;
  }
  if (typeof usage.cache_creation_input_tokens === 'number') {
    out.cacheCreationTotalTokens = usage.cache_creation_input_tokens;
  }
  const cacheCreation = usage.cache_creation;
  if (typeof cacheCreation === 'object' && cacheCreation !== null) {
    const cc = cacheCreation as Record<string, unknown>;
    if (typeof cc.ephemeral_5m_input_tokens === 'number') {
      out.cacheCreation5mTokens = cc.ephemeral_5m_input_tokens;
    }
    if (typeof cc.ephemeral_1h_input_tokens === 'number') {
      out.cacheCreation1hTokens = cc.ephemeral_1h_input_tokens;
    }
  }
  return out;
}

/** Splits a buffer on the raw `\n` byte without decoding it, matching routing-header-injector.plugin.ts's approach. */
function splitBufferLines(chunk: Buffer): Buffer[] {
  const lines: Buffer[] = [];
  let start = 0;
  for (let i = 0; i < chunk.length; i++) {
    if (chunk[i] === 0x0a) {
      lines.push(chunk.subarray(start, i));
      start = i + 1;
    }
  }
  lines.push(chunk.subarray(start));
  return lines;
}

export class ClaudeClassifierUsagePlugin implements ProxyPlugin {
  id = '@codemie/proxy-claude-classifier-usage';
  name = 'Claude Classifier Usage';
  version = '1.0.0';
  priority = 56; // Right after RoutingHeaderInjectorPlugin (55)

  async createInterceptor(context: PluginContext): Promise<ProxyInterceptor> {
    if (!AUTO_MODE_SERVER_UNSUPPORTED_PROVIDERS.has(context.config.provider ?? '')) {
      throw new Error(
        `claude-classifier-usage disabled: provider "${context.config.provider ?? ''}" not in AUTO_MODE_SERVER_UNSUPPORTED_PROVIDERS`
      );
    }
    return new ClaudeClassifierUsageInterceptor(context);
  }
}

class ClaudeClassifierUsageInterceptor implements ProxyInterceptor {
  name = 'claude-classifier-usage';

  constructor(private readonly context: PluginContext) {}

  async onRequest(context: ProxyContext): Promise<void> {
    const sessionId = context.headers['x-claude-code-session-id'];
    if (sessionId && isSafeSessionId(sessionId) && hasPendingClassifierUsage(sessionId)) {
      // Fire-and-forget: the only re-resolution trigger left after removing the earlier
      // daemon-side design — fires for ANY request in a session with something pending,
      // not only classifier requests.
      void resolvePendingClassifierUsageForSession(sessionId).catch((err) => {
        logger.debug(`[claude-classifier-usage] pending resolution failed: ${err}`);
      });
    }

    if (!context.headers['content-type']?.includes('application/json') || !context.requestBody) {
      return;
    }

    let parsedBody: Record<string, unknown>;
    try {
      parsedBody = JSON.parse(context.requestBody.toString('utf-8'));
    } catch {
      return;
    }

    const isClassifierCall = isClassifierRequest(parsedBody);
    context.metadata.isClassifierCall = isClassifierCall;
    if (isClassifierCall) {
      context.metadata.classifierRequestId = context.requestId;
      context.metadata.classifierModelRaw = typeof parsedBody.model === 'string' ? parsedBody.model : '';
    }
  }

  async onUpstreamResponse(
    context: ProxyContext,
    response: IncomingMessage,
    tools: UpstreamResponseTools
  ): Promise<IncomingMessage> {
    if (!context.metadata.isClassifierCall) {
      return response;
    }

    // A failed call is never recorded, like the transcript producer's API-error requests: it carries
    // no usage and would only inflate the session's request count (each retry included).
    if ((response.statusCode ?? 200) >= 300) {
      context.metadata.isClassifierCall = false;
      return response;
    }

    // Read the model header first, before anything else — the fallback (body field,
    // non-SSE only) is applied only once the body is parsed below.
    context.metadata.classifierModel = headerToString(
      response.headers['x-litellm-model-name']
    );

    const contentType = String(response.headers['content-type'] ?? '').toLowerCase();
    if (contentType.includes('text/event-stream')) {
      // Streaming: defer everything to onResponseChunk, never buffer the stream.
      return response;
    }

    let body: Buffer;
    try {
      body = await tools.readBody(response);
    } catch (error) {
      logger.debug(`[claude-classifier-usage] failed reading classifier response body: ${error}`);
      return response;
    }

    let parsed: Record<string, unknown> = {};
    try {
      // The proxy forwards the client's Accept-Encoding, so the body may arrive compressed.
      parsed = JSON.parse(decodeBody(response, body));
    } catch (error) {
      // Undecodable or not JSON — leave classifierUsageComplete unset, nothing to extract.
      logger.debug(`[claude-classifier-usage] unreadable classifier response, not recorded: ${error}`);
      return tools.fromBuffer(response, body);
    }

    if (parsed.type === 'error') {
      return tools.fromBuffer(response, body);
    }

    if (!context.metadata.classifierModel) {
      const fallback = parsed['x-litellm-model-name'];
      if (typeof fallback === 'string') {
        context.metadata.classifierModel = fallback;
      }
    }

    const usageRaw =
      typeof parsed.usage === 'object' && parsed.usage !== null
        ? (parsed.usage as Record<string, unknown>)
        : {};
    context.metadata.classifierUsage = mapAnthropicUsageFields(usageRaw);
    context.metadata.classifierStopReason = typeof parsed.stop_reason === 'string' ? parsed.stop_reason : '';
    context.metadata.classifierUsageComplete = true;

    return tools.fromBuffer(response, body);
  }

  async onResponseChunk(context: ProxyContext, chunk: Buffer): Promise<Buffer> {
    if (!context.metadata.isClassifierCall) {
      return chunk;
    }

    // A line cut by a chunk boundary is held until its end arrives; the chunk itself passes through.
    const held = context.metadata.classifierSseTail as Buffer | undefined;
    const lines = splitBufferLines(held ? Buffer.concat([held, chunk]) : chunk);
    context.metadata.classifierSseTail = lines.pop();

    for (const lineBuf of lines) {
      const line = lineBuf.toString('utf-8');
      if (!line.startsWith('data: ')) {
        continue;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(line.slice(6));
      } catch {
        // Not JSON (e.g. `[DONE]`) — left alone.
        continue;
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        continue;
      }
      const event = parsed as Record<string, unknown>;

      if (event.type === 'message_start') {
        const message = event.message;
        if (typeof message === 'object' && message !== null) {
          const usage = (message as Record<string, unknown>).usage;
          if (typeof usage === 'object' && usage !== null) {
            this.mergeClassifierUsage(context, usage as Record<string, unknown>);
          }
        }
        continue;
      }

      if (event.type === 'message_delta') {
        const usage = event.usage;
        if (typeof usage === 'object' && usage !== null) {
          this.mergeClassifierUsage(context, usage as Record<string, unknown>);
        }
        continue;
      }

      if (event.type === 'message_stop') {
        context.metadata.classifierUsageComplete = true;
        continue;
      }

      if (event.type === 'error') {
        // A mid-stream error is a failed call too: stop processing it, so it is never finalized.
        context.metadata.isClassifierCall = false;
        continue;
      }
    }

    return chunk;
  }

  async onResponseComplete(context: ProxyContext, _metadata: ResponseMetadata): Promise<void> {
    if (!context.metadata.isClassifierCall || !context.metadata.classifierUsageComplete) {
      return;
    }
    // Fire-and-forget: the response has already been sent by the time this hook fires.
    void this.finalizeClassifierUsage(context).catch((err) => {
      logger.debug(`[claude-classifier-usage] finalize failed: ${err}`);
    });
  }

  /** Per-field merge of an SSE event's `usage` object into the accumulated classifier usage. */
  private mergeClassifierUsage(context: ProxyContext, usage: Record<string, unknown>): void {
    const current = (context.metadata.classifierUsage ?? {}) as Partial<ClassifierUsageAccumulator>;
    context.metadata.classifierUsage = { ...current, ...mapAnthropicUsageFields(usage) };
  }

  /**
   * Finalizes a detected classifier call: builds the usage event (Task 3) and delivers it.
   *
   * Three launches, per `ClassifierSessionProxy`'s doc comment (EPMCDME-18309, #956 fix-up):
   * - JWT (`authMethod === 'jwt'`): no hooks/OTel are sent for this launch at all — record nothing.
   * - Session proxy (`analyticsDestination`+`analyticsKey` present): always tracked, exactly like
   *   the main usage write this same proxy makes (`OtlpIntake.inSessionSegment`, no cwd gate) —
   *   resolved from this session's own spool segment and delivered straight to this proxy's own
   *   intake (`forwardOtlpEventsToSpool`'s `destination`/`intake`), never the shared daemon.
   * - Neither (the pre-#956 background path, or an SSO launch whose owner never resolved): the
   *   original root-spool, cwd-gated behaviour, holding on an unresolved cwd (Task 4).
   *
   * Private so tests can await it directly instead of racing the fire-and-forget call made from
   * `onResponseComplete`.
   */
  private async finalizeClassifierUsage(context: ProxyContext): Promise<void> {
    const sessionId = context.headers['x-claude-code-session-id'];
    if (!sessionId || !isSafeSessionId(sessionId)) {
      return;
    }

    if (this.context.config.authMethod === 'jwt') {
      return;
    }

    const sessionProxy = resolveSessionProxy(this.context.config);
    const requestId = context.metadata.classifierRequestId as string;
    const usage = (context.metadata.classifierUsage ?? {}) as Partial<ClassifierUsageAccumulator>;
    const event = buildClassifierUsageEvent({
      sessionId,
      requestId,
      model: (context.metadata.classifierModel as string | undefined) ?? (context.metadata.classifierModelRaw as string | undefined) ?? '',
      modelRaw: (context.metadata.classifierModelRaw as string | undefined) ?? '',
      usage: {
        inputTokens: usage.inputTokens ?? 0,
        outputTokens: usage.outputTokens ?? 0,
        cacheReadTokens: usage.cacheReadTokens ?? 0,
        // Without the 5m split, the aggregate's remainder is 5m, as in the transcript parser.
        cacheCreation5mTokens:
          usage.cacheCreation5mTokens ??
          Math.max((usage.cacheCreationTotalTokens ?? 0) - (usage.cacheCreation1hTokens ?? 0), 0),
        cacheCreation1hTokens: usage.cacheCreation1hTokens ?? 0,
      },
      stopReason: (context.metadata.classifierStopReason as string | undefined) ?? '',
      isApiError: false,
      timestamp: new Date().toISOString(),
      templateFields: await resolveSessionHookFields(sessionId, sessionProxy?.destination),
      fallbackEmail: resolveEmailFromCredentials(this.context.credentials ?? null),
    });

    if (sessionProxy) {
      await this.deliverThroughSessionProxy(sessionId, requestId, event, sessionProxy);
      return;
    }

    const cwd = await resolveSessionCwd(sessionId);
    if (cwd === undefined) {
      holdPendingClassifierUsage(sessionId, requestId, event);
      return;
    }

    const decision = await evaluateClaudeAnalyticsGate(cwd);
    if (!decision.tracked) {
      return;
    }

    const deliver = (): Promise<boolean> => forwardOtlpEventsToSpool([event], CLAUDE_CODE_OTLP_AGENT_NAME);
    if (!(await deliver())) {
      holdUndeliveredClassifierUsage(sessionId, requestId, event, { deliver });
    }
  }

  /**
   * Behaviour 8: delivers a built classifier-usage event through a session-proxy launch's own
   * intake. SessionProxyPolicy's `alwaysTracked()` answers the same choke point the background
   * path below calls, without ever reading its `cwd` argument — so `cwd` is passed as `undefined`
   * here, not resolved and left unused: this session-proxy path never needs cwd for the gate,
   * exactly like the main usage write this same session proxy already makes unconditionally.
   */
  private async deliverThroughSessionProxy(
    sessionId: string,
    requestId: string,
    event: Record<string, unknown>,
    sessionProxy: ClassifierSessionProxy
  ): Promise<void> {
    const decision = await evaluateClaudeAnalyticsGate(undefined, new SessionProxyPolicy());
    if (!decision.tracked) {
      return;
    }
    const destination: AnalyticsDestination = { ...sessionProxy.destination, source: 'session-proxy' };
    const deliver = (): Promise<boolean> =>
      forwardOtlpEventsToSpool([event], CLAUDE_CODE_OTLP_AGENT_NAME, { destination, intake: sessionProxy.intake });
    if (!(await deliver())) {
      holdUndeliveredClassifierUsage(sessionId, requestId, event, { deliver, destination: sessionProxy.destination });
    }
  }
}
