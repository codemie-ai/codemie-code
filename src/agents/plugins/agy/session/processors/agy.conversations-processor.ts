/**
 * Antigravity CLI Conversations Processor
 *
 * Turns agy transcript steps into turn-based conversation payloads (the user prompt, then the
 * model's reply with its tool calls as thoughts) and queues them in `{sessionId}_conversation.jsonl`
 * for the shared conversation sync.
 *
 * Incremental: the sync state keeps the last step of the last queued turn as
 * `<conversationId>@<step_index>` and the last history index of each conversation, so a later pass
 * queues only the turns with a step after them. agy often continues a turn without a new USER_INPUT
 * (a background task or a subagent reports back as a SYSTEM_MESSAGE, and the model replies again),
 * so the turn the checkpoint is in is queued again, whole, at its own history index: the backend
 * replaces the messages of a turn sent again at the same index.
 *
 * Only the turns this launch's record owns are queued: a turn whose prompt is in its run window.
 * A resumed or continued conversation keeps one transcript, and its earlier turns may come from agy
 * runs CodeMie never saw; they are counted for the history index but never sent.
 */

import type { SessionProcessor, ProcessingContext, ProcessingResult } from '../../../../core/session/BaseProcessor.js';
import type { ParsedSession } from '../../../../core/session/BaseSessionAdapter.js';
import type { ConversationPayloadRecord } from '../../../../../providers/plugins/sso/session/processors/conversations/types.js';
import { CONVERSATION_SYNC_STATUS } from '../../../../../providers/plugins/sso/session/processors/conversations/types.js';
import { CODEMIE_ASSISTANT_ID } from '../../../../../providers/plugins/sso/session/processors/conversations/constants.js';
import { appendSessionFile } from '../../../../../providers/plugins/sso/session/utils/locked-jsonl.js';
import { SessionStore } from '../../../../core/session/SessionStore.js';
import { persistedHistoryIndexOf } from '../../../../core/session/conversation-checkpoint.js';
import type { RunWindow } from '../../../../../providers/plugins/sso/session/processors/metrics/MetricsWriter.js';
import { isInWindow, resolveAgyRunWindow } from '../agy-run-window.js';
import { logger } from '../../../../../utils/logger.js';
import {
  stepTime,
  toolInvocationsAt,
  toolOutcome,
  userPromptText,
  type AgyParsedSession,
  type AgyStep,
} from '../agy-transcript.js';

/** User message recorded for a prompt with no text (e.g. attachment-only) that still got a reply. */
const NON_TEXT_PROMPT = '[non-text prompt]';

/** A USER_INPUT step and the steps after it, up to the next USER_INPUT. */
interface AgyTurn {
  user: AgyStep;
  steps: AgyStep[];
}

/** A turn queued for sync: its payload record, its history index, and its last step (the next checkpoint). */
interface QueuedTurn {
  record: ConversationPayloadRecord;
  user: AgyStep;
  historyIndex: number;
  lastStepIndex: number;
}

interface ToolThought {
  id: string;
  metadata: { timestamp?: string };
  in_progress: boolean;
  input_text: string;
  message: string;
  author_type: 'Tool';
  author_name: string;
  output_format: 'text';
  error: boolean;
  children: unknown[];
}

export class AgyConversationsProcessor implements SessionProcessor {
  readonly name = 'agy-conversations';
  readonly priority = 2; // After metrics

  shouldProcess(session: ParsedSession): boolean {
    if (process.env.CODEMIE_CONV_SYNC_DISABLED === '1') return false;
    return session.messages.length > 0;
  }

  async process(session: ParsedSession, context: ProcessingContext): Promise<ProcessingResult> {
    try {
      const { agentSessionId: conversationId, messages } = session as AgyParsedSession;
      const state = (await new SessionStore().loadSession(session.sessionId))?.sync?.conversations;
      const syncedStepIndex = syncedStepIndexOf(state?.lastSyncedMessageUuid, conversationId);
      const window = await resolveAgyRunWindow(session.sessionId, context);
      const turns = detectTurns(settledSteps(messages)).filter((turn) => lastStepIndexOf(turn) > syncedStepIndex);
      const queued = queueTurns(conversationId, turns, syncedStepIndex, persistedHistoryIndexOf(state, conversationId))
        .filter((turn) => startsInWindow(turn.user, window));
      const last = queued.at(-1);
      if (!last) {
        return { success: true, message: 'No new turns' };
      }

      if (!(await writePayloads(session.sessionId, queued.map((turn) => turn.record), context))) {
        logger.warn(`[${this.name}] Conversation write dropped, will retry on the next pass`);
        return { success: true, message: 'Conversation write dropped' };
      }

      logger.debug(`[${this.name}] Queued ${queued.length} turns`);
      return {
        success: true,
        message: `Processed ${queued.length} turns`,
        metadata: {
          turnsProcessed: queued.length,
          syncUpdates: {
            conversations: {
              conversationId,
              lastSyncedMessageUuid: checkpointOf(conversationId, last.lastStepIndex),
              lastSyncedHistoryIndex: last.historyIndex,
              historyIndexByConversation: { [conversationId]: last.historyIndex },
            },
          },
        },
      };
    } catch (error) {
      logger.error(`[${this.name}] Processing failed:`, error);
      return { success: false, message: error instanceof Error ? error.message : 'Unknown error' };
    }
  }
}

function checkpointOf(conversationId: string, stepIndex: number): string {
  return `${conversationId}@${stepIndex}`;
}

