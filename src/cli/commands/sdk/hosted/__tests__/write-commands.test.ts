import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const svc = vi.hoisted(() => ({
  capabilities: vi.fn(),
  listApplications: vi.fn(),
  getApplication: vi.fn(),
  listVersions: vi.fn(),
  activate: vi.fn(),
  updateApplication: vi.fn(),
  deleteApplication: vi.fn(),
  cancelVersion: vi.fn(),
}));
const users = vi.hoisted(() => ({ aboutMe: vi.fn() }));
const handleHostedError = vi.hoisted(() =>
  vi.fn((): never => {
    throw new Error('hosted-error-handled');
  }),
);

vi.mock('@/cli/commands/sdk/utils/cli-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/cli/commands/sdk/utils/cli-utils.js')>();
  return { ...actual, getSdkClient: vi.fn(async () => ({ hostedApplications: svc, users })) };
});
vi.mock('../errors.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../errors.js')>()), handleHostedError }));
vi.mock('ora', () => ({
  default: () => ({ start() { return this; }, stop() { return this; }, succeed() { return this; }, fail() { return this; } }),
}));

const { createHostedAppsSubcommand } = await import('../../hosted-apps.js');
const { MANAGERS_ONLY } = await import('../../services/hosted-apps.js');
const { NotManagerError } = await import('codemie-sdk');
const { listOpenUploads } = await import('../../services/hosted-apps.js');

async function run(args: string[]): Promise<{ stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const l = vi.spyOn(console, 'log').mockImplementation((...a) => void out.push(a.join(' ')));
  const e = vi.spyOn(console, 'error').mockImplementation((...a) => void err.push(a.join(' ')));
  try {
    await createHostedAppsSubcommand().parseAsync(args, { from: 'user' });
  } finally {
    l.mockRestore();
    e.mockRestore();
  }
  return { stdout: out.join('\n'), stderr: err.join('\n') };
}

