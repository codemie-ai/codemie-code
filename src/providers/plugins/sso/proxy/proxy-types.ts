/**
 * Proxy Types
 *
 * Type definitions for proxy system.
 */

import { IncomingHttpHeaders } from 'http';
import type { CodeMieConfigOptions } from '../../../../env/types.js';
import type { DesktopRepositoryResolver } from '../../../../telemetry/runtime/DesktopRepositoryResolver.js';
import type { SSOAuth } from '../auth/index.js';

/** A session's analytics destination as the spool records it: project, environment and login owner, no credentials. */
export interface SessionAnalyticsDestination {
  project: string;
  environmentUrl: string;
  owner: string;
  /** Whose collection the session belongs to: a CodeMie login (`login`) or an ingest URL (`ingest`). Absent = `login`. */
  collection?: 'login' | 'ingest';
  /** SHA-256 fingerprint of ingest identity fields (headers, project, receiverAssignsOwner) for spool segmentation. Never holds raw header values. */
  ingestBinding?: string;
}

/**
 * Proxy configuration
 */
export interface ProxyConfig {
  targetApiUrl: string;
  port?: number;
  host?: string;
  clientType?: string;
  timeout?: number;
  profile?: string;         // Profile name for traceability
  model?: string;
  provider?: string;
  integrationId?: string;
  sessionId?: string;
  version?: string;         // CLI version for metrics and headers
  profileConfig?: CodeMieConfigOptions; // Full profile config (read once at CLI level)
  authMethod?: 'sso' | 'jwt';  // Authentication method
  jwtToken?: string;             // JWT token (from CLI arg or env var)
  repository?: string;           // Repository name (parent/current format) for header injection
  branch?: string;               // Git branch at startup for header injection
  project?: string;              // CodeMie project name for header injection
  syncApiUrl?: string;           // Optional CodeMie API URL for analytics/session sync
  syncCodeMieUrl?: string;       // Optional CodeMie org URL for credential lookup
  gatewayKey?: string;           // Static bearer key for gateway/daemon mode
  /**
   * A session proxy's per-launch analytics key: its analytics intake accepts only `Authorization: Bearer <key>`. Kept
   * apart from `gatewayKey` so model routes stay open and the gateway plugin never sees it. Never logged.
   */
  analyticsKey?: string;
  /** Where a session proxy's analytics go: stamped on a session that has none recorded yet. No credentials. */
  analyticsDestination?: SessionAnalyticsDestination;
  /**
   * The local daemon's intake rule, asked once per hooks batch and per OTLP export: true when the team lead's
   * `--include-external` admits this platform and the sync settings load; a batch it answers false for is accepted and
   * not written.
   */
  localAnalyticsAdmits?: () => Promise<boolean>;
  /**
   * The ingest daemon's intake: each session is claimed for the ingest destination the background record names
   * (collection `ingest`, no project, the receiver's owner) and spooled into that destination's segment.
   */
  ingestIntake?: true;
  telemetryPollIntervalMs?: number;
  telemetryInactivityTimeoutMs?: number;
  /** Shared Desktop attribution resolver; its presence enables Desktop repository lookup. */
  desktopRepositoryResolver?: DesktopRepositoryResolver;
  triggerPoll?: () => Promise<void>;
  /**
   * When true, the server retries the SAME configured port on EADDRINUSE
   * (with short backoff) instead of falling back to a random port. Used by
   * the daemon's in-process restart so Claude Desktop's fixed URL keeps working.
   */
  pinnedPort?: boolean;
}

/**
 * Proxy context - shared state across interceptors
 */
export interface ProxyContext {
  requestId: string;
  sessionId: string;
  agentName: string;
  profile?: string;           // Profile name (e.g., 'default', 'work')
  provider?: string;          // Provider name (e.g., 'openai', 'ai-run-sso')
  model?: string;             // Model name (e.g., 'gpt-4', 'claude-3-5-sonnet')
  method: string;
  url: string;
  headers: Record<string, string>;
  requestBody: Buffer | null; // Changed to Buffer to preserve byte integrity
  requestStartTime: number;
  targetUrl?: string;
  remotePort?: number;        // TCP source port of the connecting client (used for process CWD lookup)
  /** The credential the auth-injection interceptor sent this request with. */
  sentAuth?: SSOAuth;
  metadata: Record<string, unknown>;
}

/**
 * Upstream response
 */
export interface UpstreamResponse {
  statusCode: number;
  statusMessage: string;
  headers: IncomingHttpHeaders;
  body: Buffer | null;
}