/** The last step index synced for `conversationId`, or -1 when the checkpoint names none of it. */
function syncedStepIndexOf(checkpoint: string | undefined, conversationId: string): number {
  const prefix = `${conversationId}@`;
  if (!checkpoint?.startsWith(prefix)) return -1;
  const stepIndex = Number(checkpoint.slice(prefix.length));
  return Number.isInteger(stepIndex) ? stepIndex : -1;
}

/**
 * The steps a pass may sync: a model reply still being written (the last step, RUNNING) is left for
 * the next pass, which reads it finished. A RUNNING tool result is not held back: a background command
 * keeps that status for good.
 */
function settledSteps(steps: AgyStep[]): AgyStep[] {
  const last = steps.at(-1);
  return last?.type === 'PLANNER_RESPONSE' && last.status === 'RUNNING' ? steps.slice(0, -1) : steps;
}

/** Steps before the first USER_INPUT belong to no turn (a subagent's conversation starts with its brief). */
function detectTurns(steps: AgyStep[]): AgyTurn[] {
  const turns: AgyTurn[] = [];
  for (const step of steps) {
    if (step.type === 'USER_INPUT') turns.push({ user: step, steps: [] });
    else turns.at(-1)?.steps.push(step);
  }
  return turns;
}

/** Whether a turn's prompt is in the run window; a prompt with no readable time is in none. */
function startsInWindow(user: AgyStep, window: RunWindow): boolean {
  const time = stepTime(user);
  return time !== undefined && isInWindow(time, window);
}

function lastStepIndexOf(turn: AgyTurn): number {
  return (turn.steps.at(-1) ?? turn.user).step_index;
}

/**
 * One payload per turn with a step after the checkpoint. The first such turn continues the last
 * queued one when its USER_INPUT is at or before the checkpoint: it keeps that turn's history index.
 * A new turn with neither prompt text nor a reply is skipped and uses no history index.
 */
function queueTurns(conversationId: string, turns: AgyTurn[], syncedStepIndex: number, lastHistoryIndex: number): QueuedTurn[] {
  const queued: QueuedTurn[] = [];
  let historyIndex = lastHistoryIndex;
  for (const turn of turns) {
    const isTurnContinuation = turn.user.step_index <= syncedStepIndex;
    const turnHistoryIndex = isTurnContinuation ? historyIndex : historyIndex + 1;
    const history = turnHistory(conversationId, turn, turnHistoryIndex);
    if (!history) continue;
    historyIndex = turnHistoryIndex;
    const lastStepIndex = lastStepIndexOf(turn);
    queued.push({
      user: turn.user,
      historyIndex,
      lastStepIndex,
      record: {
        payloadId: checkpointOf(conversationId, lastStepIndex),
        timestamp: Date.now(),
        isTurnContinuation,
        historyIndices: [historyIndex, historyIndex],
        messageCount: history.length,
        payload: { conversationId, history },
        status: CONVERSATION_SYNC_STATUS.PENDING,
      },
    });
  }
  return queued;
}

/** The user and assistant records of a turn, or null when it has neither prompt text nor a reply. */
function turnHistory(conversationId: string, turn: AgyTurn, historyIndex: number): Array<Record<string, unknown>> | null {
  const userText = userPromptText(turn.user);
  const replies = turn.steps.filter((step) => step.type === 'PLANNER_RESPONSE');
  const replyText = replies.map((step) => step.content?.trim() ?? '').filter(Boolean).join('\n\n');
  if (userText === null && replyText === '') return null;

  const lastReply = replies.at(-1);
  const thoughts = toolThoughts(conversationId, turn.steps);
  return [
    {
      role: 'User',
      message: userText ?? NON_TEXT_PROMPT,
      message_raw: turn.user.content ?? '',
      history_index: historyIndex,
      date: turn.user.created_at,
      file_names: [],
    },
    {
      role: 'Assistant',
      message: replyText,
      message_raw: replyText,
      history_index: historyIndex,
      date: lastReply?.created_at ?? turn.user.created_at,
      response_time: responseTimeSeconds(turn.user, lastReply),
      assistant_id: CODEMIE_ASSISTANT_ID,
      ...(thoughts.length > 0 && { thoughts }),
    },
  ];
}

/** Seconds (2 decimals) from the prompt to the last reply; 0 when either has no readable time. */
function responseTimeSeconds(user: AgyStep, lastReply: AgyStep | undefined): number {
  const start = stepTime(user);
  const end = lastReply ? stepTime(lastReply) : undefined;
  if (start === undefined || end === undefined) return 0;
  return Math.round(((end - start) / 1000) * 100) / 100;
}

function toolThoughts(conversationId: string, steps: AgyStep[]): ToolThought[] {
  return steps.flatMap((step, position) => (step.type === 'PLANNER_RESPONSE' ? thoughtsAt(conversationId, steps, position) : []));
}

/** The tool calls of the PLANNER_RESPONSE at `steps[position]` as thoughts, with their results. */
function thoughtsAt(conversationId: string, steps: AgyStep[], position: number): ToolThought[] {
  const step = steps[position];
  return toolInvocationsAt(steps, position).map(({ call, result }, i) => ({
    id: `${conversationId}:${step.step_index}:${i}`,
    metadata: { timestamp: result?.created_at ?? step.created_at },
    in_progress: false,
    input_text: JSON.stringify(call.args),
    message: result?.content ?? '',
    author_type: 'Tool',
    author_name: call.name,
    output_format: 'text',
    error: toolOutcome(result) === 'failure',
    children: [],
  }));
}

async function writePayloads(sessionId: string, payloads: ConversationPayloadRecord[], context: ProcessingContext): Promise<boolean> {
  const lines = payloads.map((payload) => JSON.stringify(payload) + '\n').join('');
  return appendSessionFile('conversation', sessionId, lines, context);
}
