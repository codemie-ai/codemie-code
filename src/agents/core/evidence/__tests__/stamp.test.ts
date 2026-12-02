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
}));

vi.mock('../../hook-credentials.js', async () => {
  const { toSSOAuth } = await import('@/providers/plugins/sso/auth/selection.js');
  return {
    resolveHookCredentials: async () =>
      toSSOAuth(
        {
          type: 'cookie',
          record: {
            cookies: { codemie_access_token: `h.${Buffer.from(JSON.stringify({ email: 'dev@example.com' })).toString('base64url')}.s` },
            apiUrl: 'https://analytics.example.com',
          },
        },
        'https://analytics.example.com',
      ),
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

  it("freezes a folder consent granted for the folder's project when the project is the proxy profile's", async () => {
    const { mkdirSync } = await import('node:fs');
    const { connectFolder } = await import('../consent-store.js');
    const { apiIdentity, ownerHash } = await import('../api-identity.js');
    const repo = join(home, 'repo');
    mkdirSync(repo);
    await connectFolder({ owner_hash: ownerHash('dev@example.com'), api_identity: apiIdentity('https://analytics.example.com'), project: 'epm-cdme' }, repo);

    mocks.resolveAnalyticsProject.mockResolvedValue({ project: 'P', origin: 'proxy' });
    const proxy = await stampEvidence({ cwd: repo, sessionId: 's-proxy-consent' } as never, inputs);
    expect(proxy.ok && proxy.record.consent_ref).toMatch(/^[0-9a-f]{16}$/);

    mocks.resolveAnalyticsProject.mockResolvedValue({ project: 'P' });
    const env = await stampEvidence({ cwd: repo, sessionId: 's-env-consent' } as never, inputs);
    expect(env.ok && env.record.consent_ref).toBeFalsy();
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
