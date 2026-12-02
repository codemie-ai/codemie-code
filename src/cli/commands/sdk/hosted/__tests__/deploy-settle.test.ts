import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { HostedAppError, ValidationTimeoutError, type HostedApplicationService } from 'codemie-sdk';

const client = vi.hoisted(() => ({
  hostedApplications: {
    capabilities: vi.fn(),
    createApplication: vi.fn(),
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

const { settleVersion } = await import('../deploy-flow.js');
const { createHostedAppsSubcommand } = await import('../../hosted-apps.js');
const { SIGN_IN_MESSAGE } = await import('@/cli/commands/sdk/utils/cli-utils.js');

const GET_CMD = 'hosted-apps get app-1 --version v1';
const ACTIVATE_CMD = 'hosted-apps activate app-1 v1';
const LINK = 'https://ui.example/apps/app-1/view';

function version(state: string): Record<string, unknown> {
  return {
    id: 'v1',
    sequence: 1,
    validation_state: state,
    can_preview: state === 'accepted',
    can_activate: state === 'accepted',
    requested_configuration: {},
  };
}

function report(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { state: 'failed', roots: [], entries: [], warnings: [], errors: [], file_count: 0, expanded_bytes: 0, ...overrides };
}

/** What `waitForValidation` returns for each settled state, as the SDK builds it. */
const SETTLED: Record<string, () => unknown> = {
  accepted: () => ({ version: version('accepted') }),
  failed: () => ({
    version: version('failed'),
    report: report({ errors: [{ code: 'ZIP_INVALID', message: 'The archive could not be read' }], error_code: 'ZIP_INVALID' }),
  }),
  rejected: () => ({
    version: version('rejected'),
    report: report({ state: 'rejected', errors: [{ code: 'BLOCKED_FILE', message: 'The upload holds a blocked file' }] }),
  }),
  canceled: () => ({ version: version('canceled') }),
  awaiting_configuration: () => ({
    version: version('awaiting_configuration'),
    report: report({ state: 'awaiting_configuration', roots: ['dist', 'site'], entries: ['index.html', 'home.html'] }),
  }),
};

type Fake = Record<
  'waitForValidation' | 'getVersionValidation' | 'configureVersion' | 'activate' | 'cancelVersion',
  ReturnType<typeof vi.fn>
>;

describe('settleVersion', () => {
  let fake: Fake;
  let timeline: string[];
  let logs: string[];

  function deps() {
    return {
      hosted: fake as unknown as HostedApplicationService,
      emit: () => undefined,
      log: (line: string) => void logs.push(line),
      sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    };
  }

  function request(overrides: Record<string, unknown> = {}) {
    return { appId: 'app-1', versionId: 'v1', timeoutSec: 60, activate: false, spa: false, ...overrides };
  }

  beforeEach(() => {
    timeline = [];
    logs = [];
    const record = (name: string, impl: () => Promise<unknown>) =>
      vi.fn(async () => {
        timeline.push(name);
        return impl();
      });
    fake = {
      waitForValidation: record('waitForValidation', async () => SETTLED.accepted()),
      getVersionValidation: record('getVersionValidation', async () =>
        report({ state: 'awaiting_configuration', candidate_manifest_digest: 'abc123', configuration_revision: 4, roots: ['dist'], entries: ['index.html'] }),
      ),
      configureVersion: record('configureVersion', async () => ({ state: 'queued' })),
      activate: record('activate', async () => ({ id: 'app-1' })),
      cancelVersion: record('cancelVersion', async () => ({ state: 'canceled' })),
    };
  });

  it('activates an accepted version with --activate', async () => {
    const outcome = await settleVersion(deps(), request({ activate: true }), new AbortController().signal);

    expect(outcome).toMatchObject({ status: 'accepted', appId: 'app-1', versionId: 'v1', activated: true });
    expect(fake.activate).toHaveBeenCalledTimes(1);
    expect(fake.activate.mock.calls[0].slice(0, 2)).toEqual(['app-1', { version_id: 'v1' }]);
  });

  it('never activates without --activate', async () => {
    const outcome = await settleVersion(deps(), request(), new AbortController().signal);

    expect(outcome).toMatchObject({ status: 'accepted', activated: false });
    expect(fake.activate).not.toHaveBeenCalled();
  });

  it('waits with the timeout in seconds', async () => {
    await settleVersion(deps(), request({ timeoutSec: 30 }), new AbortController().signal);

    expect(fake.waitForValidation.mock.calls[0].slice(0, 3)).toEqual(['app-1', 'v1', { timeout: 30 }]);
  });

  it.each(['failed', 'rejected'])('returns the report reasons of a %s version and never activates it', async (state) => {
    fake.waitForValidation.mockResolvedValueOnce(SETTLED[state]());

    const outcome = await settleVersion(deps(), request({ activate: true }), new AbortController().signal);

    expect(outcome.status).toBe(state);
    expect(outcome).toHaveProperty(
      'reasons',
      state === 'failed' ? ['The archive could not be read (ZIP_INVALID)'] : ['The upload holds a blocked file (BLOCKED_FILE)'],
    );
    expect(fake.activate).not.toHaveBeenCalled();
  });

  it('returns canceled for a version canceled elsewhere, and never activates it', async () => {
    fake.waitForValidation.mockResolvedValueOnce(SETTLED.canceled());

    const outcome = await settleVersion(deps(), request({ activate: true }), new AbortController().signal);

    expect(outcome).toEqual({ status: 'canceled', appId: 'app-1', versionId: 'v1' });
    expect(fake.activate).not.toHaveBeenCalled();
  });

  it('returns the roots and entries of a version awaiting configuration', async () => {
    fake.waitForValidation.mockResolvedValueOnce(SETTLED.awaiting_configuration());

    const outcome = await settleVersion(deps(), request({ activate: true }), new AbortController().signal);

    expect(outcome).toMatchObject({ status: 'awaiting_configuration', roots: ['dist', 'site'], entries: ['index.html', 'home.html'] });
    expect(fake.activate).not.toHaveBeenCalled();
  });

  it('returns timeout on ValidationTimeoutError', async () => {
    fake.waitForValidation.mockRejectedValueOnce(new ValidationTimeoutError('Validation of version v1 did not settle in 60s'));

    const outcome = await settleVersion(deps(), request({ activate: true }), new AbortController().signal);

    expect(outcome).toEqual({ status: 'timeout', appId: 'app-1', versionId: 'v1' });
    expect(fake.activate).not.toHaveBeenCalled();
  });

  it('returns interrupted on a signal during the wait, and cancels nothing', async () => {
    fake.waitForValidation.mockImplementationOnce(() => new Promise(() => undefined));
    const controller = new AbortController();
    const pending = settleVersion(deps(), request({ activate: true }), controller.signal);

    await vi.waitFor(() => expect(fake.waitForValidation).toHaveBeenCalled());
    controller.abort();
    const outcome = await pending;

    expect(outcome).toEqual({ status: 'interrupted', appId: 'app-1', versionId: 'v1' });
    expect(fake.cancelVersion).not.toHaveBeenCalled();
    expect(fake.activate).not.toHaveBeenCalled();
  });

  it('configures with the report digest and revision before waiting', async () => {
    const outcome = await settleVersion(
      deps(),
      request({ siteRoot: 'dist', entry: 'index.html', spa: true }),
      new AbortController().signal,
    );

    expect(outcome.status).toBe('accepted');
    expect(timeline).toEqual(['getVersionValidation', 'configureVersion', 'waitForValidation']);
    expect(fake.configureVersion.mock.calls[0].slice(0, 3)).toEqual([
      'app-1',
      'v1',
      {
        site_root: 'dist',
        entrypoint_path: 'index.html',
        routing_mode: 'spa_history',
        candidate_manifest_digest: 'abc123',
        configuration_revision: 4,
      },
    ]);
  });

  it('refuses to configure a version that does not await configuration', async () => {
    fake.getVersionValidation.mockResolvedValueOnce(report({ state: 'validating' }));

    await expect(
      settleVersion(deps(), request({ siteRoot: 'dist', entry: 'index.html' }), new AbortController().signal),
    ).rejects.toThrow(/validating/);
    expect(fake.configureVersion).not.toHaveBeenCalled();
    expect(fake.waitForValidation).not.toHaveBeenCalled();
  });
});

class ExitError extends Error {
  constructor(public code: number | undefined) {
    super(`exit ${code}`);
  }
}

describe('deploy ending', () => {
  let dir: string;
  let out: string[];
  let err: string[];
  const h = client.hostedApplications;

  /** Let real I/O finish: poll with setImmediate, which the fake timers leave alone. */
  async function until(condition: () => boolean): Promise<void> {
    for (let i = 0; i < 2000 && !condition(); i++) await new Promise<void>((resolve) => setImmediate(resolve));
  }

  async function run(...args: string[]): Promise<{ stdout: string; stderr: string; exit?: number }> {
    let exit: number | undefined;
    try {
      await createHostedAppsSubcommand().parseAsync(['deploy', ...args], { from: 'user' });
    } catch (e) {
      if (e instanceof ExitError) exit = e.code;
      else throw e;
    }
    return { stdout: out.join('\n'), stderr: err.join('\n'), exit };
  }

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'deploy-settle-'));
    await writeFile(path.join(dir, 'page.html'), '<p>hello</p>');
    out = [];
    err = [];
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    vi.spyOn(console, 'log').mockImplementation((...a) => void out.push(a.join(' ')));
    vi.spyOn(console, 'error').mockImplementation((...a) => void err.push(a.join(' ')));
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new ExitError(code);
    }) as never);
    h.capabilities.mockReset().mockResolvedValue({
      create: true,
      view: true,
      limits: { html_bytes: 1000, zip_bytes: 100000, files: 5, file_bytes: 1000, expanded_bytes: 100000 },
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

  it('never activates without --activate and prints the activate command', async () => {
    const res = await run('page.html', '--app', 'app-1');

    expect(res.exit).toBeUndefined();
    expect(h.activate).not.toHaveBeenCalled();
    expect(res.stdout + res.stderr).toContain(ACTIVATE_CMD);
    expect(res.stdout).not.toContain(LINK);
  });

  it('prints no link when the platform publishes no UI origin', async () => {
    h.capabilities.mockResolvedValue({
      create: true,
      view: true,
      limits: { html_bytes: 1000, zip_bytes: 100000, files: 5, file_bytes: 1000, expanded_bytes: 100000 },
    });

    const res = await run('page.html', '--app', 'app-1', '--activate', '--json');

    expect(res.exit).toBeUndefined();
    expect(h.activate).toHaveBeenCalledTimes(1);
    expect(JSON.parse(res.stdout)).toMatchObject({ status: 'accepted', activated: true, link: null });
    expect(res.stdout + res.stderr).not.toContain('/apps/app-1/view');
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
      entrypoint_path: 'index.html',
      routing_mode: 'spa_history',
      candidate_manifest_digest: 'abc123',
      configuration_revision: 4,
    });
    expect(h.waitForValidation).toHaveBeenCalledTimes(1);
    expect(h.capabilities).toHaveBeenCalledTimes(1);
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
