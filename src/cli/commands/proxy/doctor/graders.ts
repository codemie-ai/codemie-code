/**
 * Pure graders shared by `proxy doctor` and `codemie analytics health`: each turns facts already collected into a
 * contract grade (level, reason from the closed vocabulary, fix from the table). Deciding stays with the collectors;
 * doctor draws from these grades, mapping `unknown` to `info` only when it draws.
 */
import { fixFor, type Grade } from '../../analytics/health/contract.js';
import { DELIVERY_REASONS, type DeliveryHealth } from '../delivery-health.js';

/** What the shallow `/health` read and the daemon state say; `reply` is absent when nothing answered. */
export interface LivenessContact {
  reply?: { status: number; body?: unknown };
  expectedPid: number;
  /** The daemon's own watcher marked it unhealthy. */
  watcherUnhealthy: boolean;
  /** The daemon was started by an older CLI (it records no version). */
  outdated: boolean;
}

function grade(level: Grade['level'], reason: string): Grade {
  const fix = fixFor(reason);
  return { level, reason, ...(fix ? { fix } : {}) };
}

/** The pid a `/health` body names, if any. */
export function replyPid(body: unknown): unknown {
  return typeof body === 'object' && body !== null ? (body as { pid?: unknown }).pid : undefined;
}

/** Proxy liveness from the shallow check only: a foreign or missing pid on the port is an error, never ok. */
export function gradeLiveness(contact: LivenessContact): Grade {
  const { reply } = contact;
  if (!reply) return grade('error', 'down');
  if (reply.status === 401) return grade('error', 'unauthorized');
  if (reply.status < 200 || reply.status >= 300) return grade('error', 'down');
  if (replyPid(reply.body) !== contact.expectedPid) return grade('error', 'foreign_process');
  if (contact.watcherUnhealthy) return grade('warn', 'watcher_unhealthy');
  if (contact.outdated) return grade('warn', 'outdated');
  return { level: 'ok', reason: 'ok' };
}

/** OTEL delivery from its collected health: an unhealthy reason with a local command is an error, without one a warning. */
export function gradeDelivery(health: DeliveryHealth): Grade {
  if (health.status === 'healthy') return { level: 'ok', reason: 'ok' };
  if (health.status === 'unhealthy') {
    if (!health.reason) return { level: 'warn', reason: 'other' };
    return grade(DELIVERY_REASONS[health.reason]?.command ? 'error' : 'warn', health.reason);
  }
  return { level: 'unknown', reason: health.incomplete ? 'other' : 'unchecked' };
}
