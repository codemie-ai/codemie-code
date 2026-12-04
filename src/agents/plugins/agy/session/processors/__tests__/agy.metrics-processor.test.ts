/**
 * Seam: AgyMetricsProcessor over the real MetricsWriter on a temp CodeMie home, fed the synthetic
 * fixture transcript.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { getDirname } from '@/utils/paths.js';
import type { MetricDelta } from '@/agents/core/metrics/types.js';

vi.mock('@/utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), success: vi.fn(), isDebugMode: () => false },
}));

const { AgyMetricsProcessor } = await import('../agy.metrics-processor.js');
const { readAgyTranscript } = await import('../../agy-transcript.js');
type AgyParsedSession = import('../../agy-transcript.js').AgyParsedSession;
type AgyStep = import('../../agy-transcript.js').AgyStep;

const FIXTURE = join(getDirname(import.meta.url), '..', '..', '..', '__tests__', 'fixtures', 'transcript_full.jsonl');
const SESSION_ID = 'agy-metrics-session';
const CONVERSATION_ID = 'conv-1';
const T0 = Date.parse('2026-12-01T10:00:00Z');

let home: string;
let sessionsDir: string;
const previousHome = process.env.CODEMIE_HOME;

function session(steps: AgyStep[]): AgyParsedSession {
  return { sessionId: SESSION_ID, agentName: 'Antigravity CLI', agentSessionId: CONVERSATION_ID, metadata: {}, messages: steps };
}

function writeRecord(startTime: number): void {
  writeFileSync(join(sessionsDir, `${SESSION_ID}.json`), JSON.stringify({ sessionId: SESSION_ID, startTime }));
}

function storedActiveDurationMs(): number | undefined {
  return (JSON.parse(readFileSync(join(sessionsDir, `${SESSION_ID}.json`), 'utf-8')) as { activeDurationMs?: number }).activeDurationMs;
}

function writtenDeltas(): MetricDelta[] {
  return readFileSync(join(sessionsDir, `${SESSION_ID}_metrics.jsonl`), 'utf-8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as MetricDelta);
}

async function run(steps: AgyStep[], context: Record<string, unknown> = {}) {
  return new AgyMetricsProcessor().process(session(steps), context as never);
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'agy-metrics-'));
  process.env.CODEMIE_HOME = home;
  sessionsDir = join(home, 'sessions');
  mkdirSync(sessionsDir, { recursive: true });
  writeRecord(T0);
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.CODEMIE_HOME;
  else process.env.CODEMIE_HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
});

describe('AgyMetricsProcessor', () => {
  it('writes one delta per finished model call, keyed by conversation and step index', async () => {
    const result = await run(await readAgyTranscript(FIXTURE));

    expect(result.success).toBe(true);
    expect(writtenDeltas().map((d) => [d.recordId, d.timestamp])).toEqual([
      ['conv-1:1', Date.parse('2026-12-01T10:00:02Z')],
      ['conv-1:6', Date.parse('2026-12-01T10:00:06Z')],
      ['conv-1:9', Date.parse('2026-12-01T10:00:10Z')],
    ]);
  });

  it('carries the tools, tool outcomes and file operations of its own step only', async () => {
    await run(await readAgyTranscript(FIXTURE));
    const [first, second, third] = writtenDeltas();

    expect(first.tools).toEqual({ write_file: 1, edit_file: 1, read_file: 1 });
    expect(first.toolStatus?.edit_file).toEqual({ success: 0, failure: 1 });
    expect(first.fileOperations?.map((op) => op.type)).toEqual(['write', 'read']);
    expect(second.toolStatus).toEqual({ view_file: { success: 1, failure: 0 }, run_command: { success: 0, failure: 0 } });
    expect(third.tools).toEqual({});
    expect(third.toolStatus).toBeUndefined();
    expect(third.fileOperations).toBeUndefined();
  });

  it('names the step model, or the last model an earlier step named', async () => {
    await run(await readAgyTranscript(FIXTURE));

    expect(writtenDeltas().map((d) => d.models)).toEqual([['gw-model'], ['gw-model'], ['gw-model']]);
  });

  it('omits models when no step names one', async () => {
    await run([{ step_index: 0, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-01T10:00:01Z' }]);

    expect(writtenDeltas()[0].models).toBeUndefined();
  });

  it('attaches the prompt text, without agy wrappers, to the first delta after it only', async () => {
    await run(await readAgyTranscript(FIXTURE));

    expect(writtenDeltas().map((d) => d.userPrompts)).toEqual([[{ count: 1, text: 'add a greeting module' }], undefined, undefined]);
  });

  it('sets the git branch from the processing context', async () => {
    await run(await readAgyTranscript(FIXTURE), { gitBranch: 'feat/agy' });

    expect(writtenDeltas().every((d) => d.gitBranch === 'feat/agy')).toBe(true);
  });

  it('writes each delta once over repeated passes and only the new one after a step is appended', async () => {
    const steps = await readAgyTranscript(FIXTURE);
    const firstCall = steps.filter((s) => s.step_index <= 4);

    await run(firstCall);
    await run(firstCall);
    expect(writtenDeltas().map((d) => d.recordId)).toEqual(['conv-1:1']);

    await run(steps);
    await run(steps);
    expect(writtenDeltas().map((d) => d.recordId)).toEqual(['conv-1:1', 'conv-1:6', 'conv-1:9']);
  });

  it('holds a model call back until each of its tools has a result, then writes it with the outcomes', async () => {
    const steps = await readAgyTranscript(FIXTURE);
    const upTo = (index: number): AgyStep[] => steps.filter((s) => s.step_index <= index);

    await run(upTo(8));
    expect(writtenDeltas().map((d) => d.recordId)).toEqual(['conv-1:1']);

    const runCommandDone = { ...steps.find((s) => s.step_index === 8)!, status: 'DONE' };
    await run([...upTo(7), runCommandDone]);
    expect(writtenDeltas().at(-1)).toMatchObject({
      recordId: 'conv-1:6',
      toolStatus: { view_file: { success: 1, failure: 0 }, run_command: { success: 1, failure: 0 } },
    });
  });

  it('writes a call whose tools never ended on the final pass of the session', async () => {
    const steps = await readAgyTranscript(FIXTURE);

    await run(steps.filter((s) => s.step_index <= 8), { finalPass: true });

    expect(writtenDeltas().map((d) => d.recordId)).toEqual(['conv-1:1', 'conv-1:6']);
  });

  it('writes only the steps inside the run window', async () => {
    writeRecord(Date.parse('2026-12-01T10:00:05Z'));

    await run(await readAgyTranscript(FIXTURE), { recordsBeforeMs: Date.parse('2026-12-01T10:00:08Z') });

    expect(writtenDeltas().map((d) => d.recordId)).toEqual(['conv-1:6']);
  });

  it('keeps a reply stamped in the second the record started, after its millisecond start', async () => {
    writeRecord(T0 + 400);

    await run([
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: '<USER_REQUEST>say hi</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-01T10:00:00Z', content: 'hi' },
    ]);

    expect(writtenDeltas().map((d) => [d.recordId, d.userPrompts])).toEqual([['conv-1:1', [{ count: 1, text: 'say hi' }]]]);
  });

  it('leaves a reply stamped in the second the next record started to that record', async () => {
    await run(await readAgyTranscript(FIXTURE), { recordsBeforeMs: Date.parse('2026-12-01T10:00:06.500Z') });

    expect(writtenDeltas().map((d) => d.recordId)).toEqual(['conv-1:1']);
  });

  it('stores the active time: each execution from its first step to the reply that ends it', async () => {
    await run(await readAgyTranscript(FIXTURE));

    // 10:00:00 → 10:00:10, then 10:01:00 → 10:01:01; the minute between the turns is idle
    expect(storedActiveDurationMs()).toBe(11_000);
  });

  it('counts a turn agy continued after a background task reported back as a second execution', async () => {
    await run([
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: '<USER_REQUEST>run the build</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-01T10:00:02Z', content: 'Started.' },
      { step_index: 2, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: '2026-12-01T10:01:30Z' },
      { step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-01T10:01:33Z', content: 'Passed.' },
    ]);

    expect(storedActiveDurationMs()).toBe(5_000);
  });

  it('counts only the active time inside the run window', async () => {
    writeRecord(Date.parse('2026-12-01T10:00:05Z'));

    await run(await readAgyTranscript(FIXTURE));

    expect(storedActiveDurationMs()).toBe(6_000);
  });
});
