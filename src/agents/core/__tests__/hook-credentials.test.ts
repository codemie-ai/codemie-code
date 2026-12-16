import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const readStateMock = vi.fn();
const getStoredCredentialsMock = vi.fn();
const readRecordMock = vi.fn();
const coldStartProfileMock = vi.fn();

vi.mock('@/cli/commands/proxy/daemon-manager.js', () => ({ readState: readStateMock, readConnectionRecord: readRecordMock }));
vi.mock('@/cli/commands/proxy/otlp-cold-start.js', () => ({ resolveColdStartProfile: coldStartProfileMock }));
const readStoredMock = vi.fn();
vi.mock('@/cli/commands/shared/analytics-collection/stored-destination.js', () => ({ readStoredDestination: readStoredMock }));
vi.mock('@/providers/plugins/sso/auth/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/providers/plugins/sso/auth/index.js')>()),
  resolveSSOAuthForUrl: getStoredCredentialsMock,
}));
// The owner check returns the login as it is: a login with no email stays without a verified owner, with no request.
vi.mock('@/providers/core/credential-owner.js', () => ({ withVerifiedOwner: async (auth: unknown) => auth }));
vi.mock('@/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const { resolveHookCredentials } = await import('../hook-credentials.js');
const { toSSOAuth } = await import('@/providers/plugins/sso/auth/selection.js');

// The record carries an email, so withVerifiedOwner has an owner already and makes no request.
const creds = (apiUrl: string) =>
  toSSOAuth({ type: 'cookie', record: { cookies: { s: 'x' }, apiUrl, email: 'dev@example.com' } }, apiUrl);
/** A stored login whose record names no email: no verified owner. */
const unverified = (apiUrl: string) => toSSOAuth({ type: 'cookie', record: { cookies: { s: 'x' }, apiUrl } }, apiUrl);

describe('resolveHookCredentials', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getStoredCredentialsMock.mockResolvedValue(null);
    readRecordMock.mockResolvedValue(null);
    readStoredMock.mockResolvedValue({ kind: 'none' });
  });

  it('prefers the credentials stored for syncCodeMieUrl', async () => {
    readStateMock.mockResolvedValue({ syncCodeMieUrl: 'https://sync', targetUrl: 'https://target' });
    getStoredCredentialsMock.mockImplementation(async (url: string) => creds(url));

    await expect(resolveHookCredentials()).resolves.toMatchObject({ apiUrl: 'https://sync' });
    expect(getStoredCredentialsMock).toHaveBeenCalledTimes(1);
  });

  it('falls back to the targetUrl credentials when the sync URL is unset', async () => {
    readStateMock.mockResolvedValue({ targetUrl: 'https://target' });
    getStoredCredentialsMock.mockImplementation(async (url: string) => creds(url));

    await expect(resolveHookCredentials()).resolves.toMatchObject({ apiUrl: 'https://target' });
    expect(getStoredCredentialsMock).toHaveBeenCalledWith('https://target');
  });

  it('falls back to the targetUrl credentials when the sync URL has none stored', async () => {
    readStateMock.mockResolvedValue({ syncCodeMieUrl: 'https://sync', targetUrl: 'https://target' });
    getStoredCredentialsMock.mockImplementation(async (url: string) => (url === 'https://target' ? creds(url) : null));

    await expect(resolveHookCredentials()).resolves.toMatchObject({ apiUrl: 'https://target' });
  });

  it('returns null without daemon state', async () => {
    readStateMock.mockResolvedValue(null);
    await expect(resolveHookCredentials()).resolves.toBeNull();
    expect(getStoredCredentialsMock).not.toHaveBeenCalled();
  });

  it('without daemon state, only for the recorded-profile caller, uses the cold start profile selection itself (EPMCDME-17854)', async () => {
    readStateMock.mockResolvedValue(null);
    readRecordMock.mockResolvedValue({ profile: 'work' });
    coldStartProfileMock.mockResolvedValue({ scope: 'global', config: { name: 'work', codeMieUrl: 'https://sync', baseUrl: 'https://target' } });
    getStoredCredentialsMock.mockImplementation(async (url: string) => creds(url));

    await expect(resolveHookCredentials({ recordedProfile: true })).resolves.toMatchObject({ apiUrl: 'https://sync' });
    expect(coldStartProfileMock).toHaveBeenCalledWith('work');
  });

  it('with no daemon state, no connection record and no stored destination, names no login: the working-directory fallback is gone', async () => {
    readStateMock.mockResolvedValue(null);
    readRecordMock.mockResolvedValue(null);
    getStoredCredentialsMock.mockImplementation(async (url: string) => creds(url));

    await expect(resolveHookCredentials({ recordedProfile: true })).resolves.toBeNull();
    expect(coldStartProfileMock).not.toHaveBeenCalled();
    expect(getStoredCredentialsMock).not.toHaveBeenCalled();
  });

  it('a sibling hook (no recordedProfile) never reads the recorded profile without daemon state', async () => {
    readStateMock.mockResolvedValue(null);
    readRecordMock.mockResolvedValue({ profile: 'work' });
    coldStartProfileMock.mockResolvedValue({ scope: 'global', config: { name: 'work', codeMieUrl: 'https://sync', baseUrl: 'https://target' } });

    await expect(resolveHookCredentials()).resolves.toBeNull();
    expect(readRecordMock).not.toHaveBeenCalled();
    expect(coldStartProfileMock).not.toHaveBeenCalled();
  });

  it('an unusable recorded profile (the cold start would skip it) gives no credentials', async () => {
    readStateMock.mockResolvedValue(null);
    readRecordMock.mockResolvedValue({ profile: 'gone' });
    coldStartProfileMock.mockResolvedValue({ skipReason: 'profile not found' });
    getStoredCredentialsMock.mockImplementation(async (url: string) => creds(url));

    await expect(resolveHookCredentials({ recordedProfile: true })).resolves.toBeNull();
    expect(getStoredCredentialsMock).not.toHaveBeenCalled();
  });

  it('the daemon state wins over the recorded profile', async () => {
    readStateMock.mockResolvedValue({ targetUrl: 'https://target' });
    readRecordMock.mockResolvedValue({ profile: 'work' });
    getStoredCredentialsMock.mockImplementation(async (url: string) => creds(url));

    await expect(resolveHookCredentials({ recordedProfile: true })).resolves.toMatchObject({ apiUrl: 'https://target' });
    expect(readRecordMock).not.toHaveBeenCalled();
  });

  it('returns null when nothing is stored', async () => {
    readStateMock.mockResolvedValue({ syncCodeMieUrl: 'https://sync', targetUrl: 'https://target' });
    await expect(resolveHookCredentials()).resolves.toBeNull();
  });

  describe('a stored destination names the login at its login address only when it has the stored environment and owner (AC1)', () => {
    const stored = {
      project: 'P',
      environmentUrl: 'https://codemie.example.com/code-assistant-api',
      owner: 'dev@example.com',
      loginUrl: 'https://codemie.example.com',
      savedAt: 1,
    };
    const background = { project: 'P', environmentUrl: stored.environmentUrl, owner: stored.owner, source: 'background' as const };
    const login = (apiUrl: string, email: string) => ({ ...creds(apiUrl), email });

    beforeEach(() => {
      readStoredMock.mockResolvedValue({ kind: 'stored', value: stored });
      readStateMock.mockResolvedValue({ syncCodeMieUrl: 'https://sync', targetUrl: 'https://target' });
      readRecordMock.mockResolvedValue({ profile: 'work' });
    });

    it('takes the login at loginUrl with the stored API identity and owner (canonical comparison), never the daemon state', async () => {
      getStoredCredentialsMock.mockImplementation(async (url: string) =>
        url === 'https://codemie.example.com' ? login('https://CODEMIE.example.com/code-assistant-api/', 'Dev@Example.com') : creds(url)
      );
      for (const opts of [{}, { recordedProfile: true }, { destination: background }]) {
        await expect(resolveHookCredentials(opts)).resolves.toMatchObject({ email: 'Dev@Example.com' });
      }
      expect(getStoredCredentialsMock.mock.calls.every(([url]) => url === 'https://codemie.example.com')).toBe(true);
      expect(readStateMock).not.toHaveBeenCalled();
      expect(coldStartProfileMock).not.toHaveBeenCalled();
    });

    it('a login at loginUrl for another API identity names no login', async () => {
      getStoredCredentialsMock.mockResolvedValue(login('https://other.example.com/code-assistant-api', 'dev@example.com'));
      await expect(resolveHookCredentials({ destination: background })).resolves.toBeNull();
      await expect(resolveHookCredentials()).resolves.toBeNull();
    });

    it('a login at loginUrl of another owner, or with no verified email, names no login', async () => {
      getStoredCredentialsMock.mockResolvedValue(login(stored.environmentUrl, 'other@example.com'));
      await expect(resolveHookCredentials({ destination: background })).resolves.toBeNull();
      getStoredCredentialsMock.mockResolvedValue(unverified(stored.environmentUrl));
      await expect(resolveHookCredentials({ destination: background })).resolves.toBeNull();
    });

    it('no login at loginUrl names none and falls back to nothing', async () => {
      getStoredCredentialsMock.mockImplementation(async (url: string) => (url === 'https://codemie.example.com' ? null : creds(url)));
      await expect(resolveHookCredentials({ recordedProfile: true })).resolves.toBeNull();
    });

    it('an unreadable stored destination names no login and never falls back to the daemon or the recorded profile', async () => {
      readStoredMock.mockResolvedValue({ kind: 'unreadable' });
      getStoredCredentialsMock.mockImplementation(async (url: string) => creds(url));
      await expect(resolveHookCredentials({ recordedProfile: true })).resolves.toBeNull();
      expect(getStoredCredentialsMock).not.toHaveBeenCalled();
      expect(readStateMock).not.toHaveBeenCalled();
    });

    it('a session-proxy destination is unaffected by the stored destination (AC13)', async () => {
      const sessionProxy = { project: 'L', environmentUrl: 'https://env.example.com/code-assistant-api', owner: 'sp@example.com', source: 'session-proxy' as const };
      getStoredCredentialsMock.mockImplementation(async (url: string) => login(url, 'sp@example.com'));
      await expect(resolveHookCredentials({ destination: sessionProxy })).resolves.toMatchObject({ apiUrl: sessionProxy.environmentUrl });
      expect(readStoredMock).not.toHaveBeenCalled();
    });
  });

  describe('a session-proxy destination names the stored login only when its owner is that login (CR-010)', () => {
    const destination = {
      project: 'launch-project',
      environmentUrl: 'https://env.example.com/code-assistant-api',
      owner: 'dev@example.com',
      source: 'session-proxy' as const,
    };
    beforeEach(() => {
      readStateMock.mockRejectedValue(new Error('daemon state must not be read'));
    });

    it("takes the stored login of the destination's environment when its verified email is the owner (any case)", async () => {
      getStoredCredentialsMock.mockImplementation(async (url: string) => ({ ...creds(url), email: 'Dev@Example.com' }));

      await expect(resolveHookCredentials({ destination })).resolves.toMatchObject({
        apiUrl: 'https://env.example.com/code-assistant-api',
        email: 'Dev@Example.com',
      });
      expect(getStoredCredentialsMock).toHaveBeenCalledWith('https://env.example.com/code-assistant-api');
      expect(readStateMock).not.toHaveBeenCalled();
    });

    it('names no login when the stored login belongs to another account: the env owner is never stamped on it', async () => {
      getStoredCredentialsMock.mockImplementation(async (url: string) => ({ ...creds(url), email: 'other@example.com' }));
      await expect(resolveHookCredentials({ destination })).resolves.toBeNull();
    });

    it('names no login when the stored login has no verified email', async () => {
      getStoredCredentialsMock.mockImplementation(async (url: string) => unverified(url));
      await expect(resolveHookCredentials({ destination })).resolves.toBeNull();
    });
  });

  describe('EPMCDME-19005: inside a JWT launch a session-proxy destination names the launch token', () => {
    const environmentUrl = 'https://codemie.example.com/code-assistant-api';
    const destination = { project: 'proj-a', environmentUrl, owner: 'service-account@example.com', source: 'session-proxy' as const };
    const jwtWithClaims = (claims: Record<string, unknown>): string =>
      ['{"alg":"none","typ":"JWT"}', JSON.stringify(claims)]
        .map((part) => Buffer.from(part).toString('base64url'))
        .join('.') + '.sig';
    const saved: Record<string, string | undefined> = {};

    beforeEach(() => {
      readStateMock.mockRejectedValue(new Error('daemon state must not be read'));
      for (const name of ['CODEMIE_AUTH_METHOD', 'CODEMIE_JWT_TOKEN']) saved[name] = process.env[name];
      process.env.CODEMIE_AUTH_METHOD = 'jwt';
    });
    afterEach(() => {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    });

    it('takes the launch token on the destination environment when its email claim is the owner (any case)', async () => {
      const token = jwtWithClaims({ email: 'Service-Account@Example.com' });
      process.env.CODEMIE_JWT_TOKEN = token;

      const auth = await resolveHookCredentials({ destination });

      // The same credential the session proxy forwards with: explicit, on the destination's environment.
      expect(auth).toMatchObject({ type: 'jwt', source: 'explicit', apiUrl: environmentUrl, identityToken: token });
      expect(getStoredCredentialsMock).not.toHaveBeenCalled();
      expect(readStateMock).not.toHaveBeenCalled();
    });

    it('names no login when the token belongs to another account, even with a stored login of the owner', async () => {
      process.env.CODEMIE_JWT_TOKEN = jwtWithClaims({ email: 'other@example.com' });
      getStoredCredentialsMock.mockImplementation(async (url: string) => ({ ...creds(url), email: 'service-account@example.com' }));

      await expect(resolveHookCredentials({ destination })).resolves.toBeNull();
      expect(getStoredCredentialsMock).not.toHaveBeenCalled();
    });

    it('names no login when the token has no email claim', async () => {
      process.env.CODEMIE_JWT_TOKEN = jwtWithClaims({ sub: 'no-email' });
      await expect(resolveHookCredentials({ destination })).resolves.toBeNull();
    });

    it('a JWT auth method with no token keeps the stored-login path', async () => {
      delete process.env.CODEMIE_JWT_TOKEN;
      getStoredCredentialsMock.mockImplementation(async (url: string) => ({ ...creds(url), email: 'service-account@example.com' }));

      await expect(resolveHookCredentials({ destination })).resolves.toMatchObject({ apiUrl: environmentUrl, type: 'cookie' });
    });
  });

  describe('SSO session-proxy destination recorded with the login apiUrl', () => {
    const login = {
      cookies: { session: 'test-cookie' },
      apiUrl: 'https://codemie.example.com/code-assistant-api',
      email: 'owner@example.com',
    };
    const destination = {
      project: 'proj-a',
      environmentUrl: 'https://codemie.example.com/code-assistant-api',
      owner: 'owner@example.com',
      source: 'session-proxy' as const,
    };
    // The store is keyed by the normalised CodeMie URL (protocol + host), as CredentialStore does.
    const storedFor = (origin: string) => async (url: string) => (new URL(url).origin === origin ? login : null);
    let savedCodeMieUrl: string | undefined;

    beforeEach(() => {
      readStateMock.mockRejectedValue(new Error('daemon state must not be read'));
      savedCodeMieUrl = process.env.CODEMIE_URL;
    });
    afterEach(() => {
      if (savedCodeMieUrl === undefined) delete process.env.CODEMIE_URL;
      else process.env.CODEMIE_URL = savedCodeMieUrl;
    });

    it('resolves the stored login (CODEMIE_URL https://codemie.example.com, no CODEMIE_SYNC_API_URL)', async () => {
      process.env.CODEMIE_URL = 'https://codemie.example.com';
      getStoredCredentialsMock.mockImplementation(storedFor('https://codemie.example.com'));

      await expect(resolveHookCredentials({ destination })).resolves.toMatchObject({
        apiUrl: 'https://codemie.example.com/code-assistant-api',
        email: 'owner@example.com',
      });
      expect(readStateMock).not.toHaveBeenCalled();
    });

    it('resolves the login through the launch CODEMIE_URL when its API base is on another host', async () => {
      process.env.CODEMIE_URL = 'https://codemie.example.com';
      const apiLogin = { ...login, apiUrl: 'https://api.codemie.example.com/code-assistant-api' };
      getStoredCredentialsMock.mockImplementation(async (url: string) =>
        new URL(url).origin === 'https://codemie.example.com' ? apiLogin : null
      );

      await expect(
        resolveHookCredentials({ destination: { ...destination, environmentUrl: apiLogin.apiUrl } })
      ).resolves.toMatchObject({ apiUrl: apiLogin.apiUrl, email: 'owner@example.com' });
      expect(getStoredCredentialsMock).toHaveBeenCalledWith('https://codemie.example.com');
    });

    it('does not take the CODEMIE_URL login when it is for another environment', async () => {
      process.env.CODEMIE_URL = 'https://codemie.example.com';
      getStoredCredentialsMock.mockImplementation(storedFor('https://codemie.example.com'));

      await expect(
        resolveHookCredentials({ destination: { ...destination, environmentUrl: 'https://other.example.org/code-assistant-api' } })
      ).resolves.toBeNull();
    });
  });

  it('a do-not-send destination names no login and reads no daemon state', async () => {
    readStateMock.mockRejectedValue(new Error('daemon state must not be read'));
    const destination = { project: '', environmentUrl: '', owner: '', source: 'none' as const };
    await expect(resolveHookCredentials({ destination })).resolves.toBeNull();
    expect(readStateMock).not.toHaveBeenCalled();
  });

  it('never throws', async () => {
    readStateMock.mockRejectedValue(new Error('state unreadable'));
    await expect(resolveHookCredentials()).resolves.toBeNull();

    readStateMock.mockResolvedValue({ targetUrl: 'https://target' });
    getStoredCredentialsMock.mockRejectedValue(new Error('keychain locked'));
    await expect(resolveHookCredentials()).resolves.toBeNull();
  });
});
