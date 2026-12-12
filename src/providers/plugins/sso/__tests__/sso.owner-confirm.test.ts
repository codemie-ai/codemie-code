/**
 * Tests for the account confirmation shown before a pasted headless login is stored.
 * @group unit
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { fetchCodeMieUserInfo, withVerifiedOwner, resolveSSOAuthForUrl, prompt } = vi.hoisted(() => ({
  fetchCodeMieUserInfo: vi.fn(),
  withVerifiedOwner: vi.fn(),
  resolveSSOAuthForUrl: vi.fn(),
  prompt: vi.fn(),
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

import { confirmPastedLogin } from '../sso.owner-confirm.js';

const URL_TYPED = 'https://codemie.example.com';
const parsed = { apiUrl: 'https://codemie.example.com/code-assistant-api', cookies: { _oauth2_proxy: 'x' } };

function output(): string {
  return (console.log as unknown as ReturnType<typeof vi.fn>).mock.calls.map(c => String(c[0])).join('\n');
}

function question(): string {
  return prompt.mock.calls[0][0][0].message;
}

describe('confirmPastedLogin', () => {
  beforeEach(() => {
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

  it('warns when the API host differs from the address signed in to', async () => {
    await confirmPastedLogin({ ...parsed, apiUrl: 'https://api.other.example.org' }, URL_TYPED);
    expect(output()).toContain('api.other.example.org');
    expect(output()).toContain('differs');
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
});
