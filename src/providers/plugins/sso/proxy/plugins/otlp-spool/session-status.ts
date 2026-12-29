import { readFile, stat } from 'node:fs/promises';
import { writeJsonFileAtomic } from '@/utils/atomic-write.js';
import { OTEL_JSON_STREAMS, OTEL_STREAMS, SPOOL_STREAMS, statusFile, streamFile, type SpoolStream } from './spool-paths.js';
import { applyReductionMarker, ensureReductionMarker } from './reduction-marker.js';
import { withSessionLock } from './session-lock.js';
import { STOP_REASONS, type StopReason } from '@/agents/core/evidence/stop-marker.js';
import {
  DELIVERY_LOSS_REASONS,
  HOLD_REASONS,
  isSendableProjectName,
  LOSS_REASONS,
  MAX_CONFLICT_NAMES,
  parseProjectSeal,
  type DeliveryLossReason,
  type Hold,
  type HoldReason,
  type LossReason,
} from './session-project.js';

/** Byte offsets that have been acknowledged by the backend, per stream. */
export type SessionCursors = Record<SpoolStream, number>;

/**
 * The hooks prefix `[0, hooksEnd)` was written while the session was bound to `project`.
 * Set once, in the status write that records the conflict; read back only through
 * `parseProjectSeal`, which fails closed.
 */
export interface ProjectSeal {
  v: 1;
  project: string;
  hooksEnd: number;
}

/** Daemon-side producer evidence supplied before appending events; independent of the producing client. */
export interface ProducerAttribution {
  project: string;
  projectSource: 'linked_folder' | 'profile';
  routedViaCodemie: true;
}

