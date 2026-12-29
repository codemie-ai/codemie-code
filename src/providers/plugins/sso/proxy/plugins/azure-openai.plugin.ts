/**
 * Azure OpenAI Proxy Plugin
 * Priority: 18 (runs after per-client normalizers and RequestSanitizer at 14-17,
 * before HeaderInjection at 20).
 *
 * Handles:
 * - Anthropic Messages routing (`/anthropic/v1/...`) and 503 -> 400 translation
 * - Model-list routing (`/openai/deployments` <-> `/openai/v1/models`)
 * - Non-chat OpenAI operations (`embeddings`, `completions`, `images`, `audio`)
 * - Automatic Chat <-> Responses wire/transport negotiation, bridging, and retries
 *
 * | Harness wire | Azure wire | Azure transport | Behavior |
 * | --- | --- | --- | --- |
 * | Chat | Chat | classic | Native classic Chat |
 * | Chat | Chat | v1 | Native v1 Chat |
 * | Chat | Responses | v1 | Chat -> Responses bridge |
 * | Responses | Responses | v1 | Native v1 Responses |
 * | Responses | Chat | v1 | Responses -> v1 Chat bridge |
 * | Responses | Chat | classic | Responses -> classic Chat bridge |
 */

import type { IncomingHttpHeaders, IncomingMessage } from 'http';
import type { ProxyPlugin, PluginContext, ProxyInterceptor, UpstreamResponseTools } from './types.js';
import type { ProxyContext } from '../proxy-types.js';
import { ConfigurationError } from '@/utils/errors.js';
import { logger } from '@/utils/logger.js';
import {
  applyAzureAnthropicAuthHeaders,
  applyAzureHeaders,
  buildAzureAnthropicTargetUrl,
  buildAzureModelListUrl,
  buildAzureTargetUrl,
  detectAzureHarnessWire,
  getAzureRouteCandidates,
  isAzureAnthropicRequest,
  resolveAzureRequestRoute,
  type AzureHarnessWire,
  type AzureRouteCandidate,
  type AzureRoutingConfig,
  type AzureTransport,
} from '@/providers/plugins/azure-openai/azure-openai-routing.js';
import {
  convertChatRequestToResponses,
  convertChatResponseToResponses,
  convertResponsesRequestToChat,
  convertResponsesResponseToChat,
  flushAzureSseChunk,
  isAzureRouteUnsupported,
  transformAzureSseChunk,
  type AzureSseTransformState,
} from '@/providers/plugins/azure-openai/azure-openai-protocol.js';
import {
  applyAzureOpenAIWirePolicy,
  type AzureOpenAITransport,
  type AzureOpenAIWire,
} from '@/providers/plugins/azure-openai/azure-openai-sanitizer.js';
import {
  AZURE_OPENAI_PROVIDER,
  LOCAL_URL_BASE,
  buildAzureRoutingConfig,
  decodeErrorBody,
  failClosedOnConfigError,
  jsonErrorResponse,
  isAzureRouteCandidate,
  readRequestModel,
} from './azure-openai-shared.js';

const CANDIDATES_KEY = 'azureRouteCandidates';
const CANDIDATE_INDEX_KEY = 'azureRouteCandidateIndex';
const ORIGINAL_BODY_KEY = 'azureOriginalRequestBody';
const CACHE_KEY = 'azureRouteCacheKey';
const STREAM_KEY = 'azureStreamingRequest';
const SSE_KEY = 'azureSseTransformState';
const MODEL_LIST_TRANSPORTS_KEY = 'azureModelListTransports';
const MODEL_LIST_INDEX_KEY = 'azureModelListIndex';
const MAX_ROUTE_CACHE_ENTRIES = 64;
const ANTHROPIC_NOT_SUPPORTED = /anthropic messages not supported/i;

export class AzureOpenAIProxyPlugin implements ProxyPlugin {
  id = '@codemie/proxy-azure-openai';
  name = 'Azure OpenAI Proxy';
  version = '1.0.0';
  priority = 18;

  async createInterceptor(context: PluginContext): Promise<ProxyInterceptor> {
    if (context.config.provider !== AZURE_OPENAI_PROVIDER) {
      return { name: 'azure-openai' };
    }

    const config = buildAzureRoutingConfig(context);
    return new AzureOpenAIProxyInterceptor(config);
  }
}

