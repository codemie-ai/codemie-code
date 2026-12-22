import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { HostedAppError, ValidationTimeoutError } from 'codemie-sdk';
import { ExitError, report, runDeploy, SETTLED, type DeployRun } from './deploy-fixtures.js';

const client = vi.hoisted(() => ({
  hostedApplications: {
    capabilities: vi.fn(),
    createApplication: vi.fn(),
    getApplication: vi.fn(),
    getVersion: vi.fn(),
    startVersion: vi.fn(),
    uploadArtifact: vi.fn(),
    completeVersion: vi.fn(),
    cancelVersion: vi.fn(),
    waitForValidation: vi.fn(),
    getVersionValidation: vi.fn(),
    configureVersion: vi.fn(),
    activate: vi.fn(),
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

const GET_CMD = 'hosted-apps get app-1 --version v1';
const ACTIVATE_CMD = 'hosted-apps activate app-1 v1';
const LINK = 'https://ui.example/apps/app-1/view';
const LIMITS = { html_bytes: 1000, zip_bytes: 100000, files: 5, file_bytes: 1000, expanded_bytes: 100000 };

describe('deploy ending', () => {
  let dir: string;
  let out: string[];
  let err: string[];
  const h = client.hostedApplications;

  /**
   * Let real I/O finish: poll with setImmediate and bound the wait by performance.now, both of which the
   * fake timers leave alone. A slow machine needs more polls than a fast one, so the bound is real time,
   * and a condition still false at it fails the test: moving the fake clock before the deploy reaches the
   * awaited step would strand the deploy on a timer that never fires.
   */
  async function until(condition: () => boolean): Promise<void> {
    const stopAt = performance.now() + 10_000;
    while (!condition()) {
      if (performance.now() > stopAt) throw new Error('The condition did not hold within 10 s');
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  function run(...args: string[]): Promise<DeployRun> {
    return runDeploy(createHostedAppsSubcommand(), out, err, args);
  }

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'deploy-ending-'));
    await writeFile(path.join(dir, 'page.html'), '<p>hello</p>');
    out = [];
    err = [];
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    vi.spyOn(console, 'log').mockImplementation((...a) => void out.push(a.join(' ')));
    vi.spyOn(console, 'error').mockImplementation((...a) => void err.push(a.join(' ')));
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new ExitError(code);
    }) as never);
    // The start reads the app's etag once, to send it with the start's key.
    h.getApplication.mockReset().mockResolvedValue({ id: 'app-1', etag: '"app:app-1:1"' });
    // A configuration without --spa or --no-spa keeps the routing the version was uploaded with.
    h.getVersion.mockReset().mockResolvedValue({ id: 'v1', requested_configuration: { routing_mode: 'static' } });
    h.capabilities.mockReset().mockResolvedValue({
      create: true,
      view: true,
      limits: LIMITS,
      launch_policy: { ui_origins: ['https://ui.example/'] },
    });
    h.createApplication.mockReset().mockResolvedValue({ id: 'app-1' });
    h.startVersion.mockReset().mockResolvedValue({
      version_id: 'v1',
      sequence: 1,
      upload_id: 'up-1',
      generation: 1,
      upload_etag: 'ue',
      version_etag: 've',
      app_etag: 'ae',
      limits: {},
    });
    h.uploadArtifact.mockReset().mockResolvedValue({ upload_id: 'up-1', generation: 1, state: 'stored', received_bytes: 12, sha256: 'x', upload_etag: 'ue', version_etag: 've2' });
    h.completeVersion.mockReset().mockResolvedValue({ state: 'queued' });
    h.cancelVersion.mockReset().mockResolvedValue({ state: 'canceled' });
    h.waitForValidation.mockReset().mockImplementation(async () => SETTLED.accepted());
    h.getVersionValidation.mockReset().mockResolvedValue(
      report({ state: 'awaiting_configuration', candidate_manifest_digest: 'abc123', configuration_revision: 4 }),
    );
    h.configureVersion.mockReset().mockResolvedValue({ state: 'queued' });
    h.activate.mockReset().mockResolvedValue({ id: 'app-1' });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  it('uploads, waits, activates with --activate and prints the link', async () => {
    const res = await run('page.html', '--app', 'app-1', '--activate');

    expect(res.exit).toBeUndefined();
    expect(h.waitForValidation.mock.calls[0].slice(0, 2)).toEqual(['app-1', 'v1']);
    expect(h.activate).toHaveBeenCalledTimes(1);
    expect(h.activate.mock.calls[0].slice(0, 2)).toEqual(['app-1', { version_id: 'v1' }]);
    expect(res.stdout).toContain(LINK);
    expect(h.capabilities).toHaveBeenCalledTimes(1);
    expect(h.cancelVersion).not.toHaveBeenCalled();
  });

  it('never activates without --activate, and prints the activate command and the app link', async () => {
    const res = await run('page.html', '--app', 'app-1');

    expect(res.exit).toBeUndefined();
    expect(h.activate).not.toHaveBeenCalled();
    expect(res.stdout + res.stderr).toContain(ACTIVATE_CMD);
    expect(res.stdout).toContain(LINK);
    expect(res.stdout).toMatch(/not live/);
  });

  it('returns the app link in the --json document of a version that is not live', async () => {
    const res = await run('page.html', '--app', 'app-1', '--json');

    expect(JSON.parse(res.stdout)).toMatchObject({ status: 'accepted', activated: false, link: LINK });
  });

  it('names the warnings of an accepted version on stderr and in the --json document', async () => {
    const line = 'img/logo.png is not in the upload (MISSING_LOCAL_RESOURCE)';
    h.getVersionValidation.mockResolvedValue(
      report({ state: 'accepted', warnings: [{ code: 'MISSING_LOCAL_RESOURCE', message: 'img/logo.png is not in the upload' }] }),
    );

    const res = await run('page.html', '--app', 'app-1', '--json');

    expect(res.exit).toBeUndefined();
    expect(res.stderr).toContain(`Warning from the checks: ${line}`);
    expect(JSON.parse(res.stdout)).toMatchObject({ status: 'accepted', activated: false, warnings: [line] });
  });

  it('returns the app link in the --json document of a failed version', async () => {
    h.waitForValidation.mockImplementation(async () => SETTLED.failed());

    const res = await run('page.html', '--app', 'app-1', '--json');

    expect(res.exit).toBe(1);
    expect(JSON.parse(res.stdout)).toMatchObject({ status: 'failed', app_id: 'app-1', version_id: 'v1', link: LINK });
  });

  it('prints no link when the platform publishes no UI origin', async () => {
    h.capabilities.mockResolvedValue({ create: true, view: true, limits: LIMITS });

    const res = await run('page.html', '--app', 'app-1', '--activate', '--json');

    expect(res.exit).toBeUndefined();
    expect(h.activate).toHaveBeenCalledTimes(1);
    expect(JSON.parse(res.stdout)).toMatchObject({ status: 'accepted', activated: true, link: null });
    expect(res.stdout + res.stderr).not.toContain('/apps/app-1/view');
  });

  it('exits 1 with an error document and the activate command when activation is refused', async () => {
    h.activate.mockRejectedValue(new HostedAppError('Forbidden', { statusCode: 403 }));

    const res = await run('page.html', '--app', 'app-1', '--activate', '--json');

    expect(res.exit).toBe(1);
    expect(JSON.parse(res.stdout)).toMatchObject({ status: 'error', app_id: 'app-1', version_id: 'v1' });
    expect(res.stderr).toContain(ACTIVATE_CMD);
    expect(res.stdout).not.toMatch(/"activated": true/);
  });

  it.each(['failed', 'rejected'])('exits 1 on a %s version with the reasons and no activate call', async (state) => {
    h.waitForValidation.mockImplementation(async () => SETTLED[state]());

    const res = await run('--app', 'app-1', '--version', 'v1', '--activate');

    expect(res.exit).toBe(1);
    expect(res.stderr).toContain(state === 'failed' ? 'The archive could not be read' : 'The upload holds a blocked file');
    expect(res.stderr).toContain(GET_CMD);
    expect(h.activate).not.toHaveBeenCalled();
  });

  it('exits 1 on a canceled version with both ids and no activate call', async () => {
    h.waitForValidation.mockImplementation(async () => SETTLED.canceled());

    const res = await run('--app', 'app-1', '--version', 'v1', '--activate');

    expect(res.exit).toBe(1);
    expect(res.stderr).toMatch(/canceled/);
    expect(res.stderr).toContain('app-1');
    expect(res.stderr).toContain('v1');
    expect(h.activate).not.toHaveBeenCalled();
  });

  it('exits 1 on a version awaiting configuration, listing roots, entries and the configure command', async () => {
    h.waitForValidation.mockImplementation(async () => SETTLED.awaiting_configuration());

    const res = await run('--app', 'app-1', '--version', 'v1');

    expect(res.exit).toBe(1);
    expect(res.stderr).toContain('dist, site');
    expect(res.stderr).toContain('index.html, home.html');
    expect(res.stderr).toContain('hosted-apps deploy --app app-1 --version v1 --site-root');
  });

  it('exits 1 on a timeout and prints the get and activate commands', async () => {
    h.waitForValidation.mockRejectedValue(new ValidationTimeoutError('Validation of version v1 did not settle in 30s'));

    const res = await run('--app', 'app-1', '--version', 'v1', '--timeout', '30', '--activate');

    expect(res.exit).toBe(1);
    expect(h.waitForValidation.mock.calls[0].slice(0, 3)).toEqual(['app-1', 'v1', { timeout: 30 }]);
    expect(res.stderr).toContain(GET_CMD);
    expect(res.stderr).toContain(ACTIVATE_CMD);
    expect(h.activate).not.toHaveBeenCalled();
  });

  it('bounds complete retries and the validation wait by one --timeout', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      const busy = () => new HostedAppError('Busy', { statusCode: 429, code: 'VALIDATION_CONCURRENCY_LIMIT' });
      h.completeVersion.mockRejectedValueOnce(busy()).mockRejectedValueOnce(busy());
      h.waitForValidation.mockImplementation(
        (_app: string, _version: string, options?: { timeout?: number }) =>
          new Promise((_resolve, reject) => {
            setTimeout(() => reject(new ValidationTimeoutError('did not settle')), (options?.timeout ?? 0) * 1000);
          }),
      );
      const started = Date.now();

      const pending = run('page.html', '--app', 'app-1', '--timeout', '12');
      await until(() => h.completeVersion.mock.calls.length === 1);
      await vi.advanceTimersByTimeAsync(10_000);
      await until(() => h.waitForValidation.mock.calls.length === 1);

      expect(h.completeVersion).toHaveBeenCalledTimes(3);
      expect(h.waitForValidation.mock.calls[0].slice(0, 3)).toEqual(['app-1', 'v1', { timeout: 2 }]);

      await vi.advanceTimersByTimeAsync(2_000);
      const res = await pending;

      expect(res.exit).toBe(1);
      expect(Date.now() - started).toBe(12_000);
      expect(res.stderr).toContain(GET_CMD);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports the timeout outcome, not a cancel, when complete succeeds with no time left', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      const busy = () => new HostedAppError('Busy', { statusCode: 429, code: 'VALIDATION_CONCURRENCY_LIMIT' });
      h.completeVersion.mockImplementationOnce(async () => {
        throw busy();
      });
      h.completeVersion.mockImplementationOnce(async () => {
        vi.setSystemTime(Date.now() + 6_000);
        return { state: 'queued' };
      });
      const pending = run('page.html', '--app', 'app-1', '--timeout', '5');
      await until(() => h.completeVersion.mock.calls.length === 1);
      await vi.advanceTimersByTimeAsync(5_000);
      const res = await pending;

      expect(res.exit).toBe(1);
      expect(h.waitForValidation).not.toHaveBeenCalled();
      expect(h.cancelVersion).not.toHaveBeenCalled();
      expect(res.stderr).toContain(GET_CMD);
      expect(res.stderr).toContain(ACTIVATE_CMD);
    } finally {
      vi.useRealTimers();
    }
  });

  it('exits 130 on a signal during the wait with the same commands and no cancel', async () => {
    h.waitForValidation.mockImplementation(() => new Promise(() => undefined));
    const running = run('page.html', '--app', 'app-1', '--activate', '--json');

    await vi.waitFor(() => expect(h.waitForValidation).toHaveBeenCalled());
    process.emit('SIGINT');
    const res = await running;

    expect(res.exit).toBe(130);
    expect(res.stderr).toContain(GET_CMD);
    expect(res.stderr).toContain(ACTIVATE_CMD);
    expect(h.cancelVersion).not.toHaveBeenCalled();
    expect(h.activate).not.toHaveBeenCalled();
    expect(JSON.parse(res.stdout)).toMatchObject({ status: 'interrupted', app_id: 'app-1', version_id: 'v1' });
  });

  it('on a second signal while configuring prints the get and activate commands, not cancel, and exits 130', async () => {
    let finishConfigure: () => void = () => undefined;
    h.configureVersion.mockImplementation(
      () => new Promise((resolve) => (finishConfigure = () => resolve({ state: 'queued' }))),
    );
    const running = run('--app', 'app-1', '--version', 'v1', '--site-root', 'dist', '--entry', 'index.html');

    await vi.waitFor(() => expect(h.configureVersion).toHaveBeenCalled());
    process.emit('SIGINT');
    expect(() => process.emit('SIGINT')).toThrow(ExitError);
    expect((process.exit as unknown as ReturnType<typeof vi.fn>).mock.calls.at(-1)).toEqual([130]);
    const text = err.join('\n');
    expect(text).toContain(GET_CMD);
    expect(text).toContain(ACTIVATE_CMD);
    expect(text).not.toContain('hosted-apps cancel');

    finishConfigure();
    const res = await running;
    expect(res.exit).toBe(130);
    expect(h.waitForValidation).not.toHaveBeenCalled();
    expect(h.cancelVersion).not.toHaveBeenCalled();
  });

  it('configures a version with --version --site-root --entry --spa, then waits', async () => {
    const res = await run('--app', 'app-1', '--version', 'v1', '--site-root', 'dist', '--entry', 'index.html', '--spa');

    expect(res.exit).toBeUndefined();
    expect(h.startVersion).not.toHaveBeenCalled();
    expect(h.getVersionValidation.mock.calls[0].slice(0, 2)).toEqual(['app-1', 'v1']);
    expect(h.configureVersion.mock.calls[0][2]).toEqual({
      site_root: 'dist',
      entrypoint_path: 'dist/index.html',
      routing_mode: 'spa_history',
      candidate_manifest_digest: 'abc123',
      configuration_revision: 4,
    });
    expect(h.waitForValidation).toHaveBeenCalledTimes(1);
    expect(h.capabilities).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['dist', 'index.html', 'dist', 'dist/index.html'],
    ['dist', 'dist/index.html', 'dist', 'dist/index.html'],
    ['dist/', 'index.html', 'dist', 'dist/index.html'],
    ['./dist/', 'index.html', 'dist', 'dist/index.html'],
    ['.', 'index.html', '', 'index.html'],
    ['./', 'index.html', '', 'index.html'],
    ['', 'index.html', '', 'index.html'],
  ])('configures --site-root "%s" --entry %s as site root "%s" and entry %s', async (root, entry, sentRoot, sentEntry) => {
    const res = await run('--app', 'app-1', '--version', 'v1', '--site-root', root, '--entry', entry);

    expect(res.exit).toBeUndefined();
    expect(h.configureVersion.mock.calls[0][2]).toMatchObject({ site_root: sentRoot, entrypoint_path: sentEntry });
  });

  it('lists the top level of the upload as "." among the site roots found', async () => {
    h.waitForValidation.mockImplementation(async () => ({
      version: { id: 'v1', validation_state: 'awaiting_configuration' },
      report: report({ state: 'awaiting_configuration', roots: ['', 'dist'], entries: ['index.html', 'dist/index.html'] }),
    }));

    const res = await run('--app', 'app-1', '--version', 'v1');

    expect(res.exit).toBe(1);
    expect(res.stderr).toContain('Site roots found: ., dist');
  });

  it('reports a rejected version given --site-root and --entry with its reasons, and no activate hint', async () => {
    h.getVersionValidation.mockResolvedValue(
      report({ state: 'rejected', errors: [{ code: 'UNSUPPORTED_ARTIFACT', message: 'The upload holds a file that cannot be hosted' }] }),
    );

    const res = await run('--app', 'app-1', '--version', 'v1', '--site-root', 'dist', '--entry', 'index.html', '--activate');

    expect(res.exit).toBe(1);
    expect(res.stderr).toContain('The upload holds a file that cannot be hosted (UNSUPPORTED_ARTIFACT)');
    expect(res.stderr).toContain(GET_CMD);
    expect(res.stdout + res.stderr).not.toContain('once it passes');
    expect(res.stdout + res.stderr).not.toContain(ACTIVATE_CMD);
    expect(h.configureVersion).not.toHaveBeenCalled();
    expect(h.activate).not.toHaveBeenCalled();
  });

  it('returns the rejected status and the reasons in the --json document of a rejected --version', async () => {
    h.getVersionValidation.mockResolvedValue(
      report({ state: 'rejected', errors: [{ code: 'UNSUPPORTED_ARTIFACT', message: 'The upload holds a file that cannot be hosted' }] }),
    );

    const res = await run('--app', 'app-1', '--version', 'v1', '--site-root', 'dist', '--entry', 'index.html', '--json');

    expect(res.exit).toBe(1);
    expect(JSON.parse(res.stdout)).toMatchObject({
      status: 'rejected',
      app_id: 'app-1',
      version_id: 'v1',
      reasons: ['The upload holds a file that cannot be hosted (UNSUPPORTED_ARTIFACT)'],
    });
  });

  it('reports a canceled version given --site-root and --entry as canceled', async () => {
    h.getVersionValidation.mockResolvedValue(report({ state: 'canceled' }));

    const res = await run('--app', 'app-1', '--version', 'v1', '--site-root', 'dist', '--entry', 'index.html', '--json');

    expect(res.exit).toBe(1);
    expect(JSON.parse(res.stdout)).toMatchObject({ status: 'canceled', app_id: 'app-1', version_id: 'v1' });
    expect(res.stderr).not.toContain('once it passes');
    expect(h.configureVersion).not.toHaveBeenCalled();
  });

  it('activates an accepted version given --site-root and --entry without configuring it again', async () => {
    h.getVersionValidation.mockResolvedValue(report({ state: 'accepted' }));

    const res = await run('--app', 'app-1', '--version', 'v1', '--site-root', 'dist', '--entry', 'index.html', '--activate');

    expect(res.exit).toBeUndefined();
    expect(res.stderr).toMatch(/already accepted/);
    expect(h.configureVersion).not.toHaveBeenCalled();
    expect(h.activate).toHaveBeenCalledTimes(1);
    expect(res.stdout).toContain(LINK);
  });

  it('refuses --site-root without --entry on --version before any request', async () => {
    const res = await run('--app', 'app-1', '--version', 'v1', '--site-root', 'dist');

    expect(res.exit).toBe(1);
    expect(res.stderr).toContain('--entry');
    expect(h.getVersionValidation).not.toHaveBeenCalled();
    expect(h.waitForValidation).not.toHaveBeenCalled();
  });

  it('exits 1 with the mapped refusal and the next commands when the wait fails', async () => {
    h.waitForValidation.mockRejectedValue(new HostedAppError('Unauthorized', { statusCode: 401 }));

    const res = await run('--app', 'app-1', '--version', 'v1', '--json');

    expect(res.exit).toBe(1);
    expect(res.stderr).toContain(SIGN_IN_MESSAGE);
    expect(res.stderr).toContain(GET_CMD);
    expect(JSON.parse(res.stdout)).toMatchObject({ status: 'error', app_id: 'app-1', version_id: 'v1', error: SIGN_IN_MESSAGE });
  });

  it('ends with an error document carrying both ids when capabilities fails on --version', async () => {
    h.capabilities.mockRejectedValue(new HostedAppError('Unauthorized', { statusCode: 401 }));

    const res = await run('--app', 'app-1', '--version', 'v1', '--json');

    expect(res.exit).toBe(1);
    expect(res.stderr).toContain(SIGN_IN_MESSAGE);
    expect(JSON.parse(res.stdout)).toMatchObject({ status: 'error', app_id: 'app-1', version_id: 'v1', error: SIGN_IN_MESSAGE });
  });

  it('ends with an error document when the options are refused under --json', async () => {
    const res = await run('page.html', '--app', 'app-1', '--version', 'v1', '--json');

    expect(res.exit).toBe(1);
    const doc = JSON.parse(res.stdout);
    expect(doc).toMatchObject({ status: 'error', app_id: 'app-1', version_id: 'v1' });
    expect(doc.error).toContain('--version');
    expect(h.capabilities).not.toHaveBeenCalled();
  });

  it('ends with an error document when the input cannot be read under --json', async () => {
    const res = await run('missing.html', '--app', 'app-1', '--json');

    expect(res.exit).toBe(1);
    const doc = JSON.parse(res.stdout);
    expect(doc).toMatchObject({ status: 'error', app_id: 'app-1', version_id: null });
    expect(doc.error).toContain('missing.html');
  });

  it('reports the other sites of a folder in the final --json document', async () => {
    const site = path.join(dir, 'site');
    await mkdir(site);
    await writeFile(path.join(site, 'index.html'), '<script src="https://cdn.test/a.js"></script>');
    await writeFile(path.join(site, 'about.html'), '<img src="https://cdn.test/b.png">');
    await writeFile(path.join(site, 'style.css'), '@import url(https://fonts.test/x.css);');

    const res = await run('site', '--app', 'app-1', '--json');

    expect(res.exit).toBeUndefined();
    expect(JSON.parse(res.stdout).other_sites).toEqual([
      { host: 'cdn.test', count: 2 },
      { host: 'fonts.test', count: 1 },
    ]);
  });

  it.each([
    ['accepted', 0],
    ['failed', 1],
    ['rejected', 1],
    ['canceled', 1],
    ['awaiting_configuration', 1],
    ['timeout', 1],
  ])('the --json final document of a %s outcome carries app_id and version_id', async (state, code) => {
    if (state === 'timeout') {
      h.waitForValidation.mockRejectedValue(new ValidationTimeoutError('Validation of version v1 did not settle in 1200s'));
    } else {
      h.waitForValidation.mockImplementation(async () => SETTLED[state]());
    }

    const res = await run('page.html', '--name', 'Report', '--description', 'Q3', '--project', 'proj', '--json');

    expect(res.exit ?? 0).toBe(code);
    const doc = JSON.parse(res.stdout);
    expect(doc).toMatchObject({ status: state, app_id: 'app-1', version_id: 'v1' });
    expect(res.stderr.split('\n')).toContain('{"version_id":"v1"}');
  });
});
