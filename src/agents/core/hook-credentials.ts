import { readState } from '@/cli/commands/proxy/daemon-manager.js';
import { afterState } from '@/cli/commands/proxy/cold-start-target.js';
import { withVerifiedOwner } from '@/providers/core/credential-owner.js';
import { resolveSSOAuthForUrl } from '@/providers/plugins/sso/auth/index.js';
import type { SSOAuth } from '@/providers/plugins/sso/auth/types.js';
import { logger } from '@/utils/logger.js';

/**
 * Credentials the OTLP forwarder daemon will use, resolved in the short-lived hook process
 * so identity fields can be stamped at hook time.
 *
 * Mirrors the daemon's choice in `SSOProxy` (`sso.proxy.ts`): the analytics-sync credentials
 * first, then the target API credentials (`syncCredentials || credentials`). Daemon state
 * carries both URLs; `inspect-desktop.ts` uses the same `syncCodeMieUrl || targetUrl` pairing.
 * Keep the three in step. Only SSO is reachable here: the OTLP daemon is spawned without
 * `--auth-method`, so it always runs as `sso`. Both stored SSO credential types resolve here:
 * cookies, and the JWT a reverse proxy in front of the backend issued instead.
 *
 * Side effect: the resolver clears expired SSO credentials, as it does at daemon start.
 *
 * With no daemon state (a daemon still starting) and only for a caller that asks (`recordedProfile`: the fresh-session
 * recovery of a start the daemon cannot take yet), the same two URLs come from the profile the hook cold start brings the
 * daemon up on: with no state, `coldStartTarget`'s order is the connection record, then the working directory's profile
 * (`afterState`), so the login stamped here is the one that daemon uses. A local-mode state names no upstream URL, so
 * its credentials are `null`, as before.
 *
 * Carries the signed-in email (`withVerifiedOwner`) so oauth2-proxy logins have an owner.
 *
 * Never throws; `null` makes identity fall through to the git, codemie_cli and os tiers.
 */
export async function resolveHookCredentials(opts: { recordedProfile?: boolean } = {}): Promise<SSOAuth | null> {
  try {
    const state = (await readState()) ?? (opts.recordedProfile ? await urlsOfRecordedProfile() : null);
    const syncAuth = state?.syncCodeMieUrl ? await resolveSSOAuthForUrl(state.syncCodeMieUrl) : null;
    const auth = syncAuth ?? (state?.targetUrl ? await resolveSSOAuthForUrl(state.targetUrl) : null);
    return auth ? await withVerifiedOwner(auth) : null;
  } catch (error) {
    logger.debug(`[hook-credentials] credential lookup failed: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

/**
 * The URLs the daemon of the profile the hook cold start uses starts with (`config.codeMieUrl` for sync, `config.baseUrl`
 * for the target): the recorded profile, or with no connection record the working directory's profile, as the cold start
 * does. Called only after `readState()` found no state, so the state step of the order does not apply.
 */
async function urlsOfRecordedProfile(): Promise<{ syncCodeMieUrl?: string; targetUrl?: string } | null> {
  const target = await afterState(process.cwd());
  // Lazy: the cold start pulls in the whole connect machinery, which ordinary hooks never need.
  const coldStart = await import('@/cli/commands/proxy/otlp-cold-start.js');
  const config = target.kind === 'record'
    ? (await coldStart.resolveColdStartProfile(target.profile)).config
    : await coldStart.loadWorkingDirectoryProfile();
  // A blank baseUrl starts no daemon, so there is no login to name.
  return config?.baseUrl?.trim() ? { syncCodeMieUrl: config.codeMieUrl, targetUrl: config.baseUrl } : null;
}