class AzureOpenAIProxyInterceptor implements ProxyInterceptor {
  name = 'azure-openai';
  private readonly routeCache = new Map<string, number>();
  private readonly modelListCache = new Map<string, number>();
  private readonly bridgeNoticeKeys = new Set<string>();

  constructor(private readonly config: AzureRoutingConfig) {}

  async onRequest(context: ProxyContext): Promise<void> {
    try {
      await this.prepare(context);
    } catch (error) {
      failClosedOnConfigError(error);
    }
  }

  private async prepare(context: ProxyContext): Promise<void> {
    const requestUrl = new URL(context.url, LOCAL_URL_BASE);

    // 1. Anthropic Messages wire (Claude Code): same endpoint, Azure `/anthropic` root.
    if (isAzureAnthropicRequest(requestUrl.pathname, context.headers)) {
      context.targetUrl = buildAzureAnthropicTargetUrl(this.config, requestUrl);
      applyAzureAnthropicAuthHeaders(context.headers, this.config);
      context.metadata.azureHarnessWire = 'anthropic';
      context.metadata.azureWire = 'anthropic';
      context.metadata.azureAnthropicDeployment = readRequestModel(context.requestBody) || this.config.deployment;
      return;
    }

    const route = resolveAzureRequestRoute(requestUrl.pathname);

    // 2. Model / deployment listing routes
    if (route.isModelList) {
      const transports = getModelListTransports(this.config.mode || 'auto');
      const cacheKey = 'models';
      const cachedIndex = Math.min(this.modelListCache.get(cacheKey) || 0, transports.length - 1);
      context.metadata[MODEL_LIST_TRANSPORTS_KEY] = transports;
      context.metadata[MODEL_LIST_INDEX_KEY] = cachedIndex;
      context.metadata.azureRouteFallback = cachedIndex > 0;
      context.metadata.azureRouteDecision = cachedIndex > 0 ? 'fallback' : 'configured';
      prepareModelListCandidate(context, this.config, transports[cachedIndex], cachedIndex);
      return;
    }

    if (!route.operation) {
      return;
    }

    const requestModel = readRequestModel(context.requestBody);
    const deployment = route.pathDeployment || requestModel || this.config.deployment;
    if (!deployment) {
      throw new ConfigurationError(
        'Azure OpenAI deployment is missing. Configure model in the profile or provide model in the request.',
      );
    }

    const harnessWire = detectAzureHarnessWire(requestUrl.pathname);

    // 3. Non-chat/responses OpenAI operations (embeddings, completions, images, audio)
    if (!harnessWire) {
      const transport = this.config.mode === 'v1' ? 'v1' : 'classic';
      const directCandidate: AzureRouteCandidate = {
        harnessWire: 'chat',
        azureWire: 'chat',
        transport,
        bridged: false,
      };
      context.metadata.azureOperation = route.operation;
      context.metadata.azureTransport = transport;
      context.metadata.azureDeployment = deployment;
      context.targetUrl = buildAzureTargetUrl(
        this.config,
        directCandidate,
        requestUrl,
        deployment,
        route.operation,
      );
      applyAzureHeaders(context.headers, this.config, transport);
      return;
    }

    // 4. Chat / Responses operations with route negotiation + optional bridging
    const candidates = getAzureRouteCandidates(harnessWire, this.config.mode || 'auto');
    if (candidates.length === 0) return;

    const cacheKey = `${harnessWire}:${deployment}`;
    const cachedIndex = Math.min(this.routeCache.get(cacheKey) || 0, candidates.length - 1);
    const candidate = candidates[cachedIndex];
    context.metadata.azureOperation = route.operation;

    const hasJsonBody = Boolean(
      context.requestBody && context.headers['content-type']?.includes('application/json'),
    );
    if (!hasJsonBody) {
      context.metadata.azureDeployment = deployment;
      context.metadata.azureHarnessWire = candidate.harnessWire;
      context.metadata.azureWire = candidate.azureWire;
      context.metadata.azureTransport = candidate.transport;
      context.targetUrl = buildAzureTargetUrl(
        this.config,
        candidate,
        requestUrl,
        deployment,
        route.operation,
      );
      applyAzureHeaders(context.headers, this.config, candidate.transport);
      return;
    }

    context.metadata[CANDIDATES_KEY] = candidates;
    context.metadata[CANDIDATE_INDEX_KEY] = cachedIndex;
    context.metadata[ORIGINAL_BODY_KEY] = context.requestBody;
    context.metadata[CACHE_KEY] = cacheKey;
    context.metadata[STREAM_KEY] = isStreamingRequest(context.requestBody);

    context.metadata.azureRouteFallback = cachedIndex > 0;
    context.metadata.azureRouteDecision = cachedIndex > 0 ? 'fallback' : 'configured';
    prepareCandidate(context, this.config, candidate, cachedIndex, deployment, route.operation);
    this.announceBridgeActivation(context, candidate, deployment, cachedIndex > 0 ? 'fallback' : 'configured');
  }

