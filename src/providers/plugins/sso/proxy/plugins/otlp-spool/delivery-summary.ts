import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import { liveDelivery } from './delivery-state.js';
import { readLastDrop } from './drop-ledger.js';
import { listSessionIdsStrict, SPOOL_STREAMS, type SpoolStream } from './spool-paths.js';
import { createStatus, readStatus, type SessionStatus } from './session-status.js';
import { readSpoolState } from './spool-state.js';

/** How many sessions are inspected at once (bounds open file handles on a large spool). */
const SESSION_CONCURRENCY = 16;

/**
 * Hold reasons that mean the session's local classification never completed. Deliberately
 * excludes `publication_stopped`, which means the backend answered and declined, not that
 * classification stalled.
 */
const CLASSIFICATION_STALL_REASONS = new Set(['publication_contract_unavailable', 'organization_encoding_unsupported']);

/**
 * The stall reason that outlives the publication contract: it persists until the backend advertises the
 * organization encoding, so a backend that already advertises the contract does not clear it.
 */
const ORGANIZATION_ENCODING_STALL_REASON = 'organization_encoding_unsupported';

/** How long a session may wait on `stamp_pending` before it counts as stuck rather than a new session's short wait. */
export const STAMP_PENDING_STALE_MS = 15 * 60_000;

/** The reason shown for a drop known only from `last-drop.json`, whose session status is already deleted. */
const RETENTION_DROP_REASON = 'retention_limit';

const STAMP_PENDING_REASON = 'stamp_pending';
const ENDPOINT_MISMATCH_REASON = 'analytics_endpoint_mismatch';

/**
 * Session holds whose unsent bytes are not reported as "on hold": the classification stalls, which the status names
 * on its own. A `stamp_pending` hold is reported only once it is stale (`STAMP_PENDING_STALE_MS`), so the short wait
 * of a new session for its stamp does not flicker in the status of a healthy machine.
 */
const NOT_REPORTED_AS_HELD = CLASSIFICATION_STALL_REASONS;

/** A session counted as held on a reason a restart under the right profile can release. */
export interface HeldSession {
  sessionId: string;
  reason: string;
  bytes: number;
}

/**
 * What the spool says about analytics delivery, aggregated over every session. Derived from
 * existing files only, and deliberately capability-free: the daemon's capability resolve (a
 * credential read, possibly an owner-verification network probe) and this spool scan touch
 * disjoint data, so the caller runs them in parallel and reads `classificationStalled` against
 * whichever capability it resolved — `'unknown'` means `classification_unreachable`, `'legacy'`
 * means `classification_unsupported` (see `delivery-health.ts`'s `collectDeliveryHealth`).
 *
 * Known limitation (shared with `mismatchHeld`, not introduced by `classificationStalled`): the
 * spool is one shared directory for the whole machine, and a session's own status file carries no
 * `api_identity`/`owner_hash` of its own (see `session-status.ts`) — there is nothing to scope this
 * roll-up to. Every flag here is read against whichever identity/capability is active right now.
 * A session still pending from a profile the user has since switched away from is judged by the
 * now-active profile's capability instead of its own, until it drains or is lost to retention.
 */