export interface SessionStatus {
  /** Optional producer metadata. Older statuses without it retain legacy forwarding behavior. */
  producerAttribution?: ProducerAttribution;
  /**
   * Delivery progress. A cursor is a byte offset into the corresponding spool
   * file and is only advanced after the backend acknowledges those bytes.
   */
  cursors: SessionCursors;
  /** Consecutive ticks a session has waited for its missing group (hooks-only or OTEL-only). */
  waitTicks: number;
  /**
   * Time when a successfully forwarded hooks batch contained `SessionEnd`.
   * Marks *normal completion*, not *delivery completion*: forwarding continues
   * for any bytes that are still pending or appended afterwards.
   */
  endedAt?: number;
  /**
   * The latest forwarded `SessionEnd` (`endedAt` keeps the first). A reopen that already worked is ended
   * again; bytes written after this time are the next resume's (see reopen-hold.ts).
   */
  lastEndedAt?: number;
  /**
   * When the backend last accepted a batch of this session's records, on any stream (hooks included): written in
   * the same status write that advances the cursor. A discard, a fully rejected answer or a cursor moved with no
   * request never set it.
   */
  lastDeliveryAt?: number;
  /**
   * Size of each OTEL spool file when that `SessionEnd` was forwarded: bytes before it belong to the run
   * that ended, bytes after it to a reopen. Lets the hold tell the reopen's startup records from records of
   * the earlier run that are still unsent.
   */
  endedSizes?: Partial<Record<SpoolStream, number>>;
  /**
   * When the proxy saw a reopened (resumed) session do real work, before any hook pass said so. Lets the
   * hold of the session's startup records stay released across a daemon restart (see reopen-hold.ts).
   */
  reopenWorkAt?: number;
  /** Project bound to the session: first usable name seen on a hook, original spelling, set once. */
  project?: string;
  /** Distinct project names seen once the session became ambiguous. Sticky: nothing is sent. */
  projectConflict?: string[];
  /** Only with `projectConflict` and a bound `project`: the hooks prefix that is still provably that project's. */
  projectSeal?: ProjectSeal;
  /**
   * Reduction decision bound to the session (EPMCDME-17748): a hook of the session stamped `analytics_reduction: true`.
   * Sticky, written beside `project` in the same critical section as the hook append. Absent = no hook asked for it.
   */
  reduction?: true;
  /** The on-disk hooks were scanned for a project (legacy recovery) or there was nothing to scan. */
  projectScanned?: true;
  /**
   * When an OTEL snapshot first found the reduction decision unbound (no hook scanned yet). Bounds that hold: past
   * `heldRetentionMs()` the decision is settled without a hook (`reductionSettled`).
   */
  unboundSince?: number;
  /** The reduction decision was settled without a hook after the unbound hold expired (see `reductionFieldLocked` in spool-io.ts). Sticky. */
  reductionSettled?: true;
  /**
   * The session's hooks were scanned for the reduction stamp without binding a project (local mode, EPMCDME-19108): a
   * hooks append that names no project decides reduction only. Sticky; absent `reduction` beside it means off.
   */
  reductionScanned?: true;
  /**
   * The unforwarded native tail of this reduced session holds nothing raw (`reduceUnforwardedNativeLocked`). Absent on a
   * reduced session, the tick rewrites the tail as it ends. An older CLI drops the field with its next status write, so what
   * it may have stored is checked again.
   */
  nativeTailReduced?: true;
  /**
   * Named holds. `session` blocks every stream (provenance: stamp_pending, stamp_invalid, ...); a
   * stream hold tracks a head-of-line proof hold of that stream only. `since` survives restarts.
   */
  holds?: Partial<Record<HoldScope, Hold>>;
  /**
   * The latest recorded local loss: a hold that reached the retention bound and dropped its backlog, or
   * the backlog of a session without a project (`no_project`) or of a conflicted one
   * (`project_conflict_discard`), each with the stream it names.
   */
  lastLoss?: { reason: LossReason; at: number; bytes: number; detail?: string; stream?: SpoolStream };
  /**
   * The latest hook-time stamp failure (no durable evidence record, nothing spooled). Its own single slot:
   * a stamp failure never overwrites `lastLoss` (a retention or delivery loss), and vice versa.
   */
  stampLoss?: StampLoss;
  /**
   * Unacknowledged delivery per stream: the first failure of the pending range starting at `cursor`
   * (backlog `[cursor, end)` as it was then). Valid only while the stream cursor still equals `cursor`.
   */
  delivery?: Partial<Record<SpoolStream, DeliveryFailure>>;
  /**
   * The latest final backend discard/rejection (e.g. `session_project_conflict`): acknowledged and
   * advanced, never an accepted send, so it stays visible here (AC18). Reason capped at 200 chars.
   */
  lastDiscard?: Discard;
  /**
   * The first discard that ended the session's publication (`endsSessionDiscard`). Sticky: a later benign discard
   * replaces `lastDiscard`, never this.
   */
  endingDiscard?: Discard;
  /** Provenance decided at the last tick: evidence request or today's legacy request. */
  sendMode?: 'evidence' | 'legacy';
  /** A hook line of this session carried the `evidence_v` envelope marker. Sticky. */
  evidenceMarked?: true;
  /**
   * Original first-failure age of bytes handed over from the owner-pending queue (one finite retention window that a
   * handover does not reset). Hooks byte ranges of the CURRENT file, ascending, always the head of the pending range;
   * each expires on its own clock (`expireCarriedAgeLocked`), whatever else holds or fails the session.
   */
  carriedAge?: Partial<Record<SpoolStream, AgeSegment[]>>;
  /** A required publication stop whose marker could not be written yet: nothing is sent while it is set (see stop-intent.ts). */
  stopIntent?: StopReason;
  /** Write-ahead checkpoint of a new-contract network attempt: set durably before the POST, cleared once its outcome is processed (see stop-intent.ts). */
  sendCheckpoint?: true;
  /** Destination markers the forwarder owes but could not write yet: the status is not swept while set (see destination-intent.ts). */
  destinationIntent?: DestinationIntent;
}

/** The record key (a hash, no identity text) and the destination markers still to write for it. */
export interface DestinationIntent {
  key: string;
  /** Tags of the accepted projects (`projectTag`) whose marker is owed. */
  accepted?: string[];
  ended?: true;
}

const RECORD_KEY_RE = /^[0-9a-f]{64}$/;
const PROJECT_TAG_RE = /^[0-9a-f]{16}$/;
const MAX_INTENT_TAGS = 16;

