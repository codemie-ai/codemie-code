import { describe, expect, it, vi } from 'vitest';
import { Readable } from 'stream';
import { gzipSync } from 'node:zlib';
import type { IncomingMessage } from 'http';
import { logger } from '@/utils/logger.js';
import type { ProxyContext } from '../../proxy-types.js';
import type { PluginContext, ProxyInterceptor, UpstreamResponseTools } from '../types.js';
import { AzureOpenAIProxyPlugin } from '../azure-openai.plugin.js';

function createUpstream(statusCode: number, body: string): IncomingMessage {
  const response = Readable.from([Buffer.from(body, 'utf-8')]) as IncomingMessage;
  response.statusCode = statusCode;
  response.statusMessage = 'status';
  response.headers = { 'content-type': 'text/plain' };
  return response;
}

async function readAll(stream: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf-8');
}

function createTools(): UpstreamResponseTools {
  return {
    readBody: vi.fn(readAllBuffer),
    retry: vi.fn(),
    fromBuffer: vi.fn((source: IncomingMessage, body: Buffer) => {
      const readable = Readable.from([body]) as IncomingMessage;
      readable.statusCode = source.statusCode;
      readable.statusMessage = source.statusMessage;
      readable.headers = { ...source.headers, 'content-length': String(body.length) };
      return readable;
    }),
  };
}