  async onResponseHeaders(context: ProxyContext, headers: IncomingHttpHeaders): Promise<void> {
    if (!context.metadata.azureBridged) return;
    const contentType = headers['content-type'];
    context.metadata.azureSse = typeof contentType === 'string'
      ? contentType.toLowerCase().includes('text/event-stream')
      : false;
  }

  async onUpstreamResponse(
    context: ProxyContext,
    response: IncomingMessage,
    tools: UpstreamResponseTools,
  ): Promise<IncomingMessage> {
    if (context.metadata.azureWire === 'anthropic') {
      return this.handleAnthropicResponse(context, response, tools);
    }

    try {
      return await this.negotiate(context, response, tools);
    } catch (error) {
      if (!(error instanceof UpstreamRetryError)) throw error;
      // The original response body was already consumed; the hook runner would otherwise hand it
      // to the client as an empty stream.
      logger.warn(`[${context.agentName}] Azure route retry failed: ${error.message}`);
      context.metadata.azureRetryFailed = true;
      return jsonErrorResponse(tools, response, 502, 'Bad Gateway', JSON.stringify({
        error: { type: 'api_error', code: 'AZURE_RETRY_FAILED', message: `Azure route retry failed: ${error.message}` },
      }));
    }
  }

  /**
   * Claude Code against a deployment that has no Anthropic interface: the gateway answers
   * 503 and the client retries it until its timeout. A 400 in the Anthropic error shape is
   * final for the client and tells the user what to change.
   */
  private async handleAnthropicResponse(
    context: ProxyContext,
    response: IncomingMessage,
    tools: UpstreamResponseTools,
  ): Promise<IncomingMessage> {
    if (response.statusCode !== 503) {
      return response;
    }

    const raw = await tools.readBody(response);
    const text = (await decodeErrorBody(response, raw))?.toString('utf-8');
    if (!text || !ANTHROPIC_NOT_SUPPORTED.test(text)) {
      return tools.fromBuffer(response, raw);
    }

    const deployment = context.metadata.azureAnthropicDeployment;
    const name = typeof deployment === 'string' && deployment ? `"${deployment}"` : 'the selected deployment';
    const message = `Azure deployment ${name} does not support the Anthropic Messages wire that Claude Code uses `
      + '(the gateway reported: Anthropic messages not supported for this deployment type). '
      + 'Choose a Claude deployment (claude-*), or use a client that speaks OpenAI Chat/Responses for this model. '
      + 'Routing Claude Code to non-Anthropic models needs an external translating gateway such as LiteLLM, which is not supported here.';
    context.metadata.azureAnthropicUnsupported = true;
    logger.warn(`[${context.agentName}] ${message}`);

    return jsonErrorResponse(tools, response, 400, 'Bad Request', JSON.stringify({
      type: 'error',
      error: { type: 'invalid_request_error', message },
    }));
  }

