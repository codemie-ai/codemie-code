/**
 * Tests for the message source of `assistants chat`: --message-file and stdin (`-`).
 * Same harness as chat-behavior.test.ts; the reader module is mocked here.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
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
  readMessageFile: vi.fn(),
  readMessageStdin: vi.fn(),
  prompt: vi.fn(),
  ora: vi.fn(),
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
vi.mock('@/utils/message-input.js', () => ({
  readMessageFile: h.readMessageFile,
  readMessageStdin: h.readMessageStdin,
}));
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

async function run(args: string[]): Promise<void> {
  const { createAssistantsChatCommand } = await import('../index.js');
  await createAssistantsChatCommand().parseAsync(['node', 'chat', ...args]);
}

/** Collapse whitespace so wrapped error lines still match a full message. */
function normalizedErrorOutput(errorSpy: ReturnType<typeof vi.spyOn>): string {
  return errorSpy.mock.calls.flat().map(String).join(' ').replace(/\s+/g, ' ');
}

function normalize(text: string): string {
  return text.replace(/\s+/g, ' ');
}

function assertNoConfigOrNetwork(): void {
  expect(h.configLoad).not.toHaveBeenCalled();
  expect(h.getAuthenticatedClient).not.toHaveBeenCalled();
  expect(h.client.assistants.chat).not.toHaveBeenCalled();
}

