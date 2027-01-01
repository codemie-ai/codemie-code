/**
 * A hook installs the system-proxy dispatcher on its first non-loopback fetch, not at start (undici is a third of a megabyte).
 * @group unit
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const installSystemProxyDispatcher = vi.hoisted(() => vi.fn());
vi.mock('../system-proxy-dispatcher.js', () => ({ installSystemProxyDispatcher }));

describe('installSystemProxyDispatcherLazily', () => {
  const realFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = realFetch;
    installSystemProxyDispatcher.mockClear();
    vi.resetModules();
  });

  async function install() {
    const native = vi.fn().mockResolvedValue(new Response('ok'));
    globalThis.fetch = native as unknown as typeof fetch;
    const { installSystemProxyDispatcherLazily } = await import('../lazy-system-proxy.js');
    installSystemProxyDispatcherLazily();
    return native;
  }

  it.each(['http://127.0.0.1:4001/v1/analytics/hooks', 'http://localhost:4001/x', 'http://[::1]:4001/x'])('sends %s straight to fetch, with no dispatcher', async url => {
    const native = await install();
    await fetch(url, { method: 'POST' });
    expect(native).toHaveBeenCalledWith(url, { method: 'POST' });
    expect(installSystemProxyDispatcher).not.toHaveBeenCalled();
  });

  it.each(['https://codemie.example.com/api', 'http://10.0.0.5:4001/x', 'https://127.0.0.1:4001/x'])('installs the dispatcher before the first request to %s, once', async url => {
    const native = await install();
    await fetch(url);
    await fetch(url);
    expect(installSystemProxyDispatcher).toHaveBeenCalled();
    expect(native).toHaveBeenCalledTimes(2);
    expect(globalThis.fetch).toBe(native);
  });

  it('treats a request it cannot read a URL from as one that needs the dispatcher', async () => {
    const native = await install();
    await fetch(new Request('https://codemie.example.com/x'));
    expect(installSystemProxyDispatcher).toHaveBeenCalled();
    expect(native).toHaveBeenCalledTimes(1);
  });
});