  private async negotiate(
    context: ProxyContext,
    response: IncomingMessage,
    tools: UpstreamResponseTools,
  ): Promise<IncomingMessage> {
    const modelListTransports = getModelListTransportsFromContext(context);
    if (modelListTransports.length > 0) {
      return this.negotiateModelList(context, response, tools, modelListTransports);
    }

    const candidates = getCandidates(context);
    let currentIndex = getCandidateIndex(context);
    if (!candidates[currentIndex]) return response;

    let currentResponse = response;

    while (true) {
      const current = candidates[currentIndex];
      const statusCode = currentResponse.statusCode;
      let responseBody: Buffer | undefined;
      if (statusCode !== undefined && statusCode >= 400) {
        responseBody = await tools.readBody(currentResponse);
      }
      const decodedErrorBody = responseBody ? await decodeErrorBody(currentResponse, responseBody) : undefined;
      const errorBody = decodedErrorBody?.toString('utf-8') ?? '';

      if (statusCode === 400 && current.azureWire === 'chat' && !context.metadata.azureTokenParameterRetried) {
        const retryBody = buildTokenParameterRetryBody(context.requestBody, decodedErrorBody);
        if (retryBody) {
          context.metadata.azureTokenParameterRetried = true;
          context.requestBody = retryBody;
          for (const header of Object.keys(context.headers)) {
            if (header.toLowerCase() === 'content-length') {
              context.headers[header] = String(retryBody.length);
            }
          }
          context.headers['content-length'] = String(retryBody.length);
          logger.warn(`[${context.agentName}] Azure rejected max_tokens; retrying once with max_completion_tokens and the same budget.`);
          currentResponse = await retryUpstream(tools, retryBody, context.targetUrl);
          continue;
        }
      }

      if (statusCode === 400 && !context.metadata.azureReasoningEffortRetried) {
        const effortRetry = buildReasoningEffortRetryBody(context.requestBody, decodedErrorBody);
        if (effortRetry) {
          context.metadata.azureReasoningEffortRetried = true;
          context.metadata.azureReasoningEffortDropped = effortRetry.dropped;
          context.metadata.azureWireDegraded = true;
          context.requestBody = effortRetry.body;
          context.headers['content-length'] = String(effortRetry.body.length);
          logger.warn(
            `[${context.agentName}] Azure deployment "${String(context.metadata.azureDeployment || 'unknown')}" rejected reasoning effort (${effortRetry.dropped}); `
            + `retrying once WITHOUT it - the request runs with the model default effort. Gateway said: ${effortRetry.reason}`,
          );
          currentResponse = await retryUpstream(tools, effortRetry.body, context.targetUrl);
          continue;
        }
      }

      if (isAzureRouteUnsupported(statusCode, errorBody)) {
        if (currentIndex + 1 < candidates.length) {
          const nextIndex = currentIndex + 1;
          const next = candidates[nextIndex];
          const deployment = String(context.metadata.azureDeployment || this.config.deployment || '');
          this.setCachedRoute(String(context.metadata[CACHE_KEY] || ''), nextIndex);
          context.metadata.azureRouteFallback = true;
          context.metadata.azureRouteDecision = 'fallback';
          context.metadata.azureRouteFallbackFrom = describeCandidate(current);
          context.metadata.azureRouteFallbackTo = describeCandidate(next);
          prepareCandidate(
            context,
            this.config,
            next,
            nextIndex,
            deployment,
            resolveAzureRequestRoute(new URL(context.url, LOCAL_URL_BASE).pathname).operation,
          );
          this.announceBridgeActivation(context, next, deployment, 'fallback');
          if (context.metadata.blocked) {
            return jsonErrorResponse(
              tools,
              currentResponse,
              typeof context.metadata.blockedStatusCode === 'number' ? context.metadata.blockedStatusCode : 400,
              'Bad Request',
              String(context.metadata.blockedResponseBody || '{}'),
            );
          }
          currentResponse = await retryUpstream(tools, context.requestBody || Buffer.from('{}', 'utf-8'), context.targetUrl);
          currentIndex = nextIndex;
          context.metadata[CANDIDATE_INDEX_KEY] = currentIndex;
          continue;
        }

        return tools.fromBuffer(currentResponse, responseBody || Buffer.from('', 'utf-8'));
      }

      if (current.bridged && !isStreamingRequestFromContext(context) && (statusCode || 0) < 400) {
        responseBody = await tools.readBody(currentResponse);
        const converted = convertResponseBody(responseBody, current.harnessWire, current.azureWire);
        if (converted) return tools.fromBuffer(currentResponse, converted);
      }

      return responseBody ? tools.fromBuffer(currentResponse, responseBody) : currentResponse;
    }
  }

