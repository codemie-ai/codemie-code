/**
 * Antigravity CLI Session Adapter
 *
 * Reads agy conversation transcripts (`~/.gemini/antigravity-cli/brain/<conversationId>/
 * .system_generated/logs/transcript_full.jsonl`, one step per line) into the unified
 * ParsedSession and runs the agy processors over them: metrics first, then conversations.
 */

import { existsSync } from 'fs';
import { readdir } from 'fs/promises';
import {
  latestRecordTime,
  type AggregatedResult,
  type ParsedSession,
  type SessionAdapter,
  type SessionDescriptor,
  type SessionDiscoveryOptions,
} from '../../core/session/BaseSessionAdapter.js';
import type { ProcessingContext, ProcessingResult, SessionProcessor } from '../../core/session/BaseProcessor.js';
import type { Session } from '../../core/session/types.js';
import type { AgentMetadata } from '../../core/types.js';
import { SessionStore } from '../../core/session/SessionStore.js';
import { applyProcessingSyncUpdates } from '../../core/session/sync-state-utils.js';
import { logger } from '../../../utils/logger.js';
import { PathSecurityError } from '../../../utils/errors.js';
import {
  agyConversationIdOf,
  getAgyBrainDir,
  getAgyTranscriptPath,
  isAgyConversationId,
  isAgyTranscriptPath,
  resolveAgyTranscriptFile,
} from './agy.paths.js';
import {
  allToolInvocations,
  readAgyTranscript,
  stepTime,
  summarizeToolUse,
  type AgyParsedSession,
} from './session/agy-transcript.js';
import { AgyMetricsProcessor } from './session/processors/agy.metrics-processor.js';
import { AgyConversationsProcessor } from './session/processors/agy.conversations-processor.js';

const DEFAULT_MAX_AGE_DAYS = 30;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

type ProcessorOutcome = AggregatedResult['processors'][string];

export class AgySessionAdapter implements SessionAdapter {
  readonly agentName: string;
  private readonly processors: SessionProcessor[] = [];

  constructor(private readonly metadata: AgentMetadata) {
    this.agentName = metadata.name;
    this.registerProcessor(new AgyMetricsProcessor());
    this.registerProcessor(new AgyConversationsProcessor());
  }

  registerProcessor(processor: SessionProcessor): void {
    this.processors.push(processor);
    this.processors.sort((a, b) => a.priority - b.priority);
  }

  /**
   * agy conversations created within `maxAgeDays` (default 30), newest first. A transcript with no
   * readable step is skipped; one whose steps carry no time only with `includeTimestampless`.
   * The transcript does not name its project, so `projectPath` stays unset. Never throws.
   */
  async discoverSessions(options?: SessionDiscoveryOptions): Promise<SessionDescriptor[]> {
    let conversationIds: string[];
    try {
      conversationIds = (await readdir(getAgyBrainDir(), { withFileTypes: true }))
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
    } catch {
      logger.debug('[agy-discovery] no brain dir');
      return [];
    }

    const cutoffMs = Date.now() - (options?.maxAgeDays ?? DEFAULT_MAX_AGE_DAYS) * MS_PER_DAY;
    const found: SessionDescriptor[] = [];
    // One at a time: a user can have thousands of conversations, and parallel reads run out of file handles
    for (const conversationId of conversationIds) {
      const descriptor = await this.describe(conversationId, cutoffMs, options?.includeTimestampless ?? false);
      if (descriptor) found.push(descriptor);
    }

    found.sort((a, b) => b.createdAt - a.createdAt);
    logger.debug(`[agy-discovery] found ${found.length} session(s)`);
    return options?.limit && options.limit > 0 ? found.slice(0, options.limit) : found;
  }