describe('hosted-apps write commands', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.exitCode = undefined;
    svc.capabilities.mockResolvedValue({ create: true, view: true, launch_policy: { ui_origins: ['https://ui.test'] }, limits: {} });
    svc.activate.mockResolvedValue({ id: 'app-1' });
    svc.updateApplication.mockResolvedValue({ id: 'app-1', etag: 'W/"8"' });
    svc.deleteApplication.mockResolvedValue({});
    svc.cancelVersion.mockResolvedValue({});
    svc.listApplications.mockResolvedValue({ items: [{ id: 'app-1' }], next_cursor: null });
    svc.listVersions.mockResolvedValue({
      items: [
        { id: 'v1', validation_state: 'uploading', created_at: '2026-01-01T00:00:00Z' },
        { id: 'v2', validation_state: 'uploading', created_at: '2026-01-02T00:00:00Z' },
        { id: 'v3', validation_state: 'accepted' },
      ],
      next_cursor: null,
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  it('activate prints the link', async () => {
    const { stdout } = await run(['activate', 'app-1', 'v1']);
    expect(svc.activate).toHaveBeenCalledWith('app-1', { version_id: 'v1' });
    expect(stdout).toContain('Open it at: https://ui.test/apps/app-1/view');
  });

  it('activate prints no link when the platform gives no origin', async () => {
    svc.capabilities.mockResolvedValue({ create: true, view: true, launch_policy: null, limits: {} });
    const { stdout } = await run(['activate', 'app-1', 'v1']);
    expect(stdout).not.toContain('Open it at');
  });

  it('activate reports the activation when only the link lookup fails', async () => {
    svc.capabilities.mockRejectedValue(new Error('capabilities down'));
    const { stdout } = await run(['activate', 'app-1', 'v1', '--json']);
    expect(handleHostedError).not.toHaveBeenCalled();
    expect(JSON.parse(stdout)).toEqual({ app_id: 'app-1', version_id: 'v1', activated: true, link: null });
  });

  it('update passes the etag verbatim', async () => {
    await run(['update', 'app-1', '--name', 'n', '--etag', '"app:app-1:7"']);
    expect(svc.updateApplication).toHaveBeenCalledWith('app-1', { name: 'n' }, { if_match: '"app:app-1:7"' });
  });

  it('update without --etag passes no if_match', async () => {
    await run(['update', 'app-1', '--name', 'n', '--description', 'd']);
    const [, changes, options] = svc.updateApplication.mock.calls[0];
    expect(changes).toEqual({ name: 'n', description: 'd' });
    expect(options).not.toHaveProperty('if_match');
  });

  it('a stale etag goes through handleHostedError with the app id', async () => {
    const { RevisionConflictError } = await import('codemie-sdk');
    svc.updateApplication.mockRejectedValue(new (RevisionConflictError as new (m: string) => Error)('stale'));
    await expect(run(['update', 'app-1', '--name', 'n', '--etag', 'x'])).rejects.toThrow('hosted-error-handled');
    expect(handleHostedError).toHaveBeenCalledWith(expect.any(Error), 'update hosted app', { appId: 'app-1' }, false);
  });

  it('delete calls deleteApplication', async () => {
    await run(['delete', 'app-1']);
    expect(svc.deleteApplication).toHaveBeenCalledWith('app-1');
  });

  it('cancel calls cancelVersion', async () => {
    await run(['cancel', 'app-1', 'v1']);
    expect(svc.cancelVersion).toHaveBeenCalledWith('app-1', 'v1');
  });

  it('uploads lists open uploads of the own apps', async () => {
    const { stdout } = await run(['uploads', '--json']);
    expect(svc.listApplications).toHaveBeenCalledWith({ scope: 'mine', limit: 100 });
    expect(JSON.parse(stdout).uploads).toEqual([
      { app_id: 'app-1', version_id: 'v1', created_at: '2026-01-01T00:00:00Z' },
      { app_id: 'app-1', version_id: 'v2', created_at: '2026-01-02T00:00:00Z' },
    ]);
  });

  describe('an open upload behind a newer version that is not uploading', () => {
    beforeEach(() => {
      // As the platform does: the version_state filter looks at an app's newest version only.
      svc.listApplications.mockImplementation(async (params: { version_state?: string }) => ({
        items: params.version_state === 'uploading' ? [] : [{ id: 'app-1' }],
        next_cursor: null,
      }));
      svc.listVersions.mockResolvedValue({
        items: [
          { id: 'v-new', validation_state: 'accepted', created_at: '2026-01-02T00:00:00Z' },
          { id: 'v-old', validation_state: 'uploading', created_at: '2026-01-01T00:00:00Z' },
        ],
        next_cursor: null,
      });
    });

    it('is listed by uploads without --app', async () => {
      const { stdout } = await run(['uploads', '--json']);
      expect(JSON.parse(stdout).uploads).toEqual([
        { app_id: 'app-1', version_id: 'v-old', created_at: '2026-01-01T00:00:00Z' },
      ]);
    });

    it('is canceled by uploads --cancel', async () => {
      const { stdout } = await run(['uploads', '--cancel', 'v-old', '--json']);
      expect(svc.cancelVersion).toHaveBeenCalledWith('app-1', 'v-old');
      expect(JSON.parse(stdout)).toEqual({ canceled: ['v-old'], unknown: [], failed: [] });
      expect(process.exitCode).toBeUndefined();
    });
  });

  it('reads the versions of a few apps at a time, keeping the app order', async () => {
    const ids = Array.from({ length: 10 }, (_, i) => `app-${i}`);
    svc.listApplications.mockResolvedValue({ items: ids.map((id) => ({ id })), next_cursor: null });
    let inFlight = 0;
    let most = 0;
    svc.listVersions.mockImplementation(async (appId: string) => {
      inFlight += 1;
      most = Math.max(most, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return { items: [{ id: `${appId}-v`, validation_state: 'uploading' }], next_cursor: null };
    });

    const res = await listOpenUploads({ hostedApplications: svc } as never);

    expect(res.map((u) => u.app_id)).toEqual(ids);
    expect(most).toBeGreaterThan(1);
    expect(most).toBeLessThanOrEqual(4);
  });

  it('uploads --app skips the app list', async () => {
    await run(['uploads', '--app', 'app-9', '--json']);
    expect(svc.listApplications).not.toHaveBeenCalled();
    expect(svc.listVersions).toHaveBeenCalledWith('app-9', undefined);
  });

  it('uploads --cancel cancels found ids and names unknown ones', async () => {
    const { stdout, stderr } = await run(['uploads', '--cancel', 'v1', 'v2', 'nope', '--json']);
    expect(svc.cancelVersion).toHaveBeenCalledWith('app-1', 'v1');
    expect(svc.cancelVersion).toHaveBeenCalledWith('app-1', 'v2');
    expect(svc.cancelVersion).toHaveBeenCalledTimes(2);
    expect(stderr).toContain('nope');
    expect(JSON.parse(stdout)).toEqual({ canceled: ['v1', 'v2'], unknown: ['nope'], failed: [] });
    expect(process.exitCode).toBe(1);
  });

  it('uploads --cancel names a refused cancel as a single cancel would', async () => {
    svc.cancelVersion.mockRejectedValueOnce(new NotManagerError('gone')).mockResolvedValueOnce({});

    const { stdout } = await run(['uploads', '--cancel', 'v1', 'v2', '--json']);

    expect(JSON.parse(stdout)).toEqual({ canceled: ['v2'], unknown: [], failed: [{ version_id: 'v1', error: MANAGERS_ONLY }] });
    expect(process.exitCode).toBe(1);
  });

  it('passes --json to the error handler, so a failed write still ends in one document', async () => {
    svc.deleteApplication.mockRejectedValueOnce(new Error('boom'));

    await expect(run(['delete', 'app-1', '--json'])).rejects.toThrow('hosted-error-handled');

    expect(handleHostedError.mock.calls[0][3]).toBe(true);
  });

  it('listOpenUploads pages through apps and versions', async () => {
    svc.listApplications
      .mockResolvedValueOnce({ items: [{ id: 'a' }], next_cursor: 'c' })
      .mockResolvedValueOnce({ items: [{ id: 'b' }], next_cursor: null });
    svc.listVersions.mockResolvedValue({ items: [{ id: 'x', validation_state: 'uploading' }], next_cursor: null });
    const res = await listOpenUploads({ hostedApplications: svc } as never);
    expect(svc.listApplications).toHaveBeenLastCalledWith({ scope: 'mine', limit: 100, cursor: 'c' });
    expect(res.map((u) => u.app_id)).toEqual(['a', 'b']);
  });

  describe('upload limit refusal context', () => {
    const limit = Object.assign(new Error('limit'), { code: 'UPLOAD_CONCURRENCY_LIMIT' });

    it('says the caller did not create the app', async () => {
      svc.cancelVersion.mockRejectedValue(limit);
      svc.getApplication.mockResolvedValue({ id: 'app-1', created_by: { id: 'other' } });
      users.aboutMe.mockResolvedValue({ user_id: 'me' });
      await expect(run(['cancel', 'app-1', 'v1'])).rejects.toThrow('hosted-error-handled');
      expect(handleHostedError).toHaveBeenCalledWith(limit, expect.any(String), { appId: 'app-1', callerCreatedApp: false }, false);
    });

    it('says the caller created the app', async () => {
      svc.cancelVersion.mockRejectedValue(limit);
      svc.getApplication.mockResolvedValue({ id: 'app-1', created_by: { id: 'me' } });
      users.aboutMe.mockResolvedValue({ user_id: 'me' });
      await expect(run(['cancel', 'app-1', 'v1'])).rejects.toThrow('hosted-error-handled');
      expect(handleHostedError).toHaveBeenCalledWith(limit, expect.any(String), { appId: 'app-1', callerCreatedApp: true }, false);
    });

    it('leaves it undefined when a lookup fails', async () => {
      svc.cancelVersion.mockRejectedValue(limit);
      svc.getApplication.mockRejectedValue(new Error('x'));
      users.aboutMe.mockResolvedValue({ user_id: 'me' });
      await expect(run(['cancel', 'app-1', 'v1'])).rejects.toThrow('hosted-error-handled');
      expect(handleHostedError).toHaveBeenCalledWith(limit, expect.any(String), { appId: 'app-1' }, false);
    });
  });
});
