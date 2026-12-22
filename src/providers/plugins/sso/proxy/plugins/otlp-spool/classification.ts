import { apiIdentity } from '@/agents/core/evidence/api-identity.js';
import { logger } from '@/utils/logger.js';
import { forwarderIdentity } from './spool-io.js';
import { ORG_ENCODING_V1, organizationSendable } from '@/agents/core/evidence/org-encoding.js';
import { classify, decide, workConsentNeed, type ClassResult, type Consumer, type Evidence } from '@/agents/core/evidence/classify.js';
import type { EvidenceRecord } from '@/agents/core/evidence/record-store.js';
import { consentInForce } from '@/agents/core/evidence/session-scope.js';
import { authMaterial } from '../../../auth/material.js';
import type { SSOAuth } from '../../../auth/types.js';
import { buildAuthHeaders, ensureApiBase } from '../../../../../core/codemie-auth-helpers.js';
import { LEGACY_REPROBE_MS, getPolicyState, refreshPolicy, type NamespaceId, type PolicyState } from './policy-cache.js';
import { forwardDecisionWithoutPolicy, readVerdictState, recordVerdict, replaceVerdict } from './verdict-store.js';
import { currentSpoolSegment } from './spool-paths.js';
import type { Sender } from './sender.js';
import { readSessionDestination } from './session-destination.js';

/*
 * The one classification decision point for evidence sessions (spec item 5): classify -> sticky
 * verdict (I5) -> decide(consumer). Used by the tick (normal path) and the forwarder (409 re-decide).
 */

let consumer: Consumer | undefined;

/**
 * The #711 seam. Default (undefined): everything is forwarded, indeterminate as `unknown`.
 * - `withhold`: nothing is sent, the session is held `classification_unresolved` (bounded by
 *   heldRetentionMs) and re-decided every tick after the policy refresh.
 * - `suppress`: non-destructive no-op here. Nothing is sent, no bytes, cursor or hold change and no
 *   loss is recorded; the opt-out outcome itself (and its own loss reason) is #711's to define.
 */
export function setClassificationConsumer(c: Consumer | undefined): void {
  consumer = c;
}

export type SessionClassification =
  | { action: 'send'; result: ClassResult }
  | { action: 'hold'; reason: 'classification_unresolved' | 'work_consent_required' | 'personal_not_forwardable' | 'verdict_unavailable' | 'organization_encoding_unsupported' }
  | { action: 'suppress' };

/** Request headers (CLI identification plus the Cookie header or bearer token) for an SSO credential. */
export function authHeadersFor(auth: SSOAuth): Record<string, string> {
  return buildAuthHeaders(authMaterial(auth));
}

/** Usable policy from the cache; fetched (bounded by the cache's timeout/backoff) when none is usable. */
export async function sessionPolicyState(
  ns: NamespaceId,
  baseUrl: string,
  sender: Sender,
  force?: true,
  reprobe?: boolean,
  needContract?: boolean
): Promise<PolicyState> {
  const state = force ? undefined : await getPolicyState(ns, { needContract });
  // A session held on organization_encoding_unsupported re-reads a usable policy that does not advertise
  // the encoding at most hourly (refreshPolicy's own backoff applies), so a backend upgrade is noticed
  // without waiting for the 24 h policy expiry.
  const staleForReprobe =
    reprobe && !!state?.policy && !state.policy.organization_encodings?.includes(ORG_ENCODING_V1) && !state.backoffUntil &&
    state.fetchedAt !== undefined && Date.now() - state.fetchedAt >= LEGACY_REPROBE_MS;
  if (state && !staleForReprobe && ((state.policy && !(needContract && state.refreshDue)) || !state.refreshDue || !baseUrl)) return state;
  return refreshPolicy(ns, { routeBase: sender.routeBase({ baseUrl }), headers: sender.headers(), force, needContract });
}

