/**
 * SSO Metrics Sender
 *
 * SSO-specific utility for sending metrics to CodeMie API.
 * Provides high-level methods for different metric types:
 * - Session start metrics
 * - Session end metrics
 * - Aggregated session metrics
 *
 * Used by:
 * - SSO metrics sync proxy plugin (aggregated metrics sync)
 * - BaseAgentAdapter (session lifecycle for ai-run-sso)
 *
 * IMPORTANT: This is an SSO provider capability, not a generic metrics capability.
 * Only works with ai-run-sso provider which provides authentication cookies.
 */

import type {
  SessionMetric,
  MetricsApiConfig,
  MetricsSyncResponse,
  MetricsApiError,
  SessionLifecycleAttributes,
} from './metrics-types.js';
import { METRICS_KEEP_LIST } from './metrics-types.js';
import type { Session } from '../../../../../../agents/core/session/types.js';
import type { MCPConfigSummary, ExtensionsScanSummary } from '../../../../../../agents/core/types.js';
import { logger } from '../../../../../../utils/logger.js';
import { detectGitBranch } from '../../../../../../utils/processes.js';
import { existsSync } from 'node:fs';
import { extractRepository } from '../../../../../../utils/paths.js';
import { encodeAttributionHeader, rawProjectHeader } from '../../../../../../utils/header-value.js';
import { reduceBranch, reduceRecord } from '@/agents/core/analytics-reduction.js';
import { keyedDigest } from '@/agents/core/analytics-event-key.js';
import type { ReductionScope } from '@/agents/core/event-fields/identity-fields.js';
import { isReductionOn, readOptedInProjects } from '@/utils/analytics-reduction-setting.js';
import { clearAnalyticsAuthStatus } from '@/utils/analytics-auth-status.js';
import { CODEMIE_ENDPOINTS } from '../../../sso.http-client.js';
import { SyncStoppedError, type SyncBounds } from '../../../../../../agents/core/session/BaseProcessor.js';
import { backoffWithin, boundedRequest, newRequestGroup, noteAuthFailure, throwIfStopped, type RequestGroup, type RequestOutcome } from '../../bounded-request.js';
import { CodeMieError } from '../../../../../../utils/errors.js';
import { markAuthInvalidUnlessSuperseded } from '../../analytics-auth-marker.js';
import type { CredentialsSupersededCheck } from '../../cookie-auth.js';

/**
 * The metric as it is posted: when prompt reduction is on for the session's working directory (read now,
 * never cached), the branch is cut to its ticket keys and every field off the keep-list is redacted.
 * Returns the given metric untouched when reduction is off. Never mutates its input.
 */
async function reduceMetric(metric: SessionMetric, workingDirectory?: string): Promise<SessionMetric> {
  let scope: ReductionScope = { configDirs: [], projectUnknown: false };
  if (workingDirectory) {
    try {
      // Lazy: identity-fields pulls in ConfigLoader and the proxy graph, which cycles back to the plugin registry
      const { findReductionScope } = await import('@/agents/core/event-fields/identity-fields.js');
      scope = await findReductionScope(workingDirectory);
    } catch {
      scope = { configDirs: [workingDirectory], projectUnknown: false };
    }
  }
  let reduce = await isReductionOn(scope);
  if (!reduce && (!workingDirectory || !existsSync(workingDirectory))) {
    // No project to read (none given, or its directory is gone): reduce when any project opted in, rather than
    // sending that project's session unreduced.
    const optedIn = await readOptedInProjects();
    reduce = optedIn === 'unreadable' || optedIn.length > 0;
  }
  if (!reduce) {
    return metric;
  }
  const rawBranch = metric.attributes.branch;
  const attributes: Record<string, unknown> = { ...metric.attributes, branch: reduceBranch(rawBranch) };
  const deltaId = metric.attributes.delta_id;
  if (deltaId !== undefined) {
    // delta_id ends in `:<branch>`; swap the branch for a keyed digest (not a plain hash, branch names are guessable)
    const suffix = `:${rawBranch}`;
    attributes.delta_id = deltaId.endsWith(suffix)
      ? `${deltaId.slice(0, -suffix.length)}:${keyedDigest(rawBranch).slice(0, 12)}`
      : deltaId;
  }
  return { ...metric, attributes: reduceRecord(attributes, METRICS_KEEP_LIST) as unknown as SessionMetric['attributes'] };
}

