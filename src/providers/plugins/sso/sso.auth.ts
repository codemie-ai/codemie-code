/**
 * SSO Authentication Module
 *
 * Handles browser-based SSO authentication for CodeMie provider.
 * Manages credential storage and session lifecycle.
 */

import { createServer, Server } from 'http';
import { spawn } from 'child_process';
import { URL } from 'url';
import open from 'open';
import chalk from 'chalk';
import type { SSOAuthConfig, SSOAuthResult, SSOCredentials } from '../../core/types.js';
import { CredentialStore } from '../../../utils/security.js';
import { clearAnalyticsAuthStatus } from '../../../utils/analytics-auth-status.js';
import { withVerifiedOwner } from '../../core/credential-owner.js';
import { ensureApiBase } from '../../core/codemie-auth-helpers.js';
import { logger } from '../../../utils/logger.js';
import { effectiveExpiresAt } from './sso.expiry.js';
import { parseSSOToken, MISSING_COOKIES } from './sso.token-parser.js';
import { promptForPastedToken, ABORT_MESSAGE } from './sso.paste-prompt.js';
import { ConfigurationError } from '../../../utils/errors.js';

const HEADLESS_MAX_ATTEMPTS = 3;

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#x27;');
}

/**
 * Normalize URL to base (protocol + host)
 * E.g., https://host.com/path -> https://host.com
 */
function normalizeToBase(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return url;
  }
}

/**
 * Derive credential expiresAt from codemie_access_token JWT exp claim.
 * Returns undefined when the cookie is absent or the JWT has no decodable exp:
 * cookie-only sessions (e.g. _oauth2_proxy) have no locally known expiry.
 */
export function deriveExpiresAt(cookies: Record<string, string>): number | undefined {
  if (cookies.codemie_access_token) {
    try {
      const parts = cookies.codemie_access_token.split('.');
      if (parts.length === 3) {
        const payload = JSON.parse(
          Buffer.from(parts[1], 'base64').toString('utf8'),
        );
        if (payload.exp && typeof payload.exp === 'number') {
          return payload.exp * 1000;
        }
      }
    } catch {
      // malformed JWT — no known expiry
    }
  }
  return undefined;
}

export { effectiveExpiresAt };

/**
 * CodeMie SSO Authentication
 *
 * Provides browser-based SSO authentication for CodeMie provider
 */
/** Page shown in the browser after a callback, for a success or a failure result. */
function callbackResultPage(result: SSOAuthResult): string {
  return `
            <!DOCTYPE html>
            <html>
              <head>
                <meta charset="UTF-8">
                <title>CodeMie Authentication</title>
                <style>
                  body { font-family: Arial, sans-serif; text-align: center; padding: 50px; }
                  .success { color: #28a745; }
                  .error { color: #dc3545; }
                </style>
              </head>
              <body>
                ${result.success ? `
                <h2 class="success">✅ Authentication Successful</h2>
                <p id="msg">Authentication complete. This window will close in <span id="countdown">3</span> seconds.</p>
                <script>
                  let n = 3;
                  const el = document.getElementById('countdown');
                  const t = setInterval(function() {
                    n--;
                    if (n <= 0) {
                      clearInterval(t);
                      window.close();
                      setTimeout(function() {
                        const msg = document.getElementById('msg');
                        if (msg) msg.textContent = 'Authentication complete. You can close this tab.';
                      }, 300);
                      return;
                    }
                    if (el) el.textContent = String(n);
                  }, 1000);
                </script>` : `
                <h2 class="error">❌ Authentication Failed</h2>
                <p>You can close this window and return to your terminal.</p>
                ${result.error ? `<p class="error">Error: ${escapeHtml(result.error)}</p>` : ''}`
                }
              </body>
            </html>
          `;
}

/** Page shown in the browser when the callback handler itself throws. */
function callbackErrorPage(message: string): string {
  return `
            <!DOCTYPE html>
            <html>
              <head>
                <meta charset="UTF-8">
                <title>CodeMie Authentication Error</title>
              </head>
              <body>
                <h2>❌ Authentication Failed</h2>
                <p>Error: ${escapeHtml(message)}</p>
                <p>You can close this window and return to your terminal.</p>
              </body>
            </html>
          `;
}

export class CodeMieSSO {
  private server?: Server;
  private callbackResult?: SSOAuthResult;
  private codeMieUrl!: string;
  private abortController?: AbortController;
  private isAuthenticating = false;

