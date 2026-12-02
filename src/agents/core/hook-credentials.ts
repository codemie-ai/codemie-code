import { readState } from '@/cli/commands/proxy/daemon-manager.js';
import { afterState } from '@/cli/commands/proxy/cold-start-target.js';
import type { SSOCredentials } from '@/providers/core/types.js';
import { withVerifiedOwner } from '@/providers/core/credential-owner.js';
import { CodeMieSSO } from '@/providers/plugins/sso/sso.auth.js';
import { logger } from '@/utils/logger.js';
import type { AnalyticsDestination } from '@/cli/commands/shared/analytics-collection/destination.js';
import { readStoredDestination, type StoredDestination } from '@/cli/commands/shared/analytics-collection/stored-destination.js';
import { readsDaemonState } from './destination-source.js';
import { usableLoginFor } from './destination-login.js';
import { apiIdentity, ownerHash } from './evidence/api-identity.js';
import { resolveEmailFromCredentials } from './identity-resolver.js';

/**
 * Credentials the OTLP forwarder daemon will use, resolved in the short-lived hook process
 * so identity fields can be stamped at hook time.
 *
 * Mirrors the daemon's choice in `SSOProxy` (`sso.proxy.ts`): the analytics-sync credentials
 * first, then the target API credentials (`syncCredentials || credentials`). Daemon state
 * carries both URLs; `inspect-desktop.ts` uses the same `syncCodeMieUrl || targetUrl` pairing.
 * Keep the three in step. Only SSO is reachable here: the OTLP daemon is spawned without
 * `--auth-method`, so it always runs as `sso`.
 *
 * Side effect: `getStoredCredentials` clears expired SSO credentials, as it does at daemon start.
 *
 * A stored background destination (`proxy connect`) decides the background login by value: the login found at its login
 * address, taken only when it has the stored environment's API identity and the stored owner (`usableLoginFor`); no
 * daemon state or profile is read for it. An unreadable stored destination names no login. Only with none stored does
 * the daemon state decide, as below.
 *
 * With no daemon state (a daemon still starting) and only for a caller that asks (`recordedProfile`: the fresh-session
 * recovery of a start the daemon cannot take yet), the same two URLs come from the profile the hook cold start brings the
 * daemon up on: the connection record's (`afterState`), so the login stamped here is the one that daemon uses; with no
 * record there is none. A local-mode state names no upstream URL, so its credentials are `null`, as before.
 *
 * Carries the signed-in email (`withVerifiedOwner`) so oauth2-proxy logins have an owner.
 *
 * A hook whose `destination` is not the background daemon's reads no daemon state: a session-proxy destination names the
 * stored login of its environment when that login's verified email is its owner, and a do-not-send destination (`none`)
 * names none.
 *
 * Never throws; `null` makes identity fall through to the git, codemie_cli and os tiers.
 */
export async function resolveHookCredentials(
  opts: { recordedProfile?: boolean; destination?: AnalyticsDestination | null } = {}
): Promise<SSOCredentials | null> {
  try {
    if (!readsDaemonState(opts.destination)) return await credentialsOfDestination(opts.destination);
    const stored = await readStoredDestination();
    if (stored.kind === 'unreadable') return null;
    if (stored.kind === 'stored') return await credentialsOfStoredDestination(stored.value);
    const state = (await readState()) ?? (opts.recordedProfile ? await urlsOfRecordedProfile() : null);
    const sso = new CodeMieSSO();
    const syncCredentials = state?.syncCodeMieUrl ? await sso.getStoredCredentials(state.syncCodeMieUrl) : null;
    const credentials =
      syncCredentials ?? (state?.targetUrl ? await sso.getStoredCredentials(state.targetUrl) : null);
    return credentials ? await withVerifiedOwner(credentials) : null;
  } catch (error) {
    logger.debug(`[hook-credentials] credential lookup failed: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

/** The login at the stored destination's login address, when it is usable for that destination. */
async function credentialsOfStoredDestination(stored: StoredDestination): Promise<SSOCredentials | null> {
  if (!stored.loginUrl) return null;
  return usableLoginFor(await new CodeMieSSO().getStoredCredentials(stored.loginUrl), stored);
}

/**
 * The login of a destination that is not the daemon's: the one stored for its environment, and only when that login's
 * own verified email is the destination's owner. The owner is an env-supplied value (or a spool record): it selects the
 * login, it never replaces the stored login's email. A stored login of another account, or one whose email cannot be
 * verified, names no login (`null`): the session is then held for its owner, not stamped.
 * The store is keyed by the CodeMie URL's protocol and host, so an environment on the CodeMie host
 * (`.../code-assistant-api`) finds the login directly. An API base on another host does not: then the login is looked
 * up as the launcher looked it up, by the launch's `CODEMIE_URL` (inherited by the hook process), and taken only when
 * its API base is that environment.
 */
async function credentialsOfDestination(destination: AnalyticsDestination | null | undefined): Promise<SSOCredentials | null> {
  if (destination?.source !== 'session-proxy' || !destination.environmentUrl || !destination.owner) return null;
  const sso = new CodeMieSSO();
  const launchCodeMieUrl = process.env.CODEMIE_URL?.trim();
  const stored =
    (await sso.getStoredCredentials(destination.environmentUrl)) ??
    (launchCodeMieUrl ? loginOfEnvironment(await sso.getStoredCredentials(launchCodeMieUrl), destination.environmentUrl) : null);
  if (!stored) return null;
  const credentials = await withVerifiedOwner(stored);
  const email = resolveEmailFromCredentials(credentials);
  if (!email || ownerHash(email) !== ownerHash(destination.owner)) {
    logger.debug('[hook-credentials] the stored login is not the destination owner; no login named');
    return null;
  }
  return credentials;
}

/** `credentials` when its API base is `environmentUrl` (compared as the forwarder does: canonical API identity). */
function loginOfEnvironment(credentials: SSOCredentials | null, environmentUrl: string): SSOCredentials | null {
  if (!credentials?.apiUrl) return null;
  try {
    return apiIdentity(credentials.apiUrl) === apiIdentity(environmentUrl) ? credentials : null;
  } catch {
    return null;
  }
}

/**
 * The URLs the daemon of the profile the hook cold start uses starts with (`config.codeMieUrl` for sync, `config.baseUrl`
 * for the target): the recorded profile, as the cold start does; none with no connection record. Only for a home with a
 * connection record and no stored destination, and only after `readState()` found no state, so the state step of the
 * order does not apply.
 */
async function urlsOfRecordedProfile(): Promise<{ syncCodeMieUrl?: string; targetUrl?: string } | null> {
  const target = await afterState();
  if (!target) return null;
  // Lazy: the cold start pulls in the whole connect machinery, which ordinary hooks never need.
  const coldStart = await import('@/cli/commands/proxy/otlp-cold-start.js');
  const { config } = await coldStart.resolveColdStartProfile(target.profile);
  // A blank baseUrl starts no daemon, so there is no login to name.
  return config?.baseUrl?.trim() ? { syncCodeMieUrl: config.codeMieUrl, targetUrl: config.baseUrl } : null;
}
