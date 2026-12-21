/**
 * Placeholder listener for a proxy daemon that has no usable SSO credentials.
 *
 * Keeps the daemon's port bound so clients get an actionable Anthropic-shaped 401
 * ("sign in") instead of a refused connection, and the port stays reserved until
 * the daemon swaps the real proxy back in once credentials reappear. `/health`
 * answers 200 like the real proxy, so the watcher sees a live socket and its deep
 * check (an authenticated call) reports `unauthorized`.
 *
 * With `gatewayKey` set it answers like the full proxy's gateway-key plugin: a request
 * without `Authorization: Bearer <gatewayKey>`, alone or with a known client name appended,
 * gets 401 "Invalid API key". Only a request that carries an accepted key triggers
 * `onSignInRequest`, so a local process or web page that does not know the key cannot make
 * the CLI open a browser sign-in. The hook is told the request's origin (`signInOriginOfPath`): a
 * model call is the user waiting, anything else is background traffic subject to the sign-in
 * backoff. A request marked as the proxy watcher's health check never starts one.
 */
import { createServer, type Server } from 'node:http';
import { clientOfGatewayKey, INVALID_GATEWAY_KEY_MESSAGE } from '../../../providers/plugins/sso/proxy/proxy-clients.js';
import {
  HEALTH_CHECK_HEADER,
  signInOriginOfPath,
  type SignInOrigin,
} from '../../../providers/plugins/sso/proxy/request-origin.js';

export interface AwaitingLoginListener {
  port: number;
  url: string;
  message: string;
  stop: () => Promise<void>;
}

export interface AwaitingLoginOptions {
  /** Port to bind; omitted/0 lets the OS pick. */
  port?: number;
  host: string;
  /** Recovery path: the port must be reclaimed, never replaced by a random one. */
  pinnedPort?: boolean;
  /** Shown to the client verbatim (e.g. "... Please run: codemie profile login --url ..."). */
  message: string;
  /** Gateway key clients must present as `Authorization: Bearer <key>` or `Bearer <key>.<client>`; unset leaves requests unchecked. */
  gatewayKey?: string;
  /**
   * Called for an authenticated API request (the key matched) with the request's sign-in origin.
   * Starts the browser sign-in and returns the text for the 401, in place of `message`. Must not
   * throw; if it does, `message` is used.
   */
  onSignInRequest?: (origin: SignInOrigin) => Promise<string>;
}

const ANALYTICS_PATH_PREFIX = '/v1/analytics/';
const PINNED_RETRIES = 5;
const PINNED_RETRY_DELAY_MS = 200;

function listen(server: Server, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
}

async function bind(server: Server, opts: AwaitingLoginOptions): Promise<void> {
  const port = opts.port ?? 0;
  for (let attempt = 0; ; attempt++) {
    try {
      return await listen(server, port, opts.host);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE' || port === 0) {
        throw error;
      }
      if (!opts.pinnedPort) {
        return listen(server, 0, opts.host); // initial bind: a fallback port is acceptable
      }
      if (attempt >= PINNED_RETRIES) {
        throw error;
      }
      await new Promise<void>((r) => setTimeout(r, PINNED_RETRY_DELAY_MS));
    }
  }
}

export async function startAwaitingLoginListener(opts: AwaitingLoginOptions): Promise<AwaitingLoginListener> {
  const server = createServer((req, res) => {
    req.resume(); // discard any request body
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET' && (req.url === '/health' || req.url === '/healthz')) {
      res.statusCode = 200;
      const address = server.address();
      res.end(JSON.stringify({
        status: 'ok',
        port: typeof address === 'object' && address ? address.port : opts.port,
        pid: process.pid,
        analytics: { credentials: 'stale' },
      }));
      return;
    }
    res.statusCode = 401;
    const sendError = (message: string): void => {
      res.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message } }));
    };
    if (opts.gatewayKey && !clientOfGatewayKey(req.headers.authorization, opts.gatewayKey)) {
      sendError(INVALID_GATEWAY_KEY_MESSAGE);
      return;
    }
    // Background analytics ingestion (hooks, OTLP) is not a user prompt: the full proxy takes it
    // locally without ever reaching the upstream, so it must not open a browser sign-in here either.
    // Nor does the watcher's health check, which runs on a timer with nobody at the screen.
    const path = req.url ?? '';
    if (!opts.onSignInRequest || path.split('?')[0].startsWith(ANALYTICS_PATH_PREFIX) || req.headers[HEALTH_CHECK_HEADER] !== undefined) {
      sendError(opts.message);
      return;
    }
    opts.onSignInRequest(signInOriginOfPath(path)).then(sendError, () => sendError(opts.message));
  });

  await bind(server, opts);
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : (opts.port ?? 0);

  return {
    port,
    url: `http://${opts.host}:${port}`,
    message: opts.message,
    stop: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}
