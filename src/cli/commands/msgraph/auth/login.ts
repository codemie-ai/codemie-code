/**
 * Authorization Code + PKCE (S256) sign-in in the system browser, and the token provider every Graph request uses.
 * The authorization code travels only on the loopback request and in the token POST body; it is never logged,
 * printed or placed in an error message.
 */

import { createHash, randomBytes } from 'node:crypto';
import { openUrlInBrowser } from '@/utils/browser.js';
import { sanitize } from '@/mcp/auth/callback-server.js';
import type { MsgraphEnv } from '../env.js';
import { type MsgraphError, invalidInput, notSignedIn } from '../errors.js';
import { startLoopback, type SignalSource } from './loopback.js';
import { SCOPE_STRING, decodeJwtPayload } from './scopes.js';
import { MAX_TRIES, retryAfterMs } from '../graph/send.js';
import { defaultCachePath, readTokenCache, writeTokenCache, type CacheLookup, type TokenCache } from './token-store.js';

const LOGIN_HOST = 'https://login.microsoftonline.com';
/// Refresh when this many seconds or fewer remain, as the former skill script did.
const REFRESH_MARGIN_S = 60;

/** Everything sign-in touches outside the process, replaceable in tests. All members are optional. */
export interface LoginDeps {
  fetch?: typeof fetch;
  openBrowser?: (url: string) => Promise<void>;
  now?: () => number;
  cachePath?: string;
  /** One line to stderr. */
  log?: (line: string) => void;
  hasTty?: () => boolean;
  signals?: SignalSource;
  /** Reads the cache for a client id; defaults to the file at `cachePath`. */
  readCache?: (clientId: string) => Promise<CacheLookup>;
  retryDelayMs?: number;
  /** Waits out a throttled token request; defaults to a timer. */
  sleep?: (ms: number) => Promise<void>;
}

export interface LoginOptions {
  /** Ask for a fresh login (`prompt=login`) instead of the account picker. */
  force?: boolean;
}

export interface TokenProvider {
  /** A valid access token; `forceRefresh` renews the one the server just rejected. */
  getToken(options?: { forceRefresh?: boolean }): Promise<string>;
}

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
}

function tokenUrl(env: MsgraphEnv): string {
  return `${LOGIN_HOST}/${env.tenant}/oauth2/v2.0/token`;
}

function nowSeconds(deps: LoginDeps): number {
  return Math.floor((deps.now ?? Date.now)() / 1000);
}

function secondsLeft(cache: TokenCache, deps: LoginDeps): number {
  return cache.expires_at - nowSeconds(deps);
}

/** Lifetime of a new token: Graph's `expires_in` when it is a sane number of seconds, otherwise one hour. */
function lifetimeSeconds(tokens: TokenResponse): number {
  const value = tokens.expires_in;
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 86_400 ? Math.floor(value) : 3600;
}

const TENANT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A tenant id in CODEMIE_MSGRAPH_TENANT must be the token's `tid`; `common`, `organizations` or a domain cannot be compared. */
function tenantMatches(tenant: string, accessToken: string): boolean {
  if (!TENANT_ID.test(tenant)) return true;
  const tid = decodeJwtPayload(accessToken)?.tid;
  return typeof tid !== 'string' || tid.toLowerCase() === tenant.toLowerCase();
}

const GRAPH_AUDIENCES = new Set(['00000003-0000-0000-c000-000000000000', 'https://graph.microsoft.com', 'https://graph.microsoft.com/']);

/** Whether a token was issued for the real Microsoft Graph (its audience), as opposed to a test fixture's token. */
export function isGraphIssuedToken(accessToken: string): boolean {
  const aud = decodeJwtPayload(accessToken)?.aud;
  return typeof aud === 'string' && GRAPH_AUDIENCES.has(aud.toLowerCase());
}

