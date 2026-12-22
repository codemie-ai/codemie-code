import type { IncomingMessage, ServerResponse } from 'http';
import type { ProxyPlugin, PluginContext, ProxyInterceptor, AnalyticsHealthReply } from './types.js';
import type { ProxyContext, ProxyConfig, SessionAnalyticsDestination } from '../proxy-types.js';
import { RECEIVER_OWNER_HASH } from '@/agents/core/evidence/api-identity.js';
import type { ProxyHTTPClient } from '../proxy-http-client.js';
import type { SSOAuth } from '../../auth/index.js';
import { withVerifiedOwner } from '../../../../core/credential-owner.js';
import { logger } from '../../../../../utils/logger.js';
import { sanitizeLogArgs } from '../../../../../utils/security.js';
import {
  forwardingLogin,
  noDestinationReplay,
  ownSpoolSegment,
  recordMissingDestinations,
  segmentDestination,
  walkSpool,
} from './otlp-spool/spool-walk.js';
import { resolveEmailFromCredentials } from '@/agents/core/identity-resolver.js';
import { sweepSpool } from './otlp-spool/sweep.js';
import { ingestSender, loginSender, type Sender } from './otlp-spool/sender.js';
import { readBackgroundChoice } from '@/cli/commands/shared/analytics-collection/stored-destination.js';
import {
  applyConsentRefusals,
  applyStoredDestinationRefusals,
  applyIngestRefusals,
  processSessionTick,
  type SessionTickOptions,
} from './otlp-spool/tick-processor.js';
import { recordStampLoss } from './otlp-spool/spool-io.js';
import { createOtlpIntake, type OtlpIntake } from './otlp-intake.js';
import { hookEventProjectNames } from './otlp-spool/session-project.js';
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

/**
 * Part of that budget a stop spends waiting for the hook lifecycle's pending work (a Copilot usage enrichment) before
 * its final tick, so the tick always keeps time to send. What is still pending then is sent by the next proxy.
 */
const SHUTDOWN_PENDING_WORK_WAIT_MS = 3_000;

export interface OtlpHookSpoolData {
  agentName: string;
  /** The complete wire-ready event, built at hook time by the adapter. */
  hookEvent: string;
  /** Provenance marker: the hook stamped a durable evidence record before spooling. Envelope only. */
  evidence_v?: 1;
  /** This run ended before a recorded resume. Deliver it without closing the current spool lifecycle. */
  historicalEnd?: true;
  /** The producer has no OTEL stream. Read by the completeness gate's check in `otlp-spool/session-otel-expected.ts`. */
  otel?: false;
}

/** One hook invocation's batch, as the hook process POSTs it. */
export interface OtlpHookBatchRequest {
  agentName: string;
  evidence_v?: 1;
  /** The hook could not stamp and dropped `events` events of the session: recorded as a visible loss, nothing spooled. */
  evidence_loss?: { session_id: string; reason: string; events: number };
  /**
   * A session proxy only: the hook could not stamp these events (no usable login for the session's destination). They
   * are held for the destination's owner, bound by the proxy to the destination it recorded, and never spooled unstamped.
   */
  owner_pending?: { fields: Record<string, unknown>; cwd: string; project_at_cwd: string };
  hookEvents: Record<string, unknown>[];
}

export interface OtlpHookLifecycle {
  beforeSessionTicks(sessionIds: readonly string[]): Promise<void>;
  skipAppend(agentName: string, sessionId: string, events: OtlpHookBatchRequest['hookEvents']): (() => Promise<boolean>) | undefined;
  afterBatchAccepted(agentName: string, events: OtlpHookBatchRequest['hookEvents']): void;
  /** Resolves once the follow-up work started by `afterBatchAccepted` has settled; a stopping proxy waits, bounded. */
  pendingWork?(): Promise<void>;
}

/**
 * What the ingest daemon claims each session for: the ingest URL of the background record, the receiver's owner, no
 * project; `undefined` when the record names no ingest URL.
 */
async function ingestIntakeDestination(): Promise<SessionAnalyticsDestination | undefined> {
  const choice = await readBackgroundChoice();
  if (choice.kind !== 'ingest') return undefined;
  return { project: '', environmentUrl: choice.value.ingestUrl, owner: RECEIVER_OWNER_HASH, collection: 'ingest' };
}

class OtlpInterceptor implements ProxyInterceptor {
  name = 'otlp-ingest';

