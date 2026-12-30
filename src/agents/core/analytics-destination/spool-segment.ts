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

/**
 * Canonical ingest receiver route base used for both spool segmentation and outgoing request construction:
 * trims surrounding whitespace, lowercases scheme + host with default port normalized (via WHATWG `URL`),
 * and strips trailing slashes while preserving path casing and interior path slashes.
 */
export function normalizeIngestUrl(environmentUrl: string): string {
  const trimmed = environmentUrl.trim();
  try {
    const u = new URL(trimmed);
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !u.hostname) {
      return trimmed.replace(/\/+$/, '');
    }
    const path = u.pathname.replace(/\/+$/, '');
    return `${u.protocol}//${u.host}${path}`;
  } catch {
    return trimmed.replace(/\/+$/, '');
  }
}

const canonicalIngestEnvironment = normalizeIngestUrl;

/** Ingest destination fields that define the spool segment identity (excludes secret header values, flush interval, consent, savedAt). */
export interface IngestSegmentInput {
  ingestUrl: string;
  project?: string;
  receiverAssignsOwner: boolean;
  ingestHeaders?: IngestHeaders;
}

/**
 * Deterministic SHA-256 fingerprint of an ingest destination's identity-bearing fields:
 * sorted normalized `ingestHeaders` names (lowercased, deduplicated), trimmed lowercased `project`,
 * and `receiverAssignsOwner`.
 *
 * Excludes secret header values (so rotating an expiring credential for the same receiver, project,
 * and owner mode keeps the same spool segment and active/resumed sessions continue draining seamlessly),
 * as well as `flushIntervalSeconds`, `consent`, and `savedAt`.
 */
export function ingestBindingFingerprint(d: Omit<IngestSegmentInput, 'ingestUrl'>): string {
  const headerNames = [...new Set(Object.keys(d.ingestHeaders ?? {}).map((name) => name.trim().toLowerCase()))].sort(
    (a, b) => (a < b ? -1 : a > b ? 1 : 0)
  );
  const project = d.project !== undefined ? d.project.trim().toLowerCase() : null;
  return createHash('sha256')
    .update(JSON.stringify({ headerNames, project, receiverAssignsOwner: d.receiverAssignsOwner }))
    .digest('hex');
}

/**
 * A filename-safe, deterministic spool folder name for one (environment, owner) pair — and optional
 * `ingestBinding` fingerprint for ingest destinations: `dest-` and a hash of the canonical tuple (the
 * environment's canonical URL — preserving interior path slashes for ingest destinations so they match
 * `ingestSender`'s wire `routeBase` — the trimmed lower-cased owner, and when present the ingest binding
 * digest), so a session proxy and a daemon that write the same environment or owner differently (a trailing
 * slash, letter case) name the same segment. The name holds no part of the owner's email, host, or header
 * values: the readable values live in the session's destination record (mode 0600).
 */
export function spoolSegment(d: { environmentUrl: string; owner: string; ingestBinding?: string }): string {
  const tuple = d.ingestBinding
    ? [canonicalIngestEnvironment(d.environmentUrl), d.owner.trim().toLowerCase(), d.ingestBinding]
    : [canonicalEnvironment(d.environmentUrl), d.owner.trim().toLowerCase()];
  return `dest-${createHash('sha256').update(JSON.stringify(tuple)).digest('hex').slice(0, 32)}`;
}

/**
 * Deterministic spool folder name for an ingest destination, binding the canonical ingest URL
 * (preserving interior path slashes), the receiver owner sentinel, and the SHA-256 fingerprint of
 * sorted normalized header names, project, and `receiverAssignsOwner`.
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
