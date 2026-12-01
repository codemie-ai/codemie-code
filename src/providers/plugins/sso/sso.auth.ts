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
import type { SSOAuthConfig, SSOAuthResult } from '../../core/types.js';
import { clearAnalyticsAuthStatus } from '../../../utils/analytics-auth-status.js';
import { withVerifiedOwner } from '../../core/credential-owner.js';
import { ensureApiBase } from '../../core/codemie-auth-helpers.js';
import { logger } from '../../../utils/logger.js';
import { deriveExpiresAt } from './auth/strategies/cookie.strategy.js';
import { storeSSOAuth, clearSSOAuth } from './auth/index.js';
import type { SSOLoginResult } from './auth/index.js';
import { parseSSOToken } from './sso.token-parser.js';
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

export { deriveExpiresAt };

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
   *
   * On success the credential is stored through the SSO auth resolver and returned as `auth`.
   */
  async authenticate(config: SSOAuthConfig): Promise<SSOLoginResult> {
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

      return await this.storeIfSuccessful(result);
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

  /**
   * Persist credentials for a successful login and refresh the owner and analytics status.
   * The resolver picks cookie vs JWT and clears the other type's slot.
   */
  private async storeIfSuccessful(result: SSOAuthResult): Promise<SSOLoginResult> {
    const auth = result.success ? await storeSSOAuth(result, this.codeMieUrl) : null;
    // Establish the signed-in email now (best-effort; a failed lookup is retried at most every 30 s by the hook/daemon)
    const verified = auth ? await withVerifiedOwner(auth) : null;
    if (verified) {
      // Fresh credentials — analytics auth is healthy again
      await clearAnalyticsAuthStatus();
    }
    return { ...result, ...(verified ? { auth: verified } : {}) };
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
        return {
          success: true,
          apiUrl: parsed.apiUrl,
          ...(parsed.cookies ? { cookies: parsed.cookies } : {}),
          ...(parsed.jwt ? { jwt: parsed.jwt } : {}),
        };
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
   * Clear stored credentials — every credential type (SSO cookies and the JWT stored when a reverse
   * proxy in front of the backend stripped cookies). A caller asking to clear "the SSO login" means
   * either shape, not just whichever one happens to exist.
   */
  async clearStoredCredentials(baseUrl?: string): Promise<void> {
    await clearSSOAuth(baseUrl);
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
      return {
        success: true,
        apiUrl: parsed.apiUrl,
        ...(parsed.cookies ? { cookies: parsed.cookies } : {}),
        ...(parsed.jwt ? { jwt: parsed.jwt } : {}),
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error)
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
