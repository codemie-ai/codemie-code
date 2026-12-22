/**
 * `currentEvidenceIdentity` on a home upgraded from before the stored destination (a connection record, no
 * `background-destination.json`) whose daemon was stopped normally (no daemon state): the account commands
 * (`consent grant|revoke|list`, `analytics resend`) name the login of the profile the next start brings the daemon up
 * on; a hook never does (EPMCDME-17925).
 * @group unit
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const readStateMock = vi.fn();
const readRecordMock = vi.fn();
const coldStartProfileMock = vi.fn();
const readStoredMock = vi.fn();
const storedLoginMock = vi.fn();
const choiceMock = vi.fn();

vi.mock('@/cli/commands/proxy/daemon-manager.js', () => ({ readState: readStateMock, readConnectionRecord: readRecordMock }));
vi.mock('@/cli/commands/proxy/otlp-cold-start.js', () => ({ resolveColdStartProfile: coldStartProfileMock }));
vi.mock('@/cli/commands/shared/analytics-collection/stored-destination.js', () => ({ readStoredDestination: readStoredMock, readBackgroundChoice: choiceMock }));
vi.mock('@/providers/plugins/sso/auth/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/providers/plugins/sso/auth/index.js')>()),
  resolveSSOAuthForUrl: storedLoginMock,
}));
vi.mock('@/providers/core/credential-owner.js', () => ({ withVerifiedOwner: async (auth: unknown) => auth }));
vi.mock('@/utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const { currentEvidenceIdentity } = await import('../hook-identity.js');
const { apiIdentity, ownerHash, RECEIVER_OWNER_HASH } = await import('../api-identity.js');
const { toSSOAuth } = await import('@/providers/plugins/sso/auth/selection.js');

const SYNC = 'https://codemie.example.com/code-assistant-api';
const login = (apiUrl: string) =>
  toSSOAuth({ type: 'cookie', record: { cookies: { s: 'x' }, apiUrl, email: 'dev@example.com' } }, apiUrl);
/** The background destination `backgroundDestination()` builds for such a home. */
const background = { project: 'qa-stopped-proxy', environmentUrl: SYNC, owner: 'dev@example.com', source: 'background' as const };

describe('currentEvidenceIdentity with a stopped daemon on an upgraded home (EPMCDME-17925)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    readStateMock.mockResolvedValue(null);
    readStoredMock.mockResolvedValue({ kind: 'none' });
    choiceMock.mockResolvedValue({ kind: 'none' });
    readRecordMock.mockResolvedValue({ profile: 'work' });
    coldStartProfileMock.mockResolvedValue({ scope: 'global', config: { name: 'work', codeMieUrl: SYNC, baseUrl: 'https://llm.example.com' } });
    storedLoginMock.mockImplementation(async (url: string) => (url === SYNC ? login(url) : null));
  });

  const expected = { api_identity: apiIdentity(SYNC), owner_hash: ownerHash('dev@example.com') };

  it('an account command names the recorded profile login, with or without the background destination', async () => {
    await expect(currentEvidenceIdentity(background, { recordedProfile: true })).resolves.toEqual(expected);
    await expect(currentEvidenceIdentity(null, { recordedProfile: true })).resolves.toEqual(expected);
    expect(coldStartProfileMock).toHaveBeenCalledWith('work');
  });

  it('a hook (no recordedProfile) still names no login without daemon state', async () => {
    await expect(currentEvidenceIdentity(background)).resolves.toBeNull();
    await expect(currentEvidenceIdentity()).resolves.toBeNull();
    expect(readRecordMock).not.toHaveBeenCalled();
  });

  it('with no connection record either, an account command names no login', async () => {
    readRecordMock.mockResolvedValue(null);
    await expect(currentEvidenceIdentity(background, { recordedProfile: true })).resolves.toBeNull();
  });

  it('the daemon state still wins over the recorded profile', async () => {
    readStateMock.mockResolvedValue({ targetUrl: 'https://other.example.com' });
    storedLoginMock.mockImplementation(async (url: string) => login(url));
    await expect(currentEvidenceIdentity(background, { recordedProfile: true })).resolves.toEqual({
      api_identity: apiIdentity('https://other.example.com'),
      owner_hash: ownerHash('dev@example.com'),
    });
    expect(readRecordMock).not.toHaveBeenCalled();
  });

  it('an ingest record names the receiver owner on the ingest URL only when the receiver assigns the owner', async () => {
    const { RECEIVER_OWNER_HASH } = await import('../api-identity.js');
    choiceMock.mockResolvedValue({ kind: 'ingest', value: { ingestUrl: 'https://ingest.example.com/api', receiverAssignsOwner: true, savedAt: 1 } });
    await expect(currentEvidenceIdentity(null)).resolves.toEqual({ api_identity: apiIdentity('https://ingest.example.com/api'), owner_hash: RECEIVER_OWNER_HASH });
    choiceMock.mockResolvedValue({ kind: 'ingest', value: { ingestUrl: 'https://ingest.example.com/api', receiverAssignsOwner: false, savedAt: 1 } });
    await expect(currentEvidenceIdentity(null)).resolves.toBeNull();
  });
});

describe('currentEvidenceIdentity under an ingest record', () => {
  const ingest = { kind: 'ingest' as const, value: { ingestUrl: 'https://ingest.example.com/api', receiverAssignsOwner: true, savedAt: 1 } };
  const sessionProxy = { project: 'p', environmentUrl: SYNC, owner: 'dev@example.com', source: 'session-proxy' as const };

  beforeEach(() => {
    vi.clearAllMocks();
    readStateMock.mockResolvedValue(null);
    readStoredMock.mockResolvedValue({ kind: 'none' });
    readRecordMock.mockResolvedValue(null);
    choiceMock.mockResolvedValue(ingest);
    storedLoginMock.mockImplementation(async (url: string) => (url === SYNC ? login(url) : null));
  });

  it('a hook with no destination (a background session) is keyed by the receiver owner on the ingest URL', async () => {
    await expect(currentEvidenceIdentity(null)).resolves.toEqual({ api_identity: apiIdentity(ingest.value.ingestUrl), owner_hash: RECEIVER_OWNER_HASH });
  });

  it('a hook of a session-proxy launch is not: the record is not read and the key is the stamp\'s login', async () => {
    await expect(currentEvidenceIdentity(sessionProxy)).resolves.not.toEqual({ api_identity: apiIdentity(ingest.value.ingestUrl), owner_hash: RECEIVER_OWNER_HASH });
    expect(choiceMock).not.toHaveBeenCalled();
  });
});
