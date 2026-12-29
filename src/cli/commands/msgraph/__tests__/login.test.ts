/**
 * PKCE sign-in and the token provider, with an injected fetch and no real browser (AC4, AC6).
 * @group unit
 */

import { createHash } from 'node:crypto';
import { request } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTokenProvider, performLogin, type LoginDeps } from '../auth/login.js';
import type { CacheLookup, TokenCache } from '../auth/token-store.js';
import { DEFAULT_CLIENT_ID, resolveMsgraphEnv, type MsgraphEnv } from '../env.js';
import { MsgraphError } from '../errors.js';
import { makeJwt } from './test-utils.js';

const NOW_S = 1_800_000_000;

function hit(url: string): Promise<number> {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: Number(u.port), path: `${u.pathname}${u.search}` }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode ?? 0));
    });
    req.on('error', reject);
    req.end();
  });
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

describe('msgraph sign-in', () => {
  let dir: string;
  let cachePath: string;
  let env: MsgraphEnv;
  let logged: string[];
  let fetchMock: ReturnType<typeof vi.fn>;
  let deps: LoginDeps;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'msgraph-login-'));
    cachePath = join(dir, 'cache.json');
    env = resolveMsgraphEnv({}, true);
    logged = [];
    fetchMock = vi.fn();
    deps = {
      fetch: fetchMock as unknown as typeof fetch,
      openBrowser: vi.fn(async () => undefined),
      now: () => NOW_S * 1000,
      cachePath,
      log: (line: string) => logged.push(line),
      hasTty: () => true,
      signals: { once: vi.fn(), removeListener: vi.fn() } as never,
    };
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  /** Plays the browser: answers the authorize URL with a wrong-state hit, then the right one. */
  function browserApproving(code: string): { captured: URL[] } {
    const captured: URL[] = [];
    deps.openBrowser = vi.fn(async (url: string) => {
      const authorize = new URL(url);
      captured.push(authorize);
      const redirect = authorize.searchParams.get('redirect_uri') as string;
      const state = authorize.searchParams.get('state') as string;
      setTimeout(() => {
        void hit(`${redirect}/?code=forged&state=wrong`).then(() => hit(`${redirect}/?code=${code}&state=${state}`));
      }, 10);
    });
    return { captured };
  }

  function tokenAndMe(accessToken: string): void {
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).includes('/oauth2/v2.0/token')) {
        return jsonResponse(200, { access_token: accessToken, refresh_token: 'new-rt', expires_in: 3600 });
      }
      return jsonResponse(200, { userPrincipalName: 'jane@contoso.com', mail: 'jane@contoso.com' });
    });
  }

  describe('performLogin', () => {
    it('sends an S256 challenge that matches the verifier, ignores a wrong state, and writes the cache (AC4)', async () => {
      const { captured } = browserApproving('good-code');
      tokenAndMe(makeJwt({ scp: 'Mail.Read' }));

      const cache = await performLogin(env, {}, deps);

      const authorize = captured[0];
      expect(authorize.origin + authorize.pathname).toBe('https://login.microsoftonline.com/common/oauth2/v2.0/authorize');
      expect(authorize.searchParams.get('code_challenge_method')).toBe('S256');
      expect(authorize.searchParams.get('client_id')).toBe(DEFAULT_CLIENT_ID);
      expect(authorize.searchParams.get('response_type')).toBe('code');
      expect(authorize.searchParams.get('prompt')).toBe('select_account');
      expect(authorize.searchParams.get('redirect_uri')).toMatch(/^http:\/\/localhost:\d+$/);
      expect(authorize.searchParams.get('scope')).toContain('Mail.ReadWrite');

      const tokenCall = fetchMock.mock.calls.find((c) => String(c[0]).includes('/token'));
      const body = new URLSearchParams(String((tokenCall?.[1] as RequestInit).body));
      expect(body.get('grant_type')).toBe('authorization_code');
      expect(body.get('code')).toBe('good-code');
      expect(body.get('redirect_uri')).toBe(authorize.searchParams.get('redirect_uri'));
      const verifier = body.get('code_verifier') as string;
      expect(createHash('sha256').update(verifier).digest('base64url')).toBe(authorize.searchParams.get('code_challenge'));

      expect(cache).toMatchObject({ refresh_token: 'new-rt', username: 'jane@contoso.com', client_id: DEFAULT_CLIENT_ID });
      expect(cache.expires_at).toBe(NOW_S + 3600);
      expect(JSON.parse(await readFile(cachePath, 'utf8'))).toEqual(cache);
    });

    it('prints the authorize URL to stderr before opening the browser, never the code', async () => {
      browserApproving('good-code');
      tokenAndMe(makeJwt({}));
      await performLogin(env, { force: true }, deps);
      expect(logged.join('\n')).toContain('https://login.microsoftonline.com/common/oauth2/v2.0/authorize?');
      expect(logged.join('\n')).not.toContain('good-code');
    });

    it('asks for a fresh login with --force', async () => {
      const { captured } = browserApproving('c');
      tokenAndMe(makeJwt({}));
      await performLogin(env, { force: true }, deps);
      expect(captured[0].searchParams.get('prompt')).toBe('login');
    });

    it('falls back to the token claims when /me fails', async () => {
      browserApproving('c');
      fetchMock.mockImplementation(async (url: string) =>
        String(url).includes('/token')
          ? jsonResponse(200, { access_token: makeJwt({ upn: 'claims@contoso.com' }), expires_in: 3600 })
          : jsonResponse(500, {})
      );
      expect((await performLogin(env, {}, deps)).username).toBe('claims@contoso.com');
    });

    it('fails with not_signed_in and no code in the message when the exchange is refused', async () => {
      browserApproving('secret-code');
      fetchMock.mockResolvedValue(jsonResponse(400, { error: 'invalid_grant', error_description: 'bad' }));
      const error = (await performLogin(env, {}, deps).catch((e: unknown) => e)) as MsgraphError;
      expect(error).toBeInstanceOf(MsgraphError);
      expect(error).toMatchObject({ code: 'not_signed_in', exitCode: 2 });
      expect(error.message).toContain('invalid_grant');
      expect(error.message).not.toContain('secret-code');
    });

    it('fails fast with exit 2 and the URL when no browser opens and there is no TTY', async () => {
      deps.openBrowser = vi.fn(async () => {
        throw new Error('no browser');
      });
      deps.hasTty = () => false;
      const error = (await performLogin(env, {}, deps).catch((e: unknown) => e)) as MsgraphError;
      expect(error).toMatchObject({ code: 'not_signed_in', exitCode: 2 });
      expect(error.message).toContain('https://login.microsoftonline.com/common/oauth2/v2.0/authorize?');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('is refused under the fake-Graph switch, with no browser and no request (AC4)', async () => {
      const fake = resolveMsgraphEnv({ CODEMIE_MSGRAPH_TEST_GRAPH: 'http://127.0.0.1:9' }, true);
      const error = (await performLogin(fake, {}, deps).catch((e: unknown) => e)) as MsgraphError;
      expect(error).toBeInstanceOf(MsgraphError);
      expect(error).toMatchObject({ code: 'invalid_input', exitCode: 1 });
      expect(deps.openBrowser).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('createTokenProvider.getToken', () => {
    const legacyExpired = { access_token: 'old', refresh_token: 'old-rt', expires_at: NOW_S - 10, username: 'jane@contoso.com' };

    it('returns the cached token while more than 60 s remain', async () => {
      await writeFile(cachePath, JSON.stringify({ ...legacyExpired, access_token: 'live', expires_at: NOW_S + 61 }));
      expect(await createTokenProvider(env, deps).getToken()).toBe('live');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('shares one refresh between parallel callers (CR-001)', async () => {
      await writeFile(cachePath, JSON.stringify({ ...legacyExpired, expires_at: NOW_S + 59 }));
      fetchMock.mockResolvedValue(jsonResponse(200, { access_token: 'fresh', refresh_token: 'rotated', expires_in: 3600 }));
      const provider = createTokenProvider(env, deps);

      const tokens = await Promise.all([provider.getToken(), provider.getToken(), provider.getToken()]);

      expect(tokens).toEqual(['fresh', 'fresh', 'fresh']);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('waits out a throttled token request (429, Retry-After) and tries again, at most 3 times', async () => {
      await writeFile(cachePath, JSON.stringify({ ...legacyExpired, expires_at: NOW_S + 59 }));
      const throttled = (): Response => new Response('{}', { status: 429, headers: { 'retry-after': '3' } });
      const waits: number[] = [];
      const withSleep = { ...deps, sleep: async (ms: number) => void waits.push(ms) };
      // No prompt: a refresh that keeps failing must not fall back to the browser sign-in.
      const quiet = resolveMsgraphEnv({}, false);
      fetchMock.mockResolvedValueOnce(throttled()).mockResolvedValueOnce(jsonResponse(200, { access_token: 'fresh', expires_in: 3600 }));
      expect(await createTokenProvider(quiet, withSleep).getToken()).toBe('fresh');
      expect(waits).toEqual([3000]);

      await writeFile(cachePath, JSON.stringify({ ...legacyExpired, expires_at: NOW_S + 59 }));
      fetchMock.mockReset();
      waits.length = 0;
      fetchMock.mockImplementation(async () => throttled());
      await expect(createTokenProvider(quiet, withSleep).getToken()).rejects.toMatchObject({ code: 'not_signed_in' });
      expect(fetchMock).toHaveBeenCalledTimes(4);
      expect(waits).toEqual([3000, 3000, 3000]);
    });

    it('refreshes under 60 s and rewrites a legacy cache with client_id', async () => {
      await writeFile(cachePath, JSON.stringify({ ...legacyExpired, expires_at: NOW_S + 59 }));
      fetchMock.mockResolvedValue(jsonResponse(200, { access_token: 'fresh', refresh_token: 'rotated', expires_in: 3600 }));

      expect(await createTokenProvider(env, deps).getToken()).toBe('fresh');

      const body = new URLSearchParams(String((fetchMock.mock.calls[0][1] as RequestInit).body));
      expect(body.get('grant_type')).toBe('refresh_token');
      expect(body.get('refresh_token')).toBe('old-rt');
      expect(body.get('client_id')).toBe(DEFAULT_CLIENT_ID);
      expect(JSON.parse(await readFile(cachePath, 'utf8'))).toEqual({
        access_token: 'fresh',
        refresh_token: 'rotated',
        expires_at: NOW_S + 3600,
        username: 'jane@contoso.com',
        client_id: DEFAULT_CLIENT_ID,
      });
    });

    it('keeps the old refresh token when the answer carries none', async () => {
      await writeFile(cachePath, JSON.stringify(legacyExpired));
      fetchMock.mockResolvedValue(jsonResponse(200, { access_token: 'fresh', expires_in: 3600 }));
      await createTokenProvider(env, deps).getToken();
      expect(JSON.parse(await readFile(cachePath, 'utf8')).refresh_token).toBe('old-rt');
    });

    it('re-reads the cache before refreshing and reuses a refresh another process finished', async () => {
      const fresh: TokenCache = { ...legacyExpired, access_token: 'by-other', expires_at: NOW_S + 3000, client_id: DEFAULT_CLIENT_ID };
      const readCache = vi
        .fn<(clientId: string) => Promise<CacheLookup>>()
        .mockResolvedValueOnce({ ok: true, cache: legacyExpired })
        .mockResolvedValueOnce({ ok: true, cache: fresh });
      deps.readCache = readCache;

      expect(await createTokenProvider(env, deps).getToken()).toBe('by-other');
      expect(fetchMock).not.toHaveBeenCalled();
      expect(readCache).toHaveBeenCalledTimes(2);
    });

    it('forceRefresh refreshes a token the server rejected', async () => {
      await writeFile(cachePath, JSON.stringify({ ...legacyExpired, access_token: 'rejected', expires_at: NOW_S + 3000 }));
      fetchMock.mockResolvedValue(jsonResponse(200, { access_token: 'renewed', refresh_token: 'rt2', expires_in: 3600 }));
      const provider = createTokenProvider(env, deps);

      expect(await provider.getToken()).toBe('rejected');
      expect(await provider.getToken({ forceRefresh: true })).toBe('renewed');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(await provider.getToken()).toBe('renewed');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('a forced refresh asked for while a plain lookup is running is not handed the rejected token', async () => {
      await writeFile(cachePath, JSON.stringify({ ...legacyExpired, access_token: 'rejected', expires_at: NOW_S + 3000 }));
      fetchMock.mockResolvedValue(jsonResponse(200, { access_token: 'renewed', refresh_token: 'rt2', expires_in: 3600 }));
      const provider = createTokenProvider(env, deps);
      expect(await provider.getToken()).toBe('rejected');

      // One request starts a plain lookup; another, just answered 401, asks for a forced refresh at the same time.
      const [plain, forced] = await Promise.all([provider.getToken(), provider.getToken({ forceRefresh: true })]);

      expect(plain).toBe('rejected');
      expect(forced).toBe('renewed');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('treats a token answer of JSON null as a failed sign-in, not a crash (CR-013)', async () => {
      await writeFile(cachePath, JSON.stringify(legacyExpired));
      fetchMock.mockResolvedValue(new Response('null', { status: 200, headers: { 'content-type': 'application/json' } }));
      const quiet = resolveMsgraphEnv({}, false);
      const error = (await createTokenProvider(quiet, deps).getToken().catch((e: unknown) => e)) as MsgraphError;
      expect(error).toBeInstanceOf(MsgraphError);
      expect(error).toMatchObject({ code: 'not_signed_in', exitCode: 2 });
    });

    it('never opens a browser when no prompt is possible, and points at auth login (AC6)', async () => {
      const quiet = resolveMsgraphEnv({}, false);
      const error = (await createTokenProvider(quiet, deps).getToken().catch((e: unknown) => e)) as MsgraphError;
      expect(error).toBeInstanceOf(MsgraphError);
      expect(error).toMatchObject({ code: 'not_signed_in', exitCode: 2, hint: 'codemie msgraph auth login' });
      expect(deps.openBrowser).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('gives not_signed_in, never a crash, for a mismatched or partial cache (AC5)', async () => {
      const quiet = resolveMsgraphEnv({}, false);
      await writeFile(cachePath, JSON.stringify({ ...legacyExpired, client_id: 'other-client', expires_at: NOW_S + 3000 }));
      await expect(createTokenProvider(quiet, deps).getToken()).rejects.toMatchObject({ code: 'not_signed_in' });
      await writeFile(cachePath, '{"access_to');
      deps.retryDelayMs = 5;
      await expect(createTokenProvider(quiet, deps).getToken()).rejects.toMatchObject({ code: 'not_signed_in' });
    });

    it('reports a cache of another client as not_signed_in, without opening the browser over it (AC5)', async () => {
      await writeFile(cachePath, JSON.stringify({ ...legacyExpired, client_id: 'other-client', expires_at: NOW_S + 3000 }));
      browserApproving('c');
      tokenAndMe(makeJwt({}));
      await expect(createTokenProvider(env, deps).getToken()).rejects.toMatchObject({ code: 'not_signed_in' });
      expect(deps.openBrowser).not.toHaveBeenCalled();
    });

    it('refuses a token of another tenant when CODEMIE_MSGRAPH_TENANT is a tenant id', async () => {
      const tenantId = '11111111-2222-3333-4444-555555555555';
      const pinned = resolveMsgraphEnv({ CODEMIE_MSGRAPH_TENANT: tenantId }, false);
      await writeFile(cachePath, JSON.stringify({ ...legacyExpired, access_token: makeJwt({ tid: 'aaaaaaaa-0000-0000-0000-000000000000' }), expires_at: NOW_S + 3000 }));
      await expect(createTokenProvider(pinned, deps).getToken()).rejects.toMatchObject({ code: 'not_signed_in', message: expect.stringMatching(/another tenant/) });
      await writeFile(cachePath, JSON.stringify({ ...legacyExpired, access_token: makeJwt({ tid: tenantId.toUpperCase() }), expires_at: NOW_S + 3000 }));
      expect(await createTokenProvider(pinned, deps).getToken()).toBe(makeJwt({ tid: tenantId.toUpperCase() }));
    });

    it('never hands a real Microsoft Graph token to a fake-Graph server', async () => {
      const fake = resolveMsgraphEnv({ CODEMIE_MSGRAPH_TEST_GRAPH: 'http://127.0.0.1:9' }, false);
      const real = makeJwt({ aud: '00000003-0000-0000-c000-000000000000' });
      await writeFile(cachePath, JSON.stringify({ ...legacyExpired, access_token: real, expires_at: NOW_S + 3000 }));
      await expect(createTokenProvider(fake, deps).getToken()).rejects.toMatchObject({ code: 'invalid_input' });
      const fixture = makeJwt({ aud: 'fake-graph' });
      await writeFile(cachePath, JSON.stringify({ ...legacyExpired, access_token: fixture, expires_at: NOW_S + 3000 }));
      expect(await createTokenProvider(fake, deps).getToken()).toBe(fixture);
    });

    it('scrubs a secret from a refused token answer even where the message is shortened', async () => {
      await writeFile(cachePath, JSON.stringify({ ...legacyExpired, refresh_token: 'RT-SECRET-VALUE' }));
      const quiet = resolveMsgraphEnv({}, false);
      fetchMock.mockResolvedValue(jsonResponse(400, { error: 'invalid_grant RT-SECRET-VALUE', error_description: `${'x'.repeat(190)}RT-SECRET-VALUE` }));
      const error = (await createTokenProvider(quiet, deps).getToken().catch((e: unknown) => e)) as MsgraphError;
      expect(error.message).not.toMatch(/RT-SECRET|SECRET-VALUE/);
    });

    it('opens the browser login when no token is valid and a prompt is possible', async () => {
      browserApproving('c');
      tokenAndMe(makeJwt({ scp: 'Mail.Read' }));
      const token = await createTokenProvider(env, deps).getToken();
      expect(token).toBe(makeJwt({ scp: 'Mail.Read' }));
      expect(deps.openBrowser).toHaveBeenCalledTimes(1);
    });

    it('treats a refused refresh as signed out when no prompt is possible', async () => {
      await writeFile(cachePath, JSON.stringify(legacyExpired));
      fetchMock.mockResolvedValue(jsonResponse(400, { error: 'invalid_grant' }));
      const quiet = resolveMsgraphEnv({}, false);
      await expect(createTokenProvider(quiet, deps).getToken()).rejects.toMatchObject({ code: 'not_signed_in', exitCode: 2 });
      expect(deps.openBrowser).not.toHaveBeenCalled();
    });

    it('under the fake switch uses the cache and never calls the login host', async () => {
      const fake = resolveMsgraphEnv({ CODEMIE_MSGRAPH_TEST_GRAPH: 'http://127.0.0.1:9' }, true);
      await writeFile(cachePath, JSON.stringify({ ...legacyExpired, access_token: 'fake-token', expires_at: NOW_S + 30 }));
      expect(await createTokenProvider(fake, deps).getToken()).toBe('fake-token');

      await writeFile(cachePath, JSON.stringify(legacyExpired));
      await expect(createTokenProvider(fake, deps).getToken()).rejects.toMatchObject({ code: 'not_signed_in' });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(deps.openBrowser).not.toHaveBeenCalled();
    });
  });
});