function parseDestinationIntent(raw: unknown): DestinationIntent | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const { key, accepted, ended } = raw as Record<string, unknown>;
  if (typeof key !== 'string' || !RECORD_KEY_RE.test(key)) return undefined;
  const tags = Array.isArray(accepted)
    ? accepted.filter((t): t is string => typeof t === 'string' && PROJECT_TAG_RE.test(t)).slice(0, MAX_INTENT_TAGS)
    : [];
  if (tags.length === 0 && ended !== true) return undefined;
  return { key, ...(tags.length > 0 && { accepted: tags }), ...(ended === true && { ended: true }) };
}

export interface AgeSegment {
  start: number;
  end: number;
  since: number;
}

export const MAX_AGE_SEGMENTS = 64;

/**
 * True when every pending hooks byte `[cursor, size)` belongs to a carried segment (or nothing is pending). Handed-over bytes
 * are only ever appended in that state, so they stay the head run of the pending range and expire on their own clock.
 */
export function pendingIsCarriedOnly(status: SessionStatus, size: number): boolean {
  let pos = status.cursors.hooks;
  for (const seg of [...(status.carriedAge?.hooks ?? [])].sort((x, y) => x.start - y.start)) {
    if (seg.end <= pos) continue;
    if (seg.start > pos) break;
    pos = seg.end;
  }
  return pos >= size;
}

