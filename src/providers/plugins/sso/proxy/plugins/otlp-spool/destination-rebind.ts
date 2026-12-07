import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import type { PendingFields } from '@/agents/core/evidence/owner-pending.js';
import { OTEL_STREAMS, OTEL_JSON_STREAMS } from './spool-paths.js';
import { readRange } from './spool-files.js';
import { discardBacklogLocked, clearHold } from './spool-io.js';
import type { SessionStatus } from './session-status.js';

/*
 * A background session whose stored destination moved (`proxy connect --profile` to another environment or login) goes
 * on under the new destination's record and project. Its first batches after the move carry the rebind: the previous
 * destination's spool segment and record. The hook bytes still pending from before belong to that destination: they move
 * to the owner-pending queue bound to its segment, where only a proxy of that destination replays them and the 24 h
 * owner-pending retention drops them otherwise. They are never sent to the new destination.
 */

/** A rebind as the hook sent it, with the agent whose batch carried it. */
export interface HookRebind {
  from: string;
  fields: Record<string, unknown>;
  agentName: string;
}

/** A destination spool segment (`spoolSegment`); anything else names no destination to hold for. */
const SEGMENT_RE = /^dest-[0-9a-f]{32}$/;

/** The request's rebind when well-formed, else undefined (the batch is spooled as any other). */
export function parseRebind(raw: unknown, agentName: string): HookRebind | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const { from, fields } = raw as Record<string, unknown>;
  if (typeof from !== 'string' || !SEGMENT_RE.test(from)) return undefined;
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return undefined;
  return { from, fields: fields as Record<string, unknown>, agentName };
}

/** The hook events of complete spooled hook lines; a line that does not parse is skipped. */
function hookEventsOf(bytes: Buffer): Record<string, unknown>[] {
  const events: Record<string, unknown>[] = [];
  for (const line of bytes.toString('utf-8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse((JSON.parse(line) as { hookEvent: string }).hookEvent) as unknown;
      if (event && typeof event === 'object' && !Array.isArray(event)) events.push(event as Record<string, unknown>);
    } catch { /* not a hook line: nothing to hold */ }
  }
  return events;
}

/**
 * Applies a rebind once per destination, before the batch carrying it is appended (caller holds the session lock and
 * writes the status). The pending hooks `[cursor, sizeBefore)` are held for `rebind.from` (or, with no known previous
 * destination, recorded as a `stamp_invalid` loss); pending OTLP bytes are recorded as that loss too. The session's
 * project becomes the batch's. Throws when the hold cannot be written, so the hook retries and nothing changes.
 */
export async function rebindPendingLocked(
  sessionId: string,
  status: SessionStatus,
  sizeBefore: number,
  rebind: HookRebind,
  projectNames: string[],
  noDestinationHold: string,
  now: number = Date.now()
): Promise<void> {
  if (status.rebound === rebind.from) return;
  let lost = 0;
  const cursor = status.cursors.hooks;
  if (sizeBefore > cursor) {
    const bytes = (await readRange(sessionId, 'hooks', cursor, sizeBefore)) ?? Buffer.alloc(0);
    const events = hookEventsOf(bytes);
    if (rebind.from === noDestinationHold || events.length === 0) {
      lost += sizeBefore - cursor; // no previous destination to hold them for: never sent to this one
    } else {
      const { enqueuePendingOwner } = await import('@/agents/core/evidence/owner-pending.js');
      const { owner_hash: _owner, ...fields } = rebind.fields;
      const firstAt = Math.min(status.holds?.session?.since ?? now, now);
      const held = await enqueuePendingOwner({
        fp: rebind.from,
        agentName: rebind.agentName,
        api_identity: typeof fields.api_identity === 'string' ? fields.api_identity : '',
        session_id: sessionId,
        fields: { ...(fields as unknown as PendingFields), session_id: sessionId },
        events,
      }, firstAt);
      if (!held) throw new Error('rebind hold failed');
    }
    status.cursors.hooks = sizeBefore;
  }
  if (status.carriedAge?.hooks) {
    delete status.carriedAge.hooks;
    if (Object.keys(status.carriedAge).length === 0) delete status.carriedAge;
  }
  lost += (await discardBacklogLocked(sessionId, status, [...OTEL_STREAMS, ...OTEL_JSON_STREAMS])).bytes;
  if (lost > 0) status.lastLoss = { reason: 'stamp_invalid', at: now, bytes: lost };
  if (status.holds?.session?.reason === 'stamp_invalid') clearHold(status, 'session');
  const project = projectNames.find((name) => name.trim() !== '');
  if (project) status.project = project;
  else delete status.project;
  delete status.projectSeal;
  status.projectScanned = true; // the earlier project's lines are behind the cursor: never scanned as this session's
  status.rebound = rebind.from;
  logger.info('[otlp-spool] session rebound to a moved destination', ...sanitizeLogArgs({ sessionId, lostBytes: lost }));
}
