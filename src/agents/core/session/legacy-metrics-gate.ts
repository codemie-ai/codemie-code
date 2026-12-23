import { logger } from '@/utils/logger.js';
import { ProviderName } from '@/providers/core/types.js';
import { isSafeSessionId } from '@/agents/core/session-id.js';
import type { Session } from './types.js';

/*
 * EPMCDME-17054: the legacy `POST /v1/metrics` path of an `anthropic-subscription` session publishes only while
 * the work consent frozen at SessionStart still holds for the folder, the backend has accepted the session's
 * publication to that project through the new pipeline, and the new pipeline has not held or discarded it since.
 * Consent alone is not enough: the backend still accepts `POST /v1/metrics` for a project the user is not a member
 * of, so only its positive answer to the new pipeline (the destination-accepted marker) authorizes the legacy path. Every legacy sender asks `legacyMetricsVerdict` at send time. Fail closed throughout:
 * nothing is published unless every check passes.
 *
 * A final skip (LEGACY_GATE_SKIPS) is persisted as `legacyMetricsWithheld` by whichever sender meets it first (the
 * end metric also as `endMetricSkipped`); the session's deltas then count as delivered. A transient verdict sends
 * nothing and persists nothing, so delivery retries once it clears:
 * - `destination-pending`: a live hold of the new pipeline (a spool `holds` entry, or a stream whose delivery the
 *   backend holds, e.g. `project_unavailable`; acknowledgement clears it);
 * - `destination-unconfirmed`: the backend has not accepted the session's publication to this project yet (e.g. a short
 *   session that ended before the forwarder's first send, or one resumed under another project); the destination-accepted
 *   marker for the project (or its intent in the spool status, while
 *   the forwarder still owes the marker) clears it. A final discard of the new pipeline is kept as its own marker and
 *   checked first, so an earlier acceptance never outlives it;
 * - `verdict-unavailable`: the verdict could not be established for now (an unreadable consent store, marker or
 *   spool status, or any other error).
 * Reconciliation does not count an attempt withheld while the backend's answer is awaited (`destination-unconfirmed`,
 * `destination-pending`, see `awaitsDestination`) within the evidence record's retention.
 * A condition that can never clear is final: a missing or unsafe native session id (`session-unverifiable`; an
 * unsafe one is never used to build a spool or marker path).
 */

export type LegacyMetricsSkip = 'no-work-consent' | 'consent-revoked' | 'destination-held' | 'session-unverifiable';
export const LEGACY_GATE_SKIPS: readonly LegacyMetricsSkip[] = ['no-work-consent', 'consent-revoked', 'destination-held', 'session-unverifiable'];

export type LegacyMetricsPending = 'destination-pending' | 'destination-unconfirmed' | 'verdict-unavailable';

export type LegacyMetricsVerdict =
  | { publish: true }
  | { publish: false; reason: LegacyMetricsSkip }
  | { publish: false; reason: LegacyMetricsPending; transient: true };

/** Transient verdicts that wait for the backend's answer on the destination, not for local state to recover. */
export function awaitsDestination(verdict: LegacyMetricsVerdict): boolean {
  return !verdict.publish && (verdict.reason === 'destination-unconfirmed' || verdict.reason === 'destination-pending');
}

/** Whether an `endMetricSkipped` value is a gate skip (the session counts as delivered). */
export function isLegacyGateSkip(reason: string | undefined): boolean {
  return reason !== undefined && (LEGACY_GATE_SKIPS as readonly string[]).includes(reason);
}

/** Whether a final gate verdict withholds this record's metric deltas for good (they count as delivered). */
export function legacyMetricsWithheld(record: Pick<Session, 'endMetricSkipped' | 'legacyMetricsWithheld'>): boolean {
  return isLegacyGateSkip(record.legacyMetricsWithheld) || isLegacyGateSkip(record.endMetricSkipped);
}

export function isLegacyGatedProvider(provider: string | undefined): boolean {
  return provider === ProviderName.ANTHROPIC_SUBSCRIPTION;
}

/**
 * The project of the legacy /v1/metrics path: the analytics project frozen at start, else (an older record, a provider
 * without the gate) the launcher's. The gate's consent and destination checks and the metrics themselves all name it, so
 * the legacy path publishes only to the project the new pipeline's backend accepted.
 */
export function legacyMetricsProject(session: Pick<Session, 'project' | 'analyticsProject'> | null | undefined): string | undefined {
  return session?.analyticsProject?.trim() || session?.project;
}

