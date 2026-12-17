import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { AuthValidationResult, ProviderSetupSteps } from '../types.js';
import type { CodeMieConfigOptions } from '../../../env/types.js';

vi.mock('../../../utils/interactive.js', () => ({
  hasInteractiveTerminal: vi.fn()
}));

const testConfig = {} as CodeMieConfigOptions;

function setTTY(stdin: boolean, stdout: boolean): void {
  Object.defineProperty(process.stdin, 'isTTY', { value: stdin, configurable: true });
  Object.defineProperty(process.stdout, 'isTTY', { value: stdout, configurable: true });
}

describe('handleAuthValidationFailure', () => {
  let promptForReauthSpy: ReturnType<typeof vi.fn>;
  let hasInteractiveTerminalMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    promptForReauthSpy = vi.fn().mockResolvedValue(true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('should call promptForReauth when both stdin and stdout are terminals and promptForReauth exists', async () => {
    const { hasInteractiveTerminal } = await import('../../../utils/interactive.js');
    hasInteractiveTerminalMock = hasInteractiveTerminal as ReturnType<typeof vi.fn>;
    hasInteractiveTerminalMock.mockReturnValue(true);

    const { handleAuthValidationFailure } = await import('../auth-validation.js');
    const setupSteps = { promptForReauth: promptForReauthSpy } as unknown as ProviderSetupSteps;
    const validationResult: AuthValidationResult = { valid: false, error: 'expired' };

    const result = await handleAuthValidationFailure(validationResult, setupSteps, testConfig);

    expect(promptForReauthSpy).toHaveBeenCalledWith(testConfig);
    expect(result).toBe(true);
  });

  it('should NOT call promptForReauth when not both terminals are attached, and should return false', async () => {
    const { hasInteractiveTerminal } = await import('../../../utils/interactive.js');
    hasInteractiveTerminalMock = hasInteractiveTerminal as ReturnType<typeof vi.fn>;
    hasInteractiveTerminalMock.mockReturnValue(false);
    const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const { handleAuthValidationFailure } = await import('../auth-validation.js');
    const setupSteps = { promptForReauth: promptForReauthSpy } as unknown as ProviderSetupSteps;
    const validationResult: AuthValidationResult = {
      valid: false,
      error: 'No valid SSO credentials found.'
    };

    const result = await handleAuthValidationFailure(validationResult, setupSteps, testConfig);

    expect(promptForReauthSpy).not.toHaveBeenCalled();
    expect(result).toBe(false);
    expect(consoleLogSpy).toHaveBeenCalledWith(
      expect.stringContaining('No valid SSO credentials found.')
    );
  });

  it('should print the clean failure message when the menu is skipped (no readline/inquirer path taken)', async () => {
    const { hasInteractiveTerminal } = await import('../../../utils/interactive.js');
    hasInteractiveTerminalMock = hasInteractiveTerminal as ReturnType<typeof vi.fn>;
    hasInteractiveTerminalMock.mockReturnValue(false);
    const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const { handleAuthValidationFailure } = await import('../auth-validation.js');
    const setupSteps = { promptForReauth: promptForReauthSpy } as unknown as ProviderSetupSteps;
    const validationResult: AuthValidationResult = { valid: false, error: 'session expired' };

    await handleAuthValidationFailure(validationResult, setupSteps, testConfig);

    expect(consoleLogSpy).toHaveBeenCalledTimes(1);
  });

  it('should keep existing behavior when setupSteps has no promptForReauth (JWT-style), regardless of TTY', async () => {
    const { hasInteractiveTerminal } = await import('../../../utils/interactive.js');
    hasInteractiveTerminalMock = hasInteractiveTerminal as ReturnType<typeof vi.fn>;
    hasInteractiveTerminalMock.mockReturnValue(true);
    const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const { handleAuthValidationFailure } = await import('../auth-validation.js');
    const setupSteps = {} as ProviderSetupSteps;
    const validationResult: AuthValidationResult = { valid: false, error: 'JWT token missing' };

    const result = await handleAuthValidationFailure(validationResult, setupSteps, testConfig);

    expect(result).toBe(false);
    expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('JWT token missing'));
  });

  it('should return false when setupSteps is null, regardless of TTY', async () => {
    const { hasInteractiveTerminal } = await import('../../../utils/interactive.js');
    hasInteractiveTerminalMock = hasInteractiveTerminal as ReturnType<typeof vi.fn>;
    hasInteractiveTerminalMock.mockReturnValue(false);
    vi.spyOn(console, 'log').mockImplementation(() => {});

    const { handleAuthValidationFailure } = await import('../auth-validation.js');
    const validationResult: AuthValidationResult = { valid: false, error: 'no provider configured' };

    const result = await handleAuthValidationFailure(validationResult, null, testConfig);

    expect(result).toBe(false);
  });

  it('should not offer the menu when stdin is a TTY but stdout is redirected (real terminal check)', async () => {
    const actual = await vi.importActual<typeof import('../../../utils/interactive.js')>(
      '../../../utils/interactive.js'
    );
    const { hasInteractiveTerminal } = await import('../../../utils/interactive.js');
    hasInteractiveTerminalMock = hasInteractiveTerminal as ReturnType<typeof vi.fn>;
    hasInteractiveTerminalMock.mockImplementation(actual.hasInteractiveTerminal);

    const originalStdin = process.stdin.isTTY;
    const originalStdout = process.stdout.isTTY;
    try {
      setTTY(true, false);
      vi.spyOn(console, 'log').mockImplementation(() => {});

      const { handleAuthValidationFailure } = await import('../auth-validation.js');
      const setupSteps = { promptForReauth: promptForReauthSpy } as unknown as ProviderSetupSteps;
      const validationResult: AuthValidationResult = { valid: false, error: 'expired' };

      const result = await handleAuthValidationFailure(validationResult, setupSteps, testConfig);

      expect(promptForReauthSpy).not.toHaveBeenCalled();
      expect(result).toBe(false);
    } finally {
      setTTY(Boolean(originalStdin), Boolean(originalStdout));
    }
  });
});