  /**
   * Authenticate with CodeMie SSO. Browser login by default: a local callback server, then the
   * browser redirect. With `headless`, no server or browser is used: the sign-in URL is printed
   * and the redirect address (or raw token) is pasted back.
   */
  async authenticate(config: SSOAuthConfig): Promise<SSOAuthResult> {
    // quiet exists for callers whose stdout must stay clean (a hook's JSON). Headless login's
    // whole job is to print the URL the user must open, so the two cannot be combined.
    // Checked first, so no signal handler or AbortController is created on this path.
    if (config.headless && config.quiet) {
      return { success: false, error: 'Headless login cannot run with quiet output: it prints the sign-in URL.' };
    }

    this.codeMieUrl = config.codeMieUrl;
    this.isAuthenticating = true;
    this.abortController = new AbortController();

    // Register signal handlers for graceful termination (following agent.ts pattern)
    const { sigintHandler, sigtermHandler } = this.createSignalHandlers(config.quiet);
    process.once('SIGINT', sigintHandler);
    process.once('SIGTERM', sigtermHandler);

    try {
      const result = config.headless
        ? await this.authenticateHeadless(config)
        : await this.authenticateViaBrowser(config);

      await this.storeIfSuccessful(result);
      return result;
    } catch (error) {
      return this.mapAuthError(error);
    } finally {
      this.isAuthenticating = false;

      // Remove signal handlers to prevent memory leaks (following agent.ts pattern)
      process.off('SIGINT', sigintHandler);
      process.off('SIGTERM', sigtermHandler);

      this.cleanup();
    }
  }

  /** Signal handlers that cancel the in-flight login. Silent under quiet. */
  private createSignalHandlers(quiet: boolean | undefined): {
    sigintHandler: () => void;
    sigtermHandler: () => void;
  } {
    const cancel = (message: string) => () => {
      if (this.isAuthenticating) {
        if (!quiet) {
          console.log(chalk.yellow(message));
        }
        this.abortController?.abort();
      }
    };
    return {
      sigintHandler: cancel('\n⚠️  Authentication cancelled by user'),
      sigtermHandler: cancel('\n⚠️  Authentication terminated'),
    };
  }

  /** Browser login: local callback server, open the SSO URL, wait for the redirect. */
  private async authenticateViaBrowser(config: SSOAuthConfig): Promise<SSOAuthResult> {
    // 1. Start local callback server
    const port = await this.startLocalServer();

    // 2. Construct SSO URL (following plugin pattern)
    const codeMieBase = ensureApiBase(config.codeMieUrl);
    const ssoUrl = `${codeMieBase}/v1/auth/login/${port}`;

    // 3. Launch browser
    if (!config.quiet) {
      console.log(chalk.white(`Opening browser for authentication...`));
      console.log(chalk.dim(`  If browser does not open, visit: ${ssoUrl}`));
    } else {
      logger.info(`[SSO] Opening browser for authentication: ${ssoUrl}`);
    }
    if (process.platform === 'win32') {
      // explorer.exe is Windows-native and has no PowerShell dependency,
      // avoiding failures on machines where WDAC/AppLocker blocks Start-Process.
      spawn('explorer.exe', [ssoUrl], { detached: true, stdio: 'ignore' }).unref();
    } else {
      await open(ssoUrl);
    }

    // 4. Wait for callback with timeout and abort signal
    return this.waitForCallback(config.timeout || 120000, this.abortController!.signal);
  }

  /** Persist credentials for a successful login and refresh the owner and analytics status. */
  private async storeIfSuccessful(result: SSOAuthResult): Promise<void> {
    if (!(result.success && result.apiUrl && result.cookies)) return;
    const expiresAt = deriveExpiresAt(result.cookies);
    const credentials: SSOCredentials = {
      cookies: result.cookies,
      apiUrl: result.apiUrl,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    };

    const store = CredentialStore.getInstance();
    // Key must match getStoredCredentials() lookup, which normalizes to protocol+host
    await store.storeSSOCredentials(credentials, this.codeMieUrl);
    // Establish the signed-in email for these cookies now (best-effort; a failed lookup is retried at most every 30 s by the hook/daemon)
    await withVerifiedOwner(credentials);
    // Fresh credentials — analytics auth is healthy again
    await clearAnalyticsAuthStatus();
  }

