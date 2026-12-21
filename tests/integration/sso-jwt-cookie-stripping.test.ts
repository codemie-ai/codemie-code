/**
 * SSO login behind a reverse proxy that strips cookies: end-to-end, in-process.
 *
 * WHY: some deployments put a reverse proxy in front of the backend that drops the Cookie header
 * of API requests. The login callback then carries a JWT (its `authorization` field); the login
 * must store that JWT, and the proxy must authenticate upstream requests with
 * `authorization: Bearer <jwt>`. Cookie setups must keep working exactly as before. A stored login
 * never silently switches type afterwards: rejected cookies or an expired JWT mean a re-login.
 *
 * Runs the real resolver, the real file credential store (keytar mocked away) and the real
 * CodeMieProxy against a mock upstream that behaves like the stripping deployment: cookie-only
 * requests are redirected to /oauth2/start, a bearer token whose `exp` is in the future is served.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The keychain is the boundary: logins live in the file store, so the files can be asserted.
vi.mock('keytar', () => {
  throw new Error('no keychain in this test');
});
vi.mock('@/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), success: vi.fn(), isDebugMode: () => false },
}));
vi.mock('@/providers/plugins/sso/sso.detached-login.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/providers/plugins/sso/sso.detached-login.js')>()),
  startDetachedSsoLogin: vi.fn(async () => 'started'),
}));

import { storeSSOAuth, clearSSOAuth } from '@/providers/plugins/sso/auth/index.js';
import { startDetachedSsoLogin } from '@/providers/plugins/sso/sso.detached-login.js';
import { CodeMieProxy } from '@/providers/plugins/sso/proxy/sso.proxy.js';
import { AuthenticationError } from '@/providers/plugins/sso/proxy/proxy-errors.js';
import { clearAnalyticsAuthStatus } from '@/utils/analytics-auth-status.js';
import { deriveUrlStorageKey } from '@/utils/credential-crypto.js';
import { getCodemiePath } from '@/utils/paths.js';
import type { ProxyConfig } from '@/providers/plugins/sso/proxy/proxy-types.js';
import type { SSOAuthResult } from '@/providers/core/types.js';
import '@/providers/plugins/sso/index.js'; // register the SSO provider
import '@/providers/plugins/sso/proxy/plugins/index.js'; // register core plugins

// The credential store fixes its directory when it is first imported (the project's CODEMIE_HOME).
const CREDENTIALS_DIR = getCodemiePath('credentials');
const GATEWAY_KEY = 'gw-secret-key';
const COOKIES = { _oauth2_proxy: 'proxy-session-cookie' };
const COOKIE_HEADER = '_oauth2_proxy=proxy-session-cookie';

/** Unsigned JWT with the given expiry (ms); the resolver and the mock upstream only read `exp`. */
function makeJwt(expMs: number, subject = 'user-1'): string {
  const enc = (o: object): string => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${enc({ alg: 'none' })}.${enc({ sub: subject, exp: Math.floor(expMs / 1000) })}.sig`;
}

function jwtExpMs(token: string): number {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf-8')) as { exp?: number };
    return typeof payload.exp === 'number' ? payload.exp * 1000 : 0;
  } catch {
    return 0;
  }
}

interface Captured {
  method: string;
  url: string;
  authorization: string | undefined;
  cookie: string | undefined;
}

/** How the login check (`GET /v1/user`) answers a cookie-only request while cookies are stripped. */
type CookieRejection = '302' | 'html';

interface Upstream {
  origin: string;
  /** Requests that came through the proxy (everything except the `/v1/user` lookups). */
  proxied: Captured[];
  userLookups: Captured[];
  /** true: behave like the cookie-stripping deployment. */
  stripCookies: boolean;
  cookieRejection: CookieRejection;
  close: () => Promise<void>;
}

async function startUpstream(stripCookies: boolean, cookieRejection: CookieRejection = '302'): Promise<Upstream> {
  const state = { proxied: [] as Captured[], userLookups: [] as Captured[], stripCookies, cookieRejection };

  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const captured: Captured = {
        method: req.method ?? '',
        url: req.url ?? '',
        authorization: req.headers.authorization,
        cookie: req.headers.cookie,
      };
      const bearer = captured.authorization?.startsWith('Bearer ') ? captured.authorization.slice('Bearer '.length) : undefined;
      const bearerValid = bearer !== undefined && jwtExpMs(bearer) > Date.now();
      const cookieValid = captured.cookie !== undefined && !state.stripCookies;
      const isUserLookup = captured.url.split('?')[0].endsWith('/v1/user');
      (isUserLookup ? state.userLookups : state.proxied).push(captured);

      if (bearerValid || cookieValid) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(isUserLookup ? { email: 'user@example.com', applications: [], applications_admin: [] } : { ok: true }));
        return;
      }
      if (isUserLookup && captured.cookie !== undefined && state.cookieRejection === 'html') {
        // The IdP login page served in place of the API answer
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<!doctype html><html><body><form id="kc-form-login"></form></body></html>');
        return;
      }
      res.writeHead(302, { Location: `/oauth2/start?rd=${encodeURIComponent(captured.url)}` });
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;

  return Object.assign(state, {
    origin: `http://127.0.0.1:${port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  });
}

