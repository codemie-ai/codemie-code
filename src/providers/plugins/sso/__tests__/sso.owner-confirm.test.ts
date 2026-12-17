/**
 * Tests for the confirmation shown before a login is stored, whether it was pasted or came from the
 * browser callback. With a terminal: the API address is asked when it is not the one signed in to,
 * then the account. Without one: only the signed-in address is accepted, and nothing is asked.
 * The questions are answered with key presses on a fake terminal, not through inquirer.
 * @group unit
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { fetchCodeMieUserInfo, withVerifiedOwner, resolveSSOAuthForUrl, isNonInteractive } = vi.hoisted(() => ({
  fetchCodeMieUserInfo: vi.fn(),
  withVerifiedOwner: vi.fn(),
  resolveSSOAuthForUrl: vi.fn(),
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
vi.mock('@/utils/interactive.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/interactive.js')>()),
  isNonInteractiveEnvironment: isNonInteractive,
}));

import { confirmLoginAddress, confirmPastedLogin } from '../sso.owner-confirm.js';
import { ConfigurationError } from '@/utils/errors.js';
import { NO_TTY_MESSAGE } from '@/utils/interactive.js';

const URL_TYPED = 'https://codemie.example.com';
const parsed = { apiUrl: 'https://codemie.example.com/code-assistant-api', cookies: { _oauth2_proxy: 'x' } };
const OTHER_ADDRESS = { ...parsed, apiUrl: 'https://api.other.example.org' };

type Spy = { mock: { calls: unknown[][]; invocationCallOrder: number[] } };

function setTTY(stdin: boolean, stdout: boolean): void {
  Object.defineProperty(process.stdin, 'isTTY', { value: stdin, configurable: true });
  Object.defineProperty(process.stdout, 'isTTY', { value: stdout, configurable: true });
}

/** A fake terminal: a TTY that records raw-mode changes and prints nothing. */
function fakeTerminal(): ReturnType<typeof vi.fn> {
  setTTY(true, true);
  const setRaw = vi.fn();
  Object.defineProperty(process.stdin, 'setRawMode', { value: setRaw, configurable: true });
  vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
  vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
  return setRaw;
}

let keyTimer: ReturnType<typeof setInterval> | undefined;

function stopKeys(): void {
  if (keyTimer) clearInterval(keyTimer);
  keyTimer = undefined;
}

/** Deliver one key per question: each key goes to the terminal once a question is listening for input. */
function pressKeys(...keys: string[]): void {
  const pending = [...keys];
  keyTimer = setInterval(() => {
    if (pending.length === 0) {
      stopKeys();
      return;
    }
    if (process.stdin.listenerCount('data') > 0) process.stdin.emit('data', pending.shift());
  }, 0);
}

function output(): string {
  return (console.log as unknown as ReturnType<typeof vi.fn>).mock.calls.map(c => String(c[0])).join('\n');
}

function written(): Spy {
  return process.stdout.write as unknown as Spy;
}

/** The question texts printed so far, without the "? " prefix and the "(y/N)" suffix. */
function questionsAsked(): string[] {
  return written()
    .mock.calls.map(c => String(c[0]))
    .filter(s => s.startsWith('? '))
    .map(s => s.slice(2).replace(/ \(y\/N\) $/, ''));
}

/** When each question was printed, in call order. */
function questionCallOrder(): number[] {
  const { calls, invocationCallOrder } = written().mock;
  return calls
    .map((c, i) => (String(c[0]).startsWith('? ') ? invocationCallOrder[i] : undefined))
    .filter((n): n is number => n !== undefined);
}