function parseCarriedAge(raw: unknown): SessionStatus['carriedAge'] {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const out: Partial<Record<SpoolStream, AgeSegment[]>> = {};
  for (const stream of SPOOL_STREAMS) {
    const list = (raw as Record<string, unknown>)[stream];
    if (!Array.isArray(list)) continue;
    const segs = list
      .map((s) => ({ start: toOffset(s?.start), end: toOffset(s?.end), since: toOffset(s?.since) }))
      .filter((s) => s.since > 0 && s.end > s.start)
      .slice(0, MAX_AGE_SEGMENTS);
    if (segs.length > 0) out[stream] = segs;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export interface DeliveryFailure {
  reason: DeliveryLossReason;
  /** Backend/transport cause (capped), e.g. `http_413` or `default_project_unavailable`; never a body. */
  detail?: string;
  /** First failure of this range; kept across reason changes and restarts, so the retention bound is total. */
  since: number;
  cursor: number;
  end: number;
  attempts: number;
  /** No request for this stream before this time (bounded backoff). */
  nextAt: number;
}

/** `reason` is a bounded snake_case token from the hook (the stamp failure kind), else `stamp_invalid`. */
export interface StampLoss {
  reason: string;
  at: number;
  events: number;
}

export const MAX_STAMP_REASON = 40;
const STAMP_REASON = /^[a-z][a-z0-9_]*$/;

export function stampReasonToken(reason: unknown): string {
  return typeof reason === 'string' && reason.length <= MAX_STAMP_REASON && STAMP_REASON.test(reason) ? reason : 'stamp_invalid';
}

function parseStampLoss(raw: unknown): StampLoss | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const { reason, at, events } = raw as Record<string, unknown>;
  if (toOffset(at) === 0) return undefined;
  return { reason: stampReasonToken(reason), at: toOffset(at), events: Math.max(1, toOffset(events)) };
}

export interface Discard {
  reason: string;
  stream: SpoolStream;
  bytes: number;
  at: number;
}

export type HoldScope = 'session' | SpoolStream;
const HOLD_SCOPES: readonly HoldScope[] = ['session', ...SPOOL_STREAMS];

function parseHolds(raw: unknown): SessionStatus['holds'] {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const holds: Partial<Record<HoldScope, Hold>> = {};
  for (const scope of HOLD_SCOPES) {
    const hold = (raw as Record<string, unknown>)[scope] as Record<string, unknown> | undefined;
    const since = toOffset(hold?.['since']);
    if (since > 0 && (HOLD_REASONS as readonly unknown[]).includes(hold?.['reason'])) {
      holds[scope] = { reason: hold!['reason'] as HoldReason, since };
    }
  }
  return Object.keys(holds).length > 0 ? holds : undefined;
}

function parseLoss(raw: unknown): SessionStatus['lastLoss'] {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const { reason, at, bytes } = raw as Record<string, unknown>;
  if (!(LOSS_REASONS as readonly unknown[]).includes(reason) || toOffset(at) === 0) return undefined;
  const { detail, stream } = raw as Record<string, unknown>;
  return {
    reason: reason as LossReason,
    at: toOffset(at),
    bytes: toOffset(bytes),
    ...(typeof detail === 'string' && detail ? { detail: detail.slice(0, MAX_DETAIL) } : {}),
    ...((SPOOL_STREAMS as readonly unknown[]).includes(stream) ? { stream: stream as SpoolStream } : {}),
  };
}

const MAX_DETAIL = 200;

function parseDelivery(raw: unknown): SessionStatus['delivery'] {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const out: Partial<Record<SpoolStream, DeliveryFailure>> = {};
  for (const stream of SPOOL_STREAMS) {
    const rec = (raw as Record<string, unknown>)[stream] as Record<string, unknown> | undefined;
    const since = toOffset(rec?.['since']);
    const end = toOffset(rec?.['end']);
    const cursor = toOffset(rec?.['cursor']);
    if (since === 0 || end <= cursor || !(DELIVERY_LOSS_REASONS as readonly unknown[]).includes(rec?.['reason'])) continue;
    const detail = rec!['detail'];
    out[stream] = {
      reason: rec!['reason'] as DeliveryLossReason,
      ...(typeof detail === 'string' && detail ? { detail: detail.slice(0, MAX_DETAIL) } : {}),
      since,
      cursor,
      end,
      attempts: Math.max(1, toOffset(rec!['attempts'])),
      nextAt: toOffset(rec!['nextAt']),
    };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * A discard that ends the session's publication: the backend's project conflict, or any discard of the hooks stream
 * (a final 422 refusal or a 2xx with `accepted: 0`). A rejected legacy OTEL JSON batch (`payload_rejected`) or an OTLP
 * partial rejection drops that batch only.
 */
export function endsSessionDiscard(discard: Pick<Discard, 'reason' | 'stream'>): boolean {
  return discard.reason === 'session_project_conflict' || (discard.stream === 'hooks' && discard.reason !== 'payload_rejected');
}

function parseDiscard(raw: unknown): Discard | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const { reason, stream, bytes, at } = raw as Record<string, unknown>;
  if (typeof reason !== 'string' || !reason || !(SPOOL_STREAMS as readonly unknown[]).includes(stream)) return undefined;
  if (toOffset(at) === 0) return undefined;
  return { reason: reason.slice(0, 200), stream: stream as SpoolStream, bytes: toOffset(bytes), at: toOffset(at) };
}

export function createStatus(): SessionStatus {
  return {
    cursors: { hooks: 0, logs: 0, metrics: 0, traces: 0, logsJson: 0, metricsJson: 0, tracesJson: 0 },
    waitTicks: 0,
  };
}

function toOffset(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/**
 * Coerce whatever is on disk into a well-formed status. Unknown fields (e.g.
 * the removed `*Written` flags, flat cursors, `forwarded`) are dropped.
 */
function normalizeStatus(raw: unknown): SessionStatus {
  const status = createStatus();
  if (typeof raw !== 'object' || raw === null) {
    return status;
  }

  const source = raw as Record<string, unknown>;
  const attribution = source['producerAttribution'];
  if (attribution && typeof attribution === 'object') {
    const value = attribution as Record<string, unknown>;
    if (typeof value['project'] === 'string' && value['project'].length > 0
      && (value['projectSource'] === 'linked_folder' || value['projectSource'] === 'profile')
      && value['routedViaCodemie'] === true) {
      status.producerAttribution = { project: value['project'], projectSource: value['projectSource'], routedViaCodemie: true };
    }
  }
  const cursors = (source['cursors'] ?? {}) as Record<string, unknown>;
  for (const stream of SPOOL_STREAMS) {
    status.cursors[stream] = toOffset(cursors[stream]);
  }
  status.waitTicks = toOffset(source['waitTicks']);
  const endedAt = toOffset(source['endedAt']);
  if (endedAt > 0) {
    status.endedAt = endedAt;
  }
  const lastEndedAt = toOffset(source['lastEndedAt']);
  if (lastEndedAt > 0) {
    status.lastEndedAt = lastEndedAt;
  }
  const lastDeliveryAt = toOffset(source['lastDeliveryAt']);
  if (lastDeliveryAt > 0) {
    status.lastDeliveryAt = lastDeliveryAt;
  }
  const endedSizes = source['endedSizes'];
  if (typeof endedSizes === 'object' && endedSizes !== null) {
    const sizes: Partial<Record<SpoolStream, number>> = {};
    for (const stream of SPOOL_STREAMS) {
      const size = toOffset((endedSizes as Record<string, unknown>)[stream]);
      if (stream !== 'hooks' && size > 0) sizes[stream] = size;
    }
    if (Object.keys(sizes).length > 0) status.endedSizes = sizes;
  }
  const reopenWorkAt = toOffset(source['reopenWorkAt']);
  if (reopenWorkAt > 0) {
    status.reopenWorkAt = reopenWorkAt;
  }
  const project = source['project'];
  if (typeof project === 'string' && isSendableProjectName(project)) {
    status.project = project;
  }
  if (source['reduction'] === true) {
    status.reduction = true;
  }
  const conflict = source['projectConflict'];
  if (Array.isArray(conflict) && conflict.length > 0 && conflict.every((n) => typeof n === 'string')) {
    status.projectConflict = (conflict as string[]).slice(0, MAX_CONFLICT_NAMES);
  }
  const seal = parseProjectSeal(source['projectSeal'], status.projectConflict);
  if (seal) {
    status.projectSeal = seal;
  }
  if (source['projectScanned'] === true) {
    status.projectScanned = true;
  }
  const unboundSince = toOffset(source['unboundSince']);
  if (unboundSince > 0) {
    status.unboundSince = unboundSince;
  }
  if (source['reductionSettled'] === true) {
    status.reductionSettled = true;
  }
  if (source['reductionScanned'] === true) {
    status.reductionScanned = true;
  }
  const holds = parseHolds(source['holds']);
  if (holds) status.holds = holds;
  const loss = parseLoss(source['lastLoss']);
  if (loss) status.lastLoss = loss;
  const stampLoss = parseStampLoss(source['stampLoss']);
  if (stampLoss) status.stampLoss = stampLoss;
  const delivery = parseDelivery(source['delivery']);
  if (delivery) status.delivery = delivery;
  const discard = parseDiscard(source['lastDiscard']);
  if (discard) status.lastDiscard = discard;
  const ending = parseDiscard(source['endingDiscard']);
  if (ending) status.endingDiscard = ending;
  if (source['sendMode'] === 'evidence' || source['sendMode'] === 'legacy') status.sendMode = source['sendMode'];
  if (source['evidenceMarked'] === true) status.evidenceMarked = true;
  if (source['nativeTailReduced'] === true) status.nativeTailReduced = true;
  if (source['sendCheckpoint'] === true) status.sendCheckpoint = true;
  const intent = parseDestinationIntent(source['destinationIntent']);
  if (intent) status.destinationIntent = intent;
  const carried = parseCarriedAge(source['carriedAge']);
  if (carried) status.carriedAge = carried;
  if (typeof source['stopIntent'] === 'string' && (STOP_REASONS as readonly string[]).includes(source['stopIntent'])) {
    status.stopIntent = source['stopIntent'] as StopReason;
  }

  return status;
}

/** Read and normalize a session status, or `null` when there is no status file. */
export async function readStatus(sessionId: string): Promise<SessionStatus | null> {
  let status: SessionStatus;
  try {
    const raw = await readFile(statusFile(sessionId), 'utf-8');
    status = normalizeStatus(JSON.parse(raw));
  } catch {
    return null;
  }
  return applyReductionMarker(sessionId, status);
}

/** Like `readStatus`, but keeps "no status file" apart from "a status file that could not be read or parsed". */
export async function readStatusState(
  sessionId: string
): Promise<{ kind: 'absent' } | { kind: 'ok'; status: SessionStatus } | { kind: 'unreadable' }> {
  let raw: string;
  try {
    raw = await readFile(statusFile(sessionId), 'utf-8');
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? { kind: 'absent' } : { kind: 'unreadable' };
  }
  try {
    return { kind: 'ok', status: await applyReductionMarker(sessionId, normalizeStatus(JSON.parse(raw))) };
  } catch {
    return { kind: 'unreadable' };
  }
}

export async function writeStatus(sessionId: string, status: SessionStatus): Promise<void> {
  // The marker goes first, so a crash between the two writes never leaves a reduced status without it; a failed first
  // attempt (the spool root may not exist yet) is retried once the status write has created it.
  const marked = !status.reduction || (await ensureReductionMarker(sessionId, true));
  // A failed update must retain the previous write-ahead checkpoint, not truncate it.
  await writeJsonFileAtomic(statusFile(sessionId), status, { directoryMode: 0o700 });
  if (!marked) await ensureReductionMarker(sessionId);
}

/**
 * Read-modify-write a status under the session lock.
 *
 * NOTE: the session lock is not reentrant — never call this while already
 * holding the lock for the same session.
 */
export async function updateStatus(
  sessionId: string,
  mutate: (status: SessionStatus) => void
): Promise<void> {
  await withSessionLock(sessionId, async () => {
    const status = await readStatus(sessionId);
    if (!status) return; // session was swept — nothing to acknowledge
    mutate(status);
    await writeStatus(sessionId, status);
  });
}

export async function markSessionEnded(sessionId: string): Promise<void> {
  // Sizes first, outside the lock: a stat must not hold it.
  const sizes: Partial<Record<SpoolStream, number>> = {};
  for (const stream of [...OTEL_STREAMS, ...OTEL_JSON_STREAMS]) {
    try {
      const { size } = await stat(streamFile(sessionId, stream));
      if (size > 0) sizes[stream] = size;
    } catch {
      // No file for this stream.
    }
  }
  await updateStatus(sessionId, (status) => {
    const now = Date.now();
    status.endedAt ??= now;
    status.lastEndedAt = now;
    if (Object.keys(sizes).length > 0) status.endedSizes = sizes;
    else delete status.endedSizes;
  });
}

/**
 * Advance an acknowledged cursor. Monotonic: never moves backwards. A final discard is recorded in the same write,
 * and so is `acceptedAt`, the time the backend accepted at least one record of the batch.
 */
export async function advanceCursor(
  sessionId: string,
  stream: SpoolStream,
  nextOffset: number,
  discard?: Discard,
  acceptedAt?: number
): Promise<void> {
  await updateStatus(sessionId, (status) => {
    status.cursors[stream] = Math.max(status.cursors[stream], nextOffset);
    if (acceptedAt !== undefined) status.lastDeliveryAt = acceptedAt;
    // A partial acknowledgement trims the failing range to what is still unacknowledged; its first-failure
    // time and `end` stay, so the old remainder keeps its deadline. Only reaching `end` ends the range.
    const failing = status.delivery?.[stream];
    if (failing && status.cursors[stream] > failing.cursor) {
      if (status.cursors[stream] >= failing.end) {
        delete status.delivery![stream];
        if (Object.keys(status.delivery!).length === 0) delete status.delivery;
      } else {
        failing.cursor = status.cursors[stream];
      }
    }
    if (discard) status.lastDiscard = { ...discard, reason: discard.reason.slice(0, 200) };
    if (discard && !status.endingDiscard && endsSessionDiscard(discard)) status.endingDiscard = status.lastDiscard;
  });
}

/**
 * Create a default status if the session has none.
 * Caller MUST already hold the session lock.
 */
export async function ensureStatusLocked(sessionId: string): Promise<void> {
  if (await readStatus(sessionId)) {
    return;
  }
  await writeStatus(sessionId, createStatus());
}

/** Lock-acquiring variant — never call while holding the session lock. */
export async function ensureStatus(sessionId: string): Promise<void> {
  await withSessionLock(sessionId, () => ensureStatusLocked(sessionId));
}
