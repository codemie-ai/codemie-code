/**
 * End-to-end headless login: the real no-echo paste prompt reads fake-TTY stdin, then the real
 * token parser and credential storage run. Only the credential store, fetch and the analytics
 * side effects are stubbed.
 * @group unit
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { storeSSOCredentials } = vi.hoisted(() => ({ storeSSOCredentials: vi.fn() }));

vi.mock('@/utils/security.js', () => ({
  CredentialStore: {
    getInstance: () => ({
      retrieveSSOCredentials: vi.fn(),
      clearSSOCredentials: vi.fn(),
      storeSSOCredentials,
      storeJWTCredentials: vi.fn(),
      clearJWTCredentials: vi.fn(),
      retrieveJWTCredentials: vi.fn(),
    }),
  },
}));
vi.mock('open', () => ({ default: vi.fn() }));
vi.mock('@/utils/analytics-auth-status.js', () => ({ clearAnalyticsAuthStatus: vi.fn() }));
vi.mock('@/providers/core/credential-owner.js', () => ({ withVerifiedOwner: vi.fn() }));
// The account confirmation is an inquirer prompt, which the fake-TTY stdin cannot drive; it has its own tests.
const { confirmPastedLogin } = vi.hoisted(() => ({ confirmPastedLogin: vi.fn() }));
vi.mock('../sso.owner-confirm.js', () => ({
  confirmPastedLogin,
  NOT_CONFIRMED_MESSAGE: 'Login not confirmed. No credentials were stored.',
}));

import { CodeMieSSO } from '../sso.auth.js';

function setTTY(stdin: boolean, stdout: boolean): void {
  Object.defineProperty(process.stdin, 'isTTY', { value: stdin, configurable: true });
  Object.defineProperty(process.stdout, 'isTTY', { value: stdout, configurable: true });
}

describe('headless login end to end (real paste prompt)', () => {
  const cookies = { _oauth2_proxy: 'session-value' };
  const token = Buffer.from(JSON.stringify({ cookies })).toString('base64');
  const BASE = 'https://codemie.example.com';

  beforeEach(() => {
    storeSSOCredentials.mockReset();
    confirmPastedLogin.mockReset().mockResolvedValue(true);
    setTTY(true, true);
    Object.defineProperty(process.stdin, 'setRawMode', { value: vi.fn(), configurable: true });
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(process.stdin, 'resume').mockReturnValue(process.stdin);
    vi.spyOn(process.stdin, 'pause').mockReturnValue(process.stdin);
    // config.js is optional; a non-ok response keeps the default API base
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    setTTY(false, false);
  });

  it('stores credentials from a token typed into the real prompt', async () => {
    const login = new CodeMieSSO().authenticate({ codeMieUrl: BASE, headless: true, timeout: 5000 });
    // Let authenticate() reach the prompt and attach its data listener before typing
    await new Promise(resolve => setImmediate(resolve));
    process.stdin.emit('data', `${token}\r`);

    const result = await login;

    expect(result.success).toBe(true);
    expect(result.cookies).toEqual(cookies);
    expect(storeSSOCredentials).toHaveBeenCalledTimes(1);
    const [stored, storedUrl] = storeSSOCredentials.mock.calls[0];
    expect(stored.cookies).toEqual(cookies);
    expect(storedUrl).toBe(BASE);
  });

  it('accepts a full redirect address and stores credentials once', async () => {
    const login = new CodeMieSSO().authenticate({ codeMieUrl: BASE, headless: true, timeout: 5000 });
    await new Promise(resolve => setImmediate(resolve));
    process.stdin.emit('data', `http://localhost:1234/?token=${encodeURIComponent(token)}\r`);

    await expect(login).resolves.toMatchObject({ success: true });
    expect(storeSSOCredentials).toHaveBeenCalledTimes(1);
  });

  it('stores nothing when the user does not confirm the account', async () => {
    confirmPastedLogin.mockResolvedValue(false);
    const login = new CodeMieSSO().authenticate({ codeMieUrl: BASE, headless: true, timeout: 5000 });
    await new Promise(resolve => setImmediate(resolve));
    process.stdin.emit('data', `${token}`);

    const result = await login;

    expect(result).toMatchObject({ success: false, error: 'Login not confirmed. No credentials were stored.' });
    expect(confirmPastedLogin).toHaveBeenCalledTimes(1);
    expect(storeSSOCredentials).not.toHaveBeenCalled();
  });

  it('stores nothing when the typed input is not a valid token', async () => {
    const login = new CodeMieSSO().authenticate({ codeMieUrl: BASE, headless: true, timeout: 5000 });
    await new Promise(resolve => setImmediate(resolve));
    process.stdin.emit('data', 'not-a-token\r');
    await new Promise(resolve => setImmediate(resolve));
    process.stdin.emit('data', 'still-not\r');
    await new Promise(resolve => setImmediate(resolve));
    process.stdin.emit('data', 'nope\r');

    const result = await login;

    expect(result.success).toBe(false);
    expect(storeSSOCredentials).not.toHaveBeenCalled();
  });
});