describe('confirmPastedLogin', () => {
  let rawMode: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    isNonInteractive.mockReturnValue(false);
    fetchCodeMieUserInfo.mockReset().mockResolvedValue({ email: 'new@test.com' });
    withVerifiedOwner.mockReset();
    resolveSSOAuthForUrl.mockReset().mockResolvedValue(null);
    rawMode = fakeTerminal();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => {
    stopKeys();
    vi.restoreAllMocks();
    setTTY(false, false);
  });

  it('shows the account and API URL and returns the answer', async () => {
    pressKeys('y');

    await expect(confirmPastedLogin(parsed, URL_TYPED)).resolves.toBe(true);

    expect(output()).toContain('new@test.com');
    expect(output()).toContain(parsed.apiUrl);
    expect(questionsAsked()).toEqual(['Store this login?']);
  });

  it('returns false when the user declines', async () => {
    pressKeys('n');
    await expect(confirmPastedLogin(parsed, URL_TYPED)).resolves.toBe(false);
  });

  it('treats Enter as the default answer, No', async () => {
    pressKeys('\r');
    await expect(confirmPastedLogin(parsed, URL_TYPED)).resolves.toBe(false);
  });

  it('looks the account up without following redirects', async () => {
    pressKeys('y');

    await confirmPastedLogin(parsed, URL_TYPED);

    expect(fetchCodeMieUserInfo).toHaveBeenCalledWith(
      parsed.apiUrl,
      parsed.cookies,
      expect.objectContaining({ followRedirects: false, emailOnly: true })
    );
  });

  it('warns and still asks when the account cannot be read', async () => {
    fetchCodeMieUserInfo.mockRejectedValue(new Error('401'));
    pressKeys('y');

    await expect(confirmPastedLogin(parsed, URL_TYPED)).resolves.toBe(true);

    expect(output()).toContain('could not be verified');
    expect(questionsAsked()).toHaveLength(1);
  });

  it('flags a different stored account as a replacement', async () => {
    resolveSSOAuthForUrl.mockResolvedValue({ type: 'cookie' });
    withVerifiedOwner.mockResolvedValue({ email: 'old@test.com' });
    pressKeys('y');

    await confirmPastedLogin(parsed, URL_TYPED);

    expect(resolveSSOAuthForUrl).toHaveBeenCalledWith(URL_TYPED, { allowGlobalFallback: false });
    expect(output()).toContain('REPLACES');
    expect(output()).toContain('old@test.com');
    expect(questionsAsked()).toEqual(['Replace the stored login with this one?']);
  });

  it('reports the same stored account as a refresh, ignoring email case', async () => {
    resolveSSOAuthForUrl.mockResolvedValue({ type: 'cookie' });
    withVerifiedOwner.mockResolvedValue({ email: 'NEW@test.com' });
    pressKeys('y');

    await confirmPastedLogin(parsed, URL_TYPED);

    expect(output()).toContain('refreshes');
    expect(output()).not.toContain('REPLACES');
    expect(questionsAsked()).toEqual(['Store this login?']);
  });

  it('treats a stored login with no readable account as a replacement', async () => {
    resolveSSOAuthForUrl.mockResolvedValue({ type: 'cookie' });
    withVerifiedOwner.mockResolvedValue({});
    pressKeys('y');

    await confirmPastedLogin(parsed, URL_TYPED);

    expect(output()).toContain('could not be compared');
    expect(questionsAsked()).toEqual(['Replace the stored login with this one?']);
  });

  it('does not fail when reading the stored login throws', async () => {
    resolveSSOAuthForUrl.mockRejectedValue(new Error('disk'));
    pressKeys('y');

    await expect(confirmPastedLogin(parsed, URL_TYPED)).resolves.toBe(true);
    expect(questionsAsked()).toEqual(['Replace the stored login with this one?']);
  });

  it('maps Ctrl+C in the question to the cancel message and restores the terminal mode', async () => {
    pressKeys('\u0003');

    await expect(confirmPastedLogin(parsed, URL_TYPED)).rejects.toThrow('Authentication cancelled by user');

    expect(rawMode).toHaveBeenNthCalledWith(1, true);
    expect(rawMode).toHaveBeenLastCalledWith(false);
  });

  it('cancels without asking when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(confirmPastedLogin(parsed, URL_TYPED, controller.signal)).rejects.toThrow('Authentication cancelled by user');
    expect(questionsAsked()).toEqual([]);
  });

  it('asks no API-address question when the address is the one signed in to', async () => {
    pressKeys('y');

    await confirmPastedLogin(parsed, URL_TYPED);

    expect(questionsAsked()).toEqual(['Store this login?']);
  });

  it('calls beforeQuestion before the account question is printed', async () => {
    const beforeQuestion = vi.fn();
    pressKeys('y');

    await confirmPastedLogin(parsed, URL_TYPED, undefined, beforeQuestion);

    expect(beforeQuestion).toHaveBeenCalledTimes(1);
    expect(beforeQuestion.mock.invocationCallOrder[0]).toBeLessThan(questionCallOrder()[0]);
  });

  describe('when the API address differs from the one signed in to', () => {
    it('asks about the address first and defaults the answer to No', async () => {
      pressKeys('\r');

      await expect(confirmPastedLogin(OTHER_ADDRESS, URL_TYPED)).resolves.toBe(false);

      expect(questionsAsked()).toEqual(['Send this login to https://api.other.example.org?']);
      expect(output()).toContain('different API address');
      expect(output()).toContain('https://api.other.example.org');
    });

    it('sends nothing to that address and stores nothing when declined', async () => {
      pressKeys('n');

      await expect(confirmPastedLogin(OTHER_ADDRESS, URL_TYPED)).resolves.toBe(false);

      expect(questionsAsked()).toHaveLength(1);
      expect(fetchCodeMieUserInfo).not.toHaveBeenCalled();
    });

    it('looks the account up at that address only after it is confirmed, then asks about the account', async () => {
      pressKeys('y', 'y');

      await expect(confirmPastedLogin(OTHER_ADDRESS, URL_TYPED)).resolves.toBe(true);

      expect(fetchCodeMieUserInfo).toHaveBeenCalledWith(
        'https://api.other.example.org',
        OTHER_ADDRESS.cookies,
        expect.objectContaining({ followRedirects: false, emailOnly: true })
      );
      const [addressQuestion, accountQuestion] = questionCallOrder();
      const lookup = fetchCodeMieUserInfo.mock.invocationCallOrder[0];
      expect(addressQuestion).toBeLessThan(lookup);
      expect(lookup).toBeLessThan(accountQuestion);
      expect(questionsAsked()[1]).toBe('Store this login?');
    });

    it('maps Ctrl+C at the address question to the cancel message without any request', async () => {
      pressKeys('\u0003');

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

      expect(questionsAsked()).toEqual([]);
      expect(fetchCodeMieUserInfo).not.toHaveBeenCalled();
    });

    it('refuses a different API address before any request carries the login there', async () => {
      await expect(confirmPastedLogin(OTHER_ADDRESS, URL_TYPED)).rejects.toBeInstanceOf(ConfigurationError);

      expect(fetchCodeMieUserInfo).not.toHaveBeenCalled();
      expect(questionsAsked()).toEqual([]);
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
  let rawMode: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    isNonInteractive.mockReturnValue(false);
    fetchCodeMieUserInfo.mockReset().mockResolvedValue({ email: 'new@test.com' });
    resolveSSOAuthForUrl.mockReset().mockResolvedValue(null);
    rawMode = fakeTerminal();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => {
    stopKeys();
    vi.restoreAllMocks();
    setTTY(false, false);
  });

  it('asks nothing when the address is the one signed in to', async () => {
    const beforeQuestion = vi.fn();

    await expect(confirmLoginAddress(parsed, URL_TYPED, undefined, beforeQuestion)).resolves.toBe(true);

    expect(questionsAsked()).toEqual([]);
    expect(beforeQuestion).not.toHaveBeenCalled();
  });

  it('asks only the address question, calling beforeQuestion first, and no account question', async () => {
    const beforeQuestion = vi.fn();
    pressKeys('y');

    await expect(confirmLoginAddress(OTHER_ADDRESS, URL_TYPED, undefined, beforeQuestion)).resolves.toBe(true);

    expect(questionsAsked()).toEqual(['Send this login to https://api.other.example.org?']);
    expect(beforeQuestion.mock.invocationCallOrder[0]).toBeLessThan(questionCallOrder()[0]);
    expect(fetchCodeMieUserInfo).not.toHaveBeenCalled();
    expect(resolveSSOAuthForUrl).not.toHaveBeenCalled();
  });

  it('returns false when the address question is declined', async () => {
    pressKeys('n');

    await expect(confirmLoginAddress(OTHER_ADDRESS, URL_TYPED)).resolves.toBe(false);
    expect(fetchCodeMieUserInfo).not.toHaveBeenCalled();
  });

  it('refuses a different address without a terminal and asks nothing', async () => {
    isNonInteractive.mockReturnValue(true);
    const beforeQuestion = vi.fn();

    await expect(confirmLoginAddress(OTHER_ADDRESS, URL_TYPED, undefined, beforeQuestion)).rejects.toBeInstanceOf(ConfigurationError);

    expect(questionsAsked()).toEqual([]);
    expect(beforeQuestion).not.toHaveBeenCalled();
  });

  it('does not wait for a key or touch raw mode when stdin and stdout are not a TTY', async () => {
    setTTY(false, false);

    await expect(confirmLoginAddress(OTHER_ADDRESS, URL_TYPED)).rejects.toThrow(NO_TTY_MESSAGE);

    expect(rawMode).not.toHaveBeenCalled();
    expect(questionsAsked()).toEqual([]);
  });
});
