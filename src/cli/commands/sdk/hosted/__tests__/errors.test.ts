import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  ApiError,
  HostedAppError,
  FeatureDisabledError,
  AccountNotSupportedError,
  AuthenticationRequiredError,
  NotManagerError,
  VersionNotDownloadableError,
  NoLiveVersionError,
  RevisionConflictError,
  UploadTooLargeError,
  UnsupportedArtifactError,
  RequestRejectedError,
} from 'codemie-sdk';

const { handleSdkError } = vi.hoisted(() => ({
  handleSdkError: vi.fn((): never => {
    throw new Error('delegated');
  }),
}));

vi.mock('@/cli/commands/sdk/utils/cli-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/cli/commands/sdk/utils/cli-utils.js')>();
  return { ...actual, handleSdkError };
});

const { describeHostedRefusal, handleHostedError } = await import('../errors.js');
const { SIGN_IN_MESSAGE } = await import('@/cli/commands/sdk/utils/cli-utils.js');

const KEY = 'idem-key-test-value-one';

describe('describeHostedRefusal', () => {
  const cases: Array<[string, unknown, { appId?: string; callerCreatedApp?: boolean } | undefined, string]> = [
    ['feature off', new FeatureDisabledError('x'), undefined, 'turned off'],
    ['external account', new AccountNotSupportedError('x'), undefined, 'external account'],
    ['authentication required', new AuthenticationRequiredError('x'), undefined, SIGN_IN_MESSAGE],
    ['plain 401', new ApiError('x', 401), undefined, SIGN_IN_MESSAGE],
    ['other 403', new ApiError('x', 403), undefined, 'no access'],
    ['hosted 403', new HostedAppError('x', { statusCode: 403 }), undefined, 'no access'],
    [
      'write refused by a server without CodeMie Code support',
      new RequestRejectedError('x', { statusCode: 403, code: 'CSRF_REJECTED' }),
      undefined,
      'refuses hosted-app changes from CodeMie Code (CSRF_REJECTED)',
    ],
    ['not a manager', new NotManagerError('x'), undefined, 'Only a manager of this app can do this: its creator, an admin of its project or a platform admin'],
    ['not downloadable', new VersionNotDownloadableError('x'), undefined, 'no stored artifact (VERSION_NOT_DOWNLOADABLE)'],
    ['no live version', new NoLiveVersionError('x'), undefined, 'no live version yet. Pass a version id to download a specific version (NO_LIVE_VERSION)'],
    ['no live version by code', new HostedAppError('x', { statusCode: 404, code: 'NO_LIVE_VERSION' }), undefined, '(NO_LIVE_VERSION)'],
    ['not downloadable by code', new HostedAppError('x', { statusCode: 404, code: 'VERSION_NOT_DOWNLOADABLE' }), undefined, '(VERSION_NOT_DOWNLOADABLE)'],
    ['original missing', new HostedAppError('x', { statusCode: 404, code: 'ORIGINAL_MISSING' }), undefined, '(ORIGINAL_MISSING)'],
    ['downloads busy', new HostedAppError('x', { statusCode: 503, code: 'DOWNLOADS_BUSY' }), undefined, '(DOWNLOADS_BUSY). Try again later'],
    [
      'validation concurrency',
      new HostedAppError('x', { code: 'VALIDATION_CONCURRENCY_LIMIT' }),
      undefined,
      'wait for a running check',
    ],
    [
      'upload concurrency',
      new HostedAppError('x', { code: 'UPLOAD_CONCURRENCY_LIMIT' }),
      undefined,
      'hosted-apps uploads',
    ],
    [
      'upload concurrency, not creator',
      new HostedAppError('x', { code: 'UPLOAD_CONCURRENCY_LIMIT' }),
      { appId: 'app-1', callerCreatedApp: false },
      "the app's creator",
    ],
    [
      'upload concurrency, not creator names uploads --app',
      new HostedAppError('x', { code: 'UPLOAD_CONCURRENCY_LIMIT' }),
      { appId: 'app-1', callerCreatedApp: false },
      'uploads --app app-1',
    ],
    ['quota', new HostedAppError('x', { code: 'QUOTA_EXCEEDED' }), undefined, 'storage quota'],
    ['version limit', new HostedAppError('x', { code: 'VERSION_LIMIT' }), undefined, 'version limit'],
    ['revision conflict', new RevisionConflictError('x'), { appId: 'app-1' }, 'hosted-apps get app-1'],
    ['too large', new UploadTooLargeError('Artifact is 9 GB, over the limit'), undefined, 'Artifact is 9 GB, over the limit'],
    ['unsupported', new UnsupportedArtifactError('Only .zip is supported'), undefined, 'Only .zip is supported'],
  ];

  it.each(cases)('%s', (_name, error, ctx, phrase) => {
    expect(describeHostedRefusal(error, ctx)).toContain(phrase);
  });

  it('tells the user to try again later for DOWNLOADS_BUSY only', () => {
    const missing = describeHostedRefusal(new HostedAppError('x', { statusCode: 404, code: 'ORIGINAL_MISSING' }));
    expect(missing).not.toMatch(/try again/i);
    expect(describeHostedRefusal(new HostedAppError('x', { statusCode: 503 }))).toBeNull();
  });

  it('keeps the creator wording out of the creator case', () => {
    const msg = describeHostedRefusal(new HostedAppError('x', { code: 'UPLOAD_CONCURRENCY_LIMIT' }), {
      appId: 'app-1',
      callerCreatedApp: true,
    });
    expect(msg).not.toContain("the app's creator");
  });

  it('never prints the idempotency key', () => {
    const errors = [
      new RevisionConflictError('x', { idempotencyKey: KEY }),
      new HostedAppError('x', { code: 'QUOTA_EXCEEDED', idempotencyKey: KEY }),
      new UploadTooLargeError(`too big ${'y'}`, { idempotencyKey: KEY }),
    ];
    for (const e of errors) {
      expect(describeHostedRefusal(e, { appId: 'app-1' })).not.toContain(KEY);
    }
  });

  it('returns null for a plain 500 and for non-errors', () => {
    expect(describeHostedRefusal(new ApiError('boom', 500))).toBeNull();
    expect(describeHostedRefusal(new Error('boom'))).toBeNull();
    expect(describeHostedRefusal('boom')).toBeNull();
  });
});

