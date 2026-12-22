/**
 * stampEvidence(): the project's origin comes from resolveAnalyticsProject's result, never from projectSource().
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mocks = vi.hoisted(() => ({
  resolveAnalyticsProject: vi.fn(),
  loadHookConfig: vi.fn(),
  resolveProfileIdentity: vi.fn(),
  resolveHookCredentials: vi.fn(),
}));

vi.mock('../../hook-credentials.js', async () => {
  const { toSSOAuth } = await import('@/providers/plugins/sso/auth/selection.js');
  return {
    resolveHookCredentials: mocks.resolveHookCredentials.mockImplementation(async () =>
      toSSOAuth(
        {
          type: 'cookie',
          record: {
            cookies: { codemie_access_token: `h.${Buffer.from(JSON.stringify({ email: 'dev@example.com' })).toString('base64url')}.s` },
            apiUrl: 'https://analytics.example.com',
          },
        },
        'https://analytics.example.com',
      )),
  };
});
vi.mock('../../event-fields/identity-fields.js', () => ({
  resolveAnalyticsProject: mocks.resolveAnalyticsProject,
  loadHookConfig: mocks.loadHookConfig,
}));
vi.mock('@/utils/config.js', () => ({ ConfigLoader: { resolveProfileIdentity: mocks.resolveProfileIdentity } }));
vi.mock('@/utils/processes.js', async (orig) => ({
  ...(await orig<typeof import('@/utils/processes.js')>()),
  getRawGitOrigin: async () => 'https://git.example.com/org/repo.git',
}));
vi.mock('@/utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const { stampEvidence } = await import('../stamp.js');

const inputs = { routing: { routed: true, routing_proof: 'proven' as const }, funding_route: 'subscription' as const };
let home: string;
let saved: string | undefined;

describe('stampEvidence — project origin', () => {
  beforeEach(() => {
    saved = process.env.CODEMIE_HOME;
    home = mkdtempSync(join(tmpdir(), 'stamp-origin-'));
    process.env.CODEMIE_HOME = home;
    mocks.loadHookConfig.mockResolvedValue({ config: { name: 'repo-profile', codeMieProject: 'epm-cdme' }, configDir: '/repo' });
    mocks.resolveProfileIdentity.mockResolvedValue({ projectOrigin: 'linked_folder' });
  });

  afterEach(() => {
    if (saved === undefined) delete process.env.CODEMIE_HOME;
    else process.env.CODEMIE_HOME = saved;
    rmSync(home, { recursive: true, force: true });
  });

  it("a proxy-origin project is stamped with project_source 'profile' and the local-only marker", async () => {
    mocks.resolveAnalyticsProject.mockResolvedValue({ project: 'P', origin: 'proxy' });
    const stamped = await stampEvidence({ cwd: '/repo', sessionId: 's-proxy' } as never, inputs);
    expect(stamped.ok).toBe(true);
    if (!stamped.ok) return;
    expect(stamped.record).toMatchObject({ project: 'P', project_source: 'profile', po: 'p' });
    expect(mocks.resolveProfileIdentity).not.toHaveBeenCalled();
  });

  it('a folder consent does not cover the proxy profile project; a yes answer for that project is frozen, a no is not', async () => {
    const { mkdirSync } = await import('node:fs');
    const { connectFolder } = await import('./work-consent-seed.js');
    const { writeAnswer } = await import('../project-consent.js');
    const { apiIdentity, ownerHash } = await import('../api-identity.js');
    const repo = join(home, 'repo');
    mkdirSync(repo);
    const owner = { owner_hash: ownerHash('dev@example.com'), api_identity: apiIdentity('https://analytics.example.com') };
    await connectFolder({ ...owner, project: 'epm-cdme' }, repo);

    mocks.resolveAnalyticsProject.mockResolvedValue({ project: 'P', origin: 'proxy' });
    const folderOnly = await stampEvidence({ cwd: repo, sessionId: 's-proxy-folder' } as never, inputs);
    expect(folderOnly.ok && folderOnly.record.consent_ref).toBeFalsy();

    await writeAnswer({ ...owner, project: 'P' }, 'yes');
    const proxy = await stampEvidence({ cwd: repo, sessionId: 's-proxy-consent' } as never, inputs);
    expect(proxy.ok && proxy.record.consent_ref).toMatch(/^[0-9a-f]{16}$/);

    await writeAnswer({ ...owner, project: 'P' }, 'no');
    const refused = await stampEvidence({ cwd: repo, sessionId: 's-proxy-no' } as never, inputs);
    expect(refused.ok && refused.record.consent_ref).toBeFalsy();
  });

  it('an unresolved project (failed proxy lookup) creates no record; the next hook, once the lookup works, stamps the proxy project', async () => {
    mocks.resolveAnalyticsProject.mockResolvedValueOnce({ project: 'epm-cdme', unresolved: true });
    const failed = await stampEvidence({ cwd: '/repo', sessionId: 's-retry' } as never, inputs);
    expect(failed).toEqual({ ok: false, reason: 'unavailable', detail: 'project_unresolved' });

    mocks.resolveAnalyticsProject.mockResolvedValueOnce({ project: 'P', origin: 'proxy' });
    const recovered = await stampEvidence({ cwd: '/repo', sessionId: 's-retry' } as never, inputs);
    expect(recovered.ok && recovered.record).toMatchObject({ project: 'P', po: 'p' });
  });

  it('a cwd-origin project keeps projectSource() and carries no marker', async () => {
    mocks.resolveAnalyticsProject.mockResolvedValue({ project: 'epm-cdme' });
    const stamped = await stampEvidence({ cwd: '/repo', sessionId: 's-cwd' } as never, inputs);
    expect(stamped.ok).toBe(true);
    if (!stamped.ok) return;
    expect(stamped.record).toMatchObject({ project: 'epm-cdme', project_source: 'linked_folder' });
    expect(stamped.record).not.toHaveProperty('po');
  });

  it('a proxy-origin owner-pending result carries the marker in its fields', async () => {
    vi.resetModules();
    vi.doMock('../../hook-credentials.js', () => ({
      resolveHookCredentials: async () => ({ cookies: { session: 'x' }, apiUrl: 'https://analytics.example.com', timestamp: 0 }),
    }));
    const { stampEvidence: stamp } = await import('../stamp.js');
    mocks.resolveAnalyticsProject.mockResolvedValue({ project: 'P', origin: 'proxy' });
    const result = await stamp({ cwd: '/repo', sessionId: 's-pending' } as never, inputs);
    expect(result).toMatchObject({ ok: false, reason: 'no_owner', pending: { fields: { project: 'P', project_source: 'profile', po: 'p' } } });
    vi.doUnmock('../../hook-credentials.js');
  });
});

describe('stampEvidence — a background hook with no usable login holds its batch', () => {
  const stored = {
    project: 'Stored-P',
    environmentUrl: 'https://codemie.example.com/code-assistant-api',
    owner: 'dev@example.com',
    loginUrl: 'https://codemie.example.com',
    savedAt: 1,
  };
  const background = { project: stored.project, environmentUrl: stored.environmentUrl, owner: stored.owner, source: 'background' as const };
  const readStored = vi.fn();
  const readRecord = vi.fn();

  async function loadStamp(): Promise<typeof import('../stamp.js')> {
    vi.resetModules();
    vi.doMock('../../hook-credentials.js', () => ({ resolveHookCredentials: async () => null }));
    vi.doMock('@/cli/commands/shared/analytics-collection/stored-destination.js', () => ({ readStoredDestination: readStored }));
    vi.doMock('@/cli/commands/proxy/daemon-manager.js', () => ({ readConnectionRecord: readRecord }));
    return import('../stamp.js');
  }

  beforeEach(() => {
    saved = process.env.CODEMIE_HOME;
    home = mkdtempSync(join(tmpdir(), 'stamp-hold-'));
    process.env.CODEMIE_HOME = home;
    mocks.loadHookConfig.mockResolvedValue({ config: { name: 'repo-profile', codeMieProject: 'epm-cdme' }, configDir: '/repo' });
    mocks.resolveAnalyticsProject.mockResolvedValue({ project: 'Stored-P', origin: 'proxy' });
    readStored.mockReset().mockResolvedValue({ kind: 'stored', value: stored });
    readRecord.mockReset().mockResolvedValue({ version: 1, profile: 'work', updatedAt: 'x' });
  });

  afterEach(() => {
    vi.doUnmock('../../hook-credentials.js');
    vi.doUnmock('@/cli/commands/shared/analytics-collection/stored-destination.js');
    vi.doUnmock('@/cli/commands/proxy/daemon-manager.js');
    if (saved === undefined) delete process.env.CODEMIE_HOME;
    else process.env.CODEMIE_HOME = saved;
    rmSync(home, { recursive: true, force: true });
  });

  it('a stored background destination with no usable login returns the pending hold bound to its destination (AC1)', async () => {
    const { stampEvidence: stamp } = await loadStamp();
    const { spoolSegment } = await import('@/cli/commands/shared/analytics-collection/destination.js');
    const { apiIdentity } = await import('../api-identity.js');
    const result = await stamp({ cwd: '/repo', sessionId: 's-bg-hold', destination: background } as never, inputs);
    expect(result).toMatchObject({
      ok: false,
      reason: 'no_credentials',
      pending: { fp: spoolSegment(background), fields: { session_id: 's-bg-hold', project: 'Stored-P', api_identity: apiIdentity(stored.environmentUrl) } },
    });
  });

  it('with neither a connection record nor a stored destination, the batch is held too (AC18)', async () => {
    readStored.mockResolvedValue({ kind: 'none' });
    readRecord.mockResolvedValue(null);
    const { stampEvidence: stamp } = await loadStamp();
    const { NO_DESTINATION_HOLD } = await import('@/cli/commands/shared/analytics-collection/destination.js');
    const result = await stamp({ cwd: '/repo', sessionId: 's-none-hold', destination: null } as never, inputs);
    expect(result).toMatchObject({ ok: false, reason: 'no_credentials', pending: { fp: NO_DESTINATION_HOLD, fields: { session_id: 's-none-hold' } } });
  });

  it('with a connection record and none stored, a login-less hook is as before the upgrade: not held', async () => {
    readStored.mockResolvedValue({ kind: 'none' });
    const { stampEvidence: stamp } = await loadStamp();
    const recorded = { ...background, environmentUrl: '', owner: '' };
    expect(await stamp({ cwd: '/repo', sessionId: 's-rec', destination: recorded } as never, inputs)).toEqual({ ok: false, reason: 'no_credentials' });
    const resolvedFromRecord = { ...background, environmentUrl: 'https://profile.example.com/api', owner: 'p@example.com' };
    expect(await stamp({ cwd: '/repo', sessionId: 's-rec2', destination: resolvedFromRecord } as never, inputs)).toEqual({ ok: false, reason: 'no_credentials' });
  });

  it('AC2 home (connection record, no stored destination): a login-less batch gets no hold, resolved or not', async () => {
    readStored.mockResolvedValue({ kind: 'none' });
    const { stampEvidence: stamp } = await loadStamp();
    const fromRecord = { project: 'Recorded-P', environmentUrl: 'https://recorded.example.com/api', owner: 'owner@example.com', source: 'background' as const };
    expect(await stamp({ cwd: '/repo', sessionId: 's-ac2', destination: fromRecord } as never, inputs)).toEqual({ ok: false, reason: 'no_credentials' });
    // A failed recorded-profile lookup (no destination resolved) is not held either.
    expect(await stamp({ cwd: '/repo', sessionId: 's-ac2-null', destination: null } as never, inputs)).toEqual({ ok: false, reason: 'no_credentials' });
  });

  it('a session-proxy destination is held for its own destination, whatever is stored (AC13)', async () => {
    const { stampEvidence: stamp } = await loadStamp();
    const { spoolSegment } = await import('@/cli/commands/shared/analytics-collection/destination.js');
    const sessionProxy = { project: 'L', environmentUrl: 'https://env.example.com/code-assistant-api', owner: 'sp@example.com', source: 'session-proxy' as const };
    const result = await stamp({ cwd: '/repo', sessionId: 's-sp', destination: sessionProxy } as never, inputs);
    expect(result).toMatchObject({ ok: false, reason: 'no_credentials', pending: { fp: spoolSegment(sessionProxy) } });
    expect(readStored).not.toHaveBeenCalled();
  });
});

describe('stampEvidence — the ingest identity (no login)', () => {
  const INGEST_URL = 'https://ingest.example.com/api';

  beforeEach(() => {
    saved = process.env.CODEMIE_HOME;
    home = mkdtempSync(join(tmpdir(), 'stamp-ingest-'));
    process.env.CODEMIE_HOME = home;
    mocks.loadHookConfig.mockResolvedValue(undefined);
    mocks.resolveAnalyticsProject.mockResolvedValue({ project: 'sandbox-proj', origin: 'proxy' });
    mocks.resolveHookCredentials.mockClear();
  });

  afterEach(() => {
    if (saved === undefined) delete process.env.CODEMIE_HOME;
    else process.env.CODEMIE_HOME = saved;
    rmSync(home, { recursive: true, force: true });
  });

  it('stamps with the ingest identity: keyed by the receiver owner, never resolving credentials', async () => {
    const { apiIdentity, RECEIVER_OWNER_HASH } = await import('../api-identity.js');
    const { recordKey, readRecord } = await import('../record-store.js');
    const ingestIdentity = { api_identity: apiIdentity(INGEST_URL), owner_hash: RECEIVER_OWNER_HASH };
    const stamped = await stampEvidence({ cwd: '/repo', sessionId: 's-ingest' } as never, { ...inputs, ingestIdentity });
    expect(stamped.ok).toBe(true);
    if (!stamped.ok) return;
    expect(stamped.record).toMatchObject({ project: 'sandbox-proj', po: 'p', api_identity: ingestIdentity.api_identity, owner_hash: RECEIVER_OWNER_HASH });
    expect(mocks.resolveHookCredentials).not.toHaveBeenCalled();
    const found = await readRecord(recordKey(ingestIdentity.api_identity, RECEIVER_OWNER_HASH, 's-ingest'));
    expect(found).toMatchObject({ kind: 'existing' });
  });
});
