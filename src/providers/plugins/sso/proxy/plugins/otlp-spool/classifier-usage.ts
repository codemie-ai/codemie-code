import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import { buildClassifierEventId } from '@/agents/plugins/claude-code-otlp/claude-code-otlp.event-id.js';
import { buildUsageRequestEvent, parseUsageLine } from '@/agents/plugins/claude-code-otlp/transcript/usage-request.js';
import { TEMPLATE_FIELDS } from '@/agents/plugins/copilot-cli-otlp/copilot-cli-otlp.usage.js';
import { reduceHookEvent } from '@/agents/core/hook-event-keep-list.js';
import { isReducedSession, markReducedSession } from '@/agents/core/reduced-session.js';
import { isReductionOnForDirectory } from '@/agents/core/reduction-decision.js';
import { appendSpool } from './spool-io.js';
import { listHookRecords, readHookRecordsLocked } from './copilot-usage-spool.js';
import { readStatus } from './session-status.js';
import { withSpoolSegment } from './spool-paths.js';
import { hasHeldOwnerBatch } from './owner-pending-replay.js';
import { claimSessionDestination, readSessionDestination } from './session-destination.js';
import type { SessionAnalyticsDestination } from '../../proxy-types.js';
import type { SafetyCheckUsage } from './classifier-response.js';

/** Held rows per session and overall; past either, a new row is dropped and logged. */
export const MAX_HELD_PER_SESSION = 500;
export const MAX_HELD_TOTAL = 2000;

const AGENT_NAME = 'claude-code-otlp';

interface HeldUsage {
  usage: SafetyCheckUsage;
  observedAt: string;
}

export interface ClassifierUsageStore {
  hold(sessionId: string, usage: SafetyCheckUsage, observedAt: string): void;
  track(work: Promise<void>): void;
  flush(sessionIds: readonly string[]): Promise<void>;
  /** Writes every held session that already has a stamped hook line, without waiting for a tick's walk (disk only, no network). */
  flushHeld(): Promise<void>;
  /** The proxy has a forwarding login: a row left at stop was then cut short, not refused for want of a login. */
  noteForwardingLogin(): void;
  /** Resolves once tracked work and running flushes have settled. */
  settle(): Promise<void>;
  /** At stop: logs why each row left in memory was not written, and drops them. */
  discard(): Promise<void>;
}

export interface ClassifierUsageOptions {
  /** This proxy's own spool segment; rows are written nowhere else. */
  ownSegment: () => string | undefined;
  /** This proxy's destination, recorded again for a session whose record was swept with its files. */
  destination?: SessionAnalyticsDestination;
}

const isStamped = (record: Record<string, unknown>): boolean =>
  record['schema_version'] !== undefined && typeof record['platform'] === 'string' && record['platform'] !== '';

/** The wire row for one held message: the transcript path's own usage parser and event builder, plus the session's identity fields. */
function buildRow(
  sessionId: string,
  held: HeldUsage,
  template: Record<string, unknown>,
  reduced: boolean
): Record<string, unknown> {
  const { usage } = held;
  const line = JSON.stringify({
    timestamp: held.observedAt,
    message: {
      id: usage.messageId,
      model: usage.model,
      stop_reason: usage.stopReason,
      usage: usage.usage,
      'x-litellm-model-name': usage.backendModel,
    },
  });
  const request = parseUsageLine(line, 'main', '', '', '');
  if (!request) throw new Error('safety-check usage not parseable');
  request.stopReason ||= 'end_turn';
  const common: Record<string, unknown> = {};
  for (const key of TEMPLATE_FIELDS) {
    if (template[key] !== undefined) common[key] = template[key];
  }
  const event = buildUsageRequestEvent(sessionId, request);
  // The synthetic line carries no branch: an empty value must not replace the session's own, as on the hook path.
  if (event['git_branch'] === '') delete event['git_branch'];
  const row = {
    ...common,
    ...event,
    is_classifier_call: true,
    event_id: buildClassifierEventId(sessionId, usage.messageId),
  };
  return reduced ? reduceHookEvent({ ...row, analytics_reduction: true }) : row;
}

/** The stop-time scans must not hold up shutdown: together they take at most this long. */
const STOP_SCAN_MS = 2000;

/** A stop-time scan's result, or `undefined` once the budget for them ran out. */
type Within = <T>(scan: Promise<T>, failed: T) => Promise<T | undefined>;

/**
 * Why a session has no stamped hook line in this proxy's segment: its first destination (kept when the session is
 * resumed under another environment or owner) names another segment, so its hook lines went there; else none arrived.
 */
