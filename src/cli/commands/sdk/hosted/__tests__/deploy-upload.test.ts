import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Readable } from 'node:stream';
import { HostedAppError, RevisionConflictError, type HostedApplicationService } from 'codemie-sdk';
import { ARTIFACT, networkFailure, RECEIPT, SHA, STARTED } from './deploy-fixtures.js';

const { runUpload } = await import('../deploy-flow.js');
const { trapDeploySignals } = await import('../interrupt.js');
const { SIGN_IN_MESSAGE } = await import('@/cli/commands/sdk/utils/cli-utils.js');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type Fake = Record<
  'createApplication' | 'getApplication' | 'startVersion' | 'uploadArtifact' | 'completeVersion' | 'cancelVersion',
  ReturnType<typeof vi.fn>
>;

let timeline: string[];
let logs: string[];
let emitted: string[];
let fake: Fake;
const APP_ETAG = '"app:app-1:1"';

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
    // Not on the timeline: the start reads the app's etag once, to send it with the start's key.
    getApplication: vi.fn(async () => ({ id: 'app-1', etag: APP_ETAG })),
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

    const [appId, startBody, startOptions] = fake.startVersion.mock.calls[0] as [
      string,
      Record<string, unknown>,
      { idempotency_key: string; if_match: string },
    ];
    expect(appId).toBe('app-1');
    expect(startBody).toMatchObject({
      filename: 'page.html',
      artifact_kind: 'html',
      byte_size: ARTIFACT.length,
      sha256: SHA,
      routing_mode: 'static',
    });
    expect(startOptions.idempotency_key).toMatch(UUID);
    // The platform ties the key to its If-Match, so the start sends the etag read once before it.
    expect(startOptions.if_match).toBe(APP_ETAG);
    expect(fake.getApplication).toHaveBeenCalledTimes(1);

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

  it('stops before the start when the app has no etag for the caller, who only views it', async () => {
    fake.getApplication.mockResolvedValueOnce({ id: 'app-9' });

    const outcome = await runUpload(deps(), request({ app: { id: 'app-9' } }), new AbortController().signal);

    expect(outcome).toMatchObject({ status: 'failed', canceled: false });
    expect(fake.startVersion).not.toHaveBeenCalled();
    expect(logs.join('\n')).toContain('Only a manager of this app can do this');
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

  describe('a cancel refused with a revision conflict', () => {
    const conflict = () => new RevisionConflictError('The version changed', { statusCode: 412, code: 'REVISION_CONFLICT' });

    /** A transfer the signal tears down; its promise settles `settleMs` after the body closes, or never. */
    function tornDownTransfer(controller: AbortController, settleMs: number | null): void {
      fake.uploadArtifact.mockImplementationOnce(async (...args: unknown[]) => {
        const body = args[2] as Readable;
        return new Promise((_resolve, reject) => {
          if (settleMs !== null) {
            body.on('close', () => setTimeout(() => reject(new Error('transfer torn down')), settleMs));
          }
          controller.abort();
        });
      });
    }

    it('is retried after 250 ms, 500 ms and 1 s, each a fresh cancel with no remembered etag, until it succeeds', async () => {
      fake.uploadArtifact.mockRejectedValueOnce(new HostedAppError('Upload expired', { statusCode: 410 }));
      fake.cancelVersion
        .mockRejectedValueOnce(conflict())
        .mockRejectedValueOnce(conflict())
        .mockRejectedValueOnce(conflict());
      const pending = runUpload(deps(), request(), new AbortController().signal);

      await vi.advanceTimersByTimeAsync(200);
      expect(fake.cancelVersion).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(100); // 300 ms
      expect(fake.cancelVersion).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(400); // 700 ms
      expect(fake.cancelVersion).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(100); // 800 ms
      expect(fake.cancelVersion).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(900); // 1700 ms
      expect(fake.cancelVersion).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(100); // 1800 ms
      const outcome = await pending;

      expect(outcome).toMatchObject({ status: 'failed', appId: 'app-1', versionId: 'v1', canceled: true });
      expect(fake.cancelVersion).toHaveBeenCalledTimes(4);
      for (const call of fake.cancelVersion.mock.calls) {
        expect(call.slice(0, 2)).toEqual(['app-1', 'v1']);
        // No etag remembered from start or the transfer: the SDK reads the current one before each cancel.
        expect((call[2] as { if_match?: string } | undefined)?.if_match).toBeUndefined();
      }
      expect(logs.join('\n')).not.toContain('may still be open');
    });

    it('stops being retried before the 10 s window ends, then prints the cancel command', async () => {
      fake.uploadArtifact.mockRejectedValueOnce(new HostedAppError('Upload expired', { statusCode: 410 }));
      const started = Date.now();
      const at: number[] = [];
      fake.cancelVersion.mockImplementation(async () => {
        at.push(Date.now() - started);
        throw conflict();
      });
      let settled = false;
      const pending = runUpload(deps(), request(), new AbortController().signal).then((outcome) => {
        settled = true;
        return outcome;
      });

      await vi.advanceTimersByTimeAsync(9_999);
      expect(settled).toBe(true);
      const outcome = await pending;

      expect(outcome).toMatchObject({ status: 'failed', versionId: 'v1', canceled: false });
      expect(at.length).toBeGreaterThan(4);
      expect(Math.max(...at)).toBeLessThan(9_000);
      const text = logs.join('\n');
      expect(text).toContain('Could not cancel version v1');
      expect(text).toContain('Cancel it with: codemie sdk hosted-apps cancel app-1 v1');
      expect(text).not.toContain('got no answer');
    });

    it('on abort waits for the torn-down transfer to settle before the first cancel', async () => {
      const controller = new AbortController();
      tornDownTransfer(controller, 1_500);
      fake.cancelVersion.mockRejectedValueOnce(conflict());
      const pending = runUpload(deps(), request(), controller.signal);

      await vi.advanceTimersByTimeAsync(1_400);
      expect(fake.cancelVersion).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(200); // 1600 ms: settled at 1500
      expect(fake.cancelVersion).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(250);
      const outcome = await pending;

      expect(outcome).toMatchObject({ status: 'interrupted', appId: 'app-1', versionId: 'v1', canceled: true });
      expect(fake.cancelVersion).toHaveBeenCalledTimes(2);
    });

    it('on abort waits at most 2 s for a transfer that never settles', async () => {
      const controller = new AbortController();
      tornDownTransfer(controller, null);
      const pending = runUpload(deps(), request(), controller.signal);

      await vi.advanceTimersByTimeAsync(1_900);
      expect(fake.cancelVersion).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(200);
      const outcome = await pending;

      expect(outcome).toMatchObject({ status: 'interrupted', versionId: 'v1', canceled: true });
      expect(fake.cancelVersion).toHaveBeenCalledTimes(1);
    });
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

  it('stops a transfer that outlasts timeoutSec, cancels the version and reports a timeout', async () => {
    let body: Readable | undefined;
    fake.uploadArtifact.mockImplementationOnce(async (...args: unknown[]) => {
      body = args[2] as Readable;
      return new Promise((_resolve, reject) => body!.on('close', () => reject(new Error('transfer torn down'))));
    });
    const pending = runUpload(deps(), request({ timeoutSec: 5 }), new AbortController().signal);

    await vi.advanceTimersByTimeAsync(4_999);
    expect(fake.cancelVersion).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await vi.runAllTimersAsync();
    const outcome = await pending;

    expect(outcome).toMatchObject({ status: 'timeout', appId: 'app-1', versionId: 'v1', canceled: true });
    expect(body?.destroyed).toBe(true);
    expect(fake.completeVersion).not.toHaveBeenCalled();
    expect(logs).toContain('The upload did not finish within 5 s.');
    expect(logs.join('\n')).not.toContain('Interrupted');
  });

  it('stops a start that outlasts timeoutSec, and cancels the version it answers with within 2 s', async () => {
    fake.startVersion.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 6_000));
      return STARTED;
    });
    const pending = runUpload(deps(), request({ timeoutSec: 5 }), new AbortController().signal);

    await vi.advanceTimersByTimeAsync(5_000);
    await vi.runAllTimersAsync();
    const outcome = await pending;

    expect(outcome).toMatchObject({ status: 'timeout', appId: 'app-1', versionId: 'v1', canceled: true });
    expect(fake.uploadArtifact).not.toHaveBeenCalled();
    expect(emitted).toContain('{"version_id":"v1"}');
  });

  it('says what to check when a stalled create never answers after a signal', async () => {
    fake.createApplication.mockImplementationOnce(() => new Promise(() => undefined));
    const controller = new AbortController();
    const pending = runUpload(deps(), request(), controller.signal);

    await vi.advanceTimersByTimeAsync(10);
    controller.abort();
    await vi.runAllTimersAsync();
    const outcome = await pending;

    expect(outcome).toMatchObject({ status: 'interrupted', canceled: false });
    expect(outcome.appId).toBeUndefined();
    expect(fake.startVersion).not.toHaveBeenCalled();
    expect(logs.join('\n')).toContain('The create got no answer before the deploy stopped');
    expect(logs.join('\n')).toContain('hosted-apps list --scope mine');
  });

  it('answers a signal during complete without waiting for it, and cancels the version', async () => {
    fake.completeVersion.mockImplementationOnce(() => new Promise(() => undefined));
    const controller = new AbortController();
    const pending = runUpload(deps(), request(), controller.signal);

    await vi.advanceTimersByTimeAsync(10);
    expect(fake.completeVersion).toHaveBeenCalledTimes(1);
    controller.abort();
    await vi.runAllTimersAsync();
    const outcome = await pending;

    expect(outcome).toMatchObject({ status: 'interrupted', versionId: 'v1', canceled: true });
  });

  it('gives the checks only what the upload left of timeoutSec', async () => {
    fake.uploadArtifact.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      return RECEIPT;
    });
    const pending = runUpload(deps(), request({ timeoutSec: 10 }), new AbortController().signal);
    await vi.advanceTimersByTimeAsync(3_000);
    const outcome = await pending;

    expect(outcome.status).toBe('queued');
    expect(outcome.status === 'queued' && outcome.deadline - Date.now()).toBe(7_000);
  });

  it('replays create once with the same idempotency key after a network failure, so one app is made', async () => {
    fake.createApplication.mockImplementationOnce(async (_body: unknown, options: { idempotency_key: string }) => {
      timeline.push('createApplication');
      throw networkFailure(options.idempotency_key);
    });

    const outcome = await runUpload(deps(), request(), new AbortController().signal);

    expect(outcome).toMatchObject({ status: 'queued', appId: 'app-1' });
    expect(fake.createApplication).toHaveBeenCalledTimes(2);
    const [first, second] = fake.createApplication.mock.calls.map((call) => (call[1] as { idempotency_key: string }).idempotency_key);
    expect(second).toBe(first);
    expect(emitted.filter((line) => line.includes('app_id'))).toHaveLength(1);
  });

  it('does not replay a local error that has an error code but is no network failure', async () => {
    fake.startVersion.mockRejectedValueOnce(Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }));

    const outcome = await runUpload(deps(), request({ app: { id: 'app-1' } }), new AbortController().signal);

    expect(outcome).toMatchObject({ status: 'failed', appId: 'app-1' });
    expect(fake.startVersion).toHaveBeenCalledTimes(1);
    expect(logs.join('\n')).not.toContain('Network error');
  });

  it('still replays a start that hit a connection reset with no status', async () => {
    fake.startVersion.mockRejectedValueOnce(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }));

    const outcome = await runUpload(deps(), request({ app: { id: 'app-1' } }), new AbortController().signal);

    expect(outcome.status).toBe('queued');
    expect(fake.startVersion).toHaveBeenCalledTimes(2);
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
    const [first, second] = fake.startVersion.mock.calls.map((call) => call[2] as { idempotency_key: string; if_match: string });
    // Same key and same If-Match: a start that went through is replayed, not refused as a conflict.
    expect(second).toEqual(first);
    expect(first.if_match).toBe(APP_ETAG);
    expect(fake.getApplication).toHaveBeenCalledTimes(1);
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