  private setCachedRoute(cacheKey: string, candidateIndex: number): void {
    if (!cacheKey) return;
    if (this.routeCache.has(cacheKey)) {
      this.routeCache.delete(cacheKey);
    } else if (this.routeCache.size >= MAX_ROUTE_CACHE_ENTRIES) {
      const oldestKey = this.routeCache.keys().next().value;
      if (oldestKey !== undefined) this.routeCache.delete(oldestKey);
    }
    this.routeCache.set(cacheKey, candidateIndex);
  }

  private announceBridgeActivation(
    context: ProxyContext,
    candidate: AzureRouteCandidate,
    deployment: string,
    reason: 'configured' | 'fallback',
  ): void {
    if (!candidate.bridged) return;

    const noticeKey = `${deployment}:${candidate.harnessWire}:${candidate.azureWire}:${candidate.transport}`;
    if (this.bridgeNoticeKeys.has(noticeKey)) return;
    this.bridgeNoticeKeys.add(noticeKey);

    const harnessName = candidate.harnessWire === 'responses' ? 'Responses' : 'Chat';
    const azureName = candidate.azureWire === 'responses' ? 'Responses' : 'Chat';
    const message = reason === 'fallback'
      ? 'native Azure route was unavailable; protocol fallback activated'
      : `azureApiMode=${this.config.mode || 'auto'} selected the bridge`;
    const diagnostic = reason === 'fallback' ? 'route-fallback' : 'configured-bridge';

    logger.warn(
      `[${context.agentName}][${diagnostic}] Azure ${harnessName} <-> ${azureName} protocol bridge enabled for deployment "${deployment}" on ${candidate.transport} transport: ${message}. Requests and responses will be converted between wire formats.`,
    );
  }

  private async negotiateModelList(
    context: ProxyContext,
    response: IncomingMessage,
    tools: UpstreamResponseTools,
    transports: AzureTransport[],
  ): Promise<IncomingMessage> {
    let currentIndex = getModelListIndex(context);
    let currentResponse = response;

    while (true) {
      const statusCode = currentResponse.statusCode;
      const rawBody = statusCode !== undefined && statusCode >= 400
        ? await tools.readBody(currentResponse)
        : undefined;
      const errorBody = rawBody ? (await decodeErrorBody(currentResponse, rawBody))?.toString('utf-8') ?? '' : '';

      if (!isAzureRouteUnsupported(statusCode, errorBody)) {
        return rawBody ? tools.fromBuffer(currentResponse, rawBody) : currentResponse;
      }

      if (currentIndex + 1 >= transports.length) {
        return tools.fromBuffer(currentResponse, rawBody || Buffer.alloc(0));
      }

      const previousTransport = transports[currentIndex];
      currentIndex++;
      this.modelListCache.set('models', currentIndex);
      context.metadata[MODEL_LIST_INDEX_KEY] = currentIndex;
      context.metadata.azureRouteFallback = true;
      context.metadata.azureRouteDecision = 'fallback';
      context.metadata.azureRouteFallbackFrom = `model-list/${previousTransport}`;
      context.metadata.azureRouteFallbackTo = `model-list/${transports[currentIndex]}`;
      logger.warn(
        `[${context.agentName}][route-fallback] Azure model-list route changed from ${previousTransport} to ${transports[currentIndex]} transport.`,
      );
      prepareModelListCandidate(context, this.config, transports[currentIndex], currentIndex);
      currentResponse = await retryUpstream(tools, context.requestBody || Buffer.alloc(0), context.targetUrl);
    }
  }

  async onResponseChunk(context: ProxyContext, chunk: Buffer): Promise<Buffer | null> {
    const candidates = getCandidates(context);
    const current = candidates[getCandidateIndex(context)];
    if (!current?.bridged || !context.metadata.azureSse) return chunk;

    const state = getSseState(context);
    const direction = current.harnessWire === 'chat'
      ? 'responses-to-chat'
      : 'chat-to-responses';
    const transformed = transformAzureSseChunk(chunk, direction, state);
    this.reportBridgeDegradation(context, state);
    return transformed;
  }

  async onResponseStreamEnd(context: ProxyContext): Promise<Buffer | null> {
    const candidates = getCandidates(context);
    const current = candidates[getCandidateIndex(context)];
    if (!current?.bridged || !context.metadata.azureSse) return null;

    const state = getSseState(context);
    const direction = current.harnessWire === 'chat'
      ? 'responses-to-chat'
      : 'chat-to-responses';
    const tail = flushAzureSseChunk(state, direction);
    this.reportBridgeDegradation(context, state);
    return tail;
  }

