/**
 * Group `auth`: `login [--force]`, `logout`, `status`, `claims`. These are the only commands that do not need a
 * Graph token to be valid: they read, write or remove the shared token cache directly.
 */

import { readFile } from 'node:fs/promises';
import type { Command } from 'commander';
import { decodeJwtPayload, grantedScopes } from '../auth/scopes.js';
import { clearTokenCache, defaultCachePath, readTokenCache, type CacheLookup } from '../auth/token-store.js';
import { createTokenProvider, isGraphIssuedToken, performLogin, type LoginDeps } from '../auth/login.js';
import { getMsgraphEnv, type MsgraphEnv } from '../env.js';
import { invalidInput, notSignedIn } from '../errors.js';
import { processSink, runAction, writeJson, type OutputSink } from '../output.js';

/** What a test replaces; production passes none. */
export interface AuthGroupDeps {
  env?: MsgraphEnv;
  sink?: OutputSink;
  fetch?: typeof fetch;
  login?: LoginDeps;
}

function describeMissing(lookup: Extract<CacheLookup, { ok: false }>): string {
  switch (lookup.reason) {
    case 'client_mismatch':
      return 'The saved sign-in belongs to a different Microsoft client id.';
    case 'absent':
      return 'Not signed in to Microsoft Graph.';
    default:
      return 'The saved sign-in could not be read.';
  }
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null;
}

/**
 * Under the fake-Graph switch, logout removes only a test fixture's sign-in. The cache file is shared with the
 * `msgraph` skill, so a real Microsoft sign-in, or one it cannot tell apart from one (an opaque token), stays.
 */
async function refuseRealLogoutUnderFake(env: MsgraphEnv, path: string): Promise<void> {
  if (env.loginAllowed) return;
  let token: unknown;
  try {
    token = (JSON.parse(await readFile(path, 'utf8')) as { access_token?: unknown }).access_token;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
  }
  const fixture = typeof token === 'string' && decodeJwtPayload(token) !== null && !isGraphIssuedToken(token);
  if (!fixture) {
    throw invalidInput('The saved sign-in is a real Microsoft sign-in, which logout leaves alone while CODEMIE_MSGRAPH_TEST_GRAPH is set.', 'Unset CODEMIE_MSGRAPH_TEST_GRAPH to sign out.');
  }
}

/** A JWT time claim (seconds since the epoch) as an ISO instant, or null. */
function epochIso(value: unknown): string | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value < 253_402_300_800 ? new Date(value * 1000).toISOString() : null;
}

export function registerAuthGroup(parent: Command, deps: AuthGroupDeps = {}): void {
  const sink = deps.sink ?? processSink;
  const envOf = (): MsgraphEnv => deps.env ?? getMsgraphEnv();
  const loginDeps = (): LoginDeps => ({ ...(deps.fetch ? { fetch: deps.fetch } : {}), ...deps.login });
  const auth = parent.command('auth').description('Sign in to Microsoft 365 and inspect the saved sign-in');

  auth
    .command('login')
    .description('Sign in through the browser and save the token cache')
    .option('--force', 'Ask for a fresh login instead of the account picker')
    .option('--json', 'Print the stable JSON shape')
    .action(async (flags: { force?: boolean; json?: boolean }) =>
      runAction(flags.json === true, async () => {
        const env = envOf();
        const cache = await performLogin(env, { force: flags.force === true }, loginDeps());
        if (flags.json) {
          writeJson(sink, { status: 'signed_in', account: cache.username || null, client_id: env.clientId, expires_at: new Date(cache.expires_at * 1000).toISOString() });
          return;
        }
        sink.writeOut(`Signed in${cache.username ? ` as ${cache.username}` : ''}.\n`);
      }, sink)
    );

  auth
    .command('logout')
    .description('Remove the saved sign-in')
    .option('--json', 'Print the stable JSON shape')
    .action(async (flags: { json?: boolean }) =>
      runAction(flags.json === true, async () => {
        const path = deps.login?.cachePath ?? defaultCachePath();
        await refuseRealLogoutUnderFake(envOf(), path);
        await clearTokenCache({ path });
        if (flags.json) writeJson(sink, { status: 'signed_out' });
        else sink.writeOut('Signed out.\n');
      }, sink)
    );

  auth
    .command('status')
    .description('Show the saved sign-in: account, client id, tenant and expiry')
    .option('--json', 'Print the stable JSON shape')
    .action(async (flags: { json?: boolean }) =>
      runAction(flags.json === true, async () => {
        const env = envOf();
        const lookup = await readTokenCache(env.clientId, { path: deps.login?.cachePath ?? defaultCachePath() });
        if (!lookup.ok) throw notSignedIn(describeMissing(lookup));
        const { cache } = lookup;
        // readTokenCache keeps expires_at within year 9999, so this always formats.
        const expiresAt = new Date(cache.expires_at * 1000).toISOString();
        const expired = cache.expires_at * 1000 <= Date.now();
        // The tenant the token was issued in (`tid`); the configured authority (`common` by default) names none.
        const tenant = text(decodeJwtPayload(cache.access_token)?.tid) ?? null;
        if (flags.json) {
          writeJson(sink, { account: cache.username ?? null, client_id: env.clientId, tenant, authority: env.tenant, expires_at: expiresAt, expired });
          return;
        }
        sink.writeOut(
          `Account:   ${cache.username || '(unknown)'}\nClient ID: ${env.clientId}\nTenant:    ${tenant ?? '(unknown)'} (authority: ${env.tenant})\nExpires:   ${expiresAt}${expired ? ' (expired)' : ''}\n`
        );
      }, sink)
    );

  auth
    .command('claims')
    .description('Show the identity and device claims of the saved token')
    .option('--json', 'Print the stable JSON shape')
    .action(async (flags: { json?: boolean }) =>
      runAction(flags.json === true, async () => {
        const token = await createTokenProvider(envOf(), loginDeps()).getToken();
        const payload = decodeJwtPayload(token) ?? {};
        const amr = Array.isArray(payload.amr) ? payload.amr.filter((m): m is string => typeof m === 'string') : (text(payload.amr)?.split(',').map((m) => m.trim()) ?? []);
        const claims = {
          upn: text(payload.upn) ?? text(payload.preferred_username),
          tenant: text(payload.tid),
          oid: text(payload.oid),
          deviceid: text(payload.deviceid),
          join_type: text(payload.join_type),
          mdm_compliance_url: text(payload.mdm_compliance_url),
          issued_at: epochIso(payload.iat),
          expires_at: epochIso(payload.exp),
          amr,
          scopes: grantedScopes(token) ?? [],
        };
        if (flags.json) {
          writeJson(sink, claims);
          return;
        }
        sink.writeOut(
          [
            `UPN:       ${claims.upn ?? '(not present)'}`,
            `Tenant:    ${claims.tenant ?? '(not present)'}`,
            `Object ID: ${claims.oid ?? '(not present)'}`,
            `Device ID: ${claims.deviceid ?? '(not present)'}`,
            `Join type: ${claims.join_type ?? '(not present)'}`,
            `MDM URL:   ${claims.mdm_compliance_url ?? '(not present)'}`,
            `Issued:    ${claims.issued_at ?? '(not present)'}`,
            `Expires:   ${claims.expires_at ?? '(not present)'}`,
            `Auth:      ${claims.amr.join(', ') || '(not present)'}`,
            `Scopes:    ${claims.scopes.join(' ') || '(not present)'}`,
          ].join('\n') + '\n'
        );
      }, sink)
    );
}
