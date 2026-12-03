import type { IncomingMessage, ServerResponse } from 'http';
import type { ProxyPlugin, PluginContext, ProxyInterceptor, AnalyticsHealthReply } from './types.js';
import type { ProxyContext, ProxyConfig } from '../proxy-types.js';
import type { ProxyHTTPClient } from '../proxy-http-client.js';
import type { SSOAuth } from '../../auth/index.js';
import { withVerifiedOwner } from '../../../../core/credential-owner.js';
import { isSafeSessionId } from '../../../../../agents/core/session-id.js';
import { logger } from '../../../../../utils/logger.js';
import { sanitizeLogArgs } from '../../../../../utils/security.js';
import { maskOtlpJson } from './otlp-json-masking.js';
import { listSessionIds, OTEL_JSON_STREAM_BY_SIGNAL } from './otlp-spool/spool-paths.js';
import { sweepSpool } from './otlp-spool/sweep.js';
import { processSessionTick } from './otlp-spool/tick-processor.js';
import { appendSpool, recordStampLoss } from './otlp-spool/spool-io.js';
import { hookEventProjectNames, hookEventReduced } from './otlp-spool/session-project.js';
import { noteJsonRequestSeen, noteProtobufDropped } from './otlp-spool/protobuf-drop.js';
import { readStatus } from './otlp-spool/session-status.js';
import { sendIntervalMs, sweepIntervalMs } from './otlp-spool/spool-config.js';
import { processPendingOwner } from './otlp-spool/owner-pending-replay.js';
import { CREDENTIAL_REFRESH_INTERVAL_MS, type CredentialRefresher } from './credential-refresh.js';
import { areCredentialsStale, clearCredentialsStale, resolveFreshCredentials } from './otlp-spool/auth-state.js';

/**
 * Upper bound on the best-effort flush during proxy shutdown.
 *
 * Deliberately well below FORWARD_TIMEOUT_MS (10s) so a hung backend can never
 * be the reason a proxy stop is slow. Cutting the flush short loses nothing:
 * cursors are only advanced on success, so anything undelivered stays spooled
 * and is sent by the next proxy start.
 */
const SHUTDOWN_FLUSH_TIMEOUT_MS = 5_000;
const UUID_V4_RE = /[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i;

export interface OtlpHookSpoolData {
  agentName: string;
  /** The complete wire-ready event, built at hook time by the adapter. */
  hookEvent: string;
  /** Provenance marker: the hook stamped a durable evidence record before spooling. Envelope only. */
  evidence_v?: 1;
  /** This run ended before a recorded resume. Deliver it without closing the current spool lifecycle. */
  historicalEnd?: true;
}

/** One hook invocation's batch, as the hook process POSTs it. */
export interface OtlpHookBatchRequest {
  agentName: string;
  evidence_v?: 1;
  /** The hook could not stamp and dropped `events` events of the session: recorded as a visible loss, nothing spooled. */
  evidence_loss?: { session_id: string; reason: string; events: number };
  hookEvents: Record<string, unknown>[];
}

export interface OtlpHookLifecycle {
  beforeSessionTicks(sessionIds: readonly string[]): Promise<void>;
  skipAppend(agentName: string, sessionId: string, events: OtlpHookBatchRequest['hookEvents']): (() => Promise<boolean>) | undefined;
  afterBatchAccepted(agentName: string, events: OtlpHookBatchRequest['hookEvents']): void;
}

function sendError(res: ServerResponse, status: number, type: string, message: string): true {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ type: 'error', error: { type, message } }));
  return true;
}

class OtlpInterceptor implements ProxyInterceptor {
  name = 'otlp-ingest';

  private tickHandle?: NodeJS.Timeout;
  private sweepHandle?: NodeJS.Timeout;
  private ticking = false;
  private lastStoredRead = 0;
  private stopped = false;

  /** Result of this interceptor's own store re-read; used until the shared refresher adopts a newer snapshot. */
  private reread: SSOAuth | undefined;
  /** The shared refresher's snapshot last seen by `currentCredentials()`. */
  private lastShared: SSOAuth | undefined;

  constructor(
    private readonly credentialRefresher: CredentialRefresher | undefined,
    private readonly config: ProxyConfig | undefined,
    private readonly hookLifecycle?: OtlpHookLifecycle
  ) {}

  /**
   * The credential telemetry is forwarded with, read at forward time: the shared refresher's
   * last known-good snapshot (no store read), or this interceptor's own re-read when that is
   * newer. A credential type change adopted by either reaches telemetry without a restart.
   */
  private currentCredentials(): SSOAuth | undefined {
    const shared = this.credentialRefresher?.get();
    if (shared !== this.lastShared) {
      // The refresher adopted a fresh store read after ours: it is at least as new.
      this.lastShared = shared;
      this.reread = undefined;
    }
    return this.reread ?? shared;
  }

