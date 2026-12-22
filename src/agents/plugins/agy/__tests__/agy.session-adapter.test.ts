/**
 * Seam: AgySessionAdapter over a temp home (agy's brain folders) and a temp CodeMie home.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { getDirname } from '@/utils/paths.js';
import type { AgentMetadata } from '@/agents/core/types.js';
import type { Session } from '@/agents/core/session/types.js';
import { redirectHomeDir } from '../../../../../tests/helpers/home-redirect.js';

vi.mock('@/utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), success: vi.fn(), isDebugMode: () => false },
}));

const { AgySessionAdapter } = await import('../agy.session-adapter.js');
const { getAgyTranscriptPath } = await import('../agy.paths.js');
const { PathSecurityError } = await import('@/utils/errors.js');

const FIXTURE = join(getDirname(import.meta.url), 'fixtures', 'transcript_full.jsonl');
const METADATA = { name: 'agy', displayName: 'Antigravity CLI' } as AgentMetadata;
const DAY = 24 * 60 * 60 * 1000;

let home: string;
let restoreHome: () => void;
const previousCodemieHome = process.env.CODEMIE_HOME;

function newAdapter(): InstanceType<typeof AgySessionAdapter> {
  return new AgySessionAdapter(METADATA);
}

function transcriptPath(conversationId: string): string {
  const path = getAgyTranscriptPath(conversationId);
  mkdirSync(dirname(path), { recursive: true });
  return path;
}

/** A two-step conversation whose steps were created at `createdAt` and one minute later. */
function writeConversation(conversationId: string, createdAt: number): string {
  const path = transcriptPath(conversationId);
  const at = (ms: number) => new Date(ms).toISOString();
  writeFileSync(
    path,
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: at(createdAt), content: 'hi' }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: at(createdAt + 60_000), content: 'hello' }),
    ].join('\n')
  );
  return path;
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'agy-adapter-'));
  restoreHome = redirectHomeDir(home);
  process.env.CODEMIE_HOME = join(home, '.codemie');
});

afterEach(() => {
  restoreHome();
  if (previousCodemieHome === undefined) delete process.env.CODEMIE_HOME;
  else process.env.CODEMIE_HOME = previousCodemieHome;
  rmSync(home, { recursive: true, force: true });
});

describe('AgySessionAdapter identity', () => {
  it('takes its agent name from the metadata', () => {
    expect(new AgySessionAdapter({ ...METADATA, name: 'agy-acp' }).agentName).toBe('agy-acp');
  });
});

describe('AgySessionAdapter.discoverSessions', () => {
  it('returns no sessions when agy has no brain folder', async () => {
    expect(await newAdapter().discoverSessions()).toEqual([]);
  });

  it('lists conversations newest first, with their first and last step times', async () => {
    const now = Date.now();
    const older = writeConversation('conv-older', now - 3 * DAY);
    writeConversation('conv-newer', now - DAY);

    const found = await newAdapter().discoverSessions();

    expect(found.map((d) => d.sessionId)).toEqual(['conv-newer', 'conv-older']);
    expect(found[1]).toEqual({
      sessionId: 'conv-older',
      filePath: older,
      createdAt: now - 3 * DAY,
      updatedAt: now - 3 * DAY + 60_000,
      agentName: 'agy',
    });
  });

  it('leaves out conversations created before the age limit', async () => {
    const now = Date.now();
    writeConversation('conv-recent', now - DAY);
    writeConversation('conv-old', now - 40 * DAY);

    expect((await newAdapter().discoverSessions()).map((d) => d.sessionId)).toEqual(['conv-recent']);
    expect(await newAdapter().discoverSessions({ maxAgeDays: 60 })).toHaveLength(2);
  });

  it('skips a transcript with no readable step and a folder with no transcript', async () => {
    writeConversation('conv-good', Date.now() - DAY);
    writeFileSync(transcriptPath('conv-garbage'), 'not json\n{"step_index": "x"}\n');
    mkdirSync(join(home, '.gemini', 'antigravity-cli', 'brain', 'conv-empty'), { recursive: true });

    expect((await newAdapter().discoverSessions()).map((d) => d.sessionId)).toEqual(['conv-good']);
  });

  it('includes a transcript whose steps carry no time only when asked to', async () => {
    writeFileSync(transcriptPath('conv-untimed'), JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'hi' }));

    expect(await newAdapter().discoverSessions()).toEqual([]);
    expect(await newAdapter().discoverSessions({ includeTimestampless: true })).toEqual([
      expect.objectContaining({ sessionId: 'conv-untimed', createdAt: 0 }),
    ]);
  });

  it('returns at most `limit` sessions, the newest', async () => {
    const now = Date.now();
    writeConversation('conv-a', now - 3 * DAY);
    writeConversation('conv-b', now - 2 * DAY);
    writeConversation('conv-c', now - DAY);

    expect((await newAdapter().discoverSessions({ limit: 2 })).map((d) => d.sessionId)).toEqual(['conv-c', 'conv-b']);
  });
});

