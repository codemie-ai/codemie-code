/**
 * Antigravity CLI hook payload transformer.
 *
 * agy sends its hook payload as camelCase JSON on stdin:
 *   { conversationId, rootConversationId, transcriptPath, cwd, hookEventName, modelName, ... }
 * The CodeMie hook router reads the snake_case BaseHookEvent shape.
 */

import type { BaseHookEvent, HookTransformer } from '../../core/types.js';
import { getAgyTranscriptPath, isAgyConversationId, isAgyTranscriptPath } from './agy.paths.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readString(payload: Record<string, unknown>, key: string): string | undefined {
  const value = payload[key];
  return typeof value === 'string' && value ? value : undefined;
}

/**
 * The event a subagent's hook payload maps to; the hook router has no handler for it, so it is
 * ignored. A subagent runs the hooks in its own conversation under the parent's CODEMIE_SESSION_ID,
 * so its SessionStart or Stop would replace the parent's session record. The parent's own hooks
 * fire when the subagent reports back.
 */
export const AGY_SUBAGENT_EVENT = 'AgySubagentEvent';

/** The payload's event name; a payload of a subagent's conversation names another root conversation. */
function eventNameOf(payload: Record<string, unknown>, conversationId: string | undefined): string {
  const rootConversationId = readString(payload, 'rootConversationId');
  const isSubagent = rootConversationId !== undefined && rootConversationId !== conversationId;
  return isSubagent ? AGY_SUBAGENT_EVENT : (readString(payload, 'hookEventName') ?? '');
}

/**
 * agy has no SessionEnd hook, so CodeMie ends its sessions itself with a synthetic
 * SessionEnd that already has the internal shape; it must pass through.
 */
function isInternalEvent(payload: Record<string, unknown>): boolean {
  return typeof payload.session_id === 'string' && typeof payload.hook_event_name === 'string';
}

/**
 * A payload on stdin can take the internal shape too, so only agy transcripts are kept as its
 * transcript paths. CodeMie's own events name the transcript it located, which always is one.
 */
function withAgyTranscriptsOnly(event: Record<string, unknown>): BaseHookEvent {
  const transcriptPath = typeof event.transcript_path === 'string' && isAgyTranscriptPath(event.transcript_path)
    ? event.transcript_path
    : '';
  const transcriptPaths = Array.isArray(event.transcript_paths)
    ? { transcript_paths: event.transcript_paths.filter((path) => typeof path === 'string' && isAgyTranscriptPath(path)) }
    : {};
  return { ...event, transcript_path: transcriptPath, ...transcriptPaths } as unknown as BaseHookEvent;
}

/**
 * Maps agy hook payloads to BaseHookEvent. A payload without `hookEventName`, or without a
 * `conversationId` that is a single folder name, maps to empty fields, which the hook
 * command's validation rejects.
 */
export class AgyHookTransformer implements HookTransformer {
  constructor(readonly agentName: string) {}

  transform(event: unknown): BaseHookEvent {
    const payload = isRecord(event) ? event : {};
    if (isInternalEvent(payload)) {
      return withAgyTranscriptsOnly(payload);
    }

    const conversationId = readString(payload, 'conversationId');
    const sessionId = conversationId && isAgyConversationId(conversationId) ? conversationId : '';
    const cwd = readString(payload, 'cwd');
    return {
      session_id: sessionId,
      // The named conversation's own transcript; the payload's `transcriptPath` is never read.
      transcript_path: sessionId ? getAgyTranscriptPath(sessionId) : '',
      hook_event_name: eventNameOf(payload, conversationId),
      permission_mode: 'default',
      ...(cwd && { cwd }),
    };
  }
}
