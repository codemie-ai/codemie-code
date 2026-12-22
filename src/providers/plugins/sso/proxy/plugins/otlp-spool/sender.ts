import type { SSOAuth } from '../../../auth/types.js';
import { CLI_ANALYTICS_BASE } from '../../../sso.http-client.js';
import { authHeadersFor, type AnalyticsEndpoint } from './classification.js';
import { forwarderIdentity } from './spool-evidence.js';

/**
 * Who a forward pass sends as: the one object the forwarder, the policy fetch and the tick take in place of raw
 * credentials. It carries the route the analytics streams live under, the request headers, the evidence identity,
 * the spool segment and what an authentication failure means.
 */
export interface Sender {
  kind: 'login' | 'ingest';
  /** Analytics route base: login = resolved api base + CLI_ANALYTICS_BASE; ingest = ingestUrl. */
  routeBase(endpoint?: Pick<AnalyticsEndpoint, 'baseUrl'>): string;
  headers(): Record<string, string>;
  identity: { api_identity: string; owner_hash: string } | null;
  segment: string | undefined;
  /** `stale`: the login is marked stale and re-read. `retry`: the pass is simply tried again next tick. */
  onAuthFailure: 'stale' | 'retry';
  credentials?: SSOAuth;
}

/** The sender of a CodeMie login; `segment` is the proxy's own spool segment (`ownSpoolSegment`). */
export function loginSender(credentials: SSOAuth, segment: string | undefined): Sender {
  return {
    kind: 'login',
    routeBase: (endpoint) => `${(endpoint?.baseUrl ?? '').replace(/\/+$/, '')}${CLI_ANALYTICS_BASE}`,
    headers: () => authHeadersFor(credentials),
    identity: forwarderIdentity(credentials),
    segment,
    onAuthFailure: 'stale',
    credentials,
  };
}
