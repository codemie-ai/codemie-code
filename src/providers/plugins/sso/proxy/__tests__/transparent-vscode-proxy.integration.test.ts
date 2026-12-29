/**
 * Transparent VS Code proxy transport integration tests
 * @group unit
 */

import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildForwardingLogMetadata, CodeMieProxy } from '../sso.proxy.js';
import { GatewayKeyPlugin } from '../plugins/gateway-key.plugin.js';
import { HeaderInjectionPlugin } from '../plugins/header-injection.plugin.js';
import { getPluginRegistry, resetPluginRegistry } from '../plugins/registry.js';

const GATEWAY_KEY = 'test-local-key';

interface StartedServer {
  server: Server;
  url: string;
}

interface CapturedRequest {
  url: string;
  headers: IncomingMessage['headers'];
  body: Record<string, unknown>;
}

async function listen(server: Server): Promise<StartedServer> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address() as AddressInfo;
  return { server, url: `http://127.0.0.1:${address.port}` };
}

async function closeServer(server: Server): Promise<void> {
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

async function readRequestBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return JSON.parse(Buffer.concat(chunks).toString('utf-8')) as Record<string, unknown>;
}

async function startCapturingUpstream(captured: CapturedRequest[]): Promise<StartedServer> {
  return listen(createServer((req, res) => {
    void (async () => {
      captured.push({
        url: req.url ?? '/',
        headers: req.headers,
        body: await readRequestBody(req),
      });
      res.statusCode = 201;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: true }));
    })();
  }));
}

async function startProxy(targetApiUrl: string): Promise<{ proxy: CodeMieProxy; url: string }> {
  const registry = getPluginRegistry();
  registry.register(new GatewayKeyPlugin());
  registry.register(new HeaderInjectionPlugin());

  const proxy = new CodeMieProxy({
    targetApiUrl,
    host: '127.0.0.1',
    port: 0,
    provider: 'test-provider',
    gatewayKey: GATEWAY_KEY,
    clientType: 'vscode-byok',
    project: 'team-project',
  });
  const { url } = await proxy.start();
  return { proxy, url };
}

