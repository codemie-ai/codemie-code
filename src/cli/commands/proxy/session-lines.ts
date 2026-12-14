/**
 * The project mode's per-session lines: every session the queue still holds — the spool root, every destination segment
 * and the owner-pending queue, keyed by session id — with its project, environment, last delivery and state, and their
 * text rendering. Reporting only: reads files, writes nothing.
 */
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import { sanitizeDisplayText } from '@/utils/project-binding.js';
import { renderHint } from '@/utils/hint.js';
import { currentEvidenceIdentity } from '@/agents/core/evidence/hook-identity.js';
import { fpDirName, listPendingOwnerEntries, type PendingOwnerEntry } from '@/agents/core/evidence/owner-pending.js';
import { readRecord, recordKey } from '@/agents/core/evidence/record-store.js';
import { stopReason } from '@/agents/core/evidence/stop-marker.js';
import { sessionDeliveryFacts, type SessionDeliveryFacts } from '@/providers/plugins/sso/proxy/plugins/otlp-spool/delivery-summary.js';
import { readSessionDestination } from '@/providers/plugins/sso/proxy/plugins/otlp-spool/session-destination.js';
import { listSessionIds, listSpoolSegments, withSpoolSegment } from '@/providers/plugins/sso/proxy/plugins/otlp-spool/spool-paths.js';
import { heldRetentionMs } from '@/providers/plugins/sso/proxy/plugins/otlp-spool/spool-config.js';
import { NO_DESTINATION_HOLD, isSpoolSegmentBinding, spoolSegment } from '@/cli/commands/shared/analytics-collection/destination.js';
import { readStoredDestination, type StoredDestination } from '@/cli/commands/shared/analytics-collection/stored-destination.js';
import { isOlderVersionDaemon, readDaemonStatus } from './daemon-manager.js';
import { isoTime, sessionState, type SessionFacts, type SessionLine, type SessionReport, type SessionStateId } from './session-state.js';

/** Text output prints at most this many session lines, then how many more there are. */
export const SESSION_LINE_LIMIT = 50;

const STATE_TEXT: Record<SessionStateId, string> = {
  waiting_login: 'Waiting for login',
  waiting_consent: 'Waiting for consent',
  rejected: 'Rejected by backend',
  not_sent: 'Not sent yet',
};

const WAITING: ReadonlySet<SessionLine['state']> = new Set(['waiting_login', 'waiting_consent']);

/** A spool session and where it lies: the spool root (`segment` undefined) or a destination segment. */
interface SpoolSession {
  facts: SessionDeliveryFacts;
  segment?: string;
}

type Identity = { api_identity: string; owner_hash: string };

/** The delivery facts of each session the current segment still holds, one with nothing unsent included. */
async function spoolSessionsHere(segment: string | undefined, into: Map<string, SpoolSession>): Promise<void> {
  for (const id of (await listSessionIds()).sort()) {
    if (into.has(id)) continue;
    try {
      into.set(id, { facts: await sessionDeliveryFacts(id), ...(segment !== undefined && { segment }) });
    } catch (error) {
      logger.debug(`[session-lines] session unreadable: ${error instanceof Error ? error.name : 'error'}`);
    }
  }
}

/** The root's sessions first, then every segment's, in name order; a session id seen once is kept. */
async function spoolSessions(): Promise<Map<string, SpoolSession>> {
  const sessions = new Map<string, SpoolSession>();
  await spoolSessionsHere(undefined, sessions);
  for (const segment of (await listSpoolSegments()).sort()) {
    await withSpoolSegment(segment, () => spoolSessionsHere(segment, sessions));
  }
  return sessions;
}

/** What the running daemon tells the session lines. */
interface DaemonFacts {
  /**
   * The daemon is of an older CLI version, whose delivery times this CLI does not read. By version only: a same-version
   * daemon without the consent protocol marker records deliveries as this CLI reads them.
   */
  olderDaemon: boolean;
  /** The held-retention window the daemon enforces; this shell's own setting when no running daemon reports one. */
  heldRetentionMs: number;
}

const reportedWindow = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0;

async function daemonFacts(): Promise<DaemonFacts> {
  try {
    const { running, state } = await readDaemonStatus();
    if (!running || !state) return { olderDaemon: false, heldRetentionMs: heldRetentionMs() };
    return {
      olderDaemon: await isOlderVersionDaemon(state),
      heldRetentionMs: reportedWindow(state.heldRetentionMs) ? state.heldRetentionMs : heldRetentionMs(),
    };
  } catch {
    return { olderDaemon: false, heldRetentionMs: heldRetentionMs() };
  }
}

