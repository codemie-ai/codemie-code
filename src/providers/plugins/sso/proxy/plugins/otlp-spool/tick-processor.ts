import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import type { SSOAuth } from '../../../auth/index.js';
import { readRecord, recordKey } from '@/agents/core/evidence/record-store.js';
import { readRebind } from '@/agents/core/evidence/rebind-marker.js';
import { isStopped, writeNotice } from '@/agents/core/evidence/stop-marker.js';
import { hasScopeEvidence } from '@/agents/core/evidence/session-scope.js';
import { clearCheckpoint, holdsCheckpoint, owedStop, tryStop } from './stop-intent.js';
import { advertisesContract } from './policy-cache.js';
import { withSessionLock } from './session-lock.js';
import { readStatus, writeStatus, type SessionStatus } from './session-status.js';
import { acquireForwardLock } from './forward-lock.js';
import { OTEL_STREAMS, OTEL_JSON_STREAMS } from './spool-paths.js';
import { hasPendingData, hooksGroupPresent, readSpoolState, type SpoolState } from './spool-state.js';
import {
  applyProjectPolicyLocked,
  clearHold,
  forwarderIdentity,
  pendingHooksMarkedLocked,
  recordLossLocked,
} from './spool-io.js';
import { expireCarriedAgeLocked } from './delivery-state.js';
import { gateDecision } from './completeness-gate.js';
import { readHookRecordsLocked } from './copilot-usage-spool.js';
import { forwardSession } from './forwarder.js';
import { areCredentialsStale } from './auth-state.js';
import {
  applyProjectDecision,
  decideProject,
  evaluateSessionEvidence,
  holdOrLose,
  type SessionEvidenceDecision,
} from './session-project.js';
import type { PolicyState } from './policy-cache.js';
import { readVerdictState } from './verdict-store.js';
import { heldRetentionMs } from './spool-config.js';
import { isPreEpoch, readOrCreateEpoch, sessionBirthMs } from './epoch.js';
import { classifySession, resolveSessionEndpoint, sessionPolicyState, type AnalyticsEndpoint } from './classification.js';
import type { ClassResult } from '@/agents/core/evidence/classify.js';
import { publicationMode } from './publication-mode.js';
import { applyRefusals } from './consent-refusal.js';
import { answerKeyOf } from '@/agents/core/evidence/project-consent.js';
import { readStoredDestination } from '@/cli/commands/shared/analytics-collection/stored-destination.js';

type TickEvidenceDecision = SessionEvidenceDecision | { action: 'suppress' };

async function stickyPersonalOf(key: string): Promise<boolean> {
  const v = await readVerdictState(key);
  return v.state === 'unreadable' || (v.state === 'ok' && v.verdict.class === 'personal');
}

/**
 * Policy/capability for the forwarder's namespace, refreshed (bounded by the cache's backoff) before
 * the session lock is taken, so a slow backend never blocks spool appends. `undefined` = no identity.
 */
async function tickPolicyState(
  credentials: SSOAuth,
  endpoint: AnalyticsEndpoint,
  reprobe: boolean,
  sessionId: string
): Promise<PolicyState | undefined> {
  const id = endpoint.identity;
  if (!id) return undefined;
  const ns = { ...id, ...(endpoint.profile ? { profile: endpoint.profile } : {}) };
  // Only a new-contract session needs the backend to advertise the contract (bounded refresh when it does not).
  const found = await readRecord(recordKey(id.api_identity, id.owner_hash, sessionId));
  const needContract = (found?.kind === 'existing' || found?.kind === 'created') && found.record.funding_route !== undefined;
  return sessionPolicyState(ns, endpoint.baseUrl, credentials, undefined, reprobe, needContract);
}

/**
 * Gather the provenance inputs (marker, record at the forwarder's own key, capability, sticky
 * verdict, epoch), decide with `evaluateSessionEvidence`, classify an evidence send (consumer seam,
 * sticky verdict) and apply it to `status`: a hold keeps its first-hold time, a loss drops the
 * backlog with its named reason, a send clears the session hold and records the mode (an evidence
 * record also binds its project); `suppress` changes nothing. Caller holds the lock; writes the
 * status only when it changed.
 */
