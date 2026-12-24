import type { SSOAuth } from '../../../auth/types.js';
import { RECEIVER_OWNER_HASH, apiIdentity } from '@/agents/core/evidence/api-identity.js';
import { mergeIngestHeaders } from '@/agents/core/analytics-destination/ingest-headers.js';
import { spoolSegment } from '@/agents/core/analytics-destination/spool-segment.js';
import type { IngestDestination } from '@/agents/core/analytics-destination/stored-destination.js';
import { clientHeaders } from '../../../../../core/codemie-auth-helpers.js';
import { CLI_ANALYTICS_BASE } from '../../../sso.http-client.js';
import { areCredentialsStale } from './auth-state.js';
import { authHeadersFor, resolveAnalyticsEndpoint, type AnalyticsEndpoint } from './classification.js';
import { forwarderIdentity } from './spool-evidence.js';
import type { SessionAnalyticsDestination } from '../../proxy-types.js';

/** Context supplied by `resolveSessionEndpoint` to `Sender.resolveEndpoint`. */
export interface EndpointResolutionContext {
  inSegment: boolean;
  destination: SessionAnalyticsDestination | null;
}

/**
 * The attribution headers an ingest sender never adds: the platform takes owner and project from its trusted context
 * and ignores a client's (headers given with `--ingest-header` are the sender's own and are not touched here).
 */
const INGEST_STRIPPED_HEADERS: ReadonlySet<string> = new Set(['x-codemie-project', 'x-codemie-project-source']);
const SESSION_ID_HEADER = 'X-CodeMie-Session-Id';

/**
 * Who a forward pass sends as: the one object the forwarder, the policy fetch and the tick take in place of raw
 * credentials. It carries the route the analytics streams live under, the request headers, the evidence identity,
 * the spool segment, polymorphic wire-adaptation hooks, and what an authentication failure means.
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
  /** Whether the sender's credentials are currently stale and cannot send. */
  isStale(): boolean;
  /**
   * Whether the server's echoed `X-CodeMie-Bound-Project` satisfies this sender's consent verification:
   * login senders require case-insensitive equality with the frozen project; ingest senders accept any
   * reported bound project because the receiver owns project binding from its trusted context.
   */
  boundProjectAccepted(boundProject: string, recordedProject: string | undefined): boolean;
  /**
   * Adapts per-request attribution headers for this sender before sending: login senders pass them through
   * unchanged; ingest senders strip client project headers and guarantee `X-CodeMie-Session-Id` is present.
   */
  prepareAttributionHeaders(headers: Record<string, string>, sessionId: string): Record<string, string>;
  /** Resolves the analytics endpoint for a session under this sender. */
  resolveEndpoint(ctx: EndpointResolutionContext): Promise<AnalyticsEndpoint | null>;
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
    isStale: () => areCredentialsStale(),
    boundProjectAccepted: (boundProject, recordedProject) =>
      boundProject.toLowerCase() === (recordedProject ?? '').toLowerCase(),
    prepareAttributionHeaders: (headers) => headers,
    resolveEndpoint: ({ inSegment, destination }) => {
      if (!credentials) return Promise.resolve(null);
      if (!inSegment) return resolveAnalyticsEndpoint(credentials);
      return destination ? resolveAnalyticsEndpoint(credentials, destination) : Promise.resolve(null);
    },
    credentials,
  };
}

/**
 * The sender of an ingest destination: no login, so no Authorization, Cookie or project header except the static
 * headers the destination record carries (`--ingest-header`), which every request of the sender takes, the
 * classification-policy fetch included; a failed authentication is simply tried again on the next tick. The evidence
 * identity is the receiver's own owner when it assigns one, else none.
 */
export function ingestSender(record: IngestDestination): Sender {
  const routeBase = record.ingestUrl.replace(/\/+$/, '');
  const identity = record.receiverAssignsOwner
    ? { api_identity: apiIdentity(record.ingestUrl), owner_hash: RECEIVER_OWNER_HASH }
    : null;
  return {
    kind: 'ingest',
    routeBase: () => routeBase,
    headers: () => mergeIngestHeaders(clientHeaders(), record.ingestHeaders),
    identity,
    segment: spoolSegment({ environmentUrl: record.ingestUrl, owner: RECEIVER_OWNER_HASH }),
    onAuthFailure: 'retry',
    isStale: () => false,
    boundProjectAccepted: () => true,
    prepareAttributionHeaders: (headers, sessionId) => {
      const kept = Object.fromEntries(
        Object.entries(headers).filter(([name]) => !INGEST_STRIPPED_HEADERS.has(name.toLowerCase()))
      );
      // The receiver requires the session id on every batch (400 session_id_required without it), also for a legacy request.
      if (!Object.keys(kept).some((name) => name.toLowerCase() === SESSION_ID_HEADER.toLowerCase())) {
        kept[SESSION_ID_HEADER] = sessionId;
      }
      return kept;
    },
    resolveEndpoint: ({ destination }) =>
      Promise.resolve({ baseUrl: routeBase, identity, ...(destination?.project ? { project: destination.project } : {}) }),
  };
}

/** A login sender whose login is marked stale sends nothing; an ingest sender has no login to go stale. */
export const senderIsStale = (sender: Sender): boolean => sender.isStale();
