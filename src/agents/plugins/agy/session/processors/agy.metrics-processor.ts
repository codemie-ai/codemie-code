/**
 * Antigravity CLI Metrics Processor
 *
 * One MetricDelta per finished model call (PLANNER_RESPONSE step with status DONE), with the
 * tools it called, how they ended, the files they touched, its model, and the user prompt that
 * started its turn. agy re-writes the whole transcript, so every pass offers every delta again;
 * the shared MetricsWriter keeps each `recordId` once and only the ones inside the run window.
 *
 * It also stores the run's active time, read from the transcript, on the session record.
 */

import type { SessionProcessor, ProcessingContext, ProcessingResult } from '../../../../core/session/BaseProcessor.js';
import type { ParsedSession } from '../../../../core/session/BaseSessionAdapter.js';
import type { MetricDelta } from '../../../../core/metrics/types.js';
import type { RunWindow } from '../../../../../providers/plugins/sso/session/processors/metrics/MetricsWriter.js';
import { resolveRunWindow } from '../../../../core/session/run-window.js';
import { SessionStore } from '../../../../core/session/SessionStore.js';
import { logger } from '../../../../../utils/logger.js';
import {
  stepTime,
  summarizeToolUse,
  toolInvocationsAt,
  userPromptText,
  type AgyParsedSession,
} from '../agy-transcript.js';
import { activeDurationMs } from '../agy-active-duration.js';

type NewDelta = Omit<MetricDelta, 'syncStatus' | 'syncAttempts'>;

const MS_PER_SECOND = 1000;

export class AgyMetricsProcessor implements SessionProcessor {
  readonly name = 'agy-metrics';
  readonly priority = 1;

  shouldProcess(session: ParsedSession): boolean {
    return session.messages.length > 0;
  }

  async process(session: ParsedSession, context: ProcessingContext): Promise<ProcessingResult> {
    try {
      const agySession = session as AgyParsedSession;
      const deltas = buildDeltas(agySession, context.gitBranch);
      if (deltas.length === 0) {
        return { success: true, message: 'No deltas generated', metadata: { recordsProcessed: 0 } };
      }

      const window = toSecondResolution(await resolveRunWindow(session.sessionId, context));
      const { MetricsWriter } = await import('../../../../../providers/plugins/sso/session/processors/metrics/MetricsWriter.js');
      const appended = await new MetricsWriter(session.sessionId).appendDeltas(deltas, window);
      if (appended.gone) {
        logger.warn(`[${this.name}] Metrics file of session ${session.sessionId} is gone (completed); ${deltas.length} deltas not written`);
        return { success: false, message: `Metrics file of session ${session.sessionId} is gone; deltas not written` };
      }
      await storeActiveDuration(session.sessionId, activeDurationMs(agySession.messages, window));

      logger.debug(`[${this.name}] Generated ${deltas.length} deltas, wrote ${appended.written}`);
      return {
        success: true,
        message: `Wrote ${appended.written} of ${deltas.length} deltas`,
        metadata: { recordsProcessed: appended.written, deltasWritten: appended.written },
      };
    } catch (error) {
      logger.error(`[${this.name}] Processing failed:`, error);
      return { success: false, message: error instanceof Error ? error.message : 'Unknown error' };
    }
  }
}

/**
 * The deltas of every finished model call; the latest user prompt rides on the first one after it.
 * A step with no readable time is skipped: it cannot be placed in the run window.
 */
function buildDeltas(session: AgyParsedSession, gitBranch: string | undefined): NewDelta[] {
  const deltas: NewDelta[] = [];
  let pendingPrompt: string | null = null;

  for (const [position, step] of session.messages.entries()) {
    if (step.type === 'USER_INPUT') {
      pendingPrompt = userPromptText(step);
      continue;
    }
    const timestamp = stepTime(step);
    if (step.type !== 'PLANNER_RESPONSE' || step.status !== 'DONE' || timestamp === undefined) continue;

    deltas.push({
      ...deltaOf(session, position, timestamp),
      ...(gitBranch && { gitBranch }),
      ...(pendingPrompt && { userPrompts: [{ count: 1, text: pendingPrompt }] }),
    });
    pendingPrompt = null;
  }

  return deltas;
}

function deltaOf(session: AgyParsedSession, position: number, timestamp: number): NewDelta {
  const step = session.messages[position];
  const { tools, toolStatus, fileOperations } = summarizeToolUse(toolInvocationsAt(session.messages, position));
  return {
    recordId: `${session.agentSessionId}:${step.step_index}`,
    sessionId: session.sessionId,
    agentSessionId: session.agentSessionId,
    timestamp,
    tools,
    ...(Object.keys(toolStatus).length > 0 && { toolStatus }),
    ...(fileOperations.length > 0 && { fileOperations }),
    ...(step.model && { models: [step.model] }),
  };
}

function floorToSecond(time: number): number {
  return Math.floor(time / MS_PER_SECOND) * MS_PER_SECOND;
}

/**
 * agy stamps steps to the second, and the record starts at the SessionStart hook, often a fraction
 * of a second after the stamp of its first reply. Both bounds are floored to whole seconds, so that
 * reply falls inside its own record's window and consecutive windows still split the transcript.
 */
function toSecondResolution(window: RunWindow): RunWindow {
  return {
    ...window,
    startTime: floorToSecond(window.startTime),
    ...(window.upperBound !== undefined && { upperBound: floorToSecond(window.upperBound) }),
  };
}

async function storeActiveDuration(sessionId: string, activeDuration: number): Promise<void> {
  const store = new SessionStore();
  const record = await store.loadSession(sessionId);
  if (!record || record.activeDurationMs === activeDuration) return;
  record.activeDurationMs = activeDuration;
  await store.saveSession(record);
}