async function readAllBuffer(stream: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

function createPluginContext(provider = 'azure-openai'): PluginContext {
  return {
    config: {
      targetApiUrl: 'https://resource.example.test/code-assistant-api',
      provider,
      clientType: 'codemie-code',
      model: 'profile-deployment',
    },
    logger,
    profileConfig: {
      provider: 'azure-openai',
      baseUrl: 'https://resource.example.test/code-assistant-api',
      apiKey: 'PLACEHOLDER-KEY-FOR-TESTING-ONLY',
      model: 'profile-deployment',
      azureApiVersion: '2025-04-01-preview',
    },
  };
}

function createRequest(
  url: string,
  model?: string,
  headers: Record<string, string> = {
    authorization: 'Bearer proxy-token',
    'content-type': 'application/json',
  },
): ProxyContext {
  return {
    requestId: 'request-id',
    sessionId: 'session-id',
    agentName: 'codemie-code',
    method: model ? 'POST' : 'GET',
    url,
    headers,
    requestBody: model ? Buffer.from(JSON.stringify({ model }), 'utf-8') : null,
    requestStartTime: Date.now(),
    metadata: {},
  };
}

async function createInterceptor(provider = 'azure-openai'): Promise<ProxyInterceptor> {
  return new AzureOpenAIProxyPlugin().createInterceptor(createPluginContext(provider));
}

describe('AzureOpenAIProxyPlugin', () => {
  it('routes chat requests to the selected deployment and preserves endpoint prefix', async () => {
    const interceptor = await createInterceptor();
    const context = createRequest('/v1/chat/completions?stream=true', 'deployment-b');

    await interceptor.onRequest?.(context);

    expect(context.targetUrl).toBe(
      'https://resource.example.test/code-assistant-api/openai/deployments/deployment-b/chat/completions?stream=true&api-version=2025-04-01-preview',
    );
    expect(context.headers['api-key']).toBe('PLACEHOLDER-KEY-FOR-TESTING-ONLY');
    expect(context.headers.authorization).toBeUndefined();
  });

  it('uses the profile deployment when the request does not contain a model', async () => {
    const interceptor = await createInterceptor();
    const context = createRequest('/v1/chat/completions', undefined, {
      'content-type': 'application/json',
    });

    await interceptor.onRequest?.(context);

    expect(context.targetUrl).toBe(
      'https://resource.example.test/code-assistant-api/openai/deployments/profile-deployment/chat/completions?api-version=2025-04-01-preview',
    );
  });

  it('routes model discovery to the classic Azure deployments endpoint', async () => {
    const interceptor = await createInterceptor();
    const context = createRequest('/v1/models?limit=10');

    await interceptor.onRequest?.(context);

    expect(context.targetUrl).toBe(
      'https://resource.example.test/code-assistant-api/openai/deployments?limit=10&api-version=2025-04-01-preview',
    );
  });

  it('routes Anthropic Messages requests under the Azure /anthropic root with the same key', async () => {
    const interceptor = await createInterceptor();
    const context = createRequest('/v1/messages?beta=true', 'claude-haiku-4-5@20251001', {
      'content-type': 'application/json',
      'anthropic-version': '2023-06-01',
      authorization: 'Bearer proxy-token',
    });

    await interceptor.onRequest?.(context);

    expect(context.targetUrl).toBe(
      'https://resource.example.test/code-assistant-api/anthropic/v1/messages?beta=true',
    );
    expect(context.headers['x-api-key']).toBe('PLACEHOLDER-KEY-FOR-TESTING-ONLY');
    expect(context.headers.authorization).toBeUndefined();
    expect(context.headers['api-key']).toBeUndefined();
    expect(context.metadata.azureWire).toBe('anthropic');
  });

  it('routes Anthropic count_tokens and does not reuse the OpenAI deployment path', async () => {
    const interceptor = await createInterceptor();
    const context = createRequest('/v1/messages/count_tokens', 'claude-haiku-4-5@20251001', {
      'content-type': 'application/json',
    });

    await interceptor.onRequest?.(context);

    expect(context.targetUrl).toBe(
      'https://resource.example.test/code-assistant-api/anthropic/v1/messages/count_tokens',
    );
    expect(context.targetUrl).not.toContain('api-version');
  });

  it('treats /v1/models as Anthropic only when anthropic-version is sent', async () => {
    const interceptor = await createInterceptor();
    const anthropic = createRequest('/v1/models', undefined, {
      'anthropic-version': '2023-06-01',
    });
    const openai = createRequest('/v1/models');

    await interceptor.onRequest?.(anthropic);
    await interceptor.onRequest?.(openai);

    expect(anthropic.targetUrl).toBe(
      'https://resource.example.test/code-assistant-api/anthropic/v1/models',
    );
    expect(openai.targetUrl).toContain('/openai/deployments?');
  });

  it('turns the gateway 503 for a non-Anthropic deployment into a final 400 with an actionable message', async () => {
    const interceptor = await createInterceptor();
    const context = createRequest('/v1/messages', 'gpt-5.6-luna-2026-07-09', {
      'content-type': 'application/json',
      'anthropic-version': '2023-06-01',
    });
    await interceptor.onRequest?.(context);

    const upstream = createUpstream(503, 'Anthropic messages not supported for this deployment type');
    const result = await interceptor.onUpstreamResponse?.(context, upstream, createTools());

    expect(result?.statusCode).toBe(400);
    const body = JSON.parse(await readAll(result as IncomingMessage));
    expect(body.type).toBe('error');
    expect(body.error.type).toBe('invalid_request_error');
    expect(body.error.message).toContain('gpt-5.6-luna-2026-07-09');
    expect(body.error.message).toContain('Anthropic Messages');
    expect(context.metadata.azureAnthropicUnsupported).toBe(true);
  });

  it('leaves other 503 responses and successful Anthropic responses untouched', async () => {
    const interceptor = await createInterceptor();
    const context = createRequest('/v1/messages', 'claude-haiku-4-5@20251001', {
      'content-type': 'application/json',
      'anthropic-version': '2023-06-01',
    });
    await interceptor.onRequest?.(context);

    const overloaded = createUpstream(503, 'upstream overloaded');
    const resultOverloaded = await interceptor.onUpstreamResponse?.(context, overloaded, createTools());
    expect(resultOverloaded?.statusCode).toBe(503);
    expect(context.metadata.azureAnthropicUnsupported).toBeUndefined();

    const ok = createUpstream(200, '{"type":"message"}');
    expect(await interceptor.onUpstreamResponse?.(context, ok, createTools())).toBe(ok);
  });

  it('fails closed with a 400 ProxyError on an invalid endpoint instead of forwarding unrouted', async () => {
    const pluginContext = createPluginContext();
    pluginContext.config.targetApiUrl = 'ftp://resource.example.test';
    pluginContext.profileConfig = { ...pluginContext.profileConfig!, baseUrl: 'ftp://resource.example.test' };
    const interceptor = await new AzureOpenAIProxyPlugin().createInterceptor(pluginContext);
    const context = createRequest('/v1/chat/completions', 'deployment-b');

    await expect(interceptor.onRequest?.(context)).rejects.toMatchObject({
      statusCode: 400,
      code: 'AZURE_OPENAI_CONFIG',
    });
    expect(context.targetUrl).toBeUndefined();
  });

  it('returns the relabelled 400 as plain JSON without the upstream content-encoding', async () => {
    const interceptor = await createInterceptor();
    const context = createRequest('/v1/messages', 'gpt-5.6-luna-2026-07-09', {
      'content-type': 'application/json',
      'anthropic-version': '2023-06-01',
    });
    await interceptor.onRequest?.(context);

    const upstream = createUpstream(503, 'Anthropic messages not supported for this deployment type');
    upstream.headers['content-encoding'] = 'gzip';
    const gzipped = gzipSync(Buffer.from('Anthropic messages not supported for this deployment type'));
    const gzTools = createTools();
    vi.mocked(gzTools.readBody).mockResolvedValue(gzipped);
    const result = await interceptor.onUpstreamResponse?.(context, upstream, gzTools);

    expect(result?.statusCode).toBe(400);
    expect(result?.headers['content-type']).toContain('application/json');
    expect(result?.headers['content-encoding']).toBeUndefined();
  });

  it('does not rewrite a 503 on the OpenAI routes', async () => {
    const interceptor = await createInterceptor();
    const context = createRequest('/v1/chat/completions', 'deployment-b');
    await interceptor.onRequest?.(context);

    const upstream = createUpstream(503, 'Anthropic messages not supported for this deployment type');
    const result = await interceptor.onUpstreamResponse?.(context, upstream, createTools());
    expect(result?.statusCode).toBe(503);
    expect(await readAll(result!)).toBe('Anthropic messages not supported for this deployment type');
    expect(context.metadata.azureAnthropicUnsupported).toBeUndefined();
  });

  it('does not activate for another provider', async () => {
    const interceptor = await createInterceptor('litellm');
    const context = createRequest('/v1/chat/completions', 'deployment-b');

    await interceptor.onRequest?.(context);

    expect(context.targetUrl).toBeUndefined();
    expect(context.headers.authorization).toBe('Bearer proxy-token');
  });
});
