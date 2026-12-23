/**
 * Integration contract tests verifying proxy isolation for azure-openai:
 * - No CodeMie attribution headers (X-CodeMie-*, x-litellm-session-id) leak to Azure upstream
 * - No Cookie header or placeholder proxy-handled key leaks to Azure upstream
 * - No SSO/session-sync requests are sent when syncCodeMieUrl/syncApiUrl are present
 * - Both API-key and Bearer/JWT auth modes inject the proper Azure auth header
 *
 * @group unit
 */
import http from 'http';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getPluginRegistry, resetPluginRegistry } from '../registry.js';
import { AuthInjectionPlugin } from '../auth-injection.plugin.js';
import { RequestSanitizerPlugin } from '../request-sanitizer.plugin.js';
import { AzureOpenAIProxyPlugin } from '../azure-openai.plugin.js';
import { HeaderInjectionPlugin } from '../header-injection.plugin.js';
import { SSOSessionSyncPlugin } from '../sso.session-sync.plugin.js';

vi.mock('@/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const { CodeMieProxy } = await import('../../sso.proxy.js');

interface CapturedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function startMockServer(
  onRequest: (req: CapturedRequest, res: http.ServerResponse) => void,
): Promise<{ server: http.Server; url: string; requests: CapturedRequest[] }> {
  return new Promise((resolve) => {
    const requests: CapturedRequest[] = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const captured: CapturedRequest = {
          method: req.method || 'GET',
          url: req.url || '/',
          headers: { ...req.headers },
          body: Buffer.concat(chunks).toString('utf-8'),
        };
        requests.push(captured);
        onRequest(captured, res);
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({ server, url: `http://127.0.0.1:${port}`, requests });
    });
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

function registerProxyPlugins(): void {
  const registry = getPluginRegistry();
  registry.register(new AuthInjectionPlugin());
  registry.register(new RequestSanitizerPlugin());
  registry.register(new AzureOpenAIProxyPlugin());
  registry.register(new HeaderInjectionPlugin());
  registry.register(new SSOSessionSyncPlugin());
}

describe('CodeMieProxy azure-openai isolation contract', () => {
  const servers: http.Server[] = [];

  beforeEach(() => {
    resetPluginRegistry();
  });

  afterEach(async () => {
    resetPluginRegistry();
    while (servers.length > 0) {
      const s = servers.pop();
      if (s) await closeServer(s);
    }
  });

  it('forwards API-key requests without X-CodeMie-* headers, cookies, or session sync', async () => {
    registerProxyPlugins();

    const upstream = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'chatcmpl-1',
        object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      }));
    });
    servers.push(upstream.server);

    const syncServer = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    servers.push(syncServer.server);

    const proxy = new CodeMieProxy({
      targetApiUrl: upstream.url,
      host: '127.0.0.1',
      port: 0,
      provider: 'azure-openai',
      clientType: 'codemie-codex',
      sessionId: 'sess-isolation-1',
      version: '1.2.3',
      model: 'my-gpt-deploy',
      repository: 'org/repo',
      branch: 'main',
      project: 'demo-project',
      syncApiUrl: syncServer.url,
      syncCodeMieUrl: syncServer.url,
      profileConfig: {
        provider: 'azure-openai',
        baseUrl: upstream.url,
        apiKey: 'az-secret-key',
        model: 'my-gpt-deploy',
        azureApiVersion: '2025-04-01-preview',
        azureApiMode: 'classic',
      },
    });

    const { url } = await proxy.start();
    try {
      const response = await fetch(`${url}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'authorization': 'Bearer proxy-handled',
          'x-api-key': 'proxy-handled',
          'cookie': 'sso-session=must-not-leak',
        },
        body: JSON.stringify({
          model: 'my-gpt-deploy',
          messages: [{ role: 'user', content: 'hello' }],
        }),
      });
      expect(response.status).toBe(200);
    } finally {
      await proxy.stop();
    }

    expect(upstream.requests).toHaveLength(1);
    const req = upstream.requests[0];
    expect(req.url).toBe('/openai/deployments/my-gpt-deploy/chat/completions?api-version=2025-04-01-preview');
    expect(req.headers['api-key']).toBe('az-secret-key');
    expect(req.headers['authorization']).toBeUndefined();
    expect(req.headers['x-api-key']).toBeUndefined();
    expect(req.headers['cookie']).toBeUndefined();
    expect(req.headers['x-litellm-session-id']).toBeUndefined();

    const leakedCodeMieHeaders = Object.keys(req.headers).filter((h) => h.toLowerCase().startsWith('x-codemie-'));
    expect(leakedCodeMieHeaders).toEqual([]);
    expect(syncServer.requests).toHaveLength(0);
  });

  it('forwards Bearer/JWT requests without X-CodeMie-* headers, api-key, cookies, or session sync', async () => {
    registerProxyPlugins();

    const upstream = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'chatcmpl-2',
        object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      }));
    });
    servers.push(upstream.server);

    const syncServer = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    servers.push(syncServer.server);

    const proxy = new CodeMieProxy({
      targetApiUrl: upstream.url,
      host: '127.0.0.1',
      port: 0,
      provider: 'azure-openai',
      authMethod: 'jwt',
      jwtToken: 'eyJ.azure.bearer.token',
      clientType: 'codemie-claude',
      sessionId: 'sess-isolation-2',
      version: '1.2.3',
      model: 'my-gpt-deploy',
      repository: 'org/repo',
      branch: 'feat/test',
      project: 'demo-project',
      syncApiUrl: syncServer.url,
      syncCodeMieUrl: syncServer.url,
      profileConfig: {
        provider: 'azure-openai',
        baseUrl: upstream.url,
        authMethod: 'jwt',
        model: 'my-gpt-deploy',
        azureApiVersion: '2025-04-01-preview',
        azureApiMode: 'classic',
      },
    });

    const { url } = await proxy.start();
    try {
      const response = await fetch(`${url}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'api-key': 'stale-key',
          'cookie': 'sso-session=must-not-leak',
        },
        body: JSON.stringify({
          model: 'my-gpt-deploy',
          messages: [{ role: 'user', content: 'hello' }],
        }),
      });
      expect(response.status).toBe(200);
    } finally {
      await proxy.stop();
    }

    expect(upstream.requests).toHaveLength(1);
    const req = upstream.requests[0];
    expect(req.url).toBe('/openai/deployments/my-gpt-deploy/chat/completions?api-version=2025-04-01-preview');
    expect(req.headers['authorization']).toBe('Bearer eyJ.azure.bearer.token');
    expect(req.headers['api-key']).toBeUndefined();
    expect(req.headers['cookie']).toBeUndefined();
    expect(req.headers['x-litellm-session-id']).toBeUndefined();

    const leakedCodeMieHeaders = Object.keys(req.headers).filter((h) => h.toLowerCase().startsWith('x-codemie-'));
    expect(leakedCodeMieHeaders).toEqual([]);
    expect(syncServer.requests).toHaveLength(0);
  });
});
