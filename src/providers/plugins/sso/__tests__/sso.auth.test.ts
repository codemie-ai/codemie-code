/**
 * Tests for CodeMieSSO: login storage through the SSO auth resolver, and callback parsing.
 * (recordExpiresAt, formerly effectiveExpiresAt, is covered in auth/__tests__/selection.test.ts.)
 * @group unit
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const {
  retrieveSSOCredentials,
  clearSSOCredentials,
  storeSSOCredentials,
  storeJWTCredentials,
  clearJWTCredentials,
  retrieveJWTCredentials,
  fetchCodeMieUserInfo,
} = vi.hoisted(() => ({
  retrieveSSOCredentials: vi.fn(),
  clearSSOCredentials: vi.fn(),
  storeSSOCredentials: vi.fn(),
  storeJWTCredentials: vi.fn(),
  clearJWTCredentials: vi.fn(),
  retrieveJWTCredentials: vi.fn(),
  fetchCodeMieUserInfo: vi.fn(),
}));

vi.mock('@/utils/security.js', () => ({
  CredentialStore: {
    getInstance: () => ({
      retrieveSSOCredentials,
      clearSSOCredentials,
      storeSSOCredentials,
      storeJWTCredentials,
      clearJWTCredentials,
      retrieveJWTCredentials,
    }),
  },
}));
// The login-time cookie check (cookie strategy isAccepted) must not reach the network.
vi.mock('@/providers/core/codemie-auth-helpers.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/providers/core/codemie-auth-helpers.js')>()),
  fetchCodeMieUserInfo,
}));
vi.mock('open', () => ({ default: (...a: unknown[]) => openMock(...a) }));
// On Windows the browser login opens its URL with explorer.exe through spawn: never launch it from a test
vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  spawn: vi.fn(() => ({ unref: () => undefined })),
}));
vi.mock('@/utils/analytics-auth-status.js', () => ({ clearAnalyticsAuthStatus: vi.fn() }));
vi.mock('@/providers/core/credential-owner.js', () => ({ withVerifiedOwner: vi.fn() }));

const { promptForPastedToken, openMock } = vi.hoisted(() => ({
  promptForPastedToken: vi.fn(),
  openMock: vi.fn(),
}));
const { confirmPastedLogin, confirmLoginAddress } = vi.hoisted(() => ({
  confirmPastedLogin: vi.fn(),
  confirmLoginAddress: vi.fn(),
}));
vi.mock('../sso.owner-confirm.js', () => ({
  confirmPastedLogin,
  confirmLoginAddress,
  NOT_CONFIRMED_MESSAGE: 'Login not confirmed. No credentials were stored.',
}));
vi.mock('../sso.paste-prompt.js', () => ({ promptForPastedToken, ABORT_MESSAGE: 'Authentication cancelled by user' }));

import { deriveExpiresAt, CodeMieSSO } from '../sso.auth.js';
import { resolveSSOAuthForUrl } from '../auth/index.js';
import { ConfigurationError } from '@/utils/errors.js';

beforeEach(() => {
  retrieveSSOCredentials.mockReset().mockResolvedValue(null);
  retrieveJWTCredentials.mockReset().mockResolvedValue(null);
  fetchCodeMieUserInfo.mockReset().mockResolvedValue({ email: 'u@test.com' });
  // Every browser login passes the API-address check unless a test says otherwise
  confirmLoginAddress.mockReset().mockResolvedValue(true);
  confirmPastedLogin.mockReset().mockResolvedValue(true);
});

function makeJwt(exp: number): string {
  const payload = { sub: 'uid', email: 'u@test.com', exp, iss: 'codemie-local' };
  const b64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `eyJhbGciOiJSUzI1NiJ9.${b64}.fakesig`;
}

describe('deriveExpiresAt', () => {
  it('returns JWT exp * 1000 when codemie_access_token is a valid JWT with exp', () => {
    const exp = Math.floor(Date.now() / 1000) + 7 * 24 * 3600; // 1 week
    const jwt = makeJwt(exp);

    const result = deriveExpiresAt({ codemie_access_token: jwt });

    expect(result).toBe(exp * 1000);
  });

  it('returns undefined when codemie_access_token is malformed', () => {
    expect(deriveExpiresAt({ codemie_access_token: 'not.a.valid.jwt.at.all' })).toBeUndefined();
  });

  // Chosen behaviour (EPMCDME-17014): a token whose expiry cannot be read gets no local expiry rather
  // than an invented one; only the server's rejection ends such a session.
  it.each([
    ['a JWT without an exp claim', `eyJhbGciOiJSUzI1NiJ9.${Buffer.from(JSON.stringify({ sub: 'uid' })).toString('base64url')}.sig`],
    ['a JWT with a non-numeric exp', `eyJhbGciOiJSUzI1NiJ9.${Buffer.from(JSON.stringify({ exp: 'soon' })).toString('base64url')}.sig`],
    ['a JWT whose payload is not JSON', 'eyJhbGciOiJSUzI1NiJ9.bm90LWpzb24.sig'],
    ['a token with too few parts', 'opaque-token'],
  ])('returns no expiry for %s, not a synthetic 24 h', (_label, token) => {
    expect(deriveExpiresAt({ codemie_access_token: token })).toBeUndefined();
  });

  it('returns undefined when codemie_access_token cookie is absent', () => {
    expect(deriveExpiresAt({})).toBeUndefined();
    expect(deriveExpiresAt({ _oauth2_proxy: 'abc' })).toBeUndefined();
  });
});

describe('resolveSSOAuthForUrl (formerly CodeMieSSO.getStoredCredentials)', () => {
  const url = 'https://codemie.example.com';
  beforeEach(() => {
    clearSSOCredentials.mockReset();
  });

  it('returns cookie-only credentials stored over 24h ago without clearing them', async () => {
    const stale = Date.now() - (24 * 60 * 60 * 1000 + 60 * 1000);
    const creds = { cookies: { _oauth2_proxy: 'x' }, apiUrl: url, expiresAt: stale };
    retrieveSSOCredentials.mockResolvedValue(creds);

    const result = await resolveSSOAuthForUrl(url);

    expect(result).toMatchObject({ type: 'cookie', apiUrl: url });
    expect(result?.type === 'cookie' && result.cookies).toBe(creds.cookies);
    expect(clearSSOCredentials).not.toHaveBeenCalled();
  });

  it('keeps a credential whose codemie_access_token has no readable exp: only the server ends such a session', async () => {
    const creds = { cookies: { codemie_access_token: 'opaque-token' }, apiUrl: url }; // no expiresAt: none could be derived
    retrieveSSOCredentials.mockResolvedValue(creds);

    const result = await resolveSSOAuthForUrl(url);

    expect(result).toMatchObject({ type: 'cookie', apiUrl: url });
    expect(result?.type === 'cookie' && result.cookies).toBe(creds.cookies);
    expect(clearSSOCredentials).not.toHaveBeenCalled();
  });

  it('clears and returns null for JWT-bearing credentials past their exp', async () => {
    const creds = {
      cookies: { codemie_access_token: makeJwt(Math.floor(Date.now() / 1000) - 60) },
      apiUrl: url,
      expiresAt: Date.now() - 60 * 1000,
    };
    retrieveSSOCredentials.mockResolvedValue(creds);

    const result = await resolveSSOAuthForUrl(url);

    expect(result).toBeNull();
    expect(clearSSOCredentials).toHaveBeenCalledWith(url);
  });
});

describe('CodeMieSSO.authenticate storage', () => {
  it('stores no expiresAt when the callback carries only _oauth2_proxy', async () => {
    storeSSOCredentials.mockReset();
    const sso = new CodeMieSSO();
    vi.spyOn(sso as never, 'startLocalServer').mockResolvedValue(1234 as never);
    vi.spyOn(sso as never, 'waitForCallback').mockResolvedValue({
      success: true,
      apiUrl: 'https://codemie.example.com/code-assistant-api',
      cookies: { _oauth2_proxy: 'x' },
    } as never);

    const result = await sso.authenticate({ codeMieUrl: 'https://codemie.example.com', quiet: true });

    expect(result.success).toBe(true);
    expect(storeSSOCredentials).toHaveBeenCalledTimes(1);
    const stored = storeSSOCredentials.mock.calls[0][0];
    expect(stored).not.toHaveProperty('expiresAt');
  });
});

describe('CodeMieSSO.authenticate storage — JWT fallback', () => {
  const codeMieUrl = 'https://codemie.example.com';
  const apiUrl = `${codeMieUrl}/code-assistant-api`;

  beforeEach(() => {
    storeSSOCredentials.mockReset();
    storeJWTCredentials.mockReset();
  });

  async function authenticateWith(result: Record<string, unknown>) {
    const sso = new CodeMieSSO();
    vi.spyOn(sso as never, 'startLocalServer').mockResolvedValue(1234 as never);
    vi.spyOn(sso as never, 'waitForCallback').mockResolvedValue({ success: true, apiUrl, ...result } as never);
    return sso.authenticate({ codeMieUrl, quiet: true });
  }

  it('stores the JWT with its exp when the callback carries no cookies', async () => {
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const jwt = makeJwt(exp);

    await authenticateWith({ cookies: {}, jwt });

    expect(storeSSOCredentials).not.toHaveBeenCalled();
    expect(storeJWTCredentials).toHaveBeenCalledWith(
      { token: jwt, apiUrl, expiresAt: exp * 1000, authType: 'jwt', storedAt: expect.any(Number) },
      codeMieUrl,
    );
  });

  it('stores no expiresAt for a JWT without a readable exp', async () => {
    await authenticateWith({ jwt: 'opaque-token' });

    expect(storeJWTCredentials).toHaveBeenCalledTimes(1);
    expect(storeJWTCredentials.mock.calls[0][0]).not.toHaveProperty('expiresAt');
  });

  it('stores the cookies, not the JWT, when the callback carries both', async () => {
    await authenticateWith({ cookies: { _oauth2_proxy: 'x' }, jwt: 'opaque-token' });

    expect(storeSSOCredentials).toHaveBeenCalledTimes(1);
    expect(storeJWTCredentials).not.toHaveBeenCalled();
  });

  it('unusable cookies fall back to jwt', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false });
    vi.stubGlobal('fetch', fetchMock);
    try {
      const parser = new CodeMieSSO();
      (parser as unknown as { codeMieUrl: string }).codeMieUrl = codeMieUrl;
      const token = Buffer.from(JSON.stringify({ cookies: { '': 'x', session: 'v\u0007' }, authorization: 'Bearer abc.def.ghi' })).toString('base64');
      const parsed = await (parser as unknown as { handleCallback(u: URL): Promise<Record<string, unknown>> })
        .handleCallback(new URL(`http://localhost:1234/?token=${encodeURIComponent(token)}`));

      const [, init] = fetchMock.mock.calls[0] as [string, { headers: Record<string, string> }];
      expect(init.headers).toEqual({ authorization: 'Bearer abc.def.ghi' });
      expect(parsed).toMatchObject({ success: true, jwt: 'abc.def.ghi' });
      expect(parsed).not.toHaveProperty('cookies');

      const { success: _success, ...rest } = parsed;
      await authenticateWith(rest);

      expect(storeSSOCredentials).not.toHaveBeenCalled();
      expect(storeJWTCredentials).toHaveBeenCalledWith(expect.objectContaining({ token: 'abc.def.ghi', authType: 'jwt' }), codeMieUrl);
      expect(fetchCodeMieUserInfo).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('CodeMieSSO.authenticate browser login confirmation', () => {
  const codeMieUrl = 'https://codemie.example.com';
  const apiUrl = `${codeMieUrl}/code-assistant-api`;
  const cookies = { _oauth2_proxy: 'x' };

  beforeEach(() => {
    storeSSOCredentials.mockReset();
    storeJWTCredentials.mockReset();
    confirmLoginAddress.mockReset().mockResolvedValue(true);
    confirmPastedLogin.mockReset();
  });

  async function browserLoginWith(
    result: Record<string, unknown>,
    extra: { beforeConfirmation?: () => void } = {}
  ) {
    const sso = new CodeMieSSO();
    vi.spyOn(sso as never, 'startLocalServer').mockResolvedValue(1234 as never);
    vi.spyOn(sso as never, 'waitForCallback').mockResolvedValue(result as never);
    return sso.authenticate({ codeMieUrl, quiet: true, ...extra });
  }

  it('checks the callback API address before storing it', async () => {
    await browserLoginWith({ success: true, apiUrl, cookies });

    expect(confirmLoginAddress).toHaveBeenCalledTimes(1);
    expect(confirmLoginAddress.mock.calls[0][0]).toMatchObject({ apiUrl, cookies });
    expect(confirmLoginAddress.mock.calls[0][1]).toBe(codeMieUrl);
    expect(confirmLoginAddress.mock.invocationCallOrder[0]).toBeLessThan(storeSSOCredentials.mock.invocationCallOrder[0]);
  });

  it('asks no account question on a browser login', async () => {
    await browserLoginWith({ success: true, apiUrl, cookies });

    expect(confirmPastedLogin).not.toHaveBeenCalled();
  });

  it('passes the caller spinner hook to the address check', async () => {
    const beforeConfirmation = vi.fn();

    await browserLoginWith({ success: true, apiUrl, cookies }, { beforeConfirmation });

    expect(confirmLoginAddress.mock.calls[0][3]).toBe(beforeConfirmation);
  });

  it('stores nothing and reports the decline when the API address is not confirmed', async () => {
    confirmLoginAddress.mockResolvedValue(false);

    const result = await browserLoginWith({ success: true, apiUrl, cookies });

    expect(result).toMatchObject({ success: false, error: 'Login not confirmed. No credentials were stored.' });
    expect(storeSSOCredentials).not.toHaveBeenCalled();
    expect(storeJWTCredentials).not.toHaveBeenCalled();
  });

  it('reports a refusal from the address check and stores nothing', async () => {
    confirmLoginAddress.mockRejectedValue(new ConfigurationError('The backend names a different API address for this login.'));

    const result = await browserLoginWith({ success: true, apiUrl: 'https://api.other.example.org', cookies });

    expect(result).toMatchObject({ success: false, error: expect.stringContaining('different API address') });
    expect(storeSSOCredentials).not.toHaveBeenCalled();
  });

  it('checks the signed-in address when the callback names no API address', async () => {
    await browserLoginWith({ success: true, cookies });

    expect(confirmLoginAddress.mock.calls[0][0]).toMatchObject({ apiUrl });
  });

  it('asks nothing about a failed callback', async () => {
    const result = await browserLoginWith({ success: false, error: 'Missing token parameter in OAuth callback' });

    expect(confirmLoginAddress).not.toHaveBeenCalled();
    expect(confirmPastedLogin).not.toHaveBeenCalled();
    expect(result).toMatchObject({ success: false, error: 'Missing token parameter in OAuth callback' });
  });
});

describe('CodeMieSSO.clearStoredCredentials', () => {
  it('clears both the SSO cookie slot and the JWT slot', async () => {
    clearSSOCredentials.mockReset();
    clearJWTCredentials.mockReset();

    await new CodeMieSSO().clearStoredCredentials('https://codemie.example.com');

    expect(clearSSOCredentials).toHaveBeenCalledWith('https://codemie.example.com');
    expect(clearJWTCredentials).toHaveBeenCalledWith('https://codemie.example.com');
  });
});

describe('CodeMieSSO callback parsing', () => {
  const codeMieUrl = 'https://codemie.example.com';
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValue({ ok: false });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function callback(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sso = new CodeMieSSO();
    (sso as unknown as { codeMieUrl: string }).codeMieUrl = codeMieUrl;
    const token = Buffer.from(JSON.stringify(payload)).toString('base64');
    const url = new URL(`http://localhost:1234/?token=${encodeURIComponent(token)}`);
    return (sso as unknown as { handleCallback(u: URL): Promise<Record<string, unknown>> }).handleCallback(url);
  }

  it.each([['Bearer abc.def.ghi'], ['bearer abc.def.ghi'], ['  BEARER   abc.def.ghi  '], ['abc.def.ghi']])(
    'takes the raw JWT from an authorization field of %j',
    async (authorization) => {
      const result = await callback({ authorization });
      expect(result).toMatchObject({ success: true, jwt: 'abc.def.ghi' });
    }
  );

  it('authenticates the config.js lookup with the JWT when there are no cookies', async () => {
    await callback({ cookies: {}, authorization: 'Bearer abc.def.ghi' });

    const [, init] = fetchMock.mock.calls[0] as [string, { headers: Record<string, string> }];
    expect(init.headers).toEqual({ authorization: 'Bearer abc.def.ghi' });
  });

  it('authenticates the config.js lookup with cookies when present, and returns no jwt', async () => {
    const result = await callback({ cookies: { a: '1', b: '2' } });

    const [, init] = fetchMock.mock.calls[0] as [string, { headers: Record<string, string> }];
    expect(init.headers).toEqual({ cookie: 'a=1; b=2' });
    expect(result).toMatchObject({ success: true, cookies: { a: '1', b: '2' } });
    expect(result).not.toHaveProperty('jwt');
  });

  it('fails when the payload carries neither cookies nor an authorization field', async () => {
    const result = await callback({ cookies: {}, authorization: '   ' });

    expect(result).toEqual({ success: false, error: 'Token missing cookies and authorization fields' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('CodeMieSSO.authenticate headless', () => {
  const validToken = Buffer.from(JSON.stringify({ cookies: { _oauth2_proxy: 'x' } })).toString('base64');
  beforeEach(() => {
    storeSSOCredentials.mockReset();
    promptForPastedToken.mockReset();
    confirmPastedLogin.mockReset().mockResolvedValue(true);
    openMock.mockReset();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false }));
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  it('stores credentials from a pasted token without starting a server or opening a browser', async () => {
    promptForPastedToken.mockResolvedValue(validToken);
    const sso = new CodeMieSSO();
    const server = vi.spyOn(sso as never, 'startLocalServer');

    const result = await sso.authenticate({ codeMieUrl: 'https://codemie.example.com', headless: true });

    expect(result.success).toBe(true);
    expect(server).not.toHaveBeenCalled();
    expect(openMock).not.toHaveBeenCalled();
    expect(storeSSOCredentials).toHaveBeenCalledTimes(1);
  });

  it('asks for confirmation before storing and stores nothing when it is declined', async () => {
    promptForPastedToken.mockResolvedValue(validToken);
    confirmPastedLogin.mockResolvedValue(false);

    const result = await new CodeMieSSO().authenticate({ codeMieUrl: 'https://codemie.example.com', headless: true });

    expect(confirmPastedLogin).toHaveBeenCalledTimes(1);
    expect(confirmPastedLogin.mock.calls[0][0]).toMatchObject({ cookies: { _oauth2_proxy: 'x' } });
    expect(confirmPastedLogin.mock.calls[0][1]).toBe('https://codemie.example.com');
    expect(result).toMatchObject({ success: false, error: 'Login not confirmed. No credentials were stored.' });
    expect(promptForPastedToken).toHaveBeenCalledTimes(1);
    expect(storeSSOCredentials).not.toHaveBeenCalled();
  });

  it('does not print the login URL under quiet: headless is rejected before any output', async () => {
    promptForPastedToken.mockResolvedValue(validToken);
    (console.log as unknown as ReturnType<typeof vi.fn>).mockClear();
    const result = await new CodeMieSSO().authenticate({ codeMieUrl: 'https://codemie.example.com', headless: true, quiet: true });
    expect(result.success).toBe(false);
    const out = (console.log as unknown as ReturnType<typeof vi.fn>).mock.calls.map(c => String(c[0])).join('\n');
    expect(out).not.toContain('https://codemie.example.com/code-assistant-api/v1/auth/login/');
  });

  it('retries bad pastes up to 3 times, then fails with nothing stored and no input echoed', async () => {
    promptForPastedToken.mockResolvedValue('garbage-input');
    const result = await new CodeMieSSO().authenticate({ codeMieUrl: 'https://codemie.example.com', headless: true });
    expect(result.success).toBe(false);
    expect(promptForPastedToken).toHaveBeenCalledTimes(3);
    expect(storeSSOCredentials).not.toHaveBeenCalled();
    expect(result.error).not.toContain('garbage-input');
  });

  it('rejects a pasted URL on a non-local host and stores nothing', async () => {
    promptForPastedToken.mockResolvedValue(`https://evil.example.org/?token=${encodeURIComponent(validToken)}`);
    const result = await new CodeMieSSO().authenticate({ codeMieUrl: 'https://codemie.example.com', headless: true });
    expect(result.success).toBe(false);
    expect(storeSSOCredentials).not.toHaveBeenCalled();
  });

  it('reports cancellation when the prompt aborts', async () => {
    promptForPastedToken.mockRejectedValue(Object.assign(new Error('x'), { name: 'AbortError' }));
    const result = await new CodeMieSSO().authenticate({ codeMieUrl: 'https://codemie.example.com', headless: true });
    expect(result).toEqual({ success: false, error: 'Authentication cancelled by user' });
  });
});

describe('CodeMieSSO browser callback', () => {
  const BASE = 'https://codemie.example.com';
  const cookies = { _oauth2_proxy: 'x' };
  const token = Buffer.from(JSON.stringify({ cookies })).toString('base64');
  type CallbackHandler = { codeMieUrl: string; handleCallback(url: URL): Promise<Record<string, unknown>> };

  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false }));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('resolves a ?token= callback URL into apiUrl and cookies', async () => {
    const sso = new CodeMieSSO() as unknown as CallbackHandler;
    sso.codeMieUrl = BASE;
    const result = await sso.handleCallback(new URL(`http://localhost:1234/?token=${encodeURIComponent(token)}`));
    expect(result).toEqual({ success: true, apiUrl: `${BASE}/code-assistant-api`, cookies });
  });

  it('keeps the original missing-token text on the browser callback', async () => {
    const sso = new CodeMieSSO() as unknown as CallbackHandler;
    sso.codeMieUrl = BASE;
    const result = await sso.handleCallback(new URL('http://localhost:1234/?foo=bar'));
    expect(result).toEqual({ success: false, error: 'Missing token parameter in OAuth callback' });
  });

  it('keeps the original missing-cookies text on the browser callback', async () => {
    const sso = new CodeMieSSO() as unknown as CallbackHandler;
    sso.codeMieUrl = BASE;
    const noCookies = Buffer.from(JSON.stringify({ a: 1 })).toString('base64');
    const result = await sso.handleCallback(new URL(`http://localhost:1234/?token=${encodeURIComponent(noCookies)}`));
    expect(result).toEqual({ success: false, error: 'Token missing cookies and authorization fields' });
  });

  it('rejects a callback cookie whose value is not a string', async () => {
    const sso = new CodeMieSSO() as unknown as CallbackHandler;
    sso.codeMieUrl = BASE;
    const nested = Buffer.from(JSON.stringify({ cookies: { a: { nested: 1 } } })).toString('base64');
    const result = await sso.handleCallback(new URL(`http://localhost:1234/?token=${encodeURIComponent(nested)}`));
    expect(result).toEqual({ success: false, error: 'Token missing cookies and authorization fields' });
  });

  it('restores a + in a base64 callback token passed without encoding', async () => {
    const sso = new CodeMieSSO() as unknown as CallbackHandler;
    sso.codeMieUrl = BASE;
    const plusCookies = { _oauth2_proxy: '~~~~' };
    const plusToken = Buffer.from(JSON.stringify({ cookies: plusCookies })).toString('base64');
    expect(plusToken).toContain('+');
    const result = await sso.handleCallback(new URL(`http://localhost:1234/?token=${plusToken}`));
    expect(result).toEqual({ success: true, apiUrl: `${BASE}/code-assistant-api`, cookies: plusCookies });
  });

  it('reports a callback without a token as a failure', async () => {
    const sso = new CodeMieSSO() as unknown as CallbackHandler;
    sso.codeMieUrl = BASE;
    const result = await sso.handleCallback(new URL('http://localhost:1234/?foo=bar'));
    expect(result.success).toBe(false);
    expect(typeof result.error).toBe('string');
  });
});

describe('CodeMieSSO headless hardening', () => {
  const validToken = Buffer.from(JSON.stringify({ cookies: { _oauth2_proxy: 'x' } })).toString('base64');
  beforeEach(() => {
    storeSSOCredentials.mockReset();
    promptForPastedToken.mockReset();
    confirmPastedLogin.mockReset().mockResolvedValue(true);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('stores the VITE_API_URL from config.js, not the default API base', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      text: async () => 'VITE_API_URL: "https://api.override.example.com/v2/"',
    }));
    promptForPastedToken.mockResolvedValue(validToken);

    await new CodeMieSSO().authenticate({ codeMieUrl: 'https://codemie.example.com', headless: true });

    expect(storeSSOCredentials).toHaveBeenCalledTimes(1);
    const [stored] = storeSSOCredentials.mock.calls[0];
    expect(stored.apiUrl).toBe('https://api.override.example.com/v2');
  });

  it('rejects headless combined with quiet and never prompts', async () => {
    const result = await new CodeMieSSO().authenticate({
      codeMieUrl: 'https://codemie.example.com',
      headless: true,
      quiet: true,
    });
    expect(result.success).toBe(false);
    expect(result.error).toContain('quiet');
    expect(promptForPastedToken).not.toHaveBeenCalled();
    expect(storeSSOCredentials).not.toHaveBeenCalled();
  });

  it('ends the login at once when the user cancels during the token parse, without prompting again', async () => {
    promptForPastedToken.mockResolvedValue(validToken);
    const sso = new CodeMieSSO();
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => {
      (sso as unknown as { abortController: AbortController }).abortController.abort();
      throw new Error('network down');
    }));

    const result = await sso.authenticate({ codeMieUrl: 'https://codemie.example.com', headless: true });

    expect(result.success).toBe(false);
    expect(promptForPastedToken).toHaveBeenCalledTimes(1);
    expect(storeSSOCredentials).not.toHaveBeenCalled();
  });

  it('gives a headless paste more than the 2-minute browser deadline by default, and honors an explicit timeout', async () => {
    promptForPastedToken.mockResolvedValue(validToken);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false }));

    await new CodeMieSSO().authenticate({ codeMieUrl: 'https://codemie.example.com', headless: true });
    expect(promptForPastedToken.mock.calls[0][0].deadlineMs).toBeGreaterThan(120000);
    expect(promptForPastedToken.mock.calls[0][0].deadlineMs).toBeLessThanOrEqual(300000);

    promptForPastedToken.mockClear();
    await new CodeMieSSO().authenticate({ codeMieUrl: 'https://codemie.example.com', headless: true, timeout: 60000 });
    expect(promptForPastedToken.mock.calls[0][0].deadlineMs).toBeLessThanOrEqual(60000);
  });
});
