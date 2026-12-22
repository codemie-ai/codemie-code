/**
 * ClaudeSessionAdapter.locateTranscript finds a record's transcripts in the projects directory of
 * the record's working directory, bounded by the run window and never taking another record's file.
 * @group unit
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync, realpathSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { Session } from '../../../core/session/types.js';

vi.mock('@/utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), success: vi.fn() },
}));

// Passes through, but records which files are read
vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return { ...actual, readFile: vi.fn(actual.readFile) };
});

const { logger } = await import('@/utils/logger.js');
const { readFile } = await import('fs/promises');
const { ClaudeSessionAdapter } = await import('../claude.session.js');
const { ClaudePluginMetadata } = await import('../claude.plugin.js');

const RUN_START = Date.parse('2026-11-01T12:00:00Z');
const minute = (m: number) => RUN_START + m * 60_000;

let root: string;
let cwd: string;
let projectDir: string;
const previous = { codemie: process.env.CODEMIE_HOME, config: process.env.CLAUDE_CONFIG_DIR };

function transcript(name: string, mtimeMs: number, firstEventMs?: number): string {
  const path = join(projectDir, name);
  writeFileSync(path, firstEventMs === undefined ? '{}\n' : `{"timestamp":"${new Date(firstEventMs).toISOString()}"}\n`);
  utimesSync(path, new Date(mtimeMs), new Date(mtimeMs));
  return path;
}

/** A transcript as Claude writes it: a timestamped queue-operation line, then events carrying the entrypoint. */
function entrypointTranscript(name: string, entrypoint: string | undefined, startMs: number): string {
  const path = join(projectDir, name);
  const lines = [
    JSON.stringify({ type: 'queue-operation', operation: 'enqueue', timestamp: new Date(startMs).toISOString() }),
    JSON.stringify({ type: 'user', ...(entrypoint && { entrypoint }), timestamp: new Date(startMs + 1000).toISOString() }),
  ];
  writeFileSync(path, lines.join('\n') + '\n');
  utimesSync(path, new Date(startMs), new Date(startMs));
  return path;
}

/** A transcript whose first prompt is over 256 KB; `entrypoint` follows `message` on the line, as Claude writes it. */
function largePromptTranscript(name: string, entrypoint: string, startMs: number): string {
  const path = join(projectDir, name);
  const first = `{"timestamp":"${new Date(startMs).toISOString()}","type":"user","message":{"role":"user","content":"${'x'.repeat(300_000)}"},"entrypoint":"${entrypoint}"}`;
  const second = JSON.stringify({ type: 'assistant', entrypoint, timestamp: new Date(startMs + 1000).toISOString() });
  writeFileSync(path, `${first}\n${second}\n`);
  utimesSync(path, new Date(startMs), new Date(startMs));
  return path;
}

function record(extra: Partial<Session> = {}): Session {
  return {
    sessionId: '00000000-0000-4000-8000-0000000000a1',
    agentName: 'claude-acp',
    provider: 'ai-run-sso',
    startTime: RUN_START,
    workingDirectory: cwd,
    status: 'active',
    activeDurationMs: 0,
    correlation: { status: 'pending', retryCount: 0 },
    ...extra,
  };
}

function saveRecord(session: Session): void {
  writeFileSync(join(root, 'codemie', 'sessions', `${session.sessionId}.json`), JSON.stringify(session));
}

