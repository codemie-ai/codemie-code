/**
 * Collects the ticket-evidence inputs of a Copilot session from its `events.jsonl` events.
 *
 * Pure: the caller reads the events. Prompt and command text only flows into the evidence builder,
 * which emits keys and URLs, never the text itself.
 */

import type { CopilotEvent, CopilotToolStartData, CopilotToolCompleteData } from '../../../agents/plugins/copilot-cli/copilot-cli-event-types.js';
import { isSubagentPrompt, normalizeUserPrompt } from '../../../agents/plugins/copilot-cli/copilot-cli.constants.js';
import { branchCursor } from '../../../agents/plugins/copilot-cli/copilot-cli.file-operations.js';
import { isGhCommand, isJiraCreateTool, type EvidenceInputs, type EvidenceToolCall } from './ticket-evidence.js';

const MAX_RESULT_CHARS = 16 * 1024;

function stripSystemMarkup(text: string): string {
  return text
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, ' ')
    .replace(/<reminder>[\s\S]*?<\/reminder>/gi, ' ')
    .replace(/<system_notification>[\s\S]*?<\/system_notification>/gi, ' ')
    .trim();
}

function resultText(result: unknown): string | undefined {
  if (typeof result === 'string') return result;
  if (typeof result !== 'object' || result === null) return undefined;
  const { content, detailedContent } = result as { content?: unknown; detailedContent?: unknown };
  const parts = [content, detailedContent].filter((part): part is string => typeof part === 'string' && part.length > 0);
  return parts.length > 0 ? parts.join('\n') : undefined;
}

export function collectCopilotEvidenceInputs(events: CopilotEvent[]): EvidenceInputs {
  const prompts: string[] = [];
  const calls = new Map<string, EvidenceToolCall>();
  const turnBranches: string[] = [];
  const visitedBranches: string[] = [];
  const branchAt = branchCursor(events);

  for (const event of events) {
    switch (event.type) {
      case 'session.start':
      case 'session.resume':
      case 'session.context_changed': {
        const branch = branchAt(event);
        if (branch) visitedBranches.push(branch);
        break;
      }
      case 'tool.execution_start': {
        const data = (event.data ?? {}) as CopilotToolStartData;
        if (!data.toolCallId || !data.toolName) break;
        const args = data.arguments;
        const command = typeof args === 'object' && args !== null ? (args as { command?: unknown }).command : undefined;
        calls.set(data.toolCallId, {
          name: data.toolName,
          arguments: args,
          ...(typeof command === 'string' ? { command } : {}),
        });
        break;
      }
      case 'tool.execution_complete': {
        const data = (event.data ?? {}) as CopilotToolCompleteData;
        const call = data.toolCallId ? calls.get(data.toolCallId) : undefined;
        // Only gh / glab output (PR/MR URLs) and Jira create results (the new issue key) are kept; other output is large and irrelevant.
        if (call?.command && isGhCommand(call.command)) {
          call.output = resultText(data.result);
        } else if (call && isJiraCreateTool(call.name)) {
          call.output = resultText(data.result)?.slice(0, MAX_RESULT_CHARS);
        }
        break;
      }
      case 'user.message': {
        const data = (event.data ?? {}) as { text?: string; content?: string; transformedContent?: string };
        if (!isSubagentPrompt(event.data)) {
          const raw = typeof data.text === 'string' && data.text.trim() ? data.text : data.content;
          if (typeof raw === 'string') {
            const text = stripSystemMarkup(normalizeUserPrompt(raw, data.transformedContent));
            if (text) prompts.push(text);
          }
          const branch = branchAt(event);
          if (branch) turnBranches.push(branch);
        }
        break;
      }
      case 'assistant.message': {
        const branch = branchAt(event);
        if (branch) turnBranches.push(branch);
        break;
      }
      default:
        break;
    }
  }

  return {
    prompts,
    toolCalls: [...calls.values()],
    turnBranches: turnBranches.length > 0 ? turnBranches : visitedBranches,
  };
}
