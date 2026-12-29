/**
 * The sign-in loopback listener. The Entra registration's redirect is `http://localhost:<port>` with no path, which
 * the MCP `startCallbackServer` (it answers only `/callback`) cannot serve, so msgraph owns this small listener.
 * It binds 127.0.0.1 and [::1] on one port (an [::1] failure is not fatal), accepts only a request that carries the
 * right `state`, and closes on success, timeout, SIGINT and SIGTERM.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { SECURITY_HEADERS, escapeHtml, sanitize } from '@/mcp/auth/callback-server.js';
import { MsgraphError, SIGN_IN_HINT } from '../errors.js';

const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_HOSTS: readonly string[] = ['127.0.0.1', '::1'];
const SIGNALS = ['SIGINT', 'SIGTERM'] as const;

/** The two methods of `process` the listener uses; tests pass an EventEmitter. */
export interface SignalSource {
  once(event: string, listener: () => void): unknown;
  removeListener(event: string, listener: () => void): unknown;
}

export interface LoopbackOptions {
  /** The `state` value of the authorize request; a request with any other value is ignored. */
  state: string;
  timeoutMs?: number;
  signals?: SignalSource;
  /** Hosts to bind, the first one must work. Default: 127.0.0.1 and ::1. */
  hosts?: readonly string[];
}

export interface Loopback {
  readonly port: number;
  /** `http://localhost:<port>`, no path. */
  readonly redirectUri: string;
  /** The authorization code; rejects with `not_signed_in` on an OAuth error, timeout, signal or `close()`. */
  readonly result: Promise<string>;
  close(): void;
}

function page(title: string, detail: string): string {
  return (
    `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head>` +
    `<body style="font-family:sans-serif;padding:40px"><h2>${escapeHtml(title)}</h2>${detail}</body></html>`
  );
}

function reply(res: ServerResponse, status: number, contentType: string, body: string): void {
  res.writeHead(status, { 'Content-Type': contentType, Connection: 'close', ...SECURITY_HEADERS });
  res.end(body);
}

function listen(server: Server, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => reject(error);
    server.once('error', onError);
    server.listen(port, host, () => {
      server.removeListener('error', onError);
      resolve();
    });
  });
}

export async function startLoopback(options: LoopbackOptions): Promise<Loopback> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const signals: SignalSource = options.signals ?? process;
  const hosts = options.hosts ?? DEFAULT_HOSTS;
  const servers: Server[] = [];

  let settled = false;
  let timer: NodeJS.Timeout | undefined;
  let resolveResult!: (code: string) => void;
  let rejectResult!: (error: Error) => void;
  const result = new Promise<string>((resolve, reject) => {
    resolveResult = resolve;
    rejectResult = reject;
  });
  // A close() nobody awaits must not surface as an unhandled rejection.
  result.catch(() => undefined);

  const onSignal = (): void => finish(new MsgraphError('not_signed_in', 'Sign-in was interrupted.', { hint: SIGN_IN_HINT }));

  /** Settle once: stop listening, drop the timer and signal handlers, then resolve or reject. */
  function finish(outcome: string | Error): void {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    for (const signal of SIGNALS) signals.removeListener(signal, onSignal);
    for (const server of servers) {
      server.close();
      server.closeIdleConnections?.();
    }
    if (typeof outcome === 'string') resolveResult(outcome);
    else rejectResult(outcome);
  }

  const handler = (req: IncomingMessage, res: ServerResponse): void => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname !== '/') {
      reply(res, 404, 'text/plain', 'Not found');
      return;
    }
    if (url.searchParams.get('state') !== options.state) {
      reply(res, 400, 'text/plain', 'Unexpected sign-in response.');
      return;
    }

    const error = url.searchParams.get('error');
    if (error) {
      const safeError = sanitize(error);
      const description = sanitize(url.searchParams.get('error_description') ?? '');
      reply(
        res,
        200,
        'text/html; charset=utf-8',
        page('Authentication failed', `<p>${escapeHtml(safeError)}${description ? ` &mdash; ${escapeHtml(description)}` : ''}</p>`)
      );
      finish(
        new MsgraphError('not_signed_in', `Sign-in was refused: ${safeError}${description ? ` (${description})` : ''}`, {
          hint: SIGN_IN_HINT,
        })
      );
      return;
    }

    const code = url.searchParams.get('code');
    if (!code) {
      reply(res, 400, 'text/plain', 'Missing authorization code.');
      return;
    }
    reply(res, 200, 'text/html; charset=utf-8', page('Authentication successful', '<p>You can close this tab and return to the terminal.</p>'));
    finish(code);
  };

  // The first host picks the port; the others must take the same one and may fail without ending the sign-in.
  const first = createServer(handler);
  await listen(first, 0, hosts[0]);
  servers.push(first);
  const port = (first.address() as AddressInfo).port;
  for (const host of hosts.slice(1)) {
    const extra = createServer(handler);
    try {
      await listen(extra, port, host);
      servers.push(extra);
    } catch {
      extra.close();
    }
  }

  for (const signal of SIGNALS) signals.once(signal, onSignal);
  timer = setTimeout(
    () => finish(new MsgraphError('not_signed_in', `Sign-in timed out after ${Math.round(timeoutMs / 1000)} s.`, { hint: SIGN_IN_HINT })),
    timeoutMs
  );

  return {
    port,
    redirectUri: `http://localhost:${port}`,
    result,
    close: () => finish(new MsgraphError('not_signed_in', 'Sign-in was cancelled.', { hint: SIGN_IN_HINT })),
  };
}
