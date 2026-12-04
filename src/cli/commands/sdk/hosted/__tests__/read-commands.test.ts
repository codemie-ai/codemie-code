import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const svc = vi.hoisted(() => ({
  capabilities: vi.fn(),
  listApplications: vi.fn(),
  getApplication: vi.fn(),
  listVersions: vi.fn(),
  getVersionValidation: vi.fn(),
}));
const handleHostedError = vi.hoisted(() =>
  vi.fn((): never => {
    throw new Error('hosted-error-handled');
  }),
);

vi.mock('@/cli/commands/sdk/utils/cli-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/cli/commands/sdk/utils/cli-utils.js')>();
  return { ...actual, getSdkClient: vi.fn(async () => ({ hostedApplications: svc })) };
});
vi.mock('../errors.js', () => ({ handleHostedError }));
vi.mock('ora', () => ({
  default: () => ({ start() { return this; }, stop() { return this; }, succeed() { return this; }, fail() { return this; } }),
}));

const { createHostedAppsSubcommand } = await import('../../hosted-apps.js');
const { appLink } = await import('../../services/hosted-apps.js');

const app = {
  id: 'app-1',
  name: 'My App',
  project: 'proj',
  created_by: { name: 'Ann' },
  has_active_version: true,
  active_version_id: 'v1',
  etag: 'W/"7"',
  user_abilities: ['read', 'write', 'delete'],
};
const viewerApp = { ...app, user_abilities: ['read'] };

async function run(args: string[]): Promise<unknown> {
  const out: string[] = [];
  const spy = vi.spyOn(console, 'log').mockImplementation((...a) => void out.push(a.join(' ')));
  try {
    await createHostedAppsSubcommand().parseAsync(args, { from: 'user' });
  } finally {
    spy.mockRestore();
  }
  return JSON.parse(out.join('\n'));
}

