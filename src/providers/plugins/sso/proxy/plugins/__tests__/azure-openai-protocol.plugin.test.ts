import { Readable } from 'stream';
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';
import type { IncomingMessage } from 'http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { logger } from '@/utils/logger.js';
import type { ProxyContext } from '../../proxy-types.js';
import type { PluginContext, ProxyInterceptor, UpstreamResponseTools } from '../types.js';
import { AzureOpenAIProxyPlugin } from '../azure-openai.plugin.js';

function createPluginContext(mode?: 'auto' | 'classic' | 'v1'): PluginContext {
  return {
    config: {
      targetApiUrl: 'https://resource.example.test',
      provider: 'azure-openai',
      clientType: 'codemie-codex',
      model: 'deployment-a',
    },
    logger,
    profileConfig: {
      provider: 'azure-openai',
      baseUrl: 'https://resource.example.test',
      apiKey: 'PLACEHOLDER-KEY-FOR-TESTING-ONLY',
      model: 'deployment-a',
      azureApiVersion: '2025-04-01-preview',
      ...(mode ? { azureApiMode: mode } : {}),
    },
  };
}

function createContext(url: string, body: Record<string, unknown>, model = 'deployment-a'): ProxyContext {
  const requestBody = Buffer.from(JSON.stringify(body), 'utf-8');
  return {
    requestId: 'request-id',
    sessionId: 'session-id',
    agentName: 'codemie-codex',
    method: 'POST',
    url,
    headers: {
      authorization: 'Bearer proxy-token',
      'content-type': 'application/json',
      'content-length': String(requestBody.length),
    },
    requestBody,
    requestStartTime: Date.now(),
    metadata: { requestedModel: model },
  };
}

function createModelListContext(url = '/v1/models'): ProxyContext {
  return {
    requestId: 'request-id',
    sessionId: 'session-id',
    agentName: 'codemie-codex',
    method: 'GET',
    url,
    headers: {
      authorization: 'Bearer proxy-token',
    },
    requestBody: null,
    requestStartTime: Date.now(),
    metadata: {},
  };
}

function response(statusCode: number): IncomingMessage {
  const stream = Readable.from([]) as IncomingMessage;
  stream.statusCode = statusCode;
  stream.statusMessage = statusCode >= 400 ? 'Not Found' : 'OK';
  stream.headers = { 'content-type': 'application/json' };
  return stream;
}

function tools(
  bodies: string[],
  retryResponses: IncomingMessage[],
  errorBody: string | string[] = '{"message":"Route is not found"}',
): UpstreamResponseTools {
  let readCount = 0;
  let retryCount = 0;
  return {
    readBody: vi.fn(async () => {
      const configuredErrors = Array.isArray(errorBody) ? errorBody : [errorBody];
      const body = configuredErrors[readCount]
        || '{"id":"chat-1","choices":[{"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}';
      readCount++;
      return Buffer.from(body, 'utf-8');
    }),
    retry: vi.fn(async (body: Buffer) => {
      bodies.push(body.toString('utf-8'));
      const retryResponse = retryResponses[retryCount] || response(200);
      retryCount++;
      return retryResponse;
    }),
    fromBuffer: vi.fn((upstream, body) => {
      const buffered = Readable.from(body) as IncomingMessage;
      buffered.statusCode = upstream.statusCode;
      buffered.statusMessage = upstream.statusMessage;
      buffered.headers = upstream.headers;
      return buffered;
    }),
  };
}

async function initializeInterceptors(
  mode?: 'auto' | 'classic' | 'v1',
): Promise<{ protocol: ProxyInterceptor }> {
  const context = createPluginContext(mode);
  return {
    protocol: await new AzureOpenAIProxyPlugin().createInterceptor(context),
  };
}

async function prepare(
  interceptors: { protocol: ProxyInterceptor },
  context: ProxyContext,
): Promise<void> {
  await interceptors.protocol.onRequest?.(context);
}

