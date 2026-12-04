/**
 * Seam: AgyConversationsProcessor over a temp CodeMie home; the sync updates it returns are saved
 * the way AgySessionAdapter saves them, so a second pass sees the first one's checkpoint.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { getDirname } from '@/utils/paths.js';
import type { ConversationPayloadRecord } from '@/providers/plugins/sso/session/processors/conversations/types.js';
import type { ProcessingResult } from '@/agents/core/session/BaseProcessor.js';

vi.mock('@/utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), success: vi.fn(), isDebugMode: () => false },
}));

const { AgyConversationsProcessor } = await import('../agy.conversations-processor.js');
const { readAgyTranscript } = await import('../../agy-transcript.js');
const { SessionStore } = await import('@/agents/core/session/SessionStore.js');
const { applyProcessingSyncUpdates } = await import('@/agents/core/session/sync-state-utils.js');
type AgyParsedSession = import('../../agy-transcript.js').AgyParsedSession;
type AgyStep = import('../../agy-transcript.js').AgyStep;

const FIXTURE = join(getDirname(import.meta.url), '..', '..', '..', '__tests__', 'fixtures', 'transcript_full.jsonl');
const SESSION_ID = 'agy-conversations-session';
const CONVERSATION_ID = 'conv-1';

let home: string;
let sessionsDir: string;
const previousHome = process.env.CODEMIE_HOME;

function session(steps: AgyStep[]): AgyParsedSession {
  return { sessionId: SESSION_ID, agentName: 'Antigravity CLI', agentSessionId: CONVERSATION_ID, metadata: {}, messages: steps };
}

async function saveSyncUpdates(result: ProcessingResult): Promise<void> {
  const store = new SessionStore();
  const record = await store.loadSession(SESSION_ID);
  if (record && applyProcessingSyncUpdates(record, [result])) await store.saveSession(record);
}

async function pass(steps: AgyStep[]): Promise<ProcessingResult> {
  const result = await new AgyConversationsProcessor().process(session(steps), {} as never);
  await saveSyncUpdates(result);
  return result;
}

function queued(): ConversationPayloadRecord[] {
  const file = join(sessionsDir, `${SESSION_ID}_conversation.jsonl`);
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf-8').trim().split('\n').map((line) => JSON.parse(line) as ConversationPayloadRecord);
}

function writeRecord(times: { startTime: number; ownerStartedAt?: number }): void {
  writeFileSync(join(sessionsDir, `${SESSION_ID}.json`), JSON.stringify({ sessionId: SESSION_ID, agentName: 'agy', status: 'active', ...times }));
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'agy-conversations-'));
  process.env.CODEMIE_HOME = home;
  sessionsDir = join(home, 'sessions');
  mkdirSync(sessionsDir, { recursive: true });
  writeRecord({ startTime: Date.parse('2026-12-01T09:00:00Z') });
});

afterEach(() => {
  delete process.env.CODEMIE_CONV_SYNC_DISABLED;
  if (previousHome === undefined) delete process.env.CODEMIE_HOME;
  else process.env.CODEMIE_HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
});

describe('AgyConversationsProcessor', () => {
  it('queues one payload per turn: the prompt, then the replies of the turn joined', async () => {
    await pass(await readAgyTranscript(FIXTURE));
    const [first, second] = queued();

    expect(queued()).toHaveLength(2);
    expect(first.payloadId).toBe('conv-1@9');
    expect(first.isTurnContinuation).toBe(false);
    expect(first.payload.conversationId).toBe(CONVERSATION_ID);
    expect(first.payload.history.map((entry: { role: string; history_index: number }) => [entry.role, entry.history_index])).toEqual([
      ['User', 0],
      ['Assistant', 0],
    ]);
    expect(first.payload.history[1].message).toBe('I will create the module.\n\nDone: the greeting module is in place.');
    expect(first.payload.history[1].response_time).toBe(10);
    expect(second.payload.history[0].message).toBe('thanks');
    expect(second.payload.history[0].history_index).toBe(1);
    expect(second.payload.history[1].message).toBe('');
  });

  it('keeps the raw prompt in message_raw while message holds only what the user typed', async () => {
    await pass(await readAgyTranscript(FIXTURE));
    const [user] = queued()[0].payload.history;

    expect(user.message).toBe('add a greeting module');
    expect(user.message_raw).toContain('<ADDITIONAL_METADATA>');
  });

  it('attaches the tool calls of the turn as thoughts, marking a failed one as an error', async () => {
    await pass(await readAgyTranscript(FIXTURE));
    const thoughts = queued()[0].payload.history[1].thoughts as Array<{ author_name: string; error: boolean; id: string }>;

    expect(thoughts.map((t) => [t.author_name, t.error])).toEqual([
      ['write_file', false],
      ['edit_file', true],
      ['read_file', false],
      ['view_file', false],
      ['run_command', false],
    ]);
    expect(thoughts[0].id).toBe('conv-1:1:0');
  });

  it("never queues the turns of a resumed conversation before this launch's record, but counts them", async () => {
    await pass([
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-01T08:00:00Z', content: '<USER_REQUEST>asked outside CodeMie</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-01T08:00:02Z', content: 'answered outside CodeMie' },
      { step_index: 2, type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: '<USER_REQUEST>asked through CodeMie</USER_REQUEST>' },
      { step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-01T10:00:02Z', content: 'answered through CodeMie' },
    ]);

    expect(queued().map((p) => p.payloadId)).toEqual(['conv-1@3']);
    expect(queued()[0].payload.history.map((entry: { message: string; history_index: number }) => [entry.message, entry.history_index])).toEqual([
      ['asked through CodeMie', 1],
      ['answered through CodeMie', 1],
    ]);
  });

  it('queues the first prompt of a launch whose record the hook created more than a second after it', async () => {
    // As observed live: agy stamps the prompt at 10:00:00, the wrapper started at 09:59:58.4 and the
    // SessionStart hook created the record at 10:00:01.2
    writeRecord({ startTime: Date.parse('2026-12-01T10:00:01.200Z'), ownerStartedAt: Date.parse('2026-12-01T09:59:58.400Z') });

    await pass([
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: '<USER_REQUEST>say pong</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-01T10:00:02Z', content: 'pong' },
    ]);

    expect(queued().map((p) => p.payloadId)).toEqual(['conv-1@1']);
  });

  it('still leaves out the turns of a resumed conversation written before the launch', async () => {
    writeRecord({ startTime: Date.parse('2026-12-01T10:00:01.200Z'), ownerStartedAt: Date.parse('2026-12-01T09:59:58.400Z') });

    await pass([
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-01T09:59:57Z', content: '<USER_REQUEST>asked by an earlier launch</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-01T09:59:57Z', content: 'answered' },
      { step_index: 2, type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: '<USER_REQUEST>asked by this launch</USER_REQUEST>' },
      { step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-01T10:00:02Z', content: 'answered again' },
    ]);

    expect(queued().map((p) => p.payloadId)).toEqual(['conv-1@3']);
  });

  it('queues only the turns after the checkpoint of the previous pass, continuing its history index', async () => {
    const steps = await readAgyTranscript(FIXTURE);
    await pass(steps.filter((s) => s.step_index <= 9));
    expect(queued().map((p) => p.payloadId)).toEqual(['conv-1@9']);

    const result = await pass(steps);

    expect(queued().map((p) => p.payloadId)).toEqual(['conv-1@9', 'conv-1@10']);
    expect(queued()[1].payload.history[0].history_index).toBe(1);
    expect(result.metadata?.syncUpdates?.conversations?.lastSyncedMessageUuid).toBe('conv-1@10');
  });

  it('queues a turn agy continued without a new prompt again, whole, at its own history index', async () => {
    const firstStop: AgyStep[] = [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: '<USER_REQUEST>run the build</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-01T10:00:02Z', content: 'Started the build.' },
    ];
    const secondStop: AgyStep[] = [
      ...firstStop,
      { step_index: 2, type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: '2026-12-01T10:01:30Z', content: 'background task finished' },
      { step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-01T10:01:32Z', content: 'The build passed.' },
    ];

    await pass(firstStop);
    const result = await pass(secondStop);
    const [, continued] = queued();

    expect(continued.payloadId).toBe('conv-1@3');
    expect(continued.isTurnContinuation).toBe(true);
    expect(continued.historyIndices).toEqual([0, 0]);
    expect(continued.payload.history.map((entry: { role: string; message: string; history_index: number }) => [entry.role, entry.message, entry.history_index])).toEqual([
      ['User', 'run the build', 0],
      ['Assistant', 'Started the build.\n\nThe build passed.', 0],
    ]);
    expect(continued.payload.history[1].response_time).toBe(92);
    expect(result.metadata?.syncUpdates?.conversations?.lastSyncedMessageUuid).toBe('conv-1@3');

    await pass([
      ...secondStop,
      { step_index: 4, type: 'USER_INPUT', created_at: '2026-12-01T10:02:00Z', content: '<USER_REQUEST>thanks</USER_REQUEST>' },
    ]);

    expect(queued().map((p) => [p.payloadId, p.isTurnContinuation, p.historyIndices])).toEqual([
      ['conv-1@1', false, [0, 0]],
      ['conv-1@3', true, [0, 0]],
      ['conv-1@4', false, [1, 1]],
    ]);
  });

  it('leaves a reply still being written for the next pass, then queues its turn again with it', async () => {
    const steps = await readAgyTranscript(FIXTURE);
    await pass(steps);

    await pass(steps.map((s) => (s.step_index === 11 ? { ...s, status: 'DONE', content: 'You are welcome.' } : s)));
    const continued = queued()[2];

    expect(continued.payloadId).toBe('conv-1@11');
    expect(continued.isTurnContinuation).toBe(true);
    expect(continued.payload.history.map((entry: { history_index: number }) => entry.history_index)).toEqual([1, 1]);
    expect(continued.payload.history[1].message).toBe('You are welcome.');
  });

  it('does not hold the checkpoint back for a tool result that stays RUNNING', async () => {
    const steps = await readAgyTranscript(FIXTURE);

    const result = await pass(steps.filter((s) => s.step_index <= 9));

    expect(steps.find((s) => s.step_index === 8)?.status).toBe('RUNNING');
    expect(result.metadata?.syncUpdates?.conversations?.lastSyncedMessageUuid).toBe('conv-1@9');
  });

  it('queues nothing on a pass with no new steps', async () => {
    const steps = await readAgyTranscript(FIXTURE);
    await pass(steps);

    const result = await pass(steps);

    expect(result.message).toBe('No new turns');
    expect(queued()).toHaveLength(2);
  });

  it('skips a turn with neither prompt text nor reply without using a history index', async () => {
    await pass([
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: '<USER_REQUEST></USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-01T10:00:01Z' },
      { step_index: 2, type: 'USER_INPUT', created_at: '2026-12-01T10:00:02Z', content: '<USER_REQUEST>real question</USER_REQUEST>' },
      { step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-01T10:00:03Z', content: 'real answer' },
    ]);

    expect(queued().map((p) => [p.payloadId, p.payload.history[0].history_index])).toEqual([['conv-1@3', 0]]);
  });

  it('records a placeholder for a prompt with no text that still got a reply', async () => {
    await pass([
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: '' },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-01T10:00:01Z', content: 'answer' },
    ]);

    expect(queued()[0].payload.history[0].message).toBe('[non-text prompt]');
  });

  it('does not run when conversation sync is disabled', () => {
    process.env.CODEMIE_CONV_SYNC_DISABLED = '1';

    expect(new AgyConversationsProcessor().shouldProcess(session([{ step_index: 0, type: 'USER_INPUT' }]))).toBe(false);
  });
});
