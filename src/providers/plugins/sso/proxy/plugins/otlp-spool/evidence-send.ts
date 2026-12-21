import { rawProjectHeader } from '@/utils/header-value.js';
import { logger } from '@/utils/logger.js';
import { buildAttributionHeaders } from '../header-injection.plugin.js';
import type { SessionClass } from '@/agents/core/evidence/classify.js';
import { readRecord, recordKey, type EvidenceRecord } from '@/agents/core/evidence/record-store.js';
import type { SSOAuth } from '../../../auth/index.js';
import { getPolicyState, type NamespaceId, type PolicyState } from './policy-cache.js';
import { isStopped, writeStop } from '@/agents/core/evidence/stop-marker.js';
import { consentStatus } from '@/agents/core/evidence/consent-store.js';
import { consentInForce, consentScope, currentGeneration, hasScopeEvidence, revocationStops } from '@/agents/core/evidence/session-scope.js';
import { stopIntentPending } from './stop-intent.js';
import { classifySession, sessionPolicyState, type AnalyticsEndpoint } from './classification.js';
import { publicationMode, type PublicationMode } from './publication-mode.js';
import { readStatus } from './session-status.js';

/** Project the session is bound to; the backend gates analytics on it. */
export const PROJECT_HEADER = 'X-CodeMie-Project';

/** An evidence-mode session: the frozen record at the forwarder's key and its current classification. */
export interface EvidenceContext {
  key: string;
  record: EvidenceRecord;
  ns: NamespaceId;
  baseUrl: string;
  credentials: SSOAuth;
  result: SessionClass;
  /** The session selected contract mode: contract and frozen funding go on every request. */
  newContract: boolean;
  wireMode?: PublicationMode;
  /** Explicit work consent: the frozen entry still holds right now. Never true from spooled or inbound headers. */
  consent: boolean;
}

/**
 * Whether this session may make a NEW network send right now (checked at tick and before every attempt).
 * A stopped session sends nothing, backlog included. For the new contract the frozen collection generation must
 * equal the current one and a frozen consent entry must still hold; a changed generation or a revoked consent
 * persists a stop (never a downgrade that would send under another scope). What cannot be told (unreadable
 * preferences, a consent that cannot be told) is no send and no stop: the next check decides.
 */
export async function sendGuard(key: string, record: EvidenceRecord): Promise<boolean> {
  if ((await isStopped(key)) || (await stopIntentPending(key, record.session_id))) return false;
  try {
    // No frozen generation = no proof of privacy continuity, whatever the wire protocol or funding claim: suspended.
    if (!hasScopeEvidence(record)) {
      await writeStop(key, 'scope_unproven', record.session_id);
      return false;
    }
    const generation = await currentGeneration(record);
    if (generation === undefined) return false;
    if (generation !== record.collection_generation) {
      await writeStop(key, 'generation_changed', record.session_id);
      return false;
    }
    // A consented session whose project cannot travel as a raw header must never fall back to personal storage by omission.
    if (record.consent_ref && rawProjectHeader(record.project ?? '') === undefined) {
      await writeStop(key, 'consent_project_unsupported', record.session_id);
      return false;
    }
    if (record.consent_ref) {
      const consent = await consentStatus(record.consent_ref, consentScope(record));
      if (consent === 'unknown') return false;
      if (consent === 'revoked') {
        // An API-key session needs no consent: not stopped, it goes on without one (`consentInForce`).
        if (!revocationStops(record)) return true;
        await writeStop(key, 'consent_revoked', record.session_id);
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Evidence headers (spec item 6; backend `EVIDENCE_HEADERS`), from the record's frozen values and
 * the class. Project and Project-Source only with a project; Repo-Remote carries the credential-free
 * repo key, never a raw remote. Values that are not valid Latin-1 header values are omitted rather
 * than sent mangled.
 */
export function evidenceHeaders(sessionId: string, ctx: EvidenceContext): Record<string, string> {
  const { record, result } = ctx;
  const built = buildAttributionHeaders({
    destination: 'analytics',
    sessionId,
    routedViaCodemie: record.routed_via_codemie,
    subscriptionType: result,
    repoKey: record.repo_key,
    project: record.project,
    projectSource: record.project_source,
    contract: ctx.newContract && record.funding_route ? { fundingRoute: record.funding_route, consent: ctx.consent } : undefined,
  });
  for (const name of built.omitted) logger.debug(`[otlp-evidence] ${name} omitted: not_latin1_header_value`);
  return built.headers;
}

/**
 * Unrecorded producer evidence persisted through the shared spool boundary. No producer discovery, contract or consent
 * is inferred here. Missing/mismatched metadata and a project that cannot travel as a header retain legacy behavior.
 */
export async function producerAttributionHeaders(sessionId: string, project: string): Promise<Record<string, string> | undefined> {
  const attribution = (await readStatus(sessionId))?.producerAttribution;
  if (!attribution || attribution.project.toLowerCase() !== project.toLowerCase()) return undefined;
  const { headers } = buildAttributionHeaders({
    destination: 'analytics',
    sessionId,
    routedViaCodemie: attribution.routedViaCodemie,
    subscriptionType: 'codemie',
    project,
    projectSource: attribution.projectSource,
  });
  return headers[PROJECT_HEADER] ? headers : undefined;
}

/**
 * Build the evidence context; `null` = nothing may be sent (fail closed, I2). The tick normally
 * passes the class it decided to send; a direct caller without one gets the same decision here, and
 * anything but `send` sends nothing. Only a record with a funding claim needs the policy: without one
 * no consent is required and the publication mode is fixed.
 */
export async function evidenceContext(
  sessionId: string,
  baseUrl: string,
  credentials: SSOAuth,
  endpoint: AnalyticsEndpoint,
  decided: SessionClass | undefined
): Promise<EvidenceContext | null> {
  const id = endpoint.identity;
  if (!id) return null;
  const profile = endpoint.profile;
  const key = recordKey(id.api_identity, id.owner_hash, sessionId);
  const found = await readRecord(key);
  if (found?.kind !== 'existing' && found?.kind !== 'created') return null;
  if (!(await sendGuard(key, found.record))) return null;
  const ns: NamespaceId = { ...id, ...(profile ? { profile } : {}) };
  const state: PolicyState | undefined = found.record.funding_route === undefined ? undefined
    : decided ? await getPolicyState(ns, { needContract: true })
      : await sessionPolicyState(ns, baseUrl, credentials, undefined, true);
  let result = decided;
  if (!result) {
    const cls = await classifySession(found.record, !!state?.policy);
    if (cls.action !== 'send') return null;
    result = cls.result;
  }
  const wireMode = state ? await publicationMode(key, found.record, state, result) : 'evidence';
  if (!wireMode) return null;
  const newContract = wireMode === 'contract';
  // An API-key session whose consent was revoked is sent with no consent claim (`consentInForce`).
  const consent = newContract && (await consentInForce(found.record)) === true;
  return { key, record: found.record, ns, baseUrl, credentials, result, newContract, wireMode, consent };
}