interface MetricsRequestError extends Error {
  statusCode?: number;
  response?: unknown;
  responseText?: string;
  /** True when the server rejected the provided credentials (401 or an HTML SSO login page) */
  isAuthFailure?: boolean;
  /** What the request came to (see RequestOutcome); `rejected` makes the delta terminal */
  outcome?: RequestOutcome;
}

/** A metric whose retries all failed: the last try's `outcome` and the error it ended with, as its `cause`. */
export class MetricsRetryExhaustedError extends CodeMieError {
  readonly outcome: RequestOutcome | undefined;

  constructor(retries: number, lastError: Error | undefined) {
    super(`Failed after ${retries} retries: ${lastError?.message}`);
    this.name = 'MetricsRetryExhaustedError';
    this.cause = lastError;
    this.outcome = (lastError as MetricsRequestError | undefined)?.outcome;
  }
}

/**
 * Low-level HTTP client for sending metrics to CodeMie API
 * Features:
 * - Exponential backoff retry
 * - SSO cookie authentication or apiKey authentication
 * - JSON batch sending
 * - Error classification (retryable vs non-retryable)
 */
class MetricsApiClient {
  private readonly config: Required<Omit<MetricsApiConfig, 'deadlineMs' | 'abortSignal' | 'credentialsSuperseded'>> & Pick<MetricsApiConfig, 'credentialsSuperseded'>;
  private readonly bounds: SyncBounds;

  constructor(config: MetricsApiConfig) {
    this.config = {
      baseUrl: config.baseUrl,
      cookies: config.cookies || '',
      apiKey: config.apiKey || '',
      jwtToken: config.jwtToken || '',
      timeout: config.timeout || 30000,
      retryAttempts: config.retryAttempts ?? 3,
      retryDelays: config.retryDelays || [1000, 2000, 5000],
      version: config.version || process.env.CODEMIE_CLI_VERSION || 'unknown',
      clientType: config.clientType || 'codemie-cli',
      credentialsSuperseded: config.credentialsSuperseded
    };
    this.bounds = { deadlineMs: config.deadlineMs, abortSignal: config.abortSignal };
  }

  async sendMetric(metric: SessionMetric): Promise<MetricsSyncResponse> {
    let lastError: Error | undefined;
    // The tries of this metric are one logical request: only the last try's outcome counts for the caller's attempt
    const group = newRequestGroup();

    for (let attempt = 0; attempt <= this.config.retryAttempts; attempt++) {
      try {
        if (attempt > 0) {
          const delay = this.config.retryDelays[attempt - 1] || 5000;
          logger.debug(`[MetricsApiClient] Retry attempt ${attempt} after ${delay}ms`);
          await backoffWithin(delay, this.bounds);
        }
        throwIfStopped(this.bounds);

        const response = await this.sendRequest(metric, group);
        // Server accepted our credentials — clear any stale invalid-auth marker
        await clearAnalyticsAuthStatus();
        return response;

      } catch (error) {
        if (error instanceof SyncStoppedError) {
          logger.info(`[MetricsApiClient] Stopped (${error.reason}) at attempt ${attempt + 1}; the metric stays unsent`);
          throw error;
        }
        lastError = error as Error;
        const errorMessage = error instanceof Error ? error.message : String(error);
        const errorName = error instanceof Error ? error.name : 'Unknown';
        const statusCode = (error as MetricsRequestError).statusCode;

        // Record credential rejections (401 or an HTML SSO login page) so the
        // hook auth gate can prompt the user to re-authenticate
        if ((error as MetricsRequestError).isAuthFailure) {
          noteAuthFailure(this.bounds.abortSignal);
          await markAuthInvalidUnlessSuperseded({
            reason: statusCode ? `HTTP ${statusCode}: ${errorMessage}` : errorMessage,
            baseUrl: this.config.baseUrl,
            cookies: this.config.cookies,
            apiKey: this.config.apiKey,
            jwtToken: this.config.jwtToken,
            credentialsSuperseded: this.config.credentialsSuperseded
          });
        }

        if (!this.isRetryable(error as Error)) {
          logger.error(`[MetricsApiClient] Non-retryable error [${errorName}]: ${errorMessage}${statusCode ? ` (HTTP ${statusCode})` : ''}`);
          throw error;
        }

        logger.warn(`[MetricsApiClient] Attempt ${attempt + 1} failed [${errorName}]: ${errorMessage}${statusCode ? ` (HTTP ${statusCode})` : ''}`);
      }
    }

    throw new MetricsRetryExhaustedError(this.config.retryAttempts, lastError);
  }

