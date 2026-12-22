import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ProxyWatcher, WatcherCallbacks } from '../watcher.js';
import type { ProxyHealthResult } from '../health-check.js';
import { checkProxyHealth } from '../health-check.js';

vi.mock('@/utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../health-check.js', () => ({
  checkProxyHealth: vi.fn(),
}));

const mockedHealth = vi.mocked(checkProxyHealth);

const HEALTHY: ProxyHealthResult = { healthy: true, level: 'deep', code: 'ok' };
const UPSTREAM_DOWN: ProxyHealthResult = {
  healthy: false, level: 'deep', code: 'upstream-error', reason: 'Upstream model discovery returned 500',
};
const UNAUTHORIZED: ProxyHealthResult = {
  healthy: false,
  level: 'deep',
  code: 'unauthorized',
  reason: 'SSO session expired — run `codemie profile login` and restart the proxy.',
};

function makeCallbacks(): WatcherCallbacks & {
  restart: ReturnType<typeof vi.fn>;
  onHealthy: ReturnType<typeof vi.fn>;
  onGiveUp: ReturnType<typeof vi.fn>;
} {
  return {
    restart: vi.fn().mockResolvedValue(undefined),
    onHealthy: vi.fn().mockResolvedValue(undefined),
    onGiveUp: vi.fn().mockResolvedValue(undefined),
  };
}

