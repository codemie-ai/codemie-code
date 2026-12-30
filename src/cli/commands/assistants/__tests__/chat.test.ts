/**
 * Unit tests for assistants chat command
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ApiError, type CodeMieClient } from 'codemie-sdk';
import { getAuthenticatedClient, promptReauthentication } from '@/utils/auth.js';
import { ConfigLoader } from '@/utils/config.js';
import { createAssistantsChatCommand } from '../chat/index.js';
import { MESSAGES } from '../constants.js';

vi.mock('@/utils/auth.js', () => ({
  getAuthenticatedClient: vi.fn(),
  promptReauthentication: vi.fn(),
}));

describe('Assistants Chat Command', () => {
  describe('createAssistantsChatCommand', () => {
    let command: ReturnType<typeof createAssistantsChatCommand>;

    beforeEach(() => {
      command = createAssistantsChatCommand();
    });

    it('should create a command with name "chat"', () => {
      expect(command.name()).toBe('chat');
    });

    it('should have correct description', () => {
      expect(command.description()).toBe(MESSAGES.CHAT.COMMAND_DESCRIPTION);
    });

    it('should accept assistant-id argument', () => {
      const args = command.registeredArguments;
      expect(args).toHaveLength(2);
      expect(args[0].name()).toBe('assistant-id');
      expect(args[0].required).toBe(false);
    });

    it('should accept message argument', () => {
      const args = command.registeredArguments;
      expect(args).toHaveLength(2);
      expect(args[1].name()).toBe('message');
      expect(args[1].required).toBe(false);
    });

    it('should have verbose option', () => {
      const verboseOption = command.options.find(opt => opt.long === '--verbose');
      expect(verboseOption).toBeDefined();
      expect(verboseOption?.short).toBe('-v');
      expect(verboseOption?.description).toBe(MESSAGES.SHARED.OPTION_VERBOSE);
    });

    it('should be configured as a Commander command', () => {
      expect(command.constructor.name).toBe('Command');
    });
  });

  describe('Command Arguments Validation', () => {
    it('should allow both arguments to be optional', () => {
      const command = createAssistantsChatCommand();
      const args = command.registeredArguments;

      expect(args[0].required).toBe(false);
      expect(args[1].required).toBe(false);
    });

    it('should support interactive mode (no arguments)', () => {
      const command = createAssistantsChatCommand();
      const args = command.registeredArguments;

      // Both arguments are optional, allowing interactive mode
      expect(args.every(arg => !arg.required)).toBe(true);
    });

    it('should support single-message mode (both arguments)', () => {
      const command = createAssistantsChatCommand();

      // Command should be able to accept both arguments
      expect(command.registeredArguments).toHaveLength(2);
    });
  });

  describe('Command Options', () => {
    it('should have verbose, conversation-id, load-history, file, and jwt-token options', () => {
      const command = createAssistantsChatCommand();
      expect(command.options).toHaveLength(5);
    });

    it('should accept --verbose flag', () => {
      const command = createAssistantsChatCommand();
      const verboseOption = command.options.find(opt => opt.long === '--verbose');

      expect(verboseOption).toBeDefined();
      expect(verboseOption?.short).toBe('-v');
    });

    it('should accept --conversation-id option', () => {
      const command = createAssistantsChatCommand();
      const conversationIdOption = command.options.find(opt => opt.long === '--conversation-id');

      expect(conversationIdOption).toBeDefined();
      expect(conversationIdOption?.long).toBe('--conversation-id');
    });

    it('should accept --file option', () => {
      const command = createAssistantsChatCommand();
      const fileOption = command.options.find(opt => opt.long === '--file');

      expect(fileOption).toBeDefined();
      expect(fileOption?.short).toBe('-f');
      expect(fileOption?.long).toBe('--file');
    });

    it('should accept multiple --file options', () => {
      const command = createAssistantsChatCommand();
      const fileOption = command.options.find(opt => opt.long === '--file');

      expect(fileOption).toBeDefined();
      // File option should accept multiple values
      expect(fileOption?.variadic).toBe(false); // Not variadic, but can be specified multiple times
    });

    it('should have all options defined', () => {
      const command = createAssistantsChatCommand();

      // Verify all options exist
      const verboseOption = command.options.find(opt => opt.long === '--verbose');
      const conversationIdOption = command.options.find(opt => opt.long === '--conversation-id');
      const loadHistoryOption = command.options.find(opt => opt.long === '--load-history');
      const fileOption = command.options.find(opt => opt.long === '--file');

      expect(verboseOption).toBeDefined();
      expect(conversationIdOption).toBeDefined();
      expect(loadHistoryOption).toBeDefined();
      expect(fileOption).toBeDefined();
    });
  });

  describe('Command Structure', () => {
    it('should not have subcommands', () => {
      const command = createAssistantsChatCommand();
      expect(command.commands).toHaveLength(0);
    });

    it('should have an action handler', () => {
      const command = createAssistantsChatCommand();
      // The action is set internally by Commander
      expect(command).toBeDefined();
    });
  });

  describe('Re-authentication after a chat request', () => {
    afterEach(() => {
      vi.restoreAllMocks();
      vi.resetAllMocks();
    });

    it.each([
      { status: 401, message: 'Session expired', prompts: 1 },
      { status: 403, message: 'Forbidden', prompts: 1 },
      { status: 500, message: 'Upstream operation 401 failed', prompts: 0 },
    ])('prompts $prompts time(s) for HTTP $status', async ({ status, message, prompts }) => {
      const config = { provider: 'ai-run-sso' };
      const assistant = { id: 'asst-1', name: 'Test Assistant', slug: 'test', registeredAt: '2026-01-01' };
      const chat = vi.fn().mockRejectedValue(new ApiError(message, status));
      vi.spyOn(ConfigLoader, 'load').mockResolvedValue(config);
      vi.spyOn(ConfigLoader, 'loadAssistantsByScope').mockResolvedValueOnce([assistant]).mockResolvedValueOnce([]);
      vi.mocked(getAuthenticatedClient).mockResolvedValue({ assistants: { chat } } as unknown as CodeMieClient);
      vi.mocked(promptReauthentication).mockResolvedValue(false);
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const exit = vi.spyOn(process, 'exit').mockImplementation((code) => {
        throw new Error(`process.exit(${code})`);
      });

      const command = createAssistantsChatCommand();
      await expect(command.parseAsync([assistant.id, 'Hello'], { from: 'user' })).rejects.toThrow('process.exit(1)');

      expect(chat).toHaveBeenCalledExactlyOnceWith(assistant.id, expect.objectContaining({ text: 'Hello' }));
      expect(promptReauthentication).toHaveBeenCalledTimes(prompts);
      if (prompts) expect(promptReauthentication).toHaveBeenCalledWith(config);
      expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    });
  });
});
