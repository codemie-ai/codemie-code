/**
 * The project mode's per-session lines: every session the queue still holds — the spool root, every destination segment
 * and the owner-pending queue, keyed by session id — with its project, environment, last delivery and state, and their
 * text rendering. Reporting only: reads files, writes nothing.
 */
import { logger } from '@/utils/logger.js';
import { sanitizeDisplayText } from '@/utils/project-binding.js';
import { renderHint } from '@/utils/hint.js';
import { currentEvidenceIdentity } from '@/agents/core/evidence/hook-identity.js';
import { fpDirName, listPendingOwnerEntries, type PendingOwnerEntry } from '@/agents/core/evidence/owner-pending.js';
import { readRecord, recordKey } from '@/agents/core/evidence/record-store.js';
import { stopReason } from '@/agents/core/evidence/stop-marker.js';
import { sessionDeliveryFacts, type SessionDeliveryFacts } from '@/providers/plugins/sso/proxy/plugins/otlp-spool/delivery-summary.js';
import { readSessionDestination } from '@/providers/plugins/sso/proxy/plugins/otlp-spool/session-destination.js';
import { listSessionIds, listSpoolSegments, withSpoolSegment } from '@/providers/plugins/sso/proxy/plugins/otlp-spool/spool-paths.js';
import { NO_DESTINATION_HOLD, spoolSegment } from '@/cli/commands/shared/analytics-collection/destination.js';
import { readStoredDestination, type StoredDestination } from '@/cli/commands/shared/analytics-collection/stored-destination.js';
import { isOlderDaemon, readDaemonStatus } from './daemon-manager.js';
import { sessionState, type SessionFacts, type SessionLine, type SessionReport, type SessionStateId } from './session-state.js';

/** Text output prints at most this many session lines, then how many more there are. */
export const SESSION_LINE_LIMIT = 50;

const STATE_TEXT: Record<SessionStateId, string> = {
  waiting_login: 'Waiting for login',
  waiting_consent: 'Waiting for consent',
  rejected: 'Rejected by backend',
  not_sent: 'Not sent yet',
};

const WAITING: ReadonlySet<SessionLine['state']> = new Set(['waiting_login', 'waiting_consent']);

/** A spool session with unsent bytes and where it lies: the spool root (`segment` undefined) or a destination segment. */
interface SpoolSession {
  facts: SessionDeliveryFacts;
  segment?: string;
}

type Identity = { api_identity: string; owner_hash: string };