function bindingOf(entry: { binding: string }, storedSegment: string | undefined): NonNullable<SessionFacts['pending']>['binding'] {
  if (entry.binding === fpDirName(NO_DESTINATION_HOLD)) return 'no_destination';
  if (storedSegment !== undefined && entry.binding === fpDirName(storedSegment)) return 'stored_segment';
  // Only with a readable stored destination: an unreadable one must not mislabel its own segment as an earlier one.
  if (storedSegment !== undefined && isSpoolSegmentBinding(entry.binding)) return 'earlier_destination';
  return 'other';
}

/** A name read from a file: a non-blank string, else nothing (a damaged file may carry any JSON value). */
const named = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value : undefined);

async function evidenceProject(key: string | undefined): Promise<string | undefined> {
  if (!key) return undefined;
  try {
    const read = await readRecord(key);
    return read && (read.kind === 'existing' || read.kind === 'created') ? named(read.record.project) : undefined;
  } catch {
    return undefined;
  }
}

interface LineInputs {
  id: string;
  spool?: SpoolSession;
  pending?: PendingOwnerEntry & { binding: string };
  stored?: StoredDestination;
  storedSegment?: string;
  identity: Identity | null;
  olderDaemon: boolean;
  heldRetentionMs: number;
}

async function lineOf(input: LineInputs): Promise<{ line: SessionLine; doctorDetail?: string }> {
  const { id, spool, pending, stored, storedSegment, identity } = input;
  const facts = spool?.facts;
  const record = await readSessionDestination(id);
  const key = identity ? recordKey(identity.api_identity, identity.owner_hash, id) : undefined;
  const stopCode = facts?.holdReason === 'publication_stopped' && key ? await stopReason(key).catch(() => undefined) : undefined;
  const project =
    named(record?.project) ?? named(facts?.project) ?? (await evidenceProject(key)) ?? named(pending?.fields.project) ?? null;

  const pendingBinding = pending ? bindingOf(pending, storedSegment) : undefined;
  const atRoot = spool !== undefined && spool.segment === undefined;
  let environment: string | null = record?.environmentUrl ?? null;
  let environmentIsCurrent = false;
  // An earlier destination's environment is unknown without a record: never borrow the current one, root data or not.
  const heldForEarlier = pendingBinding === 'earlier_destination';
  if (!environment && stored && !heldForEarlier) {
    if (atRoot) {
      environment = stored.environmentUrl;
      environmentIsCurrent = true;
    } else if (
      pendingBinding !== undefined ||
      (spool?.segment !== undefined && spool.segment === storedSegment)
    ) {
      environment = stored.environmentUrl;
    }
  }

  const verdict = sessionState({
    ...(pendingBinding !== undefined && { pending: { binding: pendingBinding } }),
    ...(facts?.holdReason && { holdReason: facts.holdReason }),
    ...(stopCode !== undefined && { stopCode }),
    ...(facts?.endingDiscardReason !== undefined && { endingDiscardReason: facts.endingDiscardReason }),
    ...(facts?.failure && { failure: facts.failure }),
    hasUnsent: (facts?.unsentBytes ?? 0) > 0,
    project,
    ...(stored && { storedLoginUrl: stored.loginUrl }),
    heldRetentionMs: input.heldRetentionMs,
  });
  const lastDeliveryAt = (!input.olderDaemon && facts?.lastDeliveryAt !== undefined ? isoTime(facts.lastDeliveryAt) : undefined) ?? null;
  const line: SessionLine = {
    id,
    mode: 'project',
    project,
    environment,
    ...(environmentIsCurrent && { environmentIsCurrent: true as const }),
    lastDeliveryAt,
    state: verdict.state,
    ...(verdict.reason !== undefined && { reason: verdict.reason }),
    ...(verdict.command !== undefined && { command: verdict.command }),
    ...(verdict.action !== undefined && { action: verdict.action }),
  };
  return { line, ...(verdict.doctorDetail !== undefined && { doctorDetail: verdict.doctorDetail }) };
}

const UNREADABLE = 'session_unreadable';

/** {@link lineOf}, never rejecting: a session whose files cannot be read keeps its line, as not sent with that reason. */
async function guardedLineOf(input: LineInputs): Promise<{ line: SessionLine; doctorDetail?: string }> {
  try {
    return await lineOf(input);
  } catch (error) {
    logger.debug('[session-lines] session unreadable', ...sanitizeLogArgs({ err: error instanceof Error ? error.message : String(error) }));
    return {
      line: { id: input.id, mode: 'project', project: null, environment: null, lastDeliveryAt: null, state: 'not_sent', reason: UNREADABLE },
      doctorDetail: UNREADABLE,
    };
  }
}