  private async describe(conversationId: string, cutoffMs: number, includeTimestampless: boolean): Promise<SessionDescriptor | null> {
    const filePath = getAgyTranscriptPath(conversationId);
    let times: number[];
    try {
      const steps = await readAgyTranscript(await resolveAgyTranscriptFile(conversationId));
      if (steps.length === 0) return null;
      times = steps.map(stepTime).filter((time): time is number => time !== undefined);
    } catch (error) {
      logger.debug(`[agy-discovery] skipping unreadable transcript ${filePath}:`, error);
      return null;
    }

    const createdAt = times[0];
    if (createdAt === undefined && !includeTimestampless) return null;
    if (createdAt !== undefined && createdAt < cutoffMs) return null;
    return {
      sessionId: conversationId,
      filePath,
      createdAt: createdAt ?? 0,
      updatedAt: times.at(-1),
      agentName: this.agentName,
    };
  }

  /** Reads only a conversation transcript: hook events and session records name the path. */
  async parseSessionFile(filePath: string, sessionId: string): Promise<ParsedSession> {
    if (!isAgyTranscriptPath(filePath)) {
      throw new PathSecurityError(filePath, 'not the transcript of an Antigravity CLI conversation');
    }
    const steps = await readAgyTranscript(await resolveAgyTranscriptFile(agyConversationIdOf(filePath)));
    const recordTimes = steps.map((step) => step.created_at);
    const parsed: AgyParsedSession = {
      sessionId,
      agentName: this.metadata.displayName,
      agentSessionId: agyConversationIdOf(filePath),
      metadata: { createdAt: recordTimes[0], updatedAt: recordTimes.at(-1) },
      messages: steps,
      recordTimes,
      metrics: summarizeToolUse(allToolInvocations(steps)),
    };
    logger.debug(`[agy-adapter] Parsed session ${sessionId}: ${steps.length} steps`);
    return parsed;
  }

  /** The transcript of the conversation the record names, when it is on disk. */
  async locateTranscript(record: Session): Promise<string[]> {
    const conversationId = record.correlation?.agentSessionId;
    if (!conversationId || conversationId === 'unknown' || !isAgyConversationId(conversationId)) return [];
    const transcript = getAgyTranscriptPath(conversationId);
    return existsSync(transcript) ? [transcript] : [];
  }

  async processSession(filePath: string, sessionId: string, context: ProcessingContext): Promise<AggregatedResult> {
    const parsed = await this.parseSessionFile(filePath, sessionId);
    const processors: Record<string, ProcessorOutcome> = {};
    const results: ProcessingResult[] = [];

    for (const processor of this.processors) {
      if (!processor.shouldProcess(parsed)) continue;
      const result = await this.runProcessor(processor, parsed, context);
      results.push(result);
      processors[processor.name] = {
        success: result.success,
        message: result.message,
        recordsProcessed: result.metadata?.recordsProcessed,
      };
    }

    await this.persistSyncUpdates(sessionId, results);

    const failedProcessors = Object.keys(processors).filter((name) => !processors[name].success);
    return {
      success: failedProcessors.length === 0,
      processors,
      totalRecords: results.reduce((sum, result) => sum + (result.metadata?.recordsProcessed ?? 0), 0),
      failedProcessors,
      lastRecordAt: latestRecordTime(parsed.recordTimes, context.recordsBeforeMs),
    };
  }

  /** A processor that throws counts as failed; the others still run. */
  private async runProcessor(processor: SessionProcessor, parsed: ParsedSession, context: ProcessingContext): Promise<ProcessingResult> {
    try {
      const result = await processor.process(parsed, context);
      if (!result.success) logger.warn(`[agy-adapter] Processor ${processor.name} failed: ${result.message}`);
      return result;
    } catch (error) {
      logger.error(`[agy-adapter] Processor ${processor.name} threw:`, error);
      return { success: false, message: error instanceof Error ? error.message : 'Unknown error' };
    }
  }

  /** Save the sync-state updates the processors returned on the CodeMie session record. */
  private async persistSyncUpdates(sessionId: string, results: ProcessingResult[]): Promise<void> {
    if (!results.some((result) => result.metadata?.syncUpdates)) return;
    const sessionStore = new SessionStore();
    const session = await sessionStore.loadSession(sessionId);
    if (session && applyProcessingSyncUpdates(session, results)) {
      await sessionStore.saveSession(session);
    }
  }
}