describe('hosted-apps read commands', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    svc.listApplications.mockResolvedValue({ items: [app], next_cursor: 'c2' });
    svc.getApplication.mockResolvedValue(app);
    svc.listVersions.mockResolvedValue({ items: [{ id: 'v1', validation_state: 'accepted', security_state: 'clean' }] });
    svc.getVersionValidation.mockResolvedValue({ state: 'accepted', errors: [] });
    svc.capabilities.mockResolvedValue({ create: true, view: true, launch_policy: { ui_origins: ['https://ui.test'] }, limits: {} });
  });
  afterEach(() => vi.restoreAllMocks());

  it('list passes every filter and shows rows', async () => {
    const res = (await run([
      'list', '--scope', 'mine', '--search', 'x', '--limit', '5', '--cursor', 'c1', '--sort', 'name_asc',
      '--artifact-kind', 'static_site', '--version-state', 'accepted', '--created-by', 'Ann',
      '--project', 'p1', '--project', 'p2', '--category', 'k1', '--shared', 'private', '--status', 'draft', '--json',
    ])) as { items: Array<Record<string, unknown>>; next_cursor: string };
    expect(svc.listApplications).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: 'mine', q: 'x', limit: 5, cursor: 'c1', sort: 'name_asc', artifact_kind: 'static_site',
        version_state: 'accepted', created_by: 'Ann', project: ['p1', 'p2'], category: ['k1'],
        shared: 'private', status: 'draft',
      }),
    );
    expect(res.items[0]).toEqual(
      expect.objectContaining({ id: 'app-1', name: 'My App', project: 'proj', creator: 'Ann', active_version_id: 'v1', access: 'manage' }),
    );
    expect(res.next_cursor).toBe('c2');
  });

  it('get outputs etag and link', async () => {
    const res = (await run(['get', 'app-1', '--json'])) as Record<string, unknown>;
    expect(res.etag).toBe('W/"7"');
    expect(res.link).toBe('https://ui.test/apps/app-1/view');
    expect(res.versions).toHaveLength(1);
    expect(svc.getVersionValidation).not.toHaveBeenCalled();
  });

  it('get prints the full link on its own line, not cut to a table cell', async () => {
    svc.capabilities.mockResolvedValue({
      create: true,
      view: true,
      launch_policy: { ui_origins: ['https://a-long-ui-origin.example.test'] },
      limits: {},
    });
    svc.getApplication.mockResolvedValue({ ...app, id: '795bc0bc-aea4-46e9-bffd-c0434d39e38d' });
    const out: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => void out.push(a.join(' ')));

    await createHostedAppsSubcommand().parseAsync(['get', '795bc0bc-aea4-46e9-bffd-c0434d39e38d'], { from: 'user' });

    expect(out.join('\n').split('\n')).toContain(
      'Link: https://a-long-ui-origin.example.test/apps/795bc0bc-aea4-46e9-bffd-c0434d39e38d/view',
    );
  });

  it('get has no link without launch_policy', async () => {
    svc.capabilities.mockResolvedValue({ create: true, view: true, launch_policy: null, limits: {} });
    const res = (await run(['get', 'app-1', '--json'])) as Record<string, unknown>;
    expect(res.link ?? null).toBeNull();
  });

  it('get shows the app without a link when the capabilities read fails', async () => {
    svc.capabilities.mockRejectedValue(new Error('capabilities down'));
    const res = (await run(['get', 'app-1', '--json'])) as Record<string, unknown>;
    expect(handleHostedError).not.toHaveBeenCalled();
    expect(res.link).toBeNull();
    expect(res.etag).toBe('W/"7"');
  });

  it('get lists the versions of every page', async () => {
    svc.listVersions
      .mockResolvedValueOnce({ items: [{ id: 'v2', validation_state: 'accepted' }], next_cursor: 'page-2' })
      .mockResolvedValueOnce({ items: [{ id: 'v1', validation_state: 'accepted' }], next_cursor: null });
    const res = (await run(['get', 'app-1', '--json'])) as { versions: Array<{ id: string }> };
    expect(res.versions.map((v) => v.id)).toEqual(['v2', 'v1']);
    expect(svc.listVersions).toHaveBeenNthCalledWith(2, 'app-1', { cursor: 'page-2' });
  });

  it('list marks an app the caller can only view', async () => {
    svc.listApplications.mockResolvedValue({ items: [viewerApp], next_cursor: null });
    const res = (await run(['list', '--scope', 'shared', '--json'])) as { items: Array<Record<string, unknown>> };
    expect(res.items[0]).toEqual(expect.objectContaining({ id: 'app-1', access: 'view' }));
  });

  it('get shows a viewer the app and its link without asking for the managers-only versions', async () => {
    svc.getApplication.mockResolvedValue(viewerApp);
    const res = (await run(['get', 'app-1', '--json'])) as Record<string, unknown>;
    expect(handleHostedError).not.toHaveBeenCalled();
    expect(svc.listVersions).not.toHaveBeenCalled();
    expect(res).toEqual(
      expect.objectContaining({ access: 'view', versions: [], link: 'https://ui.test/apps/app-1/view', etag: 'W/"7"' }),
    );
  });

  it('get tells a viewer in plain text that only managers see versions', async () => {
    svc.getApplication.mockResolvedValue(viewerApp);
    const out: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => void out.push(a.join(' ')));
    await createHostedAppsSubcommand().parseAsync(['get', 'app-1'], { from: 'user' });
    const text = out.join('\n');
    expect(text).toContain('view only');
    expect(text).toContain('Its versions, and any change to it, are for its managers: its creator, an admin of its project or a platform admin.');
  });

  it('get --version by a viewer is refused with who can see version reports', async () => {
    svc.getApplication.mockResolvedValue(viewerApp);
    await expect(run(['get', 'app-1', '--version', 'v1', '--json'])).rejects.toThrow('hosted-error-handled');
    const [error] = handleHostedError.mock.calls[0] as unknown as [Error];
    expect(error.message).toContain('its versions are shown to its managers only: its creator, an admin of its project or a platform admin');
    expect(svc.getVersionValidation).not.toHaveBeenCalled();
  });

  it('get --version adds validation', async () => {
    const res = (await run(['get', 'app-1', '--version', 'v1', '--json'])) as Record<string, unknown>;
    expect(svc.getVersionValidation).toHaveBeenCalledWith('app-1', 'v1', undefined);
    expect(res.validation).toEqual(expect.objectContaining({ state: 'accepted' }));
  });

  it('routes errors through handleHostedError', async () => {
    svc.getApplication.mockRejectedValue(new Error('boom'));
    await expect(run(['get', 'app-1', '--json'])).rejects.toThrow('hosted-error-handled');
    expect(handleHostedError).toHaveBeenCalledWith(expect.any(Error), 'get hosted app', { appId: 'app-1' }, true);
  });

  it('appLink narrows ui_origins safely', () => {
    const caps = (lp: unknown) => ({ create: true, view: true, limits: {}, launch_policy: lp }) as never;
    expect(appLink(caps({ ui_origins: [] }), 'a')).toBeNull();
    expect(appLink(caps({ ui_origins: [''] }), 'a')).toBeNull();
    expect(appLink(caps({ ui_origins: 'x' }), 'a')).toBeNull();
    expect(appLink(caps(undefined), 'a')).toBeNull();
    expect(appLink(caps({ ui_origins: ['https://u'] }), 'a')).toBe('https://u/apps/a/view');
  });
});
