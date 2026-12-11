/**
 * In-memory pending queue for classifier-usage records awaiting a resolvable `cwd`, or a
 * redelivery after a failed one.
 *
 * A detected auto-mode classifier call can only be emitted once its session's `cwd` is known
 * (the consent/allowlist gate needs it), but `cwd` isn't always resolvable the instant the call
 * is detected — a brand-new session might have zero hook records spooled yet. This module holds
 * such a record here, in this process's own memory, and re-resolves it later.
 *
 * Scoped to this process's own lifetime only — not persisted to disk. If this process exits, the
 * session is over anyway (an accepted, named risk). This module has no timer of its own:
 * re-resolution is always triggered by an external caller. A real capture against live traffic
 * found that the plugin which calls this module runs in Claude Code's own per-launch proxy
 * process, a different OS process from the shared daemon that owns the hooks spool — so
 * re-resolution is wired to the session's own next proxied request (a later task), never to the
 * daemon, since the daemon can never see this module's in-memory state.
 */

import { resolveSessionCwd, invalidateSessionHookFieldsCache } from './claude-classifier-usage.cwd.js';
import { isClassifierUsageRecorded } from './claude-classifier-usage.record.js';
import { listHookRecords } from './otlp-spool/copilot-usage-spool.js';
import { logger } from '../../../../../utils/logger.js';
import { evaluateClaudeAnalyticsGate } from '@/agents/plugins/claude-code-otlp/claude-code-otlp.gate.js';
import { forwardOtlpEventsToSpool } from '@/agents/plugins/utils.js';
import type { SessionAnalyticsDestination } from '../proxy-types.js';
import { CLAUDE_CODE_OTLP_AGENT_NAME } from '@/agents/plugins/claude-code-otlp/claude-code-otlp.constants.js';

/**
 * Bound past which a classifier call's session is assumed abandoned/ended without ever
 * producing a usable `cwd`. Checked only when a resolution attempt actually runs — this module
 * has no timer of its own.
 */
export const PENDING_MAX_AGE_MS = 10 * 60 * 1000;

/** A record that already passed the gate and whose delivery failed. */
interface Redelivery {
  deliver: () => Promise<boolean>;
  /** The session proxy's spool segment to check; the root spool when absent. */
  destination?: SessionAnalyticsDestination;
}

interface PendingEntry {
  event: Record<string, unknown>;
  heldAt: number;
  redelivery?: Redelivery;
}

const pending = new Map<string, PendingEntry>();

function pendingKey(sessionId: string, requestId: string): string {
  return `${sessionId}:${requestId}`;
}

/** Holds a classifier-usage event pending a resolvable `cwd`, keyed by session + request id. */
export function holdPendingClassifierUsage(sessionId: string, requestId: string, event: Record<string, unknown>): void {
  pending.set(pendingKey(sessionId, requestId), { event, heldAt: Date.now() });
}

/** Holds a classifier-usage event whose delivery failed, to be retried on the session's next request. */
export function holdUndeliveredClassifierUsage(
  sessionId: string,
  requestId: string,
  event: Record<string, unknown>,
  redelivery: Redelivery
): void {
  pending.set(pendingKey(sessionId, requestId), { event, heldAt: Date.now(), redelivery });
}

/** Cheap existence check (no disk I/O, no await) — true iff at least one entry is currently held for this sessionId. */
export function hasPendingClassifierUsage(sessionId: string): boolean {
  const prefix = `${sessionId}:`;
  for (const key of pending.keys()) {
    if (key.startsWith(prefix)) {
      return true;
    }
  }
  return false;
}

/** Drops every pending entry for this sessionId immediately (fail-closed, no record). Purely synchronous bookkeeping — no disk/network I/O. */
export function expirePendingClassifierUsageAtSessionEnd(sessionId: string): void {
  const prefix = `${sessionId}:`;
  for (const key of pending.keys()) {
    if (key.startsWith(prefix)) {
      pending.delete(key);
    }
  }
}

/**
 * Attempts to resolve every pending entry held for this session, each independently: an entry
 * that throws or fails delivery stays queued and does not affect the others.
 */
export async function resolvePendingClassifierUsageForSession(sessionId: string): Promise<void> {
  const prefix = `${sessionId}:`;
  const keys = Array.from(pending.keys()).filter((key) => key.startsWith(prefix));

  for (const key of keys) {
    const entry = pending.get(key);
    if (!entry) {
      continue; // already claimed and removed by a concurrent or previous resolution attempt
    }

    // Claim the entry synchronously, before any `await` below: this runs to completion in the
    // same microtask as the `pending.get` above, so a concurrent resolution attempt for the same
    // key can never deliver it a second time (AR-5/AC3).
    pending.delete(key);

    try {
      const keep = await attemptPendingEntry(sessionId, key.slice(prefix.length), entry);
      if (keep) {
        pending.set(key, keep);
      }
    } catch (error) {
      pending.set(key, entry);
      logger.debug(`[claude-classifier-usage] pending entry failed, kept: ${error}`);
    }
  }
}

/**
 * One attempt at a claimed entry. Returns the entry to keep queued, or `undefined` once it is
 * delivered or dropped (fail-closed: too old, session ended before a cwd was known, untracked).
 * A redelivery first checks the spool, since a timed-out attempt may still have been written.
 */
async function attemptPendingEntry(sessionId: string, requestId: string, entry: PendingEntry): Promise<PendingEntry | undefined> {
  if (Date.now() - entry.heldAt > PENDING_MAX_AGE_MS) {
    return undefined;
  }

  const { redelivery } = entry;
  if (redelivery) {
    if (await isClassifierUsageRecorded(sessionId, requestId, redelivery.destination)) {
      return undefined;
    }
    return (await redelivery.deliver()) ? undefined : entry;
  }

  invalidateSessionHookFieldsCache(sessionId);

  const rawRecords = await listHookRecords(sessionId);
  if (rawRecords.some((record) => record.type === 'agent.session.end')) {
    return undefined;
  }

  const cwd = await resolveSessionCwd(sessionId);
  if (typeof cwd !== 'string' || cwd.length === 0) {
    return entry;
  }

  const gateDecision = await evaluateClaudeAnalyticsGate(cwd);
  if (!gateDecision.tracked) {
    return undefined;
  }

  const deliver = (): Promise<boolean> => forwardOtlpEventsToSpool([entry.event], CLAUDE_CODE_OTLP_AGENT_NAME);
  return (await deliver()) ? undefined : { ...entry, redelivery: { deliver } };
}
