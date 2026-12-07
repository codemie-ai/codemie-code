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

/**
 * A rebind as the hook sent it, with the agent whose batch carried it. Only the previous record's identity is taken from
 * the request: its fields are read from that record on disk, never from the body.
 */
export interface HookRebind {
  from: string;
  api_identity: string;
  owner_hash: string;
  agentName: string;
}

/** What the appending caller adds to a rebind: the bytes before this batch, the batch's projects and the clock. */
export interface RebindContext {
  sizeBefore: number;
  projectNames: string[];
  noDestinationHold: string;
  now?: number;
}

/** A destination spool segment (`spoolSegment`); anything else names no destination to hold for. */
const SEGMENT_RE = /^dest-[0-9a-f]{32}$/;
const OWNER_HASH_RE = /^[0-9a-f]{64}$/;

/**
 * The request's rebind when well-formed (a destination segment and the previous record's non-empty API identity and owner
 * hash), else undefined (the batch is spooled as any other).
 */
export function parseRebind(raw: unknown, agentName: string): HookRebind | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const { from, fields } = raw as Record<string, unknown>;
  if (typeof from !== 'string' || !SEGMENT_RE.test(from)) return undefined;
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return undefined;
  const { api_identity, owner_hash } = fields as Record<string, unknown>;
  if (typeof api_identity !== 'string' || api_identity.trim() === '') return undefined;
  if (typeof owner_hash !== 'string' || !OWNER_HASH_RE.test(owner_hash)) return undefined;
  return { from, api_identity, owner_hash, agentName };
}

/**
 * The fields of the session's previous record, read from the record store by the rebind's identity (the record's key binds
 * it to this session); undefined when no such record validates, so nothing is held under fields the daemon cannot verify.
 */
async function previousRecordFields(sessionId: string, rebind: HookRebind): Promise<PendingFields | undefined> {
  const { readRecord, recordKey } = await import('@/agents/core/evidence/record-store.js');
  const found = await readRecord(recordKey(rebind.api_identity, rebind.owner_hash, sessionId)).catch(() => undefined);
  if (found?.kind !== 'existing') return undefined;
  const { schema: _schema, created: _created, last_used: _lastUsed, owner_hash: _owner, ...fields } = found.record;
  return { ...fields, session_id: sessionId } as PendingFields;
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
 * writes the status). The pending hooks `[cursor, sizeBefore)` are held for `rebind.from` under the previous record's
 * fields as the record store holds them (or, with no known previous destination or no verifiable previous record,
 * recorded as a `stamp_invalid` loss); pending OTLP bytes are recorded as that loss too. The session's project becomes
 * the batch's. Throws when the hold cannot be written, so the hook retries and nothing changes.
 */
export async function rebindPendingLocked(
  sessionId: string,
  status: SessionStatus,
  rebind: HookRebind,
  ctx: RebindContext
): Promise<void> {
  if (status.rebound === rebind.from) return;
  const { sizeBefore, projectNames, noDestinationHold, now = Date.now() } = ctx;
  let lost = 0;
  const cursor = status.cursors.hooks;
  if (sizeBefore > cursor) {
    const bytes = (await readRange(sessionId, 'hooks', cursor, sizeBefore)) ?? Buffer.alloc(0);
    const events = hookEventsOf(bytes);
    const fields = rebind.from === noDestinationHold || events.length === 0 ? undefined : await previousRecordFields(sessionId, rebind);
    if (!fields) {
      lost += sizeBefore - cursor; // no previous destination (or record) to hold them for: never sent to this one
    } else {
      const { enqueuePendingOwner } = await import('@/agents/core/evidence/owner-pending.js');
      const firstAt = Math.min(status.holds?.session?.since ?? now, now);
      const held = await enqueuePendingOwner({
        fp: rebind.from,
        agentName: rebind.agentName,
        api_identity: rebind.api_identity,
        session_id: sessionId,
        fields,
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