  healthStatus(): AnalyticsHealthReply {
    return { credentials: areCredentialsStale() ? 'stale' : 'ok' };
  }

  async onProxyStart(): Promise<void> {
    // Recovery pass for anything a previous process left on disk (crash, or a
    // stale-credential window that this restart just ended). Intentionally not
    // awaited: the backlog may be large and proxy start must not block on network I/O.
    void this.runTick('startup');

    this.tickHandle = setInterval(() => void this.runTick('tick'), sendIntervalMs());
    this.sweepHandle = setInterval(() => void this.runSweep(), sweepIntervalMs());
  }

  async onProxyStop(): Promise<void> {
    this.stopped = true;
    if (this.tickHandle) {
      clearInterval(this.tickHandle);
    }
    if (this.sweepHandle) {
      clearInterval(this.sweepHandle);
    }
    this.tickHandle = undefined;
    this.sweepHandle = undefined;

    // Bounded final flush: better delivery latency, but shutdown must never hang.
    // The cap timer is cleared once the flush settles so it never holds the exit.
    let flushTimeout: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.tick().catch(() => undefined),
        new Promise((resolve) => {
          flushTimeout = setTimeout(resolve, SHUTDOWN_FLUSH_TIMEOUT_MS);
        }),
      ]);
    } finally {
      clearTimeout(flushTimeout);
    }
  }

  /** Serialize ticks: a slow backlog drain must not stack up concurrent passes. */
  private async runTick(label: string): Promise<void> {
    if (this.stopped || this.ticking) {
      return;
    }
    this.ticking = true;
    try {
      await this.tick();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.debug(`[otlp-ingest] ${label} error`, ...sanitizeLogArgs({ err: msg }));
    } finally {
      this.ticking = false;
    }
  }

  private async runSweep(): Promise<void> {
    if (this.stopped) {
      return;
    }

    try {
      await sweepSpool();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.debug('[otlp-ingest] sweep error', ...sanitizeLogArgs({ err: msg }));
    }
  }


  /**
   * Re-reads the credential store when `markCredentialsStale()` is set, so a
   * successful SSO re-login the user completes while this daemon keeps running
   * is picked up without a restart. Outside the tick it is a no-op whenever credentials aren't stale;
   * the tick (`periodic`) also re-reads the store at most once per `CREDENTIAL_REFRESH_INTERVAL_MS`.
   * An explicit credential (`source: 'explicit'`) is never re-read.
   */
  private async refreshCredentialsIfStale(periodic = false): Promise<void> {
    const stale = areCredentialsStale();
    // The tick also re-reads on a throttle: hooks stamp with the stored login, and a re-login (account
    // switch) rejects nothing outgoing, so no stale marker would ever move this snapshot to it.
    const due = periodic && Date.now() - this.lastStoredRead >= CREDENTIAL_REFRESH_INTERVAL_MS;
    if ((!stale && !due) || !this.config || this.currentCredentials()?.source === 'explicit') {
      return;
    }
    this.lastStoredRead = Date.now();

    try {
      const refreshed = await resolveFreshCredentials(this.config);
      if (refreshed) {
        this.currentCredentials(); // first take in any refresher snapshot, so this read is not discarded by it
        this.reread = refreshed;
        if (stale) clearCredentialsStale();
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.debug('[otlp-ingest] credential refresh attempt failed', ...sanitizeLogArgs({ err: msg }));
    }
  }

  private async tick(): Promise<void> {
    await this.refreshCredentialsIfStale(true);

    // Same owner the hook stamps with: the forwarder's evidence key must match it.
    const current = this.currentCredentials();
    const creds = current && (await withVerifiedOwner(current));
    if (!creds) {
      await processPendingOwner(undefined); // still expires held hook events
      return;
    }

    const sessionIds = await listSessionIds();
    await this.hookLifecycle?.beforeSessionTicks(sessionIds);

    // Different sessions are independent (per-session locking happens inside
    // processSessionTick), so they are processed concurrently.
    await Promise.all(
      sessionIds.map((sessionId) =>
        processSessionTick(sessionId, creds).catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          logger.debug(
            '[otlp-ingest] session tick error',
            ...sanitizeLogArgs({ sessionId, err: msg })
          );
        })
      )
    );

    // Hook events held for a login whose owner was unknown: replay under this login, expire past retention (no hook
    // needed). After the walk, so a replayed session is sent by the next tick.
    await processPendingOwner(creds, undefined, this.hookLifecycle);
  }

  async handleRequest(
    ctx: ProxyContext,
    _req: IncomingMessage,
    res: ServerResponse,
    _httpClient: ProxyHTTPClient
  ): Promise<boolean> {
    const { method, url } = ctx;

    void this.refreshCredentialsIfStale();

    // Route: POST /v1/analytics/hooks
    if (method === 'POST' && url === '/v1/analytics/hooks') {
      return this.handleHooks(ctx, res);
    }

    // Route: POST /v1/analytics/otlp/logs|metrics|traces
    if (method === 'POST' && url === '/v1/analytics/otlp/v1/logs') {
      return this.handleOtlp(ctx, res, 'logs');
    }
    if (method === 'POST' && url === '/v1/analytics/otlp/v1/metrics') {
      return this.handleOtlp(ctx, res, 'metrics');
    }
    if (method === 'POST' && url === '/v1/analytics/otlp/v1/traces') {
      return this.handleOtlp(ctx, res, 'traces');
    }

    return false;
  }

  /**
   * One hook invocation's batch, appended to the spool as one write so the client's
   * commit decision (advance its transcript cursor or not) can be a single boolean.
   */
  private async handleHooks(ctx: ProxyContext, res: ServerResponse): Promise<true> {
    if (!ctx.metadata.gatewayKeyValidated) {
      logger.warn('[otlp-ingest] Rejected hooks request: gateway key not validated');
      return sendError(res, 401, 'authentication_error', 'Unauthorized');
    }

    if (!ctx.requestBody) {
      return sendError(res, 400, 'invalid_request_error', 'Empty body');
    }

    let batch: OtlpHookBatchRequest;
    try {
      batch = JSON.parse(ctx.requestBody.toString('utf-8')) as OtlpHookBatchRequest;
    } catch {
      return sendError(res, 400, 'invalid_request_error', 'Invalid JSON');
    }

    if (!Array.isArray(batch.hookEvents)) {
      return sendError(res, 400, 'invalid_request_error', 'Missing hookEvents array');
    }

    // Validate agentName - dynamic import avoids circular dependency
    try {
      const { AgentRegistry } = await import('../../../../../agents/registry.js');
      if (!AgentRegistry.getAnalyticsAgent(batch.agentName)) {
        return sendError(res, 400, 'invalid_request_error', 'Unrecognized agentName');
      }
    } catch {
      return sendError(res, 400, 'invalid_request_error', 'Agent validation failed');
    }

    const loss = batch.evidence_loss;
    if (loss && batch.hookEvents.length === 0) {
      if (typeof loss.session_id !== 'string' || !isSafeSessionId(loss.session_id) || typeof loss.reason !== 'string') {
        return sendError(res, 400, 'invalid_request_error', 'Invalid evidence_loss');
      }
      try {
        await recordStampLoss(loss.session_id, loss.reason, Number.isInteger(loss.events) && loss.events > 0 ? loss.events : 1);
      } catch (err) {
        logger.warn('[otlp-ingest] stamp loss record error', ...sanitizeLogArgs({ sessionId: loss.session_id, err: err instanceof Error ? err.message : String(err) }));
        return sendError(res, 500, 'api_error', 'Failed to record evidence loss');
      }
      res.statusCode = 202;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ accepted: true }));
      return true;
    }

    // A batch is one hook invocation, so it is single-session. Events without a
    // session_id are discarded individually; a batch mixing more than one non-empty
    // session_id is rejected whole, so the client's commit stays all-or-nothing.
    let sessionId = '';
    const lines: string[] = [];
    const projectNames: string[] = [];
    let reduced = false;
    for (const event of batch.hookEvents) {
      const eventSessionId = String((event as Record<string, unknown> | null)?.['session_id'] ?? '');
      if (!eventSessionId) {
        logger.debug('[otlp-ingest] hooks: no session_id in hookEvent, discarding');
        continue;
      }
      if (!isSafeSessionId(eventSessionId)) {
        return sendError(res, 400, 'invalid_request_error', 'Invalid session_id');
      }
      if (!sessionId) {
        sessionId = eventSessionId;
      } else if (sessionId !== eventSessionId) {
        return sendError(res, 400, 'invalid_request_error', 'Mixed session_id in one batch');
      }
      const spoolRecord: OtlpHookSpoolData = { agentName: batch.agentName, hookEvent: JSON.stringify(event), ...(batch.evidence_v === 1 ? { evidence_v: 1 as const } : {}) };
      lines.push(JSON.stringify(spoolRecord));
      projectNames.push(...hookEventProjectNames(event));
      reduced ||= hookEventReduced(event);
    }

    if (lines.length === 0) {
      // Every event lacked a session_id — nothing to retry, so accept without spooling.
      res.statusCode = 202;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ accepted: true }));
      return true;
    }

    try {
      await appendSpool(sessionId, 'hooks', lines.join('\n') + '\n', projectNames, {
        skipIf: this.hookLifecycle?.skipAppend(batch.agentName, sessionId, batch.hookEvents),
        reduced,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn('[otlp-ingest] hooks disk write error', ...sanitizeLogArgs({ sessionId, err: msg }));
      return sendError(res, 500, 'api_error', 'Failed to persist hooks batch');
    }

    try {
      this.hookLifecycle?.afterBatchAccepted(batch.agentName, batch.hookEvents);
    } catch (err) {
      logger.warn('[otlp-ingest] hook batch follow-up failed', ...sanitizeLogArgs({ sessionId, err: err instanceof Error ? err.message : String(err) }));
    }

    res.statusCode = 202;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ accepted: true }));
    return true;
  }

  private async handleOtlp(
    ctx: ProxyContext,
    res: ServerResponse,
    signal: 'logs' | 'metrics' | 'traces'
  ): Promise<true> {
    if (!ctx.metadata.gatewayKeyValidated) {
      logger.warn(`[otlp-ingest] Rejected ${signal} request: gateway key not validated`);
      return sendError(res, 401, 'authentication_error', 'Unauthorized');
    }

    if (!ctx.requestBody) {
      res.statusCode = 200;
      res.end();
      return true;
    }

    const contentType = (ctx.headers['content-type'] ?? '').toLowerCase();
    if (contentType.startsWith('application/json')) {
      return this.handleOtlpJson(ctx.requestBody, res, signal);
    }
    return this.handleOtlpBinary(ctx.requestBody, res, signal);
  }

  /** `application/json` OTLP: parsed, masked, and NDJSON-spooled into the signal's `*Json` stream. */
  private async handleOtlpJson(
    body: Buffer,
    res: ServerResponse,
    signal: 'logs' | 'metrics' | 'traces'
  ): Promise<true> {
    noteJsonRequestSeen();
    const text = body.toString('utf8');
    const jsonMatch = UUID_V4_RE.exec(text);
    const sessionId = jsonMatch ? jsonMatch[0] : '';

    if (!sessionId) {
      // No session id found: same as the byte-blind path's no-session-id case —
      // log and 200, nothing spooled. Never falls through to the byte-blind branch:
      // these bytes are JSON, not protobuf, so re-parsing them there would be wrong.
      logger.debug(
        '[otlp-ingest] no session id in JSON payload, dropping',
        ...sanitizeLogArgs({ signal, bytes: body.length })
      );
      res.statusCode = 200;
      res.end();
      return true;
    }

    try {
      const parsed = JSON.parse(text);
      const masked = maskOtlpJson(parsed);
      const line = JSON.stringify(masked);
      await appendSpool(sessionId, OTEL_JSON_STREAM_BY_SIGNAL[signal], line + '\n');
    } catch (err) {
      // Masking is the guarantee this path exists for: a parse/mask/spool failure drops
      // the record (logged) rather than falling through to spool the original bytes
      // unmasked through the byte-blind branch below.
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn(
        `[otlp-ingest] ${signal} JSON parse/mask/spool failure, dropping record`,
        ...sanitizeLogArgs({ sessionId, err: msg })
      );
    }

    res.statusCode = 200;
    res.end();
    return true;
  }

  /** Anything else (protobuf, or no Content-Type): byte-blind, unmasked, unchanged. */
  private async handleOtlpBinary(
    bytes: Buffer,
    res: ServerResponse,
    signal: 'logs' | 'metrics' | 'traces'
  ): Promise<true> {
    // Extract session ID via UUID v4 regex on latin1-decoded bytes
    const latin1Str = Buffer.from(bytes).toString('latin1');
    const match = UUID_V4_RE.exec(latin1Str);
    const sessionId = match ? match[0] : '';

    if (!sessionId) {
      logger.debug('[otlp-ingest] no session id in payload, dropping', ...sanitizeLogArgs({ signal, bytes: bytes.length }));
      res.statusCode = 200;
      res.end();
      return true;
    }

    // A session whose hook decided reduction sends no protobuf: it is never decoded, so it cannot be reduced. A decision
    // bound later is applied at forward time, to what is already spooled.
    if ((await readStatus(sessionId))?.reduction) {
      noteProtobufDropped();
      res.statusCode = 200;
      res.end();
      return true;
    }

    try {
      await appendSpool(sessionId, signal, bytes);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn(`[otlp-ingest] ${signal} disk write error`, ...sanitizeLogArgs({ sessionId, err: msg }));
    }

    res.statusCode = 200;
    res.end();
    return true;
  }
}

export class OtlpPlugin implements ProxyPlugin {
  id = '@codemie/otlp';
  name = 'OTLP Ingestion';
  version = '1.0.0';
  priority = 10;

  constructor(private readonly hookLifecycle?: OtlpHookLifecycle) {}

  createInterceptor(context: PluginContext): ProxyInterceptor {
    return new OtlpInterceptor(
      context.syncCredentialRefresher ?? context.credentialRefresher,
      context.config,
      this.hookLifecycle
    );
  }
}
