import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { HostedAppError, type HostedApplicationService } from 'codemie-sdk';

const client = vi.hoisted(() => ({
  hostedApplications: {
    capabilities: vi.fn(),
    createApplication: vi.fn(),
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

const { runUpload } = await import('../deploy-flow.js');
const { trapDeploySignals } = await import('../interrupt.js');
const { createHostedAppsSubcommand } = await import('../../hosted-apps.js');
const { SIGN_IN_MESSAGE } = await import('@/cli/commands/sdk/utils/cli-utils.js');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ARTIFACT = Buffer.from('<p>hello</p>');
const SHA = createHash('sha256').update(ARTIFACT).digest('hex');
const STARTED = {
  version_id: 'v1',
  sequence: 1,
  upload_id: 'up-1',
  generation: 3,
  upload_etag: 'ue-start',
  version_etag: 've-start',
  app_etag: 'ae-1',
  limits: {},
};
const RECEIPT = {
  upload_id: 'up-1',
  generation: 3,
  state: 'stored',
  received_bytes: ARTIFACT.length,
  sha256: SHA,
  upload_etag: 'ue-receipt',
  version_etag: 've-receipt',
};

type Fake = Record<'createApplication' | 'startVersion' | 'uploadArtifact' | 'completeVersion' | 'cancelVersion', ReturnType<typeof vi.fn>>;

let timeline: string[];
let logs: string[];
let emitted: string[];
let fake: Fake;

function networkFailure(key?: string): HostedAppError {
  return new HostedAppError('read ECONNRESET', { statusCode: 500, idempotencyKey: key });
}

function noStatusFailure(key?: string): HostedAppError {
  return new HostedAppError('socket hang up', { idempotencyKey: key });
}

function makeFake(): Fake {
  const record = <T>(name: string, impl: (...args: never[]) => Promise<T>) =>
    vi.fn(async (...args: never[]) => {
      timeline.push(name);
      return impl(...args);
    });
  return {
    createApplication: record('createApplication', async () => ({ id: 'app-1' })),
    startVersion: record('startVersion', async () => STARTED),
    uploadArtifact: record('uploadArtifact', async (...args: never[]) => {
      const body = (args as unknown[])[2] as Readable;
      for await (const chunk of body) void chunk;
      return RECEIPT;
    }),
    completeVersion: record('completeVersion', async () => ({ state: 'queued' })),
    cancelVersion: record('cancelVersion', async () => ({ state: 'canceled' })),
  };
}

function deps() {
  return {
    hosted: fake as unknown as HostedApplicationService,
    emit: (ids: { app_id?: string; version_id?: string }) => {
      const line = JSON.stringify(ids);
      emitted.push(line);
      timeline.push(`emit ${line}`);
    },
    log: (line: string) => void logs.push(line),
    sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  };
}

function request(overrides: Record<string, unknown> = {}) {
  return {
    app: { create: { name: 'Report', description: 'Q3', project: 'proj' } },
    artifact: ARTIFACT,
    filename: 'page.html',
    inputPath: 'page.html',
    routing: 'static' as const,
    timeoutSec: 60,
    pollSec: 5,
    ...overrides,
  };
}

/** Every idempotency key the fake service received. */
function keysSent(): string[] {
  const keys: string[] = [];
  for (const mock of Object.values(fake)) {
    for (const call of mock.mock.calls) {
      for (const arg of call as unknown[]) {
        const key = (arg as { idempotency_key?: unknown } | undefined)?.idempotency_key;
        if (typeof key === 'string') keys.push(key);
      }
    }
  }
  return keys;
}

beforeEach(() => {
  vi.useFakeTimers();
  timeline = [];
  logs = [];
  emitted = [];
  fake = makeFake();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('runUpload', () => {
  it('emits app_id after create and version_id after start, both before the transfer', async () => {
    const outcome = await runUpload(deps(), request(), new AbortController().signal);

    expect(outcome).toMatchObject({ status: 'queued', appId: 'app-1', versionId: 'v1' });
    expect(timeline).toEqual([
      'createApplication',
      'emit {"app_id":"app-1"}',
      'startVersion',
      'emit {"version_id":"v1"}',
      'uploadArtifact',
      'completeVersion',
    ]);
  });

  it('creates a new app without shared, under a fresh idempotency key', async () => {
    await runUpload(deps(), request(), new AbortController().signal);

    const [body, options] = fake.createApplication.mock.calls[0] as [Record<string, unknown>, { idempotency_key: string }];
    expect(body).toEqual({ name: 'Report', description: 'Q3', project: 'proj' });
    expect(body).not.toHaveProperty('shared');
    expect(options.idempotency_key).toMatch(UUID);
  });

  it('sends the SDK start request and completes with the receipt version etag', async () => {
    await runUpload(deps(), request(), new AbortController().signal);

    const [appId, startBody, startOptions] = fake.startVersion.mock.calls[0] as [string, Record<string, unknown>, { idempotency_key: string }];
    expect(appId).toBe('app-1');
    expect(startBody).toMatchObject({
      filename: 'page.html',
      artifact_kind: 'html',
      byte_size: ARTIFACT.length,
      sha256: SHA,
      routing_mode: 'static',
    });
    expect(startOptions.idempotency_key).toMatch(UUID);

    const [, versionId, , target] = fake.uploadArtifact.mock.calls[0] as [string, string, Readable, unknown];
    expect(versionId).toBe('v1');
    expect(target).toEqual({ upload_etag: 'ue-start', generation: 3 });

    const [, , completeBody, completeOptions] = fake.completeVersion.mock.calls[0] as [string, string, unknown, { if_match: string; idempotency_key: string }];
    expect(completeBody).toEqual({ upload_id: 'up-1', sha256: SHA, generation: 3 });
    expect(completeOptions.if_match).toBe('ve-receipt');
    expect(completeOptions.idempotency_key).toMatch(UUID);
    expect(completeOptions.idempotency_key).not.toBe(startOptions.idempotency_key);
  });

  it('uploads to an existing app as a zip with single-page routing and hints', async () => {
    const outcome = await runUpload(
      deps(),
      request({ app: { id: 'app-9' }, filename: 'SITE.ZIP', routing: 'spa_history', siteRootHint: 'dist', entryHint: 'index.html' }),
      new AbortController().signal,
    );

    expect(outcome.status).toBe('queued');
    expect(fake.createApplication).not.toHaveBeenCalled();
    expect(fake.startVersion.mock.calls[0][1]).toMatchObject({
      artifact_kind: 'zip',
      routing_mode: 'spa_history',
      site_root_hint: 'dist',
      entrypoint_hint: 'index.html',
    });
  });

  it('logs deploy <path> --app <id> when start fails on a new app, and cancels nothing', async () => {
    fake.startVersion.mockRejectedValueOnce(new HostedAppError('Bad request', { statusCode: 400 }));

    const outcome = await runUpload(deps(), request(), new AbortController().signal);

    expect(outcome).toMatchObject({ status: 'failed', appId: 'app-1', canceled: false });
    expect(outcome).not.toHaveProperty('versionId', 'v1');
    expect(fake.cancelVersion).not.toHaveBeenCalled();
    expect(logs.join('\n')).toContain('hosted-apps deploy page.html --app app-1');
  });

  it('cancels the version once when the transfer fails', async () => {
    fake.uploadArtifact.mockRejectedValueOnce(new HostedAppError('Upload expired', { statusCode: 410 }));

    const outcome = await runUpload(deps(), request(), new AbortController().signal);

    expect(outcome).toMatchObject({ status: 'failed', appId: 'app-1', versionId: 'v1', canceled: true });
    expect(fake.cancelVersion).toHaveBeenCalledTimes(1);
    expect(fake.cancelVersion.mock.calls[0].slice(0, 2)).toEqual(['app-1', 'v1']);
    expect(fake.completeVersion).not.toHaveBeenCalled();
  });

  it('on abort during the transfer destroys the body, cancels once, and reports no second failure', async () => {
    const controller = new AbortController();
    let body: Readable | undefined;
    fake.uploadArtifact.mockImplementationOnce(async (...args: unknown[]) => {
      timeline.push('uploadArtifact');
      body = args[2] as Readable;
      return new Promise((_resolve, reject) => {
        body!.on('close', () => reject(new Error('transfer torn down')));
        controller.abort();
      });
    });

    const outcome = await runUpload(deps(), request(), controller.signal);

    expect(outcome).toMatchObject({ status: 'interrupted', appId: 'app-1', versionId: 'v1', canceled: true });
    expect(outcome).not.toHaveProperty('error', expect.anything());
    expect(body?.destroyed).toBe(true);
    expect(fake.cancelVersion).toHaveBeenCalledTimes(1);
    expect(fake.completeVersion).not.toHaveBeenCalled();
    await vi.runAllTimersAsync();
    expect(logs.join('\n')).not.toContain('transfer torn down');
  });

  it('logs the version id and the cancel command when the cancel hangs past 10 s', async () => {
    fake.uploadArtifact.mockRejectedValueOnce(new HostedAppError('Upload expired', { statusCode: 410 }));
    fake.cancelVersion.mockImplementationOnce(() => new Promise(() => undefined));
    let settled = false;
    const pending = runUpload(deps(), request(), new AbortController().signal).then((outcome) => {
      settled = true;
      return outcome;
    });

    await vi.advanceTimersByTimeAsync(9_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const outcome = await pending;

    expect(outcome).toMatchObject({ status: 'failed', versionId: 'v1', canceled: false });
    const text = logs.join('\n');
    expect(text).toContain('v1');
    expect(text).toContain('hosted-apps cancel app-1 v1');
  });

  it('keeps the version on VALIDATION_CONCURRENCY_LIMIT at complete and retries every pollSec', async () => {
    const busy = () => new HostedAppError('Busy', { statusCode: 429, code: 'VALIDATION_CONCURRENCY_LIMIT' });
    fake.completeVersion.mockRejectedValueOnce(busy()).mockRejectedValueOnce(busy());
    const pending = runUpload(deps(), request(), new AbortController().signal);

    await vi.advanceTimersByTimeAsync(4_999);
    expect(fake.completeVersion).toHaveBeenCalledTimes(1);
    expect(logs.join('\n')).toMatch(/kept/i);
    await vi.advanceTimersByTimeAsync(1);
    expect(fake.completeVersion).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5_000);
    const outcome = await pending;

    expect(fake.completeVersion).toHaveBeenCalledTimes(3);
    expect(outcome).toMatchObject({ status: 'queued', appId: 'app-1', versionId: 'v1' });
    expect(fake.cancelVersion).not.toHaveBeenCalled();
  });

  it('names the app creator when start is refused by the upload limit on an app the caller did not create', async () => {
    fake.startVersion.mockRejectedValue(new HostedAppError('Too many', { statusCode: 429, code: 'UPLOAD_CONCURRENCY_LIMIT' }));
    const refusalContext = vi.fn(async (appId: string) => ({ appId, callerCreatedApp: false }));
    const outcome = await runUpload({ ...deps(), refusalContext }, request({ app: { id: 'app-1' } }), new AbortController().signal);

    expect(outcome.status).toBe('failed');
    expect(refusalContext).toHaveBeenCalledWith('app-1', expect.any(HostedAppError));
    const text = logs.join('\n');
    expect(text).toContain("the app's creator");
    expect(text).toContain('uploads --app app-1');
  });

  it('names plain uploads when the caller created the app', async () => {
    fake.startVersion.mockRejectedValue(new HostedAppError('Too many', { statusCode: 429, code: 'UPLOAD_CONCURRENCY_LIMIT' }));
    const refusalContext = vi.fn(async (appId: string) => ({ appId, callerCreatedApp: true }));
    await runUpload({ ...deps(), refusalContext }, request({ app: { id: 'app-1' } }), new AbortController().signal);
    const created = logs.join('\n');
    expect(created).toContain('hosted-apps uploads');
    expect(created).not.toContain("creator");

    // An app this deploy just created: the caller is the creator, no lookup.
    logs.length = 0;
    refusalContext.mockClear();
    await runUpload({ ...deps(), refusalContext }, request(), new AbortController().signal);
    expect(refusalContext).not.toHaveBeenCalled();
    expect(logs.join('\n')).not.toContain('creator');
  });

  it('cancels a version still refused with VALIDATION_CONCURRENCY_LIMIT only after timeoutSec', async () => {
    fake.completeVersion.mockRejectedValue(new HostedAppError('Busy', { statusCode: 429, code: 'VALIDATION_CONCURRENCY_LIMIT' }));
    const pending = runUpload(deps(), request({ timeoutSec: 12 }), new AbortController().signal);

    await vi.advanceTimersByTimeAsync(11_999);
    expect(fake.cancelVersion).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    const outcome = await pending;

    expect(outcome).toMatchObject({ status: 'failed', versionId: 'v1', canceled: true });
    expect(fake.cancelVersion).toHaveBeenCalledTimes(1);
  });

  it('cancels on a signal during the VALIDATION_CONCURRENCY_LIMIT wait', async () => {
    fake.completeVersion.mockRejectedValue(new HostedAppError('Busy', { statusCode: 429, code: 'VALIDATION_CONCURRENCY_LIMIT' }));
    const controller = new AbortController();
    const pending = runUpload(deps(), request(), controller.signal);

    await vi.advanceTimersByTimeAsync(2_000);
    controller.abort();
    const outcome = await pending;

    expect(outcome).toMatchObject({ status: 'interrupted', versionId: 'v1', canceled: true });
    expect(fake.completeVersion).toHaveBeenCalledTimes(1);
  });

  it('replays start once with the same idempotency key after a network failure, never printing the key', async () => {
    fake.startVersion.mockImplementationOnce(async (_app: string, _body: unknown, options: { idempotency_key: string }) => {
      timeline.push('startVersion');
      throw networkFailure(options.idempotency_key);
    });

    const outcome = await runUpload(deps(), request(), new AbortController().signal);

    expect(outcome.status).toBe('queued');
    expect(fake.startVersion).toHaveBeenCalledTimes(2);
    const [first, second] = fake.startVersion.mock.calls.map((call) => (call[2] as { idempotency_key: string }).idempotency_key);
    expect(second).toBe(first);
    const printed = [...logs, ...emitted].join('\n');
    for (const key of keysSent()) expect(printed).not.toContain(key);
  });

  it('replays complete once with the same key and if_match after a failure with no status', async () => {
    fake.completeVersion.mockImplementationOnce(async (_a: string, _v: string, _b: unknown, options: { idempotency_key: string }) => {
      timeline.push('completeVersion');
      throw noStatusFailure(options.idempotency_key);
    });

    const outcome = await runUpload(deps(), request(), new AbortController().signal);

    expect(outcome.status).toBe('queued');
    expect(fake.completeVersion).toHaveBeenCalledTimes(2);
    const [first, second] = fake.completeVersion.mock.calls.map((call) => call[3]);
    expect(second).toEqual(first);
    expect(fake.cancelVersion).not.toHaveBeenCalled();
  });

  it('cancels after a second network failure at complete, never printing the key', async () => {
    fake.completeVersion.mockImplementation(async (_a: string, _v: string, _b: unknown, options: { idempotency_key: string }) => {
      throw networkFailure(options.idempotency_key);
    });

    const outcome = await runUpload(deps(), request(), new AbortController().signal);

    expect(outcome).toMatchObject({ status: 'failed', versionId: 'v1', canceled: true });
    expect(fake.completeVersion).toHaveBeenCalledTimes(2);
    expect(fake.cancelVersion).toHaveBeenCalledTimes(1);
    const printed = [...logs, ...emitted].join('\n');
    for (const key of keysSent()) expect(printed).not.toContain(key);
  });

  it('prints the sign-in message, the version id and the cancel command when complete and cancel both get 401', async () => {
    fake.completeVersion.mockRejectedValue(new HostedAppError('Unauthorized', { statusCode: 401 }));
    fake.cancelVersion.mockRejectedValue(new HostedAppError('Unauthorized', { statusCode: 401 }));

    const outcome = await runUpload(deps(), request(), new AbortController().signal);

    expect(outcome).toMatchObject({ status: 'failed', versionId: 'v1', canceled: false });
    expect(fake.completeVersion).toHaveBeenCalledTimes(1);
    const text = logs.join('\n');
    expect(text).toContain(SIGN_IN_MESSAGE);
    expect(text).toContain('hosted-apps cancel app-1 v1');
  });
});

describe('trapDeploySignals', () => {
  it('aborts on the first signal and calls onForcedExit on the second', () => {
    const before = ['SIGINT', 'SIGTERM', 'SIGHUP'].map((s) => process.listenerCount(s));
    const controller = new AbortController();
    const onForcedExit = vi.fn();
    const release = trapDeploySignals(controller, onForcedExit);

    process.emit('SIGTERM');
    expect(controller.signal.aborted).toBe(true);
    expect(onForcedExit).not.toHaveBeenCalled();
    process.emit('SIGHUP');
    expect(onForcedExit).toHaveBeenCalledTimes(1);

    release();
    expect(['SIGINT', 'SIGTERM', 'SIGHUP'].map((s) => process.listenerCount(s))).toEqual(before);
  });
});

class ExitError extends Error {
  constructor(public code: number | undefined) {
    super(`exit ${code}`);
  }
}

describe('deploy upload', () => {
  let dir: string;
  let out: string[];
  let err: string[];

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
    vi.useRealTimers();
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
});