async function applySessionEvidenceLocked(
  sessionId: string,
  status: SessionStatus,
  spool: SpoolState,
  credentials: SSOAuth,
  policy: PolicyState | undefined,
  now: number = Date.now()
): Promise<{ decision: TickEvidenceDecision; result?: ClassResult }> {
  const before = JSON.stringify(status);
  await expireCarriedAgeLocked(sessionId, status, now); // handed-over bytes expire on their original clock, held or not
  if (!status.evidenceMarked && (await pendingHooksMarkedLocked(sessionId, status))) {
    status.evidenceMarked = true;
  }

  const id = forwarderIdentity(credentials);
  const key = id ? recordKey(id.api_identity, id.owner_hash, sessionId) : undefined;
  const heldSince = status.holds?.session?.since;
  const found = key ? await readRecord(key) : undefined;
  // A recorded session without a frozen generation cannot prove privacy continuity: suspended whatever the wire protocol.
  const unproven = (found?.kind === 'existing' || found?.kind === 'created') && !hasScopeEvidence(found.record);
  if (key && unproven) await tryStop(key, 'scope_unproven', sessionId); // the marker carries the one-shot notice; unproven stays stopped if this fails
  // A stop whose marker is still unwritten (status.stopIntent) is retried here and keeps the session stopped meanwhile.
  const owed = key ? await owedStop(key, sessionId, status) : undefined; // an intent, or a previous process's answered but unprocessed send
  if (key && owed && (await tryStop(key, owed, sessionId))) {
    delete status.stopIntent;
    if (!holdsCheckpoint(key)) await clearCheckpoint(sessionId, status); // a previous process's checkpoint is resolved by the marker
  }
  let decision: TickEvidenceDecision = evaluateSessionEvidence({
    hasHooks: hooksGroupPresent(spool),
    marked: status.evidenceMarked === true,
    record: found,
    capability: policy?.capability ?? 'unknown',
    stopped: unproven || (key ? (await isStopped(key)) || owed !== undefined : false),
    contractAdvertised: policy ? advertisesContract(policy) : false,
    // An unreadable verdict may hide a sticky Personal: treated as Personal (fail closed, never legacy).
    stickyPersonal: key ? await stickyPersonalOf(key) : false,
    preEpoch: isPreEpoch(await sessionBirthMs(sessionId), await readOrCreateEpoch()),
    heldSince,
    now,
    retentionMs: heldRetentionMs(),
  });

  // The bytes ahead may be a previous destination's, spooled before the stored destination moved: bound to another project
  // than this login's record names, or (whatever the project names) this record's rebind is recorded and not yet applied.
  // Held (never a project conflict, never sent here) until the hook's rebind moves them to that destination's hold, and
  // lost at the retention bound if none arrives.
  if (decision.action === 'send_evidence' && key &&
    (boundElsewhere(status, decision.record.project) || (await rebindAwaited(key, status)))) {
    decision = holdOrLose('stamp_invalid', heldSince, now, heldRetentionMs());
  }

  let result: ClassResult | undefined;
  if (decision.action === 'send_evidence' && key) {
    const cls = await classifySession(key, decision.record, policy ?? { policy: null, capability: 'unknown' });
    if (cls.action === 'suppress') {
      if (JSON.stringify(status) !== before) await writeStatus(sessionId, status); // e.g. a carried range that just expired
      return { decision: cls };
    }
    if (cls.action === 'hold') decision = holdOrLose(cls.reason, heldSince, now, heldRetentionMs());
    else if (decision.record.funding_route !== undefined &&
      !(await publicationMode(key, decision.record, policy ?? { policy: null, capability: 'unknown', usable: false, refreshDue: true }, cls.result))) {
      decision = holdOrLose('publication_contract_unavailable', heldSince, now, heldRetentionMs());
    } else result = cls.result;
  }

  if (decision.action === 'hold') {
    const since = status.holds?.session?.since ?? now;
    if (status.holds?.session?.reason !== decision.reason) {
      logger.debug('[otlp-tick] session held', ...sanitizeLogArgs({ sessionId, reason: decision.reason }));
      // First hold on an unadvertised contract: the user is told once (marker notice; the hold itself may recover).
      if (decision.reason === 'publication_contract_unavailable' && !heldSince && key) {
        // Authoritative only when the backend was actually consulted: absent or unknown capability is transient (still held, still bounded).
        const authoritative = !!policy && policy.capability !== 'unknown';
        await writeNotice(key, authoritative ? 'hold_contract_unavailable' : 'hold_state_unknown', sessionId).catch(() => undefined);
        logger.warn(authoritative
          ? '[otlp-tick] analytics publication held: the backend does not advertise the publication contract'
          : '[otlp-tick] analytics publication held: the backend capability could not be confirmed');
      }
      if (decision.reason === 'work_consent_required' && key) {
        await writeNotice(key, 'work_consent_required', sessionId).catch(() => undefined);
      }
    }
    status.holds = { ...status.holds, session: { reason: decision.reason, since } };
  } else if (decision.action === 'lose' && decision.reason === 'publication_contract_unavailable' && key &&
    !(await tryStop(key, 'hold_expired', sessionId))) {
    // The required stop is not recorded: the hold stays and the backlog is kept (nothing sends); the next tick retries.
    decision = { action: 'hold', reason: decision.reason };
    status.holds = { ...status.holds, session: { reason: decision.reason, since: heldSince ?? now } };
  } else {
    clearHold(status, 'session');
    if (decision.action === 'lose') {
      await recordLossLocked(sessionId, status, decision.reason, undefined, now);
    } else {
      status.sendMode = decision.action === 'send_evidence' ? 'evidence' : 'legacy';
      if (decision.action === 'send_evidence' && decision.record.project) {
        applyProjectDecision(status, decideProject([decision.record.project], status));
      }
    }
  }

  if (JSON.stringify(status) !== before) {
    await writeStatus(sessionId, status);
  }
  return { decision, result };
}

