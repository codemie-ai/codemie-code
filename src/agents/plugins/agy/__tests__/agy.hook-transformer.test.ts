/**
 * Antigravity CLI hook payload → BaseHookEvent.
 *
 * @group unit
 */

import { describe, it, expect } from 'vitest';
import { AGY_SUBAGENT_EVENT, AgyHookTransformer } from '../agy.hook-transformer.js';
import { getAgyTranscriptPath } from '../agy.paths.js';

const TRANSCRIPT = '/home/u/.gemini/antigravity-cli/brain/conv-1/.system_generated/logs/transcript_full.jsonl';

describe('AgyHookTransformer', () => {
  const transformer = new AgyHookTransformer('agy');

  it('takes its agent name from the constructor', () => {
    expect(new AgyHookTransformer('agy-acp').agentName).toBe('agy-acp');
  });

  it('maps the camelCase payload to the internal event', () => {
    const event = transformer.transform({
      conversationId: 'conv-1',
      rootConversationId: 'conv-1',
      transcriptPath: TRANSCRIPT,
      cwd: '/work/project',
      hookEventName: 'Stop',
      modelName: 'gpt-5',
      terminationReason: 'done',
      workspacePaths: ['/work/project'],
    });

    expect(event).toEqual({
      session_id: 'conv-1',
      transcript_path: TRANSCRIPT,
      hook_event_name: 'Stop',
      permission_mode: 'default',
      cwd: '/work/project',
    });
  });

  it("maps a subagent conversation's payload, which names another root conversation, to the ignored subagent event", () => {
    const event = transformer.transform({
      conversationId: 'sub-1',
      rootConversationId: 'conv-1',
      hookEventName: 'SessionStart',
      cwd: '/work/project',
    });

    expect(event.hook_event_name).toBe(AGY_SUBAGENT_EVENT);
    expect(event.session_id).toBe('sub-1');
  });

  it('derives the transcript path from the conversation id when the payload has none', () => {
    const event = transformer.transform({ conversationId: 'conv-2', hookEventName: 'SessionStart' });

    expect(event.transcript_path).toBe(getAgyTranscriptPath('conv-2'));
  });

  it('omits cwd when the payload has none', () => {
    const event = transformer.transform({ conversationId: 'conv-1', hookEventName: 'SessionStart' });

    expect(event).not.toHaveProperty('cwd');
  });

  it('leaves the required fields empty for the hook validation to reject', () => {
    const event = transformer.transform({ cwd: '/work/project' });

    expect(event.session_id).toBe('');
    expect(event.hook_event_name).toBe('');
    expect(event.transcript_path).toBe('');
  });

  it('treats a non-object payload as empty', () => {
    const event = transformer.transform('not json');

    expect(event).toEqual({ session_id: '', transcript_path: '', hook_event_name: '', permission_mode: 'default' });
  });

  it('passes CodeMie’s own synthetic SessionEnd through unchanged', () => {
    const synthetic = {
      hook_event_name: 'SessionEnd',
      session_id: 'conv-1',
      transcript_path: TRANSCRIPT,
      permission_mode: 'default',
      cwd: '/work/project',
      reason: 'interrupted',
      endTimeFromActivity: true,
    };

    expect(transformer.transform(synthetic)).toEqual(synthetic);
  });
});