describe('assistants chat message source', () => {
  const savedEnv: Record<string, string | undefined> = {};
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }

    vi.resetAllMocks();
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
    h.readMessageFile.mockResolvedValue('');
    h.readMessageStdin.mockResolvedValue('');
    h.prompt.mockResolvedValue({ message: '/exit' });
    h.client.assistants.chat.mockResolvedValue({ generated: 'Hello back' });
    h.client.files.bulkUpload.mockResolvedValue({ files: [], failed_files: {} });

    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((code?: number) => {
      throw new Error(`process.exit(${code})`);
    });
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
    vi.restoreAllMocks();
  });

  describe('--message-file', () => {
    it('sends the file text as the message', async () => {
      h.readMessageFile.mockResolvedValue('from the file');

      await run(['asst-1', '--message-file', 'p.md']);

      expect(h.readMessageFile).toHaveBeenCalledWith('p.md', MESSAGE_INPUT_MAX_BYTES);
      expect(h.client.assistants.chat).toHaveBeenCalledWith(
        'asst-1',
        expect.objectContaining({ text: 'from the file', content_raw: 'from the file' })
      );
      expect(logSpy.mock.calls).toEqual([['Hello back']]);
    });

    it('passes the file text untrimmed', async () => {
      h.readMessageFile.mockResolvedValue('  padded text\n');

      await run(['asst-1', '--message-file', 'p.md']);

      expect(h.client.assistants.chat).toHaveBeenCalledWith(
        'asst-1',
        expect.objectContaining({ text: '  padded text\n' })
      );
    });
  });

  describe('stdin (-)', () => {
    it('reads stdin with the cap, the idle timeout and the TTY flag, then sends it', async () => {
      h.readMessageStdin.mockResolvedValue('from stdin');

      await run(['asst-1', '-']);

      expect(h.readMessageStdin).toHaveBeenCalledWith({
        maxBytes: MESSAGE_INPUT_MAX_BYTES,
        idleTimeoutMs: 30_000,
        isTTY: Boolean(process.stdin.isTTY),
      });
      expect(h.client.assistants.chat).toHaveBeenCalledWith(
        'asst-1',
        expect.objectContaining({ text: 'from stdin', content_raw: 'from stdin' })
      );
    });
  });

  describe('refused combinations fail before any config or network work', () => {
    it.each([
      ['--message-file with a literal message', ['asst-1', 'hello', '--message-file', 'p.md'], MESSAGES.CHAT.ERROR_MESSAGE_FILE_WITH_MESSAGE],
      ['--message-file with -', ['asst-1', '-', '--message-file', 'p.md'], MESSAGES.CHAT.ERROR_MESSAGE_FILE_WITH_MESSAGE],
      ['--message-file without an assistant id', ['--message-file', 'p.md'], MESSAGES.CHAT.ERROR_MESSAGE_SOURCE_NEEDS_ASSISTANT],
      ['a lone - bound to the assistant-id slot', ['-'], MESSAGES.CHAT.ERROR_MESSAGE_SOURCE_NEEDS_ASSISTANT],
    ])('%s exits 1 with an actionable message', async (_label, args, expected) => {
      await expect(run(args)).rejects.toThrow('process.exit(1)');

      expect(normalizedErrorOutput(errorSpy)).toContain(normalize(expected));
      expect(exitSpy).toHaveBeenCalledWith(1);
      expect(h.readMessageFile).not.toHaveBeenCalled();
      expect(h.readMessageStdin).not.toHaveBeenCalled();
      assertNoConfigOrNetwork();
    });

    it('a lone - never reads stdin', async () => {
      await expect(run(['-'])).rejects.toThrow('process.exit(1)');

      expect(h.readMessageStdin).not.toHaveBeenCalled();
    });
  });

  describe('reader failures pass through', () => {
    it('a missing --message-file exits 1 with the reader message', async () => {
      h.readMessageFile.mockRejectedValue(new Error('Message file not found: p.md'));

      await expect(run(['asst-1', '--message-file', 'p.md'])).rejects.toThrow('process.exit(1)');

      expect(normalizedErrorOutput(errorSpy)).toContain('Message file not found: p.md');
      expect(exitSpy).toHaveBeenCalledWith(1);
      assertNoConfigOrNetwork();
    });

    it.each([
      ['--message-file', ['asst-1', '--message-file', 'p.md'], 'readMessageFile'],
      ['stdin', ['asst-1', '-'], 'readMessageStdin'],
    ] as const)('an invalid-encoding %s exits 1 and sends nothing', async (_label, args, reader) => {
      h[reader].mockRejectedValue(new Error('The message is not valid UTF-8 text, so nothing was sent.'));

      await expect(run([...args])).rejects.toThrow('process.exit(1)');

      expect(normalizedErrorOutput(errorSpy)).toContain('not valid UTF-8 text, so nothing was sent');
      expect(exitSpy).toHaveBeenCalledWith(1);
      assertNoConfigOrNetwork();
      expect(h.appendConversationTurn).not.toHaveBeenCalled();
    });

    it('a TTY stdin exits 1 with the reader message', async () => {
      h.readMessageStdin.mockRejectedValue(new Error('stdin is a terminal'));

      await expect(run(['asst-1', '-'])).rejects.toThrow('process.exit(1)');

      expect(normalizedErrorOutput(errorSpy)).toContain('stdin is a terminal');
      expect(exitSpy).toHaveBeenCalledWith(1);
      assertNoConfigOrNetwork();
    });
  });

  describe('empty text', () => {
    it.each(['', '   \n\t '])('an empty or whitespace-only --message-file (%j) exits 1', async (text) => {
      h.readMessageFile.mockResolvedValue(text);

      await expect(run(['asst-1', '--message-file', 'p.md'])).rejects.toThrow('process.exit(1)');

      expect(normalizedErrorOutput(errorSpy)).toContain(normalize(MESSAGES.CHAT.ERROR_MESSAGE_EMPTY));
      expect(exitSpy).toHaveBeenCalledWith(1);
      assertNoConfigOrNetwork();
    });

    it('an empty stdin exits 1', async () => {
      h.readMessageStdin.mockResolvedValue('');

      await expect(run(['asst-1', '-'])).rejects.toThrow('process.exit(1)');

      expect(normalizedErrorOutput(errorSpy)).toContain(normalize(MESSAGES.CHAT.ERROR_MESSAGE_EMPTY));
      assertNoConfigOrNetwork();
    });
  });

  describe('-f/--file stays an attachment', () => {
    it('reaches readFilesFromPaths and is not treated as a message source', async () => {
      await run(['asst-1', 'hi', '--file', 'a.txt']);

      expect(h.readFilesFromPaths).toHaveBeenCalledWith(['a.txt'], { quiet: false });
      expect(h.readMessageFile).not.toHaveBeenCalled();
      expect(h.readMessageStdin).not.toHaveBeenCalled();
    });
  });
});