/** A bound, unconflicted session project that differs from the record's non-blank project (compared case-insensitively). */
function boundElsewhere(status: SessionStatus, recordProject: string | undefined): boolean {
  const project = recordProject?.trim();
  return Boolean(project && status.project && !status.projectConflict && status.project.toLowerCase() !== project.toLowerCase());
}

/** The record's rebind marker exists and the session status was not rebound to its previous destination yet. */
async function rebindAwaited(key: string, status: SessionStatus): Promise<boolean> {
  const marker = await readRebind(key);
  return marker !== undefined && status.rebound !== marker.from;
}

/**
 * The daemon's analytics URL does not match the credentials' identity: nothing is sent or fetched, but the
 * session is held under a named reason (and lost, recorded, only past the retention bound) instead of
 * silently stalling. Sessions with nothing pending are left untouched.
 */
async function holdEndpointMismatch(sessionId: string, now: number = Date.now()): Promise<void> {
  await withSessionLock(sessionId, async () => {
    const status = await readStatus(sessionId);
    if (!status) return;
    const before = JSON.stringify(status);
    await expireCarriedAgeLocked(sessionId, status, now);
    if (!hasPendingData(await readSpoolState(sessionId, status))) {
      if (JSON.stringify(status) !== before) await writeStatus(sessionId, status);
      return;
    }
    const heldSince = status.holds?.session?.since;
    const decision = holdOrLose('analytics_endpoint_mismatch', heldSince, now, heldRetentionMs());
    if (decision.action === 'lose') {
      clearHold(status, 'session');
      await recordLossLocked(sessionId, status, decision.reason, undefined, now);
    } else {
      if (status.holds?.session?.reason !== decision.reason) {
        logger.warn('[otlp-tick] analytics endpoint does not match the credential identity; session held', ...sanitizeLogArgs({ sessionId }));
      }
      status.holds = { ...status.holds, session: { reason: decision.reason, since: heldSince ?? now } };
    }
    if (JSON.stringify(status) !== before) await writeStatus(sessionId, status);
  });
}