export const evidenceOf = (r: EvidenceRecord): Evidence => ({
  routed_via_codemie: r.routed_via_codemie,
  routing_proof: r.routing_proof,
  organization: r.organization,
});

/**
 * Classify a stamped session and apply the sticky verdict: with a usable policy the first
 * determinate Personal is recorded and a changed result replaces a stored verdict (Task 8 rule);
 * without one a sticky Personal is sent as full evidence (class personal, its policy version) only
 * when the backend is evidence-capable, else held `personal_not_forwardable`, never stripped.
 */
export async function classifySession(
  key: string,
  record: EvidenceRecord,
  state: Pick<PolicyState, 'policy' | 'capability'>
): Promise<SessionClassification> {
  let result = classify(evidenceOf(record), state.policy);
  const vs = await readVerdictState(key);
  const verdict = vs.state === 'ok' ? vs.verdict : null;
  // Durable privacy state that cannot be read or written fails closed (hold), never an evidence-free send.
  const unavailable: SessionClassification = { action: 'hold', reason: 'verdict_unavailable' };
  if (state.policy) {
    if (!verdict) {
      const personal = result.class === 'personal' && result.status === 'determinate';
      // An unreadable file is overwritten (repaired) only by a determinate Personal; anything else proceeds on the fresh policy.
      if (!(await recordVerdict(key, result)) && personal) return unavailable;
    } else if (verdict.class !== result.class || verdict.policy_version !== result.policy_version) {
      const eligible = result.status === 'determinate' && !!result.policy_version;
      if (!(await replaceVerdict(key, result, true)) && eligible) return unavailable;
    }
  } else if (vs.state === 'unreadable') {
    return unavailable;
  } else if (verdict?.class === 'personal') {
    if (forwardDecisionWithoutPolicy({ verdict, capability: state.capability }) !== 'full_evidence') {
      return { action: 'hold', reason: 'personal_not_forwardable' };
    }
    result = {
      class: 'personal', status: 'determinate', basis: 'org_no_match',
      ...(verdict.policy_version ? { policy_version: verdict.policy_version } : {}),
    };
  }
  // No explicit work consent in force (none frozen, or an API-key session's revoked one; any other revoked consent is
  // stopped by sendGuard before any send): Personal / Unknown+subscription never leaves the machine, and an unresolved
  // classification waits.
  const consented = await consentInForce(record);
  if (consented === 'unknown') return { action: 'hold', reason: 'classification_unresolved' };
  if (!consented) {
    const need = workConsentNeed(result, record.funding_route);
    if (need === 'required') return { action: 'hold', reason: 'work_consent_required' };
    if (need === 'unresolved') return { action: 'hold', reason: 'classification_unresolved' };
  }
  const decision = decide(result, consumer);
  if (decision === 'withhold') return { action: 'hold', reason: 'classification_unresolved' };
  if (decision === 'suppress') return { action: 'suppress' };
  // An organization only the encoded header can carry is sent only when this namespace's usable policy
  // advertises that encoding (also on the sticky-Personal path, where no policy means no advertisement):
  // otherwise held with the full evidence, never sent without it and never downgraded. CodeMie-routed and
  // routing-unproven sends carry no organization.
  const org = record.organization;
  if (!record.routed_via_codemie && org && result.basis !== 'routing_unproven' && !organizationSendable(org, state.policy?.organization_encodings)) {
    return { action: 'hold', reason: 'organization_encoding_unsupported' };
  }
  return { action: 'send', result };
}

export interface AnalyticsEndpoint {
  /** The one analytics base URL every policy fetch and ingest POST of this pass uses. */
  baseUrl: string;
  profile?: string;
  /** The credential identity (null = none can be built: legacy world, no evidence key). */
  identity: { api_identity: string; owner_hash: string } | null;
  /** The project a segment session's recorded destination names (destination-less sessions: none). */
  project?: string;
}

/** The part of a session's recorded destination its delivery uses. */
export interface RecordedDestination {
  project: string;
  environmentUrl: string;
}