  private tickHandle?: NodeJS.Timeout;
  private sweepHandle?: NodeJS.Timeout;
  private ticking = false;
  private lastStoredRead = 0;
  private stopped = false;
  private segment?: string;
  /** The login owner `segment` was computed for (a background daemon's). */
  private segmentOwner?: string;
  private readonly intake: OtlpIntake;

  /** Result of this interceptor's own store re-read; used until the shared refresher adopts a newer snapshot. */
  private reread: SSOAuth | undefined;
  /** The shared refresher's snapshot last seen by `currentCredentials()`. */
  private lastShared: SSOAuth | undefined;

  constructor(
    private readonly credentialRefresher: CredentialRefresher | undefined,
    private readonly config: ProxyConfig | undefined,
    private readonly hookLifecycle?: OtlpHookLifecycle
  ) {
    // A session proxy (its config carries the per-launch analytics key) guards its intake with that key and spools
    // each session into its destination's segment; the background daemon keeps the gateway key and the spool root.
    const analyticsKey = config?.analyticsKey;
    const destination = config?.analyticsDestination;
    this.intake = createOtlpIntake({
      projectNamesOf: (events) => events.flatMap((event) => hookEventProjectNames(event)),
      // The lifecycle's own steps around a hooks batch: what it leaves unwritten, and its follow-up once the batch is
      // accepted (Copilot writes its token rollup only after the sessionEnd hook exits: it is read from there).
      skipHooksWrite: (sessionId, agentName, batchEvents) => this.hookLifecycle?.skipAppend(agentName, sessionId, batchEvents),
      afterHooksWrite: (_sessionId, agentName, batchEvents) => this.hookLifecycle?.afterBatchAccepted(agentName, batchEvents),
      recordStampLoss: (loss) => recordStampLoss(loss.session_id, loss.reason, loss.events),
      ...(analyticsKey && destination ? { sessionAnalytics: { key: analyticsKey, destination } } : {}),
      ...(config?.ingestIntake ? { ingestDestination: ingestIntakeDestination } : {}),
    });
  }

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

  /**
   * This proxy's own destination segment: a session proxy's from its configured destination, computed once; a background
   * daemon's from its login's verified owner on its environment (retried by each tick until one is known, and computed
   * again when a re-login changes the owner). A JWT login or an unknown owner has none and walks the spool root only.
   * Called without credentials it answers what is known.
   */
  private async ownSegment(creds?: SSOAuth): Promise<string | undefined> {
    const owner = creds ? resolveEmailFromCredentials(creds) : '';
    const ownerChanged = !this.config?.analyticsDestination && !!creds && owner !== this.segmentOwner;
    if ((this.segment === undefined || ownerChanged) && (this.config?.analyticsDestination || creds)) {
      this.segment = await ownSpoolSegment(this.config, creds, owner);
      this.segmentOwner = owner;
    }
    return this.segment;
  }

