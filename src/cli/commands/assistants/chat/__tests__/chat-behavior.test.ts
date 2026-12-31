/**
 * Regression suite for `codemie assistants chat` behavior.
 *
 * Locks the behavior that exists today by running the real Commander action.
 * Written green-first: it must pass against the unmodified production code, and
 * it is the safety net for the --message-file / stdin change (EPMCDME-18556).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { StorageScope } from '@/env/types.js';
import { AuthMethod, ProviderName } from '@/providers/core/types.js';
import { MESSAGES } from '../../constants.js';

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

function fakeFile(name: string) {
  return {
    fileName: name,
    data: Buffer.from(`content of ${name}`).toString('base64'),
    mediaType: 'text/plain',
    type: 'document' as const,
    sizeBytes: 10,
  };
}

function allErrorOutput(errorSpy: ReturnType<typeof vi.spyOn>): string {
  return errorSpy.mock.calls.flat().map(String).join('\n');
}

describe('assistants chat behavior (regression)', () => {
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

  describe('single message: <id> "<message>"', () => {
    it('sends the text as both text and content_raw', async () => {
      await run(['asst-1', 'Hello']);

      expect(h.client.assistants.chat).toHaveBeenCalledWith(
        'asst-1',
        expect.objectContaining({ text: 'Hello', content_raw: 'Hello' })
      );
    });

    it('prints the response once, without a name header', async () => {
      await run(['asst-1', 'Hello']);

      expect(logSpy.mock.calls).toEqual([['Hello back']]);
    });

    it('prints the fallback text when the response is empty', async () => {
      h.client.assistants.chat.mockResolvedValue({ generated: '' });

      await run(['asst-1', 'Hello']);

      expect(logSpy).toHaveBeenCalledWith(MESSAGES.CHAT.FALLBACK_NO_RESPONSE);
    });
  });

  describe('interactive picker', () => {
    it('opens the picker when only an assistant id is given', async () => {
      h.prompt
        .mockResolvedValueOnce({ selectedId: 'asst-1' })
        .mockResolvedValueOnce({ message: '/exit' });

      await run(['asst-1']);

      expect(h.prompt.mock.calls[0][0]).toMatchObject([
        { type: 'list', name: 'selectedId', choices: [expect.objectContaining({ value: 'asst-1' })] },
      ]);
      expect(h.client.assistants.chat).not.toHaveBeenCalled();
    });

    it('opens the picker when no arguments are given', async () => {
      h.prompt
        .mockResolvedValueOnce({ selectedId: 'asst-1' })
        .mockResolvedValueOnce({ message: '/exit' });

      await run([]);

      expect(h.prompt.mock.calls[0][0]).toMatchObject([{ type: 'list', name: 'selectedId' }]);
      expect(h.client.assistants.chat).not.toHaveBeenCalled();
    });
  });

  describe('unknown or missing registrations', () => {
    it('names an unknown assistant id on stderr and exits 1', async () => {
      await expect(run(['nope', 'Hello'])).rejects.toThrow('process.exit(1)');

      expect(allErrorOutput(errorSpy)).toContain('nope');
      expect(exitSpy).toHaveBeenCalledWith(1);
      expect(h.client.assistants.chat).not.toHaveBeenCalled();
    });

    it('prints the register hint and exits 1 when nothing is registered (single message)', async () => {
      h.loadAssistantsByScope.mockResolvedValue([]);

      await expect(run(['asst-1', 'Hello'])).rejects.toThrow('process.exit(1)');

      const logOutput = logSpy.mock.calls.flat().map(String).join('\n');
      expect(logOutput).toContain('codemie setup assistants');
      expect(exitSpy).toHaveBeenCalledWith(1);
    });

    it('prints the no-assistants error and exits 1 when nothing is registered (picker)', async () => {
      h.loadAssistantsByScope.mockResolvedValue([]);

      await expect(run([])).rejects.toThrow('process.exit(1)');

      expect(allErrorOutput(errorSpy)).toContain('No registered assistants');
      expect(h.prompt).not.toHaveBeenCalled();
      expect(exitSpy).toHaveBeenCalledWith(1);
    });
  });

  describe('file attachments', () => {
    it('reads both --file paths and uploads both files', async () => {
      h.readFilesFromPaths.mockResolvedValue([fakeFile('a.txt'), fakeFile('b.txt')]);
      h.client.files.bulkUpload.mockResolvedValue({
        files: [{ file_url: 'https://files/a' }, { file_url: 'https://files/b' }],
        failed_files: {},
      });

      await run(['asst-1', 'Hi', '--file', 'a', '--file', 'b']);

      expect(h.readFilesFromPaths).toHaveBeenCalledWith(['a', 'b'], { quiet: false });
      expect(h.client.files.bulkUpload).toHaveBeenCalledWith([
        expect.objectContaining({ name: 'a.txt' }),
        expect.objectContaining({ name: 'b.txt' }),
      ]);
      expect(h.client.assistants.chat).toHaveBeenCalledWith(
        'asst-1',
        expect.objectContaining({ file_names: ['https://files/a', 'https://files/b'] })
      );
    });
  });

  describe('conversation history', () => {
    it('--conversation-id loads that history and persists the turn', async () => {
      await run(['asst-1', 'Hi', '--conversation-id', 'conv-X']);

      expect(h.loadConversationHistory).toHaveBeenCalledWith('conv-X', expect.anything());
      expect(h.appendConversationTurn).toHaveBeenCalledWith('conv-X', 'Hi', 'Hello back', []);
    });

    it('CODEMIE_SESSION_ID alone is used for history but not persisted', async () => {
      process.env.CODEMIE_SESSION_ID = 'sess-1';

      await run(['asst-1', 'Hi']);

      expect(h.loadConversationHistory).toHaveBeenCalledWith('sess-1', expect.anything());
      expect(h.appendConversationTurn).not.toHaveBeenCalled();
    });
  });

  describe('JWT authentication', () => {
    it('the --jwt-token flag configures JWT bearer auth', async () => {
      await run(['asst-1', 'Hi', '--jwt-token', 'T']);

      expect(h.getAuthenticatedClient.mock.calls[0][0]).toMatchObject({
        authMethod: AuthMethod.JWT,
        provider: ProviderName.BEARER_AUTH,
        jwtConfig: { token: 'T' },
      });
    });

    it('CODEMIE_JWT_TOKEN configures the same bearer auth', async () => {
      process.env.CODEMIE_JWT_TOKEN = 'E';

      await run(['asst-1', 'Hi']);

      expect(h.getAuthenticatedClient.mock.calls[0][0]).toMatchObject({
        authMethod: AuthMethod.JWT,
        provider: ProviderName.BEARER_AUTH,
        jwtConfig: { token: 'E' },
      });
    });

    it('the flag wins over CODEMIE_JWT_TOKEN', async () => {
      process.env.CODEMIE_JWT_TOKEN = 'E';

      await run(['asst-1', 'Hi', '--jwt-token', 'F']);

      expect(h.getAuthenticatedClient.mock.calls[0][0]).toMatchObject({
        jwtConfig: { token: 'F' },
      });
    });
  });

  describe('send failures', () => {
    it('a 401 triggers re-authentication, prints the error and exits 1', async () => {
      h.client.assistants.chat.mockRejectedValue(new Error('Request failed with status code 401'));

      await expect(run(['asst-1', 'Hi'])).rejects.toThrow('process.exit(1)');

      expect(h.promptReauthentication).toHaveBeenCalledTimes(1);
      expect(allErrorOutput(errorSpy)).toContain('status code 401');
      expect(exitSpy).toHaveBeenCalledWith(1);
    });

    it('a 403 triggers re-authentication, prints the error and exits 1', async () => {
      h.client.assistants.chat.mockRejectedValue(new Error('Request failed with status code 403'));

      await expect(run(['asst-1', 'Hi'])).rejects.toThrow('process.exit(1)');

      expect(h.promptReauthentication).toHaveBeenCalledTimes(1);
      expect(allErrorOutput(errorSpy)).toContain('status code 403');
      expect(exitSpy).toHaveBeenCalledWith(1);
    });

    it('a non-auth error skips re-authentication and still exits 1', async () => {
      h.client.assistants.chat.mockRejectedValue(new Error('socket hang up'));

      await expect(run(['asst-1', 'Hi'])).rejects.toThrow('process.exit(1)');

      expect(h.promptReauthentication).not.toHaveBeenCalled();
      expect(allErrorOutput(errorSpy)).toContain('socket hang up');
      expect(exitSpy).toHaveBeenCalledWith(1);
    });
  });
});
