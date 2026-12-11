/**
 * In-memory pending queue for classifier-usage records awaiting a resolvable `cwd`.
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
import { evaluateClaudeAnalyticsGate } from '@/agents/plugins/claude-code-otlp/claude-code-otlp.gate.js';
import { forwardOtlpEventsToSpool } from '@/agents/plugins/utils.js';
import { CLAUDE_CODE_OTLP_AGENT_NAME } from '@/agents/plugins/claude-code-otlp/claude-code-otlp.constants.js';

/**
 * Bound past which a classifier call's session is assumed abandoned/ended without ever
 * producing a usable `cwd`. Checked only when a resolution attempt actually runs — this module
 * has no timer of its own.
 */
export const PENDING_MAX_AGE_MS = 10 * 60 * 1000;

interface PendingEntry {
  event: Record<string, unknown>;
  heldAt: number;
}

const pending = new Map<string, PendingEntry>();

function pendingKey(sessionId: string, requestId: string): string {
  return `${sessionId}:${requestId}`;
}

/** Holds a classifier-usage event pending a resolvable `cwd`, keyed by session + request id. */
export function holdPendingClassifierUsage(sessionId: string, requestId: string, event: Record<string, unknown>): void {
  pending.set(pendingKey(sessionId, requestId), { event, heldAt: Date.now() });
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
 * Attempts to resolve every pending entry held for this session. Each entry is resolved
 * independently — one entry resolving/dropping has no effect on another entry of the same
 * session.
 *
 * For every pending entry of this session:
 * 1. Invalidates the cwd/hook-fields cache for this session, then re-reads fresh: the raw hook
 *    records (to check for a session-end event) and the resolved cwd.
 * 2. Drops the entry (fail-closed, no record) if the fresh records include an
 *    `agent.session.end` event for this session, or if the entry is older than
 *    `PENDING_MAX_AGE_MS` — regardless of whether cwd resolved.
 * 3. Otherwise, if cwd is still absent/not a non-empty string: leaves the entry queued.
 * 4. If cwd is present: evaluates the gate fresh. Tracked + not already recorded forwards the
 *    event and removes the entry. Untracked, or already recorded, drops the entry without
 *    forwarding (idempotency applies here exactly as it does on the immediate path).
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
    // key can never observe it here and race past the idempotency check together (AR-5/AC3).
    pending.delete(key);

    invalidateSessionHookFieldsCache(sessionId);

    const rawRecords = await listHookRecords(sessionId);
    const hasSessionEnd = rawRecords.some((record) => record.type === 'agent.session.end');
    const isTooOld = Date.now() - entry.heldAt > PENDING_MAX_AGE_MS;

    if (hasSessionEnd || isTooOld) {
      continue; // fail-closed drop — already removed above
    }

    const cwd = await resolveSessionCwd(sessionId);
    if (typeof cwd !== 'string' || cwd.length === 0) {
      // Still unresolved — put the claimed entry back for a future resolution attempt.
      pending.set(key, entry);
      continue;
    }

    const gateDecision = await evaluateClaudeAnalyticsGate(cwd);
    if (!gateDecision.tracked) {
      continue; // dropped — already removed above
    }

    const [, requestId] = splitPendingKey(key);
    const alreadyRecorded = await isClassifierUsageRecorded(sessionId, requestId);
    if (alreadyRecorded) {
      continue; // dropped — already removed above
    }

    await forwardOtlpEventsToSpool([entry.event], CLAUDE_CODE_OTLP_AGENT_NAME);
  }
}

function splitPendingKey(key: string): [sessionId: string, requestId: string] {
  const separatorIndex = key.indexOf(':');
  return [key.slice(0, separatorIndex), key.slice(separatorIndex + 1)];
}