async function withoutStampedLine(
  sessionId: string,
  segment: string | undefined,
  within: Within
): Promise<string> {
  try {
    const destination = await within(readSessionDestination(sessionId), null);
    if (destination === undefined) return 'stop_scan_timeout';
    if (destination && segment) {
      // Dynamic: the destination module reaches the proxy's plugin registry, which loads this module.
      const { spoolSegment } = await import('@/cli/commands/shared/analytics-collection/destination.js');
      if (spoolSegment(destination) !== segment) return 'session_destination_differs';
    }
  } catch {
    /* the plain reason below */
  }
  return 'no_hook_events';
}

/**
 * The decision a hook makes for the same session: the setting now (for the launch folder), or an earlier reduction of
 * the session (its lasting mark, the template's stamp, the spool status). The template's `cwd` is not used: a hook
 * writes only the last two segments there, not a path. A template kept in memory can
 * predate a reduction turned on later, and the status goes with the swept session files, so none of them is enough.
 * Reduced now, the session is marked, as a hook does. An unreadable setting counts as on (fail closed).
 */
async function decideReduction(sessionId: string, template: Record<string, unknown>): Promise<boolean> {
  if (template['analytics_reduction'] === true) return true;
  if ((await readStatus(sessionId).catch(() => undefined))?.reduction === true) return true;
  if (await isReducedSession(AGENT_NAME, sessionId)) return true;
  // The session proxy runs in the launch process, so its directory is the folder Claude was started in.
  const onNow = async (): Promise<boolean> => isReductionOnForDirectory(process.cwd());
  if (await onNow().catch(() => true)) {
    await markReducedSession(AGENT_NAME, sessionId);
    return true;
  }
  return false;
}