describe('AzureOpenAIProxyPlugin', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('keeps native Responses as the first candidate in auto mode', async () => {
    const interceptors = await initializeInterceptors();
    const context = createContext('/v1/responses', {
      model: 'deployment-a',
      input: 'hello',
      stream: false,
    });
    const originalBody = context.requestBody!.toString('utf-8');

    await prepare(interceptors, context);

    expect(context.metadata.azureWire).toBe('responses');
    expect(context.metadata.azureTransport).toBe('v1');
    expect(context.metadata.azureBridged).toBe(false);
    expect(context.requestBody!.toString('utf-8')).toBe(originalBody);
    expect(context.targetUrl).toBe('https://resource.example.test/openai/v1/responses');
  });

  it('does not transform a non-JSON request body', async () => {
    const interceptors = await initializeInterceptors('classic');
    const context = createContext('/v1/responses', { input: 'hello' });
    context.headers['content-type'] = 'text/plain';
    context.requestBody = Buffer.from('plain text', 'utf-8');

    await interceptors.protocol.onRequest?.(context);

    expect(context.requestBody.toString('utf-8')).toBe('plain text');
    expect(context.metadata.azureBridged).toBeUndefined();
  });

  it.each([400, 404, 405, 422, 501, 503])('falls back from classic deployment discovery to v1 models for route error %s', async (statusCode) => {
    const interceptors = await initializeInterceptors();
    const context = createModelListContext();
    await prepare(interceptors, context);

    expect(context.targetUrl).toBe(
      'https://resource.example.test/openai/deployments?api-version=2025-04-01-preview',
    );

    const retryTargets: Array<string | undefined> = [];
    const retryTools: UpstreamResponseTools = {
      readBody: vi.fn(async () => Buffer.from('{"message":"Route is not found"}', 'utf-8')),
      retry: vi.fn(async (_body, targetUrl) => {
        retryTargets.push(targetUrl);
        return response(200);
      }),
      fromBuffer: vi.fn((upstream) => upstream),
    };

    const result = await interceptors.protocol.onUpstreamResponse!(context, response(statusCode), retryTools);

    expect(retryTools.retry).toHaveBeenCalledTimes(1);
    expect(retryTargets).toEqual(['https://resource.example.test/openai/v1/models']);
    expect(context.metadata.azureModelListTransport).toBe('v1');
    expect(result.statusCode).toBe(200);
  });

  it('applies the wire policy to a native Chat body and keeps content-length in sync', async () => {
    const interceptors = await initializeInterceptors('classic');
    const context = createContext('/v1/chat/completions', {
      model: 'deployment-a',
      messages: [{ role: 'user', content: 'hello' }],
      reasoning_effort: 'high',
      reasoningSummary: 'auto',
      store: true,
    });
    const originalLength = Number(context.headers['content-length']);

    await prepare(interceptors, context);

    const body = JSON.parse(context.requestBody!.toString('utf-8'));
    expect(body.reasoning_effort).toBe('high');
    expect(body.reasoningSummary).toBeUndefined();
    expect(body.store).toBeUndefined();
    expect(context.metadata.azureWirePolicyApplied).toBe(true);
    expect(context.metadata.azureWirePolicyRemoved).toEqual(expect.arrayContaining(['reasoningSummary', 'store']));
    expect(Number(context.headers['content-length'])).toBeLessThan(originalLength);
    expect(Number(context.headers['content-length'])).toBe(context.requestBody!.length);
  });

  it('does not rewrite a clean native Chat body', async () => {
    const interceptors = await initializeInterceptors('classic');
    const context = createContext('/v1/chat/completions', {
      model: 'deployment-a',
      messages: [{ role: 'user', content: 'hello' }],
      temperature: 0.7,
    });
    const originalBody = context.requestBody!.toString('utf-8');
    const originalLength = context.headers['content-length'];

    await prepare(interceptors, context);

    expect(context.requestBody!.toString('utf-8')).toBe(originalBody);
    expect(context.headers['content-length']).toBe(originalLength);
  });

  it('passes malformed JSON through without throwing', async () => {
    const interceptors = await initializeInterceptors('classic');
    const context = createContext('/v1/chat/completions', { model: 'deployment-a' });
    context.requestBody = Buffer.from('not valid json{{{', 'utf-8');

    await expect(prepare(interceptors, context)).resolves.toBeUndefined();
    expect(context.requestBody!.toString('utf-8')).toBe('not valid json{{{');
  });

  it('keeps a native Responses body (reasoning.summary, store) intact on a v1 Responses route', async () => {
    const interceptors = await initializeInterceptors('v1');
    const context = createContext('/v1/responses', {
      model: 'deployment-a',
      input: [{ type: 'message', role: 'user', content: 'hello' }],
      reasoning: { effort: 'high', summary: 'auto' },
      store: true,
    });

    await prepare(interceptors, context);

    expect(context.metadata.azureWire).toBe('responses');
    const body = JSON.parse(context.requestBody!.toString('utf-8'));
    expect(body.reasoning).toEqual({ effort: 'high', summary: 'auto' });
    expect(body.store).toBe(true);
  });

  it('converts Responses to classic Chat when classic mode is configured', async () => {
    const interceptors = await initializeInterceptors('classic');
    const context = createContext('/v1/responses', {
      model: 'deployment-a',
      input: 'hello',
      max_output_tokens: 100,
      reasoning: { effort: 'high' },
      parallel_tool_calls: true,
      stream: false,
    });

    await prepare(interceptors, context);

    expect(context.metadata.azureWire).toBe('chat');
    expect(context.metadata.azureTransport).toBe('classic');
    expect(context.metadata.azureBridged).toBe(true);
    expect(JSON.parse(context.requestBody!.toString('utf-8'))).toMatchObject({
      model: 'deployment-a',
      messages: [{ role: 'user', content: 'hello' }],
      max_completion_tokens: 100,
      stream: false,
    });
    const classicBody = JSON.parse(context.requestBody!.toString('utf-8'));
    expect(classicBody.reasoning_effort).toBe('high');
    expect(classicBody.parallel_tool_calls).toBeUndefined();
    expect(context.metadata.azureUnsupportedFields).toEqual(['parallel_tool_calls']);
    expect(context.targetUrl).toBe(
      'https://resource.example.test/openai/deployments/deployment-a/chat/completions?api-version=2025-04-01-preview',
    );
  });

  it('announces a configured bridge only once per deployment and route', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const interceptors = await initializeInterceptors('classic');

    await prepare(interceptors, createContext('/v1/responses', {
      model: 'deployment-a',
      input: 'first',
    }));
    await prepare(interceptors, createContext('/v1/responses', {
      model: 'deployment-a',
      input: 'second',
    }));

    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain('Responses <-> Chat');
  });

  it('announces an automatic bridge fallback only once after native route failure', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const interceptors = await initializeInterceptors();
    const first = createContext('/v1/responses', {
      model: 'deployment-a',
      input: 'first',
      stream: false,
    });
    await prepare(interceptors, first);

    const retryTools = tools([], [response(200)]);
    await interceptors.protocol.onUpstreamResponse!(first, response(404), retryTools);

    await prepare(interceptors, createContext('/v1/responses', {
      model: 'deployment-a',
      input: 'second',
      stream: false,
    }));

    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain('fallback activated');
  });

  it('marks and logs unsupported Responses SSE events during a bridge', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const interceptors = await initializeInterceptors();
    const context = createContext('/v1/chat/completions', {
      model: 'deployment-a',
      messages: [{ role: 'user', content: 'hello' }],
      stream: true,
    });
    await prepare(interceptors, context);
    const retryTools = tools([], [response(404), response(200)], [
      '{"message":"Route is not found"}',
      '{"message":"Route is not found"}',
    ]);
    await interceptors.protocol.onUpstreamResponse!(context, response(404), retryTools);

    expect(context.metadata.azureWire).toBe('responses');
    expect(context.metadata.azureBridged).toBe(true);
    context.metadata.azureSse = true;

    await interceptors.protocol.onResponseChunk!(
      context,
      Buffer.from(
        'event: response.reasoning_summary_text.delta\ndata: {"type":"response.reasoning_summary_text.delta","delta":"hidden"}\n\n',
        'utf-8',
      ),
    );

    expect(context.metadata.azureSseTransformState).toMatchObject({
      degradedEvents: ['response.reasoning_summary_text.delta'],
    });
    expect(context.metadata.azureBridgeDegraded).toBe(true);
    expect(context.metadata.azureBridgeDegradedEvents).toEqual([
      'response.reasoning_summary_text.delta',
    ]);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('could not represent Responses SSE events'),
    );
  });

  it('blocks a classic bridge request when it would lose Responses semantics', async () => {
    const interceptors = await initializeInterceptors('classic');
    const context = createContext('/v1/responses', {
      model: 'deployment-a',
      input: 'hello',
      previous_response_id: 'response-1',
    });

    await interceptors.protocol.onRequest?.(context);

    expect(context.metadata.blocked).toBe(true);
    expect(context.metadata.blockedStatusCode).toBe(400);
    expect(context.metadata.azureUnsupportedFields).toEqual(['previous_response_id']);
  });

  it('allows a classic request with summary explicitly disabled and empty include', async () => {
    const interceptors = await initializeInterceptors('classic');
    const context = createContext('/v1/responses', {
      model: 'deployment-a',
      input: 'hello',
      reasoning: { summary: 'none' },
      include: [],
    });

    await prepare(interceptors, context);

    expect(context.metadata.blocked).not.toBe(true);
    expect(context.metadata.azureConversionUnsupportedFields).toEqual([]);
    expect(JSON.parse(context.requestBody!.toString('utf-8'))).toEqual({
      model: 'deployment-a',
      messages: [{ role: 'user', content: 'hello' }],
    });
  });

  it('still blocks Codex encrypted-content inclusion when summary is disabled in classic mode', async () => {
    const interceptors = await initializeInterceptors('classic');
    const context = createContext('/v1/responses', {
      model: 'deployment-a',
      input: 'hello',
      reasoning: { summary: 'none' },
      include: ['reasoning.encrypted_content'],
    });

    await prepare(interceptors, context);

    expect(context.metadata.blocked).toBe(true);
    expect(context.metadata.blockedStatusCode).toBe(400);
    const error = JSON.parse(String(context.metadata.blockedResponseBody)).error;
    expect(error.code).toBe('AZURE_PROTOCOL_BRIDGE_UNSUPPORTED');
    expect(error.unsupported).toEqual(['include']);
  });

  it('preserves native Responses include and reasoning fields in v1 mode', async () => {
    const interceptors = await initializeInterceptors('v1');
    const body = {
      model: 'deployment-a',
      input: 'hello',
      reasoning: { effort: 'high', summary: 'auto' },
      include: ['reasoning.encrypted_content'],
    };
    const context = createContext('/v1/responses', body);

    await prepare(interceptors, context);

    expect(context.metadata.blocked).not.toBe(true);
    expect(context.metadata.azureBridged).toBe(false);
    expect(JSON.parse(context.requestBody!.toString('utf-8'))).toEqual(body);
  });

  it.each([400, 404, 405, 422, 501, 503])('retries a Responses route failure %s with the v1 Chat bridge', async (statusCode) => {
    const interceptors = await initializeInterceptors();
    const context = createContext('/v1/responses', {
      model: 'deployment-a',
      input: 'hello',
      stream: false,
    });
    await prepare(interceptors, context);

    const bodies: string[] = [];
    const retryResponse = response(200);
    const retryTools = tools(bodies, [retryResponse]);
    const result = await interceptors.protocol.onUpstreamResponse!(context, response(statusCode), retryTools);

    expect(retryTools.retry).toHaveBeenCalledTimes(1);
    expect(JSON.parse(bodies[0])).toEqual({
      model: 'deployment-a',
      messages: [{ role: 'user', content: 'hello' }],
      stream: false,
    });
    expect(context.targetUrl).toBe('https://resource.example.test/openai/v1/chat/completions');
    expect(context.metadata.azureWire).toBe('chat');
    expect(result.statusCode).toBe(200);
  });

  it('retries a Chat route failure with the v1 Responses bridge', async () => {
    const interceptors = await initializeInterceptors();
    const context = createContext('/v1/chat/completions', {
      model: 'deployment-a',
      messages: [{ role: 'user', content: 'hello' }],
      stream: false,
    });
    await prepare(interceptors, context);

    const bodies: string[] = [];
    const retryTools = tools(bodies, [response(404), response(200)], [
      '{"message":"No route for classic chat"}',
      '{"message":"No route for v1 chat"}',
    ]);
    const result = await interceptors.protocol.onUpstreamResponse!(context, response(404), retryTools);

    expect(retryTools.retry).toHaveBeenCalledTimes(2);
    expect(JSON.parse(bodies[1])).toEqual({
      model: 'deployment-a',
      input: [{ type: 'message', role: 'user', content: 'hello' }],
      store: false,
      stream: false,
    });
    expect(context.targetUrl).toBe('https://resource.example.test/openai/v1/responses');
    expect(context.metadata.azureWire).toBe('responses');
    expect(result.statusCode).toBe(200);
  });

  it('re-sanitizes the body before retrying a non-bridged Chat transport', async () => {
    const interceptors = await initializeInterceptors();
    const context = createContext('/v1/chat/completions', {
      model: 'deployment-a',
      messages: [{ role: 'user', content: 'hello', thinking: { type: 'enabled' } }],
      reasoning: { effort: 'high' },
      stream: false,
    });
    await prepare(interceptors, context);

    const bodies: string[] = [];
    const retryTools = tools(bodies, [response(200)]);
    await interceptors.protocol.onUpstreamResponse!(context, response(404), retryTools);

    expect(JSON.parse(bodies[0])).toEqual({
      model: 'deployment-a',
      messages: [{ role: 'user', content: 'hello' }],
      stream: false,
    });
  });

  it('does not retry an invalid deployment 404', async () => {
    const interceptors = await initializeInterceptors();
    const context = createContext('/v1/responses', {
      model: 'missing-deployment',
      input: 'hello',
    });
    await prepare(interceptors, context);

    const bodies: string[] = [];
    const retryTools = tools(bodies, [response(200)], '{"code":"DeploymentNotFound","message":"The deployment does not exist"}');
    const result = await interceptors.protocol.onUpstreamResponse!(context, response(404), retryTools);

    expect(retryTools.retry).not.toHaveBeenCalled();
    expect(result.statusCode).toBe(404);
  });

  it.each(['classic', 'v1'] as const)('retries the exact token parameter error once on %s without changing the budget or route', async (mode) => {
    const interceptors = await initializeInterceptors(mode);
    const context = createContext('/v1/chat/completions', {
      model: 'deployment-a',
      messages: [{ role: 'user', content: 'hello' }],
      max_tokens: 1234,
      stream: true,
    });
    await prepare(interceptors, context);
    const originalBody = JSON.parse(context.requestBody!.toString('utf-8'));
    const targetUrl = context.targetUrl;
    const headers = { ...context.headers };
    const errorBody = JSON.stringify({ error: {
      message: "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.",
      type: 'invalid_request_error',
      param: 'max_tokens',
    } });
    const bodies: string[] = [];
    const retryTools = tools(bodies, [response(400)], [errorBody, errorBody]);

    const result = await interceptors.protocol.onUpstreamResponse!(context, response(400), retryTools);

    const { max_tokens: budget, ...unchanged } = originalBody;
    expect(JSON.parse(bodies[0])).toEqual({ ...unchanged, max_completion_tokens: budget });
    expect(retryTools.retry).toHaveBeenCalledExactlyOnceWith(context.requestBody, targetUrl);
    expect(context.targetUrl).toBe(targetUrl);
    expect(context.metadata.azureRouteFallback).toBe(false);
    expect(context.metadata.azureTokenParameterRetried).toBe(true);
    expect(context.headers).toEqual({ ...headers, 'content-length': String(context.requestBody!.length) });
    expect(result.statusCode).toBe(400);
    const chunks: Buffer[] = [];
    for await (const chunk of result) chunks.push(Buffer.from(chunk));
    expect(Buffer.concat(chunks).toString('utf-8')).toBe(errorBody);
  });

  it.each(['classic', 'v1'] as const)('retries once without reasoning_effort when the gateway rejects it on %s and flags the drop', async (mode) => {
    const interceptors = await initializeInterceptors(mode);
    const context = createContext('/v1/chat/completions', {
      model: 'deployment-a',
      messages: [{ role: 'user', content: 'hello' }],
      reasoning_effort: 'high',
    });
    await prepare(interceptors, context);
    expect(JSON.parse(context.requestBody!.toString('utf-8')).reasoning_effort).toBe('high');
    const errorBody = JSON.stringify({ error: { message: 'This model does not support the effort parameter.', type: 'invalid_request_error', code: '400' } });
    const bodies: string[] = [];
    const retryTools = tools(bodies, [response(200)], [errorBody]);

    await interceptors.protocol.onUpstreamResponse!(context, response(400), retryTools);

    expect(retryTools.retry).toHaveBeenCalledTimes(1);
    expect(JSON.parse(bodies[0]).reasoning_effort).toBeUndefined();
    expect(JSON.parse(bodies[0]).messages).toEqual([{ role: 'user', content: 'hello' }]);
    expect(context.metadata.azureReasoningEffortRetried).toBe(true);
    expect(context.metadata.azureReasoningEffortDropped).toBe('reasoning_effort=high');
    expect(context.metadata.azureWireDegraded).toBe(true);
  });

  it('does not touch an unrelated 400 and never retries the effort drop twice', async () => {
    const interceptors = await initializeInterceptors('classic');
    const context = createContext('/v1/chat/completions', {
      model: 'deployment-a',
      messages: [{ role: 'user', content: 'hello' }],
      reasoning_effort: 'high',
    });
    await prepare(interceptors, context);
    const bodies: string[] = [];
    const unrelated = tools(bodies, [response(200)], [JSON.stringify({ error: { message: 'Invalid request body' } })]);
    await interceptors.protocol.onUpstreamResponse!(context, response(400), unrelated);
    expect(unrelated.retry).not.toHaveBeenCalled();
    expect(context.metadata.azureReasoningEffortRetried).toBeUndefined();

    const reasoningTokens = tools(bodies, [response(200)], [JSON.stringify({ error: { message: 'Reasoning tokens plus output exceed the context window of this model.' } })]);
    await interceptors.protocol.onUpstreamResponse!(context, response(400), reasoningTokens);
    expect(reasoningTokens.retry).not.toHaveBeenCalled();
    expect(context.metadata.azureReasoningEffortRetried).toBeUndefined();

    const effortError = JSON.stringify({ error: { message: "Unsupported value: 'none' is not supported with the model; reasoning_effort" } });
    const twice = tools([], [response(400)], [effortError, effortError]);
    await interceptors.protocol.onUpstreamResponse!(context, response(400), twice);
    expect(twice.retry).toHaveBeenCalledTimes(1);
  });

  it.each([
    { status: 400, body: { max_tokens: 32000 }, message: 'max_tokens is too large: 32000. This model supports at most 16384 completion tokens, whereas you provided 32000.' },
    { status: 400, body: { max_tokens: 1234 }, message: 'Invalid request body' },
    { status: 400, body: { max_tokens: 1234, max_completion_tokens: 2000 } },
    { status: 400, body: { max_tokens: '1234' } },
    { status: 400, body: { max_tokens: -1 } },
    { status: 400, body: { max_tokens: 0 } },
    { status: 400, body: { max_tokens: 1.5 } },
    { status: 400, body: { max_tokens: Number.MAX_SAFE_INTEGER + 1 } },
    { status: 400, body: {} },
    { status: 401, body: { max_tokens: 1234 } },
    { status: 429, body: { max_tokens: 1234 } },
    { status: 500, body: { max_tokens: 1234 } },
    { status: 400, body: { max_tokens: 1234 }, param: 'other' },
  ])('does not rewrite unsafe or unrelated token error %#', async (testCase) => {
    const interceptors = await initializeInterceptors('classic');
    const context = createContext('/v1/chat/completions', { messages: [], ...testCase.body });
    await prepare(interceptors, context);
    const originalBody = context.requestBody;
    const errorBody = JSON.stringify({ error: {
      message: testCase.message ?? "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.",
      param: testCase.param ?? 'max_tokens',
    } });
    const retryTools = tools([], [response(200)], errorBody);

    const result = await interceptors.protocol.onUpstreamResponse!(context, response(testCase.status), retryTools);

    expect(retryTools.retry).not.toHaveBeenCalled();
    expect(context.requestBody).toBe(originalBody);
    expect(result.statusCode).toBe(testCase.status);
  });

  it('returns the successful Chat response after correcting the token field', async () => {
    const interceptors = await initializeInterceptors('classic');
    const context = createContext('/v1/chat/completions', { messages: [], max_tokens: 64 });
    await prepare(interceptors, context);
    const success = response(200);
    const retryTools = tools([], [success], JSON.stringify({ message:
      "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.",
    }));

    const result = await interceptors.protocol.onUpstreamResponse!(context, response(400), retryTools);

    expect(result).toBe(success);
    expect(retryTools.retry).toHaveBeenCalledTimes(1);
    expect(retryTools.readBody).toHaveBeenCalledTimes(1);
  });

  it.each([
    { encoding: 'gzip', compress: gzipSync },
    { encoding: 'deflate', compress: deflateSync },
    { encoding: 'br', compress: brotliCompressSync },
  ])('recognizes the exact token error compressed with $encoding', async ({ encoding, compress }) => {
    const interceptors = await initializeInterceptors('classic');
    const context = createContext('/v1/chat/completions', { messages: [], max_tokens: 64 });
    await prepare(interceptors, context);
    const errorResponse = response(400);
    errorResponse.headers['content-encoding'] = encoding;
    const retryTools = tools([], [response(200)]);
    vi.mocked(retryTools.readBody).mockResolvedValue(compress(Buffer.from(JSON.stringify({ error: { message:
      "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.",
    } }))));

    const result = await interceptors.protocol.onUpstreamResponse!(context, errorResponse, retryTools);

    expect(result.statusCode).toBe(200);
    expect(retryTools.retry).toHaveBeenCalledTimes(1);
    expect(JSON.parse(context.requestBody!.toString('utf-8')).max_completion_tokens).toBe(64);
  });

  it.each([
    'not JSON',
    JSON.stringify({ error: { message: 'Invalid input containing max_tokens and max_completion_tokens' } }),
    JSON.stringify({ error: { type: 'authentication_error', message:
      "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.",
    } }),
  ])('preserves malformed or ambiguous token errors %# without retry', async (errorBody) => {
    const interceptors = await initializeInterceptors('classic');
    const context = createContext('/v1/chat/completions', { messages: [], max_tokens: 64 });
    await prepare(interceptors, context);
    const retryTools = tools([], [response(200)], errorBody);

    const result = await interceptors.protocol.onUpstreamResponse!(context, response(400), retryTools);

    expect(retryTools.retry).not.toHaveBeenCalled();
    const chunks: Buffer[] = [];
    for await (const chunk of result) chunks.push(Buffer.from(chunk));
    expect(Buffer.concat(chunks).toString('utf-8')).toBe(errorBody);
  });

  it.each(['unrelated', 'invalid-compression', 'oversized'] as const)('preserves the original encoded error for %s without retry', async (testCase) => {
    const interceptors = await initializeInterceptors('classic');
    const context = createContext('/v1/chat/completions', { messages: [], max_tokens: 64 });
    await prepare(interceptors, context);
    const errorResponse = response(400);
    errorResponse.headers['content-encoding'] = 'gzip';
    const errorBody = testCase === 'invalid-compression' ? Buffer.from('not gzip')
      : gzipSync(Buffer.from(testCase === 'oversized' ? 'x'.repeat(65537) : '{"error":{"message":"Invalid budget"}}'));
    const retryTools = tools([], [response(200)]);
    vi.mocked(retryTools.readBody).mockResolvedValue(errorBody);

    const result = await interceptors.protocol.onUpstreamResponse!(context, errorResponse, retryTools);

    expect(retryTools.retry).not.toHaveBeenCalled();
    expect(result.headers['content-encoding']).toBe('gzip');
    const chunks: Buffer[] = [];
    for await (const chunk of result) chunks.push(Buffer.from(chunk));
    expect(Buffer.concat(chunks)).toEqual(errorBody);
  });

  it.each([400, 401, 403, 404, 422, 429, 500, 503])('preserves non-route error %s without retry for inference and discovery', async (statusCode) => {
    for (const context of [createContext('/v1/responses', { input: 'hello' }), createModelListContext()]) {
      const interceptors = await initializeInterceptors();
      await prepare(interceptors, context);
      const errorBody = '{"error":{"code":"InvalidRequest","message":"Invalid request or credentials"}}';
      const retryTools = tools([], [response(200)], errorBody);

      const result = await interceptors.protocol.onUpstreamResponse!(context, response(statusCode), retryTools);
      const chunks: Buffer[] = [];
      for await (const chunk of result) chunks.push(Buffer.from(chunk));

      expect(retryTools.retry).not.toHaveBeenCalled();
      expect(result.statusCode).toBe(statusCode);
      expect(Buffer.concat(chunks).toString('utf-8')).toBe(errorBody);
    }
  });

  it('does not retry an auto fallback when the bridge would lose Responses state', async () => {
    const interceptors = await initializeInterceptors();
    const context = createContext('/v1/responses', {
      model: 'deployment-a',
      input: 'hello',
      previous_response_id: 'response-1',
    });
    await prepare(interceptors, context);

    const retryTools = tools([], [response(200)]);
    const result = await interceptors.protocol.onUpstreamResponse!(context, response(404), retryTools);

    expect(retryTools.retry).not.toHaveBeenCalled();
    expect(result.statusCode).toBe(400);
    const body = JSON.parse(String(context.metadata.blockedResponseBody)) as {
      error?: { code?: string; unsupported?: string[] };
    };
    expect(body.error?.code).toBe('AZURE_PROTOCOL_BRIDGE_UNSUPPORTED');
    expect(body.error?.unsupported).toEqual(['previous_response_id']);
  });

  it('answers a blocked fallback with plain JSON and drops the upstream content-encoding', async () => {
    const interceptors = await initializeInterceptors();
    const context = createContext('/v1/responses', {
      model: 'deployment-a',
      input: 'hello',
      previous_response_id: 'response-1',
    });
    await prepare(interceptors, context);
    const upstream = response(404);
    upstream.headers['content-encoding'] = 'gzip';

    const blockTools = tools([], [response(200)]);
    vi.mocked(blockTools.readBody).mockResolvedValue(gzipSync(Buffer.from('{"message":"Route is not found"}')));
    const result = await interceptors.protocol.onUpstreamResponse!(context, upstream, blockTools);

    expect(result.statusCode).toBe(400);
    expect(result.headers['content-encoding']).toBeUndefined();
    expect(String(result.headers['content-type'])).toContain('application/json');
  });

  it('returns a readable 502 when the route retry itself fails', async () => {
    vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const interceptors = await initializeInterceptors();
    const context = createContext('/v1/responses', { model: 'deployment-a', input: 'hello', stream: false });
    await prepare(interceptors, context);
    const retryTools = tools([], []);
    vi.mocked(retryTools.retry).mockRejectedValue(new Error('socket hang up'));

    const result = await interceptors.protocol.onUpstreamResponse!(context, response(404), retryTools);

    expect(result.statusCode).toBe(502);
    const chunks: Buffer[] = [];
    for await (const chunk of result) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as { error: { code: string; message: string } };
    expect(body.error.code).toBe('AZURE_RETRY_FAILED');
    expect(body.error.message).toContain('socket hang up');
    expect(context.metadata.azureRetryFailed).toBe(true);
  });

  it('fails closed with a 400 ProxyError on an invalid endpoint', async () => {
    const pluginContext = createPluginContext();
    pluginContext.config.targetApiUrl = 'ftp://resource.example.test';
    pluginContext.profileConfig = { ...pluginContext.profileConfig!, baseUrl: 'ftp://resource.example.test' };
    const protocol = await new AzureOpenAIProxyPlugin().createInterceptor(pluginContext);
    const context = createContext('/v1/responses', { model: 'deployment-a', input: 'hello' });

    await expect(protocol.onRequest?.(context)).rejects.toMatchObject({
      statusCode: 400,
      code: 'AZURE_OPENAI_CONFIG',
    });
  });

  it('forces uncompressed upstream responses only for bridged candidates', async () => {
    const bridged = await initializeInterceptors('classic');
    const bridgedContext = createContext('/v1/responses', { model: 'deployment-a', input: 'hello' });
    bridgedContext.headers['accept-encoding'] = 'gzip, br';
    await prepare(bridged, bridgedContext);
    expect(bridgedContext.metadata.azureBridged).toBe(true);
    expect(bridgedContext.headers['accept-encoding']).toBe('identity');

    const native = await initializeInterceptors('classic');
    const nativeContext = createContext('/v1/chat/completions', {
      model: 'deployment-a',
      messages: [{ role: 'user', content: 'hello' }],
    });
    nativeContext.headers['accept-encoding'] = 'gzip, br';
    await prepare(native, nativeContext);
    expect(nativeContext.headers['accept-encoding']).toBe('gzip, br');
  });

  it('decodes a compressed route error on model discovery before classifying it', async () => {
    const interceptors = await initializeInterceptors();
    const context = createModelListContext();
    await prepare(interceptors, context);
    const upstream = response(404);
    upstream.headers['content-encoding'] = 'gzip';
    const retryTargets: Array<string | undefined> = [];
    const retryTools: UpstreamResponseTools = {
      readBody: vi.fn(async () => gzipSync(Buffer.from('{"message":"Route is not found"}', 'utf-8'))),
      retry: vi.fn(async (_body, targetUrl) => {
        retryTargets.push(targetUrl);
        return response(200);
      }),
      fromBuffer: vi.fn((u) => u),
    };

    const result = await interceptors.protocol.onUpstreamResponse!(context, upstream, retryTools);

    expect(retryTargets).toEqual(['https://resource.example.test/openai/v1/models']);
    expect(result.statusCode).toBe(200);
  });

  it('clears the conversion diagnostics of a failed candidate before preparing the next one', async () => {
    const interceptors = await initializeInterceptors();
    const context = createContext('/v1/responses', { model: 'deployment-a', input: 'hello', parallel_tool_calls: true, stream: false });
    await prepare(interceptors, context);
    context.metadata.azureUnsupportedFields = ['stale_field'];
    context.metadata.azureConversionUnsupportedFields = ['stale_field'];

    await interceptors.protocol.onUpstreamResponse!(context, response(404), tools([], [response(200)]));

    expect(context.metadata.azureUnsupportedFields).not.toContain('stale_field');
    expect(context.metadata.azureConversionUnsupportedFields ?? []).not.toContain('stale_field');
  });

  it('tries both alternative routes and starts over for a new deployment', async () => {
    const interceptors = await initializeInterceptors();
    const first = createContext('/v1/responses', { model: 'deployment-a', input: 'hello' });
    await prepare(interceptors, first);

    const bodies: string[] = [];
    const retryTools = tools(bodies, [response(404), response(200)], [
      '{"message":"Route is not found"}',
      '{"message":"No route for /openai/v1/chat/completions"}',
    ]);
    await interceptors.protocol.onUpstreamResponse!(first, response(404), retryTools);

    expect(retryTools.retry).toHaveBeenCalledTimes(2);
    expect(JSON.parse(bodies[0]).messages).toEqual([{ role: 'user', content: 'hello' }]);
    expect(JSON.parse(bodies[1]).messages).toEqual([{ role: 'user', content: 'hello' }]);

    const second = createContext('/v1/responses', { model: 'deployment-b', input: 'hello' });
    await prepare(interceptors, second);
    expect(second.metadata.azureWire).toBe('responses');
    expect(second.metadata.azureTransport).toBe('v1');
  });

  it('reuses the learned candidate for the same deployment and resets it on switch', async () => {
    const interceptors = await initializeInterceptors();
    const first = createContext('/v1/responses', { model: 'deployment-a', input: 'hello' });
    await prepare(interceptors, first);

    const firstBodies: string[] = [];
    const firstTools = tools(firstBodies, [response(200)]);
    await interceptors.protocol.onUpstreamResponse!(first, response(404), firstTools);

    const sameDeployment = createContext('/v1/responses', { model: 'deployment-a', input: 'again' });
    await prepare(interceptors, sameDeployment);
    expect(sameDeployment.metadata.azureWire).toBe('chat');
    expect(sameDeployment.metadata.azureTransport).toBe('v1');

    const newDeployment = createContext('/v1/responses', { model: 'deployment-b', input: 'new' });
    await prepare(interceptors, newDeployment);
    expect(newDeployment.metadata.azureWire).toBe('responses');
    expect(newDeployment.metadata.azureTransport).toBe('v1');
  });
});