/** Whether the legacy project is the proxy profile's analytics project, for which a folder consent gives a new session no consent. */
function legacyProjectFromProxy(session: Pick<Session, 'analyticsProject' | 'analyticsProjectOrigin'>): boolean {
  return session.analyticsProjectOrigin === 'proxy' && !!session.analyticsProject?.trim();
}

type FrozenConsent = Pick<Session, 'legacyMetricsConsent' | 'legacyMetricsConsentUnresolved'>;

/**
 * SessionStart: the consent entry for a gated provider with a project, signed in. When the store cannot be read,
 * `legacyMetricsConsentUnresolved` keeps the identity of this moment, so it is not mistaken for "no entry" and the
 * send-time lookup runs under the start's owner and backend. No identity (signed out) is no consent, as the new
 * pipeline treats it. Never throws.
 */
export async function freezeLegacyMetricsConsent(
  provider: string | undefined,
  project: string | undefined,
  cwd: string,
  proxyProject = false
): Promise<FrozenConsent> {
  if (!isLegacyGatedProvider(provider) || !project?.trim()) return {};
  try {
    const { currentEvidenceIdentity } = await import('@/agents/core/evidence/hook-identity.js');
    const identity = await currentEvidenceIdentity();
    if (!identity) return {};
    const { lookupConsent } = await import('@/agents/core/evidence/consent-store.js');
    const found = await lookupConsent({ ...identity, project, ...(proxyProject && { proxyProject }) }, cwd);
    if (found.kind === 'unknown') {
      return { legacyMetricsConsentUnresolved: { apiIdentity: identity.api_identity, ownerHash: identity.owner_hash } };
    }
    if (found.kind === 'none') return {};
    return { legacyMetricsConsent: { ref: found.ref, apiIdentity: identity.api_identity, ownerHash: identity.owner_hash } };
  } catch (error) {
    // Both lookups never throw: only a failed module load lands here, with no identity to look up under later
    logger.debug('[legacy-metrics-gate] Consent could not be resolved at start: no-work-consent', error instanceof Error ? error.name : 'unknown');
    return {};
  }
}

type GateInput = Pick<Session, 'provider' | 'project' | 'workingDirectory' | 'legacyMetricsConsent'> &
  Partial<Pick<Session, 'analyticsProject' | 'analyticsProjectOrigin' | 'legacyMetricsConsentUnresolved' | 'legacyMetricsWithheld' | 'startTime'>> & {
    correlation?: { agentSessionId?: string };
  };

type DestinationState = 'clear' | 'held' | 'unverifiable' | LegacyMetricsPending;

/**
 * Whether the backend accepted the session's publication (`clear`), the new pipeline stopped or discarded it for good
 * (`held`), or holds it or has no answer yet (pending). A stop, an end or a live hold wins over an earlier acceptance.
 */
async function destinationState(
  consent: NonNullable<Session['legacyMetricsConsent']>,
  nativeId: string | undefined,
  project: string
): Promise<DestinationState> {
  if (!nativeId || nativeId === 'unknown' || !isSafeSessionId(nativeId)) return 'unverifiable';
  const { projectTag, recordKey } = await import('@/agents/core/evidence/record-store.js');
  const key = recordKey(consent.apiIdentity, consent.ownerHash, nativeId);
  const { markerState } = await import('@/agents/core/evidence/stop-marker.js');
  // A notice marker is create-once and outlives the hold it announced: the live hold is read from the spool status
  const marker = await markerState(key);
  if (marker === 'stop') return 'held';
  if (marker === 'unknown') return 'verdict-unavailable';
  // The end outlives the swept status as its own marker: checked before anything that could read as an acceptance
  const { acceptedState, endedState } = await import('@/agents/core/evidence/accepted-marker.js');
  const ended = await endedState(key);
  if (ended === 'present') return 'held';
  if (ended === 'unknown') return 'verdict-unavailable';
  const { endsSessionDiscard, readStatusState } = await import('@/providers/plugins/sso/proxy/plugins/otlp-spool/session-status.js');
  const read = await readStatusState(nativeId);
  if (read.kind === 'unreadable') return 'verdict-unavailable';
  // An absent status is no answer by itself: never sent yet, or swept after delivery (the marker below tells which)
  let acceptedIntent = false;
  if (read.kind === 'ok') {
    const { status } = read;
    // A marker the forwarder still owes (destination-intent.ts) is that marker; another key's intent is not this session's answer
    const intent = status.destinationIntent?.key === key ? status.destinationIntent : undefined;
    // `lastDiscard` too: a status written before `endingDiscard` existed
    const discarded = status.endingDiscard ?? (status.lastDiscard && endsSessionDiscard(status.lastDiscard) ? status.lastDiscard : undefined);
    if (status.stopIntent !== undefined || discarded || intent?.ended) return 'held';
    const backendHold = Object.values(status.delivery ?? {}).some((failure) => failure?.reason === 'destination_hold');
    if (backendHold || Object.keys(status.holds ?? {}).length > 0) return 'destination-pending';
    // Only an acceptance of the project this send names: one for another project of the same session is no answer
    acceptedIntent = intent?.accepted?.includes(projectTag(project)) === true;
  }
  if (acceptedIntent) return 'clear';
  const accepted = await acceptedState(key, project);
  if (accepted === 'accepted') return 'clear';
  if (accepted === 'unknown') return 'verdict-unavailable';
  return 'destination-unconfirmed';
}