beforeEach(() => {
  vi.mocked(readFile).mockClear();
  root = realpathSync(mkdtempSync(join(tmpdir(), 'claude-locate-')));
  cwd = join(root, 'work.space');
  mkdirSync(cwd);
  process.env.CODEMIE_HOME = join(root, 'codemie');
  mkdirSync(join(root, 'codemie', 'sessions'), { recursive: true });
  process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
  projectDir = join(root, 'claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
  mkdirSync(projectDir, { recursive: true });
});

afterEach(() => {
  if (previous.codemie === undefined) delete process.env.CODEMIE_HOME; else process.env.CODEMIE_HOME = previous.codemie;
  if (previous.config === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previous.config;
  rmSync(root, { recursive: true, force: true });
});

const adapter = () => new ClaudeSessionAdapter(ClaudePluginMetadata);

describe('ClaudeSessionAdapter.locateTranscript', () => {
  it('returns [] for a cwd with no projects directory', async () => {
    expect(await adapter().locateTranscript(record({ workingDirectory: join(root, 'unknown') }))).toEqual([]);
  });

  it('excludes a file last written before the run start', async () => {
    transcript('old.jsonl', minute(-30));
    expect(await adapter().locateTranscript(record())).toEqual([]);
  });

  it('excludes a file at or after the next record start in the same directory', async () => {
    saveRecord(record({ sessionId: '00000000-0000-4000-8000-0000000000b2', startTime: minute(10) }));
    const inside = transcript('inside.jsonl', minute(5));
    transcript('later.jsonl', minute(10));
    expect(await adapter().locateTranscript(record())).toEqual([inside]);
  });

  it('windows by the first event time, not the last write', async () => {
    transcript('resumed.jsonl', minute(5), minute(-30));
    const spanning = transcript('spanning.jsonl', minute(20), minute(5));
    saveRecord(record({ sessionId: '00000000-0000-4000-8000-0000000000b2', startTime: minute(10) }));
    expect(await adapter().locateTranscript(record())).toEqual([spanning]);
  });

  it('excludes a file another record already names', async () => {
    const claimed = transcript('claimed.jsonl', minute(2));
    const free = transcript('free.jsonl', minute(3));
    saveRecord(record({
      sessionId: '00000000-0000-4000-8000-0000000000c3',
      agentName: 'claude',
      startTime: minute(-60),
      status: 'completed',
      correlation: { status: 'matched', retryCount: 0, agentSessionFile: claimed },
    }));
    expect(await adapter().locateTranscript(record())).toEqual([free]);
  });

  it('returns two valid files in time order', async () => {
    const second = transcript('b.jsonl', minute(8));
    const first = transcript('a.jsonl', minute(4));
    expect(await adapter().locateTranscript(record())).toEqual([first, second]);
  });

  it('honours CLAUDE_CONFIG_DIR and ignores non-jsonl files', async () => {
    const file = transcript('x.jsonl', minute(3));
    writeFileSync(join(projectDir, 'notes.txt'), 'x');
    expect(await adapter().locateTranscript(record())).toEqual([file]);
    process.env.CLAUDE_CONFIG_DIR = join(root, 'elsewhere');
    expect(await adapter().locateTranscript(record())).toEqual([]);
  });

  it('keeps only ACP-entrypoint transcripts and logs the other-client skipped count', async () => {
    const sdkCli = entrypointTranscript('sdk-cli.jsonl', 'sdk-cli', minute(2));
    const sdkTs = entrypointTranscript('sdk-ts.jsonl', 'sdk-ts', minute(3));
    const legacy = entrypointTranscript('legacy.jsonl', undefined, minute(4));
    entrypointTranscript('terminal.jsonl', 'cli', minute(5));
    entrypointTranscript('vscode.jsonl', 'claude-vscode', minute(6));
    entrypointTranscript('desktop.jsonl', 'claude-desktop', minute(7));
    expect(await adapter().locateTranscript(record())).toEqual([sdkCli, sdkTs, legacy]);
    expect(vi.mocked(logger.debug)).toHaveBeenCalledWith(expect.stringContaining('otherClientSkipped=3'));
  });

  it('finds the entrypoint after a first prompt over 256 KB: a terminal chat is skipped, an ACP one kept', async () => {
    largePromptTranscript('terminal-large.jsonl', 'cli', minute(2));
    const acp = largePromptTranscript('acp-large.jsonl', 'sdk-ts', minute(3));
    expect(await adapter().locateTranscript(record())).toEqual([acp]);
    expect(vi.mocked(logger.debug)).toHaveBeenCalledWith(expect.stringContaining('otherClientSkipped=1'));
  });

  it('does not take a transcript that began long after the last recorded activity of a stranded run', async () => {
    const own = transcript('own.jsonl', minute(6), minute(5));
    transcript('terminal-style.jsonl', minute(2 * 24 * 60 + 60), minute(2 * 24 * 60));
    // Started two days before the late transcript, last active half an hour in
    expect(await adapter().locateTranscript(record({ activityStartedAt: minute(30) }), { stranded: true })).toEqual([own]);
  });

  it('keeps a later chat of a live run whose hooks recorded activity before that chat began', async () => {
    const first = transcript('first.jsonl', minute(6), minute(5));
    const later = transcript('later-chat.jsonl', minute(40), minute(35));
    // onSessionEnd path: no stranded flag, so the last-activity bound does not apply
    expect(await adapter().locateTranscript(record({ activityStartedAt: minute(30) }))).toEqual([first, later]);
  });

  it('keeps a chat of a stranded run that began after another agent started in the same directory', async () => {
    const inside = transcript('inside.jsonl', minute(5), minute(4));
    const later = transcript('later.jsonl', minute(12), minute(11));
    saveRecord(record({ sessionId: '00000000-0000-4000-8000-0000000000b3', agentName: 'claude', startTime: minute(10) }));
    expect(await adapter().locateTranscript(record(), { stranded: true })).toEqual([inside, later]);
  });

  it('bounds a stranded run at the next claude-acp record in the directory', async () => {
    const inside = transcript('inside.jsonl', minute(5), minute(4));
    transcript('later.jsonl', minute(12), minute(11));
    saveRecord(record({ sessionId: '00000000-0000-4000-8000-0000000000b6', startTime: minute(10) }));
    expect(await adapter().locateTranscript(record(), { stranded: true })).toEqual([inside]);
  });

  it('keeps a chat of a live run that began after another agent started in the same directory', async () => {
    const inside = transcript('inside.jsonl', minute(5), minute(4));
    const later = transcript('later.jsonl', minute(12), minute(11));
    saveRecord(record({ sessionId: '00000000-0000-4000-8000-0000000000b4', agentName: 'codex', startTime: minute(10) }));
    expect(await adapter().locateTranscript(record())).toEqual([inside, later]);
  });

  it('bounds a live run at the next claude-acp record in the directory', async () => {
    const inside = transcript('inside.jsonl', minute(5), minute(4));
    transcript('later.jsonl', minute(12), minute(11));
    saveRecord(record({ sessionId: '00000000-0000-4000-8000-0000000000b5', startTime: minute(10) }));
    expect(await adapter().locateTranscript(record())).toEqual([inside]);
  });

  it('does not read a session record last written before the run started', async () => {
    const old = join(root, 'codemie', 'sessions', '00000000-0000-4000-8000-0000000000c4.json');
    const named = transcript('named.jsonl', minute(3), minute(2));
    saveRecord(record({
      sessionId: '00000000-0000-4000-8000-0000000000c4', agentName: 'claude', startTime: minute(-90), status: 'completed',
      correlation: { status: 'matched', retryCount: 0, agentSessionFile: named },
    }));
    utimesSync(old, new Date(minute(-60)), new Date(minute(-60)));
    await adapter().locateTranscript(record());
    expect(vi.mocked(readFile).mock.calls.map(([path]) => String(path))).not.toContain(old);
  });

  it('still excludes a transcript claimed by a record or a marker written during the run', async () => {
    const byRecord = transcript('by-record.jsonl', minute(3), minute(2));
    const byMarker = transcript('by-marker.jsonl', minute(4), minute(3));
    const free = transcript('free.jsonl', minute(5), minute(4));
    saveRecord(record({
      sessionId: '00000000-0000-4000-8000-0000000000c5', agentName: 'claude', startTime: minute(-60), status: 'completed',
      correlation: { status: 'matched', retryCount: 0, agentSessionFile: byRecord },
    }));
    writeFileSync(join(root, 'codemie', 'sessions', 'abcd1234-00000000-0000-4000-8000-0000000000c6-codemie-marker.json'), JSON.stringify({
      transcriptPath: byMarker, codemieSessionId: '00000000-0000-4000-8000-0000000000c6', codemieAgent: 'claude-acp',
    }));
    expect(await adapter().locateTranscript(record())).toEqual([free]);
  });
});