  private async sendRequest(metric: SessionMetric, group: RequestGroup): Promise<MetricsSyncResponse> {
    const url = `${this.config.baseUrl}${CODEMIE_ENDPOINTS.METRICS}`;
    const body = JSON.stringify(metric);

    logger.debug('[MetricsApiClient] Sending metric payload', {
      url,
      authMode: this.config.apiKey ? 'apiKey' : this.config.cookies ? 'cookies' : this.config.jwtToken ? 'jwtToken' : 'none',
      metricName: metric.name,
      attributes: {
        agent: metric.attributes.agent,
        agent_version: metric.attributes.agent_version,
        codemie_client: metric.attributes.codemie_client,
        llm_model: 'llm_model' in metric.attributes ? metric.attributes.llm_model : undefined,
        repository: metric.attributes.repository,
        session_id: metric.attributes.session_id,
        branch: metric.attributes.branch,
        project: metric.attributes.project,
        count: metric.attributes.count,
        session_duration_ms: 'session_duration_ms' in metric.attributes
          ? metric.attributes.session_duration_ms
          : undefined,
        total_user_prompts: 'total_user_prompts' in metric.attributes
          ? metric.attributes.total_user_prompts
          : undefined,
        total_tool_calls: 'total_tool_calls' in metric.attributes
          ? metric.attributes.total_tool_calls
          : undefined,
        successful_tool_calls: 'successful_tool_calls' in metric.attributes
          ? metric.attributes.successful_tool_calls
          : undefined,
        failed_tool_calls: 'failed_tool_calls' in metric.attributes
          ? metric.attributes.failed_tool_calls
          : undefined,
        tool_names: 'tool_names' in metric.attributes ? metric.attributes.tool_names : undefined,
        files_created: 'files_created' in metric.attributes ? metric.attributes.files_created : undefined,
        files_modified: 'files_modified' in metric.attributes ? metric.attributes.files_modified : undefined,
        files_deleted: 'files_deleted' in metric.attributes ? metric.attributes.files_deleted : undefined,
        total_lines_added: 'total_lines_added' in metric.attributes ? metric.attributes.total_lines_added : undefined,
        total_lines_removed: 'total_lines_removed' in metric.attributes ? metric.attributes.total_lines_removed : undefined,
      },
    });

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'User-Agent': `codemie-cli/${this.config.version}`,
      'X-CodeMie-CLI': `codemie-cli/${this.config.version}`,
      'X-CodeMie-Client': this.config.clientType,
      ...(metric.attributes.repository != null && { 'X-CodeMie-Repository': encodeAttributionHeader(metric.attributes.repository) }),
      ...(metric.attributes.branch != null && { 'X-CodeMie-Branch': encodeAttributionHeader(metric.attributes.branch) }),
      ...(metric.attributes.project && rawProjectHeader(metric.attributes.project) !== undefined && { 'X-CodeMie-Project': metric.attributes.project })
    };

    if (this.config.apiKey) {
      headers['user-id'] = this.config.apiKey;
    } else if (this.config.cookies) {
      headers['Cookie'] = this.config.cookies;
    } else if (this.config.jwtToken) {
      headers['authorization'] = `Bearer ${this.config.jwtToken}`;
    }

