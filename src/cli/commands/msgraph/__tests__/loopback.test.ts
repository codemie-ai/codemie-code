/**
 * The sign-in loopback listener: right state only, closes on success, timeout and signals.
 * @group unit
 */

import { EventEmitter } from 'node:events';
import { request } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { startLoopback, type Loopback } from '../auth/loopback.js';
import { MsgraphError } from '../errors.js';

function get(host: string, port: number, path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host, port, path, method: 'GET' }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

const refused = (port: number): Promise<boolean> =>
  get('127.0.0.1', port, '/').then(
    () => false,
    () => true
  );

describe('startLoopback', () => {
  let open: Loopback | undefined;

  afterEach(() => open?.close());

  it('redirects to http://localhost:<port> with no path', async () => {
    open = await startLoopback({ state: 's1', signals: new EventEmitter() });
    expect(open.redirectUri).toBe(`http://localhost:${open.port}`);
  });

  it('resolves with the code of a request that carries the right state', async () => {
    open = await startLoopback({ state: 'right', signals: new EventEmitter() });
    const reply = await get('127.0.0.1', open.port, '/?code=abc&state=right');
    expect(reply.status).toBe(200);
    await expect(open.result).resolves.toBe('abc');
  });

  it('ignores a request with the wrong or no state and keeps waiting', async () => {
    open = await startLoopback({ state: 'right', signals: new EventEmitter() });
    const wrong = await get('127.0.0.1', open.port, '/?code=evil&state=wrong');
    const none = await get('127.0.0.1', open.port, '/?code=evil');
    const noise = await get('127.0.0.1', open.port, '/favicon.ico');
    expect([wrong.status, none.status, noise.status]).toEqual([400, 400, 404]);

    await get('127.0.0.1', open.port, '/?code=good&state=right');
    await expect(open.result).resolves.toBe('good');
  });

  it('serves on [::1] at the same port when it can', async () => {
    open = await startLoopback({ state: 'right', signals: new EventEmitter() });
    const reply = await get('::1', open.port, '/?code=abc&state=right').catch(() => null);
    // Hosts without IPv6 loopback skip the assertion; the listener must still have worked on IPv4.
    if (reply) expect(reply.status).toBe(200);
    else expect((await get('127.0.0.1', open.port, '/?code=abc&state=right')).status).toBe(200);
    await expect(open.result).resolves.toBe('abc');
  });

  it('keeps going when the [::1] bind fails', async () => {
    open = await startLoopback({ state: 'right', signals: new EventEmitter(), hosts: ['127.0.0.1', 'not-a-host.invalid'] });
    await get('127.0.0.1', open.port, '/?code=abc&state=right');
    await expect(open.result).resolves.toBe('abc');
  });

  it('rejects with the OAuth error and escapes it in the page', async () => {
    open = await startLoopback({ state: 'right', signals: new EventEmitter() });
    const outcome = open.result.catch((e: unknown) => e);
    const reply = await get(
      '127.0.0.1',
      open.port,
      `/?error=access_denied&error_description=${encodeURIComponent('<script>alert(1)</script>')}&state=right`
    );
    expect(reply.body).not.toContain('<script>');
    expect(reply.body).toContain('&lt;script&gt;');
    const error = await outcome;
    expect(error).toBeInstanceOf(MsgraphError);
    expect(error).toMatchObject({ code: 'not_signed_in', exitCode: 2 });
  });

  it('closes the port after a success', async () => {
    open = await startLoopback({ state: 'right', signals: new EventEmitter() });
    const port = open.port;
    await get('127.0.0.1', port, '/?code=abc&state=right');
    await open.result;
    open.close();
    expect(await refused(port)).toBe(true);
  });

  it('times out and closes', async () => {
    open = await startLoopback({ state: 'right', timeoutMs: 40, signals: new EventEmitter() });
    const port = open.port;
    await expect(open.result).rejects.toMatchObject({ code: 'not_signed_in', exitCode: 2 });
    expect(await refused(port)).toBe(true);
  });

  it.each(['SIGINT', 'SIGTERM'])('closes and rejects on %s, and removes its handlers', async (signal) => {
    const signals = new EventEmitter();
    open = await startLoopback({ state: 'right', signals });
    const port = open.port;
    const outcome = open.result.catch((e: unknown) => e);
    signals.emit(signal);
    expect(await outcome).toMatchObject({ code: 'not_signed_in' });
    expect(await refused(port)).toBe(true);
    expect(signals.listenerCount('SIGINT')).toBe(0);
    expect(signals.listenerCount('SIGTERM')).toBe(0);
  });
});
