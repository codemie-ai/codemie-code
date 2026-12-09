/**
 * Tests for parseSSOToken - shared SSO token decoding (browser callback and headless paste).
 * @group unit
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { parseSSOToken } from '../sso.token-parser.js';

const BASE = 'https://codemie.example.com';
const cookies = { _oauth2_proxy: 'secret-cookie-value' };
const raw = Buffer.from(JSON.stringify({ cookies })).toString('base64');

describe('parseSSOToken', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false }));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('accepts a raw base64 token (trimmed)', async () => {
    const result = await parseSSOToken(`  ${raw}\n`, { codeMieUrl: BASE });
    expect(result.cookies).toEqual(cookies);
    expect(result.apiUrl).toBe(`${BASE}/code-assistant-api`);
  });

  it.each(['token', 'auth', 'data'])('accepts a pasted redirect URL with %s param', async (param) => {
    const url = `http://localhost:1234/?${param}=${encodeURIComponent(raw)}`;
    const result = await parseSSOToken(url, { codeMieUrl: BASE });
    expect(result.cookies).toEqual(cookies);
  });

  it('accepts a scheme-less redirect address carrying a token param', async () => {
    const result = await parseSSOToken(`localhost:1234/?token=${encodeURIComponent(raw)}`, { codeMieUrl: BASE });
    expect(result.cookies).toEqual(cookies);
  });

  it('uses VITE_API_URL from config.js when available', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      text: async () => 'VITE_API_URL: "https://api.example.com/x/"',
    }));
    const result = await parseSSOToken(raw, { codeMieUrl: BASE });
    expect(result.apiUrl).toBe('https://api.example.com/x');
  });

  it('passes a timeout signal to the config.js fetch', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false });
    vi.stubGlobal('fetch', fetchMock);
    await parseSSOToken(raw, { codeMieUrl: BASE });
    expect(fetchMock.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
  });

  it('leaves the config.js fetch unbounded when unboundedFetch is set (browser callback)', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false });
    vi.stubGlobal('fetch', fetchMock);
    await parseSSOToken(raw, { codeMieUrl: BASE, unboundedFetch: true });
    expect(fetchMock.mock.calls[0][1].signal).toBeUndefined();
  });

  it('keeps the caller abort signal on the config.js fetch when unboundedFetch is set', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false });
    vi.stubGlobal('fetch', fetchMock);
    const controller = new AbortController();
    await parseSSOToken(raw, { codeMieUrl: BASE, unboundedFetch: true, signal: controller.signal });
    expect(fetchMock.mock.calls[0][1].signal).toBe(controller.signal);
  });

  it.each([
    ['empty', ''],
    ['whitespace', '   \n'],
    ['garbage', 'not-a-token!!'],
    ['url without token', 'http://localhost:1234/?foo=bar'],
    ['base64 without cookies', Buffer.from(JSON.stringify({ a: 1 })).toString('base64')],
  ])('rejects %s with a fixed message that does not echo the input', async (_l, input) => {
    const err = await parseSSOToken(input, { codeMieUrl: BASE }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message.length).toBeGreaterThan(0);
    if (input.trim()) expect((err as Error).message).not.toContain(input.trim());
  });
});

describe('parseSSOToken requireLocalRedirect', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false }));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    'https://evil.example.org/?token=',
    'evil.example.org/?token=',
  ])('rejects a non-local redirect %s', async (prefix) => {
    await expect(
      parseSSOToken(`${prefix}${encodeURIComponent(raw)}`, { codeMieUrl: BASE, requireLocalRedirect: true })
    ).rejects.toThrow(/Invalid login token/);
  });

  it.each(['localhost:1234', '127.0.0.1:1234', '[::1]:1234'])('accepts a local redirect on %s', async (host) => {
    const result = await parseSSOToken(`http://${host}/?token=${encodeURIComponent(raw)}`, {
      codeMieUrl: BASE,
      requireLocalRedirect: true,
    });
    expect(result.cookies).toEqual(cookies);
  });

  it('still accepts a non-local redirect when the restriction is off', async () => {
    const result = await parseSSOToken(`https://evil.example.org/?token=${encodeURIComponent(raw)}`, { codeMieUrl: BASE });
    expect(result.cookies).toEqual(cookies);
  });
});

describe('parseSSOToken hardening', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('rejects a cookies object with a non-string value', async () => {
    const bad = Buffer.from(JSON.stringify({ cookies: { a: { nested: 1 } } })).toString('base64');
    await expect(parseSSOToken(bad, { codeMieUrl: BASE })).rejects.toThrow(/Token missing cookies and authorization fields/);
  });

  it('rejects an empty cookies object', async () => {
    const empty = Buffer.from(JSON.stringify({ cookies: {} })).toString('base64');
    await expect(parseSSOToken(empty, { codeMieUrl: BASE })).rejects.toThrow(/Token missing cookies and authorization fields/);
  });

  it('does not store credentials when the caller aborts during the config.js fetch', async () => {
    const controller = new AbortController();
    vi.stubGlobal('fetch', vi.fn((_url: string, init: { signal: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('aborted')));
        controller.abort();
      })
    ));
    await expect(parseSSOToken(raw, { codeMieUrl: BASE, signal: controller.signal }))
      .rejects.toThrow('Authentication cancelled by user');
  });

  it('falls back to the default API URL when only the fetch times out', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('timeout')));
    const result = await parseSSOToken(raw, { codeMieUrl: BASE });
    expect(result.apiUrl).toBe(`${BASE}/code-assistant-api`);
  });

  it('honors an abort signal when AbortSignal.any is unavailable', async () => {
    const original = AbortSignal.any;
    (AbortSignal as { any?: unknown }).any = undefined;
    try {
      const controller = new AbortController();
      let during: boolean | undefined;
      let before: boolean | undefined;
      vi.stubGlobal('fetch', vi.fn().mockImplementation(async (_u: string, init: { signal: AbortSignal }) => {
        before = init.signal.aborted;
        controller.abort();
        during = init.signal.aborted;
        return { ok: false };
      }));
      await parseSSOToken(raw, { codeMieUrl: BASE, signal: controller.signal });
      expect(before).toBe(false);
      expect(during).toBe(true);
    } finally {
      (AbortSignal as { any?: unknown }).any = original;
    }
  });

  it('removes its abort listener from the caller signal once the parse settles', async () => {
    const original = AbortSignal.any;
    (AbortSignal as { any?: unknown }).any = undefined;
    try {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false }));
      const controller = new AbortController();
      const add = vi.spyOn(controller.signal, 'addEventListener');
      const remove = vi.spyOn(controller.signal, 'removeEventListener');
      await parseSSOToken(raw, { codeMieUrl: BASE, signal: controller.signal });
      expect(add).toHaveBeenCalledTimes(1);
      expect(remove).toHaveBeenCalledTimes(1);
      expect(remove.mock.calls[0][1]).toBe(add.mock.calls[0][1]);
    } finally {
      (AbortSignal as { any?: unknown }).any = original;
    }
  });
});
