/**
 * Metrics Sync Processor (SSO Provider)
 *
 * Lightweight processor that syncs metric deltas to CodeMie API.
 *
 * Responsibilities:
 * - Read pending metric deltas from JSONL (written by agent adapters)
 * - Aggregate deltas into metrics grouped by branch
 * - Send metrics to CodeMie API
 * - Mark deltas as 'synced' atomically
 *
 * Note: Delta extraction is handled by agent adapters (e.g., Claude's MetricsProcessor)
 */

import type { SessionProcessor, ProcessingContext, ProcessingResult } from '../../BaseProcessor.js';
import { shouldStopSync, SyncStoppedError } from '../../../../../../agents/core/session/BaseProcessor.js';
import type { ParsedSession } from '../../BaseSessionAdapter.js';
import { logger } from '../../../../../../utils/logger.js';
import { MetricsSender } from './metrics-api-client.js';
import { deltaIdOf } from './delta-id.js';
import { aggregateDeltas, branchKeyOf } from './metrics-aggregator.js';
import { SessionStore } from '../../../../../../agents/core/session/SessionStore.js';
import { getSessionMetricsPath } from '../../../../../../agents/core/session/session-config.js';
import { readJSONLTolerant } from '@/agents/core/session/utils/jsonl-reader.js';
import { rewriteSessionFile } from '../../utils/locked-jsonl.js';
import type { MetricDelta } from '../../../../../../agents/core/metrics/types.js';
import type { Session } from '../../../../../../agents/core/session/types.js';
import { alignLegacyMetricsProject, awaitsDestination, legacyMetricsVerdict, persistLegacyMetricsWithheld } from '@/agents/core/session/legacy-metrics-gate.js';
import { noteAwaitingDestination, type RequestOutcome } from '@/providers/plugins/sso/session/bounded-request.js';
import { SessionFileLockTimeoutError } from '@/utils/errors.js';
import { isDeltaSendCandidate } from './delta-queue.js';

export { isDeltaSendCandidate };

/**
 * Per branch: the last model of the newest delta on that branch that names one, else of the newest such delta
 * on any branch, whatever its sync status. The model does not depend on the branch, so a branch with no history
 * of its own keeps the session's.
 */
function lastKnownModelByBranch(deltas: MetricDelta[], session: Session): (branch: string) => string | undefined {
  const modeledNewestFirst = [...deltas].reverse().filter(d => d.models?.length);
  const sessionModel = modeledNewestFirst[0]?.models?.at(-1);
  return branch => modeledNewestFirst.find(d => branchKeyOf(d, session) === branch)?.models?.at(-1) ?? sessionModel;
}

export class MetricsSyncProcessor implements SessionProcessor {
  readonly name = 'metrics-sync';
  readonly priority = 2; // Run after metrics transformation (priority 1)

  private sessionStore = new SessionStore();
  private isSyncing = false; // Concurrency guard

  shouldProcess(_session: ParsedSession): boolean {
    // Always try to process - will check for pending deltas inside
    return true;
  }