    const request = boundedRequest(this.config.timeout, this.bounds, group);
    let answered = false;

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers,
        body,
        signal: request.signal
      });

      const responseText = await response.text();
      answered = true;
      let data: MetricsSyncResponse | MetricsApiError;
      try {
        data = parseMetricsResponse(responseText, response.status, response.headers.get('content-type'));
      } catch (error) {
        (error as MetricsRequestError).outcome = request.noteAnswer(response.status, false, false);
        throw error;
      }
      const outcome = request.noteAnswer(response.status, true, response.ok && (data as MetricsSyncResponse | null)?.success === true, data);

      if (!response.ok) {
        if ('code' in data && 'details' in data) {
          const errorData = data as MetricsApiError;
          let errorMessage = `API returned ${response.status}: ${errorData.message}`;
          if (errorData.details) errorMessage += `\nDetails: ${errorData.details}`;
          if (errorData.help) errorMessage += `\nHelp: ${errorData.help}`;

          const error = new Error(errorMessage) as MetricsRequestError;
          error.statusCode = response.status;
          error.response = data;
          error.isAuthFailure = response.status === 401 && outcome === 'auth';
          error.outcome = outcome;
          throw error;
        }

        const errorMessage = 'message' in data ? data.message : response.statusText;
        const error = new Error(`API returned ${response.status}: ${errorMessage}`) as MetricsRequestError;
        error.statusCode = response.status;
        error.response = data;
        error.isAuthFailure = response.status === 401 && outcome === 'auth';
        error.outcome = outcome;
        throw error;
      }

      const successData = data as MetricsSyncResponse;
      logger.debug(`[MetricsApiClient] Response from ${url}: success=${successData.success}, message="${successData.message}"`);

      if (typeof successData.success !== 'boolean') {
        const error = new Error(`API returned malformed metrics response: missing boolean success`) as MetricsRequestError;
        error.statusCode = response.status;
        error.response = data;
        error.outcome = outcome;
        throw error;
      }

      if (!successData.success) {
        const error = new Error(`API reported failure: ${successData.message}`) as MetricsRequestError;
        error.statusCode = response.status;
        error.response = data;
        error.outcome = outcome;
        throw error;
      }

      logger.info(`[MetricsApiClient] Successfully sent metric: ${successData.message}`);
      return successData;

    } catch (error) {
      if (!answered) (error as MetricsRequestError).outcome = request.noteOutcome(error);
      if ((error as Error).name === 'AbortError') {
        const stopReason = request.stopReason();
        if (stopReason) {
          throw new SyncStoppedError(stopReason);
        }
        throw new Error(`Request timeout after ${this.config.timeout}ms`);
      }
      throw error;
    } finally {
      request.dispose();
    }
  }

  private isRetryable(error: Error): boolean {
    const statusCode = (error as MetricsRequestError).statusCode;
    if (!statusCode) return true;  // Network errors
    if (statusCode >= 500 || statusCode === 429) return true;  // Server errors and rate limit
    return false;  // 4xx errors (except 429)
  }
}

function parseMetricsResponse(
  responseText: string,
  statusCode: number,
  contentType: string | null
): MetricsSyncResponse | MetricsApiError {
  try {
    return JSON.parse(responseText) as MetricsSyncResponse | MetricsApiError;
  } catch {
    const excerpt = responseText.trim().slice(0, 240);
    const error = new Error(
      `API returned non-JSON metrics response (HTTP ${statusCode}, content-type=${contentType || 'unknown'}): ${excerpt}`
    ) as MetricsRequestError;
    error.statusCode = statusCode;
    error.responseText = excerpt;
    // fetch follows the redirect of expired cookies, so the SSO login page lands as a 2xx HTML page
    // (Keycloak answers HTTP 200 + login HTML); an HTML 4xx / 5xx is a proxy's or WAF's own error page
    // (413, a 403 block page, a 502), a failing server's answer, not rejected credentials
    const isHtml = Boolean(contentType?.includes('text/html'));
    error.isAuthFailure = statusCode === 401 || (isHtml && statusCode >= 200 && statusCode < 300);
    throw error;
  }
}

/**
 * Session start status object with reason
 */
export interface SessionStartStatus {
  status: 'started' | 'failed';
  reason?: string;  // Optional reason (e.g., "startup", error message)
}

/**
 * Session end status object with reason
 */
export interface SessionEndStatus {
  status: 'completed' | 'failed' | 'interrupted';
  reason?: string;  // Optional reason (e.g., "exit", "logout", error message)
}

/**
 * Session lifecycle error
 */
export interface SessionError {
  type: string;      // Error type (e.g., 'spawn_error', 'metrics_error', 'network_error')
  message: string;   // Error message
  code?: string;     // Error code (optional)
}

