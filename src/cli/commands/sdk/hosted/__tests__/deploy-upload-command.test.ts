import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { HostedAppError, RevisionConflictError } from 'codemie-sdk';
import { ARTIFACT, ExitError, networkFailure, RECEIPT, runDeploy, STARTED, type DeployRun } from './deploy-fixtures.js';

const client = vi.hoisted(() => ({
  hostedApplications: {
    capabilities: vi.fn(),
    createApplication: vi.fn(),
    getApplication: vi.fn(),
    startVersion: vi.fn(),
    uploadArtifact: vi.fn(),
    completeVersion: vi.fn(),
    cancelVersion: vi.fn(),
    waitForValidation: vi.fn(),
  },
}));

vi.mock('@/cli/commands/sdk/utils/cli-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/cli/commands/sdk/utils/cli-utils.js')>();
  return { ...actual, getSdkClient: vi.fn(async () => client) };
});
vi.mock('ora', () => ({
  default: () => ({ start() { return this; }, stop() { return this; }, succeed() { return this; }, fail() { return this; } }),
}));

const { createHostedAppsSubcommand } = await import('../../hosted-apps.js');
const { SIGN_IN_MESSAGE } = await import('@/cli/commands/sdk/utils/cli-utils.js');

describe('deploy upload', () => {
  let dir: string;
  let out: string[];
  let err: string[];

  function run(...args: string[]): Promise<DeployRun> {
    return runDeploy(createHostedAppsSubcommand(), out, err, args);
  }

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'deploy-upload-'));
    await writeFile(path.join(dir, 'page.html'), ARTIFACT);
    out = [];
    err = [];
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    vi.spyOn(console, 'log').mockImplementation((...a) => void out.push(a.join(' ')));
    vi.spyOn(console, 'error').mockImplementation((...a) => void err.push(a.join(' ')));
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new ExitError(code);
    }) as never);
    const h = client.hostedApplications;
    // The start reads the app's etag once, to send it with the start's key.
    h.getApplication.mockReset().mockResolvedValue({ id: 'app-1', etag: '"app:app-1:1"' });
    h.capabilities.mockReset().mockResolvedValue({
      create: true,
      view: true,
      limits: { html_bytes: 1000, zip_bytes: 100000, files: 5, file_bytes: 1000, expanded_bytes: 100000 },
    });
    h.createApplication.mockReset().mockResolvedValue({ id: 'app-1' });
    h.startVersion.mockReset().mockResolvedValue(STARTED);
    h.uploadArtifact.mockReset().mockResolvedValue(RECEIPT);
    h.completeVersion.mockReset().mockResolvedValue({ state: 'queued' });
    h.cancelVersion.mockReset().mockResolvedValue({ state: 'canceled' });
    h.waitForValidation.mockReset().mockResolvedValue({ version: { id: 'v1', validation_state: 'accepted' } });
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  it('waits after the upload is queued and ends with both ids in the --json document and each id as a stderr JSON line', async () => {
    const res = await run('page.html', '--name', 'Report', '--description', 'Q3', '--project', 'proj', '--json');

    expect(res.exit).toBeUndefined();
    expect(client.hostedApplications.waitForValidation.mock.calls[0].slice(0, 2)).toEqual(['app-1', 'v1']);
    const doc = JSON.parse(res.stdout);
    expect(doc).toMatchObject({ status: 'accepted', app_id: 'app-1', version_id: 'v1' });
    const lines = res.stderr.split('\n');
    expect(lines).toContain('{"app_id":"app-1"}');
    expect(lines).toContain('{"version_id":"v1"}');
    expect(client.hostedApplications.createApplication.mock.calls[0][0]).not.toHaveProperty('shared');
  });

  it.each([
    [['--site-root', 'dist', '--entry', 'index.html'], 'dist', 'dist/index.html'],
    [['--site-root', 'dist', '--entry', 'dist/index.html'], 'dist', 'dist/index.html'],
    [['--entry', 'index.html'], undefined, 'index.html'],
    [['--site-root', 'dist/', '--entry', 'index.html'], 'dist', 'dist/index.html'],
    [['--site-root', './dist', '--entry', 'index.html'], 'dist', 'dist/index.html'],
    [['--site-root', '.', '--entry', 'index.html'], undefined, 'index.html'],
    [['--site-root', '', '--entry', 'index.html'], undefined, 'index.html'],
  ])('sends the start hints of %j with the entry as the path from the upload root', async (args, root, entry) => {
    const res = await run('page.html', '--app', 'app-1', ...args, '--json');

    expect(res.exit).toBeUndefined();
    expect(client.hostedApplications.startVersion.mock.calls[0][1]).toMatchObject({
      site_root_hint: root,
      entrypoint_hint: entry,
    });
  });

  it('exits 1 with the sign-in message, the version id and the cancel command when complete and cancel get 401', async () => {
    client.hostedApplications.completeVersion.mockRejectedValue(new HostedAppError('Unauthorized', { statusCode: 401 }));
    client.hostedApplications.cancelVersion.mockRejectedValue(new HostedAppError('Unauthorized', { statusCode: 401 }));

    const res = await run('page.html', '--app', 'app-1', '--json');

    expect(res.exit).toBe(1);
    expect(res.stderr).toContain(SIGN_IN_MESSAGE);
    expect(res.stderr).toContain('v1');
    expect(res.stderr).toContain('hosted-apps cancel app-1 v1');
    expect(JSON.parse(res.stdout)).toMatchObject({ status: 'failed', app_id: 'app-1', version_id: 'v1', canceled: false });
  });

  it('prints no idempotency key when complete fails twice on the network', async () => {
    const keys: string[] = [];
    client.hostedApplications.completeVersion.mockImplementation(
      async (_a: string, _v: string, _b: unknown, options: { idempotency_key: string }) => {
        keys.push(options.idempotency_key);
        throw networkFailure(options.idempotency_key);
      },
    );

    const res = await run('page.html', '--app', 'app-1', '--json');

    expect(res.exit).toBe(1);
    expect(keys).toHaveLength(2);
    expect(JSON.parse(res.stdout)).toMatchObject({ status: 'failed', app_id: 'app-1', version_id: 'v1', canceled: true });
    for (const key of keys) expect(res.stdout + res.stderr).not.toContain(key);
  });

  it('on a second signal prints the version id and the cancel command and exits 130', async () => {
    const h = client.hostedApplications;
    h.uploadArtifact.mockImplementation(
      (_a: string, _v: string, body: Readable) =>
        new Promise((_resolve, reject) => body.on('close', () => reject(new Error('torn down')))),
    );
    h.cancelVersion.mockImplementation(() => new Promise(() => undefined));
    const running = run('page.html', '--app', 'app-1');

    await vi.waitFor(() => expect(h.uploadArtifact).toHaveBeenCalled());
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    process.emit('SIGINT');
    await vi.waitFor(() => expect(h.cancelVersion).toHaveBeenCalledTimes(1));
    expect(() => process.emit('SIGINT')).toThrow(ExitError);
    expect((process.exit as unknown as ReturnType<typeof vi.fn>).mock.calls.at(-1)).toEqual([130]);
    expect(err.join('\n')).toContain('v1');
    expect(err.join('\n')).toContain('hosted-apps cancel app-1 v1');

    await vi.advanceTimersByTimeAsync(10_000);
    await running;
    vi.useRealTimers();
  });

  it('on a second signal while a refused cancel waits to retry, exits 130 at once with the cancel command', async () => {
    const h = client.hostedApplications;
    h.uploadArtifact.mockImplementation(
      (_a: string, _v: string, body: Readable) =>
        new Promise((_resolve, reject) => body.on('close', () => reject(new Error('torn down')))),
    );
    h.cancelVersion.mockRejectedValue(new RevisionConflictError('The version changed', { statusCode: 412, code: 'REVISION_CONFLICT' }));
    const running = run('page.html', '--app', 'app-1', '--json');

    await vi.waitFor(() => expect(h.uploadArtifact).toHaveBeenCalled());
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    process.emit('SIGINT');
    await vi.advanceTimersByTimeAsync(300);
    expect(h.cancelVersion).toHaveBeenCalledTimes(2);
    expect(() => process.emit('SIGINT')).toThrow(ExitError);
    expect((process.exit as unknown as ReturnType<typeof vi.fn>).mock.calls.at(-1)).toEqual([130]);
    expect(err.join('\n')).toContain('hosted-apps cancel app-1 v1');
    expect(JSON.parse(out.join('\n'))).toMatchObject({ status: 'interrupted', app_id: 'app-1', version_id: 'v1', canceled: false });

    await vi.advanceTimersByTimeAsync(10_000);
    await running;
    vi.useRealTimers();
  });
});
