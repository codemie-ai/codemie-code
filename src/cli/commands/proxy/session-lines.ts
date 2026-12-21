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
import { codeMieUrlFromApiBase } from '@/providers/core/codemie-auth-helpers.js';
import { apiIdentity } from '@/agents/core/evidence/api-identity.js';
import { ConfigLoader } from '@/utils/config.js';
import { ProviderRegistry } from '@/providers/index.js';
import type { SessionAnalyticsDestination } from '@/providers/plugins/sso/proxy/proxy-types.js';
import { isoTime, sessionState, type PendingBinding, type SessionFacts, type SessionLine, type SessionReport, type SessionStateId } from './session-state.js';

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

/** The delivery facts of each session the current segment still holds (only `only`, when given), one with nothing unsent included. */
async function spoolSessionsHere(segment: string | undefined, into: Map<string, SpoolSession>, only?: string): Promise<void> {
  for (const id of (await listSessionIds()).sort()) {
    if (into.has(id) || (only !== undefined && id !== only)) continue;
    try {
      into.set(id, { facts: await sessionDeliveryFacts(id), ...(segment !== undefined && { segment }) });
    } catch (error) {
      logger.debug(`[session-lines] session unreadable: ${error instanceof Error ? error.name : 'error'}`);
    }
  }
}