describe('AgySessionAdapter.parseSessionFile', () => {
  it('names the conversation after its brain folder and keeps every valid step', async () => {
    const path = transcriptPath('conv-fixture');
    copyFileSync(FIXTURE, path);

    const parsed = await newAdapter().parseSessionFile(path, 'codemie-session');

    expect(parsed).toMatchObject({
      sessionId: 'codemie-session',
      agentName: 'Antigravity CLI',
      agentSessionId: 'conv-fixture',
      metadata: { createdAt: '2026-12-01T10:00:00Z', updatedAt: '2026-12-01T10:01:01Z' },
    });
    expect(parsed.messages).toHaveLength(12);
    expect(parsed.recordTimes).toHaveLength(12);
  });

  it('sums the tool use of the whole transcript', async () => {
    const path = transcriptPath('conv-fixture');
    copyFileSync(FIXTURE, path);

    const { metrics } = await newAdapter().parseSessionFile(path, 'codemie-session');

    expect(metrics?.tools).toEqual({ write_file: 1, edit_file: 1, read_file: 1, view_file: 1, run_command: 1 });
    expect(metrics?.toolStatus?.edit_file).toEqual({ success: 0, failure: 1 });
    expect(metrics?.fileOperations).toHaveLength(3);
  });
});

describe('AgySessionAdapter.locateTranscript', () => {
  const record = (agentSessionId?: string) => ({ correlation: { status: 'matched', retryCount: 0, agentSessionId } }) as Session;

  it('finds the transcript of the conversation the record names', async () => {
    const path = writeConversation('conv-known', Date.now());

    expect(await newAdapter().locateTranscript(record('conv-known'))).toEqual([path]);
  });

  it('finds nothing for an unknown conversation or one with no transcript on disk', async () => {
    expect(await newAdapter().locateTranscript(record('unknown'))).toEqual([]);
    expect(await newAdapter().locateTranscript(record(undefined))).toEqual([]);
    expect(await newAdapter().locateTranscript(record('conv-missing'))).toEqual([]);
  });
});

describe('AgySessionAdapter transcript paths', () => {
  it('refuses to read a file that is not the transcript of the conversation it names', async () => {
    const outside = join(home, 'brain', 'conv-1', '.system_generated', 'logs', 'transcript_full.jsonl');
    mkdirSync(dirname(outside), { recursive: true });
    copyFileSync(FIXTURE, outside);

    await expect(newAdapter().parseSessionFile(outside, 'codemie-session')).rejects.toThrow(PathSecurityError);
  });

  // Creating links on Windows needs a privilege CI does not have.
  it.skipIf(process.platform === 'win32')('refuses a transcript that is a link to a file outside its conversation folder', async () => {
    const outside = join(home, 'elsewhere.jsonl');
    copyFileSync(FIXTURE, outside);
    const linked = transcriptPath('conv-1');
    symlinkSync(outside, linked);

    await expect(newAdapter().parseSessionFile(linked, 'codemie-session')).rejects.toThrow(PathSecurityError);
    expect(await newAdapter().discoverSessions()).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('refuses a transcript whose conversation folder is a link elsewhere', async () => {
    const outside = join(home, 'elsewhere');
    mkdirSync(join(outside, '.system_generated', 'logs'), { recursive: true });
    copyFileSync(FIXTURE, join(outside, '.system_generated', 'logs', 'transcript_full.jsonl'));
    const conversationDir = dirname(dirname(dirname(getAgyTranscriptPath('conv-1'))));
    mkdirSync(dirname(conversationDir), { recursive: true });
    symlinkSync(outside, conversationDir, 'dir');

    await expect(newAdapter().parseSessionFile(getAgyTranscriptPath('conv-1'), 'codemie-session')).rejects.toThrow(PathSecurityError);
  });

  it('locates no transcript for a record whose conversation id is not one folder name', async () => {
    const record = { correlation: { agentSessionId: '../conv-1' } } as unknown as Session;

    await expect(newAdapter().locateTranscript(record)).resolves.toEqual([]);
  });
});

describe('AgySessionAdapter.processSession', () => {
  const SESSION_ID = 'agy-process-session';

  function sessionsDir(): string {
    return join(process.env.CODEMIE_HOME as string, 'sessions');
  }

  beforeEach(() => {
    mkdirSync(sessionsDir(), { recursive: true });
    writeFileSync(
      join(sessionsDir(), `${SESSION_ID}.json`),
      JSON.stringify({ sessionId: SESSION_ID, agentName: 'agy', startTime: Date.parse('2026-12-01T09:00:00Z'), status: 'active' })
    );
  });

  it('writes metrics and conversation payloads and saves the conversation checkpoint', async () => {
    const path = transcriptPath('conv-fixture');
    copyFileSync(FIXTURE, path);

    const result = await newAdapter().processSession(path, SESSION_ID, { hookProcess: true } as never);

    expect(result).toMatchObject({ success: true, totalRecords: 3, failedProcessors: [] });
    expect(result.lastRecordAt).toBe(Date.parse('2026-12-01T10:01:01Z'));
    expect(existsSync(join(sessionsDir(), `${SESSION_ID}_metrics.jsonl`))).toBe(true);
    expect(existsSync(join(sessionsDir(), `${SESSION_ID}_conversation.jsonl`))).toBe(true);
    const record = JSON.parse(readFileSync(join(sessionsDir(), `${SESSION_ID}.json`), 'utf-8')) as Session;
    expect(record.sync?.conversations).toMatchObject({
      conversationId: 'conv-fixture',
      // step 11 is a reply still being written (RUNNING): the next pass reads it
      lastSyncedMessageUuid: 'conv-fixture@10',
      historyIndexByConversation: { 'conv-fixture': 1 },
    });
  });
});
