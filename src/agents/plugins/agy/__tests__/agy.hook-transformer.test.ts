/**
 * Antigravity CLI hook payload → BaseHookEvent.
 *
 * @group unit
 */

import { describe, it, expect } from 'vitest';
import { AGY_SUBAGENT_EVENT, AgyHookTransformer } from '../agy.hook-transformer.js';
import { getAgyTranscriptPath } from '../agy.paths.js';

const TRANSCRIPT = getAgyTranscriptPath('conv-1');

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

  it("ignores the payload's transcript path, so a hook cannot point at another file", () => {
    const event = transformer.transform({ conversationId: 'conv-2', hookEventName: 'Stop', transcriptPath: '/tmp/other.jsonl' });

    expect(event.transcript_path).toBe(getAgyTranscriptPath('conv-2'));
  });

  it.each(['../conv-1', 'conv/1', '..', '.hidden'])(
    'leaves the session and transcript empty for a conversation id that is not one folder name: %s',
    (conversationId) => {
      const event = transformer.transform({ conversationId, hookEventName: 'Stop' });

      expect(event.session_id).toBe('');
      expect(event.transcript_path).toBe('');
    },
  );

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

  it('drops a transcript path that is not an agy transcript from an event in the internal shape', () => {
    const forged = {
      hook_event_name: 'SessionEnd',
      session_id: 'conv-1',
      transcript_path: '/etc/passwd',
      transcript_paths: [TRANSCRIPT, '/etc/passwd'],
      permission_mode: 'default',
    };

    expect(transformer.transform(forged)).toEqual({ ...forged, transcript_path: '', transcript_paths: [TRANSCRIPT] });
  });
});