export function createClassifierUsageStore(options: ClassifierUsageOptions): ClassifierUsageStore {
  const held = new Map<string, Map<string, HeldUsage>>();
  const writeFailed = new Set<string>();
  /** The last stamped hook line seen per session, so a late row still has identity fields after the line is swept. */
  const templates = new Map<string, Record<string, unknown>>();
  const capWarned = new Set<string>();
  let loginSeen = false;
  /** Set by discard: nothing flushes the store after it, so a row that still comes in is logged and dropped. */
  let stopped = false;
  const work = new Set<Promise<void>>();
  let total = 0;

  const takeOut = (sessionId: string): HeldUsage[] => {
    const rows = held.get(sessionId);
    if (!rows) return [];
    held.delete(sessionId);
    total -= rows.size;
    return [...rows.values()];
  };

  /** Returns rows of a failed write. They were accepted once, so no cap applies to them again. */
  const notRecorded = (reason: string, sessionId: string, rows: number): void =>
    logger.warn('[otlp-ingest] safety-check usage not recorded', ...sanitizeLogArgs({ reason, sessionId, rows }));

  const putBack = (sessionId: string, rows: HeldUsage[]): void => {
    if (stopped) return notRecorded('write_failed', sessionId, rows.length);
    const kept = held.get(sessionId) ?? new Map<string, HeldUsage>();
    for (const row of rows) {
      if (kept.has(row.usage.messageId)) continue;
      kept.set(row.usage.messageId, row);
      total += 1;
    }
    held.set(sessionId, kept);
  };

  const writeSession = async (sessionId: string): Promise<void> => {
    const records = await listHookRecords(sessionId);
    const found = [...records].reverse().find(isStamped);
    if (found) templates.set(sessionId, found);
    const template = found ?? templates.get(sessionId);
    if (!template) return;
    const reduced = await decideReduction(sessionId, template);
    const present = new Set(records.map((record) => record['event_id']));
    const rows = takeOut(sessionId);
    const fresh = rows.filter((row) => !present.has(buildClassifierEventId(sessionId, row.usage.messageId)));
    if (fresh.length === 0) return;
    const lines: string[] = [];
    for (const row of fresh) {
      try {
        lines.push(JSON.stringify({ agentName: AGENT_NAME, hookEvent: JSON.stringify(buildRow(sessionId, row, template, reduced)) }));
      } catch (err) {
        // A row that cannot be built never will be: drop it once instead of retrying every tick.
        logger.warn('[otlp-ingest] safety-check usage dropped: not buildable', ...sanitizeLogArgs({ reason: 'unbuildable', sessionId, err: err instanceof Error ? err.message : String(err) }));
      }
    }
    if (lines.length === 0) return;
    try {
      const data = lines.join('\n') + '\n';
      // The sweep deletes a session's destination record with its files: without one the row is held, then dropped.
      // An existing record is kept.
      if (options.destination) {
        const project = template['codemie_project_name'];
        await claimSessionDestination(sessionId, { ...options.destination, ...(typeof project === 'string' && project ? { project } : {}) });
      }
      await appendSpool(sessionId, 'hooks', data, undefined, { reduced });
      writeFailed.delete(sessionId);
    } catch (err) {
      writeFailed.add(sessionId);
      putBack(sessionId, fresh);
      logger.debug('[otlp-ingest] safety-check usage write failed', ...sanitizeLogArgs({ sessionId, err: err instanceof Error ? err.message : String(err) }));
    }
  };

  const store: ClassifierUsageStore = {
    hold(sessionId, usage, observedAt) {
      if (stopped) return notRecorded('arrived_after_stop', sessionId, 1);
      const rows = held.get(sessionId) ?? new Map<string, HeldUsage>();
      if (rows.has(usage.messageId)) return;
      if (rows.size >= MAX_HELD_PER_SESSION || total >= MAX_HELD_TOTAL) {
        if (!capWarned.has(sessionId)) {
          capWarned.add(sessionId);
          logger.warn('[otlp-ingest] safety-check usage dropped: too many held (further drops of this session not logged)', ...sanitizeLogArgs({ reason: 'held_cap', sessionId }));
        }
        return;
      }
      rows.set(usage.messageId, { usage, observedAt });
      held.set(sessionId, rows);
      total += 1;
    },

    track(pending) {
      const tracked: Promise<void> = pending.catch(() => undefined).finally(() => work.delete(tracked));
      work.add(tracked);
    },

    async flush(sessionIds) {
      const segment = options.ownSegment();
      if (!segment) return;
      const running = (async (): Promise<void> => {
        // A session swept after its last hook line is never listed again: its cached template still serves.
        const cached = [...held.keys()].filter((id) => templates.has(id));
        for (const sessionId of new Set([...sessionIds, ...cached])) {
          if (!held.has(sessionId)) continue;
          try {
            await withSpoolSegment(segment, () => writeSession(sessionId));
          } catch (err) {
            logger.debug('[otlp-ingest] safety-check usage flush error', ...sanitizeLogArgs({ sessionId, err: err instanceof Error ? err.message : String(err) }));
          }
        }
      })();
      work.add(running);
      try {
        await running;
      } finally {
        work.delete(running);
      }
    },

    noteForwardingLogin() {
      loginSeen = true;
    },

    async flushHeld() {
      await store.flush([...held.keys()]);
    },

    async settle() {
      await Promise.allSettled([...work]);
    },

    async discard() {
      const segment = options.ownSegment();
      // One budget for the whole stop, not per session: the proxy's stop waits for this. A session reached after it is
      // logged without a scan.
      const deadline = Date.now() + STOP_SCAN_MS;
      const within: Within = <T>(scan: Promise<T>, failed: T) =>
        Promise.race([scan.catch(() => failed), new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), Math.max(0, deadline - Date.now())).unref())]);
      // A response being read or a write under way finishes first, so that what it leaves behind is logged below.
      // Half the budget at most: a write stuck on a session lock must not leave the scans below no time.
      await Promise.race([Promise.allSettled([...work]), new Promise((resolve) => setTimeout(resolve, STOP_SCAN_MS / 2).unref())]);
      stopped = true;
      for (const [sessionId, rows] of [...held]) {
        let reason = 'stop_scan_timeout';
        if (Date.now() < deadline) {
          reason = 'no_forwarding_login';
          if (await within(hasHeldOwnerBatch(sessionId), false)) {
            reason = 'hook_events_held';
          } else {
            // Read without the session lock, which a send holds: this read only picks the reason, and a torn line is skipped.
            const records = segment ? await within(withSpoolSegment(segment, () => readHookRecordsLocked(sessionId)), [] as Record<string, unknown>[]) : [];
            if (!records) reason = 'stop_scan_timeout';
            else if (!records.some(isStamped)) reason = await withoutStampedLine(sessionId, segment, within);
            else if (writeFailed.has(sessionId)) reason = 'write_failed';
            else if (loginSeen) reason = 'stop_cut_short';
          }
        }
        notRecorded(reason, sessionId, rows.size);
      }
      held.clear();
      writeFailed.clear();
      templates.clear();
      capWarned.clear();
      loginSeen = false;
      total = 0;
    },
  };
  return store;
}