function jwtFile(url: string): string {
  return join(CREDENTIALS_DIR, `jwt-${deriveUrlStorageKey(url)}.enc`);
}

function cookieFile(url: string): string {
  return join(CREDENTIALS_DIR, `${deriveUrlStorageKey(url)}.enc`);
}

function callback(upstream: Upstream, payload: Partial<SSOAuthResult>): SSOAuthResult {
  return { success: true, apiUrl: `${upstream.origin}/code-assistant-api`, ...payload };
}

function proxyConfig(upstream: Upstream): ProxyConfig {
  return { targetApiUrl: upstream.origin, provider: 'ai-run-sso', gatewayKey: GATEWAY_KEY, timeout: 30 };
}

async function post(proxyUrl: string): Promise<Response> {
  return fetch(`${proxyUrl}/v1/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${GATEWAY_KEY}` },
    body: JSON.stringify({ hello: 'world' }),
  });
}

describe('SSO login behind a cookie-stripping reverse proxy (end-to-end, in-process)', () => {
  let tempHome: string;
  let previousHome: string | undefined;
  let upstream: Upstream | undefined;
  let proxy: CodeMieProxy | undefined;

  beforeEach(async () => {
    // Markers and sign-in locks go to a per-test home; the credential files stay in CREDENTIALS_DIR.
    previousHome = process.env.CODEMIE_HOME;
    tempHome = await mkdtemp(join(tmpdir(), 'codemie-jwt-stripping-'));
    process.env.CODEMIE_HOME = tempHome;
    vi.mocked(startDetachedSsoLogin).mockClear();
  });

  afterEach(async () => {
    // Every step runs even when an earlier one throws; the first error is rethrown at the end.
    const errors: unknown[] = [];
    const step = async (cleanup: () => unknown): Promise<void> => {
      try {
        await cleanup();
      } catch (error) {
        errors.push(error);
      }
    };
    const origin = upstream?.origin;
    const server = upstream;
    const running = proxy;
    proxy = undefined;
    upstream = undefined;

    await step(() => vi.useRealTimers());
    await step(() => running?.stop());
    if (origin) await step(() => clearSSOAuth(origin));
    await step(() => server?.close());
    await step(() => {
      if (previousHome === undefined) delete process.env.CODEMIE_HOME;
      else process.env.CODEMIE_HOME = previousHome;
    });
    await step(() => rm(tempHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    if (errors.length > 0) throw errors[0];
  });

  async function startProxy(): Promise<string> {
    proxy = new CodeMieProxy(proxyConfig(upstream!));
    return (await proxy.start()).url;
  }

  describe.each([
    { variant: 'login check redirected to /oauth2/start', cookieRejection: '302' as const, withCookies: true },
    { variant: 'login check answered with the IdP HTML page', cookieRejection: 'html' as const, withCookies: true },
    { variant: 'callback carries no cookies', cookieRejection: '302' as const, withCookies: false },
  ])('cookies stripped ($variant)', ({ cookieRejection, withCookies }) => {
    // @case sso-plugin-authenticate-requests-with_TC_001
    it('stores the SSO JWT and the proxy authenticates upstream with the bearer token', async () => {
      upstream = await startUpstream(true, cookieRejection);
      const token = makeJwt(Date.now() + 60 * 60 * 1000);

      const stored = await storeSSOAuth(
        callback(upstream, { ...(withCookies ? { cookies: COOKIES } : { cookies: {} }), jwt: token }),
        upstream.origin,
      );

      expect(stored?.type).toBe('jwt');
      expect(existsSync(jwtFile(upstream.origin))).toBe(true);
      expect(existsSync(cookieFile(upstream.origin))).toBe(false);

      const proxyUrl = await startProxy();
      const res = await post(proxyUrl);

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
      expect(upstream.proxied).toHaveLength(1);
      expect(upstream.proxied[0].authorization).toBe(`Bearer ${token}`);
      expect(upstream.proxied[0].cookie).toBeUndefined();
      expect(startDetachedSsoLogin).not.toHaveBeenCalled();
    });
  });

  describe('cookies accepted by the server', () => {
    // @case sso-plugin-authenticate-requests-with_TC_001
    it('stores the cookies, not the JWT, and the proxy keeps sending the Cookie header', async () => {
      upstream = await startUpstream(false);
      const token = makeJwt(Date.now() + 60 * 60 * 1000);

      const stored = await storeSSOAuth(callback(upstream, { cookies: COOKIES, jwt: token }), upstream.origin);

      expect(stored?.type).toBe('cookie');
      expect(existsSync(cookieFile(upstream.origin))).toBe(true);
      expect(existsSync(jwtFile(upstream.origin))).toBe(false);

      const proxyUrl = await startProxy();
      const res = await post(proxyUrl);

      expect(res.status).toBe(200);
      expect(upstream.proxied).toHaveLength(1);
      expect(upstream.proxied[0].cookie).toBe(COOKIE_HEADER);
      expect(upstream.proxied[0].authorization).toBeUndefined();
    });
  });

  describe('cookies rejected after login', () => {
    // @case sso-plugin-authenticate-requests-with_TC_007
    it('does not switch to a JWT on its own, starts a re-login, and the JWT re-login reaches the running proxy', async () => {
      upstream = await startUpstream(false);
      const token = makeJwt(Date.now() + 60 * 60 * 1000);
      const stored = await storeSSOAuth(callback(upstream, { cookies: COOKIES, jwt: token }), upstream.origin);
      expect(stored?.type).toBe('cookie');
      const proxyUrl = await startProxy();
      expect((await post(proxyUrl)).status).toBe(200);

      // The reverse proxy starts stripping cookies
      upstream.stripCookies = true;
      const before = upstream.proxied.length;
      const rejected = await post(proxyUrl);
      const rejectedBody = (await rejected.json()) as { type: string; error: { type: string; message: string } };

      expect(rejected.status).toBe(401);
      expect(rejectedBody.error.type).toBe('authentication_error');
      expect(rejectedBody.error.message).toMatch(/^CodeMie SSO session expired\./);
      const afterRejection = upstream.proxied.slice(before);
      expect(afterRejection.length).toBeGreaterThan(0);
      expect(afterRejection.every((r) => r.authorization === undefined && r.cookie === COOKIE_HEADER)).toBe(true);
      expect(existsSync(jwtFile(upstream.origin))).toBe(false);
      expect(startDetachedSsoLogin).toHaveBeenCalledTimes(1);
      expect(startDetachedSsoLogin).toHaveBeenCalledWith(upstream.origin, 'background');

      // The re-login: the callback's cookies are rejected by the login check, so the JWT is stored
      const relogin = await storeSSOAuth(callback(upstream, { cookies: COOKIES, jwt: token }), upstream.origin);
      await clearAnalyticsAuthStatus(); // what a completed login does once the login is stored
      expect(relogin?.type).toBe('jwt');
      expect(existsSync(jwtFile(upstream.origin))).toBe(true);
      expect(existsSync(cookieFile(upstream.origin))).toBe(false);

      // Same proxy instance, no restart
      const res = await post(proxyUrl);

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
      const last = upstream.proxied[upstream.proxied.length - 1];
      expect(last.authorization).toBe(`Bearer ${token}`);
      expect(last.cookie).toBeUndefined();
      expect(startDetachedSsoLogin).toHaveBeenCalledTimes(1);
    });
  });

  describe('expired stored SSO JWT', () => {
    // @case sso-plugin-authenticate-requests-with_TC_008
    it('clears the expired JWT and refuses to start the proxy, telling the user to log in again', async () => {
      upstream = await startUpstream(true);
      const stored = await storeSSOAuth(callback(upstream, { jwt: makeJwt(Date.now() - 60 * 1000) }), upstream.origin);
      expect(stored?.type).toBe('jwt');
      expect(existsSync(jwtFile(upstream.origin))).toBe(true);

      // Held in the shared variable so afterEach stops it if start() wrongly succeeds.
      proxy = new CodeMieProxy(proxyConfig(upstream));
      const start = proxy.start();

      await expect(start).rejects.toBeInstanceOf(AuthenticationError);
      await expect(start).rejects.toThrow(`SSO credentials not found for ${upstream.origin}`);
      await expect(start).rejects.toThrow('Please run: codemie profile login --url');
      expect(existsSync(jwtFile(upstream.origin))).toBe(false);
      expect(upstream.proxied).toHaveLength(0);
    });

    // @case sso-plugin-authenticate-requests-with_TC_008
    it('sends the JWT that expired mid-session, and the server rejection starts a re-login', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      upstream = await startUpstream(true);
      const token = makeJwt(Date.now() + 60 * 1000);
      await storeSSOAuth(callback(upstream, { jwt: token }), upstream.origin);
      const proxyUrl = await startProxy();
      expect((await post(proxyUrl)).status).toBe(200);
      expect(startDetachedSsoLogin).not.toHaveBeenCalled();

      vi.setSystemTime(Date.now() + 2 * 60 * 1000); // past the token's exp
      const before = upstream.proxied.length;
      const res = await post(proxyUrl);
      const body = (await res.json()) as { type: string; error: { type: string; message: string } };

      const sent = upstream.proxied.slice(before);
      expect(sent).toHaveLength(1);
      expect(sent[0].authorization).toBe(`Bearer ${token}`);
      expect(res.status).toBe(401);
      expect(body.error.type).toBe('authentication_error');
      expect(body.error.message).toMatch(/^CodeMie SSO session expired\./);
      expect(startDetachedSsoLogin).toHaveBeenCalledTimes(1);
      expect(startDetachedSsoLogin).toHaveBeenCalledWith(upstream.origin, 'background');
    });
  });
});
