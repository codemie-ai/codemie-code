/**
 * ProxyWatcher — runs inside the proxy daemon.
 *
 * Periodically deep-checks the proxy. On failure it restarts the proxy
 * IN-PROCESS on the same pinned port (Approach A). Unauthorized failures
 * (expired SSO session) cannot be fixed without an interactive login, so the
 * watcher records an unhealthy state once, keeps watching and offers the daemon
 * a recovery hook on each check rather than restarting in a loop. Once its restarts
 * are exhausted it records the give-up and keeps checking without restarting, so a
 * later passing check records healthy again. A large gap between timer ticks is treated as a sleep/wake
 * event and triggers an immediate re-check.
 */
import { logger } from '../../../utils/logger.js';
import { checkProxyHealth, ProxyHealthResult } from './health-check.js';
import { GIVE_UP_PREFIX } from './health-reasons.js';

export interface WatcherCallbacks {
  /** Tear down the current proxy and re-listen on the same pinned port. */
  restart: () => Promise<void>;
  /** Called when a check passes (record lastHealthyAt / clear reason). */
  onHealthy: (result: ProxyHealthResult) => Promise<void>;
  /** Called when recovery is impossible or exhausted (record unhealthy + reason). */
  onGiveUp: (reason: string) => Promise<void>;
  /** Called on every check that fails as unauthorized, so the owner can re-try once the user has signed in. */
  onUnauthorized?: () => Promise<void>;
  /**
   * True while the owner holds the port with a sign-in listener instead of the real proxy. The watcher then
   * skips the deep check, which reaches that listener as an authenticated request and would start a
   * browser sign-in on every tick, and only calls `onUnauthorized` to see whether a sign-in has landed.
   */
  isAwaitingLogin?: () => boolean;
}

export interface WatcherOptions {
  port: number;
  gatewayKey: string;
  intervalMs?: number;        // default 30000
  maxRestartAttempts?: number; // default 3
  /** False: the check is liveness alone (`/health`), for a daemon with no upstream. Default true. */
  deep?: boolean;
}

export class ProxyWatcher {
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private checking = false;
  private unauthorizedReported = false;
  private restartsExhausted = false;
  private restartAttempts = 0;
  private lastTick = Date.now();
  private readonly intervalMs: number;
  private readonly maxRestartAttempts: number;

  constructor(
    private readonly opts: WatcherOptions,
    private readonly callbacks: WatcherCallbacks
  ) {
    this.intervalMs = opts.intervalMs ?? 30000;
    this.maxRestartAttempts = opts.maxRestartAttempts ?? 3;
  }

  start(): void {
    this.lastTick = Date.now();
    this.timer = setInterval(() => { void this.tick(); }, this.intervalMs);
    // Do not keep the event loop alive solely for the watcher.
    this.timer.unref?.();
    logger.debug(`[proxy-watcher] Started (interval ${this.intervalMs}ms, port ${this.opts.port})`);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private async tick(): Promise<void> {
    if (this.stopped || this.checking) return;
    this.checking = true;
    try {
      const now = Date.now();
      const drift = now - this.lastTick - this.intervalMs;
      this.lastTick = now;
      if (drift > this.intervalMs) {
        logger.info(
          `[proxy-watcher] Detected ~${Math.round(drift / 1000)}s gap (likely sleep/wake) — checking now`
        );
      }

      if (this.callbacks.isAwaitingLogin?.()) {
        await this.recoverAfterSignIn();
        return;
      }

      const result = await checkProxyHealth({
        port: this.opts.port,
        gatewayKey: this.opts.gatewayKey,
        deep: this.opts.deep ?? true,
        // The watcher checks on a timer, with nobody at the screen: an expired session must not open a sign-in tab.
        noSignIn: true,
      });

      if (result.healthy) {
        this.restartAttempts = 0;
        this.restartsExhausted = false;
        this.unauthorizedReported = false;
        await this.callbacks.onHealthy(result);
        return;
      }

      logger.warn(`[proxy-watcher] Proxy unhealthy: ${result.reason ?? 'unknown'}`);

      // Expired session cannot be fixed by restarting, but the user can sign in at any time:
      // record it once and keep watching so a later login is picked up.
      if (result.code === 'unauthorized') {
        if (!this.unauthorizedReported) {
          this.unauthorizedReported = true;
          await this.callbacks.onGiveUp(result.reason ?? 'SSO session expired');
        }
        // Only an owner with a sign-in recovery callback can recover this session.
        if (!this.callbacks.onUnauthorized) {
          this.stop();
          return;
        }
        await this.recoverAfterSignIn();
        return;
      }

      if (this.restartsExhausted) return;
      if (this.restartAttempts >= this.maxRestartAttempts) {
        this.restartsExhausted = true;
        await this.callbacks.onGiveUp(
          `${GIVE_UP_PREFIX} ${this.maxRestartAttempts} restart attempts. ` +
          `Last reason: ${result.reason ?? 'unknown'}`
        );
        return;
      }

      this.restartAttempts++;
      const backoffMs = Math.min(this.intervalMs, 1000 * 2 ** (this.restartAttempts - 1));
      logger.info(
        `[proxy-watcher] Restart attempt ${this.restartAttempts}/${this.maxRestartAttempts} after ${backoffMs}ms`
      );
      await new Promise<void>((r) => setTimeout(r, backoffMs));
      try {
        await this.callbacks.restart();
        logger.info('[proxy-watcher] Proxy restarted on the same port');
      } catch (error) {
        logger.error('[proxy-watcher] Restart failed', error);
      }
    } catch (error) {
      logger.error('[proxy-watcher] Tick failed', error);
    } finally {
      this.checking = false;
    }
  }

  /** Lets the owner bring the real proxy back if the user has signed in; a failing hook never stops the watcher. */
  private async recoverAfterSignIn(): Promise<void> {
    try {
      await this.callbacks.onUnauthorized?.();
    } catch (error) {
      logger.error('[proxy-watcher] Recovery after sign-in failed', error);
    }
  }
}
