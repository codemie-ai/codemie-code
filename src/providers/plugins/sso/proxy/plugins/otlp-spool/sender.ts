import type { SSOAuth } from '../../../auth/types.js';
import { RECEIVER_OWNER_HASH, apiIdentity } from '@/agents/core/evidence/api-identity.js';
import type { IngestDestination } from '@/cli/commands/shared/analytics-collection/stored-destination.js';
import { clientHeaders } from '../../../../../core/codemie-auth-helpers.js';
import { CLI_ANALYTICS_BASE } from '../../../sso.http-client.js';
import { areCredentialsStale } from './auth-state.js';
import { authHeadersFor, type AnalyticsEndpoint } from './classification.js';
import { forwarderIdentity } from './spool-evidence.js';
import { mergeIngestHeaders } from '@/cli/commands/shared/analytics-collection/ingest-headers.js';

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
  /**
   * The destination itself proves every session sent to it belongs to the tracked project, so no hook has to stamp the
   * session first: the daemon neither holds it `stamp_pending` nor skips an OTLP-only session (completeness-gate.ts
   * INVARIANT). Set only by an ingest sender whose record is receiver-owned, names a project (project-scoped wiring:
   * one folder) and carries the work consent. Never set for a login sender: there the hook is the proof.
   */
  tracksEverySession?: true;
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

/**
 * The sender of an ingest destination: no login, so no Authorization, Cookie or project header except the static
 * headers the destination record carries (`--ingest-header`), which every request of the sender takes, the
 * classification-policy fetch included; a failed authentication is simply tried again on the next tick. The evidence identity is the receiver's own owner when it
 * assigns one, else none.
 *
 * `tracksEverySession` (a deliberate relaxation of the hook-stamp rule, for this destination only): when the receiver
 * assigns the owner, the record names a project and the work consent is "yes", the destination is a single-folder,
 * project-scoped connection whose receiver takes owner and project from its own session record, never from the client.
 * No hook has to prove the folder belongs to a tracked project: the only folder that can run the agent is the one
 * connected. A login sender keeps the rule: its folders are an allowlist the hook enforces, and OTLP carries no cwd.
 */
export async function ingestSender(record: IngestDestination): Promise<Sender> {
  // Dynamic: the destination module reaches the proxy's plugin registry, which loads this module.
  const { spoolSegment } = await import('@/cli/commands/shared/analytics-collection/destination.js');
  const routeBase = record.ingestUrl.replace(/\/+$/, '');
  return {
    kind: 'ingest',
    routeBase: () => routeBase,
    headers: () => mergeIngestHeaders(clientHeaders(), record.ingestHeaders),
    identity: record.receiverAssignsOwner ? { api_identity: apiIdentity(record.ingestUrl), owner_hash: RECEIVER_OWNER_HASH } : null,
    segment: spoolSegment({ environmentUrl: record.ingestUrl, owner: RECEIVER_OWNER_HASH }),
    onAuthFailure: 'retry',
    ...(record.receiverAssignsOwner && record.project !== undefined && record.consent === 'yes' ? { tracksEverySession: true as const } : {}),
  };
}

/** A login sender whose login is marked stale sends nothing; an ingest sender has no login to go stale. */
export const senderIsStale = (sender: Sender): boolean => sender.kind === 'login' && areCredentialsStale();
