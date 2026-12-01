/**
 * SSO token parser
 *
 * Shared by the browser callback and the headless paste-back flow. Accepts a raw
 * base64 token or a full redirect URL carrying it, and resolves the API URL.
 * Error messages are fixed strings: pasted input is never echoed.
 */

import { ensureApiBase } from '../../core/codemie-auth-helpers.js';
import { ConfigurationError } from '../../../utils/errors.js';
import { buildCookieHeader, hasUsableCookies } from './auth/index.js';

export interface ParsedSSOToken {
  apiUrl: string;
  cookies?: Record<string, string>;
  /** Raw JWT (no `Bearer ` prefix), present when a cookie-stripping proxy left no cookies */
  jwt?: string;
}

export interface ParseSSOTokenOptions {
  /** CodeMie base URL, used to resolve the API URL */
  codeMieUrl: string;
  signal?: AbortSignal;
  /** Timeout for the optional config.js fetch (default 5000 ms) */
  fetchTimeoutMs?: number;
  /** Browser callback only: keep the config.js fetch unbounded, as before this change */
  unboundedFetch?: boolean;
  /**
   * Paste flow only: a pasted redirect URL must point at the local callback host. Any other
   * host would have its token (cookies) stored for the profile, so it is rejected.
   */
  requireLocalRedirect?: boolean;
  /**
   * Browser callback only: the error to throw when the token does not decode. The browser path
   * keeps the parser's own error here (as on main); the paste flow uses INVALID_TOKEN.
   */
  onDecodeError?: (cause: unknown) => Error;
}

/** Hosts the browser redirects to after sign-in (the paste flow's expected callback). */
const LOCAL_CALLBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Shown on the paste flow, where the user copies an address from the browser. */
export const INVALID_TOKEN = 'Invalid login token. Copy the full address from the browser and try again.';
/** Same text the browser callback always returned, so both flows report it identically. */
export const MISSING_CREDENTIALS = 'Token missing cookies and authorization fields';
const ABORT_MESSAGE = 'Authentication cancelled by user';

/**
 * A signal that aborts when any input aborts. AbortSignal.any exists only from Node 20.3, and
 * engines allows 20.0, so fall back to a manual listener on older runtimes.
 */
