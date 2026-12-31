/**
 * invalid UTF-8 message input.
 *
 * The real message-input readers run: --message-file reads a real temp file and stdin is
 * fed through an injected stream. Only config, auth and the API client are mocked, so the
 * assertions prove nothing past the reader was reached.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, writeFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { PassThrough } from 'stream';
import { StorageScope } from '@/env/types.js';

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
  client: { assistants: { chat: vi.fn() }, files: { bulkUpload: vi.fn() } },
  spinner: { start: vi.fn(), stop: vi.fn(), fail: vi.fn() },
}));

vi.mock('@/utils/config.js', () => ({
  ConfigLoader: { load: h.configLoad, loadAssistantsByScope: h.loadAssistantsByScope },
}));
vi.mock('@/utils/auth.js', () => ({
  getAuthenticatedClient: h.getAuthenticatedClient,
  promptReauthentication: h.promptReauthentication,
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

const INVALID_PAYLOADS: Array<[string, Buffer]> = [
  ['invalid continuation byte after valid text', Buffer.concat([Buffer.from('valid text '), Buffer.from([0xc3, 0x28])])],
  ['lone 0xFF byte', Buffer.from([0xff])],
  ['truncated multi-byte sequence', Buffer.concat([Buffer.from('cut '), Buffer.from([0xe4, 0xb8])])],
  ['UTF-16LE text containing NUL bytes', Buffer.from('hello', 'utf16le')],
];

async function run(args: string[]): Promise<void> {
  const { createAssistantsChatCommand } = await import('../index.js');
  await createAssistantsChatCommand().parseAsync(['node', 'chat', ...args]);
}

function pipeStdin(data: Buffer): void {
  const stream = new PassThrough();
  stream.write(data);
  stream.end();
  h.stdinStream.current = stream;
}

describe('assistants chat rejects invalid UTF-8 message input', () => {
  let dir: string;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'chat-invalid-utf8-'));
    vi.resetAllMocks();
    h.stdinStream.current = undefined;
    h.spinner.start.mockReturnValue(h.spinner);
    h.ora.mockReturnValue(h.spinner);
    h.configLoad.mockResolvedValue({ provider: 'ai-run-sso', authMethod: 'sso' });
    h.loadAssistantsByScope.mockImplementation(async (scope: string) =>
      scope === StorageScope.GLOBAL ? [ASSISTANT] : []
    );
    h.getAuthenticatedClient.mockResolvedValue(h.client);
    h.client.assistants.chat.mockResolvedValue({ generated: 'should never be returned' });

    vi.spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((code?: number) => {
      throw new Error(`process.exit(${code})`);
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  function expectNothingSent(source: 'file' | 'stdin'): void {
    expect(exitSpy).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledWith(1);
    const printed = errorSpy.mock.calls.flat().map(String).join(' ').replace(/\s+/g, ' ');
    expect(printed).toContain('is not valid UTF-8 text, so nothing was sent');
    expect(printed).toContain(source === 'file' ? 'from file ' : 'from stdin');
    expect(h.configLoad).not.toHaveBeenCalled();
    expect(h.loadAssistantsByScope).not.toHaveBeenCalled();
    expect(h.getAuthenticatedClient).not.toHaveBeenCalled();
    expect(h.promptReauthentication).not.toHaveBeenCalled();
    expect(h.client.assistants.chat).not.toHaveBeenCalled();
    expect(h.client.files.bulkUpload).not.toHaveBeenCalled();
    expect(h.loadConversationHistory).not.toHaveBeenCalled();
    expect(h.appendConversationTurn).not.toHaveBeenCalled();
    expect(h.prompt).not.toHaveBeenCalled();
  }

  it.each(INVALID_PAYLOADS)('--message-file: %s exits 1 before config, auth or API', async (_name, bytes) => {
    const path = join(dir, 'bad.md');
    await writeFile(path, bytes);

    await expect(run(['asst-1', '--message-file', path, '--conversation-id', 'conv-1'])).rejects.toThrow(
      'process.exit(1)'
    );

    expectNothingSent('file');
  });

  it.each(INVALID_PAYLOADS)('stdin: %s exits 1 before config, auth or API', async (_name, bytes) => {
    pipeStdin(bytes);

    await expect(run(['asst-1', '-', '--conversation-id', 'conv-1'])).rejects.toThrow('process.exit(1)');

    expectNothingSent('stdin');
  });
});
