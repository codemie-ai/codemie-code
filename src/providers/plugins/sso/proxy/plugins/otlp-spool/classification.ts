import { apiIdentity } from '@/agents/core/evidence/api-identity.js';
import { logger } from '@/utils/logger.js';
import { forwarderIdentity } from './spool-io.js';
import { classify, workConsentRequired, type SessionClass } from '@/agents/core/evidence/classify.js';
import type { EvidenceRecord } from '@/agents/core/evidence/record-store.js';
import { consentInForce } from '@/agents/core/evidence/session-scope.js';
import { authMaterial } from '../../../auth/material.js';
import type { SSOAuth } from '../../../auth/types.js';
import { buildAuthHeaders, ensureApiBase } from '../../../../../core/codemie-auth-helpers.js';
import { getPolicyState, refreshPolicy, type NamespaceId, type PolicyState } from './policy-cache.js';
import { currentSpoolSegment } from './spool-paths.js';
import { readSessionDestination } from './session-destination.js';

export type SessionClassification =
  | { action: 'send'; result: SessionClass }
  | { action: 'hold'; reason: 'classification_unresolved' | 'work_consent_required' };

/** Request headers (CLI identification plus the Cookie header or bearer token) for an SSO credential. */
export function authHeadersFor(auth: SSOAuth): Record<string, string> {
  return buildAuthHeaders(authMaterial(auth));
}

/** Usable policy from the cache; fetched (bounded by the cache's timeout/backoff) when none is usable. */
export async function sessionPolicyState(
  ns: NamespaceId,
  baseUrl: string,
  credentials: SSOAuth,
  force?: true,
  needContract?: boolean
): Promise<PolicyState> {
  const state = force ? undefined : await getPolicyState(ns, { needContract });
  if (state && ((state.policy && !(needContract && state.refreshDue)) || !state.refreshDue || !baseUrl)) return state;
  return refreshPolicy(ns, { baseUrl, headers: authHeadersFor(credentials), force, needContract });
}

/**
 * The one decision whether a stamped session may be sent, used by the tick and by a forward without the tick's decision:
 * its class, then its work consent. A session that needs a consent and has none in force (none frozen, or a revoked one
 * that is no stop; any other revoked consent is stopped by sendGuard before any send) never leaves the machine: held
 * `work_consent_required`, or `classification_unresolved` while no policy is usable (`policyUsable`) and while the
 * consent store cannot tell. Writes nothing.
 */
export async function classifySession(record: EvidenceRecord, policyUsable: boolean): Promise<SessionClassification> {
  const result = classify(record.routed_via_codemie);
  const consented = await consentInForce(record);
  if (consented === 'unknown') return { action: 'hold', reason: 'classification_unresolved' };
  if (!consented && workConsentRequired(result, record.funding_route)) {
    return { action: 'hold', reason: policyUsable ? 'work_consent_required' : 'classification_unresolved' };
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
 * (scheme, host, port and base path) to equal the credentials' api_identity that keys the record, stamp and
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
  credentials: SSOAuth
): Promise<AnalyticsEndpoint | null> {
  if (!currentSpoolSegment()) return resolveAnalyticsEndpoint(credentials);
  const destination = await readSessionDestination(sessionId);
  return destination ? resolveAnalyticsEndpoint(credentials, destination) : null;
}
