import type { AnalyticsDestination } from '@/cli/commands/shared/analytics-collection/destination.js';
import { resolveHookCredentials } from '../hook-credentials.js';
import { resolveEmailFromCredentials } from '../identity-resolver.js';
import { apiIdentity, ownerHash } from './api-identity.js';

/**
 * The signed-in owner and backend, as the stamp keys them; null when either cannot be established. A hook's
 * `destination` names the login as the stamp does (no daemon state for a session-proxy one). Never throws.
 *
 * `recordedProfile` is for the account commands (`consent grant|revoke|list`, `analytics resend`) and the reports that
 * name the same account (`analytics status`, the session list, `proxy doctor`), not hooks: with no
 * daemon state (a proxy stopped by `proxy stop`) and no stored destination, they name the login of the profile the next
 * start brings the daemon up on (the connection record's), as `backgroundDestination()` does (EPMCDME-17925).
 */
export async function currentEvidenceIdentity(
  destination?: AnalyticsDestination | null,
  opts: { recordedProfile?: boolean } = {}
): Promise<{ api_identity: string; owner_hash: string } | null> {
  try {
    const auth = await resolveHookCredentials({ destination, recordedProfile: opts.recordedProfile === true });
    if (!auth?.apiUrl) return null;
    const email = resolveEmailFromCredentials(auth);
    if (!email) return null;
    return { api_identity: apiIdentity(auth.apiUrl), owner_hash: ownerHash(email) };
  } catch {
    return null;
  }
}
