/**
 * The resolver of the collection: the background collection by default, the launch's session proxy as destination and
 * policy when the process runs inside a CodeMie-inference (SSO) launch.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
    vi.doMock('../stored-destination.js', () => ({
      readStoredDestination: vi.fn(async () => ({ kind: 'none' })),
      readBackgroundChoice: vi.fn(async () => ({ kind: 'none' })),
    }));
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

describe('backgroundCollection and the local-folder record', () => {
  let home: string;
  const launchVars = ['CODEMIE_SESSION_ANALYTICS_URL', 'CODEMIE_SESSION_ANALYTICS_KEY', 'CODEMIE_SESSION_ANALYTICS_OFF'];

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'resolve-local-'));
    vi.stubEnv('CODEMIE_HOME', home);
    for (const name of launchVars) vi.stubEnv(name, '');
  });
  afterEach(async () => {
    await (await import('@/utils/logger.js')).logger.close();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  const record = (bytes: string) => writeFileSync(join(home, 'background-destination.json'), bytes);
  const localRecord = () => record(JSON.stringify({ version: 2, kind: 'local-folder', savedAt: 1 }));

  it('a local-folder record with no launch env → the local collection', async () => {
    localRecord();
    const { resolveCollection } = await import('../resolve.js');
    const { isLocalCollection } = await import('../local.js');
    const { LocalPolicy } = await import('../local-policy.js');

    const collection = await resolveCollection();

    expect(isLocalCollection(collection)).toBe(true);
    expect(collection.hookPolicy()).toBeInstanceOf(LocalPolicy);
    expect(await collection.destination()).toBeNull();
  });

  it('a local-folder record with a session-proxy env → the session proxy destination and policy', async () => {
    localRecord();
    vi.stubEnv('CODEMIE_SESSION_ANALYTICS_URL', 'http://127.0.0.1:4555');
    vi.stubEnv('CODEMIE_SESSION_ANALYTICS_KEY', 'FAKE-INTAKE-KEY');
    vi.stubEnv('CODEMIE_PROJECT', 'launch-project');
    const { resolveCollection } = await import('../resolve.js');
    const { SessionProxyPolicy } = await import('@/agents/core/collection-policy.js');

    const collection = await resolveCollection();

    expect((await collection.destination())?.source).toBe('session-proxy');
    expect(collection.hookPolicy()).toBeInstanceOf(SessionProxyPolicy);
  });

  it('a local machine with a session-proxy launch keeps kind local and reports launch session-proxy', async () => {
    localRecord();
    vi.stubEnv('CODEMIE_SESSION_ANALYTICS_URL', 'http://127.0.0.1:4555');
    vi.stubEnv('CODEMIE_SESSION_ANALYTICS_KEY', 'FAKE-INTAKE-KEY');
    vi.stubEnv('CODEMIE_PROJECT', 'launch-project');
    const { resolveCollection } = await import('../resolve.js');
    const { isLocalCollection } = await import('../local.js');

    const resolved = await resolveCollection();

    expect(resolved.kind).toBe('local');
    expect(resolved.launch).toBe('session-proxy');
    expect(isLocalCollection(resolved)).toBe(true);
  });

  it('reports launch none for the JWT off marker and null without a launch', async () => {
    localRecord();
    const { resolveCollection } = await import('../resolve.js');
    expect((await resolveCollection()).launch).toBeNull();
    vi.stubEnv('CODEMIE_SESSION_ANALYTICS_OFF', 'jwt');
    expect((await resolveCollection()).launch).toBe('none');
  });

  it('a local-folder record with the JWT off marker → do-not-send under BackendPolicy, no exclusion mark written', async () => {
    localRecord();
    vi.stubEnv('CODEMIE_SESSION_ANALYTICS_OFF', 'jwt');
    const { resolveCollection } = await import('../resolve.js');
    const { BackendPolicy } = await import('@/agents/core/collection-policy.js');

    const collection = await resolveCollection();
    const policy = collection.hookPolicy();
    await policy.onUntracked('sid-1', true, async () => undefined);

    expect((await collection.destination())?.source).toBe('none');
    expect(policy).toBeInstanceOf(BackendPolicy);
    expect(existsSync(join(home, 'analytics', 'excluded'))).toBe(false);
  });

  it('an unreadable record → the backend collection', async () => {
    record('{not json');
    const { resolveCollection, backgroundCollection } = await import('../resolve.js');
    const { isLocalCollection } = await import('../local.js');
    const { BackendPolicy } = await import('@/agents/core/collection-policy.js');

    for (const collection of [await resolveCollection(), await backgroundCollection()]) {
      expect(isLocalCollection(collection)).toBe(false);
      expect(collection.hookPolicy()).toBeInstanceOf(BackendPolicy);
      expect(collection.daemon).toBeUndefined();
    }
  });

  it('backgroundCollection() under a session-proxy env reads no env: the local collection with its members', async () => {
    localRecord();
    vi.stubEnv('CODEMIE_SESSION_ANALYTICS_URL', 'http://127.0.0.1:4555');
    vi.stubEnv('CODEMIE_SESSION_ANALYTICS_KEY', 'FAKE-INTAKE-KEY');
    const { backgroundCollection } = await import('../resolve.js');
    const { isLocalCollection } = await import('../local.js');

    const collection = await backgroundCollection();

    expect(isLocalCollection(collection)).toBe(true);
    expect(collection.daemon).toBeDefined();
    expect(collection.intake).toBeDefined();
    expect(await collection.destination()).toBeNull();
  });

  it("intake() answers the local daemon's address and key, and null for a state that is not local", async () => {
    localRecord();
    const { backgroundCollection } = await import('../resolve.js');
    const collection = await backgroundCollection();
    const state = { pid: 1, port: 4999, url: 'http://127.0.0.1:4999', profile: '', gatewayKey: 'codemie-proxy', startedAt: 'x' };

    writeFileSync(join(home, 'proxy-daemon.json'), JSON.stringify({ ...state, profile: 'work', targetUrl: 'https://x' }));
    expect(await collection.intake!()).toBeNull();

    writeFileSync(join(home, 'proxy-daemon.json'), JSON.stringify({ ...state, mode: 'local' }));
    expect(await collection.intake!()).toEqual({ url: 'http://127.0.0.1:4999', key: 'codemie-proxy' });
  });

  it('edge: the record changes between two calls → each call resolves anew', async () => {
    const { backgroundCollection } = await import('../resolve.js');
    const { isLocalCollection } = await import('../local.js');

    localRecord();
    expect(isLocalCollection(await backgroundCollection())).toBe(true);
    rmSync(join(home, 'background-destination.json'));
    expect(isLocalCollection(await backgroundCollection())).toBe(false);
  });
});

describe('collectionMode', () => {
  it.each([
    ['backend', 'session-proxy', 'otel'],
    ['local', 'session-proxy', 'otel'],
    ['backend', 'none', 'none'],
    ['local', 'none', 'none'],
    ['backend', null, 'otel'],
    ['local', null, 'local'],
  ] as const)('%s collection, launch %s → %s', async (kind, launch, mode) => {
    const { collectionMode } = await import('../resolve.js');
    expect(collectionMode(kind, launch)).toBe(mode);
  });
});

describe('backgroundCollection for an ingest record', () => {
  it('is the ingest collection under the ingest policy', async () => {
    const home = mkdtempSync(join(tmpdir(), 'resolve-ingest-'));
    vi.stubEnv('CODEMIE_HOME', home);
    try {
      const { writeIngestDestination } = await import('../stored-destination.js');
      await writeIngestDestination({ ingestUrl: 'https://ingest.example.com/api', project: 'p', receiverAssignsOwner: true });
      const { backgroundCollection } = await import('../resolve.js');
      const { IngestPolicy } = await import('../ingest-policy.js');

      const collection = await backgroundCollection();

      expect(collection.kind).toBe('ingest');
      expect(collection.hookPolicy()).toBeInstanceOf(IngestPolicy);
      expect(await collection.destination()).toBeNull();
    } finally {
      await (await import('@/utils/logger.js')).logger.close();
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
