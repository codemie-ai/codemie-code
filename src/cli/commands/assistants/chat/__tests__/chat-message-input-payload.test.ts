/**
 * Payload-level tests for `assistants chat` message input.
 *
 * Unlike chat-message-source.test.ts, the real message-input readers run here: stdin is fed
 * through an injected stream and --message-file reads a real temp file. Only the API client,
 * config and auth are mocked, so the assertions are on the exact payload sent to the API.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, writeFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { PassThrough } from 'stream';
import { StorageScope } from '@/env/types.js';
import { MESSAGE_INPUT_MAX_BYTES, MESSAGES } from '../../constants.js';

const h = vi.hoisted(() => ({
  configLoad: vi.fn(),
  loadAssistantsByScope: vi.fn(),
  getAuthenticatedClient: vi.fn(),
  promptReauthentication: vi.fn(),
  loadConversationHistory: vi.fn(),
  appendConversationTurn: vi.fn(),
  detectFileUploadsFromSession: vi.fn(),
  readFilesFromPaths: vi.fn(),
  detectCodexFileUploads: vi.fn(),
  prompt: vi.fn(),
  ora: vi.fn(),
  stdinStream: { current: undefined as NodeJS.ReadableStream | undefined },
  client: {
    assistants: { chat: vi.fn() },
    files: { bulkUpload: vi.fn() },
  },
  spinner: { start: vi.fn(), stop: vi.fn(), fail: vi.fn() },
}));

vi.mock('@/utils/config.js', () => ({
  ConfigLoader: { load: h.configLoad, loadAssistantsByScope: h.loadAssistantsByScope },
}));
vi.mock('@/utils/auth.js', () => ({
  getAuthenticatedClient: h.getAuthenticatedClient,
  promptReauthentication: h.promptReauthentication,
}));
// Real readers; stdin reads come from the injected stream instead of process.stdin.
vi.mock('@/utils/message-input.js', async () => {
  const actual = await vi.importActual<typeof import('@/utils/message-input.js')>('@/utils/message-input.js');
  return {
    ...actual,
    readMessageStdin: (opts: Parameters<typeof actual.readMessageStdin>[0]) =>
      actual.readMessageStdin({ ...opts, isTTY: false, stream: h.stdinStream.current }),
  };
});
vi.mock('../historyLoader.js', () => ({ loadConversationHistory: h.loadConversationHistory }));
vi.mock('../historyPersister.js', () => ({ appendConversationTurn: h.appendConversationTurn }));
vi.mock('../claudeUploadsDetector.js', () => ({
  detectFileUploadsFromSession: h.detectFileUploadsFromSession,
  readFilesFromPaths: h.readFilesFromPaths,
}));
vi.mock('../codexUploadsDetector.js', () => ({ detectCodexFileUploads: h.detectCodexFileUploads }));
vi.mock('inquirer', () => ({ default: { prompt: h.prompt } }));
vi.mock('ora', () => ({ default: h.ora }));

const ASSISTANT = {
  id: 'asst-1',
  name: 'Jira Bot',
  slug: 'jira-bot',
  registeredAt: '2026-01-01T00:00:00.000Z',
};

const ENV_KEYS = ['CODEMIE_SESSION_ID', 'CODEMIE_JWT_TOKEN', 'CODEMIE_AGENT'] as const;
const ONE_MIB = 1048576;
const ATTACHMENT = { fileName: 'a.txt', mediaType: 'text/plain', data: Buffer.from('attached').toString('base64') };

async function run(args: string[]): Promise<void> {
  const { createAssistantsChatCommand } = await import('../index.js');
  await createAssistantsChatCommand().parseAsync(['node', 'chat', ...args]);
}

function pipeStdin(data: string | Buffer): void {
  const stream = new PassThrough();
  const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
  const chunk = 64 * 1024;
  for (let i = 0; i < buf.length; i += chunk) {
    stream.write(buf.subarray(i, i + chunk));
  }
  stream.end();
  h.stdinStream.current = stream;
}

function normalize(text: string): string {
  return text.replace(/\s+/g, ' ');
}

function sentPayload(): { text: string; content_raw: string; file_names?: string[] } {
  expect(h.client.assistants.chat).toHaveBeenCalledTimes(1);
  return h.client.assistants.chat.mock.calls[0][1];
}

describe('assistants chat message input payload', () => {
  const savedEnv: Record<string, string | undefined> = {};
  let dir: string;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'chat-message-input-'));
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }

    vi.resetAllMocks();
    h.stdinStream.current = undefined;
    h.spinner.start.mockReturnValue(h.spinner);
    h.ora.mockReturnValue(h.spinner);

    h.configLoad.mockImplementation(async () => ({ provider: 'ai-run-sso', authMethod: 'sso' }));
    h.loadAssistantsByScope.mockImplementation(async (scope: string) =>
      scope === StorageScope.GLOBAL ? [ASSISTANT] : []
    );
    h.getAuthenticatedClient.mockResolvedValue(h.client);
    h.promptReauthentication.mockResolvedValue(false);
    h.loadConversationHistory.mockResolvedValue([]);
    h.appendConversationTurn.mockResolvedValue(undefined);
    h.detectFileUploadsFromSession.mockResolvedValue([]);
    h.readFilesFromPaths.mockResolvedValue([]);
    h.detectCodexFileUploads.mockResolvedValue([]);
    h.prompt.mockResolvedValue({ message: '/exit' });
    h.client.assistants.chat.mockResolvedValue({ generated: 'Hello back' });
    h.client.files.bulkUpload.mockResolvedValue({
      files: [{ file_url: 'files://uploaded-a' }],
      failed_files: {},
    });

    vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((code?: number) => {
      throw new Error(`process.exit(${code})`);
    });
  });

  afterEach(async () => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  it('MESSAGE_INPUT_MAX_BYTES is the 1 MiB production limit', () => {
    expect(MESSAGE_INPUT_MAX_BYTES).toBe(ONE_MIB);
  });

  describe('exact 1 MiB reaches the API unchanged', () => {
    const text = 'é'.repeat(ONE_MIB / 2);

    it('from --message-file', async () => {
      const path = join(dir, 'big.md');
      await writeFile(path, text, 'utf8');

      await run(['asst-1', '--message-file', path]);

      const payload = sentPayload();
      expect(Buffer.byteLength(payload.text, 'utf8')).toBe(ONE_MIB);
      expect(payload.text === text).toBe(true);
      expect(payload.content_raw === text).toBe(true);
    });

    it('from stdin', async () => {
      pipeStdin(text);

      await run(['asst-1', '-']);

      const payload = sentPayload();
      expect(Buffer.byteLength(payload.text, 'utf8')).toBe(ONE_MIB);
      expect(payload.text === text).toBe(true);
      expect(payload.content_raw === text).toBe(true);
    });
  });

  describe('stdin text', () => {
    it('keeps Unicode, inner whitespace, leading spaces and the trailing newline exactly', async () => {
      const text = '  héllo 世界 😀\n\n\tindented nbsp  \r\nlast line\n';
      pipeStdin(text);

      await run(['asst-1', '-']);

      const payload = sentPayload();
      expect(payload.text).toBe(text);
      expect(payload.content_raw).toBe(text);
    });

    it('drops a leading UTF-8 BOM and sends the rest', async () => {
      pipeStdin(Buffer.from('﻿with bom\n', 'utf8'));

      await run(['asst-1', '-']);

      expect(sentPayload().text).toBe('with bom\n');
    });

    it.each(['   ', '\n', ' \t\r\n    '])(
      'whitespace-only stdin (%j) exits 1 with no config, auth or API call',
      async (text) => {
        pipeStdin(text);

        await expect(run(['asst-1', '-'])).rejects.toThrow('process.exit(1)');

        expect(normalize(errorSpy.mock.calls.flat().map(String).join(' '))).toContain(
          normalize(MESSAGES.CHAT.ERROR_MESSAGE_EMPTY)
        );
        expect(exitSpy).toHaveBeenCalledWith(1);
        expect(h.configLoad).not.toHaveBeenCalled();
        expect(h.getAuthenticatedClient).not.toHaveBeenCalled();
        expect(h.client.assistants.chat).not.toHaveBeenCalled();
        expect(h.client.files.bulkUpload).not.toHaveBeenCalled();
      }
    );
  });

  describe('message source combined with --file', () => {
    it('--message-file with --file sends the file text and the uploaded attachment', async () => {
      const path = join(dir, 'msg.md');
      await writeFile(path, 'question from file\n', 'utf8');
      h.readFilesFromPaths.mockResolvedValue([ATTACHMENT]);

      await run(['asst-1', '--message-file', path, '--file', 'a.txt']);

      expect(h.readFilesFromPaths).toHaveBeenCalledWith(['a.txt'], { quiet: false });
      expect(h.client.files.bulkUpload).toHaveBeenCalledTimes(1);
      const payload = sentPayload();
      expect(payload.text).toBe('question from file\n');
      expect(payload.content_raw).toBe('question from file\n');
      expect(payload.file_names).toEqual(['files://uploaded-a']);
    });

    it('stdin with --file sends the stdin text and the uploaded attachment', async () => {
      pipeStdin('question from stdin\n');
      h.readFilesFromPaths.mockResolvedValue([ATTACHMENT]);

      await run(['asst-1', '-', '--file', 'a.txt']);

      expect(h.readFilesFromPaths).toHaveBeenCalledWith(['a.txt'], { quiet: false });
      expect(h.client.files.bulkUpload).toHaveBeenCalledTimes(1);
      const payload = sentPayload();
      expect(payload.text).toBe('question from stdin\n');
      expect(payload.content_raw).toBe('question from stdin\n');
      expect(payload.file_names).toEqual(['files://uploaded-a']);
    });

    it('uploads the attachment content unchanged', async () => {
      pipeStdin('hi');
      h.readFilesFromPaths.mockResolvedValue([ATTACHMENT]);

      await run(['asst-1', '-', '--file', 'a.txt']);

      expect(h.client.files.bulkUpload).toHaveBeenCalledWith([
        { name: 'a.txt', content: Buffer.from('attached'), mimeType: 'text/plain' },
      ]);
    });
  });
});
