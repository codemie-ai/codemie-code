import { readClaudeAnalyticsPreferences } from '@/agents/plugins/claude-code-otlp/claude-code-otlp.preferences.js';
import { consentStatus } from './consent-store.js';
import { isProxyOrigin, type EvidenceRecord } from './record-store.js';
import type { StopReason } from './stop-marker.js';

/** Hook-time facts a recorded new-contract session is re-checked against (live in a hook, captured in an owner-pending entry). */
export interface ScopeFacts {
  /** The hook's own folder; needed to prove a consent still covers it. */
  cwd?: string;
  /** The project the folder resolves to now, ignoring the session pin. */
  projectAtCwd: string;
  generation: number;
}

/** Same canonical form as the consent store and the backend (trim, case-insensitive). */
const canon = (p: string): string => p.trim().toLowerCase();

/** A frozen collection generation is the evidence that the session's scope was recorded; the funding claim is a separate wire fact. */
export const hasScopeEvidence = (record: EvidenceRecord): boolean => record.collection_generation !== undefined;

/**
 * The collection generation `record` must still match: the Claude preference's, except for an agent with its own
 * collection controls (Copilot: its enable/exclusion gate stops new hooks), whose generation never changes.
 * `undefined` = unreadable preferences (nothing is sent).
 */
export async function currentGeneration(record: EvidenceRecord): Promise<number | undefined> {
  if (record.agent === 'copilot-cli-otlp') return 0;
  const prefs = await readClaudeAnalyticsPreferences();
  return prefs.kind === 'ok' ? prefs.value.collectionGeneration : undefined;
}

/**
 * Whether a revoked consent stops `record`. Consent covers personal Claude subscriptions only: a session paid with an
 * API key (`api_based`: routed through CodeMie, or a first-party key) needs none unless it is classified Personal. Its
 * revoked consent is therefore no stop: it goes on as a session that never had one, and the classification holds it
 * while it requires one (`consentInForce`, `workConsentNeed`).
 */
export const revocationStops = (record: Pick<EvidenceRecord, 'funding_route'>): boolean => record.funding_route !== 'api_based';

/** The scope `record`'s frozen consent is checked in. */
export const consentScope = (record: EvidenceRecord) => ({
  owner_hash: record.owner_hash,
  api_identity: record.api_identity,
  project: record.project ?? '',
  proxyProject: isProxyOrigin(record),
});

/**
 * Whether the consent `record` froze lets it skip the consent requirement of its classification: `false` with no
 * consent, or for an API-key session whose consent was revoked (`revocationStops`); `unknown` while the consent store
 * cannot tell. A revoked consent of any other session is left to the send guard, which stops it.
 */
export async function consentInForce(record: EvidenceRecord): Promise<boolean | 'unknown'> {
  if (!record.consent_ref) return false;
  if (revocationStops(record)) return true;
  const status = await consentStatus(record.consent_ref, consentScope(record));
  return status === 'unknown' ? 'unknown' : status === 'holds';
}

/** `unknown`: the consent cannot be told now. Not a stop: the caller sends nothing and writes no marker. */
export type ScopeVerdict = StopReason | 'unknown' | undefined;

/**
 * Why a recorded session must stop for content seen under `facts`, `unknown` when its consent cannot be told now, or
 * undefined when it still holds.
 * One rule for the live transition gate, the post-stamp check, the owner-pending replay, the tick and the forwarder.
 * A record without a frozen generation cannot prove privacy continuity (collection toggle, folder, consent): it suspends;
 * nothing is invented for it and it is never upgraded. A `proxy`-origin record skips the folder-project comparison; the
 * consent it froze is still re-checked for the folder, and the consent store says where it holds (a folder consent:
 * in any folder under a yes or beside an all-folders entry that grants the project, else inside its folder). `unknown`
 * on any consent read wins over a stop another read would give: an unreadable store, or a project not answered yet,
 * withdraws nothing.
 */
export async function scopeViolation(record: EvidenceRecord, facts: ScopeFacts): Promise<ScopeVerdict> {
  if (!hasScopeEvidence(record)) return 'scope_unproven';
  if (facts.generation !== record.collection_generation) return 'generation_changed';
  // A proxy profile's project is not the folder's: only a cwd-sourced project is compared with the folder.
  if (!isProxyOrigin(record) && canon(facts.projectAtCwd) !== canon(record.project ?? '')) return 'folder_changed';
  if (record.consent_ref) {
    const scope = consentScope(record);
    if (!facts.cwd) return 'folder_changed'; // coverage of the folder cannot be shown
    const inFolder = await consentStatus(record.consent_ref, scope, facts.cwd);
    if (inFolder === 'unknown') return 'unknown';
    if (inFolder === 'revoked') {
      const anywhere = await consentStatus(record.consent_ref, scope);
      if (anywhere === 'unknown') return 'unknown';
      // An API-key session goes on with no consent: its classification decides whether it may be sent.
      if (anywhere === 'revoked') return revocationStops(record) ? 'consent_revoked' : undefined;
      // The reads share no snapshot: a yes stored between them reads as "holds anywhere", so the folder is asked once more.
      const again = await consentStatus(record.consent_ref, scope, facts.cwd);
      if (again !== 'revoked') return again === 'unknown' ? 'unknown' : undefined;
      return 'folder_changed';
    }
  }
  return undefined;
}
