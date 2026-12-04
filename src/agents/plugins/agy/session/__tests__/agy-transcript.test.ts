import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { getDirname } from '@/utils/paths.js';

vi.mock('@/utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), success: vi.fn(), isDebugMode: () => false },
}));

const { readAgyTranscript, userPromptText, toolInvocationsAt, summarizeToolUse, allToolInvocations } = await import('../agy-transcript.js');
type AgyStep = import('../agy-transcript.js').AgyStep;

const FIXTURE = join(getDirname(import.meta.url), '..', '..', '__tests__', 'fixtures', 'transcript_full.jsonl');

function step(step_index: number, type: AgyStep['type'], extra: Partial<AgyStep> = {}): AgyStep {
  return { step_index, type, ...extra };
}

describe('readAgyTranscript', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'agy-transcript-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('skips malformed lines and steps of an unknown type', async () => {
    const steps = await readAgyTranscript(FIXTURE);

    expect(steps.map((s) => s.step_index)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(steps.find((s) => s.step_index === 5)?.type).toBe('CHECKPOINT');
  });

  it('orders steps by step_index and keeps the last copy of a step written twice', async () => {
    const file = join(dir, 'transcript_full.jsonl');
    writeFileSync(
      file,
      [
        JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', status: 'RUNNING' }),
        JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: 'hi' }),
        JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE' }),
      ].join('\n')
    );

    const steps = await readAgyTranscript(file);

    expect(steps.map((s) => [s.step_index, s.status])).toEqual([[1, undefined], [2, 'DONE']]);
  });

  it('gives a step without a model the last model an earlier step named', async () => {
    const steps = await readAgyTranscript(FIXTURE);
    const models = steps.filter((s) => s.type === 'PLANNER_RESPONSE').map((s) => s.model);

    expect(models).toEqual(['gw-model', 'gw-model', 'gw-model', 'other-model']);
    expect(steps[0].model).toBeUndefined();
  });

  it('records a Gemini 4 variant under its catalog model id', async () => {
    const file = join(dir, 'transcript_full.jsonl');
    writeFileSync(file, JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-4-carbon-high' }));

    const steps = await readAgyTranscript(file);

    expect(steps[0].model).toBe('gemini-4-carbon');
  });

  it('keeps a nameless tool call in place, so the calls after it still pair with their results', async () => {
    const file = join(dir, 'transcript_full.jsonl');
    writeFileSync(
      file,
      [
        JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'a' }, { args: {} }, { name: 'c' }] }),
        JSON.stringify({ step_index: 1, type: 'GENERIC', status: 'DONE' }),
        JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'DONE' }),
        JSON.stringify({ step_index: 3, type: 'GENERIC', status: 'ERROR' }),
      ].join('\n')
    );

    const { tools, toolStatus } = summarizeToolUse(allToolInvocations(await readAgyTranscript(file)));

    expect(tools).toEqual({ a: 1, unknown: 1, c: 1 });
    expect(toolStatus.c).toEqual({ success: 0, failure: 1 });
  });

  it('returns no steps for a missing file', async () => {
    expect(await readAgyTranscript(join(dir, 'missing.jsonl'))).toEqual([]);
  });
});

describe('userPromptText', () => {
  it('returns the text inside <USER_REQUEST> without the metadata blocks after it', () => {
    const content =
      '<USER_REQUEST>\nfix the bug\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nlocal time\n</ADDITIONAL_METADATA>\n' +
      '<USER_SETTINGS_CHANGE>\nmodel changed\n</USER_SETTINGS_CHANGE>';

    expect(userPromptText(step(0, 'USER_INPUT', { content }))).toBe('fix the bug');
  });

  it('falls back to the trimmed content when there is no wrapper', () => {
    expect(userPromptText(step(0, 'USER_INPUT', { content: '  plain prompt \n' }))).toBe('plain prompt');
  });

  it('returns null for an empty prompt', () => {
    expect(userPromptText(step(0, 'USER_INPUT', { content: '<USER_REQUEST>\n\n</USER_REQUEST>' }))).toBeNull();
    expect(userPromptText(step(0, 'USER_INPUT'))).toBeNull();
  });
});

describe('toolInvocationsAt', () => {
  const call = (name: string) => ({ name, args: {} });

  it('pairs each call with the GENERIC step at the same position, skipping other step types', () => {
    const steps = [
      step(0, 'PLANNER_RESPONSE', { tool_calls: [call('a'), call('b')] }),
      step(1, 'GENERIC', { status: 'DONE' }),
      step(2, 'CHECKPOINT'),
      step(3, 'GENERIC', { status: 'ERROR' }),
    ];

    const invocations = toolInvocationsAt(steps, 0);

    expect(invocations.map(({ call: c, result }) => [c.name, result?.step_index])).toEqual([['a', 1], ['b', 3]]);
  });

  it('leaves a call without a result when the next model call starts first', () => {
    const steps = [
      step(0, 'PLANNER_RESPONSE', { tool_calls: [call('a'), call('b')] }),
      step(1, 'GENERIC', { status: 'DONE' }),
      step(2, 'PLANNER_RESPONSE'),
      step(3, 'GENERIC', { status: 'DONE' }),
    ];

    const invocations = toolInvocationsAt(steps, 0);

    expect(invocations[1].result).toBeUndefined();
  });

});

describe('summarizeToolUse', () => {
  it('counts success for DONE, failure for ERROR and neither for RUNNING or a missing result', async () => {
    const steps = await readAgyTranscript(FIXTURE);

    const { tools, toolStatus } = summarizeToolUse(allToolInvocations(steps));

    expect(tools).toEqual({ write_file: 1, edit_file: 1, read_file: 1, view_file: 1, run_command: 1 });
    expect(toolStatus).toEqual({
      write_file: { success: 1, failure: 0 },
      edit_file: { success: 0, failure: 1 },
      read_file: { success: 1, failure: 0 },
      view_file: { success: 1, failure: 0 },
      run_command: { success: 0, failure: 0 },
    });
  });

  it('records file operations of the calls that succeeded, with line counts from the arguments', async () => {
    const steps = await readAgyTranscript(FIXTURE);

    const { fileOperations } = summarizeToolUse(allToolInvocations(steps));

    expect(fileOperations).toEqual([
      { type: 'write', path: '/repo/src/greet.ts', format: 'ts', language: 'typescript', linesAdded: 2 },
      { type: 'read', path: '/repo/package.json', format: 'json', language: 'json' },
      { type: 'read', path: '/repo/src/greet.ts', format: 'ts', language: 'typescript' },
    ]);
  });

  it('counts the added and removed lines of a successful edit', () => {
    const steps = [
      step(0, 'PLANNER_RESPONSE', {
        tool_calls: [{ name: 'edit_file', args: { Path: 'a.py', Target: 'x', Replacement: 'y\nz\n' } }],
      }),
      step(1, 'GENERIC', { status: 'DONE' }),
    ];

    const { fileOperations } = summarizeToolUse(toolInvocationsAt(steps, 0));

    expect(fileOperations).toEqual([
      { type: 'edit', path: 'a.py', format: 'py', language: 'python', linesAdded: 2, linesRemoved: 1 },
    ]);
  });
});
