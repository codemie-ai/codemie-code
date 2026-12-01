import { describe, it, expect } from 'vitest';
import { collectCopilotEvidenceInputs } from '../copilot-evidence.js';
import { branchCursor } from '../../../../agents/plugins/copilot-cli/copilot-cli.file-operations.js';
import type { CopilotEvent } from '../../../../agents/plugins/copilot-cli/copilot-cli-event-types.js';

const start = (branch: string): CopilotEvent => ({ type: 'session.start', data: { context: { branch, cwd: '/r' } } });
const user = (content: string, extra: object = {}): CopilotEvent => ({ type: 'user.message', data: { content, ...extra } });
const toolStart = (id: string, toolName: string, args: unknown): CopilotEvent => ({ type: 'tool.execution_start', data: { toolCallId: id, toolName, arguments: args } });
const toolDone = (id: string, content: string): CopilotEvent => ({ type: 'tool.execution_complete', data: { toolCallId: id, success: true, result: { content } } });

describe('collectCopilotEvidenceInputs', () => {
  it('pairs tool start and complete by id and keeps output only for gh/glab commands', () => {
    const inputs = collectCopilotEvidenceInputs([
      start('main'),
      toolStart('1', 'powershell', { command: 'gh pr create' }),
      toolStart('2', 'powershell', { command: 'cat notes.txt' }),
      toolDone('2', 'https://github.com/o/r/pull/2'),
      toolDone('1', 'https://github.com/o/r/pull/1'),
      toolStart('3', 'atlassian-getJiraIssue', { issueIdOrKey: 'AU-1' }),
    ]);

    expect(inputs.toolCalls).toEqual([
      { name: 'powershell', command: 'gh pr create', arguments: { command: 'gh pr create' }, output: 'https://github.com/o/r/pull/1' },
      { name: 'powershell', command: 'cat notes.txt', arguments: { command: 'cat notes.txt' } },
      { name: 'atlassian-getJiraIssue', arguments: { issueIdOrKey: 'AU-1' } },
    ]);
  });

  it('keeps the result of Jira create calls only', () => {
    const inputs = collectCopilotEvidenceInputs([
      toolStart('1', 'atlassian-createJiraIssue', { parent: 'AU-1' }),
      toolDone('1', '{"key":"AU-2"}'),
      toolStart('2', 'atlassian-getJiraIssue', { issueIdOrKey: 'AU-3' }),
      toolDone('2', '{"key":"AU-3"}'),
    ]);
    expect(inputs.toolCalls.map((c) => c.output)).toEqual(['{"key":"AU-2"}', undefined]);
  });

  it('skips sub-agent prompts and strips system reminders', () => {
    const inputs = collectCopilotEvidenceInputs([
      start('main'),
      user('work on AU-1 <system-reminder>AU-99 internal</system-reminder>'),
      user('sub-agent task AU-98', { source: 'agent-abc' }),
    ]);

    expect(inputs.prompts).toEqual(['work on AU-1']);
  });

  it('follows the branch per turn through resume and context_changed', () => {
    const inputs = collectCopilotEvidenceInputs([
      start('main'),
      user('a'),
      { type: 'session.resume', data: { context: { branch: 'feature/AU-1' } } },
      user('b'),
      { type: 'session.context_changed', data: { branch: 'feature/AU-2' } },
      { type: 'assistant.message', data: {} },
    ]);

    expect(inputs.turnBranches).toEqual(['main', 'feature/AU-1', 'feature/AU-2']);
  });

  it('falls back to the visited branches when there are no turns', () => {
    expect(collectCopilotEvidenceInputs([start('main')]).turnBranches).toEqual(['main']);
  });
});

describe('branchCursor', () => {
  it('keeps the previous branch when an event carries none', () => {
    const events: CopilotEvent[] = [start('main'), { type: 'session.resume', data: { context: {} } }, user('x')];
    const at = branchCursor(events);
    expect(at(events[2])).toBe('main');
  });
});