export interface SpoolDeliverySummary {
  /** Sum of unsent bytes (size - cursor) across all spool streams of all sessions. */
  pendingBytes: number;
  /**
   * The part of `pendingBytes` that belongs to sessions held as a whole (a hold on one stream does not count) for a
   * reason the status does not already name. Absent when there is none.
   */
  heldBytes?: number;
  /** `heldBytes` split by the session hold reason (the values sum to `heldBytes`). Absent when nothing is held. */
  heldByReason?: Record<string, number>;
  /** The earliest `since` (epoch ms) of the sessions counted in `heldByReason`, per reason. */
  heldSinceByReason?: Record<string, number>;
  /** Sessions counted as held on `analytics_endpoint_mismatch` or a stale `stamp_pending`; for the doctor's fix lookup. */
  heldSessions?: HeldSession[];
  /** The spool could not be read completely, so `pendingBytes` may be too low. */
  incomplete?: boolean;
  /** A session with pending data is held because the analytics endpoint does not match the credential identity. */
  mismatchHeld: boolean;
  /** A session with pending data has been held on `stamp_pending` for `STAMP_PENDING_STALE_MS` or more. */
  stampPendingStale: boolean;
  /**
   * The live delivery-failure record that retries first, across all streams of sessions that are not held; absent when
   * none fails. A held session is not retried (its forwarder never runs), so its old record is neither live nor a failure.
   */
  sendFailure?: SendFailure;
  /** A session with pending data is held on a reason that means its classification never completed (see spec AC1-AC3). */
  classificationStalled: boolean;
  /**
   * A session with pending data is held on `organization_encoding_unsupported` (implies `classificationStalled`). Unlike
   * a contract stall it does not clear once the backend advertises the publication contract, so the caller reads it
   * against the policy's advertised organization encodings instead.
   */
  organizationEncodingStalled: boolean;
  /**
   * The newest drop: a backend discard (`lastDiscard`, `local: false`) or a local loss (`lastLoss`, `local: true`)
   * from a session status, or the time of the last drop at the retention bound from `last-drop.json`
   * (`drop-ledger.ts`), which outlives the status; `at` in epoch milliseconds. Informational only. Absent when none.
   */
  latestDrop?: LatestDrop;
}

/** When the next delivery attempt is due (epoch milliseconds) and the error code of that failure. */
export interface SendFailure {
  nextAt: number;
  detail?: string;
}

export interface LatestDrop {
  reason: string;
  stream?: SpoolStream;
  at: number;
  local: boolean;
}

function newer(a: LatestDrop | undefined, b: LatestDrop | undefined): LatestDrop | undefined {
  if (!a) return b;
  if (!b) return a;
  return b.at > a.at ? b : a;
}

function earlier(a: SendFailure | undefined, b: SendFailure | undefined): SendFailure | undefined {
  if (!a) return b;
  if (!b) return a;
  return b.nextAt < a.nextAt ? b : a;
}

function sessionDrop(status: SessionStatus): LatestDrop | undefined {
  const { lastDiscard, lastLoss } = status;
  const discard: LatestDrop | undefined = lastDiscard
    ? { reason: lastDiscard.reason, stream: lastDiscard.stream, at: lastDiscard.at, local: false }
    : undefined;
  const loss: LatestDrop | undefined = lastLoss
    ? { reason: lastLoss.reason, ...(lastLoss.stream ? { stream: lastLoss.stream } : {}), at: lastLoss.at, local: true }
    : undefined;
  return newer(discard, loss);
}

async function summarizeSession(sessionId: string): Promise<SpoolDeliverySummary> {
  const status = await readStatus(sessionId);
  const spool = await readSpoolState(sessionId, status ?? createStatus());
  const pendingBytes = SPOOL_STREAMS.reduce((sum, stream) => {
    const { size, cursor } = spool.streams[stream];
    return sum + Math.max(0, size - cursor);
  }, 0);
  if (!status) {
    return { pendingBytes, mismatchHeld: false, stampPendingStale: false, classificationStalled: false, organizationEncodingStalled: false };
  }

  const holdReason = status.holds?.session?.reason ?? '';
  const mismatchHeld = pendingBytes > 0 && holdReason === ENDPOINT_MISMATCH_REASON;
  const holdSince = status.holds?.session?.since;
  const finiteSince = typeof holdSince === 'number' && Number.isFinite(holdSince) ? holdSince : undefined;
  const stampPendingStale =
    pendingBytes > 0 &&
    holdReason === STAMP_PENDING_REASON &&
    finiteSince !== undefined &&
    Date.now() - finiteSince >= STAMP_PENDING_STALE_MS;
  const classificationStalled = pendingBytes > 0 && CLASSIFICATION_STALL_REASONS.has(holdReason);
  const organizationEncodingStalled = pendingBytes > 0 && holdReason === ORGANIZATION_ENCODING_STALL_REASON;
  // A session held as a whole sends nothing, so its failure record is frozen (its retry time passes and never recurs);
  // its bytes still count as pending above. A hold on a single stream keeps its record: that stream is still retried.
  const live = status.holds?.session
    ? []
    : await Promise.all(SPOOL_STREAMS.map((stream) => liveDelivery(sessionId, status, stream)));
  const heldBytes =
    status.holds?.session && !NOT_REPORTED_AS_HELD.has(holdReason) && (holdReason !== STAMP_PENDING_REASON || stampPendingStale)
      ? pendingBytes
      : 0;
  const latestDrop = sessionDrop(status);
  const sendFailure = live.reduce<SendFailure | undefined>(
    (first, rec) => earlier(first, rec && { nextAt: rec.nextAt, ...(rec.detail ? { detail: rec.detail } : {}) }),
    undefined
  );
  return {
    pendingBytes,
    mismatchHeld,
    stampPendingStale,
    classificationStalled,
    organizationEncodingStalled,
    ...(heldBytes > 0 ? { heldBytes, heldByReason: { [holdReason]: heldBytes } } : {}),
    ...(heldBytes > 0 && finiteSince !== undefined ? { heldSinceByReason: { [holdReason]: finiteSince } } : {}),
    ...(heldBytes > 0 && (mismatchHeld || stampPendingStale) ? { heldSessions: [{ sessionId, reason: holdReason, bytes: heldBytes }] } : {}),
    ...(sendFailure ? { sendFailure } : {}),
    ...(latestDrop ? { latestDrop } : {}),
  };
}

