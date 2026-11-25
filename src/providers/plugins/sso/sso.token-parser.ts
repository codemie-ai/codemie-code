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
}

const INVALID_TOKEN = 'Invalid login token. Copy the full address from the browser and try again.';
const MISSING_CREDENTIALS = 'Token missing cookies and authorization fields';

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function extractRawToken(input: string): string | null {
  if (/^https?:\/\//i.test(input) || input.startsWith('?')) {
    let search: string;
    try {
      search = input.startsWith('?') ? input : new URL(input).search;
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

function decodeToken(raw: string): { cookies?: Record<string, string>; jwt?: string } {
  // URLSearchParams turns '+' into ' ' and pasted tokens may stay percent-encoded
  const normalized = safeDecodeURIComponent(raw).replace(/ /g, '+');
  let token: { cookies?: unknown; authorization?: unknown } | null;
  try {
    token = JSON.parse(Buffer.from(normalized, 'base64').toString('ascii'));
  } catch {
    throw new ConfigurationError(INVALID_TOKEN);
  }
  if (!token || typeof token !== 'object') {
    throw new ConfigurationError(INVALID_TOKEN);
  }
  const hasCookies = hasUsableCookies(token.cookies as Record<string, string> | undefined);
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

export async function parseSSOToken(input: string, opts: ParseSSOTokenOptions): Promise<ParsedSSOToken> {
  const trimmed = (input ?? '').trim();
  if (!trimmed) {
    throw new ConfigurationError(INVALID_TOKEN);
  }
  const raw = extractRawToken(trimmed);
  if (!raw) {
    throw new ConfigurationError(INVALID_TOKEN);
  }
  const { cookies, jwt } = decodeToken(raw);

  // Resolve the real API URL from config.js (optional; bounded by a timeout)
  let apiUrl = ensureApiBase(opts.codeMieUrl);
  try {
    const timeout = AbortSignal.timeout(opts.fetchTimeoutMs ?? 5000);
    const signal = opts.signal ? AbortSignal.any([timeout, opts.signal]) : timeout;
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
    // config.js fetch is optional - fall back to the default API URL
  }

  return { apiUrl, ...(cookies ? { cookies } : {}), ...(jwt ? { jwt } : {}) };
}
