/**
 * HTML pages shown in the browser when the SSO callback completes.
 * Moved out of sso.auth.ts to keep that file under the 500-line limit.
 */

import type { SSOAuthResult } from '../../core/types.js';

export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#x27;');
}


/** Page shown in the browser after a callback, for a success or a failure result. */
export function callbackResultPage(result: SSOAuthResult): string {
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
export function callbackErrorPage(message: string): string {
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