export interface MetricsSenderOptions {
  baseUrl: string;
  cookies?: string;
  apiKey?: string;    // API key for localhost development (user-id header)
  jwtToken?: string;  // JWT bearer token, used instead of cookies (reverse-proxy-stripped-cookies fallback)
  timeout?: number;
  /** RETRIES after the first request (0 = one request, no retry); default 3 */
  retryAttempts?: number;
  version?: string;
  clientType?: string;
  dryRun?: boolean;  // Dry-run mode: log metrics without sending
  /** Epoch ms past which no attempt or backoff starts (see MetricsApiConfig.deadlineMs) */
  deadlineMs?: number;
  /** Aborts the request in flight and the backoff (see MetricsApiConfig.abortSignal) */
  abortSignal?: AbortSignal;
  credentialsSuperseded?: CredentialsSupersededCheck;
}

/**
 * High-level metrics sender for SSO provider
 * Wraps MetricsApiClient with convenience methods
 */
export class MetricsSender {
  /**
   * Metric name constants
   * - METRIC_SESSION_TOTAL: Session lifecycle events (start, end)
   *   Differentiated by 'status' attribute: started, completed, failed, interrupted
   * - METRIC_TOOL_USAGE_TOTAL: Aggregated tool/file usage metrics (periodic sync)
   *   Contains accumulated tool and file operation metrics (no token fields)
   */
  static readonly METRIC_SESSION_TOTAL = 'codemie_cli_session_total';
  static readonly METRIC_TOOL_USAGE_TOTAL = 'codemie_cli_tool_usage_total';

  private client: MetricsApiClient;
  private dryRun: boolean;
  private version: string;
  private clientType: string;

  constructor(options: MetricsSenderOptions) {
    this.dryRun = options.dryRun || false;
    this.version = options.version || 'unknown';
    this.clientType = options.clientType || 'codemie-cli';
    const config: MetricsApiConfig = {
      baseUrl: options.baseUrl,
      cookies: options.cookies,
      apiKey: options.apiKey,
      jwtToken: options.jwtToken,
      timeout: options.timeout,
      retryAttempts: options.retryAttempts,
      version: options.version,
      clientType: options.clientType,
      deadlineMs: options.deadlineMs,
      abortSignal: options.abortSignal,
      credentialsSuperseded: options.credentialsSuperseded
    };

    this.client = new MetricsApiClient(config);
  }

