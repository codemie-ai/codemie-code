import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import { liveDelivery } from './delivery-state.js';
import { listSessionIdsStrict, SPOOL_STREAMS, type SpoolStream } from './spool-paths.js';
import { createStatus, readStatus, type DeliveryFailure, type SessionStatus } from './session-status.js';
import type { DeliveryLossReason, HoldReason } from './session-project.js';
import { readSpoolState, type SpoolState } from './spool-state.js';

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

/**
 * Session holds whose unsent bytes are not reported as "on hold": the status already names them on its own
 * (endpoint mismatch, classification stalls), or they are the short wait of a new session for its stamp, which
 * would flicker in the status of a healthy machine.
 */
const NOT_REPORTED_AS_HELD = new Set(['analytics_endpoint_mismatch', 'stamp_pending', ...CLASSIFICATION_STALL_REASONS]);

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
  /** Sum of unsent bytes across all sessions (`unsentBytesOf`). */
  pendingBytes: number;
  /**
   * The part of `pendingBytes` that belongs to sessions held as a whole (a hold on one stream does not count) for a
   * reason the status does not already name. Absent when there is none.
   */
  heldBytes?: number;
  /** `heldBytes` split by the session hold reason (the values sum to `heldBytes`). Absent when nothing is held. */
  heldByReason?: Record<string, number>;
  /** How many sessions make up `heldBytes`, by the same hold reasons. Absent when nothing is held. */
  heldSessions?: Record<string, number>;
  /** The spool could not be read completely, so `pendingBytes` may be too low. */
  incomplete?: boolean;
  /** A session with pending data is held because the analytics endpoint does not match the credential identity. */
  mismatchHeld: boolean;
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
   * The newest drop any session status records: a backend discard (`lastDiscard`, `local: false`) or a
   * local loss (`lastLoss`, `local: true`); `at` in epoch milliseconds. Absent when none records one.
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

/**
 * What is stored of a session and not sent: the bytes past the cursor of each stream, and the native telemetry held until
 * its reduction decision is known (`SpoolState.heldBytes`, not the summary's `heldBytes` of sessions on hold).
 */
function unsentBytesOf(spool: SpoolState): number {
  return SPOOL_STREAMS.reduce((sum, stream) => sum + Math.max(0, spool.streams[stream].size - spool.streams[stream].cursor), spool.heldBytes);
}

async function summarizeSession(sessionId: string): Promise<SpoolDeliverySummary> {
  const status = await readStatus(sessionId);
  const spool = await readSpoolState(sessionId, status ?? createStatus());
  const pendingBytes = unsentBytesOf(spool);
  if (!status) {
    return { pendingBytes, mismatchHeld: false, classificationStalled: false, organizationEncodingStalled: false };
  }

  const holdReason = status.holds?.session?.reason ?? '';
  const mismatchHeld = pendingBytes > 0 && holdReason === 'analytics_endpoint_mismatch';
  const classificationStalled = pendingBytes > 0 && CLASSIFICATION_STALL_REASONS.has(holdReason);
  const organizationEncodingStalled = pendingBytes > 0 && holdReason === ORGANIZATION_ENCODING_STALL_REASON;
  // A session held as a whole sends nothing, so its failure record is frozen (its retry time passes and never recurs);
  // its bytes still count as pending above. A hold on a single stream keeps its record: that stream is still retried.
  const live = status.holds?.session
    ? []
    : await Promise.all(SPOOL_STREAMS.map((stream) => liveDelivery(sessionId, status, stream)));
  const heldBytes = status.holds?.session && !NOT_REPORTED_AS_HELD.has(holdReason) ? pendingBytes : 0;
  const latestDrop = sessionDrop(status);
  const sendFailure = live.reduce<SendFailure | undefined>(
    (first, rec) => earlier(first, rec && { nextAt: rec.nextAt, ...(rec.detail ? { detail: rec.detail } : {}) }),
    undefined
  );
  return {
    pendingBytes,
    mismatchHeld,
    classificationStalled,
    organizationEncodingStalled,
    ...(heldBytes > 0 ? { heldBytes, heldByReason: { [holdReason]: heldBytes }, heldSessions: { [holdReason]: 1 } } : {}),
    ...(sendFailure ? { sendFailure } : {}),
    ...(latestDrop ? { latestDrop } : {}),
  };
}

/** Whether failure `a` stands before `b`: a backend rejection first, then the sooner retry. */
function failureBefore(a: DeliveryFailure, b: DeliveryFailure): boolean {
  const rejected = (f: DeliveryFailure): number => (f.reason === 'delivery_rejected' ? 0 : 1);
  return rejected(a) - rejected(b) < 0 || (rejected(a) === rejected(b) && a.nextAt < b.nextAt);
}

/** What one session's spool files and status say about its delivery (see {@link sessionDeliveryFacts}). */
export interface SessionDeliveryFacts {
  /** The session's unsent bytes (`unsentBytesOf`). */
  unsentBytes: number;
  /** The hold of the session as a whole. */
  holdReason?: HoldReason;
  /**
   * The live failure record the session's state is read from: a backend rejection before any other failure (the order
   * of the state table), then the one that retries first. Absent while the session is held as a whole (it is not retried).
   */
  failure?: { reason: DeliveryLossReason; detail?: string; nextAt: number };
  /** The reason of the discard that ended the session's publication. */
  endingDiscardReason?: string;
  /** The project bound to the session. */
  project?: string;
  /** When the backend last accepted a batch of the session (epoch ms). */
  lastDeliveryAt?: number;
}

/**
 * The delivery facts of one session of the current spool segment (`withSpoolSegment`), by the same rules as
 * {@link summarizeSpoolDelivery}. A session without a readable status answers its unsent bytes only. May throw on an
 * unreadable spool; callers guard.
 */
export async function sessionDeliveryFacts(sessionId: string): Promise<SessionDeliveryFacts> {
  const status = await readStatus(sessionId);
  const spool = await readSpoolState(sessionId, status ?? createStatus());
  const unsentBytes = unsentBytesOf(spool);
  if (!status) return { unsentBytes };
  const holdReason = status.holds?.session?.reason;
  const live = holdReason ? [] : await Promise.all(SPOOL_STREAMS.map((stream) => liveDelivery(sessionId, status, stream)));
  const failure = live.reduce<DeliveryFailure | undefined>((first, rec) => (rec && (!first || failureBefore(rec, first)) ? rec : first), undefined);
  return {
    unsentBytes,
    ...(holdReason && { holdReason }),
    ...(failure && { failure: { reason: failure.reason, ...(failure.detail && { detail: failure.detail }), nextAt: failure.nextAt } }),
    ...(status.endingDiscard && { endingDiscardReason: status.endingDiscard.reason }),
    ...(status.project !== undefined && { project: status.project }),
    ...(status.lastDeliveryAt !== undefined && { lastDeliveryAt: status.lastDeliveryAt }),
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
        for (const [reason, count] of Object.entries(s.heldSessions ?? {})) {
          summary.heldSessions = { ...summary.heldSessions, [reason]: (summary.heldSessions?.[reason] ?? 0) + count };
        }
        summary.mismatchHeld ||= s.mismatchHeld;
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
  return summary;
}
