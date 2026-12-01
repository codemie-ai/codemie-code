import { readClaudeAnalyticsPreferences } from '@/agents/plugins/claude-code-otlp/claude-code-otlp.preferences.js';
import { consentHolds } from './consent-store.js';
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
 * Why a recorded session must stop for content seen under `facts`, or undefined when it still holds.
 * One rule for the live transition gate, the post-stamp check, the owner-pending replay, the tick and the forwarder.
 * A record without a frozen generation cannot prove privacy continuity (collection toggle, folder, consent): it suspends;
 * nothing is invented for it and it is never upgraded. A `proxy`-origin record skips the folder-project comparison; its
 * consent's folder coverage still applies.
 */
export async function scopeViolation(record: EvidenceRecord, facts: ScopeFacts): Promise<StopReason | undefined> {
  if (!hasScopeEvidence(record)) return 'scope_unproven';
  if (facts.generation !== record.collection_generation) return 'generation_changed';
  // A proxy profile's project is not the folder's: only a cwd-sourced project is compared with the folder.
  if (!isProxyOrigin(record) && canon(facts.projectAtCwd) !== canon(record.project ?? '')) return 'folder_changed';
  if (record.consent_ref) {
    const scope = { owner_hash: record.owner_hash, api_identity: record.api_identity, project: record.project ?? '', proxyProject: isProxyOrigin(record) };
    if (!facts.cwd) return 'folder_changed'; // coverage of the folder cannot be shown
    if (!(await consentHolds(record.consent_ref, scope, facts.cwd))) {
      return (await consentHolds(record.consent_ref, scope)) ? 'folder_changed' : 'consent_revoked';
    }
  }
  return undefined;
}
