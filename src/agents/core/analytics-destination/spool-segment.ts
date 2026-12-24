/**
 * Pure spool-segment helpers shared by both `providers/` and `cli/commands/` without introducing upward dependencies.
 */
import { createHash } from 'node:crypto';
import { RECEIVER_OWNER_HASH, apiIdentity } from '@/agents/core/evidence/api-identity.js';
import type { IngestHeaders } from './ingest-headers.js';

/** The environment as every side names it: its canonical API identity; an address that is not a URL, trimmed as it is. */
function canonicalEnvironment(environmentUrl: string): string {
  try {
    return apiIdentity(environmentUrl.trim());
  } catch {
    return environmentUrl.trim();
  }
}

/** Ingest destination fields that define the spool segment identity (excludes flush interval, consent, savedAt). */
export interface IngestSegmentInput {
  ingestUrl: string;
  project?: string;
  receiverAssignsOwner: boolean;
  ingestHeaders?: IngestHeaders;
}

/**
 * Deterministic SHA-256 fingerprint of an ingest destination's identity-bearing fields:
 * sorted canonical `ingestHeaders` (lowercased header name + trimmed value), trimmed lowercased `project`,
 * and `receiverAssignsOwner`. Never exposes raw header values.
 *
 * Excludes `flushIntervalSeconds`, `consent`, and `savedAt` so reconnecting with identical URL, headers,
 * project, and owner mode (e.g. changing `--flush-interval-seconds`) resolves to the same segment.
 */
export function ingestBindingFingerprint(d: Omit<IngestSegmentInput, 'ingestUrl'>): string {
  const headers = Object.entries(d.ingestHeaders ?? {})
    .map(([name, value]): [string, string] => [name.trim().toLowerCase(), value.trim()])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const project = d.project !== undefined ? d.project.trim().toLowerCase() : null;
  return createHash('sha256')
    .update(JSON.stringify({ headers, project, receiverAssignsOwner: d.receiverAssignsOwner }))
    .digest('hex');
}

/**
 * A filename-safe, deterministic spool folder name for one (environment, owner) pair — and optional
 * `ingestBinding` fingerprint for ingest destinations: `dest-` and a hash of the canonical tuple (the
 * environment's API identity, the trimmed lower-cased owner, and when present the ingest binding digest),
 * so a session proxy and a daemon that write the same environment or owner differently (a trailing slash,
 * letter case) name the same segment. The name holds no part of the owner's email, host, or header values:
 * the readable values live in the session's destination record (mode 0600).
 */
export function spoolSegment(d: { environmentUrl: string; owner: string; ingestBinding?: string }): string {
  const tuple = d.ingestBinding
    ? [canonicalEnvironment(d.environmentUrl), d.owner.trim().toLowerCase(), d.ingestBinding]
    : [canonicalEnvironment(d.environmentUrl), d.owner.trim().toLowerCase()];
  return `dest-${createHash('sha256').update(JSON.stringify(tuple)).digest('hex').slice(0, 32)}`;
}

/**
 * Deterministic spool folder name for an ingest destination, binding the canonical ingest URL,
 * the receiver owner sentinel, and the SHA-256 fingerprint of sorted canonical headers, project,
 * and `receiverAssignsOwner`.
 */
export function ingestSpoolSegment(d: IngestSegmentInput): string {
  return spoolSegment({
    environmentUrl: d.ingestUrl,
    owner: RECEIVER_OWNER_HASH,
    ingestBinding: ingestBindingFingerprint(d),
  });
}

/**
 * Whether a held batch's binding is a destination segment as {@link spoolSegment} names it, not a login fingerprint:
 * fingerprints are hex and never start with `dest-`.
 */
export function isSpoolSegmentBinding(binding: string): boolean {
  return binding.startsWith('dest-');
}

/**
 * The binding of a background batch held with no destination at all (neither a connection record nor a stored
 * destination, or an unreadable stored destination): the segment of the empty pair. Once `proxy connect` saves a
 * destination, the daemon that owns it (a login usable for it) sends these batches there, to the destination's project
 * and subject to its consent answer (`owner-pending-replay.ts`); until then they are held, and they expire with the
 * owner-pending retention window (24 hours).
 */
export const NO_DESTINATION_HOLD = spoolSegment({ environmentUrl: '', owner: '' });