/**
 * Process one tick for a single session: evaluate the completeness gate and,
 * when it permits forwarding, dispatch a forward pass for the streams that
 * actually have bytes after their cursor.
 *
 * A session stays gate-eligible for as long as its spool files are non-empty,
 * so the pending-data check is what keeps a fully drained tick from issuing
 * any HTTP requests.
 */
export interface SessionTickOptions {
  /** The proxy's final flush on stop: an ended hooks-only session is sent without the hooks-only wait. */
  final?: boolean;
}

/** A session-end event is in the hooks spool (the caller holds the session lock). */
async function hooksSpoolHasEnd(sessionId: string): Promise<boolean> {
  return (await readHookRecordsLocked(sessionId)).some((record) => record['type'] === 'agent.session.end');
}

/**
 * A background daemon's consent-refusal step, run each tick before the session walk and the owner-pending replay
 * (the hold release). The command that stores a "no" applies it itself; this pass repeats it while the "no" stands:
 * the stored "no" answers of the forwarding login's owner and environment stop and delete the held governed sessions
 * they cover (`consent-refusal.ts`), a session classified or written since the command among them. No identity:
 * nothing. Returns how many were deleted.
 */
export async function applyConsentRefusals(
  credentials: SSOAuth,
  segment: string | undefined
): Promise<number> {
  const identity = forwarderIdentity(credentials);
  return identity ? applyRefusals(identity, segment ? { segment } : {}) : 0;
}

/**
 * The same step for a background daemon that has no login usable for the stored destination (signed out, another
 * account or environment): the identity and the segment come from the stored destination itself, so a "no" still stops
 * and deletes what it refuses while nothing can be sent. Nothing stored, an unreadable record or an environment address
 * that is not a URL: nothing. Returns how many were deleted. Never throws.
 */
export async function applyStoredDestinationRefusals(): Promise<number> {
  try {
    const stored = await readStoredDestination();
    if (stored.kind !== 'stored') return 0;
    const { owner_hash, api_identity } = answerKeyOf(stored.value);
    // Dynamic: the destination module reaches the proxy's plugin registry, which loads this module.
    const { spoolSegment } = await import('@/cli/commands/shared/analytics-collection/destination.js');
    return await applyRefusals({ owner_hash, api_identity }, { segment: spoolSegment(stored.value) });
  } catch {
    return 0;
  }
}

export async function processSessionTick(
  sessionId: string,
  credentials: SSOAuth,
  options: SessionTickOptions = {}
): Promise<void> {
  // The daemon and wrapper share the spool. Hold the lock across checkpoint recovery and
  // forwarding so a live send cannot be mistaken for an interrupted one by another tick.
  const lock = await acquireForwardLock(sessionId, { mode: 'try' });
  if (!lock) return;

  try {
    await processLockedTick(sessionId, credentials, options);
  } finally {
    await lock.release();
  }
}