const groupOf = (line: SessionLine): number => (WAITING.has(line.state) ? 0 : 1);

/** Waiting sessions first, then the rest; by session id within a group. */
function byWaitingThenId(a: SessionLine, b: SessionLine): number {
  return groupOf(a) - groupOf(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

async function collect(): Promise<SessionReport> {
  const storedRead = await readStoredDestination();
  const stored = storedRead.kind === 'stored' ? storedRead.value : undefined;
  const storedSegment = stored ? spoolSegment(stored) : undefined;
  const [identity, daemon, spool, entries] = await Promise.all([
    currentEvidenceIdentity(null, { recordedProfile: true }).catch(() => null),
    daemonFacts(),
    spoolSessions(),
    listPendingOwnerEntries(),
  ]);
  const pending = new Map<string, PendingOwnerEntry & { binding: string }>();
  for (const entry of entries) if (!pending.has(entry.session_id)) pending.set(entry.session_id, entry);

  const lines: SessionLine[] = [];
  const doctorDetails: Record<string, string> = {};
  for (const id of new Set([...pending.keys(), ...spool.keys()])) {
    const { line, doctorDetail } = await guardedLineOf({ id, spool: spool.get(id), pending: pending.get(id), stored, storedSegment, identity, ...daemon });
    lines.push(line);
    if (doctorDetail !== undefined) doctorDetails[id] = doctorDetail;
  }
  lines.sort(byWaitingThenId);
  return { lines, olderDaemon: daemon.olderDaemon, ...(Object.keys(doctorDetails).length > 0 && { doctorDetails }) };
}

/**
 * The project mode's session lines: the spool root, every destination segment and the owner-pending queue, keyed by
 * session id (a session in both the queue and the spool is one line with the queue's state), waiting sessions first.
 * While the running daemon is older than the CLI, `olderDaemon` is set and no line carries a last delivery. Never
 * rejects: on failure an empty list marked `failed`, so a reader can tell it from nothing queued.
 */
export async function projectSessionLines(): Promise<SessionReport> {
  try {
    return await collect();
  } catch (error) {
    logger.debug('[session-lines] unavailable', ...sanitizeLogArgs({ err: error instanceof Error ? error.message : String(error) }));
    return { lines: [], olderDaemon: false, failed: true };
  }
}

function lastDeliveryText(line: SessionLine, olderDaemon: boolean): string {
  if (olderDaemon) return 'last delivery unknown (codemie proxy restart)';
  return line.lastDeliveryAt ? `last delivery ${line.lastDeliveryAt}` : 'no delivery recorded';
}

function stateText(line: SessionLine, doctorDetail: string | undefined): string {
  let text = line.state ? STATE_TEXT[line.state] : 'no state';
  if (line.state === 'rejected' && line.reason) text += ` (${sanitizeDisplayText(line.reason)})`;
  if (line.command) text = renderHint({ reason: text, command: sanitizeDisplayText(line.command) });
  else if (line.action) text = renderHint({ reason: text, action: sanitizeDisplayText(line.action) });
  return doctorDetail ? `${text} (${sanitizeDisplayText(doctorDetail)})` : text;
}

function renderLine(line: SessionLine, report: SessionReport, doctor: boolean): string {
  const id = sanitizeDisplayText(line.id);
  const environment = line.environment
    ? `${sanitizeDisplayText(line.environment)}${line.environmentIsCurrent ? ' (current destination)' : ''}`
    : 'unknown';
  return [
    id,
    line.project !== null ? sanitizeDisplayText(line.project) : 'unknown',
    environment,
    lastDeliveryText(line, report.olderDaemon),
    stateText(line, doctor ? report.doctorDetails?.[line.id] : undefined),
  ].join(' · ');
}

/**
 * The report as text lines: at most `limit` (50) session lines, then `… and N more`. The doctor-only details print with
 * `doctor: true` only.
 */
export function renderSessionLines(report: SessionReport, opts: { doctor: boolean; limit?: number }): string[] {
  const limit = opts.limit ?? SESSION_LINE_LIMIT;
  const out = report.lines.slice(0, limit).map((line) => renderLine(line, report, opts.doctor));
  const more = report.lines.length - limit;
  if (more > 0) out.push(`… and ${more} more`);
  return out;
}
