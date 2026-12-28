/**
 * Which part of the spool a proxy walks: the spool root (destination-less sessions, as every version before) plus the
 * one destination segment that matches the proxy's own environment and owner. Another proxy's segment is never walked.
 */
import type { SSOAuth } from '@/providers/plugins/sso/auth/types.js';
import type { ProxyConfig, SessionAnalyticsDestination } from '../../proxy-types.js';
import { usableLoginFor } from '@/agents/core/destination-login.js';
import { readStoredDestination } from '@/cli/commands/shared/analytics-collection/stored-destination.js';
import { listSessionIds, withSpoolSegment } from './spool-paths.js';
import { claimSessionDestination, readSessionDestination } from './session-destination.js';
import { readStatus } from './session-status.js';

/**
 * The proxy's own segment: a session proxy's is its configured destination's; a background daemon's is its login's
 * `owner` on its environment (`syncApiUrl`, else the login's `apiUrl`). An explicit JWT login, an empty owner or no environment
 * matches no segment.
 */
export async function ownSpoolSegment(
  config: Pick<ProxyConfig, 'analyticsDestination' | 'syncApiUrl'> | undefined,
  credentials: SSOAuth | undefined,
  owner: string
): Promise<string | undefined> {
  // Dynamic: the destination module reaches the proxy's plugin registry, which loads this module.
  const { spoolSegment } = await import('@/cli/commands/shared/analytics-collection/destination.js');
  if (config?.analyticsDestination) return spoolSegment(config.analyticsDestination);
  if (!credentials || credentials.source === 'explicit') return undefined;
  // The same derivation as a session proxy's environment: the sync API URL, else the login's own API base (an SSO
  // daemon has no sync API URL), so a daemon of the same owner on the same environment walks the same segment.
  const environmentUrl = config?.syncApiUrl?.trim() || credentials.apiUrl?.trim();
  return environmentUrl && owner.trim() ? spoolSegment({ environmentUrl, owner: owner.trim() }) : undefined;
}

/**
 * The login a proxy may forward with. A session proxy (its config carries its destination) and a background daemon with
 * no stored destination forward with `credentials` as before. A background daemon with a stored destination
 * (`proxy connect`) forwards only with a login usable for it — its environment's API identity and its owner
 * (`usableLoginFor`, the hook's check) — and with none while the stored record is unreadable: `undefined` then, and
 * nothing is sent. Never throws.
 */
export async function forwardingLogin(
  config: Pick<ProxyConfig, 'analyticsDestination'> | undefined,
  credentials: SSOAuth | undefined
): Promise<SSOAuth | undefined> {
  if (!credentials || config?.analyticsDestination) return credentials;
  try {
    const stored = await readStoredDestination();
    if (stored.kind === 'none') return credentials;
    if (stored.kind === 'unreadable' || credentials.source === 'explicit') return undefined;
    return (await usableLoginFor(credentials, stored.value)) ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * What a background daemon replays of the batches hooks held with no destination at all (`NO_DESTINATION_HOLD`): their
 * binding and the project they are sent to, the stored destination's. Only once a destination is stored and for a
 * daemon that forwards with a login usable for it (the caller's `forwardingLogin`); `undefined` for a session proxy,
 * with none stored, an unreadable record or a stored destination without a project. Never throws.
 */
export async function noDestinationReplay(
  config: Pick<ProxyConfig, 'analyticsDestination'> | undefined
): Promise<{ fp: string; project: string } | undefined> {
  if (config?.analyticsDestination) return undefined;
  try {
    const stored = await readStoredDestination();
    const project = stored.kind === 'stored' ? stored.value.project.trim() : '';
    if (!project) return undefined;
    // Dynamic: the destination module reaches the proxy's plugin registry, which loads this module.
    const { NO_DESTINATION_HOLD } = await import('@/cli/commands/shared/analytics-collection/destination.js');
    return { fp: NO_DESTINATION_HOLD, project };
  } catch {
    return undefined;
  }
}

/**
 * Runs `visit` with the session ids of the spool root, then with those of `segment` inside that segment's scope (every
 * spool path the visit resolves is the segment's). No segment: the root only. `root: false` skips the root, for a walk
 * that may only touch its own segment.
 */
export async function walkSpool(
  segment: string | undefined,
  visit: (sessionIds: string[]) => Promise<void>,
  options: { root?: boolean } = {}
): Promise<void> {
  if (options.root !== false) await visit(await listSessionIds());
  if (segment) await withSpoolSegment(segment, async () => visit(await listSessionIds()));
}

/**
 * The destination of the sessions this proxy spools into `segment` when it replays held batches: a session proxy's
 * configured destination; for a background daemon the stored destination, only while `segment` is that destination's
 * own (the environment and owner hooks held its batches for). `undefined` otherwise: no segment, nothing stored, an
 * unreadable record, or a stored destination of another environment or owner. Never throws.
 */
export async function segmentDestination(
  config: Pick<ProxyConfig, 'analyticsDestination'> | undefined,
  segment: string | undefined
): Promise<SessionAnalyticsDestination | undefined> {
  if (!segment) return undefined;
  if (config?.analyticsDestination) return config.analyticsDestination;
  try {
    const stored = await readStoredDestination();
    if (stored.kind !== 'stored') return undefined;
    const { project, environmentUrl, owner } = stored.value;
    // Dynamic: the destination module reaches the proxy's plugin registry, which loads this module.
    const { spoolSegment } = await import('@/cli/commands/shared/analytics-collection/destination.js');
    return spoolSegment({ environmentUrl, owner }) === segment ? { project, environmentUrl, owner } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Records `destination` for every session of `segment` that has no destination record: a session a background daemon
 * spooled there from a held batch before replays recorded one. Without a record the tick holds such a session as
 * `analytics_endpoint_mismatch` until it is dropped. The record names the project the session's hooks were bound to,
 * else the stored one. A recorded destination is never replaced. Never throws.
 */
export async function recordMissingDestinations(segment: string, destination: SessionAnalyticsDestination): Promise<void> {
  try {
    await withSpoolSegment(segment, async () => {
      for (const sessionId of await listSessionIds()) {
        if (await readSessionDestination(sessionId)) continue;
        // The project the session's hooks were bound to wins over the stored one: a project change since then does not move it.
        const bound = (await readStatus(sessionId))?.project;
        await claimSessionDestination(sessionId, { ...destination, project: bound || destination.project });
      }
    });
  } catch {
    /* retried by the next tick */
  }
}