  private reportBridgeDegradation(
    context: ProxyContext,
    state: AzureSseTransformState,
  ): void {
    if (!state.degradedEvents || state.degradedEvents.length === 0) return;

    const reported = Array.isArray(context.metadata.azureBridgeDegradedEvents)
      ? context.metadata.azureBridgeDegradedEvents.filter((value): value is string => typeof value === 'string')
      : [];
    const newEvents = state.degradedEvents.filter(event => !reported.includes(event));
    if (newEvents.length === 0) return;

    context.metadata.azureBridgeDegraded = true;
    context.metadata.azureBridgeDegradedEvents = [...reported, ...newEvents];
    logger.warn(
      `[${context.agentName}] Azure protocol bridge could not represent Responses SSE events: ${newEvents.join(', ')}`,
    );
  }
}

/** Raised when a route/parameter retry could not reach the upstream. */
class UpstreamRetryError extends Error {}

async function retryUpstream(
  tools: UpstreamResponseTools,
  body: Buffer,
  targetUrl?: string,
): Promise<IncomingMessage> {
  try {
    return await tools.retry(body, targetUrl);
  } catch (error) {
    throw new UpstreamRetryError(error instanceof Error ? error.message : String(error));
  }
}

function getCandidates(context: ProxyContext): AzureRouteCandidate[] {
  const value = context.metadata[CANDIDATES_KEY];
  return Array.isArray(value) ? value.filter(isAzureRouteCandidate) : [];
}

function getCandidateIndex(context: ProxyContext): number {
  const value = context.metadata[CANDIDATE_INDEX_KEY];
  return typeof value === 'number' && Number.isInteger(value) ? value : 0;
}

function prepareCandidate(
  context: ProxyContext,
  config: AzureRoutingConfig,
  candidate: AzureRouteCandidate,
  index: number,
  deployment: string,
  requestedOperation: string | undefined,
): void {
  context.metadata[CANDIDATE_INDEX_KEY] = index;
  context.metadata.azureRouteCandidate = candidate;
  context.metadata.azureHarnessWire = candidate.harnessWire;
  context.metadata.azureWire = candidate.azureWire;
  context.metadata.azureTransport = candidate.transport;
  context.metadata.azureBridged = candidate.bridged;
  context.metadata.azureDeployment = deployment;
  // A fallback candidate must not inherit conversion results of the previous one.
  delete context.metadata.azureConversionUnsupportedFields;
  delete context.metadata.azureConversionUnavailableTools;
  delete context.metadata.azureUnsupportedFields;

  const originalBody = getOriginalBody(context);
  if (candidate.bridged) {
    // Bridged bodies and SSE chunks are rewritten in the proxy, so they must arrive uncompressed.
    for (const header of Object.keys(context.headers)) {
      if (header.toLowerCase() === 'accept-encoding') delete context.headers[header];
    }
    context.headers['accept-encoding'] = 'identity';
  }
  if (candidate.bridged && originalBody) {
    const parsed = parseJsonBody(originalBody);
    if (parsed) {
      const converted = candidate.harnessWire === 'responses'
        ? convertResponsesRequestToChat(parsed)
        : convertChatRequestToResponses(parsed);
      const unsupported = converted.unsupported
        .sort((a, b) => a.localeCompare(b));
      const unavailable = converted.unavailable;
      context.requestBody = Buffer.from(JSON.stringify(converted.body), 'utf-8');
      context.headers['content-length'] = String(context.requestBody.length);
      context.metadata.azureConversionUnsupportedFields = unsupported;
      context.metadata.azureConversionUnavailableTools = unavailable;
      // Conversion loss is reported separately from wire-policy filtering; the combined
      // `azureUnsupportedFields` is completed once the wire policy has run.
      context.metadata.azureUnsupportedFields = unsupported;
      if (unavailable.length > 0) {
        context.metadata.azureBridgeDegraded = true;
        logger.warn(
          `[${context.agentName}] Azure ${candidate.harnessWire} to ${candidate.azureWire} bridge cannot expose optional tools: ${unavailable.join(', ')}`
        );
      }
      if (unsupported.length > 0) {
        context.metadata.blocked = true;
        context.metadata.blockedStatusCode = 400;
        context.metadata.blockedResponseBody = JSON.stringify({
          error: {
            type: 'invalid_request_error',
            code: 'AZURE_PROTOCOL_BRIDGE_UNSUPPORTED',
            message: `Azure ${candidate.harnessWire} to ${candidate.azureWire} bridge cannot preserve: ${unsupported.join(', ')}`,
            unsupported,
          },
        });
        logger.warn(
          `[${context.agentName}] Azure ${candidate.harnessWire} to ${candidate.azureWire} bridge cannot preserve: ${unsupported.join(', ')}`
        );
      }
    }
  } else {
    context.requestBody = originalBody;
    if (originalBody) context.headers['content-length'] = String(originalBody.length);
  }

  applyWirePolicyToContext(context, candidate.azureWire, candidate.transport);

  const requestUrl = new URL(context.url, LOCAL_URL_BASE);
  context.targetUrl = buildAzureTargetUrl(config, candidate, requestUrl, deployment, requestedOperation);
  applyAzureHeaders(context.headers, config, candidate.transport);
}

