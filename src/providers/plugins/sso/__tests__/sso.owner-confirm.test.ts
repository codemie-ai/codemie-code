/**
 * Tests for the confirmation shown before a login is stored, whether it was pasted or came from the
 * browser callback. With a terminal: the API address is asked when it is not the one signed in to,
 * then the account. Without one: only the signed-in address is accepted, and nothing is asked.
 * @group unit
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { fetchCodeMieUserInfo, withVerifiedOwner, resolveSSOAuthForUrl, prompt, isNonInteractive } = vi.hoisted(() => ({
  fetchCodeMieUserInfo: vi.fn(),
  withVerifiedOwner: vi.fn(),
  resolveSSOAuthForUrl: vi.fn(),
  prompt: vi.fn(),
  isNonInteractive: vi.fn(),
}));

vi.mock('@/providers/core/codemie-auth-helpers.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/providers/core/codemie-auth-helpers.js')>()),
  fetchCodeMieUserInfo,
}));
vi.mock('@/providers/core/credential-owner.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/providers/core/credential-owner.js')>()),
  withVerifiedOwner,
}));
vi.mock('../auth/index.js', () => ({ resolveSSOAuthForUrl }));
vi.mock('inquirer', () => ({ default: { prompt } }));
vi.mock('@/utils/interactive.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/interactive.js')>()),
  isNonInteractiveEnvironment: isNonInteractive,
}));

import { confirmLoginAddress, confirmPastedLogin } from '../sso.owner-confirm.js';
import { ConfigurationError } from '@/utils/errors.js';

const URL_TYPED = 'https://codemie.example.com';
const parsed = { apiUrl: 'https://codemie.example.com/code-assistant-api', cookies: { _oauth2_proxy: 'x' } };
const OTHER_ADDRESS = { ...parsed, apiUrl: 'https://api.other.example.org' };

function output(): string {
  return (console.log as unknown as ReturnType<typeof vi.fn>).mock.calls.map(c => String(c[0])).join('\n');
}

function question(index = 0): string {
  return prompt.mock.calls[index][0][0].message;
}

describe('confirmPastedLogin', () => {
  beforeEach(() => {
    isNonInteractive.mockReturnValue(false);
    fetchCodeMieUserInfo.mockReset().mockResolvedValue({ email: 'new@test.com' });
    withVerifiedOwner.mockReset();
    resolveSSOAuthForUrl.mockReset().mockResolvedValue(null);
    prompt.mockReset().mockResolvedValue({ confirmed: true });
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('shows the account and API URL and returns the answer', async () => {
    await expect(confirmPastedLogin(parsed, URL_TYPED)).resolves.toBe(true);

    expect(output()).toContain('new@test.com');
    expect(output()).toContain(parsed.apiUrl);
    expect(question()).toBe('Store this login?');
    expect(prompt.mock.calls[0][0][0].default).toBe(false);
  });

  it('returns false when the user declines', async () => {
    prompt.mockResolvedValue({ confirmed: false });
    await expect(confirmPastedLogin(parsed, URL_TYPED)).resolves.toBe(false);
  });

  it('looks the account up without following redirects', async () => {
    await confirmPastedLogin(parsed, URL_TYPED);
    expect(fetchCodeMieUserInfo).toHaveBeenCalledWith(
      parsed.apiUrl,
      parsed.cookies,
      expect.objectContaining({ followRedirects: false, emailOnly: true })
    );
  });

  it('warns and still asks when the account cannot be read', async () => {
    fetchCodeMieUserInfo.mockRejectedValue(new Error('401'));

    await expect(confirmPastedLogin(parsed, URL_TYPED)).resolves.toBe(true);

    expect(output()).toContain('could not be verified');
    expect(prompt).toHaveBeenCalledTimes(1);
  });

  it('flags a different stored account as a replacement', async () => {
    resolveSSOAuthForUrl.mockResolvedValue({ type: 'cookie' });
    withVerifiedOwner.mockResolvedValue({ email: 'old@test.com' });

    await confirmPastedLogin(parsed, URL_TYPED);

    expect(resolveSSOAuthForUrl).toHaveBeenCalledWith(URL_TYPED, { allowGlobalFallback: false });
    expect(output()).toContain('REPLACES');
    expect(output()).toContain('old@test.com');
    expect(question()).toBe('Replace the stored login with this one?');
  });

  it('reports the same stored account as a refresh, ignoring email case', async () => {
    resolveSSOAuthForUrl.mockResolvedValue({ type: 'cookie' });
    withVerifiedOwner.mockResolvedValue({ email: 'NEW@test.com' });

    await confirmPastedLogin(parsed, URL_TYPED);

    expect(output()).toContain('refreshes');
    expect(output()).not.toContain('REPLACES');
    expect(question()).toBe('Store this login?');
  });

  it('treats a stored login with no readable account as a replacement', async () => {
    resolveSSOAuthForUrl.mockResolvedValue({ type: 'cookie' });
    withVerifiedOwner.mockResolvedValue({});

    await confirmPastedLogin(parsed, URL_TYPED);

    expect(output()).toContain('could not be compared');
    expect(question()).toBe('Replace the stored login with this one?');
  });

  it('does not fail when reading the stored login throws', async () => {
    resolveSSOAuthForUrl.mockRejectedValue(new Error('disk'));

    await expect(confirmPastedLogin(parsed, URL_TYPED)).resolves.toBe(true);
    expect(question()).toBe('Replace the stored login with this one?');
  });

  it('maps Ctrl+C in the question to the cancel message', async () => {
    prompt.mockRejectedValue(Object.assign(new Error('x'), { name: 'ExitPromptError' }));
    await expect(confirmPastedLogin(parsed, URL_TYPED)).rejects.toThrow('Authentication cancelled by user');
  });

  it('cancels without asking when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(confirmPastedLogin(parsed, URL_TYPED, controller.signal)).rejects.toThrow('Authentication cancelled by user');
    expect(prompt).not.toHaveBeenCalled();
  });

  it('asks no API-address question when the address is the one signed in to', async () => {
    await confirmPastedLogin(parsed, URL_TYPED);

    expect(prompt).toHaveBeenCalledTimes(1);
    expect(question()).toBe('Store this login?');
  });

  it('calls beforeQuestion before the account question is printed', async () => {
    const beforeQuestion = vi.fn();

    await confirmPastedLogin(parsed, URL_TYPED, undefined, beforeQuestion);

    expect(beforeQuestion).toHaveBeenCalledTimes(1);
    expect(beforeQuestion.mock.invocationCallOrder[0]).toBeLessThan(prompt.mock.invocationCallOrder[0]);
  });

  describe('when the API address differs from the one signed in to', () => {
    it('asks about the address first and defaults the answer to No', async () => {
      await confirmPastedLogin(OTHER_ADDRESS, URL_TYPED);

      expect(question(0)).toBe('Send this login to https://api.other.example.org?');
      expect(prompt.mock.calls[0][0][0].default).toBe(false);
      expect(output()).toContain('different API address');
      expect(output()).toContain('https://api.other.example.org');
    });

    it('sends nothing to that address and stores nothing when declined', async () => {
      prompt.mockResolvedValue({ confirmed: false });

      await expect(confirmPastedLogin(OTHER_ADDRESS, URL_TYPED)).resolves.toBe(false);

      expect(prompt).toHaveBeenCalledTimes(1);
      expect(fetchCodeMieUserInfo).not.toHaveBeenCalled();
    });

    it('looks the account up at that address only after it is confirmed, then asks about the account', async () => {
      prompt.mockResolvedValueOnce({ confirmed: true }).mockResolvedValueOnce({ confirmed: true });

      await expect(confirmPastedLogin(OTHER_ADDRESS, URL_TYPED)).resolves.toBe(true);

      expect(fetchCodeMieUserInfo).toHaveBeenCalledWith(
        'https://api.other.example.org',
        OTHER_ADDRESS.cookies,
        expect.objectContaining({ followRedirects: false, emailOnly: true })
      );
      const [addressPrompt, accountPrompt] = prompt.mock.invocationCallOrder;
      const lookup = fetchCodeMieUserInfo.mock.invocationCallOrder[0];
      expect(addressPrompt).toBeLessThan(lookup);
      expect(lookup).toBeLessThan(accountPrompt);
      expect(question(1)).toBe('Store this login?');
    });

    it('maps Ctrl+C at the address question to the cancel message without any request', async () => {
      prompt.mockRejectedValue(Object.assign(new Error('x'), { name: 'ExitPromptError' }));

      await expect(confirmPastedLogin(OTHER_ADDRESS, URL_TYPED)).rejects.toThrow('Authentication cancelled by user');
      expect(fetchCodeMieUserInfo).not.toHaveBeenCalled();
    });
  });

  describe('without a terminal to ask', () => {
    beforeEach(() => {
      isNonInteractive.mockReturnValue(true);
    });

    it('accepts the signed-in address without asking or looking the account up', async () => {
      await expect(confirmPastedLogin(parsed, URL_TYPED)).resolves.toBe(true);

      expect(prompt).not.toHaveBeenCalled();
      expect(fetchCodeMieUserInfo).not.toHaveBeenCalled();
    });

    it('refuses a different API address before any request carries the login there', async () => {
      await expect(confirmPastedLogin(OTHER_ADDRESS, URL_TYPED)).rejects.toBeInstanceOf(ConfigurationError);

      expect(fetchCodeMieUserInfo).not.toHaveBeenCalled();
      expect(prompt).not.toHaveBeenCalled();
    });

    it('names the refused address and says to sign in from a terminal', async () => {
      await expect(confirmPastedLogin(OTHER_ADDRESS, URL_TYPED)).rejects.toThrow(
        'different API address for this login (https://api.other.example.org). Sign in from a terminal to confirm it.'
      );
    });

    it('refuses when the signed-in address does not parse, since nothing can match it', async () => {
      await expect(confirmPastedLogin(parsed, 'not a url')).rejects.toThrow('different API address');
      expect(fetchCodeMieUserInfo).not.toHaveBeenCalled();
    });
  });
});

describe('confirmLoginAddress', () => {
  beforeEach(() => {
    isNonInteractive.mockReturnValue(false);
    fetchCodeMieUserInfo.mockReset().mockResolvedValue({ email: 'new@test.com' });
    resolveSSOAuthForUrl.mockReset().mockResolvedValue(null);
    prompt.mockReset().mockResolvedValue({ confirmed: true });
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('asks nothing when the address is the one signed in to', async () => {
    const beforeQuestion = vi.fn();

    await expect(confirmLoginAddress(parsed, URL_TYPED, undefined, beforeQuestion)).resolves.toBe(true);

    expect(prompt).not.toHaveBeenCalled();
    expect(beforeQuestion).not.toHaveBeenCalled();
  });

  it('asks only the address question, calling beforeQuestion first, and no account question', async () => {
    const beforeQuestion = vi.fn();

    await expect(confirmLoginAddress(OTHER_ADDRESS, URL_TYPED, undefined, beforeQuestion)).resolves.toBe(true);

    expect(prompt).toHaveBeenCalledTimes(1);
    expect(question()).toBe('Send this login to https://api.other.example.org?');
    expect(beforeQuestion.mock.invocationCallOrder[0]).toBeLessThan(prompt.mock.invocationCallOrder[0]);
    expect(fetchCodeMieUserInfo).not.toHaveBeenCalled();
    expect(resolveSSOAuthForUrl).not.toHaveBeenCalled();
  });

  it('returns false when the address question is declined', async () => {
    prompt.mockResolvedValue({ confirmed: false });

    await expect(confirmLoginAddress(OTHER_ADDRESS, URL_TYPED)).resolves.toBe(false);
    expect(fetchCodeMieUserInfo).not.toHaveBeenCalled();
  });

  it('refuses a different address without a terminal and asks nothing', async () => {
    isNonInteractive.mockReturnValue(true);
    const beforeQuestion = vi.fn();

    await expect(confirmLoginAddress(OTHER_ADDRESS, URL_TYPED, undefined, beforeQuestion)).rejects.toBeInstanceOf(ConfigurationError);

    expect(prompt).not.toHaveBeenCalled();
    expect(beforeQuestion).not.toHaveBeenCalled();
  });
});