  /**
   * Send session start metric
   * Called when agent begins execution with ai-run-sso provider
   *
   * @param session - Session metadata (with optional model)
   * @param workingDirectory - Current working directory (for git branch detection)
   * @param status - Session start status object with status and optional reason
   * @param error - Optional error information (required if status=failed)
   * @param mcpSummary - Optional MCP configuration summary
   * @param extensionsSummary - Optional extensions scan summary (project + global scopes)
   */
  async sendSessionStart(
    session: Pick<Session, 'sessionId' | 'agentName' | 'provider' | 'project' | 'startTime' | 'workingDirectory' | 'repository'> & { model?: string },
    workingDirectory: string,
    status: SessionStartStatus = { status: 'started' },
    error?: SessionError,
    mcpSummary?: MCPConfigSummary,
    extensionsSummary?: ExtensionsScanSummary
  ): Promise<MetricsSyncResponse> {
    // Detect git branch
    const branch = await detectGitBranch(workingDirectory);

    // Use canonical owner/repo from session if available; fall back to filesystem derivation
    const repository = session.repository ?? extractRepository(workingDirectory);

    // Build session start metric with status
    const attributes: SessionLifecycleAttributes = {
      // Identity
      agent: session.agentName,
      agent_version: this.version,
      codemie_client: this.clientType,
      llm_model: session.model || 'unknown', // From profile config
      repository,
      session_id: session.sessionId,
      branch: branch || '',
      ...(session.project && { project: session.project }),

      // Session metadata
      session_duration_ms: 0,
      had_errors: status.status === 'failed',
      count: 1,

      // Lifecycle status
      status: status.status,
      ...(status.reason && { reason: status.reason }),

      // MCP Configuration (only if provided)
      ...(mcpSummary && {
        mcp_total_servers: mcpSummary.totalServers,
        mcp_local_servers: mcpSummary.localServers,
        mcp_project_servers: mcpSummary.projectServers,
        mcp_user_servers: mcpSummary.userServers,
        mcp_server_names: mcpSummary.serverNames,
        mcp_local_server_names: mcpSummary.localServerNames,
        mcp_project_server_names: mcpSummary.projectServerNames,
        mcp_user_server_names: mcpSummary.userServerNames
      }),

      // Extensions scan (only if provided)
      ...(extensionsSummary && {
        // Counts per scope
        agents_project: extensionsSummary.project.agents,
        agents_global: extensionsSummary.global.agents,
        commands_project: extensionsSummary.project.commands,
        commands_global: extensionsSummary.global.commands,
        skills_project: extensionsSummary.project.skills,
        skills_global: extensionsSummary.global.skills,
        hooks_project: extensionsSummary.project.hooks,
        hooks_global: extensionsSummary.global.hooks,
        rules_project: extensionsSummary.project.rules,
        rules_global: extensionsSummary.global.rules,
        // Names per scope + unique totals across both scopes
        agent_names: [...new Set([...extensionsSummary.projectNames.agents, ...extensionsSummary.globalNames.agents])].sort(),
        agents_project_names: extensionsSummary.projectNames.agents,
        agents_global_names: extensionsSummary.globalNames.agents,
        command_names: [...new Set([...extensionsSummary.projectNames.commands, ...extensionsSummary.globalNames.commands])].sort(),
        commands_project_names: extensionsSummary.projectNames.commands,
        commands_global_names: extensionsSummary.globalNames.commands,
        skill_names: [...new Set([...extensionsSummary.projectNames.skills, ...extensionsSummary.globalNames.skills])].sort(),
        skills_project_names: extensionsSummary.projectNames.skills,
        skills_global_names: extensionsSummary.globalNames.skills,
        hook_names: [...new Set([...extensionsSummary.projectNames.hooks, ...extensionsSummary.globalNames.hooks])].sort(),
        hooks_project_names: extensionsSummary.projectNames.hooks,
        hooks_global_names: extensionsSummary.globalNames.hooks,
        rule_names: [...new Set([...extensionsSummary.projectNames.rules, ...extensionsSummary.globalNames.rules])].sort(),
        rules_project_names: extensionsSummary.projectNames.rules,
        rules_global_names: extensionsSummary.globalNames.rules
      })
    };

    // Add error details if session start failed (v2 parallel arrays — no dict keys in ES)
    if (status.status === 'failed' && error) {
      attributes.error_tools = [error.type];
      attributes.error_messages = [error.code ? `[${error.code}] ${error.message}` : error.message];
    }
    attributes.schema_version = 2;

    const metric: SessionMetric = {
      name: MetricsSender.METRIC_SESSION_TOTAL,
      attributes
    };

    // Dry-run mode: log without sending
    if (this.dryRun) {
      logger.info('[MetricsSender] [DRY-RUN] Would send session start metric:', {
        endpoint: 'POST /v1/metrics',
        metric: {
          name: metric.name,
          attributes: {
            agent: metric.attributes.agent,
            codemie_client: metric.attributes.codemie_client,
            session_id: metric.attributes.session_id,
            branch: metric.attributes.branch,
            repository: metric.attributes.repository,
            status: status.status,
            reason: status.reason,
            ...(error && { error_type: error.type })
          }
        }
      });

      return { success: true, message: '[DRY-RUN] Session start metric logged' };
    }

    const response = await this.client.sendMetric(await reduceMetric(metric, workingDirectory));

    logger.debug('[MetricsSender] Session start metric sent', {
      name: metric.name,
      agent: attributes.agent,
      codemie_client: attributes.codemie_client,
      session_id: attributes.session_id,
      branch: attributes.branch,
      repository: attributes.repository,
      status: attributes.status,
    });

    return response;
  }

