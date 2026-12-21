/**
 * A usable policy only; expiry/null handling lives in the cache layer. `organizations` and `organization_encodings` are
 * kept for the CLI versions that still read the organization and use the same cache file.
 */
export interface Policy {
  organizations: string[];
  version: string;
  organization_encodings?: string[];
  /** Backend-advertised publication contracts (e.g. `1`); absent = none. Not part of the policy version. */
  publication_contracts?: string[];
}

/** The class of a session: routed via CodeMie, or not known. */
export type SessionClass = 'codemie' | 'unknown';

/** The class of a session: `codemie` when it is routed via CodeMie, else `unknown`. */
export function classify(routedViaCodemie: boolean): SessionClass {
  return routedViaCodemie ? 'codemie' : 'unknown';
}

/**
 * Privacy rule: without explicit work consent nothing is published for a session outside CodeMie that a subscription
 * pays for. A record without a funding claim (older records) never confirms a subscription. Consent is the caller's.
 */
export function workConsentRequired(cls: SessionClass, funding: string | undefined): boolean {
  return cls === 'unknown' && funding === 'subscription';
}