/** POST a token request. `secrets` (an authorization or refresh token) are scrubbed from any message built from the answer. */
async function postToken(
  env: MsgraphEnv,
  body: Record<string, string>,
  deps: LoginDeps,
  secrets: readonly string[]
): Promise<TokenResponse> {
  if (!env.loginAllowed) throw invalidInput('Sign-in is not available while CODEMIE_MSGRAPH_TEST_GRAPH is set.');
  let response: Response;
  for (let attempt = 1; ; attempt++) {
    try {
      response = await (deps.fetch ?? fetch)(tokenUrl(env), {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: new URLSearchParams(body).toString(),
        signal: AbortSignal.timeout(env.requestTimeoutMs),
      });
    } catch (error) {
      throw notSignedIn(`The sign-in service could not be reached (${(error as Error).name || 'network error'}).`);
    }
    // A throttled request was not processed, so it is sent again after the wait Retry-After asks for (AC23).
    if (response.status !== 429 || attempt >= MAX_TRIES) break;
    const wait = retryAfterMs(response.headers.get('retry-after'), attempt - 1, (deps.now ?? Date.now)());
    await (deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))))(wait);
  }
  let parsed: TokenResponse = {};
  try {
    const body: unknown = await response.json();
    // `null`, an array or a bare value is as useless as no JSON at all.
    if (body !== null && typeof body === 'object' && !Array.isArray(body)) parsed = body as TokenResponse;
  } catch {
    // Not JSON: handled below as a failed exchange.
  }
  if (!response.ok || typeof parsed.access_token !== 'string' || !parsed.access_token) {
    // Secrets are scrubbed before `sanitize` shortens the text: a cut through a secret would no longer match it.
    const redact = (text: string): string => secrets.reduce((out, secret) => (secret ? out.split(secret).join('[redacted]') : out), text);
    const detail = sanitize(redact(String(parsed.error_description ?? '')));
    throw notSignedIn(`Token request failed: ${sanitize(redact(String(parsed.error ?? `HTTP ${response.status}`)))}${detail ? ` (${detail})` : ''}`);
  }
  return parsed;
}

function claimUsername(accessToken: string): string {
  const claims = decodeJwtPayload(accessToken);
  for (const key of ['upn', 'preferred_username', 'unique_name', 'email']) {
    const value = claims?.[key];
    if (typeof value === 'string' && value) return value;
  }
  return '';
}

async function lookupUsername(env: MsgraphEnv, accessToken: string, deps: LoginDeps): Promise<string> {
  try {
    const response = await (deps.fetch ?? fetch)(`${env.graphV1}/me?$select=userPrincipalName,mail`, {
      headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(env.requestTimeoutMs),
    });
    if (response.ok) {
      const me = (await response.json()) as { userPrincipalName?: string; mail?: string };
      const name = me.userPrincipalName || me.mail;
      if (name) return name;
    }
  } catch {
    // Fall back to the token claims.
  }
  return claimUsername(accessToken);
}

/** Sign in through the browser and write the cache. Always opens the browser; refused under the fake-Graph switch. */
export async function performLogin(env: MsgraphEnv, options: LoginOptions = {}, deps: LoginDeps = {}): Promise<TokenCache> {
  if (!env.loginAllowed) throw invalidInput('Sign-in is not available while CODEMIE_MSGRAPH_TEST_GRAPH is set.');

  const log = deps.log ?? ((line: string): void => void process.stderr.write(`${line}\n`));
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const state = randomBytes(16).toString('hex');

  const loopback = await startLoopback({ state, signals: deps.signals });
  try {
    const authorizeUrl =
      `${LOGIN_HOST}/${env.tenant}/oauth2/v2.0/authorize?` +
      new URLSearchParams({
        client_id: env.clientId,
        response_type: 'code',
        redirect_uri: loopback.redirectUri,
        scope: SCOPE_STRING,
        state,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        prompt: options.force ? 'login' : 'select_account',
      }).toString();

    log('Opening the browser for Microsoft sign-in. If it does not open, visit:');
    log(`  ${authorizeUrl}`);
    try {
      await (deps.openBrowser ?? openUrlInBrowser)(authorizeUrl);
    } catch {
      const hasTty = (deps.hasTty ?? ((): boolean => Boolean(process.stdin.isTTY)))();
      if (!hasTty) {
        throw notSignedIn(`No browser could be opened and there is no terminal. Open this URL on a machine with a browser: ${authorizeUrl}`);
      }
      log('The browser could not be opened; open the URL above yourself.');
    }
    log('Waiting for sign-in (5 minutes)...');

    const code = await loopback.result;
    const tokens = await postToken(
      env,
      {
        client_id: env.clientId,
        grant_type: 'authorization_code',
        code,
        redirect_uri: loopback.redirectUri,
        code_verifier: verifier,
        scope: SCOPE_STRING,
      },
      deps,
      [code, verifier]
    );
    const accessToken = tokens.access_token as string;
    const cache: TokenCache = {
      access_token: accessToken,
      refresh_token: tokens.refresh_token ?? '',
      expires_at: nowSeconds(deps) + lifetimeSeconds(tokens),
      username: await lookupUsername(env, accessToken, deps),
      client_id: env.clientId,
    };
    const previous = await readTokenCache(env.clientId, { path: deps.cachePath ?? defaultCachePath(), retryDelayMs: deps.retryDelayMs });
    // The file is shared with the former skill script: say so when this sign-in replaces one of another client id.
    if (!previous.ok && previous.reason === 'client_mismatch') log('Replacing the saved sign-in of another Microsoft client id.');
    await writeTokenCache(cache, { path: deps.cachePath });
    return cache;
  } finally {
    loopback.close();
  }
}