function authenticatedJsonInit(body: unknown): RequestInit {
  return {
    method: 'POST',
    headers: {
      authorization: `Bearer ${GATEWAY_KEY}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  };
}

describe('transparent VS Code proxy integration', () => {
  const proxies: CodeMieProxy[] = [];
  const servers: Server[] = [];
  const proxyEnvironment = new Map<string, string | undefined>();

  beforeEach(() => {
    resetPluginRegistry();
    for (const key of ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy']) {
      proxyEnvironment.set(key, process.env[key]);
      delete process.env[key];
    }
  });

  afterEach(async () => {
    for (const proxy of proxies.splice(0)) await proxy.stop();
    for (const server of servers.splice(0)) await closeServer(server);
    for (const [key, value] of proxyEnvironment) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    proxyEnvironment.clear();
    resetPluginRegistry();
  });

  it.each(['/v1/responses', '/v1/messages', '/v1/chat/completions?trace=test'])(
    'forwards the caller-selected model and request body unchanged for %s', async (path) => {
      const captured: CapturedRequest[] = [];
      const upstream = await startCapturingUpstream(captured);
      servers.push(upstream.server);
      const startedProxy = await startProxy(upstream.url);
      proxies.push(startedProxy.proxy);
      const body = {
        model: 'caller-selected-model',
        messages: [{ role: 'user', content: 'Hello' }],
        tools: [{ type: 'function', name: 'read_file' }],
        stream: false,
      };

      const response = await fetch(`${startedProxy.url}${path}`, authenticatedJsonInit(body));

      expect(response.status).toBe(201);
      expect(captured[0].url).toBe(path);
      expect(captured[0].body).toEqual(body);
      expect(captured[0].headers.authorization).toBeUndefined();
      expect(captured[0].headers['x-codemie-client']).toBe('vscode-byok');
      expect(captured[0].headers['x-codemie-project']).toBe('team-project');
      expect(captured[0].headers['x-codemie-cli-model']).toBeUndefined();
    }
  );

  it('builds forwarding log metadata without raw authorization values', () => {
    const metadata = buildForwardingLogMetadata({
      requestId: 'request-id',
      sessionId: 'session-id',
      agentName: 'test-agent',
      method: 'POST',
      url: '/v1/responses',
      targetUrl: 'https://upstream.example/v1/responses',
      headers: {
        authorization: 'Bearer secret-token',
        cookie: 'session=secret-cookie',
        'content-type': 'application/json',
      },
      requestBody: null,
      requestStartTime: Date.now(),
      metadata: { gatewayKeyValidated: true },
    });
    expect(metadata).not.toHaveProperty('authorizationHeader');
    expect(metadata.hasAuthorizationHeader).toBe(true);
    expect(metadata.hasCookieHeader).toBe(true);
  });

  it.each(['/v1/chat/completions', '/v1/responses', '/v1/messages'])(
    'forwards SSE bytes incrementally and unchanged for %s', async (path) => {
      const chunks = [
        'data: {"id":"1","choices":[{"delta":{"content":"A"}}]}\n\n',
        'data: {"id":"1","choices":[{"delta":{"content":"B"}}]}\n\n',
        'data: [DONE]\n\n',
      ];
      let upstreamClosed = false;
      const upstream = await listen(createServer((req, res) => {
        void readRequestBody(req).then(() => {
          res.statusCode = 200;
          res.setHeader('content-type', 'text/event-stream');
          res.write(chunks[0]);
          setTimeout(() => {
            res.write(chunks[1]);
            res.end(chunks[2], () => { upstreamClosed = true; });
          }, 30);
        });
      }));
      servers.push(upstream.server);
      const startedProxy = await startProxy(upstream.url);
      proxies.push(startedProxy.proxy);

      const response = await fetch(
        `${startedProxy.url}${path}`,
        authenticatedJsonInit({ model: 'caller-selected-model', messages: [], stream: true })
      );
      const reader = response.body!.getReader();
      const first = await reader.read();

      expect(upstreamClosed).toBe(false);
      const received = [Buffer.from(first.value ?? []).toString('utf-8')];
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        received.push(Buffer.from(next.value).toString('utf-8'));
      }

      expect(response.headers.get('content-type')).toContain('text/event-stream');
      expect(received.join('')).toBe(chunks.join(''));
    }
  );

  it.each([
    ['/v1/chat/completions', {
      id: 'completion-1',
      choices: [{
        message: {
          tool_calls: [{
            id: 'call-1',
            type: 'function',
            function: { name: 'get_test_value', arguments: '{"name":"value"}' },
          }],
        },
        finish_reason: 'tool_calls',
      }],
    }],
    ['/v1/responses', {
      id: 'response-1',
      output: [{
        id: 'call-1',
        type: 'function_call',
        name: 'get_test_value',
        arguments: '{"name":"value"}',
      }],
    }],
    ['/v1/messages', {
      id: 'message-1',
      content: [{
        id: 'call-1',
        type: 'tool_use',
        name: 'get_test_value',
        input: { name: 'value' },
      }],
      stop_reason: 'tool_use',
    }],
  ])('forwards tool-call response fields unchanged for %s', async (path, toolCall) => {
    const upstream = await listen(createServer((req, res) => {
      void readRequestBody(req).then(() => {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(toolCall));
      });
    }));
    servers.push(upstream.server);
    const startedProxy = await startProxy(upstream.url);
    proxies.push(startedProxy.proxy);

    const response = await fetch(
      `${startedProxy.url}${path}`,
      authenticatedJsonInit({ model: 'caller-selected-model', messages: [] })
    );

    expect(await response.json()).toEqual(toolCall);
  });

  it.each([undefined, 'Bearer wrong-key'])(
    'rejects invalid local authorization without reaching upstream', async (authorization) => {
      let upstreamRequests = 0;
      const upstream = await listen(createServer((_req, res) => {
        upstreamRequests++;
        res.end('{}');
      }));
      servers.push(upstream.server);
      const startedProxy = await startProxy(upstream.url);
      proxies.push(startedProxy.proxy);

      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (authorization) headers.authorization = authorization;
      const response = await fetch(`${startedProxy.url}/v1/responses`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ model: 'profile-selected-model', input: 'Hello' }),
      });

      expect(response.status).toBe(401);
      expect(upstreamRequests).toBe(0);
    }
  );

  it('keeps health unauthenticated', async () => {
    const upstream = await listen(createServer((_req, res) => res.end('{}')));
    servers.push(upstream.server);
    const startedProxy = await startProxy(upstream.url);
    proxies.push(startedProxy.proxy);

    const response = await fetch(`${startedProxy.url}/health`);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      status: 'ok',
      port: Number(new URL(startedProxy.url).port),
      pid: process.pid,
    });
  });
});