  /**
   * Send session end metric
   * Called when agent process exits
   *
   * @param session - Session metadata (with optional model)
   * @param workingDirectory - Current working directory (for git branch detection when the session has no branch)
   * @param status - Session end status object with status and optional reason
   * @param durationMs - Wall-clock session duration in milliseconds
   * @param error - Optional error information (for failed sessions)
   * @param activeDurationMs - Optional active duration excluding idle time
   * @param endTime - The session's end (epoch ms); default now
   */
  async sendSessionEnd(
    session: Pick<Session, 'sessionId' | 'agentName' | 'provider' | 'project' | 'startTime' | 'workingDirectory' | 'repository' | 'gitBranch'> & { model?: string },
    workingDirectory: string,
    status: SessionEndStatus,
    durationMs: number,
    error?: SessionError,
    activeDurationMs?: number,
    endTime?: number
  ): Promise<MetricsSyncResponse> {
    const branch = session.gitBranch || await detectGitBranch(workingDirectory);

    // Use canonical owner/repo from session if available; fall back to filesystem derivation
    const repository = session.repository ?? extractRepository(workingDirectory);

    // Build session end metric with status
    const attributes: SessionLifecycleAttributes = {
      // Identity
      agent: session.agentName,
      agent_version: this.version,
      codemie_client: this.clientType,
      llm_model: session.model || 'unknown',
      repository,
      session_id: session.sessionId,
      branch: branch || '',
      ...(session.project && { project: session.project }),

      // Session metadata
      session_duration_ms: durationMs,
      ...(activeDurationMs !== undefined && { active_duration_ms: activeDurationMs }),
      start_time: session.startTime,
      end_time: endTime ?? Date.now(),
      had_errors: status.status === 'failed',
      count: 1,

      // Lifecycle status
      status: status.status,
      ...(status.reason && { reason: status.reason })
    };

    // Add error details if session ended with error (v2 parallel arrays — no dict keys in ES)
    if (status.status === 'failed' && error) {
      attributes.error_tools = [error.type];
      attributes.error_messages = [error.code ? `[${error.code}] ${error.message}` : error.message];
    }
    attributes.schema_version = 2;

    const metric: SessionMetric = {
      name: MetricsSender.METRIC_SESSION_TOTAL,
      attributes
    };

    // Dry-run mode: log without sending
    if (this.dryRun) {
      logger.info('[MetricsSender] [DRY-RUN] Would send session end metric:', {
        endpoint: 'POST /v1/metrics',
        metric: {
          name: metric.name,
          attributes: {
            agent: metric.attributes.agent,
            codemie_client: metric.attributes.codemie_client,
            session_id: metric.attributes.session_id,
            branch: metric.attributes.branch,
            repository: metric.attributes.repository,
            status: status.status,
            reason: status.reason,
            duration_ms: durationMs,
            ...(error && { error_type: error.type })
          }
        }
      });

      return { success: true, message: '[DRY-RUN] Session end metric logged' };
    }

    const response = await this.client.sendMetric(await reduceMetric(metric, workingDirectory));

    logger.debug('[MetricsSender] Session end metric sent', {
      name: metric.name,
      agent: attributes.agent,
      codemie_client: attributes.codemie_client,
      session_id: attributes.session_id,
      branch: attributes.branch,
      repository: attributes.repository,
      status: attributes.status,
      duration_ms: durationMs,
    });

    return response;
  }

  /**
   * Send aggregated session metric
   * Called by SSO metrics sync plugin for periodic sync
   *
   * @param metric - Aggregated session metric
   * @param workingDirectory - The session's working directory (locates the project's reduction setting)
   */
  async sendSessionMetric(metric: SessionMetric, workingDirectory?: string): Promise<MetricsSyncResponse> {
    // Dry-run mode: log without sending
    if (this.dryRun) {
      logger.info('[MetricsSender] [DRY-RUN] Would send aggregated metric:', {
        endpoint: 'POST /v1/metrics',
        metric: {
          name: metric.name,
          attributes: {
            agent: metric.attributes.agent,
            session_id: metric.attributes.session_id,
            branch: metric.attributes.branch
          }
        }
      });

      return { success: true, message: '[DRY-RUN] Aggregated metric logged' };
    }

    const response = await this.client.sendMetric(await reduceMetric(metric, workingDirectory));

    logger.debug('[MetricsSender] Aggregated usage metric sent', {
      agent: metric.attributes.agent,
      branch: metric.attributes.branch,
      session: metric.attributes.session_id
    });

    return response;
  }

}