async function processLockedTick(
  sessionId: string,
  credentials: SSOAuth,
  options: SessionTickOptions
): Promise<void> {
  let shouldForward = false;
  let hooksOnly = false;
  let classification: ClassResult | undefined;
  // Re-decided every tick: the policy is refreshed (when due) before the classification below.
  // One analytics endpoint per tick, validated against the credential identity before any network call.
  // A segment session answers to its recorded destination (no record: held alone); a root session to the daemon's.
  const endpoint = areCredentialsStale() ? undefined : await resolveSessionEndpoint(sessionId, credentials);
  if (endpoint === null) return holdEndpointMismatch(sessionId);
  const reprobe = (await readStatus(sessionId))?.holds?.session?.reason === 'organization_encoding_unsupported';
  const policyState = endpoint ? await tickPolicyState(credentials, endpoint, reprobe, sessionId) : undefined;

  await withSessionLock(sessionId, async () => {
    const status = await readStatus(sessionId);
    if (!status) {
      return;
    }
    if (areCredentialsStale()) {
      // Nothing is sent while the login is stale, but a handed-over range still expires on its original clock.
      if (await expireCarriedAgeLocked(sessionId, status)) await writeStatus(sessionId, status);
      return;
    }

    const spool = await readSpoolState(sessionId, status);

    // Provenance first (spec item 7): a hold or a recorded loss is applied before any send, and the
    // session hold it persists also gates the snapshots and `isSendAllowed`.
    let evidenceSend = false;
    if (hasPendingData(spool)) {
      const { decision, result } = await applySessionEvidenceLocked(sessionId, status, spool, credentials, policyState);
      if (decision.action === 'hold' || decision.action === 'lose' || decision.action === 'suppress') return;
      evidenceSend = decision.action === 'send_evidence';
      classification = result;
    }

    // Project policy, before the completeness gate and the same one the snapshots apply: a
    // conflicted or unbound session sends nothing, so a hooks-only session that would never reach
    // the forwarder snapshots is discarded here. The one exception is the hooks prefix sealed while
    // the session was bound: it is flushed hooks-only at once, with no wait for OTLP that will
    // never be sent. Locked code: no updateStatus/advanceCursor (the lock is not reentrant).
    const policy = await applyProjectPolicyLocked(sessionId, status);
    if (policy.sealed) {
      shouldForward = true;
      hooksOnly = true;
      return;
    }
    // Sendable: bound, undecided (completeness gate decides) or an evidence session without a project (AC8).
    if (policy.state !== 'undecided' && policy.hooks.kind !== 'send') {
      return;
    }

    // Only the final flush reads the hooks spool for an end event, and only for a hooks-only session.
    const ended = options.final === true && hooksGroupPresent(spool) && (await hooksSpoolHasEnd(sessionId));
    let decision = gateDecision(spool, status, { final: options.final, ended });
    // A valid evidence record proves the project is tracked (the hook stamps only tracked projects),
    // which is what the OTEL-only invariant guards: such a session no longer waits to be skipped.
    if (evidenceSend && !hooksGroupPresent(spool) && decision !== 'noop') {
      decision = 'send';
    }
    const pending = hasPendingData(spool);

    logger.debug(
      '[otlp-tick] gate decision',
      ...sanitizeLogArgs({ sessionId, decision, pending, waitTicks: status.waitTicks })
    );

    if (decision === 'send' || decision === 'hooks-only-force') {
      shouldForward = pending;
      hooksOnly = decision === 'hooks-only-force';
    } else if (decision === 'wait') {
      status.waitTicks += 1;
      await writeStatus(sessionId, status);
    } else if (decision === 'skip') {
      // INVARIANT: OTEL-only sessions are never forwarded (per-project allowlist,
      // see completeness-gate.ts). Advance cursors to EOF so the session counts
      // as drained and the sweeper deletes it.
      // Pure in-place mutation: the session lock is not reentrant, so do NOT call
      // advanceCursor/updateStatus/ensureStatus here.
      // Without valid credentials the tick returns before the gate, so skipping
      // resumes after a proxy restart with valid credentials.
      // Accepted trade-off: a tracked session whose first hook arrives after the
      // wait limit loses the OTEL bytes received before that.
      if (pending) {
        for (const stream of [...OTEL_STREAMS, ...OTEL_JSON_STREAMS]) {
          status.cursors[stream] = Math.max(status.cursors[stream], spool.streams[stream].size);
        }
        await writeStatus(sessionId, status);
      }
    }
    // 'noop': nothing written yet
  });

  if (shouldForward) {
    if (classification) await forwardSession(sessionId, hooksOnly, credentials, classification, endpoint);
    else await forwardSession(sessionId, hooksOnly, credentials, undefined, endpoint);
  }
}