/**
 * The consent to check: the frozen one, else (start could not read the store) the entry looked up now under the
 * start's identity. An entry connected after the session started does not count: consent is never granted
 * retroactively. An entry from an older build carries no connect time and counts as connected before the start.
 */
async function consentToCheck(session: GateInput): Promise<NonNullable<Session['legacyMetricsConsent']> | LegacyMetricsVerdict> {
  if (session.legacyMetricsConsent) return session.legacyMetricsConsent;
  const identity = session.legacyMetricsConsentUnresolved;
  const project = legacyMetricsProject(session)?.trim();
  if (!identity || !project) return { publish: false, reason: 'no-work-consent' };
  const { lookupConsent } = await import('@/agents/core/evidence/consent-store.js');
  const found = await lookupConsent(
    { owner_hash: identity.ownerHash, api_identity: identity.apiIdentity, project, proxyProject: legacyProjectFromProxy(session) },
    session.workingDirectory
  );
  if (found.kind === 'unknown') return { publish: false, reason: 'verdict-unavailable', transient: true };
  if (found.kind === 'none') return { publish: false, reason: 'no-work-consent' };
  if (found.connectedAt !== undefined && (session.startTime === undefined || found.connectedAt > session.startTime)) {
    return { publish: false, reason: 'no-work-consent' };
  }
  return { ref: found.ref, apiIdentity: identity.apiIdentity, ownerHash: identity.ownerHash };
}

/** Send time. Never throws; any doubt => withhold, transiently unless the outcome is final. */
export async function legacyMetricsVerdict(session: GateInput): Promise<LegacyMetricsVerdict> {
  if (!isLegacyGatedProvider(session.provider)) return { publish: true };
  if (isLegacyGateSkip(session.legacyMetricsWithheld)) {
    return { publish: false, reason: session.legacyMetricsWithheld as LegacyMetricsSkip };
  }
  try {
    const consent = await consentToCheck(session);
    if ('publish' in consent) return consent;
    const { consentStatus } = await import('@/agents/core/evidence/consent-store.js');
    const scope = {
      owner_hash: consent.ownerHash,
      api_identity: consent.apiIdentity,
      project: legacyMetricsProject(session) ?? '',
      proxyProject: legacyProjectFromProxy(session),
    };
    const held = await consentStatus(consent.ref, scope, session.workingDirectory);
    if (held === 'revoked') return { publish: false, reason: 'consent-revoked' };
    if (held === 'unknown') return { publish: false, reason: 'verdict-unavailable', transient: true };
    const state = await destinationState(consent, session.correlation?.agentSessionId, scope.project);
    if (state === 'clear') return { publish: true };
    if (state === 'held') return { publish: false, reason: 'destination-held' };
    if (state === 'unverifiable') return { publish: false, reason: 'session-unverifiable' };
    return { publish: false, reason: state, transient: true };
  } catch (error) {
    logger.debug('[legacy-metrics-gate] Verdict could not be established: verdict-unavailable', error instanceof Error ? error.name : 'unknown');
    return { publish: false, reason: 'verdict-unavailable', transient: true };
  }
}