async function refreshCache(env: MsgraphEnv, cache: TokenCache, deps: LoginDeps): Promise<TokenCache> {
  const refreshToken = cache.refresh_token as string;
  const tokens = await postToken(
    env,
    { client_id: env.clientId, grant_type: 'refresh_token', refresh_token: refreshToken, scope: SCOPE_STRING },
    deps,
    [refreshToken]
  );
  const next: TokenCache = {
    access_token: tokens.access_token as string,
    refresh_token: tokens.refresh_token || refreshToken,
    expires_at: nowSeconds(deps) + lifetimeSeconds(tokens),
    username: cache.username ?? '',
    client_id: env.clientId,
  };
  await writeTokenCache(next, { path: deps.cachePath });
  return next;
}

function signedOutError(lookup: CacheLookup): MsgraphError {
  if (lookup.ok) return notSignedIn('The saved sign-in has expired and could not be renewed.');
  switch (lookup.reason) {
    case 'client_mismatch':
      return notSignedIn('The saved sign-in belongs to a different Microsoft client id.');
    case 'tenant_mismatch':
      return notSignedIn('The saved sign-in belongs to another tenant than CODEMIE_MSGRAPH_TENANT.');
    case 'absent':
      return notSignedIn('Not signed in to Microsoft Graph.');
    default:
      return notSignedIn('The saved sign-in could not be read.');
  }
}

/**
 * The token provider of one run. It returns the cached token while more than 60 s remain, re-reads the cache before
 * refreshing (another process may have refreshed already) and opens the browser only when `env.canPrompt`. Under the
 * fake-Graph switch it only reads the cache: no refresh, no login host.
 */
export function createTokenProvider(env: MsgraphEnv, deps: LoginDeps = {}): TokenProvider {
  const read = async (): Promise<CacheLookup> => {
    const lookup = deps.readCache
      ? await deps.readCache(env.clientId)
      : await readTokenCache(env.clientId, { path: deps.cachePath ?? defaultCachePath(), retryDelayMs: deps.retryDelayMs });
    if (lookup.ok && !tenantMatches(env.tenant, lookup.cache.access_token)) return { ok: false, reason: 'tenant_mismatch' };
    // Under the fake-Graph switch a real Microsoft token must never reach the local fixture.
    if (lookup.ok && !env.loginAllowed && isGraphIssuedToken(lookup.cache.access_token)) {
      throw invalidInput(
        'The saved sign-in is a real Microsoft token, which is never sent to a CODEMIE_MSGRAPH_TEST_GRAPH server.',
        'Run fake-Graph checks with HOME pointing at a test token cache.'
      );
    }
    return lookup;
  };
  const margin = env.loginAllowed ? REFRESH_MARGIN_S : 0;
  let lastToken: string | undefined;
  // Parallel requests (search) share one refresh or sign-in, so a rotating refresh token is redeemed once.
  let inflight: { promise: Promise<string>; forced: boolean } | undefined;

  const resolveToken = async (forced: boolean): Promise<string> => {
    // A forced refresh replaces the token the server rejected, unless another process already did.
    const usable = (cache: TokenCache): boolean =>
      secondsLeft(cache, deps) > margin && !(forced && (lastToken === undefined || cache.access_token === lastToken));
    const remember = (token: string): string => (lastToken = token);

    let lookup = await read();
    if (lookup.ok && usable(lookup.cache)) return remember(lookup.cache.access_token);

    if (lookup.ok) {
      lookup = await read();
      if (lookup.ok && usable(lookup.cache)) return remember(lookup.cache.access_token);
    }

    if (lookup.ok && lookup.cache.refresh_token && env.loginAllowed) {
      try {
        return remember((await refreshCache(env, lookup.cache, deps)).access_token);
      } catch (error) {
        // A refresh the server refused falls through to a browser sign-in, when one is allowed.
        if (!env.canPrompt) throw error;
      }
    }

    // A cache that was read but rejected (another client or tenant, damaged) is reported, not replaced behind the
    // user's back: `auth login` replaces it on purpose (AC5). Only no sign-in, or one that expired, opens the browser.
    const promptable = lookup.ok || lookup.reason === 'absent';
    if (promptable && env.canPrompt && env.loginAllowed) return remember((await performLogin(env, {}, deps)).access_token);
    throw signedOutError(lookup);
  };

  return {
    getToken(options = {}): Promise<string> {
      const forced = options.forceRefresh === true;
      // Join a lookup already running, unless this caller needs a forced refresh and that lookup is not one: it could
      // hand back the very token the server just rejected. Then run the forced refresh after it, still one at a time.
      if (inflight && (inflight.forced || !forced)) return inflight.promise;
      const previous = inflight?.promise.then(
        () => undefined,
        () => undefined
      );
      const promise = (previous ? previous.then(() => resolveToken(forced)) : resolveToken(forced)).finally(() => {
        if (inflight?.promise === promise) inflight = undefined;
      });
      inflight = { promise, forced };
      return promise;
    },
  };
}