function applyWirePolicyToContext(
  context: ProxyContext,
  wire: AzureOpenAIWire,
  transport: AzureOpenAITransport,
): void {
  if (!context.requestBody || !context.headers['content-type']?.includes('application/json')) return;

  const body = parseJsonBody(context.requestBody);
  if (!body) return;

  const policy = applyAzureOpenAIWirePolicy(body, { wire, transport });
  context.metadata.azureWirePolicy = policy.policy;
  context.metadata.azureWirePolicyApplied = true;
  context.metadata.azureWirePolicyRemoved = policy.removed;
  context.metadata.azureWirePolicyDetails = policy.details;
  const conversionRemoved = Array.isArray(context.metadata.azureConversionUnsupportedFields)
    ? context.metadata.azureConversionUnsupportedFields.filter((value): value is string => typeof value === 'string')
    : [];
  context.metadata.azureUnsupportedFields = [...new Set([...conversionRemoved, ...policy.removed])]
    .sort((a, b) => a.localeCompare(b));

  if (!policy.modified || !isRecord(policy.value)) return;

  context.requestBody = Buffer.from(JSON.stringify(policy.value), 'utf-8');
  context.headers['content-length'] = String(context.requestBody.length);
  context.metadata.azureWireDegraded = true;
  context.metadata.azurePolicyDegraded = true;
  logger.warn(
    `[${context.agentName}] ${policy.policy} request policy removed unsupported fields (model=${String(context.metadata.azureDeployment || 'unknown')}): ${policy.details.join(', ')}`,
  );
}

function convertResponseBody(
  body: Buffer,
  harnessWire: AzureHarnessWire,
  azureWire: 'chat' | 'responses',
): Buffer | undefined {
  const parsed = parseJsonBody(body);
  if (!parsed) return undefined;

  const converted = harnessWire === 'responses' && azureWire === 'chat'
    ? convertChatResponseToResponses(parsed)
    : harnessWire === 'chat' && azureWire === 'responses'
      ? convertResponsesResponseToChat(parsed)
      : parsed;
  return Buffer.from(JSON.stringify(converted), 'utf-8');
}

function getOriginalBody(context: ProxyContext): Buffer | null {
  const value = context.metadata[ORIGINAL_BODY_KEY];
  return Buffer.isBuffer(value) ? value : null;
}

function isStreamingRequest(body: Buffer | null): boolean {
  const parsed = body ? parseJsonBody(body) : undefined;
  return parsed?.stream === true;
}

function isStreamingRequestFromContext(context: ProxyContext): boolean {
  return context.metadata[STREAM_KEY] === true;
}

function getSseState(context: ProxyContext): AzureSseTransformState {
  const value = context.metadata[SSE_KEY];
  if (value && typeof value === 'object' && typeof (value as AzureSseTransformState).carry === 'string') {
    return value as AzureSseTransformState;
  }
  const state: AzureSseTransformState = { carry: '' };
  context.metadata[SSE_KEY] = state;
  return state;
}

function parseJsonBody(body: Buffer): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(body.toString('utf-8')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}

