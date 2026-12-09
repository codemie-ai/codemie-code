import { OtlpHookBatchRequest } from '@/providers/plugins/sso/proxy/plugins/otlp.plugin.js';
import { readState } from '../../cli/commands/proxy/daemon-manager.js';
import { logger } from '../../utils/logger.js';
import { readsDaemonState } from '@/agents/core/destination-source.js';
import type { AnalyticsDestination, AnalyticsIntake } from '@/cli/commands/shared/analytics-collection/destination.js';
import type { PendingFields } from '@/agents/core/evidence/owner-pending.js';

const FORWARD_TIMEOUT_MS = 3_000;

/**
 * fetch reports a refused connection as `TypeError: fetch failed` whose `cause` is the socket error; for a name that resolves to
 * several addresses (`localhost`) the cause is an `AggregateError` that carries the code itself and lists one error per address.
 */
function isConnectionRefused(err: unknown): boolean {
  const code = (error: unknown): unknown => (typeof error === 'object' && error !== null ? Reflect.get(error, 'code') : undefined);
  if (code(err) === 'ECONNREFUSED') return true;
  const cause = err instanceof Error ? err.cause : undefined;
  if (code(cause) === 'ECONNREFUSED') return true;
  const each = cause instanceof AggregateError ? cause.errors : [];
  return each.length > 0 && each.every((one) => code(one) === 'ECONNREFUSED');
}

/**
 * The intake a hook posts to: a session-proxy destination's own, handed in as `intake` (its URL and per-launch key,
 * never logged, never part of the destination); none for a do-not-send destination; else the background daemon's, from
 * its state. Only the background path reads daemon state.
 */
async function intakeOf(
  destination: AnalyticsDestination | null | undefined,
  intake: AnalyticsIntake | null | undefined
): Promise<AnalyticsIntake | null> {
  if (!readsDaemonState(destination)) return destination?.source === 'session-proxy' ? intake ?? null : null;
  const state = await readState();
  return state ? { url: state.url, key: state.gatewayKey } : null;
}

/** Hook-time facts of a batch a session-proxy hook could not stamp: the session proxy holds it for the destination's owner. */
export interface OwnerPendingHold {
  fields: PendingFields;
  cwd: string;
  project_at_cwd: string;
}

/**
 * Forward one hook invocation's complete, wire-ready events to the local proxy daemon's
 * analytics spool endpoint, as a single batch so the outcome is all-or-nothing.
 *
 * - A session-proxy `opts.destination` posts to that session proxy's intake (`opts.intake`, bound by the hook command)
 *   with its per-launch key; the daemon is neither read nor started, and a session proxy that is gone fails within the
 *   same 3s budget (no fallback)
 * - `opts.ownerPending` (a session-proxy batch only) asks that session proxy to hold the events for the destination's
 *   owner instead of spooling them: they were built without a stamped evidence record
 * - `opts.rebind` tells the daemon that the session moved here from another destination (see `OtlpHookBatchRequest.rebind`)
 * - A `none` destination sends nothing
 * - Otherwise calls readState() to get the daemon URL and gateway key
 * - POSTs { agentName, hookEvents } to /v1/analytics/hooks
 * - Returns true for an empty list or a 2xx response; false for a missing daemon, a thrown
 *   error, an abort, or a non-2xx status
 * - `opts.undelivered.value` is set when the daemon certainly did not take the batch: no daemon state, a refused
 *   connection, or a 401. A timeout, a reset or any other status leaves it false (the batch may be spooled). Never set
 *   for a session-proxy or `none` destination: such a batch is not held for the daemon to replay.
 * - Fixed 3s abort timeout. Never throws, never affects the hook's exit code.
 */
export async function forwardOtlpEventsToSpool(
  events: Record<string, unknown>[],
  agentName: string,
  opts?: {
    evidenceV?: 1;
    evidenceLoss?: { sessionId: string; reason: string; events: number };
    undelivered?: { value: boolean };
    destination?: AnalyticsDestination | null;
    intake?: AnalyticsIntake | null;
    ownerPending?: OwnerPendingHold;
    rebind?: { from: string; fields: Record<string, unknown> };
  }
): Promise<boolean> {
  if (events.length === 0 && !opts?.evidenceLoss) {
    return true;
  }

  // An undelivered batch is held for the background daemon to replay: only a batch meant for that daemon may be.
  const undelivered = readsDaemonState(opts?.destination) ? opts?.undelivered : undefined;
  try {
    const target = await intakeOf(opts?.destination, opts?.intake);

    if (!target) {
      logger.debug('forwardOtlpEventsToSpool: no analytics intake, skipping forward');
      if (undelivered) undelivered.value = true;
      return false;
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), FORWARD_TIMEOUT_MS);

    const body: OtlpHookBatchRequest = { agentName, hookEvents: events, ...(opts?.evidenceV ? { evidence_v: 1 } : {}), ...(opts?.ownerPending ? { owner_pending: opts.ownerPending } : {}), ...(opts?.rebind ? { rebind: opts.rebind } : {}), ...(opts?.evidenceLoss ? { evidence_loss: { session_id: opts.evidenceLoss.sessionId, reason: opts.evidenceLoss.reason, events: opts.evidenceLoss.events } } : {}) };

    try {
      // No Origin header: the session proxy's intake refuses any request that carries one.
      const response = await fetch(`${target.url}/v1/analytics/hooks`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${target.key}`,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!response.ok) {
        logger.debug(`forwardOtlpEventsToSpool: daemon responded ${response.status}`);
        // 401 is answered before anything is spooled (gateway key, or a daemon still awaiting its login), so the daemon did not take the batch.
        if (response.status === 401 && undelivered) undelivered.value = true;
      }
      return response.ok;
    } finally {
      clearTimeout(timeout);
    }
  } catch (err) {
    // Only a refused connection proves nothing was sent; a timeout or a reset may come after the daemon spooled the batch.
    if (undelivered && isConnectionRefused(err)) undelivered.value = true;
    const reason = err instanceof Error && err.name === 'AbortError' ? 'timeout' : err instanceof Error ? err.message : String(err);
    logger.debug(`forwardOtlpEventsToSpool: ${reason}`);
    return false;
  }
}