function anySignal(signals: AbortSignal[]): { signal: AbortSignal; dispose: () => void } {
  const anyFn = (AbortSignal as { any?: (s: AbortSignal[]) => AbortSignal }).any;
  if (typeof anyFn === 'function') return { signal: anyFn(signals), dispose: () => undefined };
  const controller = new AbortController();
  const listeners: Array<[AbortSignal, () => void]> = [];
  for (const s of signals) {
    if (s.aborted) {
      controller.abort(s.reason);
      break;
    }
    const onAbort = (): void => controller.abort(s.reason);
    s.addEventListener('abort', onAbort, { once: true });
    listeners.push([s, onAbort]);
  }
  // Listeners on a longer-lived input signal must not outlive the parse
  const dispose = (): void => {
    for (const [s, fn] of listeners) s.removeEventListener('abort', fn);
  };
  return { signal: controller.signal, dispose };
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** A token parameter in a query string. Base64 never contains ?, &, so a raw token cannot match. */
const REDIRECT_TOKEN_PARAM = /[?&](?:token|auth|data)=/;

/** A redirect: a URL, a bare query, or a scheme-less address carrying a token parameter. */
function looksLikeRedirect(input: string): boolean {
  return /^https?:\/\//i.test(input) || input.startsWith('?') || REDIRECT_TOKEN_PARAM.test(input);
}

function extractRawToken(input: string, requireLocalRedirect: boolean): string | null {
  if (looksLikeRedirect(input)) {
    let search: string;
    try {
      // A bare query has no host to check. Any other input gets a scheme if it lacks one, so its
      // real host (localhost:1234, evil.example.org) is what the URL parser sees.
      if (input.startsWith('?')) {
        search = input;
      } else {
        const withScheme = /^https?:\/\//i.test(input) ? input : `http://${input}`;
        const parsed = new URL(withScheme);
        if (requireLocalRedirect && !LOCAL_CALLBACK_HOSTS.has(parsed.hostname)) {
          return null;
        }
        search = parsed.search;
      }
    } catch {
      return null;
    }
    const params = new URLSearchParams(search);
    const value = params.get('token') || params.get('auth') || params.get('data');
    if (value) return value;
    const match = /(?:^|[?&])token=([^&]+)/.exec(safeDecodeURIComponent(search));
    return match?.[1] ?? null;
  }
  return input;
}

function decodeToken(
  raw: string,
  onDecodeError?: (cause: unknown) => Error
): { cookies?: Record<string, string>; jwt?: string } {
  // URLSearchParams turns '+' into ' ' and pasted tokens may stay percent-encoded
  const normalized = safeDecodeURIComponent(raw).replace(/ /g, '+');
  let token: { cookies?: unknown; authorization?: unknown } | null;
  try {
    token = JSON.parse(Buffer.from(normalized, 'base64').toString('ascii'));
  } catch (cause) {
    throw onDecodeError ? onDecodeError(cause) : new ConfigurationError(INVALID_TOKEN);
  }
  if (!token || typeof token !== 'object') {
    throw new ConfigurationError(INVALID_TOKEN);
  }
  // Every cookie must be a string, or the Cookie header built from it is corrupt ([object Object])
  const hasCookies = hasUsableCookies(token.cookies)
    && Object.values(token.cookies).every(value => typeof value === 'string');
  // `authorization` carries a JWT, optionally `Bearer `-prefixed; store the raw JWT
  const jwt = typeof token.authorization === 'string' && token.authorization.trim()
    ? token.authorization.trim().replace(/^Bearer\s+/i, '')
    : undefined;
  if (!hasCookies && !jwt) {
    throw new ConfigurationError(MISSING_CREDENTIALS);
  }
  return {
    ...(hasCookies ? { cookies: token.cookies as Record<string, string> } : {}),
    ...(jwt ? { jwt } : {}),
  };
}

/**
 * Decode a pasted or callback token into session cookies and the API URL.
 *
 * @throws ConfigurationError with the invalid-token message when the input is empty, carries no token,
 *   or does not decode, and with the missing-cookies message when the decoded token has no cookies object.
 *   A failed or timed-out config.js fetch is not an error: the default API URL is used instead.
 */
export async function parseSSOToken(input: string, opts: ParseSSOTokenOptions): Promise<ParsedSSOToken> {
  const trimmed = (input ?? '').trim();
  if (!trimmed) {
    throw new ConfigurationError(INVALID_TOKEN);
  }
  const raw = extractRawToken(trimmed, opts.requireLocalRedirect === true);
  if (!raw) {
    throw new ConfigurationError(INVALID_TOKEN);
  }
  const { cookies, jwt } = decodeToken(raw, opts.onDecodeError);

  // Resolve the real API URL from config.js (optional; bounded by a timeout)
  let apiUrl = ensureApiBase(opts.codeMieUrl);
  const timeout = opts.unboundedFetch ? undefined : AbortSignal.timeout(opts.fetchTimeoutMs ?? 5000);
  const combined = timeout && opts.signal ? anySignal([timeout, opts.signal]) : undefined;
  const signal = combined ? combined.signal : (timeout ?? opts.signal);
  try {
    const response = await fetch(`${apiUrl}/config.js`, {
      headers: cookies
        ? { cookie: buildCookieHeader(cookies) }
        : { authorization: `Bearer ${jwt}` },
      signal
    });
    if (response.ok) {
      const match = /VITE_API_URL:\s*"([^"]+)"/.exec(await response.text());
      if (match?.[1]) {
        apiUrl = match[1].replace(/\/$/, '');
      }
    }
  } catch {
    // A timeout falls back to the default API URL. A user abort must not: the caller cancelled.
    if (opts.signal?.aborted) {
      throw new ConfigurationError(ABORT_MESSAGE);
    }
  } finally {
    combined?.dispose();
  }

  return { apiUrl, ...(cookies ? { cookies } : {}), ...(jwt ? { jwt } : {}) };
}
