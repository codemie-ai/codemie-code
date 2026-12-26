/**
 * HTTP 401/403 after stdin was consumed.
 *
 * Integration through the real message reader, real promptReauthentication, real
 * handleAuthValidationFailure and real isNonInteractiveEnvironment. Mocked boundaries only:
 * config, the SDK client, the provider registry (failed validateAuth) and history storage.
 * Isolated from chat-message-input-payload.test.ts because that file mocks
 * promptReauthentication itself.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { PassThrough } from 'stream';
import { StorageScope } from '@/env/types.js';

const h = vi.hoisted(() => ({
  configLoad: vi.fn(),
  loadAssistantsByScope: vi.fn(),
  getCodemieClient: vi.fn(),
  getSetupSteps: vi.fn(),
  validateAuth: vi.fn(),
  promptForReauth: vi.fn(),
  loadConversationHistory: vi.fn(),
  appendConversationTurn: vi.fn(),
  detectFileUploadsFromSession: vi.fn(),
  readFilesFromPaths: vi.fn(),
  detectCodexFileUploads: vi.fn(),
  prompt: vi.fn(),
  ora: vi.fn(),
  stdinStream: { current: undefined as NodeJS.ReadableStream | undefined },
  client: { assistants: { chat: vi.fn() }, files: { bulkUpload: vi.fn() } },
  spinner: { start: vi.fn(), stop: vi.fn(), fail: vi.fn() },
}));

vi.mock('@/utils/config.js', () => ({
  ConfigLoader: { load: h.configLoad, loadAssistantsByScope: h.loadAssistantsByScope },
}));
// Real auth.ts; only its external collaborators are mocked.
vi.mock('@/utils/sdk-client.js', () => ({
  getCodemieClient: h.getCodemieClient,
  HOSTED_WRITE_CLIENT_MARKER: 'codemie-cli',
}));
vi.mock('@/providers/core/registry.js', () => ({
  ProviderRegistry: { getSetupSteps: h.getSetupSteps },
}));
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

const ASSISTANT = { id: 'asst-1', name: 'Jira Bot', slug: 'jira-bot', registeredAt: '2026-01-01T00:00:00.000Z' };
const MESSAGE = '  héllo 世界 😀\nline two\n';
const VALIDATION_ERROR = 'Session expired: token rejected by SSO (mocked)';

async function run(args: string[]): Promise<void> {
  const { createAssistantsChatCommand } = await import('../index.js');
  await createAssistantsChatCommand().parseAsync(['node', 'chat', ...args]);
}

function pipeStdin(text: string): void {
  const stream = new PassThrough();
  stream.write(Buffer.from(text, 'utf8'));
  stream.end();
  h.stdinStream.current = stream;
}

describe('assistants chat: stdin consumed, then HTTP 401/403', () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let ttyDescriptor: PropertyDescriptor | undefined;

  beforeEach(() => {
    vi.resetAllMocks();
    h.stdinStream.current = undefined;
    h.spinner.start.mockReturnValue(h.spinner);
    h.ora.mockReturnValue(h.spinner);

    // Piped run: stdin is not a terminal, so the real isNonInteractiveEnvironment() is true.
    ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true, writable: true });

    h.configLoad.mockResolvedValue({ provider: 'ai-run-sso', authMethod: 'sso' });
    h.loadAssistantsByScope.mockImplementation(async (scope: string) =>
      scope === StorageScope.GLOBAL ? [ASSISTANT] : []
    );
    h.getCodemieClient.mockResolvedValue(h.client);
    h.validateAuth.mockResolvedValue({ valid: false, error: VALIDATION_ERROR });
    h.promptForReauth.mockResolvedValue(true);
    h.getSetupSteps.mockReturnValue({ validateAuth: h.validateAuth, promptForReauth: h.promptForReauth });
    h.loadConversationHistory.mockResolvedValue([]);
    h.appendConversationTurn.mockResolvedValue(undefined);
    h.detectFileUploadsFromSession.mockResolvedValue([]);
    h.readFilesFromPaths.mockResolvedValue([]);
    h.detectCodexFileUploads.mockResolvedValue([]);
    h.prompt.mockResolvedValue({ message: '/exit' });

    vi.spyOn(console, 'log').mockImplementation(() => {});
    logSpy = vi.mocked(console.log) as unknown as ReturnType<typeof vi.spyOn>;
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((code?: number) => {
      throw new Error(`process.exit(${code})`);
    });
  });

  afterEach(() => {
    if (ttyDescriptor) {
      Object.defineProperty(process.stdin, 'isTTY', ttyDescriptor);
    } else {
      delete (process.stdin as { isTTY?: boolean }).isTTY;
    }
    vi.restoreAllMocks();
  });

  it.each([
    [401, 'Request failed with status code 401'],
    [403, 'Request failed with status code 403'],
  ])('HTTP %i: clean auth error, exit 1, no prompt, one submission, no history write', async (_status, apiMessage) => {
    pipeStdin(MESSAGE);
    h.client.assistants.chat.mockRejectedValue(new Error(apiMessage));

    const { isNonInteractiveEnvironment } = await import('@/utils/interactive.js');
    expect(isNonInteractiveEnvironment()).toBe(true);

    await expect(run(['asst-1', '-', '--conversation-id', 'conv-1'])).rejects.toThrow('process.exit(1)');

    // Original payload reached the API exactly once, byte-for-byte.
    expect(h.client.assistants.chat).toHaveBeenCalledTimes(1);
    const [assistantId, payload] = h.client.assistants.chat.mock.calls[0];
    expect(assistantId).toBe('asst-1');
    expect(payload.text).toBe(MESSAGE);
    expect(payload.content_raw).toBe(MESSAGE);
    expect(payload.conversation_id).toBe('conv-1');

    // Real re-auth path ran: validation was attempted, the interactive prompt was not.
    expect(h.getSetupSteps).toHaveBeenCalledWith('ai-run-sso');
    expect(h.validateAuth).toHaveBeenCalledTimes(1);
    expect(h.promptForReauth).not.toHaveBeenCalled();
    expect(h.prompt).not.toHaveBeenCalled();
    expect(h.getCodemieClient).toHaveBeenCalledTimes(1); // no re-created client / retry

    // Clean error to the user, exit 1.
    const logged = logSpy.mock.calls.flat().map(String).join(' ');
    expect(logged).toContain(VALIDATION_ERROR);
    const printed = errorSpy.mock.calls.flat().map(String).join(' ').replace(/\s+/g, ' ');
    expect(printed).toContain('Authentication expired. Please re-authenticate.');
    expect(printed).not.toMatch(/\bat .*\.(ts|js):\d+/); // no stack trace
    expect(exitSpy).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledWith(1);

    // Nothing persisted for the failed turn.
    expect(h.appendConversationTurn).not.toHaveBeenCalled();
  });
});