/** The root's sessions first, then every segment's, in name order; a session id seen once is kept. */
async function spoolSessions(only?: string): Promise<Map<string, SpoolSession>> {
  const sessions = new Map<string, SpoolSession>();
  await spoolSessionsHere(undefined, sessions, only);
  for (const segment of (await listSpoolSegments()).sort()) {
    await withSpoolSegment(segment, () => spoolSessionsHere(segment, sessions, only));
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

/**
 * With `askDaemon` false the running daemon is not looked up at all (a single session's line reads local files only):
 * `olderDaemon` stays false and the window is this shell's own setting.
 */
async function daemonFacts(askDaemon: boolean): Promise<DaemonFacts> {
  if (!askDaemon) return { olderDaemon: false, heldRetentionMs: heldRetentionMs() };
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

type HeldEntry = PendingOwnerEntry & { binding: string };

function bindingOf(
  entry: { binding: string },
  storedSegment: string | undefined,
  record: SessionAnalyticsDestination | null
): PendingBinding {
  if (entry.binding === fpDirName(NO_DESTINATION_HOLD)) return 'no_destination';
  if (storedSegment !== undefined && entry.binding === fpDirName(storedSegment)) return 'stored_segment';
  // Only with a readable stored destination: an unreadable one must not mislabel its own segment as another one.
  if (storedSegment === undefined || !isSpoolSegmentBinding(entry.binding)) return 'other';
  // A proxy that holds a batch for its destination's owner records that destination for the session first: a segment
  // the record names is that destination's (a running launch's session proxy sends it once signed in as its owner).
  return record && entry.binding === fpDirName(spoolSegment(record)) ? 'other_destination' : 'earlier_destination';
}

/** Which binding a session with batches held under several shows: the one a step of the user releases first. */
const BINDING_RANK: Record<PendingBinding, number> = {
  stored_segment: 0,
  no_destination: 1,
  other: 2,
  other_destination: 3,
  earlier_destination: 4,
};

const recordsOwner = (entry: HeldEntry): boolean => named(entry.owner) !== undefined;

/**
 * The session's held entry to report, with its binding: the best-ranked of them; on a tie the first in queue order that
 * records its owner (a batch held before the owner was recorded does not hide a later one that names it), else the first.
 */
function reportedHold(
  entries: readonly HeldEntry[] | undefined,
  storedSegment: string | undefined,
  record: SessionAnalyticsDestination | null
): { entry: HeldEntry; binding: PendingBinding } | undefined {
  let best: { entry: HeldEntry; binding: PendingBinding } | undefined;
  for (const entry of entries ?? []) {
    const binding = bindingOf(entry, storedSegment, record);
    const better =
      !best ||
      BINDING_RANK[binding] < BINDING_RANK[best.binding] ||
      (BINDING_RANK[binding] === BINDING_RANK[best.binding] && !recordsOwner(best.entry) && recordsOwner(entry));
    if (better) best = { entry, binding };
  }
  return best;
}

/**
 * The login address of an environment's API address, for `codemie profile login --url`: the API address without its
 * `/code-assistant-api` part, so a deployment under a path (`https://host/team`) keeps it. None for an address that is
 * not a URL.
 */
function loginUrlOf(environmentUrl: string): string | undefined {
  const loginUrl = codeMieUrlFromApiBase(environmentUrl.trim());
  try {
    new URL(loginUrl);
    return loginUrl;
  } catch {
    return undefined;
  }
}

/** A name read from a file: a non-blank string, else nothing (a damaged file may carry any JSON value). */
const named = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value : undefined);

/** {@link named}, made safe to print: an account or profile read from a file reaches the terminal and `--json`. */
const displayName = (value: unknown): string | undefined => {
  const name = named(value);
  return name === undefined ? undefined : sanitizeDisplayText(name);
};

/** The login address of an API or login address, normalized for comparison; `undefined` for one that is not a URL. */
function loginIdentity(url: string): string | undefined {
  try {
    return apiIdentity(codeMieUrlFromApiBase(url.trim()));
  } catch {
    return undefined;
  }
}

/**
 * The entry's hook-time profile when `proxy connect --profile` run from this folder would reach the environment the
 * batch was held for: a profile this folder sees, SSO-backed (connect refuses any other), whose login address is that
 * environment's. `undefined` otherwise (a native session's active profile may be any profile), so no command guesses it.
 */
async function releaseProfile(entry: HeldEntry): Promise<string | undefined> {
  const name = named(entry.fields.profile);
  const held = loginIdentity(entry.api_identity);
  if (name === undefined || held === undefined) return undefined;
  try {
    const found = (await ConfigLoader.listProfiles(process.cwd())).find((p) => p.name === name)?.profile;
    if (!found || ProviderRegistry.getProvider(found.provider ?? '')?.authType !== 'sso') return undefined;
    const loginUrl = (found.codeMieUrl || found.baseUrl || '').trim();
    return loginUrl && loginIdentity(loginUrl) === held ? name : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What a held entry not bound to the stored destination records about whose it is: absent fields stay absent (entries
 * from before they existed). For `other_destination` the record naming the segment gives the owner when the entry has
 * none (the binding is that record's segment, so it is that record's owner). An `earlier_destination` batch also names
 * its environment, the profile that releases it (when one is checked) and the agent that held it.
 */
async function heldOwnerFacts(
  entry: HeldEntry,
  binding: PendingBinding,
  record: SessionAnalyticsDestination | null
): Promise<Pick<SessionFacts, 'heldOwner' | 'heldEnvironment' | 'heldProfile' | 'heldAgentName'>> {
  const heldOwner = displayName(entry.owner) ?? (binding === 'other_destination' ? displayName(record?.owner) : undefined);
  if (binding !== 'earlier_destination' || heldOwner === undefined) return heldOwner !== undefined ? { heldOwner } : {};
  const heldEnvironment = displayName(entry.api_identity);
  const profile = await releaseProfile(entry);
  // A profile whose display form differs from its name cannot be printed as a copyable argument: named in prose instead.
  const heldProfile = profile === undefined ? undefined : profile === sanitizeDisplayText(profile) ? profile : undefined;
  const heldAgentName = named(entry.agentName);
  return {
    heldOwner,
    ...(heldEnvironment !== undefined && { heldEnvironment }),
    ...(heldProfile !== undefined && { heldProfile }),
    ...(heldAgentName !== undefined && { heldAgentName }),
  };
}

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
  pending?: readonly HeldEntry[];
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
  const hold = reportedHold(pending, storedSegment, record);
  const project =
    named(record?.project) ?? named(facts?.project) ?? (await evidenceProject(key)) ?? named(hold?.entry.fields.project) ?? null;

  const pendingBinding = hold?.binding;
  const atRoot = spool !== undefined && spool.segment === undefined;
  let environment: string | null = record?.environmentUrl ?? null;
  let environmentIsCurrent = false;
  // An earlier destination's environment is unknown without a record: never borrow the current one, root data or not.
  const heldForEarlier = pendingBinding === 'earlier_destination' || pendingBinding === 'other_destination';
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

  const storedOwner = displayName(stored?.owner);
  const verdict = sessionState({
    ...(pendingBinding !== undefined && { pending: { binding: pendingBinding } }),
    ...(facts?.holdReason && { holdReason: facts.holdReason }),
    ...(stopCode !== undefined && { stopCode }),
    ...(facts?.endingDiscardReason !== undefined && { endingDiscardReason: facts.endingDiscardReason }),
    ...(facts?.failure && { failure: facts.failure }),
    hasUnsent: (facts?.unsentBytes ?? 0) > 0,
    project,
    ...(stored && { storedLoginUrl: stored.loginUrl }),
    ...(storedOwner !== undefined && { storedOwner }),
    ...(pendingBinding === 'other_destination' && record && { otherLoginUrl: loginUrlOf(record.environmentUrl) }),
    ...(hold && hold.binding !== 'stored_segment' && hold.binding !== 'no_destination' && (await heldOwnerFacts(hold.entry, hold.binding, record))),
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
    ...(verdict.owner !== undefined && { owner: verdict.owner }),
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

/**
 * The lines of every queued session or, with `only`, of that one session alone. With `only` the owner identity (the
 * evidence project and a publication stop's code) and the daemon version are not looked up: neither changes whether a
 * line waits, and the identity lookup may verify the owner over the network.
 */
async function collect(only?: string): Promise<SessionReport> {
  const storedRead = await readStoredDestination();
  const stored = storedRead.kind === 'stored' ? storedRead.value : undefined;
  const storedSegment = stored ? spoolSegment(stored) : undefined;
  const all = only === undefined;
  const [identity, daemon, spool, entries] = await Promise.all([
    all ? currentEvidenceIdentity(null, { recordedProfile: true }).catch(() => null) : null,
    daemonFacts(all),
    spoolSessions(only),
    listPendingOwnerEntries(),
  ]);
  // Every held entry of a session: one held under several bindings reports the one the user can release first.
  const pending = new Map<string, HeldEntry[]>();
  for (const entry of entries) {
    if (all || entry.session_id === only) pending.set(entry.session_id, [...(pending.get(entry.session_id) ?? []), entry]);
  }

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

/**
 * The line of one queued session (by the agent's session id, as the daemon keys it), built as
 * {@link projectSessionLines} builds it but without the owner lookup, so its `project` may be unknown; undefined when the
 * queue does not hold the session. Reporting only, local files only. Rejects when the queue cannot be read.
 */
export async function projectSessionLine(id: string): Promise<SessionLine | undefined> {
  return (await collect(id)).lines[0];
}

function lastDeliveryText(line: SessionLine, olderDaemon: boolean): string {
  if (olderDaemon) return 'last delivery unknown (codemie proxy restart)';
  return line.lastDeliveryAt ? `last delivery ${line.lastDeliveryAt}` : 'no delivery recorded';
}

function stateText(line: SessionLine, doctorDetail: string | undefined): string {
  let text = line.state ? STATE_TEXT[line.state] : 'no state';
  if (line.state === 'rejected' && line.reason) text += ` (${sanitizeDisplayText(line.reason)})`;
  if (line.command) {
    text = renderHint({ reason: text, command: sanitizeDisplayText(line.command) });
    // A command that needs a condition to work (another destination's sign-in) carries it as its action.
    if (line.action) text += ` (${sanitizeDisplayText(line.action)})`;
  } else if (line.action) text = renderHint({ reason: text, action: sanitizeDisplayText(line.action) });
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
