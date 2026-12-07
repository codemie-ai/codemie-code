import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ValidationTimeoutError, type HostedApplicationService } from 'codemie-sdk';
import { report, SETTLED } from './deploy-fixtures.js';

const { settleVersion } = await import('../deploy-flow.js');

type Fake = Record<
  'waitForValidation' | 'getVersionValidation' | 'getVersion' | 'configureVersion' | 'activate' | 'cancelVersion',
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
      getVersion: record('getVersion', async () => ({ id: 'v1', requested_configuration: { routing_mode: 'static' } })),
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
    // The last read is the accepted version's report, for its warnings.
    expect(timeline).toEqual(['getVersionValidation', 'configureVersion', 'waitForValidation', 'getVersionValidation']);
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

  it.each(['failed', 'rejected'])(
    'reports a %s version given a site root and entry like the wait does, configuring nothing',
    async (state) => {
      fake.getVersionValidation.mockResolvedValueOnce((SETTLED[state]() as { report: unknown }).report);

      const outcome = await settleVersion(
        deps(),
        request({ siteRoot: 'dist', entry: 'dist/index.html', activate: true }),
        new AbortController().signal,
      );

      expect(outcome).toEqual({
        status: state,
        appId: 'app-1',
        versionId: 'v1',
        reasons: state === 'failed' ? ['The archive could not be read (ZIP_INVALID)'] : ['The upload holds a blocked file (BLOCKED_FILE)'],
      });
      expect(fake.configureVersion).not.toHaveBeenCalled();
      expect(fake.waitForValidation).not.toHaveBeenCalled();
      expect(fake.activate).not.toHaveBeenCalled();
    },
  );

  it('reports a canceled version given a site root and entry as canceled', async () => {
    fake.getVersionValidation.mockResolvedValueOnce(report({ state: 'canceled' }));

    const outcome = await settleVersion(
      deps(),
      request({ siteRoot: 'dist', entry: 'dist/index.html', activate: true }),
      new AbortController().signal,
    );

    expect(outcome).toEqual({ status: 'canceled', appId: 'app-1', versionId: 'v1' });
    expect(fake.configureVersion).not.toHaveBeenCalled();
    expect(fake.activate).not.toHaveBeenCalled();
  });

  it('does not configure an accepted version again, and activates it with --activate', async () => {
    fake.getVersionValidation.mockResolvedValueOnce(report({ state: 'accepted' }));

    const outcome = await settleVersion(
      deps(),
      request({ siteRoot: 'dist', entry: 'dist/index.html', activate: true }),
      new AbortController().signal,
    );

    expect(outcome).toEqual({ status: 'accepted', appId: 'app-1', versionId: 'v1', activated: true, warnings: [] });
    expect(fake.configureVersion).not.toHaveBeenCalled();
    expect(fake.waitForValidation).not.toHaveBeenCalled();
    expect(fake.activate).toHaveBeenCalledTimes(1);
    expect(logs.join('\n')).toMatch(/already accepted/);
  });

  it('configures with the routing the version was uploaded with when neither --spa nor --no-spa is given', async () => {
    fake.getVersion.mockResolvedValueOnce({ id: 'v1', requested_configuration: { routing_mode: 'spa_history' } });

    await settleVersion(deps(), request({ siteRoot: 'dist', entry: 'index.html', spa: undefined }), new AbortController().signal);

    expect(fake.configureVersion.mock.calls[0][2]).toMatchObject({ routing_mode: 'spa_history' });
  });

  it('reads the warnings of an accepted version page by page before activating it', async () => {
    fake.getVersionValidation
      .mockResolvedValueOnce(
        report({
          state: 'accepted',
          warnings: [{ code: 'MISSING_LOCAL_RESOURCE', message: 'img/logo.png is not in the upload' }],
          next_offset: 1,
        }),
      )
      .mockResolvedValueOnce(report({ state: 'accepted', warnings: ['EXTERNAL_DEPENDENCY'], next_offset: null }));

    const outcome = await settleVersion(deps(), request({ activate: true }), new AbortController().signal);

    expect(outcome).toMatchObject({
      status: 'accepted',
      activated: true,
      warnings: ['img/logo.png is not in the upload (MISSING_LOCAL_RESOURCE)', 'EXTERNAL_DEPENDENCY'],
    });
    expect(fake.getVersionValidation).toHaveBeenCalledTimes(2);
    expect(fake.getVersionValidation.mock.calls[1][2]).toEqual({ offset: 1 });
    // Both pages are read before the version goes live.
    expect(Math.max(...fake.getVersionValidation.mock.invocationCallOrder)).toBeLessThan(fake.activate.mock.invocationCallOrder[0]);
  });

  it('activates without warnings when the report of an accepted version cannot be read', async () => {
    fake.getVersionValidation.mockRejectedValueOnce(new Error('socket hang up'));

    const outcome = await settleVersion(deps(), request({ activate: true }), new AbortController().signal);

    expect(outcome).toMatchObject({ status: 'accepted', activated: true, warnings: [] });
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