  /** Map a thrown error to a result. Aborts from either login path are user cancellation. */
  private mapAuthError(error: unknown): SSOAuthResult {
    // Handle abort as user cancellation: the browser path rejects with a plain AbortError,
    // the paste prompt with ConfigurationError(ABORT_MESSAGE)
    const isBrowserAbort = error instanceof Error && (error.name === 'AbortError' || error.message === 'AbortError');
    const isPasteAbort = error instanceof ConfigurationError && error.message === ABORT_MESSAGE;
    if (isBrowserAbort || isPasteAbort) {
      return { success: false, error: 'Authentication cancelled by user' };
    }
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }

  /**
   * Paste-back login: print the login URL, read the pasted token (raw or full redirect URL).
   * No server, no browser. Bounded retries under one overall deadline.
   */
  private async authenticateHeadless(config: SSOAuthConfig): Promise<SSOAuthResult> {
    const signal = this.abortController!.signal;
    const deadline = Date.now() + (config.timeout || 120000);
    // Never bound: the backend only needs a plausible callback port to build the redirect
    const fakePort = 49152 + Math.floor(Math.random() * 16000);
    const ssoUrl = `${ensureApiBase(config.codeMieUrl)}/v1/auth/login/${fakePort}`;

    // The paste-back flow exists to print the URL, so quiet cannot apply to it
    console.log(chalk.white('Open this URL in a browser on any machine and sign in:'));
    console.log(`  ${ssoUrl}`);
    console.log(chalk.dim(
      '  After sign-in the browser is redirected to a localhost address and may show a connection error.\n' +
      '  That is expected: copy the full address from the browser address bar and paste it below.\n' +
      '  That address carries your login token. Once you have pasted it, close the tab and clear\n' +
      '  the address from the browser history. Anything listening on that local port could read it.'
    ));

    let lastError = 'Authentication failed';
    for (let attempt = 1; attempt <= HEADLESS_MAX_ATTEMPTS; attempt++) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return { success: false, error: 'Authentication timeout - no response received' };
      }
      const pasted = await promptForPastedToken({ deadlineMs: remaining, signal });
      try {
        const parsed = await parseSSOToken(pasted, { codeMieUrl: this.codeMieUrl, signal, requireLocalRedirect: true });
        return { success: true, apiUrl: parsed.apiUrl, cookies: parsed.cookies };
      } catch (error) {
        lastError = error instanceof Error ? error.message : 'Authentication failed';
        if (attempt < HEADLESS_MAX_ATTEMPTS) {
          console.log(chalk.yellow(`${lastError} (attempt ${attempt}/${HEADLESS_MAX_ATTEMPTS})`));
        }
      }
    }
    return { success: false, error: lastError };
  }

  /**
   * Get stored SSO credentials with fallback and URL validation
   *
   * @param url - Base URL or API URL to look up credentials for
   * @param allowFallback - Whether to fall back to global credentials (default: true)
   * @returns Credentials if found and valid, null otherwise
   */
  async getStoredCredentials(url?: string, allowFallback = true): Promise<SSOCredentials | null> {
    if (!url) {
      const store = CredentialStore.getInstance();
      return store.retrieveSSOCredentials();
    }

    const store = CredentialStore.getInstance();
    const baseUrl = normalizeToBase(url);

    // Pass the caller's URL through unnormalized: CredentialStore derives the key
    // itself, and it needs the original form to find credentials an older version
    // stored under the raw-URL key. Pre-normalizing here would hide them.
    let credentials = await store.retrieveSSOCredentials(url);

    // Fallback to global credentials for backward compatibility
    if (!credentials && allowFallback) {
      credentials = await store.retrieveSSOCredentials();

      // Verify that fallback credentials match the requested URL
      if (credentials) {
        const credentialBase = normalizeToBase(credentials.apiUrl);
        if (credentialBase !== baseUrl) {
          credentials = null;
        }
      }
    }

    // Check if credentials are expired
    const expiresAt = credentials ? effectiveExpiresAt(credentials) : undefined;
    if (credentials && expiresAt && Date.now() > expiresAt) {
      await store.clearSSOCredentials(url);
      return null;
    }

    return credentials;
  }

  /**
   * Clear stored credentials
   */
  async clearStoredCredentials(baseUrl?: string): Promise<void> {
    const store = CredentialStore.getInstance();
    await store.clearSSOCredentials(baseUrl);
  }

  /**
   * Start local HTTP server for OAuth callback
   */
  private startLocalServer(): Promise<number> {
    return new Promise((resolve, reject) => {
      let serverPort: number | undefined;

      this.server = createServer((req, res) => {
        if (!req.url) {
          res.writeHead(400, { 'Content-Type': 'text/plain' });
          res.end('Bad Request: Missing URL');
          return;
        }

        // Use locally scoped port from closure
        if (!serverPort) {
          res.writeHead(500, { 'Content-Type': 'text/plain' });
          res.end('Internal Server Error: Server not ready');
          return;
        }

        const url = new URL(req.url, `http://localhost:${serverPort}`);

        // Handle the OAuth callback
        this.handleCallback(url).then(result => {
          this.callbackResult = result;
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(callbackResultPage(result));
          this.closeServer();
        }).catch(error => {
          this.callbackResult = { success: false, error: error.message };
          res.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(callbackErrorPage(error.message));
          this.closeServer();
        });
      });

      this.server.listen(0, () => {
        const address = this.server!.address();
        serverPort = typeof address === 'object' && address ? address.port : 0;
        resolve(serverPort);
      });

      this.server.on('error', reject);
    });
  }

  /** Close the callback server if it is still open. */
  private closeServer(): void {
    if (this.server) {
      this.server.close();
    }
  }

  /**
   * Handle OAuth callback from browser
   */
  private async handleCallback(url: URL): Promise<SSOAuthResult> {
    // The browser path keeps its original failure texts. The paste-back wording
    // ("copy the full address from the browser") does not fit a redirect that already landed here.
    // The pre-check mirrors the original lookup, including the URL-encoded token= fallback.
    try {
      const query = url.searchParams;
      let raw = query.get('token') || query.get('auth') || query.get('data');
      if (!raw) {
        const decoded = decodeURIComponent(url.search);
        const match = /(?:^|[?&])token=([^&]+)/.exec(decoded);
        if (match && match[1]) raw = match[1];
      }
      if (!raw) {
        return { success: false, error: 'Missing token parameter in OAuth callback' };
      }
      // On a token that does not decode, keep the parser's own error text, as the browser path did on main
      const parsed = await parseSSOToken(url.href, {
        codeMieUrl: this.codeMieUrl,
        unboundedFetch: true,
        onDecodeError: cause => (cause instanceof Error ? cause : new Error(String(cause))),
      });
      return { success: true, apiUrl: parsed.apiUrl, cookies: parsed.cookies };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        success: false,
        error: message === MISSING_COOKIES ? 'Token missing cookies field' : message
      };
    }
  }

  /**
   * Wait for OAuth callback with timeout and abort support
   */
  private async waitForCallback(
    timeout: number,
    abortSignal: AbortSignal
  ): Promise<SSOAuthResult> {
    return new Promise((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      let pollInterval: NodeJS.Timeout | undefined;

      // Handle abort signal
      const abortHandler = () => {
        if (timer) clearTimeout(timer);
        if (pollInterval) clearInterval(pollInterval);
        reject(new Error('AbortError'));
      };

      // Handle timeout
      timer = setTimeout(() => {
        if (pollInterval) clearInterval(pollInterval);
        abortSignal.removeEventListener('abort', abortHandler);
        reject(new Error('Authentication timeout - no response received'));
      }, timeout);

      // Register abort handler
      if (abortSignal.aborted) {
        clearTimeout(timer);
        reject(new Error('AbortError'));
        return;
      }
      abortSignal.addEventListener('abort', abortHandler);

      // Poll for callback result (non-recursive)
      pollInterval = setInterval(() => {
        if (this.callbackResult) {
          clearTimeout(timer);
          clearInterval(pollInterval);
          abortSignal.removeEventListener('abort', abortHandler);
          resolve(this.callbackResult);
        }
      }, 100);
    });
  }

  /**
   * Cleanup server resources
   */
  private cleanup(): void {
    if (this.server) {
      // Force close all connections immediately
      this.server.closeAllConnections?.();

      // Close the server
      this.server.close(() => {
        // Server closed callback (optional)
      });

      delete this.server;
    }

    // Reset state
    this.callbackResult = undefined;
    this.abortController = undefined;
  }
}