  /**
   * The segment whose held batches this proxy may stamp: its own, and for a session proxy only while the login it
   * forwards with is still its destination's owner (a re-login as another account stamps nothing of that segment).
   */
  private async replaySegment(creds: SSOAuth): Promise<string | undefined> {
    const segment = await this.ownSegment(creds);
    const owner = this.config?.analyticsDestination?.owner;
    if (owner === undefined) return segment;
    return owner.trim().toLowerCase() === resolveEmailFromCredentials(creds).trim().toLowerCase() ? segment : undefined;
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

    // Bounded final flush: better delivery latency, but shutdown must never hang. Pending lifecycle work (a Copilot
    // usage enrichment) is waited for first, within the same budget; then the final tick sends an ended hooks-only
    // session without the hooks-only wait. Cut short, nothing is lost: cursors only advance on an acknowledged send,
    // so whatever is left stays spooled for the next matching proxy. The timers are cleared once settled.
    let flushTimeout: NodeJS.Timeout | undefined;
    let workTimeout: NodeJS.Timeout | undefined;
    const finalFlush = async (): Promise<void> => {
      const work = this.hookLifecycle?.pendingWork?.();
      if (work) {
        await Promise.race([
          work.catch(() => undefined),
          new Promise((resolve) => {
            workTimeout = setTimeout(resolve, SHUTDOWN_PENDING_WORK_WAIT_MS);
          }),
        ]);
      }
      await this.tick({ final: true });
    };
    try {
      await Promise.race([
        finalFlush().catch(() => undefined),
        new Promise((resolve) => {
          flushTimeout = setTimeout(resolve, SHUTDOWN_FLUSH_TIMEOUT_MS);
        }),
      ]);
    } finally {
      clearTimeout(flushTimeout);
      clearTimeout(workTimeout);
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
      // Resolved here too: a session proxy knows its segment from its config before any tick has computed it.
      await sweepSpool(await this.ownSegment());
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

  /** Ticks every session of the spool root and of `sender`'s segment as `sender`. */
  private async walkSessions(sender: Sender, creds: SSOAuth | undefined, options: SessionTickOptions): Promise<void> {
    await walkSpool(sender.segment, async (sessionIds) => {
      await this.hookLifecycle?.beforeSessionTicks(sessionIds);

      // Different sessions are independent (per-session locking happens inside
      // processSessionTick), so they are processed concurrently.
      await Promise.all(
        sessionIds.map((sessionId) =>
          processSessionTick(sessionId, creds, { ...options, sender }).catch((err) => {
            const msg = err instanceof Error ? err.message : String(err);
            logger.debug(
              '[otlp-ingest] session tick error',
              ...sanitizeLogArgs({ sessionId, err: msg })
            );
          })
        )
      );
    });
  }

  private async tick(options: SessionTickOptions = {}): Promise<void> {
    // A background daemon whose stored destination is an ingest URL sends as the ingest sender: no login is read,
    // refreshed or signed in, and a stored login is never a fallback. An unreadable record falls through to the
    // login path, which sends nothing for it (`forwardingLogin`).
    if (this.config?.ingestIntake) {
      const choice = await readBackgroundChoice();
      if (choice.kind === 'ingest') {
        const sender = await ingestSender(choice.value);
        // An ingest daemon walks and sweeps this one segment only (gated on its own mode), so caching it is safe; the
        // sweep then also expires the sessions of an earlier ingest URL's segment under retention.
        this.segment = sender.segment;
        // A stored consent "no" still stops what it refuses; held hook events still expire under retention.
        await applyIngestRefusals(choice.value, sender.segment);
        await this.walkSessions(sender, undefined, options);
        await processPendingOwner(undefined);
        return;
      }
      // An ingest daemon whose record changed has no login to send with: it sends nothing until it is replaced.
      return;
    }

    await this.refreshCredentialsIfStale(true);

    // Same owner the hook stamps with: the forwarder's evidence key must match it. A background daemon forwards only
    // with a login usable for the stored destination; with none, nothing is sent and held batches stay held.
    const current = this.currentCredentials();
    const verified = current && (await withVerifiedOwner(current));
    const creds = await forwardingLogin(this.config, verified);
    if (!creds) {
      // Nothing can be sent, but a stored consent "no" still stops and deletes what it refuses (a background daemon only).
      if (!this.config?.analyticsDestination) await applyStoredDestinationRefusals();
      await processPendingOwner(undefined); // still expires held hook events
      return;
    }

    // A stored consent "no" stops and deletes the held governed background sessions it covers, before anything of
    // them is ticked or a held batch is replayed. A background daemon's job only: a session proxy's sessions are kept.
    if (!this.config?.analyticsDestination) await applyConsentRefusals(creds, await this.ownSegment(creds));

    // A background daemon's segment sessions are sent to the stored destination: one spooled from a held batch before
    // replays recorded it (an older version) gets it now, before the walk, instead of being held until it is dropped.
    const replaySegment = await this.replaySegment(creds);
    const destination = await segmentDestination(this.config, replaySegment);
    if (replaySegment && destination && !this.config?.analyticsDestination) await recordMissingDestinations(replaySegment, destination);

    // The spool root, then this proxy's own destination segment; no other segment is walked.
    const segment = await this.ownSegment(creds);
    const sender = loginSender(creds, segment);
    await this.walkSessions(sender, creds, options);

    // Hook events held for a login whose owner was unknown, or by a session proxy for its destination's owner: replay
    // under this login, expire past retention (no hook needed). After the walk, so a replayed session is sent by the
    // next tick. A background daemon that owns the stored destination also takes the batches held with no destination.
    await processPendingOwner(creds, undefined, this.hookLifecycle, replaySegment, await noDestinationReplay(this.config), destination);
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
      return this.intake.handleHooks(ctx, res);
    }

    // Route: POST /v1/analytics/otlp/logs|metrics|traces
    if (method === 'POST' && url === '/v1/analytics/otlp/v1/logs') {
      return this.intake.handleOtlp(ctx, res, 'logs');
    }
    if (method === 'POST' && url === '/v1/analytics/otlp/v1/metrics') {
      return this.intake.handleOtlp(ctx, res, 'metrics');
    }
    if (method === 'POST' && url === '/v1/analytics/otlp/v1/traces') {
      return this.intake.handleOtlp(ctx, res, 'traces');
    }

    return false;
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