/** Persist a final verdict on the record (best effort), so every sender and the delivered checks honour it. */
export async function persistLegacyMetricsWithheld(sessionId: string, reason: LegacyMetricsSkip): Promise<void> {
  try {
    const { SessionStore } = await import('./SessionStore.js');
    const store = new SessionStore();
    const latest = await store.loadSession(sessionId);
    if (latest && latest.legacyMetricsWithheld === undefined) await store.saveSession({ ...latest, legacyMetricsWithheld: reason });
  } catch (error) {
    logger.debug('[legacy-metrics-gate] Final verdict could not be persisted', error instanceof Error ? error.name : 'unknown');
  }
}

const canonProject = (project: string | undefined): string => (project ?? '').trim().toLowerCase();

/**
 * Send time, before the verdict and the metrics: the project of the session's OTLP evidence record wins over the one
 * SessionStart froze. The two are resolved apart (the stamp may reuse a record older than the pin, as on a resume
 * after the pin expired or of a session started before the upgrade, and a failed proxy lookup leaves one side on the
 * fallback), while the gate waits for the acceptance the forwarder writes for the record's project. When they differ,
 * the record's project and origin replace the frozen ones, the consent is looked up again for it (an entry connected
 * after the session started never counts, unless it is the one frozen at start), and the change is persisted.
 * No record yet, no identity, or any error leaves the session as it is. Never throws.
 */
export async function alignLegacyMetricsProject<T extends Session>(session: T): Promise<T> {
  if (!isLegacyGatedProvider(session.provider)) return session;
  const nativeId = session.correlation?.agentSessionId;
  const identity = session.legacyMetricsConsent ?? session.legacyMetricsConsentUnresolved;
  if (!identity || !nativeId || nativeId === 'unknown' || !isSafeSessionId(nativeId)) return session;
  try {
    const { readRecord, recordKey, isProxyOrigin } = await import('@/agents/core/evidence/record-store.js');
    const found = await readRecord(recordKey(identity.apiIdentity, identity.ownerHash, nativeId));
    if (found?.kind !== 'existing' || !found.record.project?.trim()) return session;
    const project = found.record.project.trim();
    const fromProxy = isProxyOrigin(found.record);
    if (canonProject(project) === canonProject(legacyMetricsProject(session)) && fromProxy === legacyProjectFromProxy(session)) {
      return session;
    }
    const { lookupConsent } = await import('@/agents/core/evidence/consent-store.js');
    const consent = await lookupConsent(
      { owner_hash: identity.ownerHash, api_identity: identity.apiIdentity, project, proxyProject: fromProxy },
      session.workingDirectory
    );
    const owner = { apiIdentity: identity.apiIdentity, ownerHash: identity.ownerHash };
    // The entry frozen at start was in force then; any other one counts only if it was connected before the start
    const retroactive =
      consent.kind === 'found' &&
      consent.ref !== session.legacyMetricsConsent?.ref &&
      consent.connectedAt !== undefined &&
      consent.connectedAt > session.startTime;
    const frozen: FrozenConsent =
      consent.kind === 'unknown'
        ? { legacyMetricsConsentUnresolved: owner }
        : consent.kind === 'found' && !retroactive
          ? { legacyMetricsConsent: { ref: consent.ref, ...owner } }
          : {};
    const patch: Partial<Session> = {
      analyticsProject: project,
      analyticsProjectOrigin: fromProxy ? 'proxy' : undefined,
      legacyMetricsConsent: undefined,
      legacyMetricsConsentUnresolved: undefined,
      ...frozen,
    };
    logger.debug('[legacy-metrics-gate] Analytics project aligned with the evidence record');
    await persistPatch(session.sessionId, patch);
    return withPatch(session, patch);
  } catch (error) {
    logger.debug('[legacy-metrics-gate] Analytics project could not be aligned', error instanceof Error ? error.name : 'unknown');
    return session;
  }
}

/** Applies `patch` to the stored session (best effort): the next sender then starts from the aligned project. */
async function persistPatch(sessionId: string, patch: Partial<Session>): Promise<void> {
  try {
    const { SessionStore } = await import('./SessionStore.js');
    const store = new SessionStore();
    const latest = await store.loadSession(sessionId);
    if (latest) await store.saveSession(withPatch(latest, patch));
  } catch (error) {
    logger.debug('[legacy-metrics-gate] Aligned project could not be persisted', error instanceof Error ? error.name : 'unknown');
  }
}

/** The session with `patch` applied; a field set to undefined is removed, so the stored JSON never carries it. */
function withPatch<T extends Session>(session: T, patch: Partial<Session>): T {
  const next = { ...session, ...patch } as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch)) if (value === undefined) delete next[key];
  return next as unknown as T;
}
