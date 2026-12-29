/**
 * Ephemeral localhost HTTP server for receiving OAuth authorization callbacks.
 *
 * Starts on an OS-assigned port, waits for a single callback with an authorization
 * code, then shuts down. Used during the MCP OAuth browser-based authorization flow.
 */

import { createServer, type Server } from 'http';
import { URL } from 'url';
import { logger } from '../../utils/logger.js';
import { getMcpAuthTimings } from '../constants.js';

export interface CallbackResult {
  code: string;
  state?: string;
}

/** Thrown when no OAuth callback arrives within the configured timeout. */
export class CallbackTimeoutError extends Error {
  readonly timeoutMs: number;

  constructor(timeoutMs: number) {
    super(`OAuth authorization timed out after ${timeoutMs / 1000}s`);
    this.name = 'CallbackTimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

/** Thrown when the authorization server redirects back with an `error` parameter. */
export class OAuthCallbackError extends Error {
  readonly oauthError: string;
  readonly description?: string;

  constructor(oauthError: string, description?: string) {
    super(`OAuth error: ${oauthError}${description ? ` — ${description}` : ''}`);
    this.name = 'OAuthCallbackError';
    this.oauthError = oauthError;
    this.description = description;
  }
}

const MAX_CALLBACK_FIELD_LENGTH = 200;

export const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'none'",
  'X-Content-Type-Options': 'nosniff',
} as const;

/** Strip control characters and cap the length of untrusted callback text. */
export function sanitize(text: string): string {
  // eslint-disable-next-line no-control-regex
  const stripped = text.replace(/[\u0000-\u001f\u007f-\u009f]/g, '');
  return Array.from(stripped).slice(0, MAX_CALLBACK_FIELD_LENGTH).join('');
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Start an ephemeral callback server and return the redirect URL and a promise
 * that resolves with the authorization code when the callback is received.
 */
export async function startCallbackServer(options?: {
  timeoutMs?: number;
  /**
   * Port to listen on if it is free (falls back to an OS-assigned one). A later login in the same
   * process reuses the earlier port so the redirect URI registered with the client stays valid.
   */
  preferredPort?: number;
}): Promise<{
  redirectUrl: string;
  waitForCallback: Promise<CallbackResult>;
  close: () => void;
}> {
  const timeoutMs = options?.timeoutMs ?? getMcpAuthTimings().callbackTimeoutMs;

  let settled = false;
  let resolveCallback: (result: CallbackResult) => void;
  let rejectCallback: (error: Error) => void;
  const waitForCallback = new Promise<CallbackResult>((resolve, reject) => {
    resolveCallback = resolve;
    rejectCallback = reject;
  });

  const settle = (fn: () => void) => {
    if (settled) return;
    settled = true;
    fn();
  };

  const server: Server = createServer((req, res) => {
    const url = new URL(req.url || '/', `http://localhost`);

    if (url.pathname !== '/callback') {
      res.writeHead(404, { 'Content-Type': 'text/plain', ...SECURITY_HEADERS });
      res.end('Not found');
      return;
    }

    const code = url.searchParams.get('code');
    const error = url.searchParams.get('error');
    const errorDescription = url.searchParams.get('error_description');

    if (error) {
      const safeError = sanitize(error);
      const safeDescription = errorDescription ? sanitize(errorDescription) || undefined : undefined;
      res.writeHead(200, { 'Content-Type': 'text/html', ...SECURITY_HEADERS });
      res.end(
        '<html><body><h2>Authorization failed</h2>' +
          `<p>${escapeHtml(safeError)}${safeDescription ? ` — ${escapeHtml(safeDescription)}` : ''}</p>` +
          '<p>You can close this tab.</p></body></html>'
      );
      settle(() => rejectCallback(new OAuthCallbackError(safeError, safeDescription)));
      return;
    }

    if (!code) {
      res.writeHead(400, { 'Content-Type': 'text/html', ...SECURITY_HEADERS });
      res.end('<html><body><h2>Missing authorization code</h2></body></html>');
      settle(() => rejectCallback(new Error('Missing authorization code in callback')));
      return;
    }

    const state = url.searchParams.get('state') || undefined;

    res.writeHead(200, { 'Content-Type': 'text/html', ...SECURITY_HEADERS });
    res.end('<html><body><h2>Authorization successful</h2><p>You can close this tab.</p></body></html>');

    settle(() => resolveCallback({ code, state }));
  });

  const listen = (port: number) =>
    new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, 'localhost', () => {
        server.removeListener('error', reject);
        resolve();
      });
    });

  try {
    await listen(options?.preferredPort ?? 0);
  } catch (error) {
    if (!options?.preferredPort || (error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
    logger.debug(`[mcp-proxy] Callback port ${options.preferredPort} is taken, using an OS-assigned port`);
    await listen(0);
  }
  // Errors after startup (e.g. a failed accept) must not crash the proxy
  server.on('error', (error) => logger.debug(`[mcp-proxy] Callback server error: ${error.message}`));

  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('Failed to get callback server address');
  }

  const redirectUrl = `http://localhost:${address.port}/callback`;
  logger.debug(`[mcp-proxy] OAuth callback server listening on ${redirectUrl}`);

  // Timeout: reject if no callback received within timeoutMs
  const timer = setTimeout(() => {
    settle(() => rejectCallback(new CallbackTimeoutError(timeoutMs)));
    server.close();
  }, timeoutMs);

  // Auto-close server after callback (success or error)
  const originalWait = waitForCallback;
  const cleanupWait = originalWait.finally(() => {
    clearTimeout(timer);
    server.close();
    logger.debug('[mcp-proxy] OAuth callback server closed');
  });

  const close = () => {
    settle(() => rejectCallback(new Error('Callback server closed')));
    clearTimeout(timer);
    server.close();
  };

  return { redirectUrl, waitForCallback: cleanupWait, close };
}
