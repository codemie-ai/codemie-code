/**
 * HTTPS SDK calls behind an HTTP proxy must go through a CONNECT tunnel (#1017).
 */
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import axios from 'axios';
import { HttpsProxyAgent } from 'https-proxy-agent';

vi.mock('ora', () => ({ default: () => ({ start: () => ({ text: '', succeed: vi.fn(), fail: vi.fn() }) }) }));
vi.mock('../config.js', () => ({ ConfigLoader: { load: vi.fn().mockResolvedValue({}) } }));
vi.mock('../../providers/core/codemie-auth-helpers.js', () => ({
  getPlatformUrl: () => 'https://codemie.example.test',
}));
vi.mock('../../providers/plugins/sso/auth/index.js', () => ({
  resolveSSOAuth: async () => ({ type: 'cookie', apiUrl: 'https://codemie.example.test/api' }),
  toSdkAuthOptions: () => ({ cookies: { a: 'b' } }),
}));

import { getCodemieClient } from '../sdk-client.js';
import { resetSystemProxyCache } from '../system-proxy.js';

describe('CodeMie SDK requests behind an HTTP proxy', () => {
  const seen: string[] = [];
  let proxy: http.Server;
  let proxyUrl: string;
  const originalAdapter = axios.defaults.adapter;

  beforeAll(async () => {
    // Redirects plain forwarded requests, as in the report, and refuses the tunnel after recording it.
    proxy = http.createServer((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      res.writeHead(301, { Location: String(req.url).replace('.test/', '.test:443/') }).end();
    });
    proxy.on('connect', (req, socket) => {
      seen.push(`CONNECT ${req.url}`);
      socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
    });
    await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve));
    proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    proxy.closeAllConnections();
    await new Promise(resolve => proxy.close(resolve));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    resetSystemProxyCache();
    axios.defaults.adapter = originalAdapter;
    seen.length = 0;
  });

  function useProxy(noProxy = ''): void {
    vi.stubEnv('CODEMIE_NO_SYSTEM_PROXY', '1');
    for (const key of ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy']) vi.stubEnv(key, proxyUrl);
    vi.stubEnv('NO_PROXY', noProxy);
    vi.stubEnv('no_proxy', noProxy);
  }

  async function requestConfig(): Promise<{ proxy?: unknown; httpsAgent?: unknown }> {
    const adapter = vi.fn(async (config: unknown) => ({
      data: { data: [] }, status: 200, statusText: 'OK', headers: {}, config,
    }));
    axios.defaults.adapter = adapter as never;
    const client = await getCodemieClient(true);
    await client.assistants.list().catch(() => undefined);
    return adapter.mock.calls[0][0] as { proxy?: unknown; httpsAgent?: unknown };
  }

  it('hands HTTPS requests to a tunnelling agent instead of axios proxying', async () => {
    useProxy();

    const config = await requestConfig();

    expect(config.proxy).toBe(false);
    expect(config.httpsAgent).toBeInstanceOf(HttpsProxyAgent);
  });

  it('leaves hosts listed in NO_PROXY alone', async () => {
    useProxy('codemie.example.test');

    const config = await requestConfig();

    expect(config.proxy).toBeUndefined();
    expect(config.httpsAgent).not.toBeInstanceOf(HttpsProxyAgent);
  });

  it('opens a CONNECT tunnel and reports a refusal as a failure', async () => {
    useProxy();

    const client = await getCodemieClient(true);

    await expect(client.assistants.list()).rejects.toThrow();
    expect(seen).toEqual(['CONNECT codemie.example.test:443']);
  });
});