  /**
   * Writes the id of the legacy lines (no `deltaId` of their own) onto them before they are sent, so every resend of them
   * reuses it, whatever lines join the pending set later. A failure is logged: the lines are then sent under the id of
   * the moment.
   */
  private async persistLegacyBatchId(sessionId: string, legacy: MetricDelta[] | undefined, context: ProcessingContext): Promise<void> {
    if (!legacy || legacy.length === 0) return;
    const deltaId = deltaIdOf(legacy.map(d => d.recordId));
    const recordIds = new Set(legacy.map(d => d.recordId));
    try {
      await rewriteSessionFile<MetricDelta>('metrics', sessionId, (current) =>
        current.map((d): MetricDelta => (recordIds.has(d.recordId) && !d.deltaId ? { ...d, deltaId } : d)), context);
    } catch (error) {
      logger.warn(`[${this.name}] Cannot store the delta id of ${legacy.length} legacy line(s) of session ${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async process(session: ParsedSession, context: ProcessingContext): Promise<ProcessingResult> {
    // Skip if already syncing (prevent concurrent syncs)
    if (this.isSyncing) {
      logger.debug(`[${this.name}] Sync already in progress, skipping`);
      return { success: true, message: 'Sync in progress' };
    }

    this.isSyncing = true;

    try {
      const metricsFile = getSessionMetricsPath(session.sessionId);

      // 1. Read all deltas from JSONL
      const allDeltas = await readJSONLTolerant<MetricDelta>(metricsFile, `[${this.name}]`);

      // 2. Retry pending and previously failed deltas; a rejected one is never resent.
      const pendingDeltas = allDeltas.filter(isDeltaSendCandidate);

      if (pendingDeltas.length === 0) {
        logger.debug(`[${this.name}] No pending deltas to sync for session ${session.sessionId}`);
        return { success: true, message: 'No pending deltas' };
      }

      logger.info(`[${this.name}] Syncing usage data (${pendingDeltas.length} interaction${pendingDeltas.length !== 1 ? 's' : ''})`);

      if (logger.isDebugMode()) {
        logger.debug(`[${this.name}] Collected pending deltas:`, {
          count: pendingDeltas.length,
          deltas: pendingDeltas.map(d => {
            const totalTools = Object.values(d.tools || {}).reduce((sum: number, count: number) => sum + count, 0);
            let successCount = 0;
            let failureCount = 0;
            if (d.toolStatus) {
              for (const status of Object.values(d.toolStatus)) {
                successCount += status.success || 0;
                failureCount += status.failure || 0;
              }
            }

            const fileOps = d.fileOperations || [];
            const linesAdded = fileOps.reduce((sum, op) => sum + (op.linesAdded || 0), 0);
            const linesRemoved = fileOps.reduce((sum, op) => sum + (op.linesRemoved || 0), 0);
            const writeOps = fileOps.filter(op => op.type === 'write').length;
            const editOps = fileOps.filter(op => op.type === 'edit').length;
            const deleteOps = fileOps.filter(op => op.type === 'delete').length;

            return {
              recordId: d.recordId,
              gitBranch: d.gitBranch || '(empty)',
              timestamp: typeof d.timestamp === 'number'
                ? new Date(d.timestamp).toISOString()
                : d.timestamp,
              tools: {
                total: totalTools,
                success: successCount,
                failure: failureCount,
                breakdown: d.tools
              },
              fileOperations: {
                created: writeOps,
                modified: editOps,
                deleted: deleteOps,
                linesAdded,
                linesRemoved
              }
            };
          })
        });
      }

      // 3. Load session metadata
      const loadedMetadata = await this.sessionStore.loadSession(session.sessionId);

      if (!loadedMetadata) {
        logger.error(`[${this.name}] Session not found: ${session.sessionId}`);
        return { success: false, message: 'Session metadata not found' };
      }
      // The gate and the aggregated metrics name the project of the session's evidence record
      const sessionMetadata = await alignLegacyMetricsProject(loadedMetadata);

      // The legacy work-consent gate (EPMCDME-17054): withheld deltas stay as they are, never sent or retried here.
      // A final verdict is persisted on the record, so the delivered checks count the deltas as delivered.
      const verdict = await legacyMetricsVerdict(sessionMetadata);
      if (!verdict.publish) {
        logger.debug(`[${this.name}] Legacy metrics withheld: ${verdict.reason}`);
        if (!('transient' in verdict)) await persistLegacyMetricsWithheld(session.sessionId, verdict.reason);
        // Reconciliation does not count this attempt: the deltas wait for the backend's answer, not for a retry
        if (awaitsDestination(verdict)) noteAwaitingDestination(context.abortSignal);
        return { success: true, message: `legacy metrics withheld: ${verdict.reason}` };
      }

      // 4. Get agent metrics config for post-processing (lazy-load to avoid circular dependency)
      let agentConfig;
      try {
        const {AgentRegistry} = await import('../../../../../../agents/registry.js');
        const agent = AgentRegistry.getAgent(sessionMetadata.agentName);
        agentConfig = agent?.getMetricsConfig();
      } catch (error) {
        logger.debug(`[${this.name}] Could not load AgentRegistry: ${error}`);
        agentConfig = undefined;
      }

      // 5. Aggregate pending deltas into metrics grouped by branch
      const clientType = context.clientType || 'codemie-cli';
      // A branch whose pending deltas name no model keeps the branch's, else the session's, last known one.
      // One metric per stored batch and branch: a resend of a batch keeps the delta id it was first sent under, however
      // many batches joined the pending set since. The legacy lines without a batch id are one batch, under a hash of their ids.
      const stored = new Map<string, MetricDelta[]>();
      for (const delta of pendingDeltas) {
        stored.set(delta.deltaId ?? '', [...(stored.get(delta.deltaId ?? '') ?? []), delta]);
      }
      const batchesById = new Map<string, MetricDelta[]>();
      for (const [storedId, deltas] of stored) {
        batchesById.set(storedId || deltaIdOf(deltas.map(d => d.recordId)), deltas);
      }
      await this.persistLegacyBatchId(session.sessionId, stored.get(''), context);
      const fallbackModelByBranch = lastKnownModelByBranch(allDeltas, sessionMetadata);
      const metrics: Array<ReturnType<typeof aggregateDeltas>[number]> = [];
      const deltasOfMetric = new Map<object, { batchId: string; deltas: MetricDelta[] }>();
      for (const [batchId, batchDeltas] of batchesById) {
        for (const metric of aggregateDeltas(batchDeltas, sessionMetadata, context.version, clientType, { agentConfig, fallbackModelByBranch })) {
          metrics.push(metric);
          deltasOfMetric.set(metric, { batchId, deltas: batchDeltas });
        }
      }

      logger.info(`[${this.name}] Aggregated ${metrics.length} batch and branch metrics from ${pendingDeltas.length} deltas`);

      if (logger.isDebugMode()) {
        for (const metric of metrics) {
          if (!('total_user_prompts' in metric.attributes)) continue;

          logger.debug(`[${this.name}] Aggregated metric for branch "${metric.attributes.branch}":`, {
            name: metric.name,
            attributes: {
              agent: metric.attributes.agent,
              agent_version: metric.attributes.agent_version,
              codemie_client: metric.attributes.codemie_client,
              llm_model: metric.attributes.llm_model,
              repository: metric.attributes.repository,
              session_id: metric.attributes.session_id,
              branch: metric.attributes.branch,
              total_user_prompts: metric.attributes.total_user_prompts,
              tool_names: metric.attributes.tool_names,
              total_tool_calls: metric.attributes.total_tool_calls,
              successful_tool_calls: metric.attributes.successful_tool_calls,
              failed_tool_calls: metric.attributes.failed_tool_calls,
              files_created: metric.attributes.files_created,
              files_modified: metric.attributes.files_modified,
              files_deleted: metric.attributes.files_deleted,
              total_lines_added: metric.attributes.total_lines_added,
              total_lines_removed: metric.attributes.total_lines_removed,
              session_duration_ms: metric.attributes.session_duration_ms,
              count: metric.attributes.count
            }
          });
        }
      }

      // 6. Initialize metrics sender
      const metricsSender = new MetricsSender({
        baseUrl: context.apiBaseUrl,
        cookies: context.cookies,
        apiKey: context.apiKey,
        jwtToken: context.jwtToken,
        timeout: 30000,
        retryAttempts: context.stopAtFirstFailure ? 0 : 3, // a timer run ends at its first outcome that is not ok
        version: context.version,
        clientType,
        dryRun: context.dryRun,
        deadlineMs: context.syncDeadlineMs,
        abortSignal: context.abortSignal,
        credentialsSuperseded: context.credentialsSuperseded
      });

      // 7. Send each branch metric to API (dry-run handled by MetricsSender)
      const successfulRecordIds = new Set<string>();
      const failedByRecordId = new Map<string, string>();
      const rejectedRecordIds = new Set<string>();
      let deferred = false;
      let processedBranches = 0;

      for (const metric of metrics) {
        // Stop BEFORE sending the next branch metric when the caller's sync
        // deadline expired or an abort was signaled (leftover deltas stay
        // pending for the next run).
        if (shouldStopSync(context)) {
          deferred = true;
          break;
        }
        processedBranches++;

        const owner = deltasOfMetric.get(metric)!;
        const branchDeltas = owner.deltas.filter((delta) =>
          (delta.gitBranch || sessionMetadata.gitBranch || '') === metric.attributes.branch
        );

        // One id per emitted metric: the batch as written and the branch, the same on every resend of it
        metric.attributes.delta_id = `${owner.batchId}:${metric.attributes.branch}`;

        try {
          const response = await metricsSender.sendSessionMetric(metric, sessionMetadata.workingDirectory);

          if (!response.success) {
            logger.error(`[${this.name}] Sync failed for branch "${metric.attributes.branch}": ${response.message}`);
            for (const delta of branchDeltas) {
              failedByRecordId.set(delta.recordId, response.message);
            }
            if (context.stopAtFirstFailure) break;
            continue;
          }

          for (const delta of branchDeltas) {
            successfulRecordIds.add(delta.recordId);
          }
          logger.info(`[${this.name}] Successfully synced metric for branch "${metric.attributes.branch}"`);
        } catch (error) {
          if (error instanceof SyncStoppedError) {
            // Stopped by the caller's abort / deadline: this branch's deltas stay pending
            deferred = true;
            processedBranches--;
            break;
          }
          const message = error instanceof Error ? error.message : String(error);
          logger.error(`[${this.name}] Sync threw for branch "${metric.attributes.branch}": ${message}`);
          const rejected = (error as { outcome?: RequestOutcome } | null)?.outcome === 'rejected';
          for (const delta of branchDeltas) {
            failedByRecordId.set(delta.recordId, message);
            if (rejected) rejectedRecordIds.add(delta.recordId);
          }
          // The first outcome that is not ok ends a timer run: the other branches wait for the next tick
          if (context.stopAtFirstFailure) break;
        }
      }

      // 8. Mark deltas as synced/failed in JSONL (atomic rewrite).
      // Runs even when the loop stopped early: per-branch outcomes collected so
      // far are persisted, unprocessed branches keep their deltas pending.
      const syncedAt = Date.now();

      // The file is re-read under its lock: a line a hook appended during the network wait stays as read.
      const applyStatuses = (current: MetricDelta[]): MetricDelta[] => current.map((d): MetricDelta => {
        if (successfulRecordIds.has(d.recordId)) {
          return {
            ...d,
            syncStatus: 'synced',
            syncAttempts: d.syncAttempts + 1,
            syncedAt,
            syncError: undefined,
          };
        }

        const syncError = failedByRecordId.get(d.recordId);
        if (syncError) {
          return {
            ...d,
            syncStatus: rejectedRecordIds.has(d.recordId) ? 'rejected' : 'failed',
            syncAttempts: d.syncAttempts + 1,
            syncError,
          };
        }

        return d;
      });

      let updatedDeltas = allDeltas;
      const successCount = successfulRecordIds.size;
      const failedCount = failedByRecordId.size;
      try {
        const rewritten = await rewriteSessionFile<MetricDelta>('metrics', session.sessionId, (current) => {
          updatedDeltas = applyStatuses(current);
          return updatedDeltas;
        }, context);
        if (!rewritten) {
          logger.warn(`[${this.name}] Metrics file of session ${session.sessionId} is gone, sync outcome dropped`);
        }
      } catch (error) {
        if (!(error instanceof SessionFileLockTimeoutError)) throw error;
        logger.warn(
          `[${this.name}] Metrics lock of session ${session.sessionId} stayed held: the outcomes of ${successCount} accepted / ` +
          `${failedCount} failed deltas were not persisted; they stay pending and will be re-sent`
        );
        return {
          success: true,
          message: `Sync not persisted: ${successCount}/${pendingDeltas.length} deltas accepted, their outcome not written (metrics lock held)`,
          metadata: { persisted: false }
        };
      }
      // Deferral is not a failure: remaining branch metrics stay pending for the next run
      const message = deferred
        ? `Sync deferred: ${metrics.length - processedBranches} items remaining (deadline/abort)`
        : `Synced ${successCount}/${pendingDeltas.length} deltas across ${metrics.length} branches`;
      if (deferred) {
        logger.info(`[${this.name}] ${message} (${successCount} deltas synced before stop)`);
      } else if (failedCount > 0) {
        logger.warn(`[${this.name}] ${message}; ${failedCount} failed`);
      } else {
        logger.info(`[${this.name}] Successfully ${message}`);
      }

      // Debug: Log which deltas were marked as synced
      logger.debug(`[${this.name}] Marked deltas as synced:`, {
        syncedAt: new Date(syncedAt).toISOString(),
        recordIds: Array.from(successfulRecordIds),
        failedRecordIds: Array.from(failedByRecordId.keys()),
        totalDeltasInFile: updatedDeltas.length,
        syncedCount: updatedDeltas.filter(d => d.syncStatus === 'synced').length,
        failedCount: updatedDeltas.filter(d => d.syncStatus === 'failed').length,
        pendingCount: updatedDeltas.filter(d => d.syncStatus === 'pending').length
      });

      return {
        success: deferred ? true : failedCount === 0,
        message,
        metadata: {
          deltasProcessed: successCount,
          deltasFailed: failedCount,
          branchCount: metrics.length,
          syncUpdates: {
            metrics: {
              processedRecordIds: Array.from(successfulRecordIds),
              totalSynced: successCount,
              totalFailed: failedCount,
              totalDeltas: pendingDeltas.length
            }
          }
        }
      };

    } catch (error) {
      logger.error(`[${this.name}] Sync failed:`, error);
      return {
        success: false,
        message: error instanceof Error ? error.message : 'Unknown error'
      };

    } finally {
      this.isSyncing = false;
    }
  }
}