/** Whether two URLs name the same scheme, host and port; false when either does not parse. */
function sameOrigin(a: string | undefined, b: string): boolean {
  try {
    return !!a && new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

/**
 * Resolve the intended ANALYTICS endpoint once (a segment session's recorded environment, or the login's own API base on that origin; else the CodeMie API URL
 * the daemon recorded, else its target; never the model gateway on its own) and require its canonical identity
 * (scheme, host, port and base path) to equal the credentials' api_identity that keys the record, stamp, verdict and
 * policy cache. `null` = mismatch or stale daemon/credentials: the caller sends and fetches nothing.
 */
export async function resolveAnalyticsEndpoint(
  credentials: SSOAuth,
  destination?: RecordedDestination
): Promise<AnalyticsEndpoint | null> {
  // A recorded destination names its environment: the daemon state is not read for it.
  const state = destination
    ? undefined
    : await (await import('@/cli/commands/proxy/daemon-manager.js')).readState();
  // Sync producers: syncApiUrl = the profile's resolved CodeMie API URL (ssoConfig.apiUrl, config.js
  // VITE_API_URL aware); syncCodeMieUrl = the raw org host, which SSO login turns into the API base with
  // ensureApiBase. With neither (legacy daemon) the target is the API. The model gateway is never a candidate
  // next to a sync URL.
  // A recorded destination has two candidates, as the daemon path has: the recorded environment, and the login's own
  // API base when it is on the same origin (a launch keeps the profile's sync API URL as its environment, which may
  // differ from the login's API base in base path only).
  const candidates = destination
    ? [destination.environmentUrl, sameOrigin(credentials.apiUrl, destination.environmentUrl) ? credentials.apiUrl : undefined]
    : state?.syncApiUrl || state?.syncCodeMieUrl
      ? [state.syncApiUrl, state.syncCodeMieUrl && ensureApiBase(state.syncCodeMieUrl)]
      : [state?.targetUrl ?? state?.url];
  const project = destination ? { project: destination.project } : {};
  const urls = candidates.filter((u): u is string => !!u);
  const identity = forwarderIdentity(credentials);
  const wireOf = (u: string): string | undefined => {
    try {
      return apiIdentity(u);
    } catch {
      return undefined;
    }
  };
  if (!identity) return { baseUrl: (urls[0] && wireOf(urls[0])) || urls[0] || '', profile: state?.profile, identity, ...project };
  // Origin AND base path must equal the credentials' api_identity.
  if (!urls.some((u) => wireOf(u) === identity.api_identity)) {
    logger.debug('[otlp-classification] analytics endpoint does not match the credential identity; nothing sent or fetched');
    return null;
  }
  // The validated canonical identity IS the destination base (no trailing/repeated slash, query or
  // userinfo), so the policy fetch and every `${baseUrl}/v1/...` send go where validation looked.
  return { baseUrl: identity.api_identity, profile: state?.profile, identity, ...project };
}

/**
 * The endpoint of one session: inside a destination segment, the session's recorded destination (an unreadable or
 * missing record resolves to `null`, which holds that session alone); at the spool root, the daemon's as before.
 */
export async function resolveSessionEndpoint(
  sessionId: string,
  sender: Sender
): Promise<AnalyticsEndpoint | null> {
  const credentials = sender.credentials;
  if (sender.kind === 'ingest') {
    // The ingest URL is the only endpoint: there is no login identity to validate it against.
    const destination = currentSpoolSegment() ? await readSessionDestination(sessionId) : null;
    return { baseUrl: sender.routeBase(), identity: sender.identity, ...(destination?.project ? { project: destination.project } : {}) };
  }
  if (!credentials) return null;
  if (!currentSpoolSegment()) return resolveAnalyticsEndpoint(credentials);
  const destination = await readSessionDestination(sessionId);
  return destination ? resolveAnalyticsEndpoint(credentials, destination) : null;
}
