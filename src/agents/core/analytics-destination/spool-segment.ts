/**
 * Pure spool-segment helpers shared by both `providers/` and `cli/commands/` without introducing upward dependencies.
 */
import { createHash } from 'node:crypto';
import { apiIdentity } from '@/agents/core/evidence/api-identity.js';

/** The environment as every side names it: its canonical API identity; an address that is not a URL, trimmed as it is. */
function canonicalEnvironment(environmentUrl: string): string {
  try {
    return apiIdentity(environmentUrl.trim());
  } catch {
    return environmentUrl.trim();
  }
}

/**
 * A filename-safe, deterministic spool folder name for one (environment, owner) pair: `dest-` and a hash of the
 * canonical pair (the environment's API identity, the trimmed lower-cased owner), so a session proxy and a daemon that
 * write the same environment or owner differently (a trailing slash, letter case) name the same segment. The name holds
 * no part of the owner's email or the host: the readable values live in the session's destination record (mode 0600).
 */
export function spoolSegment(d: { environmentUrl: string; owner: string }): string {
  const pair = [canonicalEnvironment(d.environmentUrl), d.owner.trim().toLowerCase()];
  return `dest-${createHash('sha256').update(JSON.stringify(pair)).digest('hex').slice(0, 32)}`;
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