describe('handleHostedError', () => {
  let errSpy: ReturnType<typeof vi.spyOn>;
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    handleSdkError.mockClear();
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('exit');
    }) as never);
  });
  afterEach(() => vi.restoreAllMocks());

  it('prints a mapped refusal and exits 1 without delegating', () => {
    expect(() => handleHostedError(new FeatureDisabledError('x'), 'list apps')).toThrow('exit');
    expect(errSpy).toHaveBeenCalledTimes(1);
    expect(String(errSpy.mock.calls[0][0])).toContain('turned off');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(handleSdkError).not.toHaveBeenCalled();
  });

  it('delegates an unmapped error to handleSdkError', () => {
    const err = new ApiError('boom', 500);
    expect(() => handleHostedError(err, 'list apps')).toThrow('delegated');
    expect(handleSdkError).toHaveBeenCalledWith(err, 'list apps', { json: false });
    expect(errSpy).not.toHaveBeenCalled();
  });

  it('puts one error document with the refusal on stdout first under --json', () => {
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((m: unknown) => void logs.push(String(m)));

    expect(() => handleHostedError(new FeatureDisabledError('x'), 'list apps', {}, true)).toThrow('exit');

    expect(logs).toHaveLength(1);
    expect(JSON.parse(logs[0])).toEqual({ status: 'error', error: 'Hosted apps are turned off for this CodeMie instance.' });
    expect(String(errSpy.mock.calls[0][0])).toContain('turned off');
  });

  it('asks handleSdkError for the document of an unmapped error under --json', () => {
    const err = new ApiError('boom', 500);
    expect(() => handleHostedError(err, 'list apps', {}, true)).toThrow('delegated');
    expect(handleSdkError).toHaveBeenCalledWith(err, 'list apps', { json: true });
  });
});