function buildTokenParameterRetryBody(
  requestBody: Buffer | null,
  responseBody: Buffer | undefined,
): Buffer | undefined {
  if (!requestBody || !responseBody) return undefined;
  const response = parseJsonBody(responseBody);
  if (!response) return undefined;
  const error = isRecord(response.error) ? response.error : response;
  if (error.param !== undefined && error.param !== 'max_tokens') return undefined;
  if (error.type !== undefined && error.type !== 'invalid_request_error') return undefined;
  if (typeof error.message !== 'string'
    || !/^Unsupported parameter: 'max_tokens' is not supported with this model\. Use 'max_completion_tokens' instead\.$/i.test(error.message.trim())) {
    return undefined;
  }

  const body = parseJsonBody(requestBody);
  if (!body || 'max_completion_tokens' in body
    || typeof body.max_tokens !== 'number'
    || !Number.isSafeInteger(body.max_tokens) || body.max_tokens <= 0) return undefined;

  const retryBody: Record<string, unknown> = { ...body, max_completion_tokens: body.max_tokens };
  delete retryBody.max_tokens;
  return Buffer.from(JSON.stringify(retryBody), 'utf-8');
}

const REASONING_EFFORT_ERROR = /\b(?:reasoning[_ .]?effort|effort|thinking_level|thinking_budget)\b/i;

/**
 * The gateway rejects reasoning effort per deployment (claude-haiku, gpt-4*, gemini-3-flash-preview on `low`,
 * `none` on gpt-5.x-codex ...). Never drop it silently: one retry without it, flagged in metadata and the WARN log.
 */
function buildReasoningEffortRetryBody(
  requestBody: Buffer | null,
  responseBody: Buffer | undefined,
): { body: Buffer; dropped: string; reason: string } | undefined {
  if (!requestBody || !responseBody) return undefined;
  const response = parseJsonBody(responseBody);
  if (!response) return undefined;
  const error = isRecord(response.error) ? response.error : response;
  const message = typeof error.message === 'string' ? error.message : '';
  const param = typeof error.param === 'string' ? error.param : '';
  if (!message || !(REASONING_EFFORT_ERROR.test(message) || REASONING_EFFORT_ERROR.test(param))) return undefined;

  const body = parseJsonBody(requestBody);
  if (!body) return undefined;
  let dropped: string | undefined;
  if (typeof body.reasoning_effort === 'string') {
    dropped = `reasoning_effort=${body.reasoning_effort.slice(0, 40)}`;
    delete body.reasoning_effort;
  } else if (isRecord(body.reasoning) && typeof body.reasoning.effort === 'string') {
    dropped = `reasoning.effort=${body.reasoning.effort.slice(0, 40)}`;
    delete body.reasoning.effort;
  }
  if (!dropped) return undefined;
  return { body: Buffer.from(JSON.stringify(body), 'utf-8'), dropped, reason: message.slice(0, 160) };
}

function getModelListTransports(mode: AzureRoutingConfig['mode']): AzureTransport[] {
  if (mode === 'classic') return ['classic'];
  if (mode === 'v1') return ['v1'];
  return ['classic', 'v1'];
}

function getModelListTransportsFromContext(context: ProxyContext): AzureTransport[] {
  const value = context.metadata[MODEL_LIST_TRANSPORTS_KEY];
  return Array.isArray(value) && value.every(item => item === 'classic' || item === 'v1')
    ? value as AzureTransport[]
    : [];
}

function getModelListIndex(context: ProxyContext): number {
  const value = context.metadata[MODEL_LIST_INDEX_KEY];
  return typeof value === 'number' && Number.isInteger(value) ? value : 0;
}

function prepareModelListCandidate(
  context: ProxyContext,
  config: AzureRoutingConfig,
  transport: AzureTransport,
  index: number,
): void {
  const requestUrl = new URL(context.url, LOCAL_URL_BASE);
  context.metadata[MODEL_LIST_INDEX_KEY] = index;
  context.metadata.azureModelListTransport = transport;
  context.metadata.azureTransport = transport;
  context.targetUrl = buildAzureModelListUrl(config, requestUrl, transport);
  applyAzureHeaders(context.headers, config, transport);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function describeCandidate(candidate: AzureRouteCandidate): string {
  return `${candidate.azureWire}/${candidate.transport}${candidate.bridged ? '/bridge' : '/native'}`;
}