describe('ProxyWatcher', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockedHealth.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('reports healthy and never restarts while the proxy is healthy', async () => {
    mockedHealth.mockResolvedValue(HEALTHY);
    const cb = makeCallbacks();
    const watcher = new ProxyWatcher({ port: 4001, gatewayKey: 'k', intervalMs: 1000 }, cb);

    watcher.start();
    // Drive several ticks.
    for (let i = 0; i < 5; i++) {
      await vi.advanceTimersByTimeAsync(1000);
    }
    watcher.stop();

    expect(cb.onHealthy).toHaveBeenCalled();
    expect(cb.restart).not.toHaveBeenCalled();
    expect(cb.onGiveUp).not.toHaveBeenCalled();
  });

  it('restarts up to maxRestartAttempts, then gives up, when upstream stays down', async () => {
    mockedHealth.mockResolvedValue(UPSTREAM_DOWN);
    const cb = makeCallbacks();
    const watcher = new ProxyWatcher(
      { port: 4001, gatewayKey: 'k', intervalMs: 1000, maxRestartAttempts: 3 },
      cb
    );

    watcher.start();
    // Advance generously past 3 restart cycles (interval + backoff each) and the give-up tick.
    for (let i = 0; i < 30; i++) {
      await vi.advanceTimersByTimeAsync(1000);
    }
    watcher.stop();

    expect(cb.restart).toHaveBeenCalledTimes(3);
    expect(cb.onGiveUp).toHaveBeenCalledTimes(1);
    expect(cb.onGiveUp.mock.calls[0][0]).toContain('did not recover after 3 restart attempts');
  });

  it('keeps checking after it gave up on restarts, restarts nothing more, and reports the next passing check healthy', async () => {
    mockedHealth.mockResolvedValue(UPSTREAM_DOWN);
    const cb = makeCallbacks();
    const watcher = new ProxyWatcher(
      { port: 4001, gatewayKey: 'k', intervalMs: 1000, maxRestartAttempts: 3 },
      cb
    );

    watcher.start();
    for (let i = 0; i < 30; i++) {
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(cb.onGiveUp).toHaveBeenCalled();
    cb.restart.mockClear();

    await vi.advanceTimersByTimeAsync(5000);
    expect(cb.restart).not.toHaveBeenCalled();

    mockedHealth.mockResolvedValue(HEALTHY);
    await vi.advanceTimersByTimeAsync(1000);
    watcher.stop();

    expect(cb.onHealthy).toHaveBeenCalled();
  });

  it('records an unauthorized failure once, never restarts, and keeps watching for a later sign-in', async () => {
    mockedHealth.mockResolvedValue(UNAUTHORIZED);
    const onUnauthorized = vi.fn().mockResolvedValue(undefined);
    const cb = { ...makeCallbacks(), onUnauthorized };
    const watcher = new ProxyWatcher({ port: 4001, gatewayKey: 'k', intervalMs: 1000 }, cb);

    watcher.start();
    await vi.advanceTimersByTimeAsync(3000);

    expect(cb.restart).not.toHaveBeenCalled();
    expect(cb.onGiveUp).toHaveBeenCalledTimes(1);
    expect(cb.onGiveUp.mock.calls[0][0]).toContain('SSO session expired');
    expect(onUnauthorized).toHaveBeenCalledTimes(3);

    // Signed in again: the next check is healthy, so the watcher is still alive and reports it.
    mockedHealth.mockResolvedValue({ healthy: true, level: 'deep', code: 'ok' });
    await vi.advanceTimersByTimeAsync(1000);
    watcher.stop();

    expect(cb.onHealthy).toHaveBeenCalledTimes(1);
  });

  it('skips the deep check while the sign-in listener holds the port, and still offers the recovery hook', async () => {
    let awaiting = true;
    const onUnauthorized = vi.fn().mockResolvedValue(undefined);
    const cb = { ...makeCallbacks(), onUnauthorized, isAwaitingLogin: () => awaiting };
    const watcher = new ProxyWatcher({ port: 4001, gatewayKey: 'k', intervalMs: 1000 }, cb);

    watcher.start();
    await vi.advanceTimersByTimeAsync(3000);

    // A deep check would reach the listener as an authenticated request and start a browser sign-in.
    expect(mockedHealth).not.toHaveBeenCalled();
    expect(onUnauthorized).toHaveBeenCalledTimes(3);
    expect(cb.restart).not.toHaveBeenCalled();

    // The real proxy is back: normal deep checks resume.
    awaiting = false;
    mockedHealth.mockResolvedValue(HEALTHY);
    await vi.advanceTimersByTimeAsync(1000);
    watcher.stop();

    expect(mockedHealth).toHaveBeenCalledTimes(1);
    expect(cb.onHealthy).toHaveBeenCalledTimes(1);
  });

  it('survives a failing recovery hook', async () => {
    mockedHealth.mockResolvedValue(UNAUTHORIZED);
    const onUnauthorized = vi.fn().mockRejectedValue(new Error('port busy'));
    const watcher = new ProxyWatcher({ port: 4001, gatewayKey: 'k', intervalMs: 1000 }, { ...makeCallbacks(), onUnauthorized });

    watcher.start();
    await vi.advanceTimersByTimeAsync(2000);
    watcher.stop();

    expect(onUnauthorized).toHaveBeenCalledTimes(2);
  });

  it('stops on unauthorized when no sign-in recovery callback is registered', async () => {
    mockedHealth.mockResolvedValue(UNAUTHORIZED);
    const cb = makeCallbacks();
    const watcher = new ProxyWatcher({ port: 4001, gatewayKey: 'k', intervalMs: 1000 }, cb);
    watcher.start();
    await vi.advanceTimersByTimeAsync(5000);
    expect(mockedHealth).toHaveBeenCalledTimes(1);
    expect(cb.onGiveUp).toHaveBeenCalledTimes(1);
    expect(cb.restart).not.toHaveBeenCalled();
  });

  it('recovers and resets attempts when health returns after a restart', async () => {
    // First tick unhealthy → triggers a restart; subsequent ticks healthy.
    mockedHealth
      .mockResolvedValueOnce(UPSTREAM_DOWN)
      .mockResolvedValue(HEALTHY);
    const cb = makeCallbacks();
    const watcher = new ProxyWatcher(
      { port: 4001, gatewayKey: 'k', intervalMs: 1000, maxRestartAttempts: 3 },
      cb
    );

    watcher.start();
    for (let i = 0; i < 10; i++) {
      await vi.advanceTimersByTimeAsync(1000);
    }
    watcher.stop();

    expect(cb.restart).toHaveBeenCalledTimes(1);
    expect(cb.onHealthy).toHaveBeenCalled();
    expect(cb.onGiveUp).not.toHaveBeenCalled();
  });

  it('stops cleanly: no checks fire after stop()', async () => {
    mockedHealth.mockResolvedValue(HEALTHY);
    const cb = makeCallbacks();
    const watcher = new ProxyWatcher({ port: 4001, gatewayKey: 'k', intervalMs: 1000 }, cb);

    watcher.start();
    watcher.stop();
    await vi.advanceTimersByTimeAsync(5000);

    expect(mockedHealth).not.toHaveBeenCalled();
  });

  it.each([
    ['deep: false', { deep: false }, false],
    ['no deep option', {}, true],
  ] as const)('a tick checks the proxy with the deep check the watcher was built with (%s)', async (_case, extra, deep) => {
    mockedHealth.mockResolvedValue(HEALTHY);
    const watcher = new ProxyWatcher({ port: 4001, gatewayKey: 'k', intervalMs: 1000, ...extra }, makeCallbacks());

    watcher.start();
    await vi.advanceTimersByTimeAsync(1000);
    watcher.stop();

    expect(mockedHealth).toHaveBeenCalledWith({ port: 4001, gatewayKey: 'k', deep, noSignIn: true });
  });

  it('marks its checks so an expired session starts no browser sign-in', async () => {
    mockedHealth.mockResolvedValue(UNAUTHORIZED);
    const watcher = new ProxyWatcher(
      { port: 4001, gatewayKey: 'k', intervalMs: 1000 },
      { ...makeCallbacks(), onUnauthorized: vi.fn().mockResolvedValue(undefined) }
    );

    watcher.start();
    await vi.advanceTimersByTimeAsync(2000);
    watcher.stop();

    expect(mockedHealth).toHaveBeenCalledTimes(2);
    for (const [opts] of mockedHealth.mock.calls) {
      expect(opts).toMatchObject({ noSignIn: true });
    }
  });
});