/** The delivery facts of each listed session of the current segment that still has unsent bytes. */
async function spoolSessionsHere(segment: string | undefined, into: Map<string, SpoolSession>): Promise<void> {
  for (const id of (await listSessionIds()).sort()) {
    if (into.has(id)) continue;
    try {
      const facts = await sessionDeliveryFacts(id);
      // The queue still holds a session while it has unsent bytes: every flag of the delivery summary is gated on it.
      if (facts.unsentBytes > 0) into.set(id, { facts, ...(segment !== undefined && { segment }) });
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

async function olderDaemonRunning(): Promise<boolean> {
  try {
    const { running, state } = await readDaemonStatus();
    return Boolean(running && state && (await isOlderDaemon(state)));
  } catch {
    return false;
  }
}

function bindingOf(entry: { binding: string }, storedSegment: string | undefined): NonNullable<SessionFacts['pending']>['binding'] {
  if (entry.binding === fpDirName(NO_DESTINATION_HOLD)) return 'no_destination';
  if (storedSegment !== undefined && entry.binding === fpDirName(storedSegment)) return 'stored_segment';
  return 'other';
}

const named = (value: string | undefined): string | undefined => (value !== undefined && value.trim() ? value : undefined);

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
}

async function lineOf(input: LineInputs): Promise<{ line: SessionLine; doctorDetail?: string }> {
  const { id, spool, pending, stored, storedSegment, identity } = input;
  const facts = spool?.facts;
  const record = await readSessionDestination(id);
  const key = identity ? recordKey(identity.api_identity, identity.owner_hash, id) : undefined;
  const stopCode = facts?.holdReason === 'publication_stopped' && key ? await stopReason(key).catch(() => undefined) : undefined;
  const project =
    named(record?.project) ?? named(facts?.project) ?? (await evidenceProject(key)) ?? named(pending?.fields.project) ?? null;

  const atRoot = spool !== undefined && spool.segment === undefined;
  let environment: string | null = record?.environmentUrl ?? null;
  let environmentIsCurrent = false;
  if (!environment && stored) {
    if (atRoot) {
      environment = stored.environmentUrl;
      environmentIsCurrent = true;
    } else if (pending || (spool?.segment !== undefined && spool.segment === storedSegment)) {
      environment = stored.environmentUrl;
    }
  }

  const verdict = sessionState({
    ...(pending && { pending: { binding: bindingOf(pending, storedSegment) } }),
    ...(facts?.holdReason && { holdReason: facts.holdReason }),
    ...(stopCode !== undefined && { stopCode }),
    ...(facts?.endingDiscardReason !== undefined && { endingDiscardReason: facts.endingDiscardReason }),
    ...(facts?.failure && { failure: facts.failure }),
    hasUnsent: (facts?.unsentBytes ?? 0) > 0,
    project,
    ...(stored && { storedLoginUrl: stored.loginUrl }),
  });
  const lastDeliveryAt = !input.olderDaemon && facts?.lastDeliveryAt !== undefined ? new Date(facts.lastDeliveryAt).toISOString() : null;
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
  };
  return { line, ...(verdict.doctorDetail !== undefined && { doctorDetail: verdict.doctorDetail }) };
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
  const [identity, olderDaemon, spool, entries] = await Promise.all([
    currentEvidenceIdentity().catch(() => null),
    olderDaemonRunning(),
    spoolSessions(),
    listPendingOwnerEntries(),
  ]);
  const pending = new Map<string, PendingOwnerEntry & { binding: string }>();
  for (const entry of entries) if (!pending.has(entry.session_id)) pending.set(entry.session_id, entry);

  const lines: SessionLine[] = [];
  const doctorDetails: Record<string, string> = {};
  for (const id of new Set([...pending.keys(), ...spool.keys()])) {
    const { line, doctorDetail } = await lineOf({ id, spool: spool.get(id), pending: pending.get(id), stored, storedSegment, identity, olderDaemon });
    lines.push(line);
    if (doctorDetail !== undefined) doctorDetails[id] = doctorDetail;
  }
  lines.sort(byWaitingThenId);
  return { lines, olderDaemon, ...(Object.keys(doctorDetails).length > 0 && { doctorDetails }) };
}

/**
 * The project mode's session lines: the spool root, every destination segment and the owner-pending queue, keyed by
 * session id (a session in both the queue and the spool is one line with the queue's state), waiting sessions first.
 * While the running daemon is older than the CLI, `olderDaemon` is set and no line carries a last delivery. Never
 * rejects: an empty list on failure.
 */
export async function projectSessionLines(): Promise<SessionReport> {
  try {
    return await collect();
  } catch (error) {
    logger.debug(`[session-lines] unavailable: ${error instanceof Error ? error.message : String(error)}`);
    return { lines: [], olderDaemon: false };
  }
}

function lastDeliveryText(line: SessionLine, olderDaemon: boolean): string {
  if (olderDaemon) return 'last delivery unknown (codemie proxy restart)';
  return line.lastDeliveryAt ? `last delivery ${line.lastDeliveryAt}` : 'no delivery recorded';
}

function stateText(line: SessionLine, doctorDetail: string | undefined): string {
  let text = line.state ? STATE_TEXT[line.state] : 'no state';
  if (line.state === 'rejected' && line.reason) text += ` (${sanitizeDisplayText(line.reason)})`;
  text = line.command ? renderHint({ reason: text, command: sanitizeDisplayText(line.command) }) : text;
  return doctorDetail ? `${text} (${sanitizeDisplayText(doctorDetail)})` : text;
}

function renderLine(line: SessionLine, report: SessionReport, doctor: boolean): string {
  const id = sanitizeDisplayText(line.id);
  if (line.mode === 'local') {
    return `${id} · ${line.movedAt ? `local folder, moved ${sanitizeDisplayText(line.movedAt)}` : 'local folder, not moved yet'}`;
  }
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