/**
 * Read-only roll-up of the OTLP spool's delivery state, with the newest recorded drop. Never throws: an
 * unreadable spool yields the empty summary marked `incomplete`, and a session whose status is unreadable counts its stream
 * bytes as pending without flags or drop.
 * Takes no capability — see `SpoolDeliverySummary`'s docstring for why, and pair the result with the
 * caller's own capability resolve.
 */
export async function summarizeSpoolDelivery(): Promise<SpoolDeliverySummary> {
  const summary: SpoolDeliverySummary = {
    pendingBytes: 0,
    mismatchHeld: false,
    stampPendingStale: false,
    classificationStalled: false,
    organizationEncodingStalled: false,
  };
  try {
    const ids = await listSessionIdsStrict();
    for (let i = 0; i < ids.length; i += SESSION_CONCURRENCY) {
      const batch = await Promise.all(ids.slice(i, i + SESSION_CONCURRENCY).map((id) => summarizeSession(id)));
      for (const s of batch) {
        summary.pendingBytes += s.pendingBytes;
        if (s.heldBytes) summary.heldBytes = (summary.heldBytes ?? 0) + s.heldBytes;
        for (const [reason, bytes] of Object.entries(s.heldByReason ?? {})) {
          summary.heldByReason = { ...summary.heldByReason, [reason]: (summary.heldByReason?.[reason] ?? 0) + bytes };
        }
        for (const [reason, since] of Object.entries(s.heldSinceByReason ?? {})) {
          const known = summary.heldSinceByReason?.[reason];
          summary.heldSinceByReason = { ...summary.heldSinceByReason, [reason]: known === undefined ? since : Math.min(known, since) };
        }
        if (s.heldSessions) summary.heldSessions = [...(summary.heldSessions ?? []), ...s.heldSessions];
        summary.mismatchHeld ||= s.mismatchHeld;
        summary.stampPendingStale ||= s.stampPendingStale;
        const sendFailure = earlier(summary.sendFailure, s.sendFailure);
        if (sendFailure) summary.sendFailure = sendFailure;
        summary.classificationStalled ||= s.classificationStalled;
        summary.organizationEncodingStalled ||= s.organizationEncodingStalled;
        const latestDrop = newer(summary.latestDrop, s.latestDrop);
        if (latestDrop) summary.latestDrop = latestDrop;
      }
    }
  } catch (err) {
    summary.incomplete = true;
    logger.debug('[otlp-spool] delivery summary incomplete', ...sanitizeLogArgs({ err: err instanceof Error ? err.message : String(err) }));
  }
  // The status of a session names its own drop; this one only keeps the time once that status is deleted.
  const droppedAt = await readLastDrop();
  if (droppedAt !== undefined) summary.latestDrop = newer(summary.latestDrop, { reason: RETENTION_DROP_REASON, at: droppedAt, local: true });
  return summary;
}
