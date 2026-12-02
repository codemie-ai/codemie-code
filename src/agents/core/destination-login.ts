import type { SSOCredentials } from '@/providers/core/types.js';
import { withVerifiedOwner } from '@/providers/core/credential-owner.js';
import { logger } from '@/utils/logger.js';
import { apiIdentity, ownerHash } from './evidence/api-identity.js';
import { resolveEmailFromCredentials } from './identity-resolver.js';

/**
 * `credentials` with its verified owner when that login is usable for `destination`: its API base has the destination
 * environment's canonical API identity and its own verified email is the destination's owner (compared by owner hash).
 * `null` otherwise — no login, a login for another environment, another account, or an email that cannot be verified —
 * and then nothing is sent for that destination. The one check for the stored background destination, shared by the
 * hook (`resolveHookCredentials`) and the daemon's forwarding login. Kept free of the connect machinery. Never throws.
 */
export async function usableLoginFor(
  credentials: SSOCredentials | null | undefined,
  destination: { environmentUrl: string; owner: string }
): Promise<SSOCredentials | null> {
  try {
    if (!credentials?.apiUrl || !destination.environmentUrl || !destination.owner) return null;
    if (apiIdentity(credentials.apiUrl) !== apiIdentity(destination.environmentUrl)) {
      logger.debug('[destination-login] the login is for another environment than the destination; no login named');
      return null;
    }
    const verified = await withVerifiedOwner(credentials);
    const email = resolveEmailFromCredentials(verified);
    if (!email || ownerHash(email) !== ownerHash(destination.owner)) {
      logger.debug('[destination-login] the login is not the destination owner; no login named');
      return null;
    }
    return verified;
  } catch (error) {
    logger.debug(`[destination-login] login check failed: ${error instanceof Error ? error.name : 'error'}`);
    return null;
  }
}
