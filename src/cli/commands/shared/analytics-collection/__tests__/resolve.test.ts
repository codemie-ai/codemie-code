/**
 * The resolver of the collection: the background collection by default, the launch's session proxy as destination and
 * policy when the process runs inside a CodeMie-inference (SSO) launch.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

beforeEach(() => {
  vi.resetModules();
});
afterEach(() => {
  vi.doUnmock('../../../proxy/daemon-manager.js');
  vi.doUnmock('../stored-destination.js');
  vi.doUnmock('../../../proxy/cold-start-target.js');
  vi.doUnmock('@/utils/config.js');
  vi.doUnmock('@/agents/core/hook-credentials.js');
});

describe('resolveCollection', () => {
  it('outside a launch gets the background collection', async () => {
    // A test run inside a launch inherits its markers: clear them.
    for (const name of ['CODEMIE_SESSION_ANALYTICS_URL', 'CODEMIE_SESSION_ANALYTICS_KEY', 'CODEMIE_SESSION_ANALYTICS_OFF']) vi.stubEnv(name, '');
    const { resolveCollection } = await import('../resolve.js');
    const { backgroundDestination } = await import('../destination.js');
    const { BackendPolicy } = await import('@/agents/core/collection-policy.js');

    const collection = await resolveCollection();

    expect(collection.hookPolicy()).toBeInstanceOf(BackendPolicy);
    expect(collection.destination).toBe(backgroundDestination);
    vi.unstubAllEnvs();
  });
});

describe('collection destination', () => {
  const launchEnv = {
    CODEMIE_SESSION_ANALYTICS_URL: 'http://127.0.0.1:4555',
    CODEMIE_SESSION_ANALYTICS_KEY: 'FAKE-INTAKE-KEY',
    CODEMIE_PROJECT: 'launch-project',
    CODEMIE_SYNC_API_URL: 'https://env.example/code-assistant-api',
    CODEMIE_SESSION_ANALYTICS_OWNER: 'dev@example.invalid',
  };
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns the launch destination when the session-proxy env is set, without reading daemon state', async () => {
    for (const [name, value] of Object.entries(launchEnv)) vi.stubEnv(name, value);
    const readState = vi.fn(async () => {
      throw new Error('daemon state read');
    });
    vi.doMock('../../../proxy/daemon-manager.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../../../proxy/daemon-manager.js')>()),
      readState,
    }));
    const { resolveCollection } = await import('../resolve.js');

    const collection = await resolveCollection();

    expect(await collection.destination()).toEqual({
      project: 'launch-project',
      environmentUrl: 'https://env.example/code-assistant-api',
      owner: 'dev@example.invalid',
      source: 'session-proxy',
    });
    expect(collection.hookPolicy().alwaysTracked?.()).toBe(true);
    expect(readState).not.toHaveBeenCalled();
  });

  it('a JWT launch (the off marker) gets the do-not-send destination without the always-tracked policy (CR-006)', async () => {
    vi.stubEnv('CODEMIE_SESSION_ANALYTICS_OFF', 'jwt');
    const { resolveCollection } = await import('../resolve.js');

    const collection = await resolveCollection();

    expect((await collection.destination())?.source).toBe('none');
    expect(collection.hookPolicy().alwaysTracked?.() ?? false).toBe(false);
  });

  it('builds the same shape from coldStartTarget on the background path (a connection record, none stored)', async () => {
    vi.doMock('../stored-destination.js', () => ({ readStoredDestination: vi.fn(async () => ({ kind: 'none' })) }));
    vi.doMock('../../../proxy/daemon-manager.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../../../proxy/daemon-manager.js')>()),
      readConnectionRecord: vi.fn(async () => ({ version: 1, profile: 'work', updatedAt: 'x' })),
    }));
    vi.doMock('../../../proxy/cold-start-target.js', () => ({
      coldStartTarget: vi.fn(async () => ({ kind: 'state', profile: 'work', state: {} })),
    }));
    vi.doMock('@/utils/config.js', async (importOriginal) => {
      const original = await importOriginal<typeof import('@/utils/config.js')>();
      original.ConfigLoader.analyticsProjectOf = vi.fn(async () => 'profile-project');
      return original;
    });
    vi.doMock('@/agents/core/hook-credentials.js', () => ({
      resolveHookCredentials: vi.fn(async () => ({
        cookies: {},
        apiUrl: 'https://env.example/code-assistant-api',
        email: 'dev@example.invalid',
      })),
    }));
    const { resolveCollection } = await import('../resolve.js');

    const collection = await resolveCollection();
    const destination = await collection.destination();

    expect(destination).toEqual({
      project: 'profile-project',
      environmentUrl: 'https://env.example/code-assistant-api',
      owner: 'dev@example.invalid',
      source: 'background',
    });
    expect(collection.hookPolicy().alwaysTracked?.() ?? false).toBe(false);
  });
});
